package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// billingColumns carries every priced token dimension at numeric(14,6) scale.
type billingColumns struct {
	input, cached, write, audioIn, audioOut, reasoning, output *float64
	imageIn, cachedImageIn, imageOut                           *float64
}

func (v billingColumns) params() []any {
	return []any{v.input, v.cached, v.write, v.audioIn, v.audioOut, v.reasoning, v.output,
		v.imageIn, v.cachedImageIn, v.imageOut}
}

// AppendGlobalRevision appends one immutable global price revision inside the
// caller's transaction. Directory import (T4) and SaveModel both use it so a
// model's pointer and its first revision commit together.
func AppendGlobalRevision(ctx context.Context, tx pgx.Tx, modelID string, b Billing, source string, sourceID *string, locked bool) (string, error) {
	id := uuid.NewString()
	tiers, err := marshalTiers(b.Tiers)
	if err != nil {
		return "", err
	}
	var returned string
	err = tx.QueryRow(ctx, `
insert into price_revisions(id,ledger_id,upstream_id,input_usd_per_mtok,cached_input_usd_per_mtok,cache_write_usd_per_mtok,audio_input_usd_per_mtok,audio_output_usd_per_mtok,reasoning_usd_per_mtok,output_usd_per_mtok,
  image_input_usd_per_mtok,cached_image_input_usd_per_mtok,image_output_usd_per_mtok,tiers,source,source_id,locked,scope)
select $1,b.ledger_id,null,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'global'
from model_price_ledger_bindings b where b.model_id=$2 and b.released_at is null returning id::text`,
		append([]any{id, modelID}, append(roundedBilling(b).params(), tiers, source, sourceID, locked)...)...).Scan(&returned)
	return returned, normalize(err)
}

func appendUpstreamRevision(ctx context.Context, tx pgx.Tx, modelID, upstreamID string, b Billing, locked bool) (string, error) {
	id := uuid.NewString()
	tiers, err := marshalTiers(b.Tiers)
	if err != nil {
		return "", err
	}
	var returned string
	err = tx.QueryRow(ctx, `
insert into price_revisions(id,ledger_id,upstream_id,input_usd_per_mtok,cached_input_usd_per_mtok,cache_write_usd_per_mtok,audio_input_usd_per_mtok,audio_output_usd_per_mtok,reasoning_usd_per_mtok,output_usd_per_mtok,
  image_input_usd_per_mtok,cached_image_input_usd_per_mtok,image_output_usd_per_mtok,tiers,source,source_id,locked,scope)
select $1,b.ledger_id,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'manual',null,$15,'upstream'
from model_price_ledger_bindings b where b.model_id=$2 and b.released_at is null returning id::text`,
		append([]any{id, modelID, upstreamID}, append(roundedBilling(b).params(), tiers, locked)...)...).Scan(&returned)
	return returned, normalize(err)
}

func marshalTiers(tiers []PriceTier) ([]byte, error) {
	if len(tiers) == 0 {
		return []byte("[]"), nil
	}
	// Store the same numeric(14,6) scale the base rates use; the comparison
	// path already rounds, so persisting raw float64 values would make the
	// stored ladder differ from the one that was compared.
	rounded := make([]PriceTier, len(tiers))
	for i, tier := range tiers {
		rounded[i] = tier
		rounded[i].Input = roundedPrice(tier.Input)
		rounded[i].Cached = roundedPrice(tier.Cached)
		rounded[i].CacheWrite = roundedPrice(tier.CacheWrite)
		rounded[i].AudioIn = roundedPrice(tier.AudioIn)
		rounded[i].AudioOut = roundedPrice(tier.AudioOut)
		rounded[i].Reasoning = roundedPrice(tier.Reasoning)
		rounded[i].Output = roundedPrice(tier.Output)
		rounded[i].ImageIn = roundedPrice(tier.ImageIn)
		rounded[i].CachedImageIn = roundedPrice(tier.CachedImageIn)
		rounded[i].ImageOut = roundedPrice(tier.ImageOut)
	}
	return json.Marshal(rounded)
}

func unmarshalTiers(raw []byte) []PriceTier {
	tiers := []PriceTier{}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &tiers); err != nil {
			slog.Error("price tiers JSON is not a valid tier array", "error", err)
			return []PriceTier{}
		}
	}
	return tiers
}

