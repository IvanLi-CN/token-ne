package store

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/google/uuid"
)

func archiveTestStore(t *testing.T) (context.Context, *Store) {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	t.Cleanup(cancel)
	s, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return ctx, s
}

func archiveHash() []byte {
	h := make([]byte, 32)
	copy(h, uuid.NewString())
	return h
}

func archiveAudit(action, kind, id string) Audit {
	return Audit{Actor: "tester", Action: action, TargetType: kind, TargetID: &id, Payload: []byte(`{}`)}
}

func insertArchiveUpstream(t *testing.T, ctx context.Context, s *Store, name string) string {
	t.Helper()
	id := uuid.NewString()
	sealed, nonce, err := auth.Encrypt(make([]byte, 32), "sk-archive")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into upstreams(id,name,base_url,api_key_ciphertext,api_key_nonce,api_key_hint)
values($1,$2,'https://example.test',$3,$4,'hint')`, id, name, sealed, nonce); err != nil {
		t.Fatal(err)
	}
	return id
}

// TestModelArchiveRestorePurgeIntegration proves archive keeps the model,
// price history and references, restore only clears the archive fields, purge
// blocks on live references and otherwise removes only the model and its owned
// affinity bindings.
func TestModelArchiveRestorePurgeIntegration(t *testing.T) {
	ctx, s := archiveTestStore(t)
	suffix := uuid.NewString()[:8]
	modelID := "archive-model-" + suffix
	upstreamID := insertArchiveUpstream(t, ctx, s, "archive-upstream-"+suffix)
	keyID := uuid.NewString()
	routeID := uuid.NewString()
	prompt := "archive-prompt-" + suffix
	eventID := uuid.NewString()
	t.Cleanup(func() {
		cleanup, done := context.WithTimeout(context.Background(), 30*time.Second)
		defer done()
		for _, step := range []struct {
			sql  string
			args []any
		}{
			{"delete from usage_events where event_id=$1", []any{eventID}},
			{"delete from audit_events where target_id=$1", []any{modelID}},
			{"delete from conversation_affinity_bindings where downstream_key_id=$1", []any{keyID}},
			{"delete from conversation_affinity_fallbacks where downstream_key_id=$1", []any{keyID}},
			{"delete from conversation_affinity_epochs where downstream_key_id=$1", []any{keyID}},
			{"delete from model_route_rules where id=$1", []any{routeID}},
			{"delete from model_prices where model_id=$1", []any{modelID}},
			{"delete from price_timeline_segments where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=$1)", []any{modelID}},
			{"delete from price_timeline_versions where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=$1)", []any{modelID}},
			{"delete from price_timelines where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=$1)", []any{modelID}},
			{"delete from upstream_models where model_id=$1", []any{modelID}},
			{"delete from models where model_id=$1", []any{modelID}},
			{"delete from price_revisions where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=$1)", []any{modelID}},
			{"with b as (delete from model_price_ledger_bindings where model_id=$1 returning ledger_id) delete from price_ledgers where id in (select ledger_id from b)", []any{modelID}},
			{"delete from price_source_sync_marks where model_id=$1", []any{modelID}},
			{"delete from downstream_api_keys where id=$1", []any{keyID}},
			{"delete from upstreams where id=$1", []any{upstreamID}},
		} {
			if _, err := s.Pool.Exec(cleanup, step.sql, step.args...); err != nil {
				t.Logf("cleanup %q: %v", step.sql, err)
			}
		}
	})

	created, err := s.SaveModel(ctx, Model{ID: modelID, Enabled: true, Kind: "chat", Billing: Billing{Input: price(1.25), Cached: price(0.5), Output: price(2.5)}}, true, archiveAudit("model.create", "model", modelID))
	if err != nil {
		t.Fatalf("create model: %v", err)
	}
	createdAt, timelineVersion := created.Created, created.TimelineVersion
	if _, err := s.SaveKey(ctx, Key{ID: keyID, Name: "archive-key", Prefix: "tn-", Enabled: true, Allowed: []string{"*"}, MaxInflight: 64, Hash: archiveHash()}, true, archiveAudit("downstream_key.create", "downstream_key", keyID)); err != nil {
		t.Fatalf("create key: %v", err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into upstream_models(upstream_id,upstream_model_id,model_id,enabled)
values($1,$2,$3,true)`, upstreamID, modelID, modelID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into model_route_rules(id,pattern,match_type,target_model_id,position,enabled)
values($1,$2,'exact',$3,0,true)`, routeID, "alias-"+suffix, modelID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveUpstreamPrice(ctx, modelID, upstreamID, Billing{Input: price(2), Output: price(3)}, false, false, archiveAudit("price.update", "model", modelID)); err != nil {
		t.Fatalf("create override: %v", err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into conversation_affinity_epochs(downstream_key_id,prompt_cache_key) values($1,$2)`, keyID, prompt); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into conversation_affinity_fallbacks(downstream_key_id,prompt_cache_key,upstream_id) values($1,$2,$3)`, keyID, prompt, upstreamID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into conversation_affinity_bindings(downstream_key_id,prompt_cache_key,resolved_model_id,requested_model,upstream_id,source)
values($1,$2,$3,$4,$5,'automatic')`, keyID, prompt, modelID, modelID, upstreamID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,downstream_key_id,upstream_id,endpoint,requested_model,resolved_model,stream,outcome)
values($1,$2,now(),'archive-test','archive-test',$3,$4,'/v1/chat/completions',$5,$5,false,'success')`,
		eventID, uuid.NewString(), keyID, upstreamID, modelID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into price_source_sync_marks(source_id,source_model_id,model_id) values($1,$2,$3)`, "archive-source-"+suffix, suffix, modelID); err != nil {
		t.Fatal(err)
	}

	archived, err := s.ArchiveModel(ctx, modelID, ptr("duplicate"), archiveAudit("model.archive", "model", modelID))
	if err != nil {
		t.Fatalf("archive model: %v", err)
	}
	if archived.ArchivedAt == nil || archived.ArchivedBy == nil || *archived.ArchivedBy != "tester" || archived.ArchiveReason == nil || *archived.ArchiveReason != "duplicate" {
		t.Fatalf("archive fields = %+v", archived)
	}
	if !archived.Enabled {
		t.Fatal("archive changed enabled")
	}
	if _, err := s.Model(ctx, modelID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("live model read = %v, want not found", err)
	}
	if got, err := s.ModelIncludingArchived(ctx, modelID); err != nil || got.ArchivedAt == nil {
		t.Fatalf("archived model read = %+v, %v", got, err)
	}
	for _, query := range []string{
		"select count(*) from upstream_models where model_id=$1",
		"select count(*) from model_route_rules where target_model_id=$1",
		"select count(*) from model_prices where model_id=$1",
		"select count(*) from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=$1",
		"select count(*) from conversation_affinity_bindings where resolved_model_id=$1",
	} {
		var count int
		if err := s.Pool.QueryRow(ctx, query, modelID).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count == 0 {
			t.Fatalf("%q returned no retained row", query)
		}
	}
	var auditPayload string
	if err := s.Pool.QueryRow(ctx, `select payload::text from audit_events where target_id=$1 and action='model.archive' order by created_at desc limit 1`, modelID).Scan(&auditPayload); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(auditPayload, `"before"`) || !strings.Contains(auditPayload, `"duplicate"`) {
		t.Fatalf("archive audit payload = %s", auditPayload)
	}

	// Repeating archive is idempotent and keeps the original reason.
	again, err := s.ArchiveModel(ctx, modelID, ptr("second"), archiveAudit("model.archive", "model", modelID))
	if err != nil {
		t.Fatal(err)
	}
	if again.ArchiveReason == nil || *again.ArchiveReason != "duplicate" {
		t.Fatalf("repeated archive reason = %v", again.ArchiveReason)
	}

	if _, err := s.RestoreModel(ctx, modelID, nil, archiveAudit("model.restore", "model", modelID)); err != nil {
		t.Fatalf("restore model: %v", err)
	}
	restored, err := s.Model(ctx, modelID)
	if err != nil {
		t.Fatal(err)
	}
	if restored.ArchivedAt != nil || restored.ArchivedBy != nil || restored.ArchiveReason != nil {
		t.Fatalf("restore left archive fields: %+v", restored)
	}
	if !restored.Enabled || !restored.Created.Equal(createdAt) || restored.TimelineVersion != timelineVersion {
		t.Fatalf("restore changed model state: enabled=%v created=%s version=%d", restored.Enabled, restored.Created, restored.TimelineVersion)
	}
	if _, err := s.RestoreModel(ctx, modelID, nil, archiveAudit("model.restore", "model", modelID)); !errors.Is(err, ErrConflict) {
		t.Fatalf("restore active = %v, want conflict", err)
	}
	if err := s.PurgeModel(ctx, modelID, nil, archiveAudit("model.purge", "model", modelID)); !errors.Is(err, ErrConflict) {
		t.Fatalf("purge active = %v, want conflict", err)
	}

	if _, err := s.ArchiveModel(ctx, modelID, nil, archiveAudit("model.archive", "model", modelID)); err != nil {
		t.Fatal(err)
	}
	var conflict *ReferenceConflict
	if err := s.PurgeModel(ctx, modelID, nil, archiveAudit("model.purge", "model", modelID)); !errors.As(err, &conflict) {
		t.Fatalf("purge referenced model = %v, want ReferenceConflict", err)
	}
	if len(conflict.Refs) != 3 {
		t.Fatalf("purge references = %+v, want capability/route/price", conflict.Refs)
	}
	for _, statement := range []string{
		"delete from model_route_rules where target_model_id=$1",
		"delete from model_prices where model_id=$1",
		"delete from upstream_models where model_id=$1",
	} {
		if _, err := s.Pool.Exec(ctx, statement, modelID); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.PurgeModel(ctx, modelID, nil, archiveAudit("model.purge", "model", modelID)); err != nil {
		t.Fatalf("purge model: %v", err)
	}
	if _, err := s.ModelIncludingArchived(ctx, modelID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("purged model read = %v, want not found", err)
	}
	for _, query := range []string{
		"select count(*) from price_revisions r join model_price_ledger_bindings b on b.ledger_id=r.ledger_id where b.model_id=$1",
		"select count(*) from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=$1",
	} {
		var count int
		if err := s.Pool.QueryRow(ctx, query, modelID).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count == 0 {
			t.Fatalf("%q lost retained history", query)
		}
	}
	var retainedUsage int
	if err := s.Pool.QueryRow(ctx, "select count(*) from usage_events where event_id=$1", eventID).Scan(&retainedUsage); err != nil {
		t.Fatal(err)
	}
	if retainedUsage == 0 {
		t.Fatal("purge removed the usage fact")
	}
	var marks int
	if err := s.Pool.QueryRow(ctx, "select count(*) from price_source_sync_marks where model_id=$1", modelID).Scan(&marks); err != nil {
		t.Fatal(err)
	}
	if marks == 0 {
		t.Fatal("purge removed price-source sync marks")
	}
	var bindings int
	if err := s.Pool.QueryRow(ctx, "select count(*) from conversation_affinity_bindings where resolved_model_id=$1", modelID).Scan(&bindings); err != nil {
		t.Fatal(err)
	}
	if bindings != 0 {
		t.Fatalf("purge left %d affinity bindings", bindings)
	}
	var audits int
	if err := s.Pool.QueryRow(ctx, "select count(*) from audit_events where target_id=$1 and action in ('model.archive','model.restore','model.purge')", modelID).Scan(&audits); err != nil {
		t.Fatal(err)
	}
	if audits == 0 {
		t.Fatal("purge removed archive audit facts")
	}
}

