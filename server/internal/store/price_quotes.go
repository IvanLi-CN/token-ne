package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/pricesource"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var (
	ErrStalePriceQuote     = errors.New("stale price quote")
	ErrQuoteReviewRequired = errors.New("quote review required")
	ErrPriceRunNotReady    = errors.New("price run not ready")
	ErrQuoteNotApplicable  = errors.New("quote not applicable")
)

// PriceSource is one controlled source exposed to the management API.
type PriceSource struct {
	ID           string     `json:"id"`
	Name         string     `json:"name"`
	Enabled      bool       `json:"enabled"`
	LastSyncedAt *time.Time `json:"last_synced_at"`
}

// PriceQuote is one generated price suggestion. A nil UpstreamID targets the
// model's global default; otherwise it targets one upstream override.
type PriceQuote struct {
	ID                  string     `json:"id"`
	ModelID             string     `json:"model_id"`
	UpstreamID          *string    `json:"upstream_id"`
	SourceModelID       *string    `json:"source_model_id"`
	MatchMethod         string     `json:"match_method"`
	Status              string     `json:"status"`
	Locked              bool       `json:"locked"`
	BasePriceRevisionID *string    `json:"base_price_revision_id"`
	BaseTimelineVersion *int64     `json:"base_timeline_version"`
	BaseUpdatedAt       *time.Time `json:"base_updated_at"`
	Current             *Billing   `json:"current"`
	Proposed            *Billing   `json:"proposed"`
}

// PriceSyncRun is the reviewable output of one source fetch.
type PriceSyncRun struct {
	ID               string       `json:"id"`
	SourceID         string       `json:"source_id"`
	State            string       `json:"state"`
	FetchedAt        *time.Time   `json:"fetched_at"`
	AppliedAt        *time.Time   `json:"applied_at"`
	PriceRevisionIDs []string     `json:"price_revision_ids"`
	AppliedQuoteIDs  []string     `json:"applied_quote_ids"`
	Error            *string      `json:"error"`
	Items            []PriceQuote `json:"items"`
}

// PriceSyncApplyInput is the selected and explicitly reviewed subset of one
// run. ForceLocked confirms locked profiles only; it never substitutes for
// per-quote review.
type PriceSyncApplyInput struct {
	QuoteIDs         []string
	ReviewedQuoteIDs []string
	ForceLocked      bool
}

const priceRunColumns = "id::text,source_id,state,fetched_at,applied_at,quotes,price_revision_ids::text[],applied_quote_ids::text[],error"

func scanPriceRun(row pgx.Row) (PriceSyncRun, error) {
	var run PriceSyncRun
	var raw []byte
	err := row.Scan(&run.ID, &run.SourceID, &run.State, &run.FetchedAt, &run.AppliedAt,
		&raw, &run.PriceRevisionIDs, &run.AppliedQuoteIDs, &run.Error)
	if err != nil {
		return PriceSyncRun{}, normalize(err)
	}
	if len(raw) == 0 {
		raw = []byte("[]")
	}
	if err = json.Unmarshal(raw, &run.Items); err != nil {
		return PriceSyncRun{}, err
	}
	if run.Items == nil {
		run.Items = []PriceQuote{}
	}
	if run.PriceRevisionIDs == nil {
		run.PriceRevisionIDs = []string{}
	}
	if run.AppliedQuoteIDs == nil {
		run.AppliedQuoteIDs = []string{}
	}
	return run, nil
}

