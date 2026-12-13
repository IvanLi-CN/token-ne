package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

func bindingTestCleanup(t *testing.T, ctx context.Context, s *Store, upstreamID string, models []string) {
	t.Helper()
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		targets := append([]string{upstreamID}, models...)
		for _, step := range []struct {
			sql  string
			args []any
		}{
			{"delete from audit_events where target_id=any($1::text[])", []any{targets}},
			{"delete from upstream_models where upstream_id=$1", []any{upstreamID}},
			{"delete from upstream_model_catalog where upstream_id=$1", []any{upstreamID}},
			{"delete from upstream_model_sync_runs where upstream_id=$1", []any{upstreamID}},
			{"delete from upstreams where id=$1", []any{upstreamID}},
			{"delete from price_timeline_segments where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=any($1::text[]))", []any{models}},
			{"delete from price_timeline_versions where timeline_id in (select t.id from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id where b.model_id=any($1::text[]))", []any{models}},
			{"delete from price_timelines where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=any($1::text[]))", []any{models}},
			{"delete from models where model_id=any($1::text[])", []any{models}},
			{"delete from price_revisions where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=any($1::text[]))", []any{models}},
			{"delete from price_ledger_source_mappings where ledger_id in (select ledger_id from model_price_ledger_bindings where model_id=any($1::text[]))", []any{models}},
			{"with b as (delete from model_price_ledger_bindings where model_id=any($1::text[]) returning ledger_id) delete from price_ledgers where id in (select ledger_id from b)", []any{models}},
		} {
			if _, err := s.Pool.Exec(cleanupCtx, step.sql, step.args...); err != nil {
				t.Logf("cleanup %q: %v", step.sql, err)
			}
		}
	})
}

func bindingRow(t *testing.T, ctx context.Context, s *Store, upstreamID, modelID string) (name string, enabled bool, archived *time.Time, archivedBy, reason *string, catalog *string) {
	t.Helper()
	var tier *string
	var upstreamTier string
	err := s.Pool.QueryRow(ctx, `
select m.upstream_model_id,m.tier,u.tier,m.archived_at,m.archived_by,m.archive_reason,m.catalog_model_id
from upstream_models m join upstreams u on u.id=m.upstream_id
where m.upstream_id=$1 and m.model_id=$2`, upstreamID, modelID).
		Scan(&name, &tier, &upstreamTier, &archived, &archivedBy, &reason, &catalog)
	if err != nil {
		t.Fatal(err)
	}
	enabled = TierRoutable(BindingTier(upstreamTier, tier))
	return name, enabled, archived, archivedBy, reason, catalog
}