// roundedBilling applies the numeric(14,6) scale before comparison and
// insertion so resubmitting the same JSON number reuses the revision instead
// of appending one per floating-point representation.
func roundedBilling(b Billing) billingColumns {
	return billingColumns{
		input: roundedPrice(b.Input), cached: roundedPrice(b.Cached), write: roundedPrice(b.CacheWrite),
		audioIn: roundedPrice(b.AudioIn), audioOut: roundedPrice(b.AudioOut),
		reasoning: roundedPrice(b.Reasoning), output: roundedPrice(b.Output),
		imageIn: roundedPrice(b.ImageIn), cachedImageIn: roundedPrice(b.CachedImageIn), imageOut: roundedPrice(b.ImageOut),
	}
}

func roundedPrice(v *float64) *float64 {
	if v == nil {
		return nil
	}
	r := math.Round(*v*1e6) / 1e6
	return &r
}

func sameBilling(a, b Billing) bool {
	av, bv := roundedBilling(a), roundedBilling(b)
	if !samePrice(av.input, bv.input) || !samePrice(av.cached, bv.cached) || !samePrice(av.write, bv.write) ||
		!samePrice(av.audioIn, bv.audioIn) || !samePrice(av.audioOut, bv.audioOut) ||
		!samePrice(av.reasoning, bv.reasoning) || !samePrice(av.output, bv.output) ||
		!samePrice(av.imageIn, bv.imageIn) || !samePrice(av.cachedImageIn, bv.cachedImageIn) ||
		!samePrice(av.imageOut, bv.imageOut) {
		return false
	}
	at, bt := a.Tiers, b.Tiers
	if len(at) != len(bt) {
		return false
	}
	for i := range at {
		if at[i].ThresholdTokens != bt[i].ThresholdTokens ||
			!samePrice(roundedPrice(at[i].Input), roundedPrice(bt[i].Input)) ||
			!samePrice(roundedPrice(at[i].Cached), roundedPrice(bt[i].Cached)) ||
			!samePrice(roundedPrice(at[i].CacheWrite), roundedPrice(bt[i].CacheWrite)) ||
			!samePrice(roundedPrice(at[i].AudioIn), roundedPrice(bt[i].AudioIn)) ||
			!samePrice(roundedPrice(at[i].AudioOut), roundedPrice(bt[i].AudioOut)) ||
			!samePrice(roundedPrice(at[i].Reasoning), roundedPrice(bt[i].Reasoning)) ||
			!samePrice(roundedPrice(at[i].Output), roundedPrice(bt[i].Output)) ||
			!samePrice(roundedPrice(at[i].ImageIn), roundedPrice(bt[i].ImageIn)) ||
			!samePrice(roundedPrice(at[i].CachedImageIn), roundedPrice(bt[i].CachedImageIn)) ||
			!samePrice(roundedPrice(at[i].ImageOut), roundedPrice(bt[i].ImageOut)) {
			return false
		}
	}
	return true
}