// PriceSources lists the controlled sources and the last completed fetch.
func (s *Store) PriceSources(ctx context.Context) ([]PriceSource, error) {
	adapter := pricesource.Builtin{}
	infos := adapter.Sources()
	out := make([]PriceSource, 0, len(infos))
	byID := map[string]int{}
	for _, info := range infos {
		byID[info.ID] = len(out)
		out = append(out, PriceSource{ID: info.ID, Name: info.Name, Enabled: info.Enabled})
	}
	rows, err := s.Pool.Query(ctx, `
select source_id,max(fetched_at) from price_sync_runs
where fetched_at is not null and state in ('ready','applied') group by source_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var fetched *time.Time
		if err = rows.Scan(&id, &fetched); err != nil {
			return nil, err
		}
		if i, ok := byID[id]; ok {
			out[i].LastSyncedAt = fetched
		}
	}
	return out, rows.Err()
}

// SyncPriceSource creates a running run, generates quotes from the controlled
// dataset, and commits it as ready or failed. It never changes current prices.
func (s *Store) SyncPriceSource(ctx context.Context, sourceID string, a Audit) (PriceSyncRun, error) {
	adapter := pricesource.Builtin{}
	dataset, err := adapter.Fetch(sourceID)
	if errors.Is(err, pricesource.ErrSourceNotFound) {
		return PriceSyncRun{}, ErrNotFound
	}
	if err != nil {
		return PriceSyncRun{}, err
	}
	if a.Action == "" {
		a.Action = "price.quote_fetch"
	}
	if a.TargetType == "" {
		a.TargetType = "price_sync_run"
	}
	runID := uuid.NewString()
	a.TargetID = &runID
	now := time.Now().UTC()
	run := PriceSyncRun{
		ID: runID, SourceID: sourceID, State: "running",
		PriceRevisionIDs: []string{}, AppliedQuoteIDs: []string{}, Items: []PriceQuote{},
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return run, err
	}
	// A crashed request can leave a running row with no worker. The sync is
	// synchronous, so anything older than the upper request bound is stale and
	// must not block a fresh fetch forever.
	if _, err = tx.Exec(ctx, `update price_sync_runs
set state='failed', fetched_at=now(), error=coalesce(error, 'stale running run reaped')
where source_id=$1 and state='running' and created_at < now() - interval '30 minutes'`, sourceID); err != nil {
		_ = tx.Rollback(ctx)
		return run, normalize(err)
	}
	if _, err = tx.Exec(ctx, "insert into price_sync_runs(id,source_id,state) values($1,$2,'running')", runID, sourceID); err != nil {
		_ = tx.Rollback(ctx)
		return run, normalize(err)
	}
	fail := func(reason error) (PriceSyncRun, error) {
		// The failure record must survive the aborted transaction that produced
		// it: roll back, then upsert the terminal state on its own connection so
		// an internal error still leaves the attempt and its reason observable.
		_ = tx.Rollback(ctx)
		message := clipCatalogError(reason.Error())
		failedAt := time.Now().UTC()
		run.State, run.Error, run.FetchedAt = "failed", &message, &failedAt
		if _, updateErr := s.Pool.Exec(ctx, `
insert into price_sync_runs(id,source_id,state,fetched_at,error)
values($1,$2,'failed',$3,$4)
on conflict (id) do update set state='failed',fetched_at=excluded.fetched_at,error=excluded.error`,
			runID, sourceID, failedAt, message); updateErr != nil {
			return run, normalize(updateErr)
		}
		a.Payload = priceAuditPayload(map[string]any{
			"source_id": sourceID, "outcome": "failed", "error": message,
		})
		if auditErr := s.RecordAudit(ctx, a); auditErr != nil {
			return run, auditErr
		}
		return run, nil
	}
	if err = adapter.Validate(dataset); err != nil {
		return fail(err)
	}
	targets, err := loadPriceTargets(ctx, tx)
	if err != nil {
		return fail(err)
	}
	quotes, err := adapter.Quotes(dataset, targets)
	if err != nil {
		return fail(err)
	}
	items := make([]PriceQuote, len(quotes))
	for i, q := range quotes {
		items[i] = storeQuote(q)
	}
	raw, err := json.Marshal(items)
	if err != nil {
		return fail(err)
	}
	run.State, run.FetchedAt, run.Items = "ready", &now, items
	if _, err = tx.Exec(ctx, "update price_sync_runs set state='ready',fetched_at=$2,quotes=$3 where id=$1", runID, now, raw); err != nil {
		return fail(err)
	}
	a.Payload = priceAuditPayload(map[string]any{
		"source_id": sourceID, "outcome": "ready", "quote_count": len(items),
	})
	if err = writeAudit(ctx, tx, a); err != nil {
		_ = tx.Rollback(ctx)
		return run, err
	}
	if err = tx.Commit(ctx); err != nil {
		return fail(err)
	}
	return run, nil
}

// PriceSyncRun returns one run with its generated quotes.
func (s *Store) PriceSyncRun(ctx context.Context, runID string) (PriceSyncRun, error) {
	if _, err := uuid.Parse(runID); err != nil {
		return PriceSyncRun{}, ErrNotFound
	}
	return scanPriceRun(s.Pool.QueryRow(ctx, "select "+priceRunColumns+" from price_sync_runs where id=$1", runID))
}

// ApplyPriceSyncRun applies an explicitly selected subset atomically. It locks
// the run row plus every target profile before rechecking every baseline.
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

func applyPriceRun(ctx context.Context, tx pgx.Tx, runID string, in PriceSyncApplyInput) (PriceSyncRun, []string, error) {
	var empty []string
	run, err := scanPriceRun(tx.QueryRow(ctx, "select "+priceRunColumns+" from price_sync_runs where id=$1 for update", runID))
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
		if q.UpstreamID != nil {
			if _, err := uuid.Parse(*q.UpstreamID); err != nil {
				return PriceSyncRun{}, empty, ErrQuoteNotApplicable
			}
		}
		if q.ModelID == "" {
			return PriceSyncRun{}, empty, ErrQuoteNotApplicable
		}
		key := q.ModelID + "\x00"
		if q.UpstreamID != nil {
			key += *q.UpstreamID
		}
		if seenTarget[key] {
			return PriceSyncRun{}, empty, ErrQuoteNotApplicable
		}
		seenTarget[key] = true
		selected = append(selected, q)
	}
	sort.Slice(selected, func(i, j int) bool {
		if selected[i].ModelID != selected[j].ModelID {
			return selected[i].ModelID < selected[j].ModelID
		}
		return upstreamKey(selected[i]) < upstreamKey(selected[j])
	})

	// Lock every target model, capability, and profile row before any baseline
	// comparison. A nil baseline is rechecked as "still absent" after the locks.
	lockedModels := map[string]bool{}
	for _, q := range selected {
		if lockedModels[q.ModelID] {
			continue
		}
		if err = lockModel(ctx, tx, q.ModelID); err != nil {
			return PriceSyncRun{}, empty, err
		}
		lockedModels[q.ModelID] = true
	}
	for _, q := range selected {
		if q.UpstreamID == nil {
			continue
		}
		if err = lockCapability(ctx, tx, q.ModelID, *q.UpstreamID); err != nil {
			return PriceSyncRun{}, empty, err
		}
	}
	current := map[string]priceCurrent{}
	for _, q := range selected {
		key := targetKey(q.ModelID, q.UpstreamID)
		c, err := readTargetRevision(ctx, tx, q.ModelID, q.UpstreamID)
		if err != nil {
			return PriceSyncRun{}, empty, err
		}
		current[key] = c
	}
	for _, q := range selected {
		c := current[targetKey(q.ModelID, q.UpstreamID)]
		if q.BaseTimelineVersion == nil {
			if c.timelineVersion != nil {
				return PriceSyncRun{}, empty, ErrStalePriceQuote
			}
		} else if c.timelineVersion == nil || *c.timelineVersion != *q.BaseTimelineVersion {
			return PriceSyncRun{}, empty, ErrStalePriceQuote
		}
		if q.BasePriceRevisionID == nil {
			if c.exists {
				return PriceSyncRun{}, empty, ErrStalePriceQuote
			}
			continue
		}
		if !c.exists || c.revision != *q.BasePriceRevisionID {
			return PriceSyncRun{}, empty, ErrStalePriceQuote
		}
	}
	for _, q := range selected {
		if current[targetKey(q.ModelID, q.UpstreamID)].locked && !in.ForceLocked {
			return PriceSyncRun{}, empty, ErrPriceProfileLocked
		}
	}

	applied := make([]string, 0, len(selected))
	appliedQuotes := make([]string, 0, len(selected))
	appliedModels := make([]string, 0, len(selected))
	appliedModelSet := map[string]bool{}
	for _, q := range selected {
		c := current[targetKey(q.ModelID, q.UpstreamID)]
		if q.Status == pricesource.StatusIgnored {
			if q.Proposed == nil || !sameBilling(c.billing, *q.Proposed) {
				return PriceSyncRun{}, empty, ErrQuoteNotApplicable
			}
			appliedQuotes = append(appliedQuotes, q.ID)
			continue
		}
		revision, err := appendQuotedRevision(ctx, tx, run.SourceID, q, c)
		if err != nil {
			return PriceSyncRun{}, empty, err
		}
		applied = append(applied, revision)
		appliedQuotes = append(appliedQuotes, q.ID)
		if !appliedModelSet[q.ModelID] {
			appliedModelSet[q.ModelID] = true
			appliedModels = append(appliedModels, q.ModelID)
		}
	}
	run, err = scanPriceRun(tx.QueryRow(ctx, `
update price_sync_runs
set price_revision_ids=price_revision_ids || $2::text[]::uuid[],
    applied_quote_ids=applied_quote_ids || $3::text[],applied_at=now(),state='applied'
where id=$1 returning `+priceRunColumns, runID, applied, appliedQuotes))
	if err != nil {
		return PriceSyncRun{}, empty, err
	}
	for _, modelID := range appliedModels {
		if err := enqueueAutoRecalc(ctx, tx, "price_source", modelID, false); err != nil {
			return PriceSyncRun{}, empty, err
		}
	}
	return run, applied, nil
}

type priceCurrent struct {
	exists          bool
	compatExists    bool
	compatRevision  string
	revision        string
	timelineVersion *int64
	locked          bool
	billing         Billing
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

func lockModel(ctx context.Context, tx pgx.Tx, modelID string) error {
	var one int
	err := tx.QueryRow(ctx, "select 1 from models where model_id=$1 for update", modelID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrQuoteNotApplicable
	}
	return normalize(err)
}

func lockCapability(ctx context.Context, tx pgx.Tx, modelID, upstreamID string) error {
	var one int
	err := tx.QueryRow(ctx, "select 1 from upstream_models where model_id=$1 and upstream_id=$2 for update", modelID, upstreamID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrQuoteNotApplicable
	}
	return normalize(err)
}

func readTargetRevision(ctx context.Context, tx pgx.Tx, modelID string, upstreamID *string) (priceCurrent, error) {
	var c priceCurrent
	var err error
	if upstreamID == nil {
		var version int64
		timelineErr := tx.QueryRow(ctx, `select current_version from price_timelines
where model_id=$1 and upstream_id is null for update`, modelID).Scan(&version)
		if timelineErr == nil {
			c.timelineVersion = &version
			if err := tx.QueryRow(ctx, `select billing_revision_id::text from models where model_id=$1`, modelID).Scan(&c.compatRevision); err != nil {
				return c, normalize(err)
			}
			c.compatExists = true
			t, err := readTimeline(ctx, tx, modelID, nil)
			if err != nil {
				return c, normalize(err)
			}
			if t.Current == nil {
				if c.compatExists && c.compatRevision != "" {
					raw, err := readTimelineSegments(ctx, tx, t.ID, t.Version)
					if err != nil {
						return c, normalize(err)
					}
					found := false
					for _, seg := range raw {
						if seg.PriceRevisionID == c.compatRevision {
							found = true
							break
						}
					}
					if !found {
						return c, ErrStalePriceQuote
					}
				}
				if latest := latestSegment(t.Segments); latest != nil {
					c.locked = latest.Locked
				}
				return c, nil
			}
			c.billing = t.Current.Billing
			c.revision = t.Current.PriceRevisionID
			c.locked = t.Current.Locked
			c.exists = true
			if c.compatExists && c.compatRevision != c.revision {
				raw, err := readTimelineSegments(ctx, tx, t.ID, t.Version)
				if err != nil {
					return c, normalize(err)
				}
				found := false
				for _, seg := range raw {
					if seg.PriceRevisionID == c.compatRevision {
						found = true
						break
					}
				}
				if !found {
					return c, ErrStalePriceQuote
				}
			}
			return c, nil
		}
		if !errors.Is(timelineErr, pgx.ErrNoRows) {
			return c, normalize(timelineErr)
		}
		var tiers string
		err = tx.QueryRow(ctx, `
select r.input_usd_per_mtok::float8,r.cached_input_usd_per_mtok::float8,
       r.cache_write_usd_per_mtok::float8,r.audio_input_usd_per_mtok::float8,
       r.audio_output_usd_per_mtok::float8,r.reasoning_usd_per_mtok::float8,
       r.output_usd_per_mtok::float8,r.image_input_usd_per_mtok::float8,
       r.cached_image_input_usd_per_mtok::float8,r.image_output_usd_per_mtok::float8,
       r.tiers::text,m.billing_revision_id::text,r.locked,
       (select current_version from price_timelines t where t.model_id=m.model_id and t.upstream_id is null)
from models m join price_revisions r on r.id=m.billing_revision_id
where m.model_id=$1`, modelID).Scan(&c.billing.Input, &c.billing.Cached, &c.billing.CacheWrite,
			&c.billing.AudioIn, &c.billing.AudioOut, &c.billing.Reasoning, &c.billing.Output,
			&c.billing.ImageIn, &c.billing.CachedImageIn, &c.billing.ImageOut,
			&tiers, &c.revision, &c.locked, &c.timelineVersion)
		if errors.Is(err, pgx.ErrNoRows) {
			return c, ErrQuoteNotApplicable
		}
		if err != nil {
			return c, normalize(err)
		}
		c.billing.Tiers = unmarshalTiers([]byte(tiers))
		c.compatRevision = c.revision
		c.compatExists = true
		c.exists = true
		return c, nil
	}
	// Lock the compatibility row before the timeline so this path shares the
	// model -> model_prices -> price_timelines order used by manual writes.
	var lockedRow int
	if err := tx.QueryRow(ctx, `select 1,price_revision_id::text from model_prices where model_id=$1 and upstream_id=$2 for update`, modelID, *upstreamID).Scan(&lockedRow, &c.compatRevision); err == nil {
		c.compatExists = true
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return c, normalize(err)
	}
	// The timeline is the authoritative baseline for upstream overrides. The
	// compatibility row can be deleted while the retained timeline still
	// exists; reading model_prices here would make every regenerated quote
	// stale after that deletion.
	var version int64
	err = tx.QueryRow(ctx, `select current_version from price_timelines
where model_id=$1 and upstream_id=$2 for update`, modelID, *upstreamID).Scan(&version)
	if errors.Is(err, pgx.ErrNoRows) {
		if c.compatExists {
			var tiers string
			err = tx.QueryRow(ctx, `
select input_usd_per_mtok::float8,cached_input_usd_per_mtok::float8,cache_write_usd_per_mtok::float8,
       audio_input_usd_per_mtok::float8,audio_output_usd_per_mtok::float8,reasoning_usd_per_mtok::float8,
       output_usd_per_mtok::float8,image_input_usd_per_mtok::float8,cached_image_input_usd_per_mtok::float8,
       image_output_usd_per_mtok::float8,tiers::text,price_revision_id::text,locked
from model_prices where model_id=$1 and upstream_id=$2`, modelID, *upstreamID).Scan(
				&c.billing.Input, &c.billing.Cached, &c.billing.CacheWrite, &c.billing.AudioIn, &c.billing.AudioOut,
				&c.billing.Reasoning, &c.billing.Output, &c.billing.ImageIn, &c.billing.CachedImageIn, &c.billing.ImageOut,
				&tiers, &c.revision, &c.locked)
			if err != nil {
				return c, normalize(err)
			}
			c.billing.Tiers = unmarshalTiers([]byte(tiers))
			c.compatRevision = c.revision
			c.exists = true
		}
		return c, nil
	}
	if err != nil {
		return c, normalize(err)
	}
	c.timelineVersion = &version
	t, err := readTimeline(ctx, tx, modelID, upstreamID)
	if errors.Is(err, ErrNotFound) {
		return c, nil
	}
	if err != nil {
		return c, normalize(err)
	}
	if t.Current == nil {
		if c.compatExists && c.compatRevision != "" {
			raw, err := readTimelineSegments(ctx, tx, t.ID, t.Version)
			if err != nil {
				return c, normalize(err)
			}
			found := false
			for _, seg := range raw {
				if seg.PriceRevisionID == c.compatRevision {
					found = true
					break
				}
			}
			if !found {
				return c, ErrStalePriceQuote
			}
		}
		if latest := latestSegment(t.Segments); latest != nil {
			c.locked = latest.Locked
		}
		return c, nil
	}
	if c.compatExists && c.compatRevision != t.Current.PriceRevisionID && c.compatRevision != "" {
		raw, err := readTimelineSegments(ctx, tx, t.ID, t.Version)
		if err != nil {
			return c, normalize(err)
		}
		found := false
		for _, seg := range raw {
			if seg.PriceRevisionID == c.compatRevision {
				found = true
				break
			}
		}
		if !found {
			return c, ErrStalePriceQuote
		}
	}
	c.billing = t.Current.Billing
	c.revision = t.Current.PriceRevisionID
	c.locked = t.Current.Locked
	c.exists = true
	return c, nil
}

func appendQuotedRevision(ctx context.Context, tx pgx.Tx, sourceID string, q PriceQuote, c priceCurrent) (string, error) {
	b := mergePreservingBilling(c.billing, *q.Proposed)
	if q.UpstreamID == nil {
		revision, err := AppendGlobalRevision(ctx, tx, q.ModelID, b, "price_source", &sourceID, c.locked)
		if err != nil {
			return "", err
		}
		v := roundedBilling(b)
		tag, err := tx.Exec(ctx, `
update models set input_usd_per_mtok=$2,cached_input_usd_per_mtok=$3,output_usd_per_mtok=$4,
  billing_revision_id=$5,billing_revision_scope='global',updated_at=now()
where model_id=$1 and billing_revision_id=$6::uuid`, q.ModelID, v.input, v.cached, v.output, revision, c.compatRevision)
		if err != nil {
			return "", normalize(err)
		}
		if tag.RowsAffected() == 0 {
			return "", ErrStalePriceQuote
		}
		if err := appendRevisionTimeline(ctx, tx, q.ModelID, nil, revision, b, c.locked, "price_source", sourceID); err != nil {
			return "", err
		}
		return revision, nil
	}
	revision := uuid.NewString()
	v := roundedBilling(b)
	tiers, err := marshalTiers(b.Tiers)
	if err != nil {
		return "", err
	}
	var returned string
	err = tx.QueryRow(ctx, `
insert into price_revisions(id,model_id,upstream_id,input_usd_per_mtok,cached_input_usd_per_mtok,cache_write_usd_per_mtok,
  audio_input_usd_per_mtok,audio_output_usd_per_mtok,reasoning_usd_per_mtok,output_usd_per_mtok,
  image_input_usd_per_mtok,cached_image_input_usd_per_mtok,image_output_usd_per_mtok,tiers,source,source_id,locked,scope)
values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'price_source',$15,$16,'upstream') returning id::text`,
		revision, q.ModelID, *q.UpstreamID, v.input, v.cached, v.write, v.audioIn, v.audioOut, v.reasoning, v.output,
		v.imageIn, v.cachedImageIn, v.imageOut, tiers, sourceID, c.locked).Scan(&returned)
	if err != nil {
		return "", normalize(err)
	}
	if c.exists && c.compatExists {
		// The revision predicate is defence in depth on top of the row lock: a
		// writer that bypasses the lock can still not be overwritten silently.
		tag, err := tx.Exec(ctx, `
update model_prices set input_usd_per_mtok=$3,cached_input_usd_per_mtok=$4,cache_write_usd_per_mtok=$5,
  audio_input_usd_per_mtok=$6,audio_output_usd_per_mtok=$7,reasoning_usd_per_mtok=$8,output_usd_per_mtok=$9,
  image_input_usd_per_mtok=$10,cached_image_input_usd_per_mtok=$11,image_output_usd_per_mtok=$12,
  tiers=$13::jsonb,source='price_source',locked=$14,price_revision_id=$15,updated_at=now()
where model_id=$1 and upstream_id=$2 and price_revision_id=$16::uuid`,
			q.ModelID, *q.UpstreamID, v.input, v.cached, v.write, v.audioIn, v.audioOut, v.reasoning, v.output,
			v.imageIn, v.cachedImageIn, v.imageOut, tiers, c.locked, returned, c.compatRevision)
		if err != nil {
			return "", normalize(err)
		}
		if tag.RowsAffected() == 0 {
			return "", ErrStalePriceQuote
		}
		if err := appendRevisionTimeline(ctx, tx, q.ModelID, q.UpstreamID, returned, b, c.locked, "price_source", sourceID); err != nil {
			return "", err
		}
		return returned, nil
	}
	_, err = tx.Exec(ctx, `
insert into model_prices(id,model_id,upstream_id,input_usd_per_mtok,cached_input_usd_per_mtok,cache_write_usd_per_mtok,
  audio_input_usd_per_mtok,audio_output_usd_per_mtok,reasoning_usd_per_mtok,output_usd_per_mtok,
  image_input_usd_per_mtok,cached_image_input_usd_per_mtok,image_output_usd_per_mtok,tiers,source,locked,price_revision_id)
values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,'price_source',$15,$16)
on conflict (model_id,upstream_id) do update set
  input_usd_per_mtok=excluded.input_usd_per_mtok,cached_input_usd_per_mtok=excluded.cached_input_usd_per_mtok,
  cache_write_usd_per_mtok=excluded.cache_write_usd_per_mtok,audio_input_usd_per_mtok=excluded.audio_input_usd_per_mtok,
  audio_output_usd_per_mtok=excluded.audio_output_usd_per_mtok,reasoning_usd_per_mtok=excluded.reasoning_usd_per_mtok,
  output_usd_per_mtok=excluded.output_usd_per_mtok,image_input_usd_per_mtok=excluded.image_input_usd_per_mtok,
  cached_image_input_usd_per_mtok=excluded.cached_image_input_usd_per_mtok,image_output_usd_per_mtok=excluded.image_output_usd_per_mtok,
  tiers=excluded.tiers,source=excluded.source,locked=excluded.locked,price_revision_id=excluded.price_revision_id,updated_at=now()`,
		uuid.NewString(), q.ModelID, *q.UpstreamID, v.input, v.cached, v.write, v.audioIn, v.audioOut, v.reasoning, v.output,
		v.imageIn, v.cachedImageIn, v.imageOut, tiers, c.locked, returned)
	if err != nil {
		return "", normalize(err)
	}
	if err := appendRevisionTimeline(ctx, tx, q.ModelID, q.UpstreamID, returned, b, c.locked, "price_source", sourceID); err != nil {
		return "", err
	}
	return returned, nil
}

func loadPriceTargets(ctx context.Context, tx pgx.Tx) ([]pricesource.Target, error) {
	out := []pricesource.Target{}
	rows, err := tx.Query(ctx, `
