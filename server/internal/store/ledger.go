package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// A Price ledger is a shared pricing identity. Several system models bind to
// one ledger many-to-one, and every model keeps a half-open binding history
// that is the only authority for resolving the ledger in effect at an event
// instant. Ledgers are archived, never removed: their revisions and timelines
// are immutable price history.
var (
	ErrLedgerNameTaken         = errors.New("ledger name taken")
	ErrLedgerConflict          = errors.New("ledger conflict")
	ErrInvalidBindingEffective = errors.New("invalid binding effective instant")
	ErrLedgerArchived          = errors.New("ledger archived")
	ErrBackfillOutOfRange      = errors.New("backfill instant not in the past")
)

// LedgerScopeSummary is the read shape for one ledger scope. UpstreamID is nil
// for the global scope.
type LedgerScopeSummary struct {
	UpstreamID     *string    `json:"upstream_id"`
	Scope          string     `json:"scope"`
	Current        *Billing   `json:"current"`
	RevisionID     *string    `json:"price_revision_id"`
	Locked         bool       `json:"locked"`
	MappedSource   *string    `json:"source_model_id"`
	MappedSourceID *string    `json:"source_id"`
	UpdatedAt      *time.Time `json:"updated_at"`
}

// Ledger is one shared pricing identity.
type Ledger struct {
	ID              string     `json:"ledger_id"`
	Name            string     `json:"name"`
	Locked          bool       `json:"locked"`
	PricingVersion  int64      `json:"pricing_version"`
	CreatedAt       time.Time  `json:"created_at"`
	UpdatedAt       time.Time  `json:"updated_at"`
	ArchivedAt      *time.Time `json:"archived_at"`
	ArchivedBy      *string    `json:"archived_by"`
	ArchiveReason   *string    `json:"archive_reason"`
	BoundModelCount int        `json:"bound_model_count"`
	ScopeCount      int        `json:"scope_count"`
	MappingCount    int        `json:"mapping_count"`

	// Global carries the global scope summary so a list row can show the price
	// it actually prices at; overrides are summarized by count only.
	Global *LedgerScopeSummary `json:"global_scope,omitempty"`
}

// LedgerBinding is one half-open binding interval of a system model.
type LedgerBinding struct {
	ID          string     `json:"id"`
	ModelID     string     `json:"model_id"`
	LedgerID    string     `json:"ledger_id"`
	EffectiveAt time.Time  `json:"effective_at"`
	ReleasedAt  *time.Time `json:"released_at"`
	CreatedAt   time.Time  `json:"created_at"`
}

const ledgerColumns = `l.id::text,l.name,l.locked,l.pricing_version,l.created_at,l.updated_at,
l.archived_at,l.archived_by,l.archive_reason`

// The recalculation layer compares a job's captured target version against the
// ledger version of the model's open binding.
const ledgerVersionForModel = `select l.pricing_version
from price_ledgers l join model_price_ledger_bindings b on b.ledger_id=l.id
where b.model_id=$1 and b.released_at is null`

const ledgerVersionForModelForUpdate = `select l.pricing_version
from price_ledgers l join model_price_ledger_bindings b on b.ledger_id=l.id
where b.model_id=$1 and b.released_at is null for update of l`

const revisionBillingColumns = `input_usd_per_mtok::float8,cached_input_usd_per_mtok::float8,cache_write_usd_per_mtok::float8,
audio_input_usd_per_mtok::float8,audio_output_usd_per_mtok::float8,reasoning_usd_per_mtok::float8,output_usd_per_mtok::float8,
image_input_usd_per_mtok::float8,cached_image_input_usd_per_mtok::float8,image_output_usd_per_mtok::float8,tiers::text`

func scanLedger(row pgx.Row) (Ledger, error) {
	var l Ledger
	err := row.Scan(&l.ID, &l.Name, &l.Locked, &l.PricingVersion, &l.CreatedAt, &l.UpdatedAt,
		&l.ArchivedAt, &l.ArchivedBy, &l.ArchiveReason)
	return l, normalize(err)
}