func samePrice(a, b *float64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

// mergeOptionalBilling preserves the phase-two-only dimensions when a caller
// sends the phase-one three-price payload. The three original prices keep
// their explicit-null meaning; only the dimensions that phase one cannot name
// fall back to the stored profile, and an absent tiers array keeps the ladder
// while an explicit empty array clears it.
func mergeOptionalBilling(current Billing, incoming Billing) Billing {
	pick := func(next, cur *float64) *float64 {
		if next != nil {
			return next
		}
		return cur
	}
	out := incoming
	out.CacheWrite = pick(incoming.CacheWrite, current.CacheWrite)
	out.AudioIn = pick(incoming.AudioIn, current.AudioIn)
	out.AudioOut = pick(incoming.AudioOut, current.AudioOut)
	out.Reasoning = pick(incoming.Reasoning, current.Reasoning)
	out.ImageIn = pick(incoming.ImageIn, current.ImageIn)
	out.CachedImageIn = pick(incoming.CachedImageIn, current.CachedImageIn)
	out.ImageOut = pick(incoming.ImageOut, current.ImageOut)
	if out.Tiers == nil {
		out.Tiers = current.Tiers
	}
	return out
}
func boolean(p *bool) bool { return p != nil && *p }

// billingIsEmpty reports whether a caller supplied no price dimension at all.
func billingIsEmpty(b Billing) bool {
	for _, v := range []*float64{b.Input, b.Cached, b.CacheWrite, b.AudioIn, b.AudioOut,
		b.Reasoning, b.Output, b.ImageIn, b.CachedImageIn, b.ImageOut} {
		if v != nil {
			return false
		}
	}
	return len(b.Tiers) == 0
}

// ledgerForModelCreate resolves the ledger a new model incarnation belongs to.
// Re-creating a deleted model reuses the retained ledger recorded by its newest
// binding, so historical events keep resolving there; only a model whose
// ledger was purged or archived gets a fresh, model-named ledger.
func ledgerForModelCreate(ctx context.Context, tx pgx.Tx, modelID string, preferred *string) (string, bool, error) {
	if preferred != nil {
		// A create that names an existing ledger must not mint a model-ID ledger
		// and then immediately rebind away from it.
		var archived *time.Time
		err := tx.QueryRow(ctx, `select archived_at from price_ledgers where id=$1 for update`, *preferred).Scan(&archived)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", false, ErrNotFound
		}
		if err != nil {
			return "", false, normalize(err)
		}
		if archived != nil {
			return "", false, ErrLedgerArchived
		}
		return *preferred, false, nil
	}
	var id string
	var archived *time.Time
	err := tx.QueryRow(ctx, `select l.id::text,l.archived_at
from price_ledgers l join model_price_ledger_bindings b on b.ledger_id=l.id
where b.model_id=$1
order by b.effective_at desc limit 1`, modelID).Scan(&id, &archived)
	if err == nil && archived == nil {
		return id, false, nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", false, normalize(err)
	}
	var taken bool
	if err := tx.QueryRow(ctx, `select exists(select 1 from price_ledgers where name=$1 and archived_at is null)`, modelID).Scan(&taken); err != nil {
		return "", false, normalize(err)
	}
	if taken {
		return "", false, ErrLedgerNameTaken
	}
	id = uuid.NewString()
	if _, err := tx.Exec(ctx, `insert into price_ledgers(id,name) values($1,$2)`, id, modelID); err != nil {
		return "", false, normalize(err)
	}
	return id, true, nil
}

