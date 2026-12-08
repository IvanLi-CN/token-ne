package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// modelInTx locks one model and returns it with its current timeline. The
// archive state is deliberately not filtered: callers decide whether a live or
// archived row is acceptable for their action.
func modelInTx(ctx context.Context, tx pgx.Tx, id string) (Model, error) {
	m, e := scanModel(tx.QueryRow(ctx, "select "+modelColumns+" from models m left join price_revisions r on r.id=m.billing_revision_id where m.model_id=$1 for update of m", id))
	if e != nil {
		return m, e
	}
	if e = attachModelTimeline(ctx, tx, &m); e != nil {
		return m, e
	}
	return m, nil
}

// keyInTx locks one downstream key. Hash and plaintext stay out of the audit
// payload by construction; this read never fills Plaintext.
func keyInTx(ctx context.Context, tx pgx.Tx, id string) (Key, error) {
	return scanKey(tx.QueryRow(ctx, "select "+keyColumns+" from downstream_api_keys where id=$1 for update", id))
}

func modelActionPayload(reason *string, before Model) json.RawMessage {
	payload := map[string]any{"before": before}
	if reason != nil {
		payload["reason"] = *reason
	}
	raw, _ := json.Marshal(payload)
	return raw
}

func keyActionPayload(reason *string, before Key) json.RawMessage {
	before.Plaintext = ""
	before.Hash = nil
	payload := map[string]any{"before": before}
	if reason != nil {
		payload["reason"] = *reason
	}
	raw, _ := json.Marshal(payload)
	return raw
}

// ArchiveModel writes the archive fields without changing enabled, deleting
// children or checking references. Repeating the call is idempotent: the
// original archived_at, actor and reason stay in place.
func (s *Store) ArchiveModel(ctx context.Context, id string, reason *string, a Audit) (Model, error) {
	var out Model
	e := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := modelInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		a.Payload = modelActionPayload(reason, before)
		if before.ArchivedAt != nil {
			out = before
			return nil
		}
		tag, e := tx.Exec(ctx, `
update models set archived_at=now(),archived_by=$2,archive_reason=$3
where model_id=$1`, id, a.Actor, reason)
		if e != nil {
			return normalize(e)
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		out, e = modelInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		return bumpAffinityEpochForModel(ctx, tx, id)
	})
	return out, e
}

// RestoreModel clears only the archive fields. An active row is a conflict; a
// missing row is not found. Children and enabled are untouched.
func (s *Store) RestoreModel(ctx context.Context, id string, reason *string, a Audit) (Model, error) {
	var out Model
	e := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := modelInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		a.Payload = modelActionPayload(reason, before)
		if before.ArchivedAt == nil {
			return ErrConflict
		}
		var ledgerID string
		var ledgerArchived *time.Time
		if e := tx.QueryRow(ctx, `select l.id::text,l.archived_at
from price_ledgers l join models m on m.price_ledger_id=l.id
where m.model_id=$1 for update of l`, id).Scan(&ledgerID, &ledgerArchived); e != nil {
			return normalize(e)
		}
		tag, e := tx.Exec(ctx, `
update models set archived_at=null,archived_by=null,archive_reason=null
where model_id=$1`, id)
		if e != nil {
			return normalize(e)
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		if ledgerArchived != nil {
			// REQ-PLB-001: a restored model may not stay bound to an archived
			// ledger; give it a fresh ledger with an unpriced gap.
			var taken bool
			if e := tx.QueryRow(ctx, `select exists(select 1 from price_ledgers where name=$1 and archived_at is null)`, id).Scan(&taken); e != nil {
				return normalize(e)
			}
			if taken {
				return ErrLedgerNameTaken
			}
			newID := uuid.NewString()
			if _, e := tx.Exec(ctx, `insert into price_ledgers(id,name) values($1,$2)`, newID, id); e != nil {
				return normalize(e)
			}
			if _, e := ensureLedgerTimeline(ctx, tx, newID); e != nil {
				return e
			}
			if e := bindModel(ctx, tx, id, newID); e != nil {
				return e
			}
			var boundAt time.Time
			if e := tx.QueryRow(ctx, `select price_ledger_bound_at from models where model_id=$1`, id).Scan(&boundAt); e != nil {
				return normalize(e)
			}
			target := id
			if e := writeAudit(ctx, tx, Audit{
				Actor: a.Actor, Action: "model.price_ledger.bind", TargetType: "model", TargetID: &target,
				Payload: priceAuditPayload(map[string]any{
					"model_id":             id,
					"from_ledger_id":       ledgerID,
					"to_ledger_id":         newID,
					"binding_effective_at": boundAt,
					"result":               "rebound_after_restore",
				}),
			}); e != nil {
				return e
			}
		}
		out, e = modelInTx(ctx, tx, id)
		return e
	})
	return out, e
}

