package store

import (
	"context"
	"errors"
	"github.com/IvanLi-CN/token-ne/server/internal/pricesource"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"sort"
	"time"
)

func (s *Store) ApplyPriceSyncRun(ctx context.Context, runID string, in PriceSyncApplyInput, a Audit) (PriceSyncRun, error) {
	if _, err := uuid.Parse(runID); err != nil {
		return PriceSyncRun{}, ErrNotFound
	}
	if a.Action == "" {
		a.Action = "price.quote_apply"
	}
	if a.TargetType == "" {
		a.TargetType = "price_sync_run"
	}
	a.TargetID = &runID
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return PriceSyncRun{}, err
	}
	run, appliedIDs, err := applyPriceRun(ctx, tx, runID, in)
	if err != nil {
		_ = tx.Rollback(ctx)
		a.Payload = priceAuditPayload(map[string]any{
			"quote_ids": in.QuoteIDs, "reviewed_quote_ids": in.ReviewedQuoteIDs,
			"force_locked": in.ForceLocked, "outcome": "rejected", "code": rejectionCode(err),
		})
		_ = s.RecordAudit(ctx, a)
		return PriceSyncRun{}, err
	}
	a.Payload = priceAuditPayload(map[string]any{
		"quote_ids": in.QuoteIDs, "reviewed_quote_ids": in.ReviewedQuoteIDs,
		"force_locked": in.ForceLocked, "outcome": "applied", "price_revision_ids": appliedIDs,
	})
	if err = writeAudit(ctx, tx, a); err != nil {
		_ = tx.Rollback(ctx)
		return PriceSyncRun{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return PriceSyncRun{}, err
	}
	return run, nil
}

// priceQuoteTarget is the persisted authoritative identity and baseline of one
// generated quote. Apply reads it instead of the JSONB snapshot.
type priceQuoteTarget struct {
	LedgerID            string
	UpstreamID          *string
	QuoteID             string
	BaseRevisionID      *string
	BaseTimelineVersion *int64
	BaseSourceID        *string
	BaseSourceModelID   *string
}

// ledgerScopeState is the locked current state of one ledger scope. A missing
// ledger row leaves ledgerExists false; a missing timeline leaves
// timelineVersion nil; a missing covering segment leaves revision nil.
type ledgerScopeState struct {
	ledgerExists         bool
	archived             bool
	locked               bool
	revisionLocked       bool
	timelineVersion      *int64
	revision             *string
	billing              Billing
	mappingSourceID      *string
	mappingSourceModelID *string
	hasMapping           bool
}

