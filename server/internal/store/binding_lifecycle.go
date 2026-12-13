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

// HasRepeatedUpstreamModel reports whether one replace-set reuses an upstream
// model ID. The caller decides whether the serving fleet supports that shape.
func HasRepeatedUpstreamModel(models []Capability) bool {
	seen := make(map[string]struct{}, len(models))
	for _, c := range models {
		if _, ok := seen[c.UpstreamModelID]; ok {
			return true
		}
		seen[c.UpstreamModelID] = struct{}{}
	}
	return false
}

// upsertLiveBinding revives a tombstoned row or inserts a new one. The editor
// identity is model_id, so a re-added model revives its old row even when the
// upstream model name changed. A nil catalogModelID leaves the catalog link
// untouched, which is what the phase-one editor expects.
func upsertLiveBinding(ctx context.Context, tx pgx.Tx, upstreamID, modelID, upstreamModelID string, tier *string, catalogModelID *string) error {
	if catalogModelID != nil {
		_, e := tx.Exec(ctx, `insert into upstream_models(upstream_id,upstream_model_id,model_id,tier,catalog_model_id)
values($1,$2,$3,$4,$5)
on conflict (upstream_id,model_id) do update
set upstream_model_id=excluded.upstream_model_id,tier=excluded.tier,catalog_model_id=excluded.catalog_model_id,
    archived_at=null,archived_by=null,archive_reason=null,updated_at=now()`,
			upstreamID, upstreamModelID, modelID, tier, *catalogModelID)
		return normalize(e)
	}
	_, e := tx.Exec(ctx, `insert into upstream_models(upstream_id,upstream_model_id,model_id,tier)
values($1,$2,$3,$4)
on conflict (upstream_id,model_id) do update
set upstream_model_id=excluded.upstream_model_id,tier=excluded.tier,
    archived_at=null,archived_by=null,archive_reason=null,updated_at=now()`,
		upstreamID, upstreamModelID, modelID, tier)
	return normalize(e)
}

// replaceUpstreamBindings applies one editor replace-set without deleting rows.
// Removed live bindings are tombstoned; incoming bindings revive their
// tombstone or insert. A repeated system model stays a unique violation and is
// normalized to a 409; a repeated upstream model name is valid and serves
// several system models.
func replaceUpstreamBindings(ctx context.Context, tx pgx.Tx, upstreamID string, models []Capability, actor string) error {
	var live bool
	if e := tx.QueryRow(ctx, "select exists(select 1 from upstreams where id=$1 and archived_at is null)", upstreamID).Scan(&live); e != nil {
		return normalize(e)
	}
	if !live {
		return &FieldError{Path: "upstream", Reason: "upstream is archived or missing", Kind: ErrConflict}
	}
	// A binding created by the editor starts disabled, matching the old
	// enabled=false default. Existing rows keep NULL (inherit) unless the caller
	// sent an explicit override.
	existing := map[string]struct{}{}
	rows, e := tx.Query(ctx, "select model_id from upstream_models where upstream_id=$1 and archived_at is null", upstreamID)
	if e != nil {
		return normalize(e)
	}
	for rows.Next() {
		var modelID string
		if e = rows.Scan(&modelID); e != nil {
			rows.Close()
			return normalize(e)
		}
		existing[modelID] = struct{}{}
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return normalize(e)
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
	for _, c := range models {
		tier := c.Tier
		if tier == nil {
			if _, ok := existing[c.ModelID]; !ok {
				tier = new(TierDisabled)
			}
		}
		if e := upsertLiveBinding(ctx, tx, upstreamID, c.ModelID, c.UpstreamModelID, tier, nil); e != nil {
			return e
		}
	}
	return nil
}