// ensureLedgerTimeline creates the empty global timeline of a fresh ledger.
// A ledger with no segment reads as an unpriced gap, which is exactly what the
// inline-create and preset paths require: no invented price, no pseudo segment.
func ensureLedgerTimeline(ctx context.Context, tx pgx.Tx, ledgerID string) (string, error) {
	var id string
	err := tx.QueryRow(ctx, `select id::text from price_timelines where ledger_id=$1 and upstream_id is null`, ledgerID).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", normalize(err)
	}
	id = uuid.NewString()
	if _, err := tx.Exec(ctx, `insert into price_timelines(id,ledger_id,upstream_id,scope,current_version) values($1,$2,null,'global',1)`, id, ledgerID); err != nil {
		return "", normalize(err)
	}
	if _, err := tx.Exec(ctx, `insert into price_timeline_versions(timeline_id,version,reason) values($1,1,'initial')`, id); err != nil {
		return "", normalize(err)
	}
	return id, nil
}

// currentGlobalRevisionID returns the revision covering now in the ledger's
// global scope, or nil when the global scope is an unpriced gap.
func currentGlobalRevisionID(ctx context.Context, tx pgx.Tx, ledgerID string) (*string, error) {
	var id string
	err := tx.QueryRow(ctx, `select s.price_revision_id::text
from price_timelines t
join price_timeline_segments s on s.timeline_id=t.id and s.version=t.current_version
where t.ledger_id=$1 and t.upstream_id is null
  and s.valid_from <= now() and (s.valid_to is null or s.valid_to > now())
order by s.valid_from desc
limit 1`, ledgerID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, normalize(err)
	}
	return &id, nil
}

// CreateLedgerInput carries one ledger creation. BindModelID makes creation and
// binding atomic, which the model edit page requires for inline create.
type CreateLedgerInput struct {
	Name        string
	BindModelID *string
}

// CreateLedger creates a ledger and, when BindModelID is set, binds that model
// in the same transaction.
func (s *Store) CreateLedger(ctx context.Context, in CreateLedgerInput, a Audit) (Ledger, error) {
	var out Ledger
	err := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		var exists bool
		if err := tx.QueryRow(ctx, `select exists(select 1 from price_ledgers where name=$1 and archived_at is null)`, in.Name).Scan(&exists); err != nil {
			return normalize(err)
		}
		if exists {
			return ErrLedgerNameTaken
		}
		id := uuid.NewString()
		if _, err := tx.Exec(ctx, `insert into price_ledgers(id,name) values($1,$2)`, id, in.Name); err != nil {
			return normalize(err)
		}
		if _, err := ensureLedgerTimeline(ctx, tx, id); err != nil {
			return err
		}
		if in.BindModelID != nil {
			if err := bindModel(ctx, tx, *in.BindModelID, id); err != nil {
				return err
			}
		}
		ledger, err := readLedgerTx(ctx, tx, id)
		if err != nil {
			return err
		}
		out = ledger
		return nil
	})
	return out, err
}

// bindModel closes the model's open binding and opens a new one at the server
// transaction instant. The instant is never client supplied; it must be
// strictly later than the newest existing row of that model.
func bindModel(ctx context.Context, tx pgx.Tx, modelID, ledgerID string) error {
	var latest time.Time
	var latestReleased *time.Time
	err := tx.QueryRow(ctx, `select effective_at, released_at from model_price_ledger_bindings
where model_id=$1 order by effective_at desc limit 1`, modelID).Scan(&latest, &latestReleased)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		// first binding for this model
	case err != nil:
		return normalize(err)
	}
	if _, err := tx.Exec(ctx, `update model_price_ledger_bindings set released_at=now() where model_id=$1 and released_at is null`, modelID); err != nil {
		return normalize(err)
	}
	if err := tx.QueryRow(ctx, `select now()`).Scan(&latest); err != nil {
		return normalize(err)
	}
	if _, err := tx.Exec(ctx, `insert into model_price_ledger_bindings(id,model_id,ledger_id,effective_at) values($1,$2,$3,$4)`,
		uuid.NewString(), modelID, ledgerID, latest); err != nil {
		return normalize(err)
	}
	if _, err := tx.Exec(ctx, `update models set price_ledger_id=$2, price_ledger_bound_at=$3 where model_id=$1`, modelID, ledgerID, latest); err != nil {
		return normalize(err)
	}
	// The compatibility pointer is a snapshot of the bound ledger's global
	// scope written by this same transaction; a gap writes null.
	revisionID, err := currentGlobalRevisionID(ctx, tx, ledgerID)
	if err != nil {
		return err
	}
	if revisionID == nil {
		_, err = tx.Exec(ctx, `update models set billing_revision_id=null, billing_revision_scope='global' where model_id=$1`, modelID)
	} else {
		_, err = tx.Exec(ctx, `update models set billing_revision_id=$2, billing_revision_scope='global' where model_id=$1`, modelID, *revisionID)
	}
	return normalize(err)
}