// TestModelRecreateRevivesArchivedRowIntegration proves a create with an
// archived model_id revives the same row and appends a new timeline version
// backed by the submitted billing instead of reusing the archived price.
func TestModelRecreateRevivesArchivedRowIntegration(t *testing.T) {
	ctx, s := archiveTestStore(t)
	modelID := "revive-model-" + uuid.NewString()[:8]
	t.Cleanup(func() {
		cleanup, done := context.WithTimeout(context.Background(), 30*time.Second)
		defer done()
		for _, statement := range []string{
			"delete from audit_events where target_id='" + modelID + "'",
			"delete from price_timeline_segments where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id='" + modelID + "')",
			"delete from price_timeline_versions where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id='" + modelID + "')",
			"delete from price_timelines where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id='" + modelID + "')",
			"delete from models where model_id='" + modelID + "'",
			"delete from price_revisions where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id='" + modelID + "')",
			"with b as (delete from model_price_ledger_bindings where model_id='" + modelID + "' returning ledger_id) delete from price_ledgers where id in (select ledger_id from b)",
		} {
			if _, err := s.Pool.Exec(cleanup, statement); err != nil {
				t.Logf("cleanup %q: %v", statement, err)
			}
		}
	})
	first, err := s.SaveModel(ctx, Model{ID: modelID, Enabled: true, Kind: "chat", Billing: Billing{Input: price(1), Output: price(2)}}, true, archiveAudit("model.create", "model", modelID))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.ArchiveModel(ctx, modelID, ptr("retire"), archiveAudit("model.archive", "model", modelID)); err != nil {
		t.Fatal(err)
	}
	revived, err := s.SaveModel(ctx, Model{ID: modelID, Enabled: true, Kind: "chat", Billing: Billing{Input: price(7), Cached: price(3), Output: price(9)}}, true, archiveAudit("model.create", "model", modelID))
	if err != nil {
		t.Fatalf("revive model: %v", err)
	}
	if !revived.Created.Equal(first.Created) {
		t.Fatalf("revive created_at = %s, want %s", revived.Created, first.Created)
	}
	if revived.ArchivedAt != nil {
		t.Fatal("revive left archived_at set")
	}
	if revived.TimelineVersion <= first.TimelineVersion {
		t.Fatalf("revive timeline version = %d, want > %d", revived.TimelineVersion, first.TimelineVersion)
	}
	if revived.CurrentPrice == nil || revived.CurrentPrice.Input == nil || *revived.CurrentPrice.Input != 7 {
		t.Fatalf("revived current price = %+v, want submitted billing", revived.CurrentPrice)
	}
	var revisions, segments int
	if err := s.Pool.QueryRow(ctx, "select count(*) from price_revisions r join model_price_ledger_bindings b on b.ledger_id=r.ledger_id where b.model_id=$1", modelID).Scan(&revisions); err != nil {
		t.Fatal(err)
	}
	if err := s.Pool.QueryRow(ctx, "select count(*) from price_timeline_segments s join price_timelines t on t.id=s.timeline_id join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=$1", modelID).Scan(&segments); err != nil {
		t.Fatal(err)
	}
	if revisions < 2 || segments < 2 {
		t.Fatalf("revive revisions=%d segments=%d, want history retained plus new incarnation", revisions, segments)
	}
}