// TestUpstreamBindingTombstoneAndReviveIntegration proves the editor replace-set
// tombstones removals, revives a re-added model under a changed upstream name,
// releases a tombstone name held for another model, and hides tombstones from
// capabilities, live candidates and the route preview.
func TestUpstreamBindingTombstoneAndReviveIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	upstreamID := addUpstream(t, ctx, s, "bind-up-"+suffix)
	modelA, modelB, modelC := "bind-a-"+suffix, "bind-b-"+suffix, "bind-c-"+suffix
	models := []string{modelA, modelB, modelC}
	for _, id := range models {
		testModel(t, ctx, s, id, Billing{})
	}
	bindingTestCleanup(t, ctx, s, upstreamID, models)

	save := func(caps []Capability) (int64, error) {
		in, err := s.Upstream(ctx, upstreamID)
		if err != nil {
			t.Fatal(err)
		}
		revisions, err := s.CapabilitiesRevisions(ctx, []string{upstreamID})
		if err != nil {
			t.Fatal(err)
		}
		in.Models = caps
		_, revision, err := s.SaveUpstreamPhaseTwo(ctx, in, revisions[upstreamID],
			Audit{Actor: "tester", Action: "upstream.update", TargetID: &upstreamID, Payload: []byte(`{}`)}, true)
		return revision, err
	}

	if _, err := save([]Capability{
		{UpstreamModelID: "a-name", ModelID: modelA, Tier: new(TierStandard)},
		{UpstreamModelID: "b-name", ModelID: modelB, Tier: new(TierStandard)},
	}); err != nil {
		t.Fatal(err)
	}
	createdAt := map[string]time.Time{}
	for _, id := range []string{modelA, modelB} {
		var at time.Time
		if err := s.Pool.QueryRow(ctx, "select created_at from upstream_models where upstream_id=$1 and model_id=$2", upstreamID, id).Scan(&at); err != nil {
			t.Fatal(err)
		}
		createdAt[id] = at
	}

	// Removing B tombstones the row instead of deleting it.
	if _, err := save([]Capability{{UpstreamModelID: "a-name", ModelID: modelA, Tier: new(TierStandard)}}); err != nil {
		t.Fatal(err)
	}
	name, enabled, archived, archivedBy, reason, _ := bindingRow(t, ctx, s, upstreamID, modelB)
	if archived == nil || archivedBy == nil || *archivedBy != "tester" || reason == nil || *reason != bindingRemovedReason {
		t.Fatalf("removed binding = %q enabled=%v archived=%v by=%v reason=%v", name, enabled, archived, archivedBy, reason)
	}
	if name != "b-name" || !enabled {
		t.Fatalf("tombstone changed the binding: %q enabled=%v", name, enabled)
	}
	read, err := s.Upstream(ctx, upstreamID)
	if err != nil {
		t.Fatal(err)
	}
	if len(read.Models) != 1 || read.Models[0].ModelID != modelA {
		t.Fatalf("live capabilities = %+v, want only %s", read.Models, modelA)
	}
	if candidates, err := s.LiveRoutingCandidates(ctx, []string{modelB}); err != nil || len(candidates[modelB]) != 0 {
		t.Fatalf("archived binding reached live routing: %+v %v", candidates, err)
	}
	preview, err := s.PreviewRoute(ctx, modelB)
	if err != nil {
		t.Fatal(err)
	}
	if len(preview.Candidates) != 0 {
		t.Fatalf("archived binding reached route preview: %+v", preview.Candidates)
	}

	// Re-adding B revives the same row even though its upstream name changed.
	if _, err := save([]Capability{
		{UpstreamModelID: "a-name", ModelID: modelA, Tier: new(TierStandard)},
		{UpstreamModelID: "b-new", ModelID: modelB, Tier: new(TierStandard)},
	}); err != nil {
		t.Fatal(err)
	}
	name, enabled, archived, archivedBy, reason, _ = bindingRow(t, ctx, s, upstreamID, modelB)
	if archived != nil || archivedBy != nil || reason != nil || name != "b-new" || !enabled {
		t.Fatalf("revived binding = %q enabled=%v archived=%v by=%v reason=%v", name, enabled, archived, archivedBy, reason)
	}
	var revivedCreated time.Time
	if err := s.Pool.QueryRow(ctx, "select created_at from upstream_models where upstream_id=$1 and model_id=$2", upstreamID, modelB).Scan(&revivedCreated); err != nil {
		t.Fatal(err)
	}
	if !revivedCreated.Equal(createdAt[modelB]) {
		t.Fatalf("revive created a new row: %v != %v", revivedCreated, createdAt[modelB])
	}
	var live int
	if err := s.Pool.QueryRow(ctx, "select count(*) from upstream_models where upstream_id=$1 and archived_at is null", upstreamID).Scan(&live); err != nil {
		t.Fatal(err)
	}
	if live != 2 {
		t.Fatalf("live bindings = %d, want 2", live)
	}

	// A tombstone keeps its name while another model takes the same name live.
	if _, err := save([]Capability{{UpstreamModelID: "a-name", ModelID: modelA, Tier: new(TierStandard)}}); err != nil {
		t.Fatal(err)
	}
	if _, err := save([]Capability{
		{UpstreamModelID: "a-name", ModelID: modelA, Tier: new(TierStandard)},
		{UpstreamModelID: "b-new", ModelID: modelC, Tier: new(TierStandard)},
	}); err != nil {
		t.Fatal(err)
	}
	name, _, archived, _, _, _ = bindingRow(t, ctx, s, upstreamID, modelB)
	if archived == nil || name != "b-new" {
		t.Fatalf("tombstone name changed: %q archived=%v", name, archived)
	}
	name, enabled, archived, _, _, _ = bindingRow(t, ctx, s, upstreamID, modelC)
	if archived != nil || name != "b-new" || !enabled {
		t.Fatalf("new live binding = %q enabled=%v archived=%v", name, enabled, archived)
	}

	// Two live rows may share one upstream model name.
	if _, err := save([]Capability{
		{UpstreamModelID: "dup", ModelID: modelA, Tier: new(TierStandard)},
		{UpstreamModelID: "dup", ModelID: modelC, Tier: new(TierStandard)},
	}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{modelA, modelC} {
		name, enabled, archived, _, _, _ = bindingRow(t, ctx, s, upstreamID, id)
		if archived != nil || name != "dup" || !enabled {
			t.Fatalf("shared binding %s = %q enabled=%v archived=%v", id, name, enabled, archived)
		}
	}
}