func readLedgerTx(ctx context.Context, tx pgx.Tx, id string) (Ledger, error) {
	l, err := scanLedger(tx.QueryRow(ctx, "select "+ledgerColumns+" from price_ledgers l where l.id=$1", id))
	if err != nil {
		return l, err
	}
	return fillLedgerSummary(ctx, tx, l)
}

// currentLedgerID resolves the ledger of a model's open binding. It is the
// read-side entry point for every model-scoped price path that now addresses a
// shared ledger. An empty result means the model has no open binding.
func currentLedgerID(ctx context.Context, q timelineQueryer, modelID string) (string, error) {
	var id string
	err := q.QueryRow(ctx, `select ledger_id::text from model_price_ledger_bindings
where model_id=$1 and released_at is null order by effective_at desc limit 1`, modelID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", normalize(err)
	}
	return id, nil
}

func fillLedgerSummary(ctx context.Context, q timelineQueryer, l Ledger) (Ledger, error) {
	if err := q.QueryRow(ctx, `select
  count(distinct b.model_id) filter (where b.released_at is null),
  count(distinct t.id),
  count(distinct m.id)
from price_ledgers l
left join model_price_ledger_bindings b on b.ledger_id=l.id
left join price_timelines t on t.ledger_id=l.id
left join price_ledger_source_mappings m on m.ledger_id=l.id
where l.id=$1`, l.ID).Scan(&l.BoundModelCount, &l.ScopeCount, &l.MappingCount); err != nil {
		return l, normalize(err)
	}
	global, err := readLedgerScope(ctx, q, l.ID, nil)
	if err != nil {
		return l, err
	}
	l.Global = &global
	return l, nil
}

func readLedgerScope(ctx context.Context, q timelineQueryer, ledgerID string, upstreamID *string) (LedgerScopeSummary, error) {
	var out LedgerScopeSummary
	var upstreamArg any
	if upstreamID != nil {
		upstreamArg = *upstreamID
	}
	scope := "global"
	if upstreamID != nil {
		scope = "upstream"
	}
	out.UpstreamID = upstreamID
	out.Scope = scope
	var revisionID *string
	var updatedAt *time.Time
	if err := q.QueryRow(ctx, `select s.price_revision_id::text, s.created_at
from price_timelines t
join price_timeline_segments s on s.timeline_id=t.id and s.version=t.current_version
where t.ledger_id=$1 and t.upstream_id is not distinct from $2::uuid
  and s.valid_from <= now() and (s.valid_to is null or s.valid_to > now())
order by s.valid_from desc limit 1`, ledgerID, upstreamArg).Scan(&revisionID, &updatedAt); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return out, normalize(err)
	}
	out.RevisionID = revisionID
	out.UpdatedAt = updatedAt
	if revisionID != nil {
		var b Billing
		var tiers string
		if err := q.QueryRow(ctx, `select `+revisionBillingColumns+` from price_revisions where id=$1`, *revisionID).
			Scan(&b.Input, &b.Cached, &b.CacheWrite, &b.AudioIn, &b.AudioOut, &b.Reasoning, &b.Output, &b.ImageIn, &b.CachedImageIn, &b.ImageOut, &tiers); err != nil {
			return out, normalize(err)
		}
		b.Tiers = unmarshalTiers([]byte(tiers))
		out.Current = &b
	}
	var sourceID, sourceModelID *string
	if err := q.QueryRow(ctx, `select source_id, source_model_id from price_ledger_source_mappings
where ledger_id=$1 and upstream_id is not distinct from $2::uuid`, ledgerID, upstreamArg).Scan(&sourceID, &sourceModelID); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return out, normalize(err)
	}
	out.MappedSourceID = sourceID
	out.MappedSource = sourceModelID
	return out, nil
}

