package cores

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

// TestSnapshotExcludesArchivedUpstreamIntegration proves that an archived
// upstream and every route or policy pinned to it leave the published body,
// while the child rows stay in the database for a later restore.
func TestSnapshotExcludesArchivedUpstreamIntegration(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	s, err := store.Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)

	suffix := uuid.NewString()[:8]
	instance, version := uuid.NewString(), uuid.NewString()
	upstreamID := uuid.NewString()
	routeID := uuid.NewString()
	modelID := "arc-snap-" + suffix
	master := make([]byte, 32)
	ciphertext, nonce, err := auth.Encrypt(master, "sk-archive")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Pool.Exec(ctx, "insert into core_versions(id,version,image_ref,protocol_version,config_schema_min,config_schema_max) values($1,$2,'image',1,2,2)", version, "v-"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Pool.Exec(ctx, `insert into core_instances(id,version_id,container_id,container_name,address,state,control_status)
 values($1,$2,$3,$4,$5,'running','{"features":[]}'::jsonb)`, instance, version, "container-"+suffix, "core-"+suffix, "core-"+suffix+":8080"); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Pool.Exec(ctx, `insert into upstreams(id,name,base_url,api_key_ciphertext,api_key_nonce,api_key_hint)
 values($1,$2,'https://example.test',$3,$4,'hint')`, upstreamID, "arc-snap-up-"+suffix, ciphertext, nonce); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Pool.Exec(ctx, `with l as (insert into price_ledgers(id,name) values(gen_random_uuid(),$1) returning id),
b as (insert into model_price_ledger_bindings(id,model_id,ledger_id,effective_at) select gen_random_uuid(),$1,l.id,'-infinity'::timestamptz from l),
r as (insert into price_revisions(id,ledger_id,scope,source,locked) select gen_random_uuid(),l.id,'global','manual',false from l returning id)
insert into models(model_id,enabled,billing_revision_id,price_ledger_id,price_ledger_bound_at)
select $1,true,r.id,l.id,'-infinity'::timestamptz from r,l`, modelID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cleanupCancel()
		for _, step := range []string{
			"delete from model_route_rules where id='" + routeID + "'",
			"delete from upstream_model_policies where upstream_id='" + upstreamID + "'",
			"delete from upstream_models where upstream_id='" + upstreamID + "'",
			"delete from core_instances where id='" + instance + "'",
			"delete from core_versions where id='" + version + "'",
			"delete from price_timeline_segments where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id='" + modelID + "')",
			"delete from price_timeline_versions where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id='" + modelID + "')",
			"delete from price_timelines where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id='" + modelID + "')",
			"delete from models where model_id='" + modelID + "'",
			"delete from price_revisions where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id='" + modelID + "')",
			"with b as (delete from model_price_ledger_bindings where model_id='" + modelID + "' returning ledger_id) delete from price_ledgers where id in (select ledger_id from b)",
			"delete from upstreams where id='" + upstreamID + "'",
		} {
			if _, execErr := s.Pool.Exec(cleanupCtx, step); execErr != nil {
				t.Logf("cleanup %q: %v", step, execErr)
			}
		}
	})
	audit := func(action, kind string) store.Audit {
		return store.Audit{Actor: "tester", Action: action, TargetType: kind}
	}
	if _, err = s.Pool.Exec(ctx, `insert into upstream_models(upstream_id,upstream_model_id,model_id,enabled) values($1,$2,$2,true)`, upstreamID, modelID); err != nil {
		t.Fatal(err)
	}
	route, err := s.SaveRoute(ctx, store.ModelRoute{
		Pattern: "arc-snap-route-" + suffix, MatchType: "exact", TargetModelID: modelID,
		UpstreamID: &upstreamID, Enabled: true,
	}, true, audit("model_route.create", "model_route"))
	if err != nil {
		t.Fatal(err)
	}
	routeID = route.ID
	if _, err = s.Pool.Exec(ctx, `insert into upstream_model_policies(upstream_id,default_action) values($1,'deny')`, upstreamID); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Pool.Exec(ctx, "update upstreams set archived_at=now(),archived_by='tester',archive_reason='snapshot' where id=$1", upstreamID); err != nil {
		t.Fatal(err)
	}

	snapshots := &Snapshots{DB: s.Pool, Master: master, Token: "token", BaseURL: "http://api:8080"}
	snapshot, err := snapshots.Build(ctx, instance, true)
	if err != nil {
		t.Fatalf("build archived snapshot: %v", err)
	}
	var body struct {
		Upstreams    []map[string]any `json:"upstreams"`
		Capabilities []map[string]any `json:"upstream_models"`
		Routes       []map[string]any `json:"model_routes"`
		Policies     []map[string]any `json:"upstream_policies"`
	}
	if err = json.Unmarshal(snapshot.Body, &body); err != nil {
		t.Fatal(err)
	}
	for _, u := range body.Upstreams {
		if u["id"] == upstreamID {
			t.Fatalf("archived upstream survived the snapshot: %s", snapshot.Body)
		}
	}
	for _, c := range body.Capabilities {
		if c["upstream_id"] == upstreamID {
			t.Fatalf("archived capability survived the snapshot: %s", snapshot.Body)
		}
	}
	for _, r := range body.Routes {
		if r["upstream_id"] == upstreamID {
			t.Fatalf("route pinned to the archived upstream survived: %s", snapshot.Body)
		}
	}
	for _, p := range body.Policies {
		if p["upstream_id"] == upstreamID {
			t.Fatalf("policy pinned to the archived upstream survived: %s", snapshot.Body)
		}
	}
	if strings.Contains(string(snapshot.Body), upstreamID) {
		t.Fatalf("archived upstream id leaked into the snapshot: %s", snapshot.Body)
	}

	if _, err = s.Pool.Exec(ctx, "update upstreams set archived_at=null,archived_by=null,archive_reason=null where id=$1", upstreamID); err != nil {
		t.Fatal(err)
	}
	snapshot, err = snapshots.Build(ctx, instance, true)
	if err != nil {
		t.Fatalf("build restored snapshot: %v", err)
	}
	if !strings.Contains(string(snapshot.Body), upstreamID) ||
		!strings.Contains(string(snapshot.Body), `"upstream_model_id":"`+modelID+`"`) ||
		!strings.Contains(string(snapshot.Body), `"pattern":"arc-snap-route-`+suffix+`"`) ||
		!strings.Contains(string(snapshot.Body), `"upstream_id":"`+upstreamID+`"`) {
		t.Fatalf("restored upstream missing from the snapshot: %s", snapshot.Body)
	}
	if err = ValidateSnapshot(snapshot.Body); err != nil {
		t.Fatalf("restored snapshot invalid: %v", err)
	}
}
