package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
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
	ErrPriceLedgerLocked   = errors.New("price ledger locked")
)

// PriceSource is one controlled source exposed to the management API.
type PriceSource struct {
	ID           string     `json:"id"`
	Name         string     `json:"name"`
	Enabled      bool       `json:"enabled"`
	LastSyncedAt *time.Time `json:"last_synced_at"`
}

// PriceQuote is one generated price suggestion for one ledger scope. A nil
// UpstreamID targets the ledger's global scope; otherwise it targets one
// ledger-level upstream override. The scope identity is (LedgerID, UpstreamID);
// quotes are never generated per bound model.
type PriceQuote struct {
	ID       string `json:"id"`
	LedgerID string `json:"ledger_id"`
	// LedgerName is hydrated on read so the review surface can name the
	// ledger instead of showing a bare UUID. It is not part of the stored
	// quote snapshot.
	LedgerName          string     `json:"ledger_name"`
	UpstreamID          *string    `json:"upstream_id"`
	SourceID            string     `json:"source_id"`
	SourceModelID       *string    `json:"source_model_id"`
	MatchMethod         string     `json:"match_method"`
	Status              string     `json:"status"`
	Locked              bool       `json:"locked"`
	BoundModelCount     int        `json:"bound_model_count,omitempty"`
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
// run. ForceLocked confirms locked ledgers only; it never substitutes for
// per-quote review.
type PriceSyncApplyInput struct {
	QuoteIDs         []string
	ReviewedQuoteIDs []string
	ForceLocked      bool
}

const priceRunColumns = "id::text,source_id,state,fetched_at,applied_at,quotes,price_revision_ids::text[],applied_quote_ids::text[],error"

func scanPriceRun(ctx context.Context, q timelineQueryer, row pgx.Row) (PriceSyncRun, error) {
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
	if err = hydrateQuoteTargets(ctx, q, run.ID, run.SourceID, run.Items); err != nil {
		return PriceSyncRun{}, err
	}
	if err = hydrateLedgerNames(ctx, q, run.Items); err != nil {
		return PriceSyncRun{}, err
	}
	if run.PriceRevisionIDs == nil {
		run.PriceRevisionIDs = []string{}
	}
	if run.AppliedQuoteIDs == nil {
		run.AppliedQuoteIDs = []string{}
	}
	return run, nil
}

// hydrateQuoteTargets backfills the identity fields that stored runs written
// before the ledger migration do not carry. The persisted quote JSONB keeps the
// old shape; price_quote_targets is the migrated authority for its scope.
func hydrateQuoteTargets(ctx context.Context, q timelineQueryer, runID, sourceID string, items []PriceQuote) error {
	missing := false
	for _, it := range items {
		if it.LedgerID == "" {
			missing = true
			break
		}
	}
	if !missing {
		return nil
	}
	rows, err := q.Query(ctx, `select quote_id::text,ledger_id::text,coalesce(upstream_id::text,'')
from price_quote_targets where quote_run_id=$1`, runID)
	if err != nil {
		return normalize(err)
	}
	defer rows.Close()
	type target struct{ ledger, upstream string }
	byQuote := map[string]target{}
	for rows.Next() {
		var quoteID string
		var t target
		if err := rows.Scan(&quoteID, &t.ledger, &t.upstream); err != nil {
			return normalize(err)
		}
		byQuote[quoteID] = t
	}
	if err := rows.Err(); err != nil {
		return normalize(err)
	}
	for i := range items {
		if items[i].LedgerID != "" {
			continue
		}
		t, ok := byQuote[items[i].ID]
		if !ok {
			continue
		}
		items[i].LedgerID = t.ledger
		items[i].SourceID = sourceID
		if items[i].UpstreamID == nil && t.upstream != "" {
			up := t.upstream
			items[i].UpstreamID = &up
		}
	}
	return nil
}

// hydrateLedgerNames fills the display name of every ledger referenced by a
// run. Stored quote snapshots predate the field, so reads always rehydrate
// instead of trusting the JSON payload.
func hydrateLedgerNames(ctx context.Context, q timelineQueryer, items []PriceQuote) error {
	if len(items) == 0 {
		return nil
	}
	ids := make([]string, 0, len(items))
	seen := make(map[string]bool, len(items))
	for _, it := range items {
		if it.LedgerID != "" && !seen[it.LedgerID] {
			seen[it.LedgerID] = true
			ids = append(ids, it.LedgerID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := q.Query(ctx, `select id::text,name from price_ledgers where id=any($1::uuid[])`, ids)
	if err != nil {
		return normalize(err)
	}
	defer rows.Close()
	names := make(map[string]string, len(ids))
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			return normalize(err)
		}
		names[id] = name
	}
	if err := rows.Err(); err != nil {
		return normalize(err)
	}
	for i := range items {
		if name, ok := names[items[i].LedgerID]; ok {
			items[i].LedgerName = name
		}
	}
	return nil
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
	targets, err := loadPriceTargets(ctx, tx, sourceID)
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
	if err = hydrateLedgerNames(ctx, tx, items); err != nil {
		return fail(err)
	}
	run.State, run.FetchedAt, run.Items = "ready", &now, items
	if err = insertQuoteTargets(ctx, tx, runID, items); err != nil {
		return fail(err)
	}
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
	return scanPriceRun(ctx, s.Pool, s.Pool.QueryRow(ctx, "select "+priceRunColumns+" from price_sync_runs where id=$1", runID))
}

// ApplyPriceSyncRun applies an explicitly selected subset atomically. It locks
// the run row plus every target profile before rechecking every baseline.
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
		LedgerID:            q.LedgerID,
		UpstreamID:          q.UpstreamID,
		SourceID:            q.SourceID,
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

// insertQuoteTargets persists the authoritative scope identity and baseline of
// every generated quote. The JSONB snapshot stays reviewable, but apply reads
// these rows instead of trusting the snapshot.
func insertQuoteTargets(ctx context.Context, tx pgx.Tx, runID string, items []PriceQuote) error {
	for _, q := range items {
		var upstreamArg, sourceIDArg, sourceModelIDArg any
		if q.UpstreamID != nil {
			upstreamArg = *q.UpstreamID
		}
		if q.SourceID != "" {
			sourceIDArg = q.SourceID
		}
		if q.SourceModelID != nil {
			sourceModelIDArg = *q.SourceModelID
		}
		if _, err := tx.Exec(ctx, `
insert into price_quote_targets(id,quote_run_id,ledger_id,upstream_id,quote_id,
  baseline_revision_id,baseline_timeline_version,baseline_source_id,baseline_source_model_id)
values($1,$2,$3,$4,$5,$6,$7,$8,$9)`, uuid.NewString(), runID, q.LedgerID, upstreamArg, q.ID,
			q.BasePriceRevisionID, q.BaseTimelineVersion, sourceIDArg, sourceModelIDArg); err != nil {
			return normalize(err)
		}
	}
	return nil
}

func targetKey(ledgerID string, upstreamID *string) string {
	if upstreamID == nil {
		return ledgerID + "\x00"
	}
	return ledgerID + "\x00" + *upstreamID
}

func upstreamKey(q PriceQuote) string {
	if q.UpstreamID == nil {
		return ""
	}
	return *q.UpstreamID
}

func containsString(items []string, value string) bool {
	for _, item := range items {
		if item == value {
			return true
		}
	}
	return false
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
	case errors.Is(err, ErrPriceLedgerLocked):
		return "price_ledger_locked"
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