select m.model_id,r.input_usd_per_mtok::float8,r.cached_input_usd_per_mtok::float8,
       r.cache_write_usd_per_mtok::float8,r.audio_input_usd_per_mtok::float8,r.audio_output_usd_per_mtok::float8,
       r.reasoning_usd_per_mtok::float8,r.output_usd_per_mtok::float8,
       r.image_input_usd_per_mtok::float8,r.cached_image_input_usd_per_mtok::float8,r.image_output_usd_per_mtok::float8,
       r.tiers::text,
       m.billing_revision_id::text,m.updated_at,r.locked,
       (select current_version from price_timelines t where t.model_id=m.model_id and t.upstream_id is null)
from models m join price_revisions r on r.id=m.billing_revision_id
order by m.model_id`)
	if err != nil {
		return nil, normalize(err)
	}
	for rows.Next() {
		var modelID, revision, tiers string
		var input, cached, write, audioIn, audioOut, reasoning, output, imageIn, cachedImageIn, imageOut *float64
		var updated time.Time
		var locked bool
		var timelineVersion *int64
		if err = rows.Scan(&modelID, &input, &cached, &write, &audioIn, &audioOut, &reasoning, &output,
			&imageIn, &cachedImageIn, &imageOut, &tiers, &revision, &updated, &locked, &timelineVersion); err != nil {
			rows.Close()
			return nil, normalize(err)
		}
		out = append(out, pricesource.Target{
			ModelID: modelID, RevisionID: &revision, TimelineVersion: timelineVersion, UpdatedAt: &updated, Locked: locked,
			Current: &pricesource.Billing{
				Input: input, Cached: cached, CacheWrite: write,
				AudioIn: audioIn, AudioOut: audioOut, Reasoning: reasoning, Output: output,
				ImageIn: imageIn, CachedImageIn: cachedImageIn, ImageOut: imageOut,
				Tiers: sourceTiers(tiers),
			},
			Names: []string{modelID},
		})
	}
	if err = rows.Err(); err != nil {
		rows.Close()
		return nil, normalize(err)
	}
	rows.Close()

	rows, err = tx.Query(ctx, `
