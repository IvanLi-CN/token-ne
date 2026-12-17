package store

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// egressAllocationLock serialises port allocation. Without it two concurrent
// creates could both pick the same free port and one would lose to the unique
// index after doing all its validation.
const egressAllocationLock = 4927816044

// ErrEgressPortExhausted reports that every port in the configured range is
// held by a live profile. The API answers it with 409.
var ErrEgressPortExhausted = errors.New("egress proxy port range is exhausted")

const egressColumns = "id::text,name,source,subscription_id::text,node_key,source_name,source_state,last_seen_at,protocol,server,port,transport::text,tls::text,enabled,runtime_state,swap_phase,inbound_port,last_error,created_at,updated_at,retired_at,retired_by,retire_reason,credentials_ciphertext,credentials_nonce"

// egressEffective is the computed routing eligibility: the admin enabled the
// profile and its runtime state still has a live routed outbound. During a swap
// the route always points at an outbound that exists, so swapping stays
// eligible; pending, degraded and disabled do not.
func egressEffective(enabled bool, sourceState, runtimeState string) bool {
	return enabled && sourceState == "active" && (runtimeState == "ready" || runtimeState == "swapping")
}

// jsonObject turns a stored jsonb text into an object; NULL or an unexpected
// empty value collapses to {} so responses always carry an object.
func jsonObject(text string) json.RawMessage {
	if text == "" || text == "null" {
		return json.RawMessage("{}")
	}
	return json.RawMessage(text)
}

func scanEgressProxy(row pgx.Row) (EgressProxy, error) {
	var p EgressProxy
	var transport, tlsOptions string
	var inboundPort *int
	var nodeKey *string
	e := row.Scan(&p.ID, &p.Name, &p.Source, &p.SubscriptionID, &nodeKey, &p.SourceName, &p.SourceState, &p.LastSeenAt,
		&p.Protocol, &p.Server, &p.Port, &transport, &tlsOptions,
		&p.Enabled, &p.RuntimeState, &p.SwapPhase, &inboundPort, &p.LastError, &p.Created, &p.Updated,
		&p.RetiredAt, &p.RetiredBy, &p.RetireReason,
		&p.Ciphertext, &p.Nonce)
	if e == nil {
		if nodeKey != nil {
			p.NodeKey = *nodeKey
		}
		p.Transport = jsonObject(transport)
		p.TLS = jsonObject(tlsOptions)
		if inboundPort != nil {
			p.InboundPort = *inboundPort
			p.HasInboundPort = true
		}
		p.HasCredentials = len(p.Ciphertext) > 0
		p.Effective = p.RetiredAt == nil && egressEffective(p.Enabled, p.SourceState, p.RuntimeState)
	}
	return p, normalize(e)
}