// TestKeyArchiveRestorePurgeIntegration proves archive keeps the hash and
// affinity rows, restore clears only the archive fields, and purge removes the
// key with its owned affinity state while usage and audit stay.
func TestKeyArchiveRestorePurgeIntegration(t *testing.T) {
	ctx, s := archiveTestStore(t)
	suffix := uuid.NewString()[:8]
	keyID := uuid.NewString()
	modelID := "key-model-" + suffix
	upstreamID := insertArchiveUpstream(t, ctx, s, "key-upstream-"+suffix)
	prompt := "key-prompt-" + suffix
	eventID := uuid.NewString()
	hash := archiveHash()
	t.Cleanup(func() {
		cleanup, done := context.WithTimeout(context.Background(), 30*time.Second)
		defer done()
		for _, step := range []struct {
			sql  string
			args []any
		}{
			{"delete from usage_events where event_id=$1", []any{eventID}},
			{"delete from audit_events where target_id=$1", []any{keyID}},
			{"delete from conversation_affinity_bindings where downstream_key_id=$1", []any{keyID}},
			{"delete from conversation_affinity_fallbacks where downstream_key_id=$1", []any{keyID}},
			{"delete from conversation_affinity_epochs where downstream_key_id=$1", []any{keyID}},
			{"delete from downstream_api_keys where id=$1", []any{keyID}},
			{"delete from price_timeline_segments where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=$1)", []any{modelID}},
			{"delete from price_timeline_versions where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=$1)", []any{modelID}},
			{"delete from price_timelines where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=$1)", []any{modelID}},
			{"delete from models where model_id=$1", []any{modelID}},
			{"delete from price_revisions where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=$1)", []any{modelID}},
			{"with b as (delete from model_price_ledger_bindings where model_id=$1 returning ledger_id) delete from price_ledgers where id in (select ledger_id from b)", []any{modelID}},
			{"delete from upstreams where id=$1", []any{upstreamID}},
		} {
			if _, err := s.Pool.Exec(cleanup, step.sql, step.args...); err != nil {
				t.Logf("cleanup %q: %v", step.sql, err)
			}
		}
	})
	if _, err := s.SaveModel(ctx, Model{ID: modelID, Enabled: true, Billing: Billing{Input: price(1)}}, true, archiveAudit("model.create", "model", modelID)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveKey(ctx, Key{ID: keyID, Name: "archive-key", Prefix: "tn-", Enabled: true, Allowed: []string{"*"}, MaxInflight: 64, Hash: hash}, true, archiveAudit("downstream_key.create", "downstream_key", keyID)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into conversation_affinity_epochs(downstream_key_id,prompt_cache_key) values($1,$2)`, keyID, prompt); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into conversation_affinity_fallbacks(downstream_key_id,prompt_cache_key,upstream_id) values($1,$2,$3)`, keyID, prompt, upstreamID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into conversation_affinity_bindings(downstream_key_id,prompt_cache_key,resolved_model_id,requested_model,upstream_id,source)
values($1,$2,$3,$4,$5,'automatic')`, keyID, prompt, modelID, modelID, upstreamID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,downstream_key_id,endpoint,requested_model,stream,outcome)
values($1,$2,now(),'archive-test','archive-test',$3,'/v1/chat/completions',$4,false,'success')`,
		eventID, uuid.NewString(), keyID, modelID); err != nil {
		t.Fatal(err)
	}

	archived, err := s.ArchiveKey(ctx, keyID, ptr("rotated"), archiveAudit("downstream_key.archive", "downstream_key", keyID))
	if err != nil {
		t.Fatalf("archive key: %v", err)
	}
	if archived.ArchivedAt == nil || archived.ArchiveReason == nil || *archived.ArchiveReason != "rotated" || !archived.Enabled {
		t.Fatalf("archive key = %+v", archived)
	}
	if _, err := s.Key(ctx, keyID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("live key read = %v, want not found", err)
	}
	var keyAudit string
	if err := s.Pool.QueryRow(ctx, `select payload::text from audit_events where target_id=$1 and action='downstream_key.archive' order by created_at desc limit 1`, keyID).Scan(&keyAudit); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(keyAudit, `"before"`) || !strings.Contains(keyAudit, `"rotated"`) {
		t.Fatalf("key archive audit payload = %s", keyAudit)
	}
	if strings.Contains(keyAudit, "key_sha256") || strings.Contains(keyAudit, "plaintext") {
		t.Fatalf("key archive audit leaked credential fields: %s", keyAudit)
	}
	if got, err := s.KeyIncludingArchived(ctx, keyID); err != nil || got.ArchivedAt == nil {
		t.Fatalf("archived key read = %+v, %v", got, err)
	}
	var retained int
	if err := s.Pool.QueryRow(ctx, "select count(*) from conversation_affinity_bindings where downstream_key_id=$1", keyID).Scan(&retained); err != nil {
		t.Fatal(err)
	}
	if retained == 0 {
		t.Fatal("archive removed affinity rows")
	}
	if _, err := s.SaveKey(ctx, Key{ID: uuid.NewString(), Name: "duplicate", Prefix: "tn-", Enabled: true, Allowed: []string{"*"}, MaxInflight: 64, Hash: hash}, true, archiveAudit("downstream_key.create", "downstream_key", keyID)); !errors.Is(err, ErrConflict) {
		t.Fatalf("archived hash reuse = %v, want conflict", err)
	}

	if _, err := s.RestoreKey(ctx, keyID, nil, archiveAudit("downstream_key.restore", "downstream_key", keyID)); err != nil {
		t.Fatal(err)
	}
	restored, err := s.Key(ctx, keyID)
	if err != nil {
		t.Fatal(err)
	}
	if restored.ArchivedAt != nil || restored.ArchivedBy != nil || restored.ArchiveReason != nil {
		t.Fatalf("restore left archive fields: %+v", restored)
	}
	if _, err := s.RestoreKey(ctx, keyID, nil, archiveAudit("downstream_key.restore", "downstream_key", keyID)); !errors.Is(err, ErrConflict) {
		t.Fatalf("restore active key = %v, want conflict", err)
	}
	if err := s.PurgeKey(ctx, keyID, nil, archiveAudit("downstream_key.purge", "downstream_key", keyID)); !errors.Is(err, ErrConflict) {
		t.Fatalf("purge active key = %v, want conflict", err)
	}

	if _, err := s.ArchiveKey(ctx, keyID, nil, archiveAudit("downstream_key.archive", "downstream_key", keyID)); err != nil {
		t.Fatal(err)
	}
	if err := s.PurgeKey(ctx, keyID, nil, archiveAudit("downstream_key.purge", "downstream_key", keyID)); err != nil {
		t.Fatalf("purge key: %v", err)
	}
	if _, err := s.KeyIncludingArchived(ctx, keyID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("purged key read = %v, want not found", err)
	}
	for _, query := range []string{
		"select count(*) from conversation_affinity_epochs where downstream_key_id=$1",
		"select count(*) from conversation_affinity_fallbacks where downstream_key_id=$1",
		"select count(*) from conversation_affinity_bindings where downstream_key_id=$1",
	} {
		var count int
		if err := s.Pool.QueryRow(ctx, query, keyID).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 0 {
			t.Fatalf("%q left %d rows", query, count)
		}
	}
	var usage, audits int
	if err := s.Pool.QueryRow(ctx, "select count(*) from usage_events where event_id=$1", eventID).Scan(&usage); err != nil {
		t.Fatal(err)
	}
	if err := s.Pool.QueryRow(ctx, "select count(*) from audit_events where target_id=$1 and action in ('downstream_key.archive','downstream_key.restore','downstream_key.purge')", keyID).Scan(&audits); err != nil {
		t.Fatal(err)
	}
	if usage != 1 || audits == 0 {
		t.Fatalf("purge key usage=%d audits=%d, want retained facts", usage, audits)
	}
}

// TestUsageIngestExcludesArchivedModelsAndKeysIntegration proves an archived
// key is rejected by reference validation and an archived model no longer
// resolves a live price, while an active model still prices its event.
func TestUsageIngestExcludesArchivedModelsAndKeysIntegration(t *testing.T) {
	ctx, s := archiveTestStore(t)
	suffix := uuid.NewString()[:8]
	version, versionID, instance := "archive-usage-"+suffix, uuid.NewString(), uuid.NewString()
	activeModel, archivedModel := "usage-active-"+suffix, "usage-archived-"+suffix
	activeKey, archivedKey := uuid.NewString(), uuid.NewString()
	events := []string{uuid.NewString(), uuid.NewString(), uuid.NewString()}
	t.Cleanup(func() {
		cleanup, done := context.WithTimeout(context.Background(), 30*time.Second)
		defer done()
		for _, step := range []struct {
			sql  string
			args []any
		}{
			{"delete from usage_events where event_id=any($1::text[]::uuid[])", []any{events}},
			{"delete from audit_events where target_id=any($1::text[])", []any{[]string{activeModel, archivedModel, activeKey, archivedKey}}},
			{"delete from price_timeline_segments where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=any($1::text[]))", []any{[]string{activeModel, archivedModel}}},
			{"delete from price_timeline_versions where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=any($1::text[]))", []any{[]string{activeModel, archivedModel}}},
			{"delete from price_timelines where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=any($1::text[]))", []any{[]string{activeModel, archivedModel}}},
			{"delete from models where model_id=any($1::text[])", []any{[]string{activeModel, archivedModel}}},
			{"delete from price_revisions where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=any($1::text[]))", []any{[]string{activeModel, archivedModel}}},
			{"with b as (delete from model_price_ledger_bindings where model_id=any($1::text[]) returning ledger_id) delete from price_ledgers where id in (select ledger_id from b)", []any{[]string{activeModel, archivedModel}}},
			{"delete from downstream_api_keys where id=any($1::text[]::uuid[])", []any{[]string{activeKey, archivedKey}}},
			{"delete from core_instances where id=$1", []any{instance}},
			{"delete from core_versions where id=$1", []any{versionID}},
		} {
			if _, err := s.Pool.Exec(cleanup, step.sql, step.args...); err != nil {
				t.Logf("cleanup %q: %v", step.sql, err)
			}
		}
	})
	if _, err := s.Pool.Exec(ctx, `insert into core_versions(id,version,image_ref,protocol_version,config_schema_min,config_schema_max)
values($1,$2,'image',1,2,2)`, versionID, version); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into core_instances(id,version_id,container_name,address,state)
values($1,$2,$3,'usage:8080','running')`, instance, versionID, "usage-"+suffix); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{activeModel, archivedModel} {
		if _, err := s.SaveModel(ctx, Model{ID: id, Enabled: true, Billing: Billing{Input: price(1), Output: price(2)}}, true, archiveAudit("model.create", "model", id)); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{activeKey, archivedKey} {
		if _, err := s.SaveKey(ctx, Key{ID: id, Name: "usage-key", Prefix: "tn-", Enabled: true, Allowed: []string{"*"}, MaxInflight: 64, Hash: archiveHash()}, true, archiveAudit("downstream_key.create", "downstream_key", id)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.ArchiveModel(ctx, archivedModel, nil, archiveAudit("model.archive", "model", archivedModel)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ArchiveKey(ctx, archivedKey, nil, archiveAudit("downstream_key.archive", "downstream_key", archivedKey)); err != nil {
		t.Fatal(err)
	}
	makeEvent := func(eventID, key, model string) usage.Event {
		input, output := int64(100), int64(50)
		endpoint := "/v1/chat/completions"
		return usage.Event{
			EventID: eventID, RequestID: uuid.NewString(), OccurredAt: time.Now().UTC(),
			CoreVersion: &version, CoreInstance: &instance, Endpoint: &endpoint,
			DownstreamKeyID: &key, RequestedModel: &model, Outcome: "success", AttemptCount: 1,
			InputTokens: &input, OutputTokens: &output, TextInputTokens: &input, TextOutputTokens: &output,
		}
	}
	result, err := s.IngestUsage(ctx, usage.Batch{Instance: instance, Events: []usage.Event{makeEvent(events[0], archivedKey, activeModel)}})
	if err != nil {
		t.Fatalf("archived key ingest: %v", err)
	}
	if len(result.Inserted) != 1 || result.Inserted[0].DownstreamKeyID == nil || *result.Inserted[0].DownstreamKeyID != archivedKey {
		t.Fatalf("archived key attribution = %+v", result.Inserted)
	}
	result, err = s.IngestUsage(ctx, usage.Batch{Instance: instance, Events: []usage.Event{makeEvent(events[1], activeKey, archivedModel)}})
	if err != nil {
		t.Fatalf("archived model ingest: %v", err)
	}
	if len(result.Inserted) != 1 || result.Inserted[0].Cost != nil {
		t.Fatalf("archived model price = %+v, want no live price", result.Inserted)
	}
	result, err = s.IngestUsage(ctx, usage.Batch{Instance: instance, Events: []usage.Event{makeEvent(events[2], activeKey, activeModel)}})
	if err != nil {
		t.Fatalf("active model ingest: %v", err)
	}
	if len(result.Inserted) != 1 || result.Inserted[0].Cost == nil {
		t.Fatalf("active model price = %+v, want a cost", result.Inserted)
	}
}

// TestLiveRoutingCandidatesExcludeArchivedModelsIntegration proves a stale core
// asking for an archived model gets no candidate even though its upstream
// binding and live upstream still exist.
func TestLiveRoutingCandidatesExcludeArchivedModelsIntegration(t *testing.T) {
	ctx, s := archiveTestStore(t)
	suffix := uuid.NewString()[:8]
	activeModel, archivedModel := "live-active-"+suffix, "live-archived-"+suffix
	upstreamID := insertArchiveUpstream(t, ctx, s, "live-upstream-"+suffix)
	t.Cleanup(func() {
		cleanup, done := context.WithTimeout(context.Background(), 30*time.Second)
		defer done()
		for _, step := range []struct {
			sql  string
			args []any
		}{
			{"delete from audit_events where target_id=any($1::text[])", []any{[]string{activeModel, archivedModel}}},
			{"delete from upstream_models where upstream_id=$1", []any{upstreamID}},
			{"delete from price_timeline_segments where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=any($1::text[]))", []any{[]string{activeModel, archivedModel}}},
			{"delete from price_timeline_versions where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=any($1::text[]))", []any{[]string{activeModel, archivedModel}}},
			{"delete from price_timelines where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=any($1::text[]))", []any{[]string{activeModel, archivedModel}}},
			{"delete from models where model_id=any($1::text[])", []any{[]string{activeModel, archivedModel}}},
			{"delete from price_revisions where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=any($1::text[]))", []any{[]string{activeModel, archivedModel}}},
			{"with b as (delete from model_price_ledger_bindings where model_id=any($1::text[]) returning ledger_id) delete from price_ledgers where id in (select ledger_id from b)", []any{[]string{activeModel, archivedModel}}},
			{"delete from upstreams where id=$1", []any{upstreamID}},
		} {
			if _, err := s.Pool.Exec(cleanup, step.sql, step.args...); err != nil {
				t.Logf("cleanup %q: %v", step.sql, err)
			}
		}
	})
	for _, id := range []string{activeModel, archivedModel} {
		if _, err := s.SaveModel(ctx, Model{ID: id, Enabled: true, Billing: Billing{Input: price(1)}}, true, archiveAudit("model.create", "model", id)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.Pool.Exec(ctx, `insert into upstream_models(upstream_id,upstream_model_id,model_id,enabled)
values($1,$2,$3,true),($1,$4,$5,true)`, upstreamID, "live-active-cap-"+suffix, activeModel, "live-archived-cap-"+suffix, archivedModel); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ArchiveModel(ctx, archivedModel, nil, archiveAudit("model.archive", "model", archivedModel)); err != nil {
		t.Fatal(err)
	}
	candidates, err := s.LiveRoutingCandidates(ctx, []string{activeModel, archivedModel})
	if err != nil {
		t.Fatal(err)
	}
	if len(candidates[archivedModel]) != 0 {
		t.Fatalf("archived model candidates = %+v, want none", candidates[archivedModel])
	}
	if len(candidates[activeModel]) != 1 {
		t.Fatalf("active model candidates = %+v, want one", candidates[activeModel])
	}
}

// TestAffinityExcludesArchivedModelIntegration proves an archived model cannot
// resolve an exact binding or receive a new binding from an observation.
func TestAffinityExcludesArchivedModelIntegration(t *testing.T) {
	ctx, s := archiveTestStore(t)
	suffix := uuid.NewString()[:8]
	modelID := "affinity-model-" + suffix
	upstreamID := insertArchiveUpstream(t, ctx, s, "affinity-upstream-"+suffix)
	keyID, instanceID := uuid.NewString(), uuid.NewString()
	prompt, observePrompt := "affinity-prompt-"+suffix, "affinity-observe-"+suffix
	t.Cleanup(func() {
		cleanup, done := context.WithTimeout(context.Background(), 30*time.Second)
		defer done()
		for _, step := range []struct {
			sql  string
			args []any
		}{
			{"delete from conversation_affinity_observations where instance_id=$1", []any{instanceID}},
			{"delete from conversation_affinity_bindings where downstream_key_id=$1", []any{keyID}},
			{"delete from conversation_affinity_fallbacks where downstream_key_id=$1", []any{keyID}},
			{"delete from conversation_affinity_epochs where downstream_key_id=$1", []any{keyID}},
			{"delete from audit_events where target_id=any($1::text[])", []any{[]string{modelID}}},
			{"delete from price_timeline_segments where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=$1)", []any{modelID}},
			{"delete from price_timeline_versions where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=$1)", []any{modelID}},
			{"delete from price_timelines where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=$1)", []any{modelID}},
			{"delete from models where model_id=$1", []any{modelID}},
			{"delete from price_revisions where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=$1)", []any{modelID}},
			{"with b as (delete from model_price_ledger_bindings where model_id=$1 returning ledger_id) delete from price_ledgers where id in (select ledger_id from b)", []any{modelID}},
			{"delete from downstream_api_keys where id=$1", []any{keyID}},
			{"delete from upstreams where id=$1", []any{upstreamID}},
		} {
			if _, err := s.Pool.Exec(cleanup, step.sql, step.args...); err != nil {
				t.Logf("cleanup %q: %v", step.sql, err)
			}
		}
	})
	if _, err := s.SaveModel(ctx, Model{ID: modelID, Enabled: true, Billing: Billing{Input: price(1)}}, true, archiveAudit("model.create", "model", modelID)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveKey(ctx, Key{ID: keyID, Name: "affinity-key", Prefix: "tn-", Enabled: true, Allowed: []string{"*"}, MaxInflight: 64, Hash: archiveHash()}, true, archiveAudit("downstream_key.create", "downstream_key", keyID)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into conversation_affinity_epochs(downstream_key_id,prompt_cache_key) values($1,$2)`, keyID, prompt); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into conversation_affinity_fallbacks(downstream_key_id,prompt_cache_key,upstream_id) values($1,$2,$3)`, keyID, prompt, upstreamID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into conversation_affinity_bindings(downstream_key_id,prompt_cache_key,resolved_model_id,requested_model,upstream_id,source)
values($1,$2,$3,$3,$4,'automatic')`, keyID, prompt, modelID, upstreamID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ArchiveModel(ctx, modelID, nil, archiveAudit("model.archive", "model", modelID)); err != nil {
		t.Fatal(err)
	}
	resolution, err := s.ResolveAffinity(ctx, keyID, prompt, modelID)
	if err != nil {
		t.Fatal(err)
	}
	if resolution.Exact != nil {
		t.Fatalf("archived model exact binding = %+v, want nil", resolution.Exact)
	}
	if resolution.Fallback == nil {
		t.Fatal("archived model removed the live fallback")
	}
	observed, err := s.ObserveAffinity(ctx, AffinityObservation{
		InstanceID: instanceID, RequestID: uuid.NewString(),
		DownstreamKeyID: keyID, PromptCacheKey: observePrompt,
		ResolvedModelID: modelID, RequestedModel: modelID, UpstreamID: upstreamID,
		ObservedEpoch: 0, AffinitySource: "fresh", CompleteSuccess: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if observed.Applied || observed.Reason != "unknown_binding" {
		t.Fatalf("archived model observation = %+v, want unknown_binding", observed)
	}
	for _, query := range []string{
		"select count(*) from conversation_affinity_bindings where downstream_key_id=$1 and prompt_cache_key=$2",
		"select count(*) from conversation_affinity_epochs where downstream_key_id=$1 and prompt_cache_key=$2",
	} {
		var count int
		if err := s.Pool.QueryRow(ctx, query, keyID, observePrompt).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 0 {
			t.Fatalf("%q = %d, want no archived-model state", query, count)
		}
	}
}
