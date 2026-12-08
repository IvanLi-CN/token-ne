package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/businesstime"
	"github.com/IvanLi-CN/token-ne/server/internal/pricesource"
	"github.com/IvanLi-CN/token-ne/server/internal/schedule"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// PriceSnapshotSourceID is the fixed remote source identity stored with each
// snapshot. It is deliberately separate from the embedded builtin source.
const PriceSnapshotSourceID = "models.dev"

// PriceSnapshotTaskKey is the scheduled task that refreshes remote snapshots.
const PriceSnapshotTaskKey = "prices.snapshot.refresh"

// PriceSnapshotRow is one normalized remote price row. Only token dimensions
// provided by the remote source are populated; other dimensions stay unknown.
type PriceSnapshotRow struct {
	SourceModelID string      `json:"source_model_id"`
	Vendor        string      `json:"vendor,omitempty"`
	ReleasedAt    *time.Time  `json:"released_at,omitempty"`
	Input         *float64    `json:"input_usd_per_mtok"`
	Cached        *float64    `json:"cached_input_usd_per_mtok"`
	CacheWrite    *float64    `json:"cache_write_usd_per_mtok"`
	AudioIn       *float64    `json:"audio_input_usd_per_mtok"`
	AudioOut      *float64    `json:"audio_output_usd_per_mtok"`
	Reasoning     *float64    `json:"reasoning_usd_per_mtok"`
	Output        *float64    `json:"output_usd_per_mtok"`
	Tiers         []PriceTier `json:"tiers,omitempty"`
}

func (r PriceSnapshotRow) billing() Billing {
	return Billing{
		Input: r.Input, Cached: r.Cached, CacheWrite: r.CacheWrite,
		AudioIn: r.AudioIn, AudioOut: r.AudioOut, Reasoning: r.Reasoning, Output: r.Output,
		Tiers: r.Tiers,
	}
}

// PriceSnapshot is one retained remote price version.
type PriceSnapshot struct {
	ID          string             `json:"id"`
	SourceID    string             `json:"source_id"`
	ContentHash string             `json:"content_hash"`
	FetchedAt   time.Time          `json:"fetched_at"`
	CheckedAt   time.Time          `json:"checked_at"`
	RunID       *string            `json:"run_id"`
	DismissedAt *time.Time         `json:"dismissed_at"`
	Rows        []PriceSnapshotRow `json:"rows,omitempty"`
}

// PriceSnapshotState is the management projection: latest snapshot, retained
// count, candidate count, and whether the in-app reminder is active.
type PriceSnapshotState struct {
	Snapshot       *PriceSnapshot `json:"snapshot"`
	CandidateCount int            `json:"candidate_count"`
	Retained       int            `json:"retained"`
	Reminder       bool           `json:"reminder"`
}

