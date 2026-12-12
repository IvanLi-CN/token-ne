package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/cost"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var (
	ErrCorrectionNoOp          = errors.New("model attribution correction has no effect")
	ErrCorrectionAlreadyUndone = errors.New("model attribution correction is already undone")
)

// CorrectionConflictError lists events whose current model no longer matches
// the batch's new model. Undo is all-or-nothing.
type CorrectionConflictError struct {
	EventIDs []string
}

func (e *CorrectionConflictError) Error() string {
	return "model attribution correction conflicts with a later correction"
}

// CorrectionEventPrunedError lists events that were removed by usage retention
// before the batch could be undone.
type CorrectionEventPrunedError struct {
	EventIDs []string
}

func (e *CorrectionEventPrunedError) Error() string {
	return "model attribution correction references pruned usage events"
}

// ModelAttributionCorrectionItem is one event's before/after snapshot inside a
// correction batch. Costs are decimal strings or null.
type ModelAttributionCorrectionItem struct {
	EventID       string  `json:"event_id"`
	OldModel      *string `json:"old_model"`
	NewModel      string  `json:"new_model"`
	OldCost       *string `json:"old_cost"`
	OldRevisionID *string `json:"old_revision_id"`
	NewCost       *string `json:"new_cost"`
	NewRevisionID *string `json:"new_revision_id"`
}

// ModelAttributionCorrection is one audited batch. Items are omitted from list
// responses and included in detail responses.
type ModelAttributionCorrection struct {
	ID            string                           `json:"id"`
	Actor         string                           `json:"actor"`
	Reason        string                           `json:"reason"`
	TargetModel   string                           `json:"target_model"`
	Status        string                           `json:"status"`
	EventCount    int                              `json:"event_count"`
	RecalcBatchID *string                          `json:"recalc_batch_id,omitempty"`
	Selected      int                              `json:"selected,omitempty"`
	NoOp          int                              `json:"no_op,omitempty"`
	UnknownCost   int                              `json:"unknown_cost,omitempty"`
	Items         []ModelAttributionCorrectionItem `json:"items,omitempty"`
	CreatedAt     time.Time                        `json:"created_at"`
	UndoneAt      *time.Time                       `json:"undone_at,omitempty"`
	UndoneBy      *string                          `json:"undone_by,omitempty"`
}

// ModelAttributionCorrectionTarget describes the selected system model.
type ModelAttributionCorrectionTarget struct {
	ModelID string `json:"model_id"`
	Enabled bool   `json:"enabled"`
}

// ModelAttributionCorrectionPreview is a no-write summary of an apply request.
type ModelAttributionCorrectionPreview struct {
	Selected    int                              `json:"selected"`
	Updated     int                              `json:"updated"`
	NoOp        int                              `json:"no_op"`
	UnknownCost int                              `json:"unknown_cost"`
	TargetModel ModelAttributionCorrectionTarget `json:"target_model"`
}

// ModelAttributionCorrectionFilter selects correction batches for the list
// surface. To is exclusive.
type ModelAttributionCorrectionFilter struct {
	Status *string
	Actor  *string
	From   *time.Time
	To     *time.Time
	Limit  int
	Cursor *Cursor
}

type correctionQueryer interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}

type correctionEvent struct {
	recalcEvent
	RequestedModel *string
	ResolvedModel  *string
	Source         string
}

const correctionEventColumns = `event_id::text,occurred_at,upstream_id::text,requested_model,resolved_model,source,
cost_usd::text,price_revision_id::text,
text_input_tokens,text_output_tokens,input_tokens,cached_input_tokens,cache_write_tokens,
audio_input_tokens,audio_output_tokens,output_tokens,image_input_tokens,cached_image_input_tokens,image_output_tokens,reasoning_tokens`

const correctionColumns = `id::text,actor,reason,target_model,status,event_count,recalc_batch_id::text,created_at,undone_at,undone_by::text`

func scanCorrection(row pgx.Row) (ModelAttributionCorrection, error) {
	var v ModelAttributionCorrection
	err := row.Scan(&v.ID, &v.Actor, &v.Reason, &v.TargetModel, &v.Status, &v.EventCount, &v.RecalcBatchID, &v.CreatedAt, &v.UndoneAt, &v.UndoneBy)
	return v, normalize(err)
}

