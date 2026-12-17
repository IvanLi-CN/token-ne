package store

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const upstreamColumns = "id::text,name,kind,base_url,auth_style,api_key_hint,enabled,tier,connect_timeout_ms,first_byte_timeout_ms,idle_timeout_ms,image_max_attempts,created_at,updated_at,api_key_ciphertext,api_key_nonce,egress_selection,request_compression_algorithm,wire_protocol,provider_preset,compatibility,source::text,archived_at,archived_by,archive_reason"

func scanUpstream(row pgx.Row) (Upstream, error) {
	var u Upstream
	var source string
	e := row.Scan(&u.ID, &u.Name, &u.Kind, &u.BaseURL, &u.AuthStyle, &u.Hint, &u.Enabled, &u.Tier, &u.Connect, &u.FirstByte, &u.Idle, &u.ImageMaxAttempts, &u.Created, &u.Updated, &u.Ciphertext, &u.Nonce, &u.EgressSelection, &u.RequestCompressionAlgorithm, &u.WireProtocol, &u.ProviderPreset, &u.Compatibility, &source, &u.ArchivedAt, &u.ArchivedBy, &u.ArchiveReason)
	if e == nil {
		if e = json.Unmarshal([]byte(source), &u.Source); e == nil && u.Source.Type == "" {
			u.Source.Type = "manual"
		}
	}
	u.LastFour = u.Hint
	u.Masked = auth.Mask(u.Hint)
	u.Compatibility = NormalizeCompatibility(u.Compatibility)
	u.Models = []Capability{}
	u.EgressProxyIDs = []string{}
	return u, normalize(e)
}

type rowQuerier interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