//nolint:gocognit // quote application must keep validation, baseline checks, timeline writes, and audit in one transaction.
func applyPriceRun(ctx context.Context, tx pgx.Tx, runID string, in PriceSyncApplyInput) (PriceSyncRun, []string, error) {
	var empty []string
	run, err := scanPriceRun(ctx, tx, tx.QueryRow(ctx, "select "+priceRunColumns+" from price_sync_runs where id=$1 for update", runID))
	if err != nil {
		return PriceSyncRun{}, empty, err
	}
	if run.State != "ready" && run.State != "applied" {
		return PriceSyncRun{}, empty, ErrPriceRunNotReady
	}
	if len(in.QuoteIDs) == 0 {
		return PriceSyncRun{}, empty, ErrQuoteNotApplicable
	}
	items := make(map[string]PriceQuote, len(run.Items))
	for _, q := range run.Items {
		items[q.ID] = q
	}
	reviewed := make(map[string]bool, len(in.ReviewedQuoteIDs))
	for _, id := range in.ReviewedQuoteIDs {
		if !containsString(in.QuoteIDs, id) {
			return PriceSyncRun{}, empty, ErrQuoteReviewRequired
		}
		reviewed[id] = true
	}
	targets, err := readQuoteTargets(ctx, tx, runID)
	if err != nil {
		return PriceSyncRun{}, empty, err
	}
	selected := make([]PriceQuote, 0, len(in.QuoteIDs))
	seenQuote := map[string]bool{}
	seenTarget := map[string]bool{}
	for _, id := range in.QuoteIDs {
		if seenQuote[id] {
			return PriceSyncRun{}, empty, ErrQuoteNotApplicable
		}
		seenQuote[id] = true
		q, ok := items[id]
		if !ok || q.Proposed == nil {
			return PriceSyncRun{}, empty, ErrQuoteNotApplicable
		}
		switch q.Status {
		case pricesource.StatusSafe:
		case pricesource.StatusNeedsReview, pricesource.StatusConflict:
			if !reviewed[id] {
				return PriceSyncRun{}, empty, ErrQuoteReviewRequired
			}
		case pricesource.StatusIgnored:
			// Equal-price proposals are an explicit no-op, not a rejected quote.
		default:
			return PriceSyncRun{}, empty, ErrQuoteNotApplicable
		}
		if d := validateQuoteBilling(*q.Proposed); d != "" {
			return PriceSyncRun{}, empty, ErrQuoteNotApplicable
		}
		t, ok := targets[id]
		if !ok {
			return PriceSyncRun{}, empty, ErrQuoteNotApplicable
		}
		// The target table, not the JSONB snapshot, is the authority for the
		// scope identity. Legacy snapshots have no ledger_id and are normalized
		// here from the migrated target row.
		q.LedgerID = t.LedgerID
		q.UpstreamID = t.UpstreamID
		key := targetKey(q.LedgerID, q.UpstreamID)
		if seenTarget[key] {
			return PriceSyncRun{}, empty, ErrQuoteNotApplicable
		}
		seenTarget[key] = true
		selected = append(selected, q)
	}
	sort.Slice(selected, func(i, j int) bool {
		if selected[i].LedgerID != selected[j].LedgerID {
			return selected[i].LedgerID < selected[j].LedgerID
		}
		return upstreamKey(selected[i]) < upstreamKey(selected[j])
	})

	// Lock every scope before comparing baselines. A timeline publish takes its
	// timeline lock before the ledger row, so the apply follows the same order
	// to avoid a lock-order inversion with the timeline editor.
	states, err := lockQuoteScopes(ctx, tx, selected, targets)
	if err != nil {
		return PriceSyncRun{}, empty, err
	}
	for _, q := range selected {
		t := targets[q.ID]
		s := states[targetKey(q.LedgerID, q.UpstreamID)]
		if !s.ledgerExists || s.archived {
			return PriceSyncRun{}, empty, ErrQuoteNotApplicable
		}
		if t.BaseSourceModelID == nil {
			// A quote generated without an explicit mapping cannot be applied;
			// there is no name or model-id fallback to verify.
			return PriceSyncRun{}, empty, ErrQuoteNotApplicable
		}
		if !sameOptionalInt64(s.timelineVersion, t.BaseTimelineVersion) ||
			!sameOptionalString(s.revision, t.BaseRevisionID) {
			return PriceSyncRun{}, empty, ErrStalePriceQuote
		}
		if !s.hasMapping || !sameOptionalString(s.mappingSourceID, t.BaseSourceID) ||
			!sameOptionalString(s.mappingSourceModelID, t.BaseSourceModelID) {
			return PriceSyncRun{}, empty, ErrStalePriceQuote
		}
		// The ledger lock and the covering revision's lock are independent: the
		// model API can lock a revision without locking the ledger.
		if (s.locked || s.revisionLocked) && !in.ForceLocked {
			return PriceSyncRun{}, empty, ErrPriceLedgerLocked
		}
	}

	applied := make([]string, 0, len(selected))
	appliedQuotes := make([]string, 0, len(selected))
	appliedLedgers := make([]string, 0, len(selected))
	appliedLedgerSet := map[string]bool{}
	for _, q := range selected {
		s := states[targetKey(q.LedgerID, q.UpstreamID)]
		if q.Status == pricesource.StatusIgnored {
			if q.Proposed == nil || !sameBilling(s.billing, *q.Proposed) {
				return PriceSyncRun{}, empty, ErrQuoteNotApplicable
			}
			appliedQuotes = append(appliedQuotes, q.ID)
			continue
		}
		revision, err := appendLedgerQuotedRevision(ctx, tx, run.SourceID, q, s)
		if err != nil {
			return PriceSyncRun{}, empty, err
		}
		applied = append(applied, revision)
		appliedQuotes = append(appliedQuotes, q.ID)
		if !appliedLedgerSet[q.LedgerID] {
			appliedLedgerSet[q.LedgerID] = true
			appliedLedgers = append(appliedLedgers, q.LedgerID)
		}
	}
	run, err = scanPriceRun(ctx, tx, tx.QueryRow(ctx, `
update price_sync_runs
set price_revision_ids=price_revision_ids || $2::text[]::uuid[],
    applied_quote_ids=applied_quote_ids || $3::text[],applied_at=now(),state='applied'
where id=$1 returning `+priceRunColumns, runID, applied, appliedQuotes))
	if err != nil {
		return PriceSyncRun{}, empty, err
	}
	if len(applied) > 0 {
		if err := enqueueLedgerQuoteRecalc(ctx, tx, appliedLedgers); err != nil {
			return PriceSyncRun{}, empty, err
		}
	}
	return run, applied, nil
}