// TestCatalogImportRevivesArchivedBindingIntegration proves catalog imports see
// tombstones, revive the same binding instead of treating it as a live conflict,
// and clear a tombstone catalog claim when a different model takes the item.
func TestCatalogImportRevivesArchivedBindingIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	upstreamID := addUpstream(t, ctx, s, "cat-revive-up-"+suffix)
	modelA, modelB, modelC := "cat-revive-a-"+suffix, "cat-revive-b-"+suffix, "cat-revive-c-"+suffix
	models := []string{modelA, modelB, modelC}
	for _, id := range models {
		testModel(t, ctx, s, id, Billing{})
	}
	bindingTestCleanup(t, ctx, s, upstreamID, models)
	catalogDiscover(t, ctx, s, upstreamID, catalogModel("item-a"), catalogModel("item-b"), catalogModel("item-c"))
	audit := Audit{Actor: "tester", Action: "catalog.import", TargetID: &upstreamID, Payload: []byte(`{}`)}
	save := func(caps []Capability) error {
		in, err := s.Upstream(ctx, upstreamID)
		if err != nil {
			t.Fatal(err)
		}
		revisions, err := s.CapabilitiesRevisions(ctx, []string{upstreamID})
		if err != nil {
			t.Fatal(err)
		}
		in.Models = caps
		_, _, err = s.SaveUpstreamPhaseTwo(ctx, in, revisions[upstreamID],
			Audit{Actor: "tester", Action: "upstream.update", TargetID: &upstreamID, Payload: []byte(`{}`)}, true)
		return err
	}

	// Bind item-a to A, then rename and enable the live binding.
	if _, err := s.ImportCatalogModel(ctx, upstreamID, CatalogImport{
		UpstreamModelID: "item-a", Mode: CatalogImportBindExisting, ModelID: modelA,
	}, audit); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `
update upstream_models set upstream_model_id='a-renamed',tier='standard',updated_at=now()
where upstream_id=$1 and model_id=$2`, upstreamID, modelA); err != nil {
		t.Fatal(err)
	}
	// A live binding no longer blocks the same catalog item for another model.
	if _, err := s.ImportCatalogModel(ctx, upstreamID, CatalogImport{
		UpstreamModelID: "item-a", Mode: CatalogImportBindExisting, ModelID: modelB,
	}, audit); err != nil {
		t.Fatal(err)
	}
	shared, err := s.UpstreamCatalog(ctx, upstreamID)
	if err != nil {
		t.Fatal(err)
	}
	if item := catalogItemByID(t, shared, "item-a"); len(item.BoundModelIDs) != 2 {
		t.Fatalf("catalog item bound to %v, want A and B", item.BoundModelIDs)
	}

	// Removing every binding hides the catalog binding.
	if err := save(nil); err != nil {
		t.Fatal(err)
	}
	snapshot, err := s.UpstreamCatalog(ctx, upstreamID)
	if err != nil {
		t.Fatal(err)
	}
	if item := catalogItemByID(t, snapshot, "item-a"); len(item.BoundModelIDs) != 0 {
		t.Fatalf("archived bindings still own the catalog item: %v", item.BoundModelIDs)
	}

	// Re-binding item-a to A revives the row and keeps its renamed upstream name.
	revived, err := s.ImportCatalogModel(ctx, upstreamID, CatalogImport{
		UpstreamModelID: "item-a", Mode: CatalogImportBindExisting, ModelID: modelA,
	}, audit)
	if err != nil {
		t.Fatal(err)
	}
	if revived.CapabilityCreated {
		t.Fatal("revive must not report a new capability")
	}
	name, enabled, archived, archivedBy, reason, catalog := bindingRow(t, ctx, s, upstreamID, modelA)
	if archived != nil || archivedBy != nil || reason != nil || name != "a-renamed" || enabled || catalog == nil || *catalog != "item-a" {
		t.Fatalf("revived catalog binding = %q enabled=%v archived=%v by=%v reason=%v catalog=%v", name, enabled, archived, archivedBy, reason, catalog)
	}
	snapshot, err = s.UpstreamCatalog(ctx, upstreamID)
	if err != nil {
		t.Fatal(err)
	}
	if item := catalogItemByID(t, snapshot, "item-a"); len(item.BoundModelIDs) != 1 || item.BoundModelIDs[0] != modelA {
		t.Fatalf("revived binding is not in the catalog view: %v", item.BoundModelIDs)
	}

	// A tombstone keeps its catalog claim while another model takes the item.
	if err := save(nil); err != nil {
		t.Fatal(err)
	}
	created, err := s.ImportCatalogModel(ctx, upstreamID, CatalogImport{
		UpstreamModelID: "item-a", Mode: CatalogImportBindExisting, ModelID: modelB,
	}, audit)
	if err != nil {
		t.Fatal(err)
	}
	if created.CapabilityCreated {
		t.Fatal("reviving a tombstone must not report a new capability")
	}
	_, _, _, _, _, catalog = bindingRow(t, ctx, s, upstreamID, modelA)
	if catalog == nil || *catalog != "item-a" {
		t.Fatalf("tombstone lost the catalog claim: %v", catalog)
	}
	name, enabled, archived, _, _, catalog = bindingRow(t, ctx, s, upstreamID, modelB)
	if archived != nil || name != "item-a" || enabled || catalog == nil || *catalog != "item-a" {
		t.Fatalf("new catalog binding = %q enabled=%v archived=%v catalog=%v", name, enabled, archived, catalog)
	}
	// Reviving A while B is live is valid: one catalog item serves both.
	if _, err := s.ImportCatalogModel(ctx, upstreamID, CatalogImport{
		UpstreamModelID: "item-a", Mode: CatalogImportBindExisting, ModelID: modelA,
	}, audit); err != nil {
		t.Fatalf("revive while another model shares the item: %v", err)
	}
	snapshot, err = s.UpstreamCatalog(ctx, upstreamID)
	if err != nil {
		t.Fatal(err)
	}
	if item := catalogItemByID(t, snapshot, "item-a"); len(item.BoundModelIDs) != 2 {
		t.Fatalf("shared catalog item bound to %v, want A and B", item.BoundModelIDs)
	}

	// create_model revives a tombstoned binding after its model was archived.
	if _, err := s.Pool.Exec(ctx, "delete from upstream_models where upstream_id=$1 and model_id=$2", upstreamID, modelB); err != nil {
		t.Fatal(err)
	}
	if err := save([]Capability{{UpstreamModelID: "c-name", ModelID: modelC, Tier: new(TierStandard)}}); err != nil {
		t.Fatal(err)
	}
	if err := save(nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ArchiveModel(ctx, modelC, nil, Audit{Actor: "tester", Action: "model.archive", TargetID: &modelC, Payload: []byte(`{}`)}); err != nil {
		t.Fatal(err)
	}
	imported, err := s.ImportCatalogModel(ctx, upstreamID, CatalogImport{
		UpstreamModelID: "item-c", Mode: CatalogImportCreateModel, ModelID: modelC,
	}, audit)
	if err != nil {
		t.Fatal(err)
	}
	if imported.CapabilityCreated {
		t.Fatal("create_model revive must not report a new capability")
	}
	name, enabled, archived, _, _, catalog = bindingRow(t, ctx, s, upstreamID, modelC)
	if archived != nil || name != "item-c" || enabled || catalog == nil || *catalog != "item-c" {
		t.Fatalf("create_model revived binding = %q enabled=%v archived=%v catalog=%v", name, enabled, archived, catalog)
	}
}

