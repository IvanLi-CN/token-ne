package store

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func upstreamChildCounts(t *testing.T, ctx context.Context, s *Store, id string) map[string]int {
	t.Helper()
	out := map[string]int{}
	for _, table := range []string{
		"upstream_models", "upstream_model_catalog", "upstream_model_sync_runs",
		"upstream_model_policies", "conversation_affinity_bindings",
	} {
		var count int
		if err := s.Pool.QueryRow(ctx, "select count(*) from "+table+" where upstream_id=$1", id).Scan(&count); err != nil {
			t.Fatalf("count %s: %v", table, err)
		}
		out[table] = count
	}
	return out
}

func requireChildCounts(t *testing.T, got, want map[string]int) {
	t.Helper()
	for table, count := range want {
		if got[table] != count {
			t.Fatalf("%s = %d, want %d", table, got[table], count)
		}
	}
}

// TestUpstreamArchiveLifecycleIntegration covers archive, idempotency, restore,
// purge blockers, owned-child deletion and the history that must survive purge.
func TestUpstreamArchiveLifecycleIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	modelID := "arc-model-" + suffix
	upstreamID := addUpstream(t, ctx, s, "arc-up-"+suffix)
	keyID, runID, egressID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	routeID, blockRouteID, timelineID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	instance, version := registerUsageSource(t, ctx, s, suffix)
	var versionID string
	if err := s.Pool.QueryRow(ctx, "select id::text from core_versions where version=$1", version).Scan(&versionID); err != nil {
		t.Fatal(err)
	}
	cleanupArchiveState := func(cleanupCtx context.Context) {
		for _, step := range []struct {
			sql  string
			args []any
		}{
			{"delete from audit_events where target_id=$1", []any{upstreamID}},
			{"delete from usage_events where upstream_id=$1", []any{upstreamID}},
			{"delete from conversation_affinity_bindings where downstream_key_id=$1", []any{keyID}},
			{"delete from conversation_affinity_fallbacks where downstream_key_id=$1", []any{keyID}},
			{"delete from conversation_affinity_epochs where downstream_key_id=$1", []any{keyID}},
			{"delete from downstream_api_keys where id=$1", []any{keyID}},
			{"delete from price_source_sync_marks where model_id=$1", []any{modelID}},
			{"delete from upstream_model_policies where upstream_id=$1", []any{upstreamID}},
			{"delete from upstream_model_catalog where upstream_id=$1", []any{upstreamID}},
			{"delete from upstream_model_sync_runs where upstream_id=$1", []any{upstreamID}},
			{"delete from upstream_models where upstream_id=$1", []any{upstreamID}},
			{"delete from model_route_rules where id=any($1::uuid[])", []any{[]string{routeID, blockRouteID}}},
			{"delete from model_prices where model_id=$1", []any{modelID}},
			{"delete from price_timeline_segments where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=$1)", []any{modelID}},
			{"delete from price_timeline_versions where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=$1)", []any{modelID}},
			{"delete from price_timelines where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=$1)", []any{modelID}},
			{"delete from models where model_id=$1", []any{modelID}},
			{"delete from price_revisions where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=$1)", []any{modelID}},
			{"with b as (delete from model_price_ledger_bindings where model_id=$1 returning ledger_id) delete from price_ledgers where id in (select ledger_id from b)", []any{modelID}},
			{"delete from upstreams where id=$1", []any{upstreamID}},
			{"delete from egress_proxies where id=$1", []any{egressID}},
			{"delete from core_instances where id=$1", []any{instance}},
			{"delete from core_versions where id=$1", []any{versionID}},
		} {
			if _, err := s.Pool.Exec(cleanupCtx, step.sql, step.args...); err != nil {
				t.Logf("cleanup %q: %v", step.sql, err)
			}
		}
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		cleanupArchiveState(cleanupCtx)
	})

	testModel(t, ctx, s, modelID, Billing{})
	mustExec := func(query string, args ...any) {
		t.Helper()
		if _, err := s.Pool.Exec(ctx, query, args...); err != nil {
			t.Fatalf("exec %q: %v", query, err)
		}
	}
	mustExec(`insert into upstream_models(upstream_id,upstream_model_id,model_id,enabled) values($1,$2,$2,true)`, upstreamID, modelID)
	mustExec(`insert into upstream_model_sync_runs(id,upstream_id,state,started_at,lease_until,finished_at,discovered_count)
values($1,$2,'succeeded',now(),now(),now(),1)`, runID, upstreamID)
	mustExec(`insert into upstream_model_catalog(upstream_id,upstream_model_id,first_seen_at,last_seen_at,current_in_latest_sync,last_sync_id)
values($1,$2,now(),now(),true,$3)`, upstreamID, modelID, runID)
	mustExec(`insert into upstream_model_policies(upstream_id,default_action) values($1,'allow')`, upstreamID)
	mustExec(`insert into egress_proxies(id,name,protocol,server,port,inbound_port,enabled,runtime_state)
values($1,$2,'http','127.0.0.1',8080,(select coalesce(max(inbound_port),1023)+1 from egress_proxies),false,'disabled')`,
		egressID, "arc-egress-"+suffix)
	mustExec(`update upstreams set egress_proxy_id=$2 where id=$1`, upstreamID, egressID)
	keyHash := sha256.Sum256([]byte(keyID))
	mustExec(`insert into downstream_api_keys(id,name,key_prefix,enabled,allowed_models,max_inflight,key_sha256)
values($1,$2,'arc',true,'{}'::text[],1,$3)`, keyID, "arc-key-"+suffix, keyHash[:])
	mustExec(`insert into conversation_affinity_epochs(downstream_key_id,prompt_cache_key,epoch) values($1,'arc-prompt',1)`, keyID)
	mustExec(`insert into conversation_affinity_bindings(downstream_key_id,prompt_cache_key,resolved_model_id,requested_model,upstream_id,source)
values($1,'arc-prompt',$2,$2,$3,'automatic')`, keyID, modelID, upstreamID)
	requestID := "arc-request-" + suffix
	mustExec(`insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,downstream_key_id,upstream_id,endpoint,requested_model,stream,outcome)
values($1,$2,now(),$3,$4,$5,$6,'/v1/chat/completions',$7,false,'success')`,
		uuid.NewString(), requestID, version, instance, keyID, upstreamID, modelID)
	mustExec(`insert into model_route_rules(id,pattern,match_type,target_model_id,upstream_id,position,enabled)
values($1,$2,'exact',$3,null,0,true)`, routeID, "arc-global-"+suffix, modelID)
	mustExec(`insert into model_route_rules(id,pattern,match_type,target_model_id,upstream_id,position,enabled)
values($1,$2,'exact',$3,$4,0,true)`, blockRouteID, "arc-block-"+suffix, modelID, upstreamID)
	mustExec(`insert into price_timelines(id,ledger_id,upstream_id,scope,current_version)
select $1,b.ledger_id,$3,'upstream',1 from model_price_ledger_bindings b where b.model_id=$2 and b.released_at is null`, timelineID, modelID, upstreamID)
	mustExec(`with r as (insert into price_revisions(id,ledger_id,upstream_id,scope,source,locked)
  select gen_random_uuid(),b.ledger_id,$2,'upstream','manual',false from model_price_ledger_bindings b where b.model_id=$1 and b.released_at is null returning id)
insert into model_prices(id,model_id,upstream_id,price_revision_id) select gen_random_uuid(),$1,$2,id from r`, modelID, upstreamID)
	mustExec(`insert into price_source_sync_marks(source_id,source_model_id,model_id) values($1,$2,$3)`, "arc-src-"+suffix, "arc-sm-"+suffix, modelID)

	before, err := s.Upstream(ctx, upstreamID)
	if err != nil {
		t.Fatalf("read upstream: %v", err)
	}
	children := upstreamChildCounts(t, ctx, s, upstreamID)
	requireChildCounts(t, children, map[string]int{
		"upstream_models": 1, "upstream_model_catalog": 1, "upstream_model_sync_runs": 1,
		"upstream_model_policies": 1, "conversation_affinity_bindings": 1,
	})

	archived, err := s.ArchiveUpstream(ctx, upstreamID, new("maintenance"), Audit{
		Actor: "tester", Action: "upstream.archive", TargetType: "upstream", TargetID: &upstreamID,
	})
	if err != nil {
		t.Fatalf("archive: %v", err)
	}
	if archived.ArchivedAt == nil || archived.ArchivedBy == nil || *archived.ArchivedBy != "tester" ||
		archived.ArchiveReason == nil || *archived.ArchiveReason != "maintenance" {
		t.Fatalf("archive fields = %+v", archived)
	}
	if archived.Enabled != before.Enabled {
		t.Fatalf("archive changed enabled: %v -> %v", before.Enabled, archived.Enabled)
	}
	requireChildCounts(t, upstreamChildCounts(t, ctx, s, upstreamID), children)

	archivedItem := func() UpstreamTrash {
		t.Helper()
		list, err := s.ArchivedUpstreams(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range list {
			if item.ID == upstreamID {
				return item
			}
		}
		t.Fatal("archived upstream missing from the recycle-bin list")
		return UpstreamTrash{}
	}
	trash := archivedItem()
	if trash.BindingCount != 1 || trash.RouteCount != 1 || trash.PriceOverrideCount != 1 ||
		trash.ExternalReferenceCount != 2 || trash.EgressProxyName == nil || *trash.EgressProxyName != "arc-egress-"+suffix {
		t.Fatalf("recycle-bin counts = %+v", trash)
	}

	firstAt := *archived.ArchivedAt
	again, err := s.ArchiveUpstream(ctx, upstreamID, new("second"), Audit{
		Actor: "tester", Action: "upstream.archive", TargetType: "upstream", TargetID: &upstreamID,
	})
	if err != nil {
		t.Fatalf("archive again: %v", err)
	}
	if !again.ArchivedAt.Equal(firstAt) || again.ArchiveReason == nil || *again.ArchiveReason != "maintenance" {
		t.Fatalf("repeat archive was not idempotent: %+v", again)
	}

	if _, err = s.Upstream(ctx, upstreamID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("live read of archived upstream = %v", err)
	}
	live, err := s.Upstreams(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, u := range live {
		if u.ID == upstreamID {
			t.Fatal("archived upstream in the default list")
		}
	}
	archivedList, err := s.UpstreamsByState(ctx, UpstreamStateArchived)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, u := range archivedList {
		if u.ID == upstreamID {
			found = true
		}
	}
	if !found {
		t.Fatal("archived upstream missing from the archived list")
	}
	if _, err = s.StartCatalogSync(ctx, upstreamID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("catalog start on archived upstream = %v", err)
	}
	batch, err := s.StartCatalogSyncBatch(ctx)
	if err != nil {
		t.Fatalf("catalog batch: %v", err)
	}
	for _, item := range batch {
		if item.UpstreamID == upstreamID {
			t.Fatal("archived upstream in the catalog batch")
		}
	}
	candidates, err := s.LiveRoutingCandidates(ctx, []string{modelID})
	if err != nil {
		t.Fatal(err)
	}
	if len(candidates[modelID]) != 0 {
		t.Fatalf("archived upstream still a live candidate: %+v", candidates[modelID])
	}
	preview, err := s.PreviewRoute(ctx, "arc-global-"+suffix)
	if err != nil {
		t.Fatal(err)
	}
	if preview.ResolvedModel == nil || *preview.ResolvedModel != modelID {
		t.Fatalf("preview did not resolve the model: %+v", preview)
	}
	if len(preview.Candidates) != 0 {
		t.Fatalf("archived upstream in preview candidates: %+v", preview.Candidates)
	}
	affinity, err := s.ResolveAffinity(ctx, keyID, "arc-prompt", modelID)
	if err != nil {
		t.Fatal(err)
	}
	if affinity.Exact != nil || affinity.Fallback != nil {
		t.Fatalf("affinity resolved to an archived upstream: %+v", affinity)
	}
	if _, err = s.SaveRoute(ctx, ModelRoute{
		Pattern: "arc-after-" + suffix, MatchType: "exact", TargetModelID: modelID,
		UpstreamID: &upstreamID, Position: 1, Enabled: true,
	}, true, Audit{Actor: "tester", Action: "model_route.create", TargetType: "model_route"}); !errors.Is(err, ErrReference) {
		t.Fatalf("route pinned to archived upstream = %v", err)
	}
	requests, err := s.UsageRequests(ctx, RequestFilter{UsageRange: UsageRange{From: time.Now().Add(-time.Hour), To: time.Now().Add(time.Hour)}, Limit: 10, Upstreams: []string{upstreamID}})
	if err != nil {
		t.Fatal(err)
	}
	if len(requests) != 1 || !requests[0].UpstreamArchived || requests[0].UpstreamName == nil || *requests[0].UpstreamName != before.Name {
		t.Fatalf("archived usage history = %+v", requests)
	}
	detail, err := s.UsageRequest(ctx, requestID)
	if err != nil {
		t.Fatal(err)
	}
	if !detail.UpstreamArchived {
		t.Fatalf("archived detail = %+v", detail)
	}

	restored, err := s.RestoreUpstream(ctx, upstreamID, new("repair"), Audit{
		Actor: "tester", Action: "upstream.restore", TargetType: "upstream", TargetID: &upstreamID,
	})
	if err != nil {
		t.Fatalf("restore: %v", err)
	}
	if restored.ArchivedAt != nil || restored.ArchivedBy != nil || restored.ArchiveReason != nil {
		t.Fatalf("restore did not clear archive fields: %+v", restored)
	}
	if restored.Enabled != before.Enabled {
		t.Fatalf("restore changed enabled: %v -> %v", before.Enabled, restored.Enabled)
	}
	requireChildCounts(t, upstreamChildCounts(t, ctx, s, upstreamID), children)
	if _, err = s.RestoreUpstream(ctx, upstreamID, nil, Audit{Actor: "tester", Action: "upstream.restore", TargetType: "upstream"}); !errors.Is(err, ErrConflict) {
		t.Fatalf("restore of an active upstream = %v", err)
	}
	if _, err = s.RestoreUpstream(ctx, uuid.NewString(), nil, Audit{Actor: "tester", Action: "upstream.restore", TargetType: "upstream"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("restore of a missing upstream = %v", err)
	}
	if err = s.PurgeUpstream(ctx, upstreamID, nil, Audit{Actor: "tester", Action: "upstream.purge", TargetType: "upstream", TargetID: &upstreamID}); !errors.Is(err, ErrConflict) {
		t.Fatalf("purge of an active upstream = %v", err)
	}

	if _, err = s.ArchiveUpstream(ctx, upstreamID, new("retire"), Audit{
		Actor: "tester", Action: "upstream.archive", TargetType: "upstream", TargetID: &upstreamID,
	}); err != nil {
		t.Fatal(err)
	}
	mustExec(`insert into conversation_affinity_fallbacks(downstream_key_id,prompt_cache_key,upstream_id) values($1,'arc-prompt',$2)`, keyID, upstreamID)
	mustExec(`update conversation_affinity_bindings set source='manual_seed' where downstream_key_id=$1 and prompt_cache_key='arc-prompt'`, keyID)
	if trash = archivedItem(); trash.ExternalReferenceCount != 3 {
		t.Fatalf("duplicate manual affinity changed the external reference count: %+v", trash)
	}
	var conflict *ReferenceConflict
	err = s.PurgeUpstream(ctx, upstreamID, new("cleanup"), Audit{
		Actor: "tester", Action: "upstream.purge", TargetType: "upstream", TargetID: &upstreamID,
	})
	if !errors.As(err, &conflict) {
		t.Fatalf("purge with references = %v", err)
	}
	kinds := map[string]bool{}
	for _, ref := range conflict.Refs {
		kinds[ref.Kind] = true
	}
	for _, kind := range []string{"route_rule", "price_override", "affinity_manual"} {
		if !kinds[kind] {
			t.Fatalf("purge blockers = %+v, missing %s", conflict.Refs, kind)
		}
	}

	mustExec("delete from model_route_rules where id=$1", blockRouteID)
	mustExec("delete from model_prices where model_id=$1", modelID)
	mustExec("delete from conversation_affinity_fallbacks where downstream_key_id=$1", keyID)
	mustExec("delete from conversation_affinity_bindings where downstream_key_id=$1 and prompt_cache_key='arc-prompt' and source='manual_seed'", keyID)
	if err = s.PurgeUpstream(ctx, upstreamID, new("cleanup"), Audit{
		Actor: "tester", Action: "upstream.purge", TargetType: "upstream", TargetID: &upstreamID,
	}); err != nil {
		t.Fatalf("purge: %v", err)
	}
	if _, err = s.UpstreamIncludingArchived(ctx, upstreamID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("purged upstream still readable: %v", err)
	}
	requireChildCounts(t, upstreamChildCounts(t, ctx, s, upstreamID), map[string]int{
		"upstream_models": 0, "upstream_model_catalog": 0, "upstream_model_sync_runs": 0,
		"upstream_model_policies": 0, "conversation_affinity_bindings": 0,
	})

	var usageCount, marksCount, timelineCount int
	if err := s.Pool.QueryRow(ctx, "select count(*) from usage_events where upstream_id=$1", upstreamID).Scan(&usageCount); err != nil {
		t.Fatal(err)
	}
	if err := s.Pool.QueryRow(ctx, "select count(*) from price_source_sync_marks where model_id=$1", modelID).Scan(&marksCount); err != nil {
		t.Fatal(err)
	}
	if err := s.Pool.QueryRow(ctx, "select count(*) from price_timelines where id=$1", timelineID).Scan(&timelineCount); err != nil {
		t.Fatal(err)
	}
	if usageCount != 1 || marksCount != 1 || timelineCount != 1 {
		t.Fatalf("history after purge = usage:%d marks:%d timeline:%d, want 1 each", usageCount, marksCount, timelineCount)
	}
	var revisions int
	if err := s.Pool.QueryRow(ctx, "select count(*) from price_revisions r join model_price_ledger_bindings b on b.ledger_id=r.ledger_id where b.model_id=$1", modelID).Scan(&revisions); err != nil {
		t.Fatal(err)
	}
	if revisions < 2 {
		t.Fatalf("price revisions after purge = %d, want at least 2", revisions)
	}
	var audits int
	if err := s.Pool.QueryRow(ctx, "select count(*) from audit_events where target_id=$1", upstreamID).Scan(&audits); err != nil {
		t.Fatal(err)
	}
	if audits < 4 {
		t.Fatalf("audit events after purge = %d, want at least 4", audits)
	}
	var payload []byte
	if err := s.Pool.QueryRow(ctx, `select payload from audit_events
where target_id=$1 and action='upstream.archive' order by created_at limit 1`, upstreamID).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	var auditPayload map[string]any
	if err := json.Unmarshal(payload, &auditPayload); err != nil {
		t.Fatalf("archive audit payload: %v (%s)", err, payload)
	}
	if auditPayload["reason"] != "maintenance" || auditPayload["before"] == nil {
		t.Fatalf("archive audit payload = %s", payload)
	}
	if strings.Contains(string(payload), "cipher") {
		t.Fatalf("archive audit payload leaked a credential field: %s", payload)
	}
}