// Ledgers lists unarchived ledgers by default; includeArchived adds archived
// rows so the trash view can restore them.
func (s *Store) Ledgers(ctx context.Context, includeArchived bool) ([]Ledger, error) {
	filter := "where l.archived_at is null"
	if includeArchived {
		filter = ""
	}
	rows, err := s.Pool.Query(ctx, "select "+ledgerColumns+" from price_ledgers l "+filter+" order by l.name")
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	out := []Ledger{}
	for rows.Next() {
		l, err := scanLedger(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	if err := rows.Err(); err != nil {
		return nil, normalize(err)
	}
	rows.Close()
	for i := range out {
		filled, err := fillLedgerSummary(ctx, s.Pool, out[i])
		if err != nil {
			return nil, err
		}
		out[i] = filled
	}
	return out, nil
}

func (s *Store) Ledger(ctx context.Context, id string) (Ledger, error) {
	l, err := scanLedger(s.Pool.QueryRow(ctx, "select "+ledgerColumns+" from price_ledgers l where l.id=$1", id))
	if err != nil {
		return l, err
	}
	return fillLedgerSummary(ctx, s.Pool, l)
}

// LedgerScopes returns the complete scope list of one ledger: the global scope
// plus every upstream override.
func (s *Store) LedgerScopes(ctx context.Context, id string) ([]LedgerScopeSummary, error) {
	rows, err := s.Pool.Query(ctx, `select t.upstream_id::text from price_timelines t where t.ledger_id=$1 order by t.upstream_id nulls first`, id)
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	upstreams := []*string{}
	for rows.Next() {
		var up *string
		if err := rows.Scan(&up); err != nil {
			return nil, normalize(err)
		}
		upstreams = append(upstreams, up)
	}
	if err := rows.Err(); err != nil {
		return nil, normalize(err)
	}
	out := []LedgerScopeSummary{}
	for _, up := range upstreams {
		scope, err := readLedgerScope(ctx, s.Pool, id, up)
		if err != nil {
			return nil, err
		}
		out = append(out, scope)
	}
	return out, nil
}

// RenameLedger changes the display name of an unarchived ledger.
func (s *Store) RenameLedger(ctx context.Context, id, name string, a Audit) error {
	return s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		var archived *time.Time
		if err := tx.QueryRow(ctx, `select archived_at from price_ledgers where id=$1 for update`, id).Scan(&archived); err != nil {
			return normalize(err)
		}
		if archived != nil {
			return ErrLedgerArchived
		}
		var taken bool
		if err := tx.QueryRow(ctx, `select exists(select 1 from price_ledgers where name=$1 and archived_at is null and id<>$2)`, name, id).Scan(&taken); err != nil {
			return normalize(err)
		}
		if taken {
			return ErrLedgerNameTaken
		}
		_, err := tx.Exec(ctx, `update price_ledgers set name=$2, updated_at=now() where id=$1`, id, name)
		return normalize(err)
	})
}

// ArchiveLedger archives a ledger. Only a ledger with no unarchived bound model
// may be archived; history-only bindings and archived models do not block.
func (s *Store) ArchiveLedger(ctx context.Context, id, reason string, a Audit) error {
	return s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		var blockers int
		if err := tx.QueryRow(ctx, `select count(*)
from model_price_ledger_bindings b
join models m on m.model_id=b.model_id and m.archived_at is null
where b.ledger_id=$1 and b.released_at is null`, id).Scan(&blockers); err != nil {
			return normalize(err)
		}
		if blockers > 0 {
			return ErrLedgerConflict
		}
		_, err := tx.Exec(ctx, `update price_ledgers set archived_at=now(), archived_by=$2, archive_reason=nullif($3,''), updated_at=now()
where id=$1 and archived_at is null`, id, a.Actor, reason)
		return normalize(err)
	})
}

// RestoreLedger clears the archived flag. The name must be free among
// unarchived ledgers, otherwise the caller sees ErrLedgerNameTaken.
func (s *Store) RestoreLedger(ctx context.Context, id string, a Audit) error {
	return s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		var name string
		var archived *time.Time
		if err := tx.QueryRow(ctx, `select name, archived_at from price_ledgers where id=$1 for update`, id).Scan(&name, &archived); err != nil {
			return normalize(err)
		}
		if archived == nil {
			return nil
		}
		var taken bool
		if err := tx.QueryRow(ctx, `select exists(select 1 from price_ledgers where name=$1 and archived_at is null and id<>$2)`, name, id).Scan(&taken); err != nil {
			return normalize(err)
		}
		if taken {
			return ErrLedgerNameTaken
		}
		_, err := tx.Exec(ctx, `update price_ledgers set archived_at=null, archived_by=null, archive_reason=null, updated_at=now() where id=$1`, id)
		return normalize(err)
	})
}