// egressPoolsFor loads the pool of every requested upstream in one query, keyed
// by upstream id. Members come back in stable id order, which is presentation
// only: selection never reads the array order.
func egressPoolsFor(ctx context.Context, q rowQuerier, ids []string) (map[string][]string, error) {
	out := map[string][]string{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, e := q.Query(ctx, "select upstream_id::text,proxy_id::text from upstream_egress_proxies where upstream_id = any($1::uuid[]) order by upstream_id,proxy_id", ids)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	for rows.Next() {
		var upstream, proxy string
		if e = rows.Scan(&upstream, &proxy); e != nil {
			return nil, e
		}
		out[upstream] = append(out[upstream], proxy)
	}
	return out, rows.Err()
}

// poolMembersForWrite validates the requested pool inside a transaction. A
// member already bound to this upstream may be retired: its row stays as the
// tombstone that makes the published snapshot fail closed, and it gets no port
// back. Adding a retired or unknown member is still rejected.
func poolMembersForWrite(ctx context.Context, tx pgx.Tx, upstreamID string, want []string, ports *PortRange) error {
	existing := map[string]bool{}
	rows, e := tx.Query(ctx, "select proxy_id::text from upstream_egress_proxies where upstream_id=$1", upstreamID)
	if e != nil {
		return e
	}
	for rows.Next() {
		var id string
		if e = rows.Scan(&id); e != nil {
			rows.Close()
			return e
		}
		existing[id] = true
	}
	if e = rows.Err(); e != nil {
		rows.Close()
		return e
	}
	rows.Close()
	for _, id := range want {
		var retired bool
		if e := tx.QueryRow(ctx, "select retired_at is not null from egress_proxies where id=$1", id).Scan(&retired); e != nil {
			if errors.Is(e, pgx.ErrNoRows) {
				return &FieldError{Path: "egress_proxy_ids", Reason: "referenced egress proxy does not exist or is retired", Kind: ErrReference}
			}
			return e
		}
		if retired {
			if existing[id] {
				continue
			}
			return &FieldError{Path: "egress_proxy_ids", Reason: "referenced egress proxy does not exist or is retired", Kind: ErrReference}
		}
		if ports != nil {
			if e := ensureEgressPortTx(ctx, tx, id, *ports); e != nil {
				return e
			}
		}
	}
	return nil
}

// replaceEgressPool makes the join table match want. Rows that stay are left
// untouched so a re-save never reallocates an existing member's port.
func replaceEgressPool(ctx context.Context, tx pgx.Tx, upstreamID string, want []string) error {
	// An empty want is a real unbind: delete every row explicitly, because an
	// empty array parameter can encode as NULL and any(NULL) matches nothing.
	if len(want) == 0 {
		_, e := tx.Exec(ctx, "delete from upstream_egress_proxies where upstream_id=$1", upstreamID)
		return e
	}
	if _, e := tx.Exec(ctx, "delete from upstream_egress_proxies where upstream_id=$1 and not (proxy_id = any($2::uuid[]))", upstreamID, want); e != nil {
		return e
	}
	_, e := tx.Exec(ctx, "insert into upstream_egress_proxies (upstream_id,proxy_id) select $1,unnest($2::uuid[]) on conflict do nothing", upstreamID, want)
	return normalize(e)
}

// loadPool fills the pool of a scanned upstream. A row scan cannot carry the
// join table, so every path that hands an upstream to a caller must call this
// after scanning; otherwise the caller reads an empty pool as direct egress.
func loadPool(ctx context.Context, q rowQuerier, u *Upstream) error {
	pools, e := egressPoolsFor(ctx, q, []string{u.ID})
	if e != nil {
		return e
	}
	u.EgressProxyIDs = pools[u.ID]
	if u.EgressProxyIDs == nil {
		u.EgressProxyIDs = []string{}
	}
	return nil
}

func capabilitiesFor(ctx context.Context, q rowQuerier, id string) ([]Capability, error) {
	rows, e := q.Query(ctx, "select upstream_model_id,model_id,tier from upstream_models where upstream_id=$1 and archived_at is null order by upstream_model_id,model_id", id)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []Capability{}
	for rows.Next() {
		var c Capability
		if e = rows.Scan(&c.UpstreamModelID, &c.ModelID, &c.Tier); e != nil {
			return nil, e
		}
		out = append(out, c)
	}
	return out, rows.Err()
}
func (s *Store) Upstream(ctx context.Context, id string) (Upstream, error) {
	return s.upstream(ctx, id, false)
}

// UpstreamIncludingArchived is the management read for the recycle bin. Every
// live path uses Upstream instead, so an archived row fails closed.
func (s *Store) UpstreamIncludingArchived(ctx context.Context, id string) (Upstream, error) {
	return s.upstream(ctx, id, true)
}

func (s *Store) upstream(ctx context.Context, id string, includeArchived bool) (Upstream, error) {
	q := "select " + upstreamColumns + " from upstreams where id=$1"
	if !includeArchived {
		q += " and archived_at is null"
	}
	u, e := scanUpstream(s.Pool.QueryRow(ctx, q, id))
	if e == nil {
		u.Models, e = capabilitiesFor(ctx, s.Pool, id)
	}
	if e == nil {
		e = loadPool(ctx, s.Pool, &u)
	}
	return u, e
}
func (s *Store) Upstreams(ctx context.Context) ([]Upstream, error) {
	return s.UpstreamsByState(ctx, UpstreamStateActive)
}

// UpstreamsByState lists upstreams for the management view. Active is the
// default live set; archived is the recycle bin; all is administrator-only at
// the HTTP boundary.
func (s *Store) UpstreamsByState(ctx context.Context, state string) ([]Upstream, error) {
	where := " where archived_at is null"
	switch state {
	case "", UpstreamStateActive:
	case UpstreamStateArchived:
		where = " where archived_at is not null"
	case UpstreamStateAll:
		where = ""
	default:
		return nil, &FieldError{Path: "state", Reason: "must be active, archived or all", Kind: ErrReference}
	}
	rows, e := s.Pool.Query(ctx, "select "+upstreamColumns+" from upstreams"+where+" order by created_at,id")
	if e != nil {
		return nil, e
	}
	out := []Upstream{}
	for rows.Next() {
		u, e := scanUpstream(rows)
		if e != nil {
			rows.Close()
			return nil, e
		}
		out = append(out, u)
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return nil, e
	}
	for i := range out {
		out[i].Models, e = capabilitiesFor(ctx, s.Pool, out[i].ID)
		if e != nil {
			return nil, e
		}
	}
	ids := make([]string, len(out))
	for i := range out {
		ids[i] = out[i].ID
	}
	var pools map[string][]string
	if pools, e = egressPoolsFor(ctx, s.Pool, ids); e != nil {
		return nil, e
	}
	for i := range out {
		if pool := pools[out[i].ID]; pool != nil {
			out[i].EgressProxyIDs = pool
		}
	}
	return out, nil
}

type UpstreamName struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// UpstreamNames returns the active directory projection for the requested IDs.
func (s *Store) UpstreamNames(ctx context.Context, ids []string) ([]UpstreamName, error) {
	rows, err := s.Pool.Query(ctx, `select id::text,name from upstreams where id=any($1::uuid[]) and archived_at is null`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]UpstreamName, 0, len(ids))
	for rows.Next() {
		var entry UpstreamName
		if err := rows.Scan(&entry.ID, &entry.Name); err != nil {
			return nil, err
		}
		out = append(out, entry)
	}
	return out, rows.Err()
}