func scanPriceSnapshot(row pgx.Row) (PriceSnapshot, error) {
	var snapshot PriceSnapshot
	var raw []byte
	var runID *string
	err := row.Scan(&snapshot.ID, &snapshot.SourceID, &snapshot.ContentHash, &snapshot.FetchedAt,
		&snapshot.CheckedAt, &raw, &runID, &snapshot.DismissedAt)
	if err != nil {
		return PriceSnapshot{}, normalize(err)
	}
	snapshot.RunID = runID
	var payload struct {
		Rows []PriceSnapshotRow `json:"rows"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return PriceSnapshot{}, err
	}
	snapshot.Rows = payload.Rows
	if snapshot.Rows == nil {
		snapshot.Rows = []PriceSnapshotRow{}
	}
	return snapshot, nil
}

const priceSnapshotColumns = "id::text,source_id,content_hash,fetched_at,checked_at,payload,run_id::text,dismissed_at"
const priceSnapshotMetaColumns = "id::text,source_id,content_hash,fetched_at,checked_at,run_id::text,dismissed_at"

func scanPriceSnapshotMeta(row pgx.Row) (PriceSnapshot, error) {
	var snapshot PriceSnapshot
	var runID *string
	err := row.Scan(&snapshot.ID, &snapshot.SourceID, &snapshot.ContentHash, &snapshot.FetchedAt,
		&snapshot.CheckedAt, &runID, &snapshot.DismissedAt)
	if err != nil {
		return PriceSnapshot{}, normalize(err)
	}
	snapshot.RunID = runID
	return snapshot, nil
}

// LatestPriceSnapshot returns the newest retained snapshot for one source.
func (s *Store) LatestPriceSnapshot(ctx context.Context, sourceID string) (PriceSnapshot, error) {
	return scanPriceSnapshotMeta(s.Pool.QueryRow(ctx, `
select `+priceSnapshotMetaColumns+`
from price_snapshots where source_id=$1
order by fetched_at desc, created_at desc limit 1`, sourceID))
}

// PriceSnapshotState returns the latest snapshot and its approval/reminder
// projection. A missing snapshot is not an error.
func (s *Store) PriceSnapshotState(ctx context.Context, sourceID string) (PriceSnapshotState, error) {
	snapshot, err := s.LatestPriceSnapshot(ctx, sourceID)
	if errors.Is(err, ErrNotFound) {
		return PriceSnapshotState{Snapshot: nil}, nil
	}
	if err != nil {
		return PriceSnapshotState{}, err
	}
	var retained int
	if err = s.Pool.QueryRow(ctx, "select count(*) from price_snapshots where source_id=$1", sourceID).Scan(&retained); err != nil {
		return PriceSnapshotState{}, normalize(err)
	}
	state := PriceSnapshotState{Snapshot: &snapshot, Retained: retained}
	if snapshot.DismissedAt != nil {
		return state, nil
	}
	if snapshot.RunID == nil {
		return state, nil
	}
	run, err := s.PriceSyncRun(ctx, *snapshot.RunID)
	if errors.Is(err, ErrNotFound) {
		return state, nil
	}
	if err != nil {
		return PriceSnapshotState{}, err
	}
	applied := make(map[string]bool, len(run.AppliedQuoteIDs))
	for _, id := range run.AppliedQuoteIDs {
		applied[id] = true
	}
	for _, quote := range run.Items {
		if !applied[quote.ID] {
			state.CandidateCount++
		}
	}
	state.Reminder = state.CandidateCount > 0
	return state, nil
}

// SavePriceSnapshot stores a new distinct snapshot, creates the candidate run,
// and prunes older versions. An identical hash only refreshes checked_at.
func (s *Store) SavePriceSnapshot(ctx context.Context, sourceID, hash string, fetchedAt time.Time, rows []PriceSnapshotRow, a Audit) (PriceSnapshot, bool, error) {
	if a.Action == "" {
		a.Action = "price.snapshot.store"
	}
	if a.TargetType == "" {
		a.TargetType = "price_snapshot"
	}
	payload, err := json.Marshal(map[string]any{"rows": rows})
	if err != nil {
		return PriceSnapshot{}, false, err
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return PriceSnapshot{}, false, err
	}
	defer tx.Rollback(ctx)

	latest, err := scanPriceSnapshotMeta(tx.QueryRow(ctx, `
select `+priceSnapshotMetaColumns+`
from price_snapshots where source_id=$1
order by fetched_at desc, created_at desc limit 1 for update`, sourceID))
	if err == nil && latest.ContentHash == hash {
		now := time.Now().UTC()
		if _, err = tx.Exec(ctx, "update price_snapshots set checked_at=$2 where id=$1", latest.ID, now); err != nil {
			return PriceSnapshot{}, false, normalize(err)
		}
		if err = tx.Commit(ctx); err != nil {
			return PriceSnapshot{}, false, normalize(err)
		}
		latest.CheckedAt = now
		return latest, false, nil
	}
	if err != nil && !errors.Is(err, ErrNotFound) {
		return PriceSnapshot{}, false, err
	}

	now := time.Now().UTC()
	runID, err := createPriceSnapshotRun(ctx, tx, sourceID, rows, now)
	if err != nil {
		return PriceSnapshot{}, false, err
	}
	id := uuid.NewString()
	var run any
	if runID != nil {
		run = *runID
	}
	var snapshot PriceSnapshot
	snapshot, err = scanPriceSnapshot(tx.QueryRow(ctx, `
insert into price_snapshots(id,source_id,content_hash,fetched_at,checked_at,payload,run_id)
values($1,$2,$3,$4,$5,$6::jsonb,$7)
returning `+priceSnapshotColumns, id, sourceID, hash, fetchedAt, now, string(payload), run))
	if err != nil {
		return PriceSnapshot{}, false, normalize(err)
	}
	a.TargetID = &snapshot.ID
	auditPayload := map[string]any{}
	_ = json.Unmarshal(a.Payload, &auditPayload)
	auditPayload["content_hash"] = hash
	auditPayload["rows"] = len(rows)
	a.Payload, _ = json.Marshal(auditPayload)
	if err = writeAudit(ctx, tx, a); err != nil {
		return PriceSnapshot{}, false, err
	}
	prunedRows, err := tx.Query(ctx, `
delete from price_snapshots
where source_id=$1 and id not in (
  select id from price_snapshots where source_id=$1 order by fetched_at desc, created_at desc limit 3
)
returning id::text`, sourceID)
	if err != nil {
		return PriceSnapshot{}, false, normalize(err)
	}
	pruned := []string{}
	for prunedRows.Next() {
		var id string
		if err = prunedRows.Scan(&id); err != nil {
			prunedRows.Close()
			return PriceSnapshot{}, false, normalize(err)
		}
		pruned = append(pruned, id)
	}
	if err = prunedRows.Err(); err != nil {
		prunedRows.Close()
		return PriceSnapshot{}, false, normalize(err)
	}
	prunedRows.Close()
	if len(pruned) > 0 {
		prunePayload, _ := json.Marshal(map[string]any{"snapshot_ids": pruned})
		if err = writeAudit(ctx, tx, Audit{
			Actor: a.Actor, Action: "price.snapshot.prune", TargetType: "price_snapshot",
			Payload: prunePayload,
		}); err != nil {
			return PriceSnapshot{}, false, err
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return PriceSnapshot{}, false, normalize(err)
	}
	return snapshot, true, nil
}

// createPriceSnapshotRun builds a ready quote run for the mapped global ledger
// scopes whose current price differs from the snapshot. A candidate is a ledger
// scope, never a model: a shared ledger appears once, and a scope without an
// explicit (source_id, source_model_id) mapping is not a candidate. It returns
// nil when no scope needs approval.
func createPriceSnapshotRun(ctx context.Context, tx pgx.Tx, sourceID string, rows []PriceSnapshotRow, now time.Time) (*string, error) {
	bySource := make(map[string]PriceSnapshotRow, len(rows))
	for _, row := range rows {
		bySource[row.SourceModelID] = row
	}
	query := `
select distinct on (l.id)
       l.id::text,sm.source_id,m.source_model_id,
       (select count(*)
          from model_price_ledger_bindings b
          join models mo on mo.model_id=b.model_id and mo.archived_at is null
         where b.ledger_id=l.id and b.released_at is null) as bound_models,
       t.current_version,r.id::text,coalesce(r.locked,false),coalesce(r.created_at,l.updated_at),
       r.input_usd_per_mtok::float8,r.cached_input_usd_per_mtok::float8,r.cache_write_usd_per_mtok::float8,
       r.audio_input_usd_per_mtok::float8,r.audio_output_usd_per_mtok::float8,r.reasoning_usd_per_mtok::float8,
       r.output_usd_per_mtok::float8,r.image_input_usd_per_mtok::float8,r.cached_image_input_usd_per_mtok::float8,
       r.image_output_usd_per_mtok::float8,r.tiers::text
from price_source_sync_marks sm
join price_ledger_source_mappings m
  on m.source_id=sm.source_id and m.source_model_id=sm.source_model_id and m.upstream_id is null
join price_ledgers l on l.id=m.ledger_id and l.archived_at is null and not l.locked
left join price_timelines t on t.ledger_id=l.id and t.upstream_id is null
left join price_timeline_segments s on s.timeline_id=t.id and s.version=t.current_version
  and s.valid_from <= now() and (s.valid_to is null or s.valid_to > now())
left join price_revisions r on r.id=s.price_revision_id
where sm.source_id='builtin'
  and exists (
    select 1 from model_price_ledger_bindings b
    join models mo on mo.model_id=b.model_id and mo.archived_at is null
    where b.ledger_id=l.id and b.released_at is null)
order by l.id,m.source_model_id`
	rowsDB, err := tx.Query(ctx, query)
	if err != nil {
		return nil, normalize(err)
	}
	defer rowsDB.Close()
	quotes := []PriceQuote{}
	for rowsDB.Next() {
		var ledgerID, sourceIDValue, sourceModelID string
		var input, cached, write, audioIn, audioOut, reasoning, output, imageIn, cachedImageIn, imageOut *float64
		var revision, tiers *string
		var boundModels int
		var updated time.Time
		var timelineVersion *int64
		var revisionLocked bool
		if err = rowsDB.Scan(&ledgerID, &sourceIDValue, &sourceModelID, &boundModels, &timelineVersion, &revision, &revisionLocked, &updated,
			&input, &cached, &write, &audioIn, &audioOut, &reasoning, &output, &imageIn, &cachedImageIn, &imageOut, &tiers); err != nil {
			return nil, normalize(err)
		}
		row, ok := bySource[sourceModelID]
		if !ok {
			continue
		}
		current := Billing{}
		if revision != nil {
			current = Billing{
				Input: input, Cached: cached, CacheWrite: write,
				AudioIn: audioIn, AudioOut: audioOut, Reasoning: reasoning, Output: output,
				ImageIn: imageIn, CachedImageIn: cachedImageIn, ImageOut: imageOut,
				Tiers: catalogTiers(sourceTiers(*tiers)),
			}
		}
		proposed := mergePreservingBilling(current, row.billing())
		if sameBilling(current, proposed) {
			continue
		}
		quoteID := uuid.NewString()
		status := pricesource.StatusSafe
		if revisionLocked {
			// A revision-level lock still needs explicit confirmation; do not
			// present it as a safe batch candidate.
			status = pricesource.StatusConflict
		}
		quote := PriceQuote{
			ID:                  quoteID,
			LedgerID:            ledgerID,
			UpstreamID:          nil,
			SourceID:            sourceIDValue,
			SourceModelID:       &sourceModelID,
			MatchMethod:         pricesource.MatchExplicit,
			Status:              status,
			Locked:              revisionLocked,
			BoundModelCount:     boundModels,
			BasePriceRevisionID: revision,
			BaseTimelineVersion: timelineVersion,
			BaseUpdatedAt:       &updated,
			Current:             &current,
			Proposed:            &proposed,
		}
		quotes = append(quotes, quote)
	}
	if err = rowsDB.Err(); err != nil {
		return nil, normalize(err)
	}
	if len(quotes) == 0 {
		return nil, nil
	}
	raw, err := json.Marshal(quotes)
	if err != nil {
		return nil, err
	}
	runID := uuid.NewString()
	if _, err = tx.Exec(ctx, `
insert into price_sync_runs(id,source_id,state,fetched_at,quotes)
values($1,$2,'ready',$3,$4::jsonb)`, runID, sourceID, now, string(raw)); err != nil {
		return nil, normalize(err)
	}
	if err = insertQuoteTargets(ctx, tx, runID, quotes); err != nil {
		return nil, err
	}
	return &runID, nil
}

// PriceSnapshotUpdates returns the candidate run attached to one snapshot.
func (s *Store) PriceSnapshotUpdates(ctx context.Context, snapshotID string) (PriceSyncRun, error) {
	if _, err := uuid.Parse(snapshotID); err != nil {
		return PriceSyncRun{}, ErrNotFound
	}
	var runID *string
	if err := s.Pool.QueryRow(ctx, "select run_id::text from price_snapshots where id=$1", snapshotID).Scan(&runID); err != nil {
		return PriceSyncRun{}, normalize(err)
	}
	if runID == nil {
		return PriceSyncRun{}, ErrQuoteNotApplicable
	}
	return s.PriceSyncRun(ctx, *runID)
}

// ApplyPriceSnapshot applies selected candidates and marks the snapshot
// reviewed in the same transaction.
func (s *Store) ApplyPriceSnapshot(ctx context.Context, snapshotID string, in PriceSyncApplyInput, a Audit) (PriceSyncRun, error) {
	if _, err := uuid.Parse(snapshotID); err != nil {
		return PriceSyncRun{}, ErrNotFound
	}
	if a.Action == "" {
		a.Action = "price.snapshot.apply"
	}
	if a.TargetType == "" {
		a.TargetType = "price_snapshot"
	}
	a.TargetID = &snapshotID
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return PriceSyncRun{}, err
	}
	defer tx.Rollback(ctx)
	var runID *string
	if err = tx.QueryRow(ctx, "select run_id::text from price_snapshots where id=$1 for update", snapshotID).Scan(&runID); err != nil {
		return PriceSyncRun{}, normalize(err)
	}
	if runID == nil {
		return PriceSyncRun{}, ErrQuoteNotApplicable
	}
	run, applied, err := applyPriceRun(ctx, tx, *runID, in)
	if err != nil {
		a.Payload = priceAuditPayload(map[string]any{
			"snapshot_id": snapshotID, "run_id": *runID, "quote_ids": in.QuoteIDs,
			"reviewed_quote_ids": in.ReviewedQuoteIDs, "force_locked": in.ForceLocked,
			"outcome": "rejected", "code": rejectionCode(err),
		})
		_ = s.RecordAudit(ctx, a)
		return PriceSyncRun{}, err
	}
	if _, err = tx.Exec(ctx, "update price_snapshots set dismissed_at=now() where id=$1", snapshotID); err != nil {
		return PriceSyncRun{}, normalize(err)
	}
	a.Payload = priceAuditPayload(map[string]any{
		"snapshot_id": snapshotID, "run_id": *runID, "quote_ids": in.QuoteIDs,
		"reviewed_quote_ids": in.ReviewedQuoteIDs, "force_locked": in.ForceLocked,
		"outcome": "applied", "price_revision_ids": applied,
	})
	if err = writeAudit(ctx, tx, a); err != nil {
		return PriceSyncRun{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return PriceSyncRun{}, err
	}
	return run, nil
}

// DismissPriceSnapshot marks the reminder reviewed without changing prices.
func (s *Store) DismissPriceSnapshot(ctx context.Context, snapshotID string, a Audit) error {
	if _, err := uuid.Parse(snapshotID); err != nil {
		return ErrNotFound
	}
	if a.Action == "" {
		a.Action = "price.snapshot.dismiss"
	}
	if a.TargetType == "" {
		a.TargetType = "price_snapshot"
	}
	a.TargetID = &snapshotID
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "update price_snapshots set dismissed_at=now() where id=$1", snapshotID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return nil
	})
}

// SetPriceSnapshotTaskEnabled mirrors the feature switch onto the scheduled
// task row and recomputes its next run in the business timezone.
func (s *Store) SetPriceSnapshotTaskEnabled(ctx context.Context, enabled bool, defaultTimezone string, a Audit) error {
	if a.Action == "" {
		a.Action = "scheduled_task.enable"
	}
	if a.TargetType == "" {
		a.TargetType = "scheduled_task"
	}
	a.TargetID = new(PriceSnapshotTaskKey)
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		var cron string
		if err := tx.QueryRow(ctx, "select cron_expression from scheduled_tasks where key=$1 for update", PriceSnapshotTaskKey).Scan(&cron); err != nil {
			return err
		}
		zone := defaultTimezone
		if zone == "" {
			zone = "UTC"
		}
		var stored string
		switch err := tx.QueryRow(ctx, `select value #>> '{}' from system_state where key=$1`, businesstime.Key).Scan(&stored); {
		case err == nil:
			zone = stored
		case !errors.Is(err, pgx.ErrNoRows):
			return err
		}
		loc, err := time.LoadLocation(zone)
		if err != nil {
			return err
		}
		parsed, err := schedule.Parse(cron)
		if err != nil {
			return err
		}
		var next *time.Time
		if enabled {
			value := parsed.Next(time.Now(), loc)
			if value.IsZero() {
				return schedule.ErrInvalidCron
			}
			next = &value
		}
		_, err = tx.Exec(ctx, `
update scheduled_tasks set enabled=$2,next_run_at=$3,updated_at=now()
where key=$1`, PriceSnapshotTaskKey, enabled, next)
		return err
	})
}
