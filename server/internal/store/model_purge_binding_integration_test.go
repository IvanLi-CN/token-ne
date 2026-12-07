package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestModelPurgeArchivedBindingIntegration proves a tombstoned binding no
// longer blocks a model purge and is removed with the model, while a live
// binding still reports a capability conflict.
func TestModelPurgeArchivedBindingIntegration(t *testing.T) {
	ctx, s := archiveTestStore(t)
	suffix := uuid.NewString()[:8]
	upstreamID := insertArchiveUpstream(t, ctx, s, "purge-bind-up-"+suffix)
	archivedModel, liveModel := "purge-arch-"+suffix, "purge-live-"+suffix
	models := []string{archivedModel, liveModel}
	for _, id := range models {
		if _, err := s.SaveModel(ctx, Model{ID: id, Enabled: true, Kind: "chat"}, true, archiveAudit("model.create", "model", id)); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		for _, step := range []struct {
			sql  string
			args []any
		}{
			{"delete from audit_events where target_id=any($1::text[])", []any{models}},
			{"delete from upstream_models where upstream_id=$1", []any{upstreamID}},
			{"delete from upstreams where id=$1", []any{upstreamID}},
			{"delete from price_timeline_segments where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=any($1::text[]))", []any{models}},
			{"delete from price_timeline_versions where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=any($1::text[]))", []any{models}},
			{"delete from price_timelines where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=any($1::text[]))", []any{models}},
			{"delete from models where model_id=any($1::text[])", []any{models}},
			{"delete from price_revisions where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=any($1::text[]))", []any{models}},
			{"with b as (delete from model_price_ledger_bindings where model_id=any($1::text[]) returning ledger_id) delete from price_ledgers where id in (select ledger_id from b)", []any{models}},
		} {
			if _, err := s.Pool.Exec(cleanup, step.sql, step.args...); err != nil {
				t.Logf("cleanup %q: %v", step.sql, err)
			}
		}
	})

	if _, err := s.Pool.Exec(ctx, `
insert into upstream_models(upstream_id,upstream_model_id,model_id,enabled,archived_at,archived_by,archive_reason)
values($1,$2,$3,true,now(),'tester','removed from upstream editor')`,
		upstreamID, archivedModel, archivedModel); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `
insert into upstream_models(upstream_id,upstream_model_id,model_id,enabled)
values($1,$2,$3,true)`, upstreamID, liveModel, liveModel); err != nil {
		t.Fatal(err)
	}
	for _, id := range models {
		if _, err := s.ArchiveModel(ctx, id, nil, archiveAudit("model.archive", "model", id)); err != nil {
			t.Fatal(err)
		}
	}

	if err := s.PurgeModel(ctx, archivedModel, nil, archiveAudit("model.purge", "model", archivedModel)); err != nil {
		t.Fatalf("purge model with only an archived binding: %v", err)
	}
	var remaining int
	if err := s.Pool.QueryRow(ctx, "select count(*) from upstream_models where model_id=$1", archivedModel).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 0 {
		t.Fatalf("purge left %d archived bindings", remaining)
	}
	if err := s.Pool.QueryRow(ctx, "select count(*) from models where model_id=$1", archivedModel).Scan(&remaining); err != nil || remaining != 0 {
		t.Fatalf("purged model count = %d %v", remaining, err)
	}

	var conflict *ReferenceConflict
	if err := s.PurgeModel(ctx, liveModel, nil, archiveAudit("model.purge", "model", liveModel)); !errors.As(err, &conflict) {
		t.Fatalf("purge model with a live binding = %v, want ReferenceConflict", err)
	}
	if len(conflict.Refs) != 1 || conflict.Refs[0].Kind != "capability" || conflict.Refs[0].ID != upstreamID {
		t.Fatalf("live binding references = %+v", conflict.Refs)
	}
}