// readQuoteTargets loads the persisted baselines of one run keyed by quote id.
func readQuoteTargets(ctx context.Context, tx pgx.Tx, runID string) (map[string]priceQuoteTarget, error) {
	rows, err := tx.Query(ctx, `
select quote_id,ledger_id::text,upstream_id::text,baseline_revision_id::text,
       baseline_timeline_version,baseline_source_id,baseline_source_model_id
from price_quote_targets where quote_run_id=$1`, runID)
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	out := map[string]priceQuoteTarget{}
	for rows.Next() {
		var t priceQuoteTarget
		if err := rows.Scan(&t.QuoteID, &t.LedgerID, &t.UpstreamID, &t.BaseRevisionID,
			&t.BaseTimelineVersion, &t.BaseSourceID, &t.BaseSourceModelID); err != nil {
			return nil, normalize(err)
		}
		out[t.QuoteID] = t
	}
	return out, normalize(rows.Err())
}

// lockQuoteScopes locks the timeline, mapping, and ledger row of every selected
// scope and returns its current state.
func lockQuoteScopes(ctx context.Context, tx pgx.Tx, selected []PriceQuote, targets map[string]priceQuoteTarget) (map[string]ledgerScopeState, error) {
	states := make(map[string]ledgerScopeState, len(selected))
	type scope struct {
		ledger   string
		upstream *string
	}
	scopes := make([]scope, 0, len(selected))
	seen := make(map[string]bool, len(selected))
	for _, q := range selected {
		key := targetKey(q.LedgerID, q.UpstreamID)
		if seen[key] {
			continue
		}
		seen[key] = true
		scopes = append(scopes, scope{targets[q.ID].LedgerID, targets[q.ID].UpstreamID})
	}
	// A batch can touch several ledgers; lock them in one deterministic order so
	// two concurrent applies cannot deadlock on the same pair.
	sort.Slice(scopes, func(i, j int) bool {
		if scopes[i].ledger != scopes[j].ledger {
			return scopes[i].ledger < scopes[j].ledger
		}
		return scopeUpstreamKey(scopes[i].upstream) < scopeUpstreamKey(scopes[j].upstream)
	})
	for _, sc := range scopes {
		s, err := lockLedgerScope(ctx, tx, sc.ledger, sc.upstream)
		if err != nil {
			return nil, err
		}
		states[targetKey(sc.ledger, sc.upstream)] = s
	}
	return states, nil
}

func scopeUpstreamKey(id *string) string {
	if id == nil {
		return ""
	}
	return *id
}