// createModelRow inserts a new model or revives an archived one with the same
// model_id. The archived row keeps its created_at and every historical price
// fact; the new incarnation gets an explicit revision and a new open timeline
// segment backed by the submitted billing instead of reusing the old current
// price. A live duplicate is a conflict.
func createModelRow(ctx context.Context, tx pgx.Tx, m Model, billing Billing, source string, sourceID *string, locked bool, preferredLedger *string, from time.Time) (string, error) {
	var archivedAt *time.Time
	err := tx.QueryRow(ctx, `select archived_at from models where model_id=$1 for update`, m.ID).Scan(&archivedAt)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", normalize(err)
	}
	if err == nil && archivedAt == nil {
		return "", ErrConflict
	}
	ledger, freshLedger, err := ledgerForModelCreate(ctx, tx, m.ID, preferredLedger)
	if err != nil {
		return "", err
	}
	if _, err := ensureLedgerTimeline(ctx, tx, ledger); err != nil {
		return "", err
	}
	// A revived model still carries the open binding of its archived
	// incarnation; close it at the creation instant before opening the new one.
	if _, err := tx.Exec(ctx, `update model_price_ledger_bindings set released_at=$2
where model_id=$1 and released_at is null`, m.ID, from); err != nil {
		return "", normalize(err)
	}
	if _, err := tx.Exec(ctx, `insert into model_price_ledger_bindings(id,model_id,ledger_id,effective_at)
values($1,$2,$3,$4)`, uuid.NewString(), m.ID, ledger, from); err != nil {
		return "", normalize(err)
	}
	// A zero billing object means the caller did not supply a price at all
	// (upstream preset, inline ledger create). REQ-PLB-001 requires an explicit
	// unpriced gap there, not a revision whose every rate is unknown.
	// A reused ledger is shared with other models: publishing the form billing
	// into its global timeline would reprice every one of them and, because the
	// helper truncates, delete future segments they still need. Only a fresh
	// ledger receives the submitted first segment.
	var revision *string
	if freshLedger && !billingIsEmpty(billing) {
		id, err := AppendGlobalRevision(ctx, tx, m.ID, billing, source, sourceID, locked)
		if err != nil {
			return "", err
		}
		revision = &id
	}
	r := roundedBilling(billing)
	if archivedAt != nil {
		_, err = tx.Exec(ctx, `
update models set enabled=$2,kind=$3,shutdown_date=$4::text::date,
 input_usd_per_mtok=$5,cached_input_usd_per_mtok=$6,output_usd_per_mtok=$7,
 billing_revision_id=$8,billing_revision_scope='global',
 price_ledger_id=$9,price_ledger_bound_at=$10,
 archived_at=null,archived_by=null,archive_reason=null,updated_at=now()
where model_id=$1`,
			m.ID, m.Enabled, m.Kind, m.Shutdown, r.input, r.cached, r.output, revision, ledger, from)
	} else {
		_, err = tx.Exec(ctx, `
insert into models(model_id,enabled,kind,shutdown_date,input_usd_per_mtok,cached_input_usd_per_mtok,output_usd_per_mtok,billing_revision_id,billing_revision_scope,price_ledger_id,price_ledger_bound_at)
values($1,$2,$3,$4::text::date,$5,$6,$7,$8,'global',$9,$10)`,
			m.ID, m.Enabled, m.Kind, m.Shutdown, r.input, r.cached, r.output, revision, ledger, from)
	}
	if err != nil {
		return "", normalize(err)
	}
	if freshLedger {
		if revision == nil {
			return "", nil
		}
		if _, err := ensureTimelineForNewModel(ctx, tx, m.ID, *revision, from, billing, locked); err != nil {
			return "", err
		}
		return *revision, nil
	}
	// Reused ledger: keep its timeline untouched and point the compatibility
	// cache at the ledger's current global revision (null inside a gap).
	current, err := currentGlobalRevisionID(ctx, tx, ledger)
	if err != nil {
		return "", err
	}
	if current == nil {
		_, err = tx.Exec(ctx, `update models set billing_revision_id=null where model_id=$1`, m.ID)
	} else {
		_, err = tx.Exec(ctx, `update models set billing_revision_id=$2 where model_id=$1`, m.ID, *current)
	}
	if err != nil {
		return "", normalize(err)
	}
	if current == nil {
		return "", nil
	}
	return *current, nil
}

