package cores

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

// TestSnapshotExcludesArchivedModelsAndKeysIntegration proves the published
// configuration never exposes an archived model, key or route target, while the
// live rows stay in the snapshot.
func TestSnapshotExcludesArchivedModelsAndKeysIntegration(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	repo, err := store.Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(repo.Close)

	suffix := uuid.NewString()[:8]
	instance, versionID, upstreamID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	activeModel, archivedModel, bindingModel := "snap-active-"+suffix, "snap-archived-"+suffix, "snap-binding-"+suffix
	activeKey, archivedKey := uuid.NewString(), uuid.NewString()
	activeRoute, archivedRoute := uuid.NewString(), uuid.NewString()
	audit := func(action, kind, id string) store.Audit {
		return store.Audit{Actor: "tester", Action: action, TargetType: kind, TargetID: &id, Payload: []byte(`{}`)}
	}
	t.Cleanup(func() {
		cleanup, done := context.WithTimeout(context.Background(), 30*time.Second)
		defer done()
		for _, step := range []struct {
			sql  string
			args []any
		}{
			{"delete from audit_events where target_id=any($1::text[])", []any{[]string{activeModel, archivedModel, bindingModel, activeKey, archivedKey, activeRoute, archivedRoute, upstreamID}}},
			{"delete from upstream_models where upstream_id=$1", []any{upstreamID}},
			{"delete from model_route_rules where id=any($1::text[]::uuid[])", []any{[]string{activeRoute, archivedRoute}}},
			{"delete from price_timeline_segments where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=any($1::text[]))", []any{[]string{activeModel, archivedModel, bindingModel}}},
			{"delete from price_timeline_versions where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=any($1::text[]))", []any{[]string{activeModel, archivedModel, bindingModel}}},
			{"delete from price_timelines where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=any($1::text[]))", []any{[]string{activeModel, archivedModel, bindingModel}}},
			{"delete from models where model_id=any($1::text[])", []any{[]string{activeModel, archivedModel, bindingModel}}},
			{"delete from price_revisions where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=any($1::text[]))", []any{[]string{activeModel, archivedModel, bindingModel}}},
			{"with b as (delete from model_price_ledger_bindings where model_id=any($1::text[]) returning ledger_id) delete from price_ledgers where id in (select ledger_id from b)", []any{[]string{activeModel, archivedModel, bindingModel}}},
			{"delete from downstream_api_keys where id=any($1::text[]::uuid[])", []any{[]string{activeKey, archivedKey}}},
			{"delete from upstreams where id=$1", []any{upstreamID}},
			{"delete from system_state where key in ('core_config_generation','core_config_generation:'||$1)", []any{instance}},
			{"delete from core_instances where id=$1", []any{instance}},
			{"delete from core_versions where id=$1", []any{versionID}},
		} {
			if _, err := repo.Pool.Exec(cleanup, step.sql, step.args...); err != nil {
				t.Logf("cleanup %q: %v", step.sql, err)
			}
		}
	})

	if _, err := repo.Pool.Exec(ctx, `insert into core_versions(id,version,image_ref,protocol_version,config_schema_min,config_schema_max)
values($1,$2,'image',1,2,2)`, versionID, "snap-"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Pool.Exec(ctx, `insert into core_instances(id,version_id,container_name,address,state,control_status)
values($1,$2,$3,'snap:8080','running',$4::jsonb)`, instance, versionID, "snap-"+suffix,
		`{"features":["model_name_routing"]}`); err != nil {
		t.Fatal(err)
	}
	sealed, nonce, err := auth.Encrypt(make([]byte, 32), "sk-snap")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Pool.Exec(ctx, `insert into upstreams(id,name,base_url,api_key_ciphertext,api_key_nonce,api_key_hint)
values($1,$2,'https://snap.example.test',$3,$4,'hint')`, upstreamID, "snap-upstream-"+suffix, sealed, nonce); err != nil {
		t.Fatal(err)
	}

	input, output := 1.0, 2.0
	billing := store.Billing{Input: &input, Output: &output}
	for _, id := range []string{activeModel, archivedModel, bindingModel} {
		if _, err := repo.SaveModel(ctx, store.Model{ID: id, Enabled: true, Kind: "chat", Billing: billing}, true, audit("model.create", "model", id)); err != nil {
			t.Fatalf("create model %s: %v", id, err)
		}
	}
	if _, err := repo.Pool.Exec(ctx, `insert into upstream_models(upstream_id,upstream_model_id,model_id,enabled)
values($1,$2,$3,true),($1,$4,$5,true)`, upstreamID, "snap-active-cap-"+suffix, activeModel, "snap-archived-cap-"+suffix, archivedModel); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Pool.Exec(ctx, `insert into upstream_models(upstream_id,upstream_model_id,model_id,enabled,archived_at,archived_by,archive_reason)
values($1,$2,$3,true,now(),'tester','removed from upstream editor')`, upstreamID, "snap-binding-cap-"+suffix, bindingModel); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{activeKey, archivedKey} {
		hash := make([]byte, 32)
		copy(hash, uuid.NewString())
		if _, err := repo.SaveKey(ctx, store.Key{ID: id, Name: "snap-key", Prefix: "tn-", Enabled: true, Allowed: []string{"*"}, MaxInflight: 64, Hash: hash}, true, audit("downstream_key.create", "downstream_key", id)); err != nil {
			t.Fatalf("create key %s: %v", id, err)
		}
	}
	if _, err := repo.SaveRoute(ctx, store.ModelRoute{ID: activeRoute, Pattern: "snap-active-alias-" + suffix, MatchType: "exact", TargetModelID: activeModel, Enabled: true}, true, audit("model_route.create", "model_route", activeRoute)); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.SaveRoute(ctx, store.ModelRoute{ID: archivedRoute, Pattern: "snap-archived-alias-" + suffix, MatchType: "exact", TargetModelID: archivedModel, Enabled: true}, true, audit("model_route.create", "model_route", archivedRoute)); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.ArchiveModel(ctx, archivedModel, nil, audit("model.archive", "model", archivedModel)); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.ArchiveKey(ctx, archivedKey, nil, audit("downstream_key.archive", "downstream_key", archivedKey)); err != nil {
		t.Fatal(err)
	}

	snapshot, err := (&Snapshots{DB: repo.Pool, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080"}).Build(ctx, instance, false)
	if err != nil {
		t.Fatalf("build snapshot: %v", err)
	}
	var body struct {
		Models []struct {
			ModelID string `json:"model_id"`
		} `json:"models"`
		Keys []struct {
			ID string `json:"id"`
		} `json:"downstream_keys"`
		Routes []struct {
			TargetModelID string `json:"target_model_id"`
		} `json:"model_routes"`
		Capabilities []struct {
			ModelID string `json:"model_id"`
		} `json:"upstream_models"`
	}
	if err := json.Unmarshal(snapshot.Body, &body); err != nil {
		t.Fatal(err)
	}
	models := map[string]bool{}
	for _, m := range body.Models {
		models[m.ModelID] = true
	}
	if !models[activeModel] || models[archivedModel] {
		t.Fatalf("snapshot models = %v, want only %s", models, activeModel)
	}
	keys := map[string]bool{}
	for _, k := range body.Keys {
		keys[k.ID] = true
	}
	if !keys[activeKey] || keys[archivedKey] {
		t.Fatalf("snapshot keys = %v, want only %s", keys, activeKey)
	}
	targets := map[string]bool{}
	for _, r := range body.Routes {
		targets[r.TargetModelID] = true
	}
	if !targets[activeModel] || targets[archivedModel] {
		t.Fatalf("snapshot route targets = %v, want only %s", targets, activeModel)
	}
	capabilities := map[string]bool{}
	for _, c := range body.Capabilities {
		capabilities[c.ModelID] = true
	}
	if !capabilities[activeModel] || capabilities[archivedModel] {
		t.Fatalf("snapshot capabilities = %v, want only %s", capabilities, activeModel)
	}
	if capabilities[bindingModel] {
		t.Fatalf("archived binding survived the snapshot: %v", capabilities)
	}
}
