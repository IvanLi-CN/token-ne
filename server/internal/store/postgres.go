package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/migrations"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/lock"
)

// DB is the narrow PostgreSQL boundary used by the repository and its tests.
type DB interface {
	Begin(context.Context) (pgx.Tx, error)
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
	Query(context.Context, string, ...any) (pgx.Rows, error)
	QueryRow(context.Context, string, ...any) pgx.Row
	Ping(context.Context) error
	Close()
}
type Store struct {
	Pool DB
	// RetentionDays keep the route-trace facts bounded; zero falls back to the
	// documented 30/7 day defaults.
	UsageRetentionDays          int
	RouteRejectionRetentionDays int
	UsageRollupRetentionDays    int
}

func Open(ctx context.Context, dsn string) (*Store, error) {
	cfg, e := pgxpool.ParseConfig(dsn)
	if e != nil {
		return nil, e
	}
	cfg.MaxConns = 20
	cfg.MinConns = 1
	cfg.ConnConfig.ConnectTimeout = 5 * time.Second
	p, e := pgxpool.NewWithConfig(ctx, cfg)
	if e != nil {
		return nil, e
	}
	s := &Store{Pool: p}
	if e = p.Ping(ctx); e != nil {
		p.Close()
		return nil, e
	}
	db, e := sql.Open("pgx", dsn)
	if e != nil {
		p.Close()
		return nil, e
	}
	defer db.Close()
	locker, e := lock.NewPostgresSessionLocker()
	if e != nil {
		p.Close()
		return nil, e
	}
	provider, e := goose.NewProvider(goose.DialectPostgres, db, migrations.FS, goose.WithSessionLocker(locker))
	if e == nil {
		_, e = provider.Up(ctx)
	}
	if e != nil {
		p.Close()
		return nil, e
	}
	return s, nil
}
func (s *Store) Close()                         { s.Pool.Close() }
func (s *Store) Ping(ctx context.Context) error { return s.Pool.Ping(ctx) }
func (s *Store) Bootstrap(ctx context.Context, username, password string) error {
	tx, e := s.Pool.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, "select pg_advisory_xact_lock(735104)"); e != nil {
		return e
	}
	var count int
	if e = tx.QueryRow(ctx, "select count(*) from admin_users where archived_at is null").Scan(&count); e != nil {
		return e
	}
	if count == 0 {
		hash, e := auth.HashPassword(password)
		if e != nil {
			return e
		}
		_, e = tx.Exec(ctx, "insert into admin_users(id,username,password_hash) values($1,$2,$3)", uuid.NewString(), username, hash)
		if e != nil {
			return e
		}
	}
	return tx.Commit(ctx)
}
func normalize(e error) error {
	if errors.Is(e, pgx.ErrNoRows) {
		return ErrNotFound
	}
	var p *pgconn.PgError
	if errors.As(e, &p) {
		switch p.Code {
		case "23505":
			if p.ConstraintName == "egress_proxies_manual_node" || p.ConstraintName == "egress_proxies_subscription_node" {
				return ErrEgressProfileDuplicate
			}
			return ErrConflict
		case "23503":
			return ErrReference
		case "23514", "22001", "22003":
			return ErrReference
		}
	}
	return e
}

func writeAudit(ctx context.Context, tx pgx.Tx, a Audit) error {
	if a.ID == "" {
		a.ID = uuid.NewString()
	}
	if len(a.Payload) == 0 {
		a.Payload = json.RawMessage("{}")
	}
	_, e := tx.Exec(ctx, "insert into audit_events(id,actor,action,target_type,target_id,payload,client_ip) values($1,$2,$3,$4,$5,$6,$7::text::inet)", a.ID, a.Actor, a.Action, a.TargetType, a.TargetID, a.Payload, a.ClientIP)
	return e
}
func (s *Store) mutate(ctx context.Context, a Audit, f func(pgx.Tx) error) error {
	return s.mutateWithAudit(ctx, &a, f)
}

// mutateWithAudit lets the transaction callback extend the audit payload with
// the row snapshot it read under the same locks.
func (s *Store) mutateWithAudit(ctx context.Context, a *Audit, f func(pgx.Tx) error) error {
	tx, e := s.Pool.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	if e = f(tx); e != nil {
		return normalize(e)
	}
	if e = writeAudit(ctx, tx, *a); e != nil {
		return e
	}
	return tx.Commit(ctx)
}