// saveModel runs inside SaveModel's audit transaction. A create appends the
// initial global revision and inserts the pointer atomically. An update reuses
// the current revision only when the rounded prices and lock state are
// unchanged; any price or lock transition appends a new immutable revision.
func saveModel(ctx context.Context, tx pgx.Tx, m Model, create bool, actor string, preferredLedger *string) (Model, error) {
	if m.Kind == "" {
		m.Kind = "chat"
	}
	now := time.Now().UTC()
	if create {
		if _, err := createModelRow(ctx, tx, m, m.Billing, "manual", nil, boolean(m.BillingLocked), preferredLedger, now); err != nil {
			return Model{}, err
		}
	} else {
		var compatRevision string
		var compatLocked bool
		var compatUpdated time.Time
		if err := tx.QueryRow(ctx, `select coalesce(m.billing_revision_id::text,''),coalesce(r.locked,false),m.updated_at
from models m left join price_revisions r on r.id=m.billing_revision_id where m.model_id=$1 and m.archived_at is null for update of m`, m.ID).
			Scan(&compatRevision, &compatLocked, &compatUpdated); errors.Is(err, pgx.ErrNoRows) {
			return Model{}, ErrNotFound
		} else if err != nil {
			return Model{}, normalize(err)
		}
		if err := ensureExistingTimeline(ctx, tx, m.ID, nil); err != nil {
			return Model{}, err
		}
		t, err := readTimeline(ctx, tx, m.ID, nil)
		if err != nil {
			return Model{}, err
		}
		current := t.Current
		baselineBilling, baselineLocked := Billing{}, false
		baselineFound := false
		if current != nil {
			baselineBilling, baselineLocked = current.Billing, current.Locked
			baselineFound = true
		} else if latest := latestSegment(t.Segments); latest != nil {
			baselineBilling, baselineLocked = latest.Billing, latest.Locked
			baselineFound = true
		}
		desiredLocked := baselineLocked
		if m.BillingLocked != nil {
			desiredLocked = *m.BillingLocked
		}
		billingProvided := m.BillingProvided == nil || *m.BillingProvided
		if billingProvided && baselineFound {
			m.Billing = mergeOptionalBilling(baselineBilling, m.Billing)
		}
		priceChanged := billingProvided && (current == nil || !baselineFound || !sameBilling(baselineBilling, m.Billing))
		lockChanged := m.BillingLocked != nil && desiredLocked != baselineLocked
		changed := priceChanged || lockChanged
		gateLocked := baselineLocked
		if current == nil || (compatRevision != current.PriceRevisionID && compatUpdated.After(current.ValidFrom)) {
			gateLocked = compatLocked
		}
		ledgerLocked, err := ledgerLockedTx(ctx, tx, m.ID)
		if err != nil {
			return Model{}, err
		}
		if (gateLocked || ledgerLocked) && changed && !boolean(m.ConfirmLocked) {
			if ledgerLocked {
				return Model{}, ErrPriceLedgerLocked
			}
			return Model{}, ErrPriceProfileLocked
		}
		if !priceChanged && lockChanged {
			if err := applyProfileLockOnly(ctx, tx, m.ID, nil, desiredLocked, now); err != nil {
				return Model{}, err
			}
		} else if changed {
			if err := applyImmediatePrice(ctx, tx, m.ID, nil, m.Billing, desiredLocked, boolean(m.ConfirmLocked), actor, "model price update"); err != nil {
				return Model{}, err
			}
		}
		tag, err := tx.Exec(ctx, `update models set enabled=$2,kind=$3,shutdown_date=$4::text::date,updated_at=now() where model_id=$1 and archived_at is null`, m.ID, m.Enabled, m.Kind, m.Shutdown)
		if err != nil {
			return Model{}, normalize(err)
		}
		if tag.RowsAffected() == 0 {
			return Model{}, ErrNotFound
		}
	}
	out, err := scanModel(tx.QueryRow(ctx, "select "+modelColumns+" from models m left join price_revisions r on r.id=m.billing_revision_id where m.model_id=$1", m.ID))
	if err != nil {
		return Model{}, err
	}
	if err := attachModelTimeline(ctx, tx, &out); err != nil {
		return Model{}, err
	}
	return out, nil
}

// ensureExistingTimeline gives a legacy model a timeline before a write. The
// migration backfills real deployments; this keeps direct SQL fixtures and
// rolling upgrades safe.
func ensureExistingTimeline(ctx context.Context, tx pgx.Tx, modelID string, upstreamID *string) error {
	_, err := readTimeline(ctx, tx, modelID, upstreamID)
	if err == nil {
		return nil
	}
	if !errors.Is(err, ErrNotFound) {
		return err
	}
	var revisionID string
	var createdAt time.Time
	var upstreamArg any
	if upstreamID != nil {
		upstreamArg = *upstreamID
	}
	err = tx.QueryRow(ctx, `select price_revision_id::text,r.created_at
from model_prices mp join price_revisions r on r.id=mp.price_revision_id
where mp.model_id=$1 and mp.upstream_id=$2`, modelID, upstreamArg).Scan(&revisionID, &createdAt)
	if err == nil {
		_, err = ensureTimeline(ctx, tx, modelID, upstreamID, revisionID, createdAt)
		return err
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return normalize(err)
	}
	if upstreamID != nil {
		return ErrNotFound
	}
	err = tx.QueryRow(ctx, `select billing_revision_id::text,r.created_at
from models m left join price_revisions r on r.id=m.billing_revision_id where m.model_id=$1 for update of m`, modelID).Scan(&revisionID, &createdAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return normalize(err)
	}
	_, err = ensureTimeline(ctx, tx, modelID, nil, revisionID, createdAt)
	return err
}