func (s *Store) EgressProxies(ctx context.Context) ([]EgressProxy, error) {
	rows, e := s.Pool.Query(ctx, "select "+egressColumns+" from egress_proxies where retired_at is null order by created_at,id")
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []EgressProxy{}
	for rows.Next() {
		p, e := scanEgressProxy(rows)
		if e != nil {
			return nil, e
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// EgressProxyMembers reads the named profiles including retired ones. A
// retired pool member stays bound until removed; live cards keep showing its
// name and disabled state instead of an empty placeholder.
func (s *Store) EgressProxyMembers(ctx context.Context, ids []string) (map[string]EgressProxy, error) {
	out := make(map[string]EgressProxy, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	rows, e := s.Pool.Query(ctx, "select "+egressColumns+" from egress_proxies where id = any($1::uuid[])", ids)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	for rows.Next() {
		p, e := scanEgressProxy(rows)
		if e != nil {
			return nil, e
		}
		out[p.ID] = p
	}
	return out, rows.Err()
}

func (s *Store) EgressProxy(ctx context.Context, id string) (EgressProxy, error) {
	return scanEgressProxy(s.Pool.QueryRow(ctx, "select "+egressColumns+" from egress_proxies where id=$1 and retired_at is null", id))
}

// RetiredEgressNodeKeys reports which of the supplied node identities still
// belong to a retired profile. The import path checks this before writing any
// node, so a retired identity is a 409 until an explicit purge.
func (s *Store) RetiredEgressNodeKeys(ctx context.Context, keys []string) (map[string]bool, error) {
	out := make(map[string]bool, len(keys))
	if len(keys) == 0 {
		return out, nil
	}
	rows, e := s.Pool.Query(ctx, "select distinct node_key from egress_proxies where retired_at is not null and node_key = any($1::text[])", keys)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	for rows.Next() {
		var key string
		if e = rows.Scan(&key); e != nil {
			return nil, e
		}
		out[key] = true
	}
	return out, rows.Err()
}

// SaveEgressProxy creates or updates one profile. Creation allocates a stable
// inbound port from ports inside the same transaction as the insert; an update
// keeps the port the row already owns, so enable/disable never reallocates.
// Runtime state, swap phase and last error belong to the reconciler and are
// never written here.
func (s *Store) SaveEgressProxy(ctx context.Context, p EgressProxy, create bool, ports PortRange, a Audit) (EgressProxy, error) {
	if create && p.ID == "" {
		p.ID = uuid.NewString()
	}
	transport, tlsOptions := jsonObject(string(p.Transport)), jsonObject(string(p.TLS))
	e := s.mutate(ctx, a, func(tx pgx.Tx) error {
		if !create {
			var retired bool
			if err := tx.QueryRow(ctx, "select retired_at is not null from egress_proxies where id=$1 for update", p.ID).Scan(&retired); err != nil {
				return normalize(err)
			}
			if retired {
				return ErrNotFound
			}
		}
		if create && p.NodeKey != "" {
			// Resolve node identity before display name so an idempotent re-import
			// is classified as duplicate instead of a name conflict.
			var retired bool
			if err := tx.QueryRow(ctx, "select exists(select 1 from egress_proxies where node_key=$2 and retired_at is not null and id<>$1)", p.ID, p.NodeKey).Scan(&retired); err != nil {
				return err
			}
			if retired {
				// The node_key stays reserved until an explicit purge; recreating it
				// would silently undo the retirement.
				return ErrEgressProfileRetired
			}
			var duplicate bool
			if err := tx.QueryRow(ctx, "select exists(select 1 from egress_proxies where source='manual' and node_key=$2 and id<>$1)", p.ID, p.NodeKey).Scan(&duplicate); err != nil {
				return err
			}
			if duplicate {
				return ErrEgressProfileDuplicate
			}
		}
		var nameTaken bool
		if err := tx.QueryRow(ctx, "select exists(select 1 from egress_proxies where name=$2 and id<>$1)", p.ID, p.Name).Scan(&nameTaken); err != nil {
			return err
		}
		if nameTaken {
			return &FieldError{Path: "name", Reason: "an egress proxy with this name already exists", Kind: ErrConflict}
		}
		var err error
		if create {
			if p.Enabled {
				p.InboundPort, p.HasInboundPort, err = allocateEgressPort(ctx, tx, ports)
				if err != nil {
					return err
				}
			}
			p, err = scanEgressProxy(tx.QueryRow(ctx, `
insert into egress_proxies(id,name,source,node_key,protocol,server,port,transport,tls,credentials_ciphertext,credentials_nonce,enabled,inbound_port)
values($1,$2,'manual',nullif($3,''),$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12) returning `+egressColumns,
				p.ID, p.Name, p.NodeKey, p.Protocol, p.Server, p.Port, string(transport), string(tlsOptions), p.Ciphertext, p.Nonce, p.Enabled, nullablePort(p)))
			return err
		}
		// Keep the same advisory-then-row lock order as EnsureEgressPort. Holding
		// the row lock through the port read prevents a concurrent allocation from
		// being overwritten with NULL by this update.
		if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock($1)", egressAllocationLock); err != nil {
			return err
		}
		// Xray cannot alter an outbound in place, so a change to anything that goes
		// into the outbound must go through the staged swap. Marking the row here
		// is what makes the next reconcile pass enter it: reconcile only runs the
		// sequence for a row already in `swapping`, and this is the only writer of
		// that state besides the reconciler itself. Without this an edited profile
		// keeps its old credential and server at Xray forever while the API and
		// the core snapshot already report the new one.
		var swap bool
		err = tx.QueryRow(ctx, `
select protocol is distinct from $2 or server is distinct from $3 or port is distinct from $4
    or transport is distinct from $5::jsonb or tls is distinct from $6::jsonb
    or credentials_ciphertext is distinct from $7 or credentials_nonce is distinct from $8
from egress_proxies where id=$1 for update`,
			p.ID, p.Protocol, p.Server, p.Port, string(transport), string(tlsOptions), p.Ciphertext, p.Nonce).Scan(&swap)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		var currentPort *int
		var sourceState string
		if err = tx.QueryRow(ctx, `select inbound_port,source_state from egress_proxies where id=$1`, p.ID).Scan(&currentPort, &sourceState); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNotFound
			}
			return err
		}
		if p.Enabled && sourceState == "missing" {
			return &FieldError{Path: "enabled", Reason: "a missing subscription node cannot be enabled", Kind: ErrConflict}
		}
		if p.Enabled && currentPort == nil {
			p.InboundPort, p.HasInboundPort, err = allocateEgressPort(ctx, tx, ports)
			if err != nil {
				return err
			}
		} else if currentPort != nil {
			p.InboundPort, p.HasInboundPort = *currentPort, true
		}
		p, err = scanEgressProxy(tx.QueryRow(ctx, `
update egress_proxies set name=$2,
  protocol=case when source='manual' then $3 else protocol end,
  server=case when source='manual' then $4 else server end,
  port=case when source='manual' then $5 else port end,
  transport=case when source='manual' then $6::jsonb else transport end,
  tls=case when source='manual' then $7::jsonb else tls end,
  credentials_ciphertext=case when source='manual' then $8 else credentials_ciphertext end,
  credentials_nonce=case when source='manual' then $9 else credentials_nonce end,
  enabled=$10,inbound_port=$12,updated_at=now(),
  node_key=case when source='manual' and $13 <> '' then $13 else node_key end,
  runtime_state=case when $11 and source='manual' then 'swapping' else runtime_state end,
  swap_phase=case when $11 and source='manual' then null else swap_phase end
where id=$1 and retired_at is null returning `+egressColumns,
			p.ID, p.Name, p.Protocol, p.Server, p.Port, string(transport), string(tlsOptions), p.Ciphertext, p.Nonce, p.Enabled, swap, nullablePort(p), p.NodeKey))
		return err
	})
	return p, e
}

func nullablePort(p EgressProxy) *int {
	if !p.HasInboundPort && p.InboundPort == 0 {
		return nil
	}
	port := p.InboundPort
	return &port
}

func allocateEgressPort(ctx context.Context, tx pgx.Tx, ports PortRange) (int, bool, error) {
	if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock($1)", egressAllocationLock); err != nil {
		return 0, false, err
	}
	var port int
	err := tx.QueryRow(ctx, `
select g.port from generate_series($1::int,$2::int) as g(port)
where not exists (select 1 from egress_proxies p where p.inbound_port=g.port and p.retired_at is null)
order by g.port limit 1`, ports.Min, ports.Max).Scan(&port)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, ErrEgressPortExhausted
	}
	if err != nil {
		return 0, false, err
	}
	return port, true, nil
}