// SetLedgerLock toggles the ledger-level lock. The lock covers the global scope
// and every upstream override of the ledger.
func (s *Store) SetLedgerLock(ctx context.Context, id string, locked bool, a Audit) error {
	return s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `update price_ledgers set locked=$2, updated_at=now() where id=$1 and archived_at is null`, id, locked)
		return normalize(err)
	})
}

// BindModelToLedger rebinds one model. The effective instant is the server
// transaction instant; a client-supplied instant is rejected by the API layer.
func (s *Store) BindModelToLedger(ctx context.Context, modelID, ledgerID string, a Audit) (time.Time, error) {
	var boundAt time.Time
	err := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		var archived *time.Time
		if err := tx.QueryRow(ctx, `select archived_at from price_ledgers where id=$1`, ledgerID).Scan(&archived); err != nil {
			return normalize(err)
		}
		if archived != nil {
			return ErrLedgerArchived
		}
		var exists bool
		if err := tx.QueryRow(ctx, `select exists(select 1 from models where model_id=$1)`, modelID).Scan(&exists); err != nil {
			return normalize(err)
		}
		if !exists {
			return ErrNotFound
		}
		if err := bindModel(ctx, tx, modelID, ledgerID); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `select price_ledger_bound_at from models where model_id=$1`, modelID).Scan(&boundAt)
	})
	return boundAt, err
}

// ResolveLedgerAt returns the ledger in effect for a model at one instant. It
// is the only resolution authority for ingest and recalculation.
func resolveLedgerAt(ctx context.Context, q timelineQueryer, modelID string, at time.Time) (string, *time.Time, *time.Time, error) {
	var ledgerID string
	var effective *time.Time
	var next *time.Time
	err := q.QueryRow(ctx, `select b.ledger_id::text, b.effective_at,
  lead(b.effective_at) over (order by b.effective_at)
from model_price_ledger_bindings b
where b.model_id=$1 and b.effective_at <= $2 and (b.released_at is null or b.released_at > $2)
order by b.effective_at desc limit 1`, modelID, at).Scan(&ledgerID, &effective, &next)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil, nil, nil
	}
	if err != nil {
		return "", nil, nil, normalize(err)
	}
	return ledgerID, effective, next, nil
}

// BackfillBinding writes a past binding interval that covers an unresolved
// instant. It is administrator-only, audited, and may only reach strictly
// before the open binding so it never changes the current binding.
func (s *Store) BackfillBinding(ctx context.Context, modelID, ledgerID string, effectiveAt time.Time, reason string, a Audit) error {
	if reason == "" {
		return ErrBackfillOutOfRange
	}
	return s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		if !effectiveAt.Before(time.Now().UTC()) {
			return ErrBackfillOutOfRange
		}
		var openEffective *time.Time
		if err := tx.QueryRow(ctx, `select effective_at from model_price_ledger_bindings where model_id=$1 and released_at is null`, modelID).Scan(&openEffective); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return normalize(err)
		}
		if openEffective != nil && !effectiveAt.Before(*openEffective) {
			return ErrBackfillOutOfRange
		}
		var duplicate bool
		if err := tx.QueryRow(ctx, `select exists(select 1 from model_price_ledger_bindings where model_id=$1 and effective_at=$2)`, modelID, effectiveAt).Scan(&duplicate); err != nil {
			return normalize(err)
		}
		if duplicate {
			return ErrBackfillOutOfRange
		}
		// Close the interval that contains the requested instant, if any, so a
		// middle backfill splits that interval instead of overlapping it.
		if _, err := tx.Exec(ctx, `update model_price_ledger_bindings set released_at=$3
where model_id=$1 and effective_at < $3 and (released_at is null or released_at > $3)`, modelID, effectiveAt, effectiveAt); err != nil {
			return normalize(err)
		}
		var next *time.Time
		if err := tx.QueryRow(ctx, `select min(effective_at) from model_price_ledger_bindings where model_id=$1 and effective_at > $2`, modelID, effectiveAt).Scan(&next); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return normalize(err)
		}
		if _, err := tx.Exec(ctx, `insert into model_price_ledger_bindings(id,model_id,ledger_id,effective_at,released_at) values($1,$2,$3,$4,$5)`,
			uuid.NewString(), modelID, ledgerID, effectiveAt, next); err != nil {
			return normalize(err)
		}
		return nil
	})
}