func (s *Store) RecordAudit(ctx context.Context, a Audit) error {
	return s.mutate(ctx, a, func(pgx.Tx) error { return nil })
}
func (s *Store) InvalidateSession(ctx context.Context, id string, a Audit) error {
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		tag, e := tx.Exec(ctx, "update admin_users set session_version=session_version+1,updated_at=now() where id=$1", id)
		if e == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return e
	})
}

const modelColumns = "m.model_id,m.enabled,m.kind,to_char(m.shutdown_date,'YYYY-MM-DD'),r.input_usd_per_mtok::float8,r.cached_input_usd_per_mtok::float8,r.cache_write_usd_per_mtok::float8,r.audio_input_usd_per_mtok::float8,r.audio_output_usd_per_mtok::float8,r.reasoning_usd_per_mtok::float8,r.output_usd_per_mtok::float8,r.image_input_usd_per_mtok::float8,r.cached_image_input_usd_per_mtok::float8,r.image_output_usd_per_mtok::float8,coalesce(r.tiers::text,'[]'),m.created_at,m.updated_at,coalesce(r.source,'manual'),r.source_id,coalesce(r.locked,false),coalesce(r.id::text,''),coalesce(r.created_at,m.created_at),m.archived_at,m.archived_by,m.archive_reason,m.price_ledger_id::text,nullif(m.price_ledger_bound_at,'0001-01-01 00:00:00+00'::timestamptz),(select count(*) from price_timelines t where t.ledger_id=m.price_ledger_id and t.upstream_id is not null),(select count(*) from price_ledger_source_mappings sm where sm.ledger_id=m.price_ledger_id)"

func scanModel(row pgx.Row) (Model, error) {
	var m Model
	var state PriceRevisionState
	var tiers string
	e := row.Scan(&m.ID, &m.Enabled, &m.Kind, &m.Shutdown,
		&m.Billing.Input, &m.Billing.Cached, &m.Billing.CacheWrite, &m.Billing.AudioIn, &m.Billing.AudioOut, &m.Billing.Reasoning, &m.Billing.Output,
		&m.Billing.ImageIn, &m.Billing.CachedImageIn, &m.Billing.ImageOut,
		&tiers, &m.Created, &m.Updated,
		&state.Source, &state.SourceID, &state.Locked, &state.PriceRevisionID, &state.RevisionCreatedAt,
		&m.ArchivedAt, &m.ArchivedBy, &m.ArchiveReason,
		&m.PriceLedgerID, &m.PriceLedgerBoundAt, &m.LedgerOverrideCount, &m.LedgerMappingCount)
	m.Billing.Tiers = unmarshalTiers([]byte(tiers))
	state.UpdatedAt = m.Updated
	m.BillingState = &state
	return m, normalize(e)
}
func (s *Store) Model(ctx context.Context, id string) (Model, error) {
	return s.model(ctx, id, false)
}

// ModelIncludingArchived is the restore/purge diagnostic read. Default reads
// never return an archived model.
func (s *Store) ModelIncludingArchived(ctx context.Context, id string) (Model, error) {
	return s.model(ctx, id, true)
}

func (s *Store) model(ctx context.Context, id string, includeArchived bool) (Model, error) {
	query := "select " + modelColumns + " from models m left join price_revisions r on r.id=m.billing_revision_id where m.model_id=$1"
	if !includeArchived {
		query += " and m.archived_at is null"
	}
	m, e := scanModel(s.Pool.QueryRow(ctx, query, id))
	if e != nil {
		return m, e
	}
	if e := attachModelTimeline(ctx, s.Pool, &m); e != nil {
		return m, e
	}
	return m, nil
}
func (s *Store) Models(ctx context.Context) ([]Model, error) {
	rows, e := s.Pool.Query(ctx, "select "+modelColumns+" from models m left join price_revisions r on r.id=m.billing_revision_id where m.archived_at is null order by m.model_id")
	if e != nil {
		return nil, e
	}
	out := []Model{}
	for rows.Next() {
		m, e := scanModel(rows)
		if e != nil {
			rows.Close()
			return nil, e
		}
		out = append(out, m)
	}
	if e := rows.Err(); e != nil {
		rows.Close()
		return nil, e
	}
	rows.Close()
	if e := s.attachModelTimelines(ctx, out); e != nil {
		return nil, e
	}
	return out, nil
}