// egressLifecyclePayload records stable, non-secret profile metadata for a
// retire or purge audit row. Credentials and the third-party address never
// enter it.
func egressLifecyclePayload(reason *string, before EgressProxy) json.RawMessage {
	payload := map[string]any{
		"id": before.ID, "name": before.Name, "source": before.Source, "source_state": before.SourceState,
		"enabled": before.Enabled, "has_credentials": before.HasCredentials,
	}
	if before.SubscriptionID != nil {
		payload["subscription_id"] = *before.SubscriptionID
	}
	if before.RetiredAt != nil {
		payload["retired_at"] = *before.RetiredAt
	}
	if reason != nil {
		payload["reason"] = *reason
	}
	raw, _ := json.Marshal(payload)
	return raw
}

// RetireEgressProxy removes a profile from live routing without deleting it.
// The row keeps its name, node_key, enabled flag and credentials, so identity
// and usage attribution survive; the inbound port is released and the runtime
// projection is forced to disabled. A subscription-managed node may only be
// retired individually once the subscription no longer reports it as active:
// retiring the subscription is the supported bulk path. Repeating the call is
// idempotent.
func (s *Store) RetireEgressProxy(ctx context.Context, id string, reason *string, a Audit) (EgressProxy, error) {
	var out EgressProxy
	e := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := scanEgressProxy(tx.QueryRow(ctx, "select "+egressColumns+" from egress_proxies where id=$1 for update", id))
		if e != nil {
			return e
		}
		a.Payload = egressLifecyclePayload(reason, before)
		if before.RetiredAt != nil {
			out = before
			return nil
		}
		if before.Source == "subscription" && before.SourceState != "missing" {
			return ErrEgressProfileManaged
		}
		// 退役成员会在快照生成时从每个池里摘除；审计行因此记下受影响的
		// 上游，作为这次摘除的持久记录（REQ-EGP-005）。
		rows, e := tx.Query(ctx, "select upstream_id::text from upstream_egress_proxies where proxy_id=$1 order by upstream_id", id)
		if e != nil {
			return e
		}
		affected := []string{}
		for rows.Next() {
			var upstreamID string
			if e = rows.Scan(&upstreamID); e != nil {
				rows.Close()
				return e
			}
			affected = append(affected, upstreamID)
		}
		e = rows.Err()
		rows.Close()
		if e != nil {
			return e
		}
		if a.Payload, e = withAffectedUpstreams(a.Payload, affected); e != nil {
			return e
		}
		out, e = scanEgressProxy(tx.QueryRow(ctx, `
update egress_proxies set retired_at=now(),retired_by=$2,retire_reason=$3,
  inbound_port=null,runtime_state='disabled',swap_phase=null,updated_at=now()
where id=$1 and retired_at is null returning `+egressColumns, id, a.Actor, reason))
		return e
	})
	return out, e
}

