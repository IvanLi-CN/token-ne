package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/jackc/pgx/v5"
)

// routeRow carries the decision snapshot that belongs beside, not inside, the
// terminal usage event.
type routeRow struct {
	TerminalEventID string          `json:"terminal_event_id"`
	RequestID       string          `json:"request_id"`
	OccurredAt      time.Time       `json:"occurred_at"`
	Resolution      json.RawMessage `json:"resolution"`
	Affinity        json.RawMessage `json:"affinity"`
	Candidates      json.RawMessage `json:"candidates"`
	Excluded        json.RawMessage `json:"excluded"`
	Truncated       bool            `json:"truncated"`
}

const routesInsert = `
insert into request_routes (terminal_event_id, request_id, occurred_at, resolution, affinity, candidates, excluded, truncated)
select r.terminal_event_id, r.request_id, r.occurred_at, r.resolution, r.affinity, r.candidates, r.excluded, r.truncated
from jsonb_to_recordset($1::jsonb) as r (
 terminal_event_id uuid, request_id text, occurred_at timestamptz,
 resolution jsonb, affinity jsonb, candidates jsonb, excluded jsonb, truncated boolean
)
on conflict (terminal_event_id) do nothing`

// insertRouteRows writes one snapshot per inserted terminal event. The caller
// owns the transaction, so a failed insert rolls the usage row back too.
func insertRouteRows(ctx context.Context, tx pgx.Tx, events []usage.AcceptedEvent) error {
	rows := make([]routeRow, 0, len(events))
	for _, event := range events {
		if event.Route == nil {
			continue
		}
		resolution := event.Route.Resolution
		if len(resolution) == 0 {
			var err error
			resolution, err = json.Marshal(map[string]string{
				"requested_model": event.Route.RequestedModel,
				"resolved_model":  event.Route.ResolvedModel,
			})
			if err != nil {
				return err
			}
		}
		candidates := event.Route.Candidates
		if candidates == nil {
			candidates = []usage.RouteCandidate{}
		}
		candidateJSON, err := json.Marshal(candidates)
		if err != nil {
			return err
		}
		excluded := event.Route.Excluded
		if excluded == nil {
			excluded = []usage.RouteExcluded{}
		}
		excludedJSON, err := json.Marshal(excluded)
		if err != nil {
			return err
		}
		rows = append(rows, routeRow{
			TerminalEventID: event.EventID,
			RequestID:       event.RequestID,
			OccurredAt:      event.OccurredAt,
			Resolution:      resolution,
			Affinity:        event.Route.Affinity,
			Candidates:      candidateJSON,
			Excluded:        excludedJSON,
			Truncated:       event.Route.Truncated,
		})
	}
	if len(rows) == 0 {
		return nil
	}
	data, err := json.Marshal(rows)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, routesInsert, data)
	return err
}