func scanCorrectionDetail(row pgx.Row) (ModelAttributionCorrection, error) {
	var v ModelAttributionCorrection
	var raw []byte
	err := row.Scan(&v.ID, &v.Actor, &v.Reason, &v.TargetModel, &v.Status, &v.EventCount, &v.RecalcBatchID, &v.CreatedAt, &v.UndoneAt, &v.UndoneBy, &raw)
	if err != nil {
		return v, normalize(err)
	}
	if err := json.Unmarshal(raw, &v.Items); err != nil {
		return v, err
	}
	return v, nil
}

func correctionTarget(ctx context.Context, q correctionQueryer, modelID string) (ModelAttributionCorrectionTarget, error) {
	var enabled bool
	err := q.QueryRow(ctx, "select enabled from models where model_id=$1", modelID).Scan(&enabled)
	if errors.Is(err, pgx.ErrNoRows) {
		return ModelAttributionCorrectionTarget{}, &FieldError{Path: "model_id", Reason: "model does not exist", Kind: ErrReference}
	}
	if err != nil {
		return ModelAttributionCorrectionTarget{}, normalize(err)
	}
	return ModelAttributionCorrectionTarget{ModelID: modelID, Enabled: enabled}, nil
}

func loadCorrectionEvents(ctx context.Context, q correctionQueryer, ids []string, lock bool) ([]correctionEvent, []string, error) {
	query := "select " + correctionEventColumns + " from usage_events where event_id=any($1::text[]::uuid[])"
	if lock {
		query += " order by event_id for update"
	} else {
		query += " order by event_id"
	}
	rows, err := q.Query(ctx, query, ids)
	if err != nil {
		return nil, nil, normalize(err)
	}
	defer rows.Close()
	found := make(map[string]bool, len(ids))
	out := make([]correctionEvent, 0, len(ids))
	for rows.Next() {
		var e correctionEvent
		if err := rows.Scan(&e.ID, &e.OccurredAt, &e.UpstreamID, &e.RequestedModel, &e.ResolvedModel, &e.Source,
			&e.Cost, &e.PriceRevisionID,
			&e.TextInput, &e.TextOutput, &e.Input, &e.Cached, &e.CacheWrite,
			&e.AudioIn, &e.AudioOut, &e.Output, &e.ImageIn, &e.CachedImageIn, &e.ImageOut, &e.Reasoning); err != nil {
			return nil, nil, normalize(err)
		}
		found[e.ID] = true
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, normalize(err)
	}
	missing := make([]string, 0)
	for _, id := range ids {
		if !found[id] {
			missing = append(missing, id)
		}
	}
	return out, missing, nil
}

func loadCorrectionPrices(ctx context.Context, q correctionQueryer, models []string) (priceSnapshot, error) {
	unique := make([]string, 0, len(models))
	seen := map[string]bool{}
	for _, model := range models {
		if model != "" && !seen[model] {
			seen[model] = true
			unique = append(unique, model)
		}
	}
	if len(unique) == 0 {
		return priceSnapshot{}, nil
	}
	var raw []byte
	if err := q.QueryRow(ctx, usagePriceQuery, unique).Scan(&raw); err != nil {
		return priceSnapshot{}, normalize(err)
	}
	out := priceSnapshot{}
	if err := json.Unmarshal(raw, &out); err != nil {
		return priceSnapshot{}, err
	}
	return out, nil
}

// correctionCost prices one corrected event under the ledger that was in
// effect at its instant, so a correction never borrows the model's current
// ledger. An unresolvable instant stays unknown.
func correctionCost(snapshot priceSnapshot, modelID string, e correctionEvent) (*string, *string, bool, error) {
	if modelID == "" {
		return nil, nil, true, nil
	}
	ledger, resolved := snapshot.ledgerAt(modelID, e.OccurredAt)
	if !resolved {
		return nil, nil, true, nil
	}
	effective, covered := ledger.effectiveAt(e.OccurredAt, e.UpstreamID)
	if !covered {
		return nil, nil, true, nil
	}
	priced, ok := cost.Calculate(effective.Prices(), effective.Tiers, e.usage())
	if !ok && e.Input != nil && e.TextInput != nil && e.Output != nil && e.TextOutput != nil {
		return nil, nil, false, fmt.Errorf("calculated cost exceeds storage range")
	}
	revision := effective.RevisionID
	if priced == nil {
		return nil, revision, true, nil
	}
	return priced, revision, false, nil
}

