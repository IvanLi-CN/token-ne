package store

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"
)

// upstreamInTx locks one upstream and returns it with its capability set. The
// archive state is deliberately not filtered: callers decide whether a live or
// archived row is acceptable for their action.
func upstreamInTx(ctx context.Context, tx pgx.Tx, id string) (Upstream, error) {
	u, e := scanUpstream(tx.QueryRow(ctx, "select "+upstreamColumns+" from upstreams where id=$1 for update", id))
	if e != nil {
		return u, e
	}
	u.Models, e = capabilitiesFor(ctx, tx, id)
	return u, e
}

// upstreamActionPayload is the stable audit snapshot shared by archive,
// restore and purge. Ciphertext, nonce and plaintext are excluded by the
// Upstream JSON tags, so no credential can enter the audit log.
func upstreamActionPayload(reason *string, before Upstream) json.RawMessage {
	payload := map[string]any{"before": before}
	if reason != nil {
		payload["reason"] = *reason
	}
	raw, _ := json.Marshal(payload)
	return raw
}

// ArchiveUpstream writes the archive fields without changing enabled, deleting
// children or checking references. Repeating the call is idempotent: the
// original archived_at, actor and reason stay in place.
func (s *Store) ArchiveUpstream(ctx context.Context, id string, reason *string, a Audit) (Upstream, error) {
	var out Upstream
	e := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := upstreamInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		a.Payload = upstreamActionPayload(reason, before)
		if before.ArchivedAt != nil {
			out = before
			return nil
		}
		out, e = scanUpstream(tx.QueryRow(ctx, `
update upstreams set archived_at=now(),archived_by=$2,archive_reason=$3
where id=$1 returning `+upstreamColumns, id, a.Actor, reason))
		if e != nil {
			return e
		}
		out.Models = before.Models
		return nil
	})
	return out, e
}

// RestoreUpstream clears only the archive fields. An active row is a conflict;
// a missing row is not found. Children and enabled are untouched.
func (s *Store) RestoreUpstream(ctx context.Context, id string, reason *string, a Audit) (Upstream, error) {
	var out Upstream
	e := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := upstreamInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		a.Payload = upstreamActionPayload(reason, before)
		if before.ArchivedAt == nil {
			return ErrConflict
		}
		out, e = scanUpstream(tx.QueryRow(ctx, `
update upstreams set archived_at=null,archived_by=null,archive_reason=null
where id=$1 returning `+upstreamColumns, id))
		if e != nil {
			return e
		}
		out.Models = before.Models
		return nil
	})
	return out, e
}

// PurgeUpstream permanently deletes an archived upstream. External references
// block it with the full list; owned children are removed explicitly. Price
// history, usage and audit facts have no cascading foreign key and stay.
func (s *Store) PurgeUpstream(ctx context.Context, id string, reason *string, a Audit) error {
	return s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := upstreamInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		a.Payload = upstreamActionPayload(reason, before)
		if before.ArchivedAt == nil {
			return ErrConflict
		}
		refs, e := deletionReferences(ctx, tx, "upstream", id)
		if e != nil {
			return e
		}
		if len(refs) > 0 {
			return &ReferenceConflict{Refs: refs}
		}
		for _, q := range []string{
			"delete from conversation_affinity_bindings where upstream_id=$1 and source='automatic'",
			"delete from upstream_models where upstream_id=$1",
			"delete from upstream_model_catalog where upstream_id=$1",
			"delete from upstream_model_sync_runs where upstream_id=$1",
			"delete from upstream_model_policies where upstream_id=$1",
		} {
			if _, e = tx.Exec(ctx, q, id); e != nil {
				return e
			}
		}
		tag, e := tx.Exec(ctx, "delete from upstreams where id=$1", id)
		if e == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		// A concurrent route or affinity write can land after the reference check;
		// keep that a 409 instead of a bare reference failure.
		if errors.Is(normalize(e), ErrReference) {
			return ErrConflict
		}
		return e
	})
}