// bumpLedgerPricingVersion increments the ledger counter of the ledger a model
// is bound to. Timeline publishes call it inside their own transaction so the
// ledger version and the published segments commit together.
func bumpLedgerPricingVersion(ctx context.Context, tx pgx.Tx, modelID string) error {
	_, err := tx.Exec(ctx, `update price_ledgers l set pricing_version=l.pricing_version+1, updated_at=now()
from model_price_ledger_bindings b
where b.model_id=$1 and b.released_at is null and l.id=b.ledger_id`, modelID)
	return normalize(err)
}

// SourceMapping is one ledger scope's explicit mapping to a controlled price
// source row. A scope has at most one mapping; one source row may be mapped by
// several scopes. The mapping only feeds quote generation and source fill; it
// is never a runtime pricing foreign key.
type SourceMapping struct {
	LedgerID      string    `json:"ledger_id"`
	UpstreamID    *string   `json:"upstream_id"`
	SourceID      string    `json:"source_id"`
	SourceModelID string    `json:"source_model_id"`
	UpdatedAt     time.Time `json:"updated_at"`
}

// SetSourceMapping replaces the mapping of one ledger scope. The scope's
// existing prices are untouched: only applying a quote or saving a timeline
// draft may create a revision.
func (s *Store) SetSourceMapping(ctx context.Context, ledgerID string, upstreamID *string, sourceID, sourceModelID string, a Audit) error {
	if sourceID == "" || sourceModelID == "" {
		return ErrReference
	}
	return s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		var upstreamArg any
		if upstreamID != nil {
			upstreamArg = *upstreamID
		}
		if _, err := tx.Exec(ctx, `
insert into price_ledger_source_mappings(id,ledger_id,upstream_id,source_id,source_model_id)
values($1,$2,$3,$4,$5)
on conflict (ledger_id,upstream_id) do update
set source_id=excluded.source_id, source_model_id=excluded.source_model_id, updated_at=now()`,
			uuid.NewString(), ledgerID, upstreamArg, sourceID, sourceModelID); err != nil {
			return normalize(err)
		}
		return nil
	})
}

// DeleteSourceMapping clears one scope's mapping. Generated but unapplied
// quotes of that scope become stale because the mapping identity is part of
// their baseline.
func (s *Store) DeleteSourceMapping(ctx context.Context, ledgerID string, upstreamID *string, a Audit) error {
	return s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		var upstreamArg any
		if upstreamID != nil {
			upstreamArg = *upstreamID
		}
		_, err := tx.Exec(ctx, `delete from price_ledger_source_mappings
where ledger_id=$1 and upstream_id is not distinct from $2::uuid`, ledgerID, upstreamArg)
		return normalize(err)
	})
}

// SourceMappings lists every mapping of one ledger, including archived scopes.
func (s *Store) SourceMappings(ctx context.Context, ledgerID string) ([]SourceMapping, error) {
	rows, err := s.Pool.Query(ctx, `select ledger_id::text,upstream_id::text,source_id,source_model_id,updated_at
from price_ledger_source_mappings where ledger_id=$1 order by upstream_id nulls first`, ledgerID)
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	out := []SourceMapping{}
	for rows.Next() {
		var m SourceMapping
		if err := rows.Scan(&m.LedgerID, &m.UpstreamID, &m.SourceID, &m.SourceModelID, &m.UpdatedAt); err != nil {
			return nil, normalize(err)
		}
		out = append(out, m)
	}
	return out, normalize(rows.Err())
}

// boundModelsOfLedger lists every model whose open binding points at the ledger
// the given model is bound to. A shared ledger publish must recalculate all of
// them in the same transaction.
func boundModelsOfLedger(ctx context.Context, q timelineQueryer, modelID string) ([]string, error) {
	rows, err := q.Query(ctx, `select b2.model_id
from model_price_ledger_bindings b1
join model_price_ledger_bindings b2 on b2.ledger_id=b1.ledger_id and b2.released_at is null
join models m on m.model_id=b2.model_id and m.archived_at is null
where b1.model_id=$1 and b1.released_at is null
order by b2.model_id`, modelID)
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, normalize(err)
		}
		out = append(out, id)
	}
	return out, normalize(rows.Err())
}

// auditLedgerPayload renders the audit payload of a ledger mutation.
func auditLedgerPayload(fields map[string]any) json.RawMessage {
	b, _ := json.Marshal(fields)
	return b
}