func (s *Store) correctionTx(ctx context.Context, f func(pgx.Tx) error) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := f(tx); err != nil {
		return normalize(err)
	}
	return tx.Commit(ctx)
}

// PreviewModelAttributionCorrection validates and summarizes an apply without
// writing anything.
func (s *Store) PreviewModelAttributionCorrection(ctx context.Context, eventIDs []string, targetModel string) (ModelAttributionCorrectionPreview, error) {
	target, err := correctionTarget(ctx, s.Pool, targetModel)
	if err != nil {
		return ModelAttributionCorrectionPreview{}, err
	}
	events, missing, err := loadCorrectionEvents(ctx, s.Pool, eventIDs, false)
	if err != nil {
		return ModelAttributionCorrectionPreview{}, err
	}
	if len(missing) != 0 {
		return ModelAttributionCorrectionPreview{}, &FieldError{Path: "event_ids", Reason: "one or more event IDs do not exist", Kind: ErrReference}
	}
	prices, err := loadCorrectionPrices(ctx, s.Pool, []string{targetModel})
	if err != nil {
		return ModelAttributionCorrectionPreview{}, err
	}
	out := ModelAttributionCorrectionPreview{Selected: len(events), TargetModel: target}
	for _, e := range events {
		if e.Source != "gateway" {
			return ModelAttributionCorrectionPreview{}, &FieldError{Path: "event_ids", Reason: "only gateway events can be corrected", Kind: ErrReference}
		}
		if e.ResolvedModel != nil && *e.ResolvedModel == targetModel {
			out.NoOp++
			continue
		}
		_, _, unknown, err := correctionCost(prices, targetModel, e)
		if err != nil {
			return ModelAttributionCorrectionPreview{}, err
		}
		out.Updated++
		if unknown {
			out.UnknownCost++
		}
	}
	return out, nil
}

// ApplyModelAttributionCorrection rewrites the selected gateway events in one
// transaction and records one JSONB audit batch.
func (s *Store) ApplyModelAttributionCorrection(ctx context.Context, a Audit, eventIDs []string, targetModel, reason string) (ModelAttributionCorrection, error) {
	batchID := uuid.NewString()
	var out ModelAttributionCorrection
	err := s.correctionTx(ctx, func(tx pgx.Tx) error {
		target, err := correctionTarget(ctx, tx, targetModel)
		if err != nil {
			return err
		}
		correctedHours := make([]time.Time, 0, len(eventIDs))
		events, missing, err := loadCorrectionEvents(ctx, tx, eventIDs, true)
		if err != nil {
			return err
		}
		if len(missing) != 0 {
			return &FieldError{Path: "event_ids", Reason: "one or more event IDs do not exist", Kind: ErrReference}
		}
		prices, err := loadCorrectionPrices(ctx, tx, []string{targetModel})
		if err != nil {
			return err
		}
		items := make([]ModelAttributionCorrectionItem, 0, len(events))
		noOp, unknown := 0, 0
		var from, to time.Time
		for _, e := range events {
			if e.Source != "gateway" {
				return &FieldError{Path: "event_ids", Reason: "only gateway events can be corrected", Kind: ErrReference}
			}
			if e.ResolvedModel != nil && *e.ResolvedModel == targetModel {
				noOp++
				continue
			}
			_, _, isUnknown, err := correctionCost(prices, targetModel, e)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `update usage_events
set resolved_model=$2
where event_id=$1 and source='gateway'`, e.ID, targetModel); err != nil {
				return normalize(err)
			}
			correctedHours = append(correctedHours, e.OccurredAt)
			items = append(items, ModelAttributionCorrectionItem{
				EventID: e.ID, OldModel: e.ResolvedModel, NewModel: targetModel,
				OldCost: e.Cost, OldRevisionID: e.PriceRevisionID,
			})
			if from.IsZero() || e.OccurredAt.Before(from) {
				from = e.OccurredAt
			}
			if to.IsZero() || e.OccurredAt.After(to) {
				to = e.OccurredAt
			}
			if isUnknown {
				unknown++
			}
		}
		if len(items) == 0 {
			return ErrCorrectionNoOp
		}
		raw, err := json.Marshal(items)
		if err != nil {
			return err
		}
		recalcBatchID := uuid.NewString()
		recalcTo := to.Add(time.Microsecond)
		if _, err := enqueuePricingRecalc(ctx, tx, recalcBatchID, a.Actor, "correction", []string{targetModel}, false, &from, &recalcTo, false); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `insert into usage_model_attribution_corrections
(id,actor,reason,target_model,status,event_count,items,recalc_batch_id) values($1,$2,$3,$4,'applied',$5,$6::jsonb,$7)`,
			batchID, a.Actor, reason, targetModel, len(items), raw, recalcBatchID); err != nil {
			return normalize(err)
		}
		out = ModelAttributionCorrection{
			ID: batchID, Actor: a.Actor, Reason: reason, TargetModel: targetModel,
			Status: "applied", EventCount: len(items), Selected: len(events),
			NoOp: noOp, UnknownCost: unknown, Items: items, RecalcBatchID: &recalcBatchID,
		}
		payload, _ := json.Marshal(map[string]any{
			"target_model": targetModel, "event_count": len(items), "no_op": noOp,
			"unknown_cost": unknown, "target_enabled": target.Enabled, "recalc_batch_id": recalcBatchID,
		})
		audit := a
		audit.TargetID = &batchID
		audit.Payload = payload
		// The corrected hours keep their old bucket until re-aggregated, and the
		// bucket outlives the raw rows, so the mark must land in this commit.
		if err := markRollupHoursDirty(ctx, tx, rollupHoursOf(correctedHours)); err != nil {
			return normalize(err)
		}
		return writeAudit(ctx, tx, audit)
	})
	return out, err
}