// Prices lists every upstream override with its current revision. Global
// defaults are exposed through model billing_state instead.
func (s *Store) Prices(ctx context.Context) ([]PriceProfile, error) {
	rows, err := s.Pool.Query(ctx, `
select mp.model_id,mp.upstream_id::text,mp.input_usd_per_mtok::float8,mp.cached_input_usd_per_mtok::float8,
       mp.cache_write_usd_per_mtok::float8,mp.audio_input_usd_per_mtok::float8,mp.audio_output_usd_per_mtok::float8,
       mp.reasoning_usd_per_mtok::float8,mp.output_usd_per_mtok::float8,mp.image_input_usd_per_mtok::float8,
       mp.cached_image_input_usd_per_mtok::float8,mp.image_output_usd_per_mtok::float8,mp.tiers::text,
       mp.locked,r.source,r.source_id,r.id::text,r.created_at,mp.updated_at
from model_prices mp join price_revisions r on r.id=mp.price_revision_id
join models m on m.model_id=mp.model_id and m.archived_at is null
order by mp.model_id,mp.upstream_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PriceProfile{}
	for rows.Next() {
		var p PriceProfile
		var tiers string
		if err = rows.Scan(&p.ModelID, &p.UpstreamID, &p.Input, &p.Cached, &p.CacheWrite, &p.AudioIn, &p.AudioOut, &p.Reasoning, &p.Output,
			&p.ImageIn, &p.CachedImageIn, &p.ImageOut,
			&tiers, &p.Locked, &p.Source, &p.SourceID, &p.PriceRevisionID, &p.RevisionCreatedAt, &p.UpdatedAt); err != nil {
			return nil, err
		}
		p.Tiers = unmarshalTiers([]byte(tiers))
		p.Scope = "upstream"
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	for i := range out {
		if err := attachPriceProfile(ctx, s.Pool, &out[i]); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func attachPriceProfile(ctx context.Context, q timelineQueryer, p *PriceProfile) error {
	t, err := readTimeline(ctx, q, p.ModelID, &p.UpstreamID)
	if errors.Is(err, ErrNotFound) {
		p.Billing = Billing{}
		p.PricingGap = true
		return nil
	}
	if err != nil {
		return err
	}
	p.PricingVersion = t.PricingVersion
	p.NextChangeAt = t.NextChange
	p.SegmentCount = len(t.Segments)
	if t.Current != nil {
		p.EffectiveFrom = &t.Current.ValidFrom
	} else {
		p.EffectiveFrom = nil
	}
	p.TimelineVersion = t.Version
	p.CurrentPrice = t.Current
	p.NextChange = t.NextChange
	p.PricingGap = t.PricingGap
	if t.Current != nil {
		if p.PriceRevisionID != "" && p.PriceRevisionID != t.Current.PriceRevisionID && p.UpdatedAt.After(t.Current.ValidFrom) {
			// A legacy writer updated the compatibility row without a timeline
			// version. Keep the newer row visible until the next timeline write.
			p.CurrentPrice = &TimelineSegment{
				ValidFrom: p.UpdatedAt, PriceRevisionID: p.PriceRevisionID,
				Source: p.Source, SourceID: p.SourceID, Locked: p.Locked, Billing: p.Billing,
			}
			p.PricingGap = false
		} else {
			p.Billing = t.Current.Billing
			p.Locked = t.Current.Locked
			p.Source, p.SourceID = t.Current.Source, t.Current.SourceID
			p.PriceRevisionID = t.Current.PriceRevisionID
			p.RevisionCreatedAt = t.Current.RevisionCreatedAt
		}
	} else {
		// Keep the compatibility source/revision identity valid for the schema,
		// but expose no effective billing while the profile is in a gap.
		p.Billing = Billing{}
	}
	return nil
}

// SaveUpstreamPrice creates or replaces one upstream override and appends a
// revision only when the rounded prices or lock state change. A locked
// profile needs confirm=true for any price or lock transition.
func (s *Store) SaveUpstreamPrice(ctx context.Context, modelID, upstreamID string, b Billing, locked, confirm bool, a Audit) (PriceProfile, error) {
	var profile PriceProfile
	err := s.mutate(ctx, a, func(tx pgx.Tx) error {
		var modelExists, upstreamExists bool
		if err := tx.QueryRow(ctx, "select exists(select 1 from models where model_id=$1 and archived_at is null),exists(select 1 from upstreams where id=$2)", modelID, upstreamID).Scan(&modelExists, &upstreamExists); err != nil {
			return normalize(err)
		}
		if !modelExists || !upstreamExists {
			return ErrNotFound
		}
		var one int
		if err := tx.QueryRow(ctx, "select 1 from models where model_id=$1 and archived_at is null for update", modelID).Scan(&one); err != nil {
			return normalize(err)
		}
		var compatLocked bool
		var compatRevision string
		var compatUpdated time.Time
		compatErr := tx.QueryRow(ctx, `select locked,price_revision_id::text,updated_at
from model_prices where model_id=$1 and upstream_id=$2 for update`, modelID, upstreamID).Scan(&compatLocked, &compatRevision, &compatUpdated)
		if compatErr != nil && !errors.Is(compatErr, pgx.ErrNoRows) {
			return normalize(compatErr)
		}
		foundTimeline := true
		if err := ensureExistingTimeline(ctx, tx, modelID, &upstreamID); err != nil {
			if !errors.Is(err, ErrNotFound) {
				return fmt.Errorf("ensure upstream timeline: %w", err)
			}
			foundTimeline = false
		}
		var baselineBilling Billing
		baselineLocked := false
		baselineFound := false
		found := false
		var currentSegs []TimelineSegment
		var currentSeg *TimelineSegment
		if foundTimeline {
			t, err := readTimeline(ctx, tx, modelID, &upstreamID)
			if err != nil {
				return fmt.Errorf("read upstream timeline: %w", err)
			}
			currentSegs = t.Segments
			current := t.Current
			if current != nil {
				found = true
				currentSeg = current
				baselineBilling, baselineLocked = current.Billing, current.Locked
				baselineFound = true
			} else if latest := latestSegment(currentSegs); latest != nil {
				baselineBilling = latest.Billing
				if compatErr == nil {
					baselineLocked = latest.Locked
				}
				baselineFound = true
			}
		}
		if baselineFound {
			b = mergeOptionalBilling(baselineBilling, b)
		}
		priceChanged := !baselineFound || currentSeg == nil || !sameBilling(baselineBilling, b)
		lockChanged := baselineFound && baselineLocked != locked
		changed := priceChanged || lockChanged
		gateLocked := baselineLocked || (compatErr == nil && compatLocked)
		if compatErr == nil && found && currentSeg != nil && compatRevision != currentSeg.PriceRevisionID && compatUpdated.After(currentSeg.ValidFrom) {
			// A legacy writer made the compatibility row newer than the timeline.
			// Enforce the lock the read paths display, not the older segment.
			gateLocked = compatLocked
		}
		if compatErr == nil && currentSeg == nil {
			gateLocked = compatLocked
		}
		ledgerLocked, lockErr := ledgerLockedTx(ctx, tx, modelID)
		if lockErr != nil {
			return fmt.Errorf("read ledger lock: %w", lockErr)
		}
		if (gateLocked || ledgerLocked) && changed && !confirm {
			if ledgerLocked {
				return ErrPriceLedgerLocked
			}
			return ErrPriceProfileLocked
		}
		if !priceChanged && lockChanged {
			if err := applyProfileLockOnly(ctx, tx, modelID, &upstreamID, locked, time.Now().UTC()); err != nil {
				return fmt.Errorf("apply upstream lock: %w", err)
			}
		} else if changed {
			if err := applyImmediatePrice(ctx, tx, modelID, &upstreamID, b, locked, confirm, a.Actor, "upstream price update"); err != nil {
				return fmt.Errorf("apply upstream price: %w", err)
			}
		} else {
			if err := applyCompatibilityPrice(ctx, tx, modelID, &upstreamID, currentSegs, time.Now().UTC()); err != nil {
				return err
			}
		}
		p, e := readUpstreamProfile(ctx, tx, modelID, upstreamID)
		profile = p
		if e != nil {
			return fmt.Errorf("read upstream profile: %w", e)
		}
		return nil
	})
	return profile, err
}

func revisionCreatedAt(ctx context.Context, tx pgx.Tx, id string) (t time.Time, err error) {
	err = tx.QueryRow(ctx, "select created_at from price_revisions where id=$1", id).Scan(&t)
	return t, normalize(err)
}

// DeleteUpstreamPrice removes only the current override; historical revisions
// stay for usage attribution. A locked profile requires confirm.
func (s *Store) DeleteUpstreamPrice(ctx context.Context, modelID, upstreamID string, confirm bool, a Audit) error {
	err := s.mutate(ctx, a, func(tx pgx.Tx) error {
		var one int
		if err := tx.QueryRow(ctx, "select 1 from models where model_id=$1 and archived_at is null for update", modelID).Scan(&one); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return normalize(err)
		}
		var compatLocked bool
		err := tx.QueryRow(ctx, "select locked from model_prices where model_id=$1 and upstream_id=$2 for update", modelID, upstreamID).Scan(&compatLocked)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return normalize(err)
		}
		ledgerLocked, lockErr := ledgerLockedTx(ctx, tx, modelID)
		if lockErr != nil {
			return lockErr
		}
		// The ledger lock covers every scope, including an override that was
		// saved while the ledger was still unlocked.
		if ledgerLocked && !confirm {
			return ErrPriceLedgerLocked
		}
		if compatLocked && !confirm {
			return ErrPriceProfileLocked
		}
		if err := truncateOverrideAtNow(ctx, tx, modelID, upstreamID, confirm, a.Actor); err == nil || !errors.Is(err, ErrNotFound) {
			return err
		}
		var locked bool
		err = tx.QueryRow(ctx, "select locked from model_prices where model_id=$1 and upstream_id=$2 for update", modelID, upstreamID).Scan(&locked)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return normalize(err)
		}
		if locked && !confirm {
			return ErrPriceProfileLocked
		}
		tag, err := tx.Exec(ctx, "delete from model_prices where model_id=$1 and upstream_id=$2", modelID, upstreamID)
		if err != nil {
			return normalize(err)
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return nil
	})
	return err
}

func readUpstreamProfile(ctx context.Context, q timelineQueryer, modelID, upstreamID string) (PriceProfile, error) {
	t, err := readTimeline(ctx, q, modelID, &upstreamID)
	if err != nil {
		return PriceProfile{}, err
	}
	p := PriceProfile{ModelID: modelID, UpstreamID: upstreamID, Scope: "upstream", TimelineVersion: t.Version, CurrentPrice: t.Current, NextChange: t.NextChange, PricingGap: t.PricingGap}
	p.PricingVersion = t.PricingVersion
	p.NextChangeAt = t.NextChange
	p.SegmentCount = len(t.Segments)
	if t.Current != nil {
		p.EffectiveFrom = &t.Current.ValidFrom
	}
	chosen := t.Current
	if chosen == nil {
		// No segment covers now. Keep a schema-valid compatibility identity on
		// the gap row while exposing no effective billing.
		var source, revision string
		var sourceID *string
		var locked bool
		var updated, created time.Time
		if err := q.QueryRow(ctx, `select r.source,r.source_id,r.id::text,r.locked,r.created_at,mp.updated_at
from model_prices mp join price_revisions r on r.id=mp.price_revision_id
where mp.model_id=$1 and mp.upstream_id=$2`, modelID, upstreamID).Scan(&source, &sourceID, &revision, &locked, &created, &updated); err == nil {
			p.Source, p.SourceID, p.PriceRevisionID = source, sourceID, revision
			p.Locked, p.RevisionCreatedAt, p.UpdatedAt = locked, created, updated
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return p, normalize(err)
		}
		return p, nil
	}
	p.Billing = chosen.Billing
	p.Locked = chosen.Locked
	p.Source, p.SourceID = chosen.Source, chosen.SourceID
	p.PriceRevisionID = chosen.PriceRevisionID
	p.RevisionCreatedAt = chosen.ValidFrom
	p.UpdatedAt = chosen.ValidFrom
	if err := q.QueryRow(ctx, "select created_at from price_revisions where id=$1", chosen.PriceRevisionID).Scan(&p.RevisionCreatedAt); err != nil {
		return p, normalize(err)
	}
	if err := q.QueryRow(ctx, "select updated_at from model_prices where model_id=$1 and upstream_id=$2", modelID, upstreamID).Scan(&p.UpdatedAt); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return p, normalize(err)
	}
	return p, nil
}
