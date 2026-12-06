package store

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
)

// AffinityRequestPage is one keyset page of a conversation's recorded requests
// plus the cursor that resumes the read after the last returned row. Records is
// never nil, so an empty conversation serializes as an empty array; NextCursor
// is empty on the last page.
type AffinityRequestPage struct {
	Records    []RequestSummary
	NextCursor string
}

// The conversation detail page reads the newest records first. The page size is
// bounded here so no caller can ask for an unbounded conversation history, and
// an absent limit reads as the default instead of as "no rows".
const (
	defaultAffinityRecordLimit = 50
	maxAffinityRecordLimit     = 100
)

func affinityRecordLimit(limit int) int {
	if limit < 1 {
		return defaultAffinityRecordLimit
	}
	if limit > maxAffinityRecordLimit {
		return maxAffinityRecordLimit
	}
	return limit
}

// AffinityRequestCursor encodes the keyset position of one page. The timestamp
// alone cannot order two events of one conversation that share occurred_at, so
// the event id travels with it and the comparison stays exact at a boundary
// inside one timestamp.
func affinityRequestCursor(last RequestSummary) string {
	raw, _ := json.Marshal(Cursor{Time: last.OccurredAt, ID: last.EventID})
	return base64.RawURLEncoding.EncodeToString(raw)
}

// decodeAffinityRequestCursor decodes an opaque page cursor. A cursor this
// endpoint never minted is a client error on `cursor`; the httpapi layer turns
// the field error into 422.
func decodeAffinityRequestCursor(raw string) (*Cursor, error) {
	if raw == "" {
		return nil, nil
	}
	// The encoded shape is a short JSON object; anything longer was not minted
	// here and is refused before it is decoded.
	if len(raw) > 512 {
		return nil, invalidAffinityRequestCursor()
	}
	b, e := base64.RawURLEncoding.DecodeString(raw)
	if e != nil {
		return nil, invalidAffinityRequestCursor()
	}
	var c Cursor
	if e = json.Unmarshal(b, &c); e != nil {
		return nil, invalidAffinityRequestCursor()
	}
	if c.Time.IsZero() || !usage.CanonicalUUID(c.ID, false) {
		return nil, invalidAffinityRequestCursor()
	}
	return &c, nil
}

func invalidAffinityRequestCursor() error {
	return &FieldError{Path: "cursor", Reason: "must be a cursor returned by this endpoint"}
}

// AffinityRequests returns the recorded requests of one conversation, newest
// first, as one keyset page. The affinity key addresses the conversation, so an
// existing key with no recorded requests is a valid empty page; only an unknown
// downstream key id is ErrNotFound. Rows carry the same shape as UsageRequests
// and never a request or response body.
func (s *Store) AffinityRequests(ctx context.Context, downstreamID, prompt, cursor string, limit int) (AffinityRequestPage, error) {
	key, e := affinityPair(downstreamID, prompt)
	if e != nil {
		return AffinityRequestPage{}, e
	}
	position, e := decodeAffinityRequestCursor(cursor)
	if e != nil {
		return AffinityRequestPage{}, e
	}
	limit = affinityRecordLimit(limit)
	var before *time.Time
	var beforeID *string
	if position != nil {
		before, beforeID = &position.Time, &position.ID
	}
	// One row beyond the page decides whether a following page exists and is
	// never returned. The tie-break on event_id must be on both sides of the
	// comparison: `(occurred_at, event_id) < (cursor_occurred_at, cursor_id)`
	// resumes exactly after the last row of the previous page, so two events
	// sharing occurred_at appear once each across the page boundary.
	rows, e := s.Pool.Query(ctx, `select `+requestColumns+` `+requestFrom+`
 where u.downstream_key_id=$1 and u.prompt_cache_key=$2
 and ($3::timestamptz is null or (u.occurred_at,u.event_id)<($3,$4::uuid))
 order by u.occurred_at desc,u.event_id desc limit $5`, key.DownstreamKeyID, key.PromptCacheKey, before, beforeID, limit+1)
	if e != nil {
		return AffinityRequestPage{}, e
	}
	records, e := pgx.CollectRows(rows, func(row pgx.CollectableRow) (RequestSummary, error) {
		var v RequestSummary
		err := row.Scan(v.fields()...)
		v.OccurredAt = v.OccurredAt.UTC()
		return v, err
	})
	if e != nil {
		return AffinityRequestPage{}, e
	}
	page := AffinityRequestPage{Records: records}
	if len(records) > limit {
		page.Records = records[:limit]
		page.NextCursor = affinityRequestCursor(records[limit-1])
	}
	if len(page.Records) == 0 {
		// An empty page has two causes: the conversation has no records yet, or
		// the downstream key does not exist. They are told apart here, and only
		// the second one is a 404, so a never-observed conversation is a valid
		// empty page rather than a missing resource.
		var exists bool
		if e := s.Pool.QueryRow(ctx, `select exists(select 1 from downstream_api_keys where id=$1)`, key.DownstreamKeyID).Scan(&exists); e != nil {
			return AffinityRequestPage{}, e
		}
		if !exists {
			return AffinityRequestPage{}, ErrNotFound
		}
	}
	return page, nil
}