// attachModelTimelines loads every global timeline and its current segments
// in two statements, then attaches them without per-model round trips.
func (s *Store) attachModelTimelines(ctx context.Context, models []Model) error {
	if len(models) == 0 {
		return nil
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `set transaction isolation level repeatable read, read only`); err != nil {
		return err
	}
	byModel := map[string]*PriceTimeline{}
	ids := make([]string, 0, len(models))
	for i := range models {
		ids = append(ids, models[i].ID)
	}
	rows, err := tx.Query(ctx, `select t.id::text,b.model_id,t.scope,t.current_version,l.pricing_version
from model_price_ledger_bindings b
join price_timelines t on t.ledger_id=b.ledger_id and t.upstream_id is null
join price_ledgers l on l.id=b.ledger_id
where b.released_at is null and b.model_id=any($1::text[])`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		t := &PriceTimeline{UpstreamID: nil}
		if err := rows.Scan(&t.ID, &t.ModelID, &t.Scope, &t.Version, &t.PricingVersion); err != nil {
			rows.Close()
			return normalize(err)
		}
		byModel[t.ModelID] = t
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	// A shared ledger has one global timeline but many bound models. Emit the
	// segment rows once per bound model and attach them to that model's own
	// timeline object, so every model sees the full segment set exactly once.
	rows, err = tx.Query(ctx, `select b.model_id,s.timeline_id::text,`+timelineSegmentColumns+`
from price_timeline_segments s
join price_timelines t on t.id=s.timeline_id
join price_revisions r on r.id=s.price_revision_id
join model_price_ledger_bindings b on b.ledger_id=t.ledger_id and b.released_at is null and b.model_id=any($1::text[])
where t.upstream_id is null and s.version=t.current_version
order by b.model_id,s.valid_from,s.id`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		var boundModel, timelineID string
		var seg TimelineSegment
		var tiers string
		if err := rows.Scan(&boundModel, &timelineID, &seg.ID, &seg.ValidFrom, &seg.ValidTo, &seg.PriceRevisionID, &seg.RevisionCreatedAt,
			&seg.Input, &seg.Cached, &seg.CacheWrite, &seg.AudioIn, &seg.AudioOut, &seg.Reasoning, &seg.Output,
			&seg.ImageIn, &seg.CachedImageIn, &seg.ImageOut, &tiers, &seg.Source, &seg.SourceID, &seg.Locked); err != nil {
			rows.Close()
			return normalize(err)
		}
		seg.Tiers = unmarshalTiers([]byte(tiers))
		if t := byModel[boundModel]; t != nil && t.ID == timelineID {
			t.Segments = append(t.Segments, seg)
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	now := time.Now().UTC()
	for i := range models {
		t := byModel[models[i].ID]
		if t == nil {
			models[i].Billing = Billing{}
			models[i].CurrentPrice = nil
			models[i].NextChange = nil
			models[i].PricingGap = true
			continue
		}
		t.Segments = mergeTimelineSegments(t.Segments)
		deriveTimelineWindow(t, now)
		attachTimeline(&models[i], t)
	}
	return tx.Commit(ctx)
}
func (s *Store) SaveModel(ctx context.Context, m Model, create bool, a Audit) (Model, error) {
	return s.SaveModelWithLedger(ctx, m, create, nil, a)
}

// SaveModelWithLedger saves the model and, when ledgerID is set, rebinds it in
// the same transaction. A failed bind therefore never leaves a half-applied
// model behind, and the returned model is re-read with the new ledger's price
// snapshot instead of the one written by the save.
func (s *Store) SaveModelWithLedger(ctx context.Context, m Model, create bool, ledgerID *string, a Audit) (Model, error) {
	e := s.mutate(ctx, a, func(tx pgx.Tx) error {
		saved, err := saveModel(ctx, tx, m, create, a.Actor, ledgerID)
		if err != nil {
			return err
		}
		m = saved
		if ledgerID == nil {
			return nil
		}
		var previousLedger *string
		if err := tx.QueryRow(ctx, `select price_ledger_id::text from models where model_id=$1`, m.ID).Scan(&previousLedger); err != nil {
			return normalize(err)
		}
		// Echoing the current ledger is not a rebind: do not close and reopen the
		// interval or write a binding audit for an unchanged value.
		if previousLedger != nil && *previousLedger == *ledgerID {
			return nil
		}
		if err := bindModelChecked(ctx, tx, m.ID, *ledgerID); err != nil {
			return err
		}
		bound, err := modelInTx(ctx, tx, m.ID)
		if err != nil {
			return err
		}
		m = bound
		target := m.ID
		bindAudit := Audit{
			Actor: a.Actor, Action: "model.price_ledger.bind", TargetType: "model", TargetID: &target,
			Payload: priceAuditPayload(map[string]any{
				"model_id":             m.ID,
				"from_ledger_id":       previousLedger,
				"to_ledger_id":         *ledgerID,
				"binding_effective_at": m.PriceLedgerBoundAt,
				"result":               "bound",
			}),
		}
		return writeAudit(ctx, tx, bindAudit)
	})
	return m, e
}

// Reference is one stored row that still points at an entity scheduled for
// deletion. Kind names the referencing collection: capability, route_rule,
// price_override or affinity_manual.
type Reference struct {
	Kind string
	ID   string
	// UpstreamModelID names the binding side of a capability reference.
	UpstreamModelID string
	// PromptCacheKey is only set for affinity references; Label renders its
	// fingerprint so conflict details never expose the raw conversation key.
	PromptCacheKey string
}

// Label renders the reference for conflict details.
func (r Reference) Label() string {
	if r.Kind == "affinity_manual" {
		return AffinityFingerprint(r.ID, r.PromptCacheKey)
	}
	if r.UpstreamModelID != "" {
		return r.UpstreamModelID
	}
	return r.ID
}

// ReferenceConflict reports why a delete was refused so the API can list every
// blocking reference instead of a bare foreign-key violation.
type ReferenceConflict struct {
	Refs []Reference
}

func (e *ReferenceConflict) Error() string {
	return "resource is still referenced by other resources"
}

// deletionReferences lists rows that block deleting kind/id. Foreign keys that
// cascade (capabilities, catalog, policies on an upstream) are deliberately
// absent: they never block a delete.
func deletionReferences(ctx context.Context, tx pgx.Tx, kind, id string) ([]Reference, error) {
	var query string
	switch kind {
	case "model":
		query = `select distinct kind,id,upstream_model_id,prompt_cache_key from (
 select 'capability' as kind, upstream_id::text as id, upstream_model_id, '' as prompt_cache_key from upstream_models where model_id=$1 and archived_at is null
 union all select 'route_rule', id::text, '', '' from model_route_rules where target_model_id=$1
 union all select 'price_override', upstream_id::text, '', '' from model_prices where model_id=$1
) r order by kind,id`
	case "upstream":
		query = `select distinct kind,id,upstream_model_id,prompt_cache_key from (
 select 'route_rule' as kind, id::text as id, '' as upstream_model_id, '' as prompt_cache_key from model_route_rules where upstream_id=$1
 union all select 'price_override', model_id, '', '' from model_prices where upstream_id=$1
 union all select 'affinity_manual', downstream_key_id::text, '', prompt_cache_key from conversation_affinity_fallbacks where upstream_id=$1
 union all select 'affinity_manual', downstream_key_id::text, '', prompt_cache_key from conversation_affinity_bindings where upstream_id=$1 and source='manual_seed'
) r order by kind,id`
	default:
		return nil, nil
	}
	rows, err := tx.Query(ctx, query, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	refs := []Reference{}
	for rows.Next() {
		var ref Reference
		if err = rows.Scan(&ref.Kind, &ref.ID, &ref.UpstreamModelID, &ref.PromptCacheKey); err != nil {
			return nil, err
		}
		refs = append(refs, ref)
	}
	return refs, rows.Err()
}

func (s *Store) Delete(ctx context.Context, kind, id string, a Audit) error {
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		refs, e := deletionReferences(ctx, tx, kind, id)
		if e != nil {
			return e
		}
		if len(refs) > 0 {
			return &ReferenceConflict{Refs: refs}
		}
		var q string
		switch kind {
		case "model":
			q = "delete from models where model_id=$1"
		case "upstream":
			// Automatic exact bindings may die with the upstream; manual fallback
			// and manual_seed bindings are references and blocked above.
			if _, e := tx.Exec(ctx, `delete from conversation_affinity_bindings where upstream_id=$1 and source='automatic'`, id); e != nil {
				return e
			}
			q = "delete from upstreams where id=$1"
		case "downstream_key":
			q = "delete from downstream_api_keys where id=$1"
		default:
			return errors.New("unknown resource")
		}
		tag, e := tx.Exec(ctx, q, id)
		if e == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		// A concurrent reference can still land between the check and the
		// delete; keep the constraint violation mapped to a conflict.
		if (kind == "model" || kind == "upstream") && errors.Is(normalize(e), ErrReference) {
			return ErrConflict
		}
		return e
	})
}