func lockLedgerScope(ctx context.Context, tx pgx.Tx, ledgerID string, upstreamID *string) (ledgerScopeState, error) {
	var s ledgerScopeState
	// Model price saves hold the models row before publishing a timeline
	// version; lock the bound models first so the orders cannot deadlock.
	if _, err := tx.Exec(ctx, `select model_id from models
where model_id in (select model_id from model_price_ledger_bindings where ledger_id=$1 and released_at is null)
for update`, ledgerID); err != nil {
		return s, normalize(err)
	}
	var upstreamArg any
	if upstreamID != nil {
		upstreamArg = *upstreamID
	}
	var version int64
	err := tx.QueryRow(ctx, `select current_version from price_timelines
where ledger_id=$1 and upstream_id is not distinct from $2::uuid for update`, ledgerID, upstreamArg).Scan(&version)
	switch {
	case err == nil:
		s.timelineVersion = &version
		var revision string
		segErr := tx.QueryRow(ctx, `select s.price_revision_id::text
from price_timelines t
join price_timeline_segments s on s.timeline_id=t.id and s.version=t.current_version
where t.ledger_id=$1 and t.upstream_id is not distinct from $2::uuid
  and s.valid_from <= now() and (s.valid_to is null or s.valid_to > now())
order by s.valid_from desc limit 1`, ledgerID, upstreamArg).Scan(&revision)
		if segErr == nil {
			s.revision = &revision
			if err := readRevisionBilling(ctx, tx, revision, &s.billing); err != nil {
				return s, err
			}
			if err := tx.QueryRow(ctx, `select locked from price_revisions where id=$1`, revision).Scan(&s.revisionLocked); err != nil {
				return s, normalize(err)
			}
		} else if !errors.Is(segErr, pgx.ErrNoRows) {
			return s, normalize(segErr)
		}
	case !errors.Is(err, pgx.ErrNoRows):
		return s, normalize(err)
	}
	var sourceID, sourceModelID string
	mapErr := tx.QueryRow(ctx, `select source_id,source_model_id from price_ledger_source_mappings
where ledger_id=$1 and upstream_id is not distinct from $2::uuid for update`, ledgerID, upstreamArg).Scan(&sourceID, &sourceModelID)
	switch {
	case mapErr == nil:
		s.hasMapping = true
		s.mappingSourceID = &sourceID
		s.mappingSourceModelID = &sourceModelID
	case !errors.Is(mapErr, pgx.ErrNoRows):
		return s, normalize(mapErr)
	}
	var locked bool
	var archived *time.Time
	err = tx.QueryRow(ctx, `select locked,archived_at from price_ledgers where id=$1 for update`, ledgerID).Scan(&locked, &archived)
	if errors.Is(err, pgx.ErrNoRows) {
		return s, nil
	}
	if err != nil {
		return s, normalize(err)
	}
	s.ledgerExists = true
	s.locked = locked
	s.archived = archived != nil
	return s, nil
}

func readRevisionBilling(ctx context.Context, tx pgx.Tx, revisionID string, b *Billing) error {
	var tiers string
	err := tx.QueryRow(ctx, `select `+revisionBillingColumns+` from price_revisions where id=$1`, revisionID).
		Scan(&b.Input, &b.Cached, &b.CacheWrite, &b.AudioIn, &b.AudioOut, &b.Reasoning, &b.Output,
			&b.ImageIn, &b.CachedImageIn, &b.ImageOut, &tiers)
	if err != nil {
		return normalize(err)
	}
	b.Tiers = unmarshalTiers([]byte(tiers))
	return nil
}

