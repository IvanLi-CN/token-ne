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
	if e == nil {
		e = loadPool(ctx, tx, &u)
	}
	return u, e
}

// upstreamActionPayload is the stable audit snapshot shared by archive,
// restore and purge. Ciphertext, nonce and plaintext are excluded by the
// Upstream JSON tags, so no credential can enter the audit log.
func upstreamActionPayload(reason *string, before Upstream) json.RawMessage {
	if raw := NormalizeCompatibility(before.Compatibility); len(raw) > 0 {
		before.Compatibility = CompatibilityAudit(raw)
	} else {
		before.Compatibility = nil
	}
	payload := map[string]any{"before": before}
	if reason != nil {
		payload["reason"] = *reason
	}
	raw, _ := json.Marshal(payload)
	return raw
}

// ArchivedUpstreams returns the recycle-bin projection in one pass per table
// group: the archived rows themselves, then one aggregate for every count.
func (s *Store) ArchivedUpstreams(ctx context.Context) ([]UpstreamTrash, error) {
	archived, e := s.UpstreamsByState(ctx, UpstreamStateArchived)
	if e != nil {
		return nil, e
	}
	if len(archived) == 0 {
		return []UpstreamTrash{}, nil
	}
	ids := make([]string, len(archived))
	for i := range archived {
		ids[i] = archived[i].ID
	}
	type counts struct {
		binding, route, price, manual int
	}
	byID := make(map[string]counts, len(archived))
	names := make(map[string][]string, len(archived))
	rows, e := s.Pool.Query(ctx, `
select u.id::text,
 (select count(*) from upstream_models m where m.upstream_id=u.id),
 (select count(*) from model_route_rules r where r.upstream_id=u.id),
 (select count(*) from model_prices p where p.upstream_id=u.id),
	 (select coalesce(array_agg(ep.name order by b.proxy_id), '{}'::text[]) from upstream_egress_proxies b join egress_proxies ep on ep.id=b.proxy_id where b.upstream_id=u.id),
 (select count(*) from (
   select f.downstream_key_id,f.prompt_cache_key from conversation_affinity_fallbacks f where f.upstream_id=u.id
   union
   select b.downstream_key_id,b.prompt_cache_key from conversation_affinity_bindings b where b.upstream_id=u.id and b.source='manual_seed'
 ) manual)
from upstreams u where u.id=any($1::uuid[])`, ids)
	if e != nil {
		return nil, e
	}
	for rows.Next() {
		var id string
		var c counts
		var egressNames []string
		if e = rows.Scan(&id, &c.binding, &c.route, &c.price, &egressNames, &c.manual); e != nil {
			rows.Close()
			return nil, e
		}
		byID[id] = c
		names[id] = egressNames
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return nil, e
	}
	out := make([]UpstreamTrash, len(archived))
	for i, u := range archived {
		c := byID[u.ID]
		out[i] = UpstreamTrash{
			Upstream:               u,
			BindingCount:           c.binding,
			RouteCount:             c.route,
			PriceOverrideCount:     c.price,
			EgressProxyNames:       names[u.ID],
			ExternalReferenceCount: c.route + c.price + c.manual,
		}
		if out[i].EgressProxyNames == nil {
			out[i].EgressProxyNames = []string{}
		}
	}
	return out, nil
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
		if e = bumpAffinityEpochForUpstream(ctx, tx, id); e != nil {
			return e
		}
		out.Models = before.Models
		out.EgressProxyIDs = before.EgressProxyIDs
		return nil
	})
	return out, e
}

// RestoreUpstream clears only the archive fields. An active row is a conflict;
// a missing row is not found. Children and enabled are untouched.
func (s *Store) RestoreUpstream(ctx context.Context, id string, reason *string, a Audit, defaultAllowInsecure bool) (Upstream, error) {
	var out Upstream
	e := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, upstreamEgressLockSQL); err != nil {
			return err
		}
		before, e := upstreamInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		a.Payload = upstreamActionPayload(reason, before)
		if before.ArchivedAt == nil {
			return ErrConflict
		}
		if e = requireUpstreamEgress(ctx, tx, before, defaultAllowInsecure); e != nil {
			return e
		}
		out, e = scanUpstream(tx.QueryRow(ctx, `
update upstreams set archived_at=null,archived_by=null,archive_reason=null
where id=$1 returning `+upstreamColumns, id))
		if e != nil {
			return e
		}
		out.Models = before.Models
		out.EgressProxyIDs = before.EgressProxyIDs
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