// TestUpstreamBindingsRequireLiveModelsIntegration proves an editor save cannot
// revive or create a binding for an archived model, while a live model still
// saves normally and the failed transaction leaves existing bindings untouched.
func TestUpstreamBindingsRequireLiveModelsIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	upstreamID := addUpstream(t, ctx, s, "bind-live-up-"+suffix)
	liveModel, archivedModel := "bind-live-"+suffix, "bind-archived-"+suffix
	models := []string{liveModel, archivedModel}
	for _, id := range models {
		testModel(t, ctx, s, id, Billing{})
	}
	bindingTestCleanup(t, ctx, s, upstreamID, models)
	audit := func(action, target string) Audit {
		return Audit{Actor: "tester", Action: action, TargetID: &target, Payload: []byte(`{}`)}
	}
	save := func(caps []Capability) error {
		in, err := s.Upstream(ctx, upstreamID)
		if err != nil {
			t.Fatal(err)
		}
		revisions, err := s.CapabilitiesRevisions(ctx, []string{upstreamID})
		if err != nil {
			t.Fatal(err)
		}
		in.Models = caps
		_, _, err = s.SaveUpstreamPhaseTwo(ctx, in, revisions[upstreamID], audit("upstream.update", upstreamID), true)
		return err
	}

	if err := save([]Capability{
		{UpstreamModelID: "live-name", ModelID: liveModel, Tier: new(TierStandard)},
		{UpstreamModelID: "archived-name", ModelID: archivedModel, Tier: new(TierStandard)},
	}); err != nil {
		t.Fatalf("initial live save: %v", err)
	}
	// Remove archivedModel's binding, then archive the model. Re-adding the
	// tombstone is a revive and must require a live model.
	if err := save([]Capability{{UpstreamModelID: "live-name", ModelID: liveModel, Tier: new(TierStandard)}}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ArchiveModel(ctx, archivedModel, nil, audit("model.archive", archivedModel)); err != nil {
		t.Fatal(err)
	}
	err := save([]Capability{
		{UpstreamModelID: "live-name", ModelID: liveModel, Tier: new(TierStandard)},
		{UpstreamModelID: "archived-name", ModelID: archivedModel, Tier: new(TierStandard)},
	})
	var field *FieldError
	if !errors.Is(err, ErrConflict) || !errors.As(err, &field) || field.Path != "models" {
		t.Fatalf("archived model save = %v, want models conflict", err)
	}
	var liveBindings int
	if err := s.Pool.QueryRow(ctx, `
select count(*) from upstream_models where upstream_id=$1 and model_id=$2 and archived_at is null`,
		upstreamID, archivedModel).Scan(&liveBindings); err != nil {
		t.Fatal(err)
	}
	if liveBindings != 0 {
		t.Fatalf("archived model gained %d live bindings", liveBindings)
	}
	var tombstones int
	if err := s.Pool.QueryRow(ctx, `
select count(*) from upstream_models where upstream_id=$1 and model_id=$2 and archived_at is not null`,
		upstreamID, archivedModel).Scan(&tombstones); err != nil {
		t.Fatal(err)
	}
	if tombstones != 1 {
		t.Fatalf("archived model tombstones = %d, want 1", tombstones)
	}
	name, enabled, archived, _, _, _ := bindingRow(t, ctx, s, upstreamID, liveModel)
	if archived != nil || name != "live-name" || !enabled {
		t.Fatalf("failed save changed the live binding: %q enabled=%v archived=%v", name, enabled, archived)
	}

	// An already-live binding survives its model being archived and can still
	// be edited, because the editor is not creating or reviving anything.
	if _, err := s.ArchiveModel(ctx, liveModel, nil, audit("model.archive", liveModel)); err != nil {
		t.Fatal(err)
	}
	if err := save([]Capability{{UpstreamModelID: "live-still", ModelID: liveModel, Tier: new(TierStandard)}}); err != nil {
		t.Fatalf("existing binding on an archived model: %v", err)
	}
	if name, _, archived, _, _, _ = bindingRow(t, ctx, s, upstreamID, liveModel); archived != nil || name != "live-still" {
		t.Fatalf("existing binding did not save normally: %q archived=%v", name, archived)
	}

	if _, err := s.ArchiveUpstream(ctx, upstreamID, nil, audit("upstream.archive", upstreamID)); err != nil {
		t.Fatal(err)
	}
	in, err := s.UpstreamIncludingArchived(ctx, upstreamID)
	if err != nil {
		t.Fatal(err)
	}
	revisions, err := s.CapabilitiesRevisions(ctx, []string{upstreamID})
	if err != nil {
		t.Fatal(err)
	}
	in.Models = []Capability{{UpstreamModelID: "live-still", ModelID: liveModel, Tier: new(TierStandard)}}
	_, _, err = s.SaveUpstreamPhaseTwo(ctx, in, revisions[upstreamID], audit("upstream.update", upstreamID), true)
	field = nil
	if !errors.Is(err, ErrConflict) || !errors.As(err, &field) || field.Path != "upstream" {
		t.Fatalf("archived upstream save = %v, want upstream conflict", err)
	}
	if _, err := s.UpstreamCatalog(ctx, upstreamID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("archived upstream catalog = %v, want not found", err)
	}
	if _, err := s.ImportCatalogModel(ctx, upstreamID, CatalogImport{
		UpstreamModelID: "live-still", Mode: CatalogImportBindExisting, ModelID: liveModel,
	}, audit("catalog.import", upstreamID)); !errors.Is(err, ErrNotFound) {
		t.Fatalf("archived upstream catalog import = %v, want not found", err)
	}
}