func sameOptionalInt64(a, b *int64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

// mergePreservingBilling keeps a configured rate when a stored quote (including
// one generated before this rule existed) leaves that dimension unknown. An
// explicit source value, including zero, still wins; only an absent dimension
// falls back to the current profile.
func mergePreservingBilling(current Billing, proposed Billing) Billing {
	pick := func(next, cur *float64) *float64 {
		if next != nil {
			return next
		}
		return cur
	}
	out := Billing{
		Input:         pick(proposed.Input, current.Input),
		Cached:        pick(proposed.Cached, current.Cached),
		CacheWrite:    pick(proposed.CacheWrite, current.CacheWrite),
		AudioIn:       pick(proposed.AudioIn, current.AudioIn),
		AudioOut:      pick(proposed.AudioOut, current.AudioOut),
		Reasoning:     pick(proposed.Reasoning, current.Reasoning),
		Output:        pick(proposed.Output, current.Output),
		ImageIn:       pick(proposed.ImageIn, current.ImageIn),
		CachedImageIn: pick(proposed.CachedImageIn, current.CachedImageIn),
		ImageOut:      pick(proposed.ImageOut, current.ImageOut),
		Tiers:         proposed.Tiers,
	}
	if len(out.Tiers) == 0 && len(current.Tiers) > 0 {
		out.Tiers = current.Tiers
	}
	return out
}

// appendLedgerQuotedRevision writes one immutable revision for a ledger scope
// and publishes it on the scope's timeline from now. The bound models' global
// compatibility snapshot is refreshed in the same transaction; upstream
// overrides never write that column.
func appendLedgerQuotedRevision(ctx context.Context, tx pgx.Tx, sourceID string, q PriceQuote, s ledgerScopeState) (string, error) {
	// A forced apply must not drop a lock that the gate just confirmed: the new
	// revision inherits both the ledger lock and the covering revision lock.
	locked := s.locked || s.revisionLocked
	b := mergePreservingBilling(s.billing, *q.Proposed)
	revision, err := appendLedgerRevision(ctx, tx, q.LedgerID, q.UpstreamID, b, "price_source", &sourceID, locked)
	if err != nil {
		return "", err
	}
	if err := appendLedgerQuoteTimeline(ctx, tx, q.LedgerID, q.UpstreamID, revision, b, locked, "price_source", sourceID); err != nil {
		return "", err
	}
	return revision, nil
}

// appendLedgerRevision inserts one immutable revision for a ledger scope.
func appendLedgerRevision(ctx context.Context, tx pgx.Tx, ledgerID string, upstreamID *string, b Billing, source string, sourceID *string, locked bool) (string, error) {
	id := uuid.NewString()
	tiers, err := marshalTiers(b.Tiers)
	if err != nil {
		return "", err
	}
	scope := "global"
	var upstreamArg, sourceArg any
	if upstreamID != nil {
		scope = "upstream"
		upstreamArg = *upstreamID
	}
	if sourceID != nil {
		sourceArg = *sourceID
	}
	v := roundedBilling(b)
	var returned string
	err = tx.QueryRow(ctx, `
insert into price_revisions(id,ledger_id,upstream_id,input_usd_per_mtok,cached_input_usd_per_mtok,cache_write_usd_per_mtok,
  audio_input_usd_per_mtok,audio_output_usd_per_mtok,reasoning_usd_per_mtok,output_usd_per_mtok,
  image_input_usd_per_mtok,cached_image_input_usd_per_mtok,image_output_usd_per_mtok,tiers,source,source_id,locked,scope)
values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) returning id::text`,
		id, ledgerID, upstreamArg, v.input, v.cached, v.write, v.audioIn, v.audioOut, v.reasoning, v.output,
		v.imageIn, v.cachedImageIn, v.imageOut, tiers, source, sourceArg, locked, scope).Scan(&returned)
	return returned, normalize(err)
}

// appendLedgerQuoteTimeline publishes an already-created revision as the price
// from now, preserving history and future boundaries.
func appendLedgerQuoteTimeline(ctx context.Context, tx pgx.Tx, ledgerID string, upstreamID *string, revisionID string, b Billing, locked bool, actor, source string) error {
	now := time.Now().UTC()
	timelineID, current, err := ensureLedgerScopeTimeline(ctx, tx, ledgerID, upstreamID)
	if err != nil {
		return err
	}
	raw, err := readTimelineSegments(ctx, tx, timelineID, current)
	if err != nil {
		return err
	}
	if err := normalizeTimelineLock(ctx, tx, timelineID, current, locked); err != nil {
		return err
	}
	for i := range raw {
		raw[i].Locked = locked
	}
	next, err := validateTimelineInputs(immediateInputs(raw, now, b, locked), now)
	if err != nil {
		return err
	}
	if _, err := writeLedgerTimelineVersion(ctx, tx, timelineID, ledgerID, upstreamID, current, next, revisionID, now, actor, source); err != nil {
		return err
	}
	if upstreamID == nil {
		return refreshBoundModelGlobalSnapshot(ctx, tx, ledgerID, revisionID, b)
	}
	return refreshBoundUpstreamSnapshot(ctx, tx, ledgerID, *upstreamID, revisionID, b, locked)
}

// ensureLedgerScopeTimeline locks the scope timeline, creating an empty one when
// the scope has never published a version.
func ensureLedgerScopeTimeline(ctx context.Context, tx pgx.Tx, ledgerID string, upstreamID *string) (string, int64, error) {
	var upstreamArg any
	if upstreamID != nil {
		upstreamArg = *upstreamID
	}
	var id string
	var current int64
	err := tx.QueryRow(ctx, `select id::text,current_version from price_timelines
where ledger_id=$1 and upstream_id is not distinct from $2::uuid for update`, ledgerID, upstreamArg).Scan(&id, &current)
	if err == nil {
		return id, current, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", 0, normalize(err)
	}
	id = uuid.NewString()
	scope := "global"
	if upstreamID != nil {
		scope = "upstream"
	}
	if _, err = tx.Exec(ctx, `insert into price_timelines(id,ledger_id,upstream_id,scope,current_version) values($1,$2,$3,$4,1)`,
		id, ledgerID, upstreamArg, scope); err != nil {
		return "", 0, normalize(err)
	}
	if _, err = tx.Exec(ctx, `insert into price_timeline_versions(timeline_id,version,reason) values($1,1,'initial')`, id); err != nil {
		return "", 0, normalize(err)
	}
	return id, 1, nil
}

// writeLedgerTimelineVersion persists a new immutable version for a ledger
// scope. Existing segments are reused by key; the forced segment carries the
// quote's revision.
func writeLedgerTimelineVersion(ctx context.Context, tx pgx.Tx, timelineID, ledgerID string, upstreamID *string, currentVersion int64,
	segs []TimelineSegmentInput, forcedRevision string, forcedFrom time.Time, actor, source string) (int64, error) {
	next := currentVersion + 1
	if _, err := tx.Exec(ctx, `insert into price_timeline_versions(timeline_id,version,created_by,reason) values($1,$2,$3,'quote applied')`,
		timelineID, next, actor); err != nil {
		return 0, normalize(err)
	}
	existing, err := readTimelineSegments(ctx, tx, timelineID, currentVersion)
	if err != nil {
		return 0, err
	}
	expanded := make([]TimelineSegmentInput, 0, len(segs))
	for _, in := range segs {
		expanded = append(expanded, splitReusableSegment(in, existing)...)
	}
	segs = expanded
	byKey := make(map[string]string, len(existing))
	for _, seg := range existing {
		byKey[timelineKey(seg)] = seg.PriceRevisionID
	}
	for _, in := range segs {
		keySeg := TimelineSegment{ValidFrom: in.ValidFrom, ValidTo: in.ValidTo, Locked: in.Locked, Billing: in.Billing}
		revision := ""
		if forcedRevision != "" && in.ValidFrom.Equal(forcedFrom) {
			revision = forcedRevision
		} else {
			revision = byKey[timelineKey(keySeg)]
		}
		if revision == "" {
			if candidate := sourceRevision(existing, "", nil, in.Billing, in.Locked, source, ""); candidate != nil {
				revision = candidate.PriceRevisionID
			}
		}
		if revision == "" {
			revision, err = appendLedgerRevision(ctx, tx, ledgerID, upstreamID, in.Billing, source, nil, in.Locked)
			if err != nil {
				return 0, err
			}
		}
		if _, err := tx.Exec(ctx, `insert into price_timeline_segments(id,timeline_id,version,valid_from,valid_to,price_revision_id) values($1,$2,$3,$4,$5,$6)`,
			uuid.NewString(), timelineID, next, in.ValidFrom, in.ValidTo, revision); err != nil {
			return 0, normalize(err)
		}
	}
	if _, err := tx.Exec(ctx, `update price_timelines set current_version=$2,updated_at=now() where id=$1`, timelineID, next); err != nil {
		return 0, normalize(err)
	}
	if _, err := tx.Exec(ctx, `update price_ledgers set pricing_version=pricing_version+1, updated_at=now() where id=$1`, ledgerID); err != nil {
		return 0, normalize(err)
	}
	return next, nil
}

// refreshBoundModelGlobalSnapshot writes the compatibility snapshot the ledger
// global scope requires. Upstream overrides never write models.billing_revision_id.
// refreshBoundUpstreamSnapshot mirrors an override publish into the legacy
// model_prices rows of every live model bound to the ledger.
func refreshBoundUpstreamSnapshot(ctx context.Context, tx pgx.Tx, ledgerID, upstreamID, revisionID string, b Billing, locked bool) error {
	v := roundedBilling(b)
	tiers, err := marshalTiers(b.Tiers)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `
insert into model_prices(id,model_id,upstream_id,input_usd_per_mtok,cached_input_usd_per_mtok,cache_write_usd_per_mtok,
  audio_input_usd_per_mtok,audio_output_usd_per_mtok,reasoning_usd_per_mtok,output_usd_per_mtok,
  image_input_usd_per_mtok,cached_image_input_usd_per_mtok,image_output_usd_per_mtok,tiers,source,locked,price_revision_id,updated_at)
select gen_random_uuid(),b.model_id,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,'price_source',$14,$15,now()
from model_price_ledger_bindings b
join models m on m.model_id=b.model_id and m.archived_at is null
where b.ledger_id=$1 and b.released_at is null
on conflict (model_id,upstream_id) do update set
  input_usd_per_mtok=excluded.input_usd_per_mtok,cached_input_usd_per_mtok=excluded.cached_input_usd_per_mtok,
  cache_write_usd_per_mtok=excluded.cache_write_usd_per_mtok,audio_input_usd_per_mtok=excluded.audio_input_usd_per_mtok,
  audio_output_usd_per_mtok=excluded.audio_output_usd_per_mtok,reasoning_usd_per_mtok=excluded.reasoning_usd_per_mtok,
  output_usd_per_mtok=excluded.output_usd_per_mtok,image_input_usd_per_mtok=excluded.image_input_usd_per_mtok,
  cached_image_input_usd_per_mtok=excluded.cached_image_input_usd_per_mtok,image_output_usd_per_mtok=excluded.image_output_usd_per_mtok,
  tiers=excluded.tiers,source=excluded.source,locked=excluded.locked,price_revision_id=excluded.price_revision_id,updated_at=now()`,
		ledgerID, upstreamID, v.input, v.cached, v.write, v.audioIn, v.audioOut, v.reasoning, v.output,
		v.imageIn, v.cachedImageIn, v.imageOut, tiers, locked, revisionID)
	return normalize(err)
}