func (s *Store) SaveUpstream(ctx context.Context, u Upstream, create bool, a Audit, defaultAllowInsecure bool) (Upstream, error) {
	return s.saveUpstream(ctx, u, create, nil, a, defaultAllowInsecure)
}

// SaveUpstreamWithPort reserves the binding port in the same transaction as
// the upstream write. The API uses it when a create or binding change needs a
// port, so a failed write rolls the reservation back atomically.
func (s *Store) SaveUpstreamWithPort(ctx context.Context, u Upstream, create bool, ports PortRange, a Audit, defaultAllowInsecure bool) (Upstream, error) {
	return s.saveUpstream(ctx, u, create, &ports, a, defaultAllowInsecure)
}

func (s *Store) saveUpstream(ctx context.Context, u Upstream, create bool, ports *PortRange, a Audit, defaultAllowInsecure bool) (Upstream, error) {
	if create && u.ID == "" {
		u.ID = uuid.NewString()
	}
	if create && u.Source.Type == "" {
		u.Source.Type = "manual"
	}
	// The column is not-null with a floor of 1: a caller that leaves the budget
	// unset means the contract default, and the management API has already
	// rejected an explicit out-of-range value.
	if u.ImageMaxAttempts == 0 {
		u.ImageMaxAttempts = 1
	}
	u.Compatibility = NormalizeCompatibility(u.Compatibility)
	if len(u.Compatibility) == 0 {
		u.Compatibility = json.RawMessage("{}")
	}
	u.Tier, u.Enabled = NormalizeTier(u.Tier, u.Enabled)
	// The management API defaults an omitted policy to sticky, matching the
	// contract default; an empty pool ignores it.
	if u.EgressSelection == "" {
		u.EgressSelection = "sticky"
	}
	models := u.Models
	// The scan below replaces u with the row it just wrote, which cannot carry the
	// join table; keep the requested pool so the write and the reply agree.
	pool := append(make([]string, 0, len(u.EgressProxyIDs)), u.EgressProxyIDs...)
	e := s.mutate(ctx, a, func(tx pgx.Tx) error {
		// The settings write checks active upstreams under this lock, so an
		// upstream save cannot commit between its scan and the setting write.
		if _, err := tx.Exec(ctx, upstreamEgressLockSQL); err != nil {
			return err
		}
		if err := requireUpstreamEgress(ctx, tx, u, defaultAllowInsecure); err != nil {
			return err
		}
		if u.RejectRepeatedUpstreamModel && HasRepeatedUpstreamModel(models) {
			return ErrUpstreamMultiBindingUnavailable
		}
		q := "update upstreams set name=$2,kind=$3,base_url=$4,auth_style=$5,api_key_hint=$6,enabled=$7,connect_timeout_ms=$8,first_byte_timeout_ms=$9,idle_timeout_ms=$10,image_max_attempts=$11,api_key_ciphertext=$12,api_key_nonce=$13,egress_selection=$14,request_compression_algorithm=$15,wire_protocol=$16,tier=$17,provider_preset=$18,compatibility=$19,updated_at=now() where id=$1 returning "
		if create {
			q = "insert into upstreams(id,name,kind,base_url,auth_style,api_key_hint,enabled,connect_timeout_ms,first_byte_timeout_ms,idle_timeout_ms,image_max_attempts,api_key_ciphertext,api_key_nonce,egress_selection,request_compression_algorithm,wire_protocol,tier,provider_preset,compatibility,source) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) returning "
		}
		// A dangling or newly added retired member is a field error; a retired
		// member that is already bound stays as the tombstone the snapshot fails
		// closed on. Ports are reserved in this transaction: a failure changes
		// nothing.
		if err := poolMembersForWrite(ctx, tx, u.ID, u.EgressProxyIDs, ports); err != nil {
			return err
		}
		if create && u.Source.Type == "hub_companion" && u.Source.HubKeyID != nil {
			// Serialize the check with concurrent creates; the partial unique index remains the backstop.
			if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock(hashtextextended($1, 0))", *u.Source.HubKeyID); err != nil {
				return err
			}
			var existing string
			err := tx.QueryRow(ctx, "select id::text from upstreams where source->>'type'='hub_companion' and source->>'hub_key_id'=$1", *u.Source.HubKeyID).Scan(&existing)
			if err == nil {
				return &FieldError{Path: "source.hub_key_id", Reason: "HUB key is already linked to another upstream", Kind: ErrConflict}
			}
			if !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
		}
		source, _ := json.Marshal(u.Source)
		args := []any{u.ID, u.Name, u.Kind, u.BaseURL, u.AuthStyle, u.Hint, u.Enabled, u.Connect, u.FirstByte, u.Idle, u.ImageMaxAttempts, u.Ciphertext, u.Nonce, u.EgressSelection, u.RequestCompressionAlgorithm, u.WireProtocol, u.Tier, u.ProviderPreset, u.Compatibility}
		if create {
			args = append(args, source)
		}
		var err error
		u, err = scanUpstream(tx.QueryRow(ctx, q+upstreamColumns, args...))
		if err != nil {
			return err
		}
		if err = replaceEgressPool(ctx, tx, u.ID, pool); err != nil {
			return err
		}
		return replaceUpstreamBindings(ctx, tx, u.ID, models, a.Actor)
	})
	u.EgressProxyIDs = pool
	u.Models = models
	return u, e
}