// PurgeModel permanently deletes an archived model. Capabilities, route rules
// and price overrides block it with the full reference list. Affinity bindings
// are owned by the model and are removed; price revisions, timelines, usage,
// audit facts and price-source sync marks have no cascading foreign key and
// stay.
func (s *Store) PurgeModel(ctx context.Context, id string, reason *string, a Audit) error {
	return s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := modelInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		a.Payload = modelActionPayload(reason, before)
		if before.ArchivedAt == nil {
			return ErrConflict
		}
		refs, e := deletionReferences(ctx, tx, "model", id)
		if e != nil {
			return e
		}
		if len(refs) > 0 {
			return &ReferenceConflict{Refs: refs}
		}
		// Archived bindings are tombstones owned by the model, not live
		// references: they leave with the model. A live binding still blocks
		// above, and a concurrent one trips the foreign key as a 409.
		// The ledger binding history outlives the model: close the open interval
		// so the retained ledger stops counting the deleted model as bound.
		if _, e = tx.Exec(ctx, "update model_price_ledger_bindings set released_at=now() where model_id=$1 and released_at is null", id); e != nil {
			return e
		}
		if _, e = tx.Exec(ctx, "delete from upstream_models where model_id=$1 and archived_at is not null", id); e != nil {
			return e
		}
		if _, e = tx.Exec(ctx, "delete from conversation_affinity_bindings where resolved_model_id=$1", id); e != nil {
			return e
		}
		tag, e := tx.Exec(ctx, "delete from models where model_id=$1 and archived_at is not null", id)
		if e == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		// A concurrent route or override write can land after the reference
		// check; keep that a 409 instead of a bare reference failure.
		if errors.Is(normalize(e), ErrReference) {
			return ErrConflict
		}
		return e
	})
}

// ArchiveKey writes the archive fields without changing enabled, deleting
// affinity rows or releasing key_sha256. Repeating the call is idempotent.
func (s *Store) ArchiveKey(ctx context.Context, id string, reason *string, a Audit) (Key, error) {
	var out Key
	e := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := keyInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		a.Payload = keyActionPayload(reason, before)
		if before.ArchivedAt != nil {
			out = before
			return nil
		}
		out, e = scanKey(tx.QueryRow(ctx, `
update downstream_api_keys set archived_at=now(),archived_by=$2,archive_reason=$3
where id=$1 returning `+keyColumns, id, a.Actor, reason))
		if e != nil {
			return e
		}
		return bumpAffinityEpochForKey(ctx, tx, id)
	})
	return out, e
}

// RestoreKey clears only the archive fields. An active row is a conflict; a
// missing row is not found. Affinity rows and enabled are untouched.
func (s *Store) RestoreKey(ctx context.Context, id string, reason *string, a Audit) (Key, error) {
	var out Key
	e := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := keyInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		a.Payload = keyActionPayload(reason, before)
		if before.ArchivedAt == nil {
			return ErrConflict
		}
		out, e = scanKey(tx.QueryRow(ctx, `
update downstream_api_keys set archived_at=null,archived_by=null,archive_reason=null
where id=$1 returning `+keyColumns, id))
		return e
	})
	return out, e
}

// PurgeKey permanently deletes an archived key and its owned affinity state.
// Usage and audit facts stay because they carry no cascading foreign key.
func (s *Store) PurgeKey(ctx context.Context, id string, reason *string, a Audit) error {
	return s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := keyInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		a.Payload = keyActionPayload(reason, before)
		if before.ArchivedAt == nil {
			return ErrConflict
		}
		for _, q := range []string{
			"delete from conversation_affinity_bindings where downstream_key_id=$1",
			"delete from conversation_affinity_fallbacks where downstream_key_id=$1",
			"delete from conversation_affinity_epochs where downstream_key_id=$1",
		} {
			if _, e = tx.Exec(ctx, q, id); e != nil {
				return e
			}
		}
		tag, e := tx.Exec(ctx, "delete from downstream_api_keys where id=$1 and archived_at is not null", id)
		if e == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return e
	})
}