// clearBoundUpstreamSnapshot removes the compatibility rows when a shared
// ledger's override scope becomes an unpriced gap.
func clearBoundUpstreamSnapshot(ctx context.Context, tx pgx.Tx, ledgerID, upstreamID string) error {
	_, err := tx.Exec(ctx, `delete from model_prices mp
using model_price_ledger_bindings b
where mp.model_id=b.model_id and mp.upstream_id=$2 and b.ledger_id=$1 and b.released_at is null`,
		ledgerID, upstreamID)
	return normalize(err)
}

func refreshBoundModelGlobalSnapshot(ctx context.Context, tx pgx.Tx, ledgerID, revisionID string, b Billing) error {
	v := roundedBilling(b)
	_, err := tx.Exec(ctx, `
update models m
set input_usd_per_mtok=$2,cached_input_usd_per_mtok=$3,output_usd_per_mtok=$4,
    billing_revision_id=$5,billing_revision_scope='global',updated_at=now()
from model_price_ledger_bindings b
where b.ledger_id=$1 and b.released_at is null and m.model_id=b.model_id`,
		ledgerID, v.input, v.cached, v.output, revisionID)
	return normalize(err)
}

// enqueueLedgerQuoteRecalc queues one auto batch with one job per model bound
// to the affected ledgers at apply time.
func enqueueLedgerQuoteRecalc(ctx context.Context, tx pgx.Tx, ledgerIDs []string) error {
	if len(ledgerIDs) == 0 {
		return nil
	}
	sort.Strings(ledgerIDs)
	rows, err := tx.Query(ctx, `
select distinct b.model_id
from model_price_ledger_bindings b
join models m on m.model_id=b.model_id and m.archived_at is null
where b.ledger_id = any($1::uuid[]) and b.released_at is null
order by b.model_id`, ledgerIDs)
	if err != nil {
		return normalize(err)
	}
	defer rows.Close()
	models := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return normalize(err)
		}
		models = append(models, id)
	}
	if err := rows.Err(); err != nil {
		return normalize(err)
	}
	if len(models) == 0 {
		return nil
	}
	_, err = enqueuePricingRecalc(ctx, tx, uuid.NewString(), "price_source", "auto", models, false, nil, nil, false)
	return err
}