// withAffectedUpstreams extends a lifecycle audit payload with the upstream ids
// whose pools still referenced the profile. Snapshot generation filters a
// retired member out of each pool, so this list is the durable record of that
// removal.
func withAffectedUpstreams(payload json.RawMessage, upstreams []string) (json.RawMessage, error) {
	fields := map[string]any{}
	if e := json.Unmarshal(payload, &fields); e != nil {
		return nil, e
	}
	fields["affected_upstreams"] = upstreams
	return json.Marshal(fields)
}

// PurgeEgressProxy permanently deletes a retired profile. An upstream binding
// is an external reference and blocks it with the full list; historical usage
// keeps its egress_proxy_id because usage_events has no foreign key.
func (s *Store) PurgeEgressProxy(ctx context.Context, id string, reason *string, a Audit) error {
	return s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := scanEgressProxy(tx.QueryRow(ctx, "select "+egressColumns+" from egress_proxies where id=$1 for update", id))
		if e != nil {
			return e
		}
		a.Payload = egressLifecyclePayload(reason, before)
		if before.RetiredAt == nil {
			return ErrConflict
		}
		rows, e := tx.Query(ctx, "select upstream_id::text from upstream_egress_proxies where proxy_id=$1 order by upstream_id", id)
		if e != nil {
			return e
		}
		refs := []Reference{}
		for rows.Next() {
			var ref string
			if e = rows.Scan(&ref); e != nil {
				rows.Close()
				return e
			}
			refs = append(refs, Reference{Kind: "upstream_binding", ID: ref})
		}
		e = rows.Err()
		rows.Close()
		if e != nil {
			return e
		}
		if len(refs) > 0 {
			return &ReferenceConflict{Refs: refs}
		}
		tag, e := tx.Exec(ctx, "delete from egress_proxies where id=$1", id)
		if e == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		// A binding can land between the check and the delete; keep it a conflict.
		if errors.Is(normalize(e), ErrReference) {
			return ErrConflict
		}
		return e
	})
}