const keyColumns = "id::text,name,key_prefix,enabled,allowed_models,max_inflight,created_at,last_used_at,key_sha256,archived_at,archived_by,archive_reason"

func scanKey(row pgx.Row) (Key, error) {
	var k Key
	e := row.Scan(&k.ID, &k.Name, &k.Prefix, &k.Enabled, &k.Allowed, &k.MaxInflight, &k.Created, &k.LastUsed, &k.Hash,
		&k.ArchivedAt, &k.ArchivedBy, &k.ArchiveReason)
	return k, normalize(e)
}
func (s *Store) Key(ctx context.Context, id string) (Key, error) {
	return scanKey(s.Pool.QueryRow(ctx, "select "+keyColumns+" from downstream_api_keys where id=$1 and archived_at is null", id))
}

// KeyIncludingArchived is the restore/purge diagnostic read. Default reads
// never return an archived key.
func (s *Store) KeyIncludingArchived(ctx context.Context, id string) (Key, error) {
	return scanKey(s.Pool.QueryRow(ctx, "select "+keyColumns+" from downstream_api_keys where id=$1", id))
}
func (s *Store) Keys(ctx context.Context) ([]Key, error) {
	rows, e := s.Pool.Query(ctx, "select "+keyColumns+" from downstream_api_keys where archived_at is null order by created_at,id")
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []Key{}
	for rows.Next() {
		k, e := scanKey(rows)
		if e != nil {
			return nil, e
		}
		out = append(out, k)
	}
	return out, rows.Err()
}
func (s *Store) SaveKey(ctx context.Context, k Key, create bool, a Audit) (Key, error) {
	plain := k.Plaintext
	e := s.mutate(ctx, a, func(tx pgx.Tx) error {
		q := "update downstream_api_keys set name=$2,key_prefix=$3,enabled=$4,allowed_models=$5,max_inflight=$6,key_sha256=$7 where id=$1 and archived_at is null returning "
		if create {
			q = "insert into downstream_api_keys(id,name,key_prefix,enabled,allowed_models,max_inflight,key_sha256) values($1,$2,$3,$4,$5,$6,$7) returning "
		}
		var err error
		k, err = scanKey(tx.QueryRow(ctx, q+keyColumns, k.ID, k.Name, k.Prefix, k.Enabled, k.Allowed, k.MaxInflight, k.Hash))
		return err
	})
	k.Plaintext = plain
	return k, e
}
func (s *Store) Audits(ctx context.Context, c *Cursor, limit int) ([]Audit, error) {
	q := "select id::text,actor,action,target_type,target_id,payload,host(client_ip),created_at from audit_events"
	args := []any{}
	if c != nil {
		q += " where (created_at,id)<($1,$2::uuid)"
		args = append(args, c.Time, c.ID)
	}
	q += " order by created_at desc,id desc limit "
	if c != nil {
		q += "$3"
	} else {
		q += "$1"
	}
	args = append(args, limit)
	rows, e := s.Pool.Query(ctx, q, args...)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []Audit{}
	for rows.Next() {
		var a Audit
		if e = rows.Scan(&a.ID, &a.Actor, &a.Action, &a.TargetType, &a.TargetID, &a.Payload, &a.ClientIP, &a.Created); e != nil {
			return nil, e
		}
		out = append(out, a)
	}
	return out, rows.Err()
}