// TestCatalogImportPreservesArchivedBindingNameIntegration proves catalog revive
// keeps a preserved tombstone name and accepts a live name collision instead of
// treating repeated upstream models as a uniqueness conflict.
func TestCatalogImportPreservesArchivedBindingNameIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	upstreamID := addUpstream(t, ctx, s, "cat-released-up-"+suffix)
	modelA, modelB := "cat-released-a-"+suffix, "cat-released-b-"+suffix
	models := []string{modelA, modelB}
	for _, id := range models {
		testModel(t, ctx, s, id, Billing{})
	}
	bindingTestCleanup(t, ctx, s, upstreamID, models)
	catalogDiscover(t, ctx, s, upstreamID, catalogModel("item-a"))
	audit := Audit{Actor: "tester", Action: "upstream.update", TargetID: &upstreamID, Payload: []byte(`{}`)}
	save := func(caps []Capability) error {
		in, err := s.Upstream(ctx, upstreamID)
		if err != nil {
			t.Fatal(err)
		}
		revisions, err := s.CapabilitiesRevisions(ctx, []string{upstreamID})
		if err != nil {
			t.Fatal(err)
		}
		in.Models = caps
		_, _, err = s.SaveUpstreamPhaseTwo(ctx, in, revisions[upstreamID], audit, true)
		return err
	}

	if err := save([]Capability{{UpstreamModelID: "a-name", ModelID: modelA, Tier: new(TierStandard)}}); err != nil {
		t.Fatal(err)
	}
	// B takes A's name while A is removed; the tombstone keeps its name.
	if err := save([]Capability{{UpstreamModelID: "a-name", ModelID: modelB, Tier: new(TierStandard)}}); err != nil {
		t.Fatal(err)
	}
	name, _, archived, _, _, _ := bindingRow(t, ctx, s, upstreamID, modelA)
	if archived == nil || name != "a-name" {
		t.Fatalf("tombstone name changed: %q archived=%v", name, archived)
	}
	revived, err := s.ImportCatalogModel(ctx, upstreamID, CatalogImport{
		UpstreamModelID: "item-a", Mode: CatalogImportBindExisting, ModelID: modelA,
	}, Audit{Actor: "tester", Action: "catalog.import", TargetID: &upstreamID, Payload: []byte(`{}`)})
	if err != nil {
		t.Fatal(err)
	}
	if revived.CapabilityCreated {
		t.Fatal("revive must not report a new capability")
	}
	name, enabled, archived, _, _, catalog := bindingRow(t, ctx, s, upstreamID, modelA)
	if archived != nil || name != "a-name" || enabled || catalog == nil || *catalog != "item-a" {
		t.Fatalf("revived binding = %q enabled=%v archived=%v catalog=%v", name, enabled, archived, catalog)
	}

	// Archive A again while B keeps the same preserved name. Reviving A must
	// accept the genuinely repeated live name instead of reporting a conflict.
	if err := save([]Capability{{UpstreamModelID: "a-name", ModelID: modelB, Tier: new(TierStandard)}}); err != nil {
		t.Fatal(err)
	}
	if name, _, archived, _, _, _ = bindingRow(t, ctx, s, upstreamID, modelA); archived == nil || name != "a-name" {
		t.Fatalf("tombstone name changed for the collision case: %q archived=%v", name, archived)
	}
	if _, err := s.ImportCatalogModel(ctx, upstreamID, CatalogImport{
		UpstreamModelID: "item-a", Mode: CatalogImportBindExisting, ModelID: modelA,
	}, Audit{Actor: "tester", Action: "catalog.import", TargetID: &upstreamID, Payload: []byte(`{}`)}); err != nil {
		t.Fatalf("repeated live name = %v, want success", err)
	}
	name, _, archived, _, _, _ = bindingRow(t, ctx, s, upstreamID, modelA)
	if archived != nil || name != "a-name" {
		t.Fatalf("revived binding changed its name: %q archived=%v", name, archived)
	}
	if name, _, archived, _, _, _ = bindingRow(t, ctx, s, upstreamID, modelB); archived != nil || name != "a-name" {
		t.Fatalf("live holder changed: %q archived=%v", name, archived)
	}
}

func TestSetBindingTierIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	upstreamID := addUpstream(t, ctx, s, "tier-up-"+suffix)
	modelID := "tier-model-" + suffix
	testModel(t, ctx, s, modelID, Billing{})
	bindingTestCleanup(t, ctx, s, upstreamID, []string{modelID})
	if _, err := s.Pool.Exec(ctx, `insert into upstream_models(upstream_id,upstream_model_id,model_id,tier)
values($1,$2,$3,'standard')`, upstreamID, "tier-"+suffix, modelID); err != nil {
		t.Fatal(err)
	}
	audit := func() Audit {
		return Audit{Actor: "tester", Action: "upstream.binding.tier", TargetType: "upstream", TargetID: &upstreamID}
	}
	tier := "primary"
	updated, err := s.SetBindingTier(ctx, upstreamID, modelID, &tier, 1, audit())
	if err != nil {
		t.Fatal(err)
	}
	var revision int64
	if err = s.Pool.QueryRow(ctx, "select capabilities_revision from upstreams where id=$1", upstreamID).Scan(&revision); err != nil {
		t.Fatal(err)
	}
	if revision != 2 || len(updated.Models) != 1 || updated.Models[0].Tier == nil || *updated.Models[0].Tier != TierPrimary {
		t.Fatalf("set tier = %+v", updated)
	}
	if _, err = s.SetBindingTier(ctx, upstreamID, modelID, &tier, 1, audit()); !errors.Is(err, ErrCapabilitiesRevisionStale) {
		t.Fatalf("stale set tier = %v", err)
	}
	updated, err = s.SetBindingTier(ctx, upstreamID, modelID, nil, 2, audit())
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Pool.QueryRow(ctx, "select capabilities_revision from upstreams where id=$1", upstreamID).Scan(&revision); err != nil {
		t.Fatal(err)
	}
	if revision != 3 || len(updated.Models) != 1 || updated.Models[0].Tier != nil {
		t.Fatalf("clear tier = %+v", updated)
	}
	if _, err = s.SetBindingTier(ctx, upstreamID, "missing", &tier, 3, audit()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing binding = %v", err)
	}
}