select um.model_id,um.upstream_id::text,um.upstream_model_id,um.catalog_model_id,
       mp.price_revision_id::text,mp.input_usd_per_mtok::float8,mp.cached_input_usd_per_mtok::float8,
       mp.cache_write_usd_per_mtok::float8,mp.audio_input_usd_per_mtok::float8,mp.audio_output_usd_per_mtok::float8,
       mp.reasoning_usd_per_mtok::float8,mp.output_usd_per_mtok::float8,
       mp.image_input_usd_per_mtok::float8,mp.cached_image_input_usd_per_mtok::float8,mp.image_output_usd_per_mtok::float8,
       mp.tiers::text,coalesce(mp.locked,false),mp.updated_at,
       (select current_version from price_timelines t where t.model_id=um.model_id and t.upstream_id=um.upstream_id)
from upstream_models um
left join model_prices mp on mp.model_id=um.model_id and mp.upstream_id=um.upstream_id
order by um.model_id,um.upstream_id`)
	if err != nil {
		return nil, normalize(err)
	}
	for rows.Next() {
		var modelID, upstreamID string
		var upstreamModel, catalogID, revision, tiers *string
		var input, cached, write, audioIn, audioOut, reasoning, output, imageIn, cachedImageIn, imageOut *float64
		var locked bool
		var updated *time.Time
		var timelineVersion *int64
		if err = rows.Scan(&modelID, &upstreamID, &upstreamModel, &catalogID, &revision,
			&input, &cached, &write, &audioIn, &audioOut, &reasoning, &output,
			&imageIn, &cachedImageIn, &imageOut, &tiers, &locked, &updated, &timelineVersion); err != nil {
			rows.Close()
			return nil, normalize(err)
		}
		names := []string{}
		if upstreamModel != nil && *upstreamModel != "" {
			names = append(names, *upstreamModel)
		} else {
			names = append(names, modelID)
		}
		if catalogID != nil && *catalogID != "" {
			names = append(names, *catalogID)
		}
		target := pricesource.Target{
			ModelID: modelID, UpstreamID: &upstreamID, RevisionID: revision, TimelineVersion: timelineVersion,
			UpdatedAt: updated, Locked: locked, Names: uniqueStrings(names),
		}
		if revision != nil {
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
	if err = rows.Err(); err != nil {
		rows.Close()
		return nil, normalize(err)
	}
	rows.Close()

	rows, err = tx.Query(ctx, `