// ModelAttributionCorrections lists batch summaries without items.
func (s *Store) ModelAttributionCorrections(ctx context.Context, f ModelAttributionCorrectionFilter) ([]ModelAttributionCorrection, error) {
	limit := f.Limit
	if limit <= 0 {
		limit = 50
	}
	var cursorAt *time.Time
	var cursorID *string
	if f.Cursor != nil {
		cursorAt, cursorID = &f.Cursor.Time, &f.Cursor.ID
	}
	rows, err := s.Pool.Query(ctx, `select `+correctionColumns+`
from usage_model_attribution_corrections
where ($1::text is null or status=$1)
  and ($2::text is null or actor=$2)
  and ($3::timestamptz is null or created_at >= $3)
  and ($4::timestamptz is null or created_at < $4)
  and ($5::timestamptz is null or (created_at,id) < ($5,$6::uuid))
order by created_at desc,id desc limit $7`,
		f.Status, f.Actor, f.From, f.To, cursorAt, cursorID, limit)
	if err != nil {
		return nil, normalize(err)
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (ModelAttributionCorrection, error) {
		return scanCorrection(row)
	})
}

// ModelAttributionCorrection reads one batch including its items.
func (s *Store) ModelAttributionCorrection(ctx context.Context, id string) (ModelAttributionCorrection, error) {
	return scanCorrectionDetail(s.Pool.QueryRow(ctx, "select "+correctionColumns+",items::text from usage_model_attribution_corrections where id=$1", id))
}

