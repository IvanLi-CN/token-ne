package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/jackc/pgx/v5"
)

type rejectionRow struct {
	OccurredAt      time.Time `json:"occurred_at"`
	RequestID       string    `json:"request_id"`
	DownstreamKeyID *string   `json:"downstream_key_id"`
	RequestedModel  *string   `json:"requested_model"`
	Endpoint        *string   `json:"endpoint"`
	Reason          string    `json:"reason"`
	Detail          *string   `json:"detail"`
	HTTPStatus      int       `json:"http_status"`
	Count           int       `json:"count"`
	Sampled         bool      `json:"sampled"`
}

const rejectionsInsert = `
insert into route_rejections (
 occurred_at, core_instance, request_id, downstream_key_id, requested_model,
 endpoint, reason, detail, http_status, count, sampled
)
select r.occurred_at, $2, r.request_id, r.downstream_key_id, r.requested_model,
 r.endpoint, r.reason, r.detail, r.http_status, r.count, r.sampled
from jsonb_to_recordset($1::jsonb) as r (
 occurred_at timestamptz, request_id text, downstream_key_id uuid, requested_model text,
 endpoint text, reason text, detail text, http_status int, count int, sampled boolean
)
on conflict (core_instance, request_id, occurred_at, reason) do update
set count = greatest(route_rejections.count, excluded.count),
 sampled = route_rejections.sampled or excluded.sampled`

// insertRejections writes pre-forward rejections beside, never inside, the
// terminal usage rows of the same batch.
func insertRejections(ctx context.Context, tx pgx.Tx, instance string, rejections []usage.Rejection) error {
	if len(rejections) == 0 {
		return nil
	}
	rows := buildRejectionRows(rejections)
	data, err := json.Marshal(rows)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, rejectionsInsert, data, instance)
	return err
}

func buildRejectionRows(rejections []usage.Rejection) []rejectionRow {
	rows := make([]rejectionRow, 0, len(rejections))
	seen := make(map[rejectionKey]int, len(rejections))
	for _, r := range rejections {
		key := rejectionKey{occurredAt: r.OccurredAt.UTC(), requestID: r.RequestID, reason: r.Reason}
		if index, ok := seen[key]; ok {
			// A single INSERT cannot update the same conflict target twice.
			// Merge duplicates before the upsert; the idempotency contract
			// keeps the larger count and the logical OR of sampled.
			if r.Count > rows[index].Count {
				rows[index].Count = r.Count
			}
			rows[index].Sampled = rows[index].Sampled || r.Sampled
			continue
		}
		seen[key] = len(rows)
		rows = append(rows, rejectionRow{
			OccurredAt: r.OccurredAt, RequestID: r.RequestID,
			DownstreamKeyID: r.DownstreamKeyID, RequestedModel: r.RequestedModel,
			Endpoint: r.Endpoint, Reason: r.Reason, Detail: r.Detail,
			HTTPStatus: r.HTTPStatus, Count: r.Count, Sampled: r.Sampled,
		})
	}
	return rows
}

type rejectionKey struct {
	occurredAt time.Time
	requestID  string
	reason     string
}