select mp.model_id,mp.upstream_id::text,mp.price_revision_id::text,mp.input_usd_per_mtok::float8,
       mp.cached_input_usd_per_mtok::float8,mp.cache_write_usd_per_mtok::float8,
       mp.audio_input_usd_per_mtok::float8,mp.audio_output_usd_per_mtok::float8,
       mp.reasoning_usd_per_mtok::float8,mp.output_usd_per_mtok::float8,
       mp.image_input_usd_per_mtok::float8,mp.cached_image_input_usd_per_mtok::float8,mp.image_output_usd_per_mtok::float8,
       mp.tiers::text,mp.locked,mp.updated_at
from model_prices mp
where not exists (
  select 1 from upstream_models um where um.model_id=mp.model_id and um.upstream_id=mp.upstream_id
)
order by mp.model_id,mp.upstream_id`)
	if err != nil {
		return nil, normalize(err)
	}
	for rows.Next() {
		var modelID, upstreamID string
		var revision, tiers *string
		var input, cached, write, audioIn, audioOut, reasoning, output, imageIn, cachedImageIn, imageOut *float64
		var locked bool
		var updated *time.Time
		if err = rows.Scan(&modelID, &upstreamID, &revision, &input, &cached, &write, &audioIn, &audioOut, &reasoning, &output,
			&imageIn, &cachedImageIn, &imageOut, &tiers, &locked, &updated); err != nil {
			rows.Close()
			return nil, normalize(err)
		}
		current := &pricesource.Billing{
			Input: input, Cached: cached, CacheWrite: write,
			AudioIn: audioIn, AudioOut: audioOut, Reasoning: reasoning, Output: output,
			ImageIn: imageIn, CachedImageIn: cachedImageIn, ImageOut: imageOut,
		}
		if tiers != nil {
			current.Tiers = sourceTiers(*tiers)
		}
		out = append(out, pricesource.Target{
			ModelID: modelID, UpstreamID: &upstreamID, RevisionID: revision,
			UpdatedAt: updated, Locked: locked,
			Current: current,
			Names:   []string{},
		})
	}
	if err = rows.Err(); err != nil {
		rows.Close()
		return nil, normalize(err)
	}
	rows.Close()
	sort.Slice(out, func(i, j int) bool {
		if out[i].ModelID != out[j].ModelID {
			return out[i].ModelID < out[j].ModelID
		}
		return upstreamTargetKey(out[i]) < upstreamTargetKey(out[j])
	})
	for i := range out {
		var upstreamPtr *string
		if out[i].UpstreamID != nil {
			v := *out[i].UpstreamID
			upstreamPtr = &v
		}
		timeline, err := readTimeline(ctx, tx, out[i].ModelID, upstreamPtr)
		if errors.Is(err, ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		version := timeline.Version
		out[i].TimelineVersion = &version
		if timeline.Current == nil {
			out[i].RevisionID = nil
			out[i].Current = nil
			if latest := latestSegment(timeline.Segments); latest != nil {
				out[i].Locked = latest.Locked
			}
			continue
		}
		revision := timeline.Current.PriceRevisionID
		out[i].RevisionID = &revision
		out[i].Locked = timeline.Current.Locked
		billing := pricesourceBilling(timeline.Current.Billing)
		out[i].Current = &billing
	}
	return out, nil
}

func pricesourceBilling(b Billing) pricesource.Billing {
	tiers, _ := json.Marshal(b.Tiers)
	return pricesource.Billing{
		Input: b.Input, Cached: b.Cached, CacheWrite: b.CacheWrite,
		AudioIn: b.AudioIn, AudioOut: b.AudioOut, Reasoning: b.Reasoning, Output: b.Output,
		ImageIn: b.ImageIn, CachedImageIn: b.CachedImageIn, ImageOut: b.ImageOut,
		Tiers: sourceTiers(string(tiers)),
	}
}

func storeQuote(q pricesource.Quote) PriceQuote {
	out := PriceQuote{
		ID:                  uuid.NewString(),
		ModelID:             q.ModelID,
		UpstreamID:          q.UpstreamID,
		SourceModelID:       q.SourceModelID,
		MatchMethod:         q.MatchMethod,
		Status:              q.Status,
		Locked:              q.Locked,
		BasePriceRevisionID: q.BasePriceRevisionID,
		BaseTimelineVersion: q.BaseTimelineVersion,
		BaseUpdatedAt:       q.BaseUpdatedAt,
	}
	if q.Current != nil {
		out.Current = quotedBilling(q.Current)
	}
	if q.Proposed != nil {
		out.Proposed = quotedBilling(q.Proposed)
	}
	return out
}

// quotedBilling keeps every dimension and the tier array so applying a stored
// quote never erases a rate the source supplied.
func quotedBilling(b *pricesource.Billing) *Billing {
	if b == nil {
		return nil
	}
	out := &Billing{
		Input: b.Input, Cached: b.Cached, CacheWrite: b.CacheWrite,
		AudioIn: b.AudioIn, AudioOut: b.AudioOut, Reasoning: b.Reasoning, Output: b.Output,
		ImageIn: b.ImageIn, CachedImageIn: b.CachedImageIn, ImageOut: b.ImageOut,
	}
	if len(b.Tiers) > 0 {
		out.Tiers = make([]PriceTier, len(b.Tiers))
		for i, tier := range b.Tiers {
			out.Tiers[i] = PriceTier{
				ThresholdTokens: tier.ThresholdTokens,
				Input:           tier.Input, Cached: tier.Cached, CacheWrite: tier.CacheWrite,
				AudioIn: tier.AudioIn, AudioOut: tier.AudioOut,
				Reasoning: tier.Reasoning, Output: tier.Output,
				ImageIn: tier.ImageIn, CachedImageIn: tier.CachedImageIn, ImageOut: tier.ImageOut,
			}
		}
	}
	return out
}

func targetKey(modelID string, upstreamID *string) string {
	if upstreamID == nil {
		return modelID + "\x00"
	}
	return modelID + "\x00" + *upstreamID
}

func upstreamKey(q PriceQuote) string {
	if q.UpstreamID == nil {
		return ""
	}
	return *q.UpstreamID
}

func upstreamTargetKey(t pricesource.Target) string {
	if t.UpstreamID == nil {
		return ""
	}
	return *t.UpstreamID
}

func containsString(items []string, value string) bool {
	for _, item := range items {
		if item == value {
			return true
		}
	}
	return false
}

func uniqueStrings(items []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(items))
	for _, item := range items {
		if item == "" || seen[item] {
			continue
		}
		seen[item] = true
		out = append(out, item)
	}
	return out
}

func validateQuoteBilling(b Billing) string {
	for _, f := range []struct {
		name string
		v    *float64
	}{
		{"input_usd_per_mtok", b.Input},
		{"cached_input_usd_per_mtok", b.Cached},
		{"cache_write_usd_per_mtok", b.CacheWrite},
		{"audio_input_usd_per_mtok", b.AudioIn},
		{"audio_output_usd_per_mtok", b.AudioOut},
		{"reasoning_usd_per_mtok", b.Reasoning},
		{"output_usd_per_mtok", b.Output},
		{"image_input_usd_per_mtok", b.ImageIn},
		{"cached_image_input_usd_per_mtok", b.CachedImageIn},
		{"image_output_usd_per_mtok", b.ImageOut},
	} {
		if f.v != nil && (*f.v < 0 || *f.v >= 1e8 || math.IsNaN(*f.v) || math.IsInf(*f.v, 0)) {
			return f.name
		}
	}
	for i, tier := range b.Tiers {
		if tier.ThresholdTokens <= 0 {
			return fmt.Sprintf("tiers[%d].threshold_tokens", i)
		}
		if i > 0 && tier.ThresholdTokens <= b.Tiers[i-1].ThresholdTokens {
			return fmt.Sprintf("tiers[%d].threshold_tokens", i)
		}
		for _, f := range []struct {
			name string
			v    *float64
		}{
			{"input_usd_per_mtok", tier.Input},
			{"cached_input_usd_per_mtok", tier.Cached},
			{"cache_write_usd_per_mtok", tier.CacheWrite},
			{"audio_input_usd_per_mtok", tier.AudioIn},
			{"audio_output_usd_per_mtok", tier.AudioOut},
			{"reasoning_usd_per_mtok", tier.Reasoning},
			{"output_usd_per_mtok", tier.Output},
			{"image_input_usd_per_mtok", tier.ImageIn},
			{"cached_image_input_usd_per_mtok", tier.CachedImageIn},
			{"image_output_usd_per_mtok", tier.ImageOut},
		} {
			if f.v != nil && (*f.v < 0 || *f.v >= 1e8 || math.IsNaN(*f.v) || math.IsInf(*f.v, 0)) {
				return fmt.Sprintf("tiers[%d].%s", i, f.name)
			}
		}
	}
	return ""
}

func priceAuditPayload(values map[string]any) json.RawMessage {
	raw, err := json.Marshal(values)
	if err != nil {
		return json.RawMessage("{}")
	}
	return raw
}

func rejectionCode(err error) string {
	switch {
	case errors.Is(err, ErrStalePriceQuote):
		return "stale_price_quote"
	case errors.Is(err, ErrQuoteReviewRequired):
		return "quote_review_required"
	case errors.Is(err, ErrPriceProfileLocked):
		return "price_profile_locked"
	case errors.Is(err, ErrPriceRunNotReady):
		return "price_run_not_ready"
	case errors.Is(err, ErrQuoteNotApplicable):
		return "quote_not_applicable"
	default:
		return "storage_error"
	}
}

// sourceTiers decodes the stored tier array into the price-source shape.
func sourceTiers(raw string) []pricesource.Tier {
	tiers := []pricesource.Tier{}
	if raw != "" {
		_ = json.Unmarshal([]byte(raw), &tiers)
	}
	return tiers
}