// UndoModelAttributionCorrection restores every item's old model and queues
// asynchronous cost recalculation for the restored models.
//
//nolint:gocognit // one transaction must keep the batch lock, conflict checks, deleted-model handling and enqueue together.
func (s *Store) UndoModelAttributionCorrection(ctx context.Context, id, actorID string, a Audit) (ModelAttributionCorrection, error) {
	var out ModelAttributionCorrection
	err := s.correctionTx(ctx, func(tx pgx.Tx) error {
		batch, err := scanCorrectionDetail(tx.QueryRow(ctx, "select "+correctionColumns+",items::text from usage_model_attribution_corrections where id=$1 for update", id))
		if errors.Is(err, ErrNotFound) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if batch.Status == "undone" {
			return ErrCorrectionAlreadyUndone
		}
		correctedHours := make([]time.Time, 0, len(batch.Items))
		ids := make([]string, 0, len(batch.Items))
		for _, item := range batch.Items {
			ids = append(ids, item.EventID)
		}
		events, missing, err := loadCorrectionEvents(ctx, tx, ids, true)
		if err != nil {
			return err
		}
		if len(missing) != 0 {
			return &CorrectionEventPrunedError{EventIDs: missing}
		}
		byID := make(map[string]correctionEvent, len(events))
		for _, e := range events {
			if e.Source != "gateway" {
				return &CorrectionEventPrunedError{EventIDs: []string{e.ID}}
			}
			byID[e.ID] = e
		}
		conflicts := make([]string, 0)
		for _, item := range batch.Items {
			e, ok := byID[item.EventID]
			if !ok {
				return &CorrectionEventPrunedError{EventIDs: []string{item.EventID}}
			}
			if !sameOptionalString(e.ResolvedModel, &item.NewModel) {
				conflicts = append(conflicts, item.EventID)
			}
		}
		if len(conflicts) != 0 {
			return &CorrectionConflictError{EventIDs: conflicts}
		}
		models := make([]string, 0, len(batch.Items))
		modelSeen := map[string]bool{}
		for _, item := range batch.Items {
			restore := item.OldModel
			if restore == nil {
				restore = byID[item.EventID].RequestedModel
			}
			if restore != nil && !modelSeen[*restore] {
				modelSeen[*restore] = true
				models = append(models, *restore)
			}
		}
		existing := map[string]bool{}
		if len(models) > 0 {
			rows, err := tx.Query(ctx, `select model_id from models where model_id=any($1::text[])`, models)
			if err != nil {
				return normalize(err)
			}
			for rows.Next() {
				var id string
				if err := rows.Scan(&id); err != nil {
					rows.Close()
					return normalize(err)
				}
				existing[id] = true
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return normalize(err)
			}
		}
		recalcModels := make([]string, 0, len(models))
		for _, id := range models {
			if existing[id] {
				recalcModels = append(recalcModels, id)
			}
		}
		unknown := 0
		var from, to time.Time
		for _, item := range batch.Items {
			e := byID[item.EventID]
			restore := item.OldModel
			costModel := restore
			if costModel == nil {
				costModel = e.RequestedModel
			}
			if from.IsZero() || e.OccurredAt.Before(from) {
				from = e.OccurredAt
			}
			if to.IsZero() || e.OccurredAt.After(to) {
				to = e.OccurredAt
			}
			if costModel != nil && existing[*costModel] {
				if _, err := tx.Exec(ctx, `update usage_events set resolved_model=$2
where event_id=$1 and source='gateway'`, e.ID, restore); err != nil {
					return normalize(err)
				}
				correctedHours = append(correctedHours, e.OccurredAt)
				continue
			}
			unknown++
			if _, err := tx.Exec(ctx, `update usage_events
set resolved_model=$2,cost_usd=null,price_revision_id=null
where event_id=$1 and source='gateway'`, e.ID, restore); err != nil {
				return normalize(err)
			}
			correctedHours = append(correctedHours, e.OccurredAt)
		}
		var recalcBatchID *string
		if len(recalcModels) > 0 {
			id := uuid.NewString()
			recalcTo := to.Add(time.Microsecond)
			if _, err := enqueuePricingRecalc(ctx, tx, id, a.Actor, "correction", recalcModels, false, &from, &recalcTo, false); err != nil {
				return err
			}
			recalcBatchID = &id
		}
		var undoneBy *string
		if actorID != "" {
			undoneBy = &actorID
		}
		if _, err := tx.Exec(ctx, `update usage_model_attribution_corrections
set status='undone',undone_at=now(),undone_by=$2::uuid,recalc_batch_id=$3
where id=$1 and status='applied'`, id, undoneBy, recalcBatchID); err != nil {
			return normalize(err)
		}
		now := time.Now().UTC()
		batch.Status, batch.UndoneAt, batch.UndoneBy, batch.RecalcBatchID = "undone", &now, undoneBy, recalcBatchID
		out = batch
		payload, _ := json.Marshal(map[string]any{
			"target_model": batch.TargetModel, "event_count": len(batch.Items), "unknown_cost": unknown,
			"recalc_batch_id": recalcBatchID,
		})
		audit := a
		audit.TargetID = &id
		audit.Payload = payload
		if err := markRollupHoursDirty(ctx, tx, rollupHoursOf(correctedHours)); err != nil {
			return normalize(err)
		}
		return writeAudit(ctx, tx, audit)
	})
	return out, err
}
