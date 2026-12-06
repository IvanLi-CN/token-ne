package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// bindingRemovedReason is the tombstone reason written when the upstream editor
// removes a model. The row keeps its primary key and model reservation until
// the same model is re-added or the upstream is purged.
const bindingRemovedReason = "removed from upstream editor"

// releaseArchivedBindingName frees an upstream model name held by a tombstone
// of a different model. Archived rows never block a live claim; live rows are
// left alone so the primary key still reports a conflict.
func releaseArchivedBindingName(ctx context.Context, tx pgx.Tx, upstreamID, modelID, upstreamModelID string) error {
	if upstreamModelID == "" {
		return nil
	}
	_, e := tx.Exec(ctx, `
update upstream_models
set upstream_model_id='archived:'||gen_random_uuid()::text,updated_at=now()
where upstream_id=$1 and upstream_model_id=$2 and model_id<>$3 and archived_at is not null`,
		upstreamID, upstreamModelID, modelID)
	return normalize(e)
}

// releaseArchivedCatalogClaim frees a catalog item held by a tombstone of a
// different model. The partial unique index covers archived rows too, so a
// revived live binding must not inherit a tombstone's catalog claim.
func releaseArchivedCatalogClaim(ctx context.Context, tx pgx.Tx, upstreamID, modelID, catalogModelID string) error {
	_, e := tx.Exec(ctx, `
update upstream_models
set catalog_model_id=null,updated_at=now()
where upstream_id=$1 and catalog_model_id=$2 and model_id<>$3 and archived_at is not null`,
		upstreamID, catalogModelID, modelID)
	return normalize(e)
}

// upsertLiveBinding revives a tombstoned row or inserts a new one. The editor
// identity is model_id, so a re-added model revives its old row even when the
// upstream model name changed. A nil catalogModelID leaves the catalog link
// untouched, which is what the phase-one editor expects.
func upsertLiveBinding(ctx context.Context, tx pgx.Tx, upstreamID, modelID, upstreamModelID string, enabled bool, catalogModelID *string) error {
	if e := releaseArchivedBindingName(ctx, tx, upstreamID, modelID, upstreamModelID); e != nil {
		return e
	}
	if catalogModelID != nil {
		if e := releaseArchivedCatalogClaim(ctx, tx, upstreamID, modelID, *catalogModelID); e != nil {
			return e
		}
		_, e := tx.Exec(ctx, `insert into upstream_models(upstream_id,upstream_model_id,model_id,enabled,catalog_model_id)
values($1,$2,$3,$4,$5)
on conflict (upstream_id,model_id) do update
set upstream_model_id=excluded.upstream_model_id,enabled=excluded.enabled,catalog_model_id=excluded.catalog_model_id,
    archived_at=null,archived_by=null,archive_reason=null,updated_at=now()`,
			upstreamID, upstreamModelID, modelID, enabled, *catalogModelID)
		return normalize(e)
	}
	_, e := tx.Exec(ctx, `insert into upstream_models(upstream_id,upstream_model_id,model_id,enabled)
values($1,$2,$3,$4)
on conflict (upstream_id,model_id) do update
set upstream_model_id=excluded.upstream_model_id,enabled=excluded.enabled,
    archived_at=null,archived_by=null,archive_reason=null,updated_at=now()`,
		upstreamID, upstreamModelID, modelID, enabled)
	return normalize(e)
}

// replaceUpstreamBindings applies one editor replace-set without deleting rows.
// Removed live bindings are tombstoned; survivors are detached from their old
// names so a rename or a swap never trips the primary key; incoming bindings
// revive their tombstone or insert. A live conflict stays a unique violation
// and is normalized to a 409.
func replaceUpstreamBindings(ctx context.Context, tx pgx.Tx, upstreamID string, models []Capability, actor string) error {
	var live bool
	if e := tx.QueryRow(ctx, "select exists(select 1 from upstreams where id=$1 and archived_at is null)", upstreamID).Scan(&live); e != nil {
		return normalize(e)
	}
	if !live {
		return &FieldError{Path: "upstream", Reason: "upstream is archived or missing", Kind: ErrConflict}
	}
	seen := make(map[string]struct{}, len(models))
	ids := make([]string, 0, len(models))
	for _, c := range models {
		if _, ok := seen[c.ModelID]; ok {
			continue
		}
		seen[c.ModelID] = struct{}{}
		ids = append(ids, c.ModelID)
	}
	if len(ids) > 0 {
		var missing string
		e := tx.QueryRow(ctx, `
select candidate
from unnest($1::text[]) as candidate
where not exists (
  select 1 from upstream_models um
  where um.upstream_id=$2 and um.model_id=candidate and um.archived_at is null
)
and not exists (select 1 from models where model_id=candidate and archived_at is null)
order by candidate
limit 1`, ids, upstreamID).Scan(&missing)
		switch {
		case e == nil:
			return &FieldError{Path: "models", Reason: fmt.Sprintf("model %q is archived or missing for a new binding", missing), Kind: ErrConflict}
		case !errors.Is(e, pgx.ErrNoRows):
			return normalize(e)
		}
	}
	if _, e := tx.Exec(ctx, `
update upstream_models
set archived_at=now(),archived_by=$3,archive_reason=$4,updated_at=now()
where upstream_id=$1 and archived_at is null and not (model_id = any($2::text[]))`,
		upstreamID, ids, actor, bindingRemovedReason); e != nil {
		return normalize(e)
	}
	if _, e := tx.Exec(ctx, `
update upstream_models set upstream_model_id='pending:'||gen_random_uuid()::text
where upstream_id=$1 and archived_at is null`, upstreamID); e != nil {
		return normalize(e)
	}
	for _, c := range models {
		if e := upsertLiveBinding(ctx, tx, upstreamID, c.ModelID, c.UpstreamModelID, c.Enabled, nil); e != nil {
			return e
		}
	}
	return nil
}