// loadPriceTargets builds one quote target per ledger scope mapped to the
// syncing source. Archived ledgers, scopes without a mapping, and scopes mapped
// to another source never reach the quote generator.
func loadPriceTargets(ctx context.Context, tx pgx.Tx, sourceID string) ([]pricesource.Target, error) {
	rows, err := tx.Query(ctx, `
select m.ledger_id::text,m.upstream_id::text,m.source_id,m.source_model_id,
       l.locked,coalesce(r.locked,false),coalesce(r.created_at,l.updated_at),
       t.current_version,r.id::text,
       r.input_usd_per_mtok::float8,r.cached_input_usd_per_mtok::float8,r.cache_write_usd_per_mtok::float8,
       r.audio_input_usd_per_mtok::float8,r.audio_output_usd_per_mtok::float8,r.reasoning_usd_per_mtok::float8,
       r.output_usd_per_mtok::float8,r.image_input_usd_per_mtok::float8,
       r.cached_image_input_usd_per_mtok::float8,r.image_output_usd_per_mtok::float8,r.tiers::text
from price_ledger_source_mappings m
join price_ledgers l on l.id=m.ledger_id and l.archived_at is null
left join price_timelines t on t.ledger_id=m.ledger_id and t.upstream_id is not distinct from m.upstream_id
left join price_timeline_segments s on s.timeline_id=t.id and s.version=t.current_version
  and s.valid_from <= now() and (s.valid_to is null or s.valid_to > now())
left join price_revisions r on r.id=s.price_revision_id
where m.source_id=$1
order by m.ledger_id,m.upstream_id`, sourceID)
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	out := []pricesource.Target{}
	for rows.Next() {
		var ledgerID, sourceID, sourceModelID string
		var upstreamID, revisionID, tiers *string
		var input, cached, write, audioIn, audioOut, reasoning, output, imageIn, cachedImageIn, imageOut *float64
		var updated time.Time
		var locked, revisionLocked bool
		var timelineVersion *int64
		if err = rows.Scan(&ledgerID, &upstreamID, &sourceID, &sourceModelID, &locked, &revisionLocked, &updated,
			&timelineVersion, &revisionID, &input, &cached, &write, &audioIn, &audioOut, &reasoning,
			&output, &imageIn, &cachedImageIn, &imageOut, &tiers); err != nil {
			return nil, normalize(err)
		}
		target := pricesource.Target{
			LedgerID: ledgerID, UpstreamID: upstreamID, RevisionID: revisionID,
			TimelineVersion: timelineVersion, UpdatedAt: &updated, Locked: locked || revisionLocked,
			SourceID: sourceID, SourceModelID: sourceModelID,
		}
		if revisionID != nil {
			target.Current = &pricesource.Billing{
				Input: input, Cached: cached, CacheWrite: write,
				AudioIn: audioIn, AudioOut: audioOut, Reasoning: reasoning, Output: output,
				ImageIn: imageIn, CachedImageIn: cachedImageIn, ImageOut: imageOut,
			}
			if tiers != nil {
				target.Current.Tiers = sourceTiers(*tiers)
			}
		}
		out = append(out, target)
	}
	return out, normalize(rows.Err())
}