// SetEgressProxyState writes the reconciler's projection for one profile.
func (s *Store) SetEgressProxyState(ctx context.Context, id string, state EgressProxyState, a Audit) error {
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		tag, e := tx.Exec(ctx, `
update egress_proxies set runtime_state=$2,swap_phase=$3,last_error=$4,updated_at=now()
where id=$1 and retired_at is null`, id, state.RuntimeState, state.SwapPhase, state.LastError)
		if e == nil && tag.RowsAffected() == 0 {
			var retired bool
			if err := tx.QueryRow(ctx, "select retired_at is not null from egress_proxies where id=$1", id).Scan(&retired); err != nil {
				return normalize(err)
			}
			if retired {
				return nil
			}
			return ErrNotFound
		}
		return e
	})
}

// EgressProxyCredential decrypts the stored credentials of one profile for the
// internal test path. It is the only reader of the ciphertext; nothing in this
// package logs or serialises the result.
func (s *Store) EgressProxyCredential(ctx context.Context, id string, master []byte) (json.RawMessage, error) {
	var ciphertext, nonce []byte
	if e := s.Pool.QueryRow(ctx, "select credentials_ciphertext,credentials_nonce from egress_proxies where id=$1", id).Scan(&ciphertext, &nonce); e != nil {
		return nil, normalize(e)
	}
	if len(ciphertext) == 0 {
		return nil, ErrNotFound
	}
	plain, e := auth.Decrypt(master, ciphertext, nonce)
	if e != nil {
		return nil, e
	}
	return json.RawMessage(plain), nil
}

// EnsureEgressPort allocates the profile's inbound port when an upstream is
// bound before the profile was ever enabled. It is idempotent: a profile that
// already owns a port is left untouched.
func (s *Store) EnsureEgressPort(ctx context.Context, id string, ports PortRange, a Audit) error {
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		return ensureEgressPortTx(ctx, tx, id, ports)
	})
}

// ensureEgressPortTx is the shared allocation primitive. The upstream save
// path calls it in the same transaction as the binding write, so a failed save
// cannot leave an unbound reservation behind.
func ensureEgressPortTx(ctx context.Context, tx pgx.Tx, id string, ports PortRange) error {
	if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock($1)", egressAllocationLock); err != nil {
		return err
	}
	var current *int
	if err := tx.QueryRow(ctx, "select inbound_port from egress_proxies where id=$1 and retired_at is null for update", id).Scan(&current); err != nil {
		return normalize(err)
	}
	if current != nil {
		return nil
	}
	port, _, err := allocateEgressPort(ctx, tx, ports)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "update egress_proxies set inbound_port=$2,updated_at=now() where id=$1 and retired_at is null", id, port)
	return err
}

// ReleaseEgressPort rolls back a reservation made for a binding that was never
// written. It refuses to free a port that an enabled profile or another
// upstream still needs, so callers can safely invoke it on every failed bind
// attempt without racing a concurrent use of the profile.
func (s *Store) ReleaseEgressPort(ctx context.Context, id string, a Audit) error {
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock($1)", egressAllocationLock); err != nil {
			return err
		}
		var port *int
		var enabled bool
		if err := tx.QueryRow(ctx, "select inbound_port,enabled from egress_proxies where id=$1 for update", id).Scan(&port, &enabled); err != nil {
			return normalize(err)
		}
		if port == nil || enabled {
			return nil
		}
		var bound bool
		if err := tx.QueryRow(ctx, "select exists(select 1 from upstream_egress_proxies where proxy_id=$1)", id).Scan(&bound); err != nil {
			return normalize(err)
		}
		if bound {
			return nil
		}
		_, err := tx.Exec(ctx, "update egress_proxies set inbound_port=null,updated_at=now() where id=$1 and inbound_port=$2", id, *port)
		return normalize(err)
	})
}
