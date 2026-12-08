package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

const timelineEditTolerance = 5 * time.Minute

var (
	// ErrTimelineConflict means the caller edited a timeline version that is no
	// longer current. The Web layer reloads instead of overwriting a fresh edit.
	ErrTimelineConflict = errors.New("price timeline version is stale")
	// ErrTimelineHistory means the request attempted to rewrite a segment that
	// ended before now. Only future boundaries and the open current segment may
	// change.
	ErrTimelineHistory = errors.New("price history is immutable")
	// ErrTimelineInvalid reports a structural problem with the proposed
	// segments: overlap, an empty interval, or an unsorted list.
	ErrTimelineInvalid = errors.New("invalid price timeline")
)

// TimelineSegment is one effective interval. It embeds Billing so the API can
// expose the price fields directly, and carries the immutable revision that
// produced the price.
type TimelineSegment struct {
	ID                string     `json:"id,omitempty"`
	ValidFrom         time.Time  `json:"valid_from"`
	ValidTo           *time.Time `json:"valid_to"`
	PriceRevisionID   string     `json:"price_revision_id"`
	RevisionCreatedAt time.Time  `json:"-"`
	Source            string     `json:"source,omitempty"`
	SourceID          *string    `json:"source_id,omitempty"`
	Locked            bool       `json:"locked"`
	Billing
}

// PriceTimeline is one model scope's current timeline version. Current and
// NextChange are derived from the segments at read time; PricingGap means no
// segment covers now.
type PriceTimeline struct {
	ID       string `json:"id"`
	LedgerID string `json:"ledger_id,omitempty"`
	// ModelID is empty for a ledger scope read: the timeline belongs to the
	// ledger and is shared by every model bound to it.
	ModelID        string            `json:"model_id,omitempty"`
	UpstreamID     *string           `json:"upstream_id"`
	Scope          string            `json:"scope"`
	Version        int64             `json:"version"`
	PricingVersion int64             `json:"pricing_version"`
	Segments       []TimelineSegment `json:"segments"`
	Current        *TimelineSegment  `json:"current,omitempty"`
	NextChange     *time.Time        `json:"next_change,omitempty"`
	PricingGap     bool              `json:"pricing_gap"`
}

// TimelineSegmentInput is the write shape. Existing revision IDs are never
// trusted: the server reuses a revision only when the interval and billing
// match an existing segment.
type TimelineSegmentInput struct {
	ValidFrom time.Time  `json:"valid_from"`
	ValidTo   *time.Time `json:"valid_to,omitempty"`
	Locked    bool       `json:"locked"`
	Billing
}

type timelineQueryer interface {
	QueryRow(context.Context, string, ...any) pgx.Row
	Query(context.Context, string, ...any) (pgx.Rows, error)
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}

const timelineSegmentColumns = `s.id::text,s.valid_from,s.valid_to,r.id::text,r.created_at,
r.input_usd_per_mtok::float8,r.cached_input_usd_per_mtok::float8,r.cache_write_usd_per_mtok::float8,
r.audio_input_usd_per_mtok::float8,r.audio_output_usd_per_mtok::float8,r.reasoning_usd_per_mtok::float8,
r.output_usd_per_mtok::float8,r.image_input_usd_per_mtok::float8,r.cached_image_input_usd_per_mtok::float8,
r.image_output_usd_per_mtok::float8,r.tiers::text,r.source,r.source_id,r.locked`

func scanTimelineSegment(row pgx.Row) (TimelineSegment, error) {
	var seg TimelineSegment
	var tiers string
	err := row.Scan(&seg.ID, &seg.ValidFrom, &seg.ValidTo, &seg.PriceRevisionID, &seg.RevisionCreatedAt,
		&seg.Input, &seg.Cached, &seg.CacheWrite, &seg.AudioIn, &seg.AudioOut, &seg.Reasoning, &seg.Output,
		&seg.ImageIn, &seg.CachedImageIn, &seg.ImageOut, &tiers, &seg.Source, &seg.SourceID, &seg.Locked)
	seg.Tiers = unmarshalTiers([]byte(tiers))
	return seg, normalize(err)
}

func readTimelineSegments(ctx context.Context, q timelineQueryer, timelineID string, version int64) ([]TimelineSegment, error) {
	rows, err := q.Query(ctx, `select `+timelineSegmentColumns+`
from price_timeline_segments s
join price_revisions r on r.id=s.price_revision_id
where s.timeline_id=$1 and s.version=$2
order by s.valid_from,s.id`, timelineID, version)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TimelineSegment{}
	for rows.Next() {
		seg, err := scanTimelineSegment(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, seg)
	}
	return out, rows.Err()
}

// readLedgerTimeline reads one ledger scope. Ledgers are the owning identity
// of a timeline after the shared-ledger refactor; model-scoped callers resolve
// their binding first.
func readLedgerTimeline(ctx context.Context, q timelineQueryer, ledgerID string, upstreamID *string) (PriceTimeline, error) {
	var t PriceTimeline
	var upstreamArg any
	if upstreamID != nil {
		upstreamArg = *upstreamID
	}
	err := q.QueryRow(ctx, `select t.id::text,t.ledger_id::text,t.upstream_id::text,t.scope,t.current_version,l.pricing_version
from price_timelines t join price_ledgers l on l.id=t.ledger_id
where t.ledger_id=$1 and t.upstream_id is not distinct from $2::uuid`, ledgerID, upstreamArg).
		Scan(&t.ID, &t.LedgerID, &t.UpstreamID, &t.Scope, &t.Version, &t.PricingVersion)
	if err != nil {
		return t, normalize(err)
	}
	raw, err := readTimelineSegments(ctx, q, t.ID, t.Version)
	if err != nil {
		return t, err
	}
	t.Segments = mergeTimelineSegments(raw)
	deriveTimelineWindow(&t, time.Now().UTC())
	return t, nil
}

func readTimeline(ctx context.Context, q timelineQueryer, modelID string, upstreamID *string) (PriceTimeline, error) {
	ledgerID, err := currentLedgerID(ctx, q, modelID)
	if err != nil {
		return PriceTimeline{}, err
	}
	if ledgerID == "" {
		return PriceTimeline{}, ErrNotFound
	}
	t, err := readLedgerTimeline(ctx, q, ledgerID, upstreamID)
	if err != nil {
		return t, err
	}
	t.ModelID = modelID
	return t, nil
}

// LedgerTimeline reads the current version of one ledger scope. It is the
// read path of the ledger-scoped timeline endpoints; the model-scoped
// endpoints resolve a model's current ledger first.
func (s *Store) LedgerTimeline(ctx context.Context, ledgerID string, upstreamID *string) (PriceTimeline, error) {
	return readLedgerTimeline(ctx, s.Pool, ledgerID, upstreamID)
}

// PriceTimeline reads the current version of one live model scope. Archived
// models keep their timeline for history and revive, but default price reads
// do not expose it.
func (s *Store) PriceTimeline(ctx context.Context, modelID string, upstreamID *string) (PriceTimeline, error) {
	var live bool
	if err := s.Pool.QueryRow(ctx, "select exists(select 1 from models where model_id=$1 and archived_at is null)", modelID).Scan(&live); err != nil {
		return PriceTimeline{}, normalize(err)
	}
	if !live {
		return PriceTimeline{}, ErrNotFound
	}
	return readTimeline(ctx, s.Pool, modelID, upstreamID)
}

// attachModelTimeline makes the timeline authoritative for the current price
// while leaving the compatibility pointer available to old callers.
func attachModelTimeline(ctx context.Context, q timelineQueryer, m *Model) error {
	t, err := readTimeline(ctx, q, m.ID, nil)
	if errors.Is(err, ErrNotFound) {
		m.Billing = Billing{}
		m.CurrentPrice = nil
		m.NextChange = nil
		m.PricingGap = true
		return nil
	}
	if err != nil {
		return err
	}
	attachTimeline(m, &t)
	return nil
}

func attachTimeline(m *Model, t *PriceTimeline) {
	m.TimelineVersion = t.Version
	if m.BillingState == nil {
		m.BillingState = &PriceRevisionState{}
	}
	m.BillingState.PricingVersion = t.PricingVersion
	m.BillingState.NextChangeAt = t.NextChange
	m.BillingState.SegmentCount = len(t.Segments)
	if t.Current != nil {
		m.BillingState.EffectiveFrom = &t.Current.ValidFrom
	} else {
		m.BillingState.EffectiveFrom = nil
	}
	m.CurrentPrice = t.Current
	m.NextChange = t.NextChange
	m.PricingGap = t.PricingGap
	if t.Current != nil {
		if m.BillingState != nil && m.BillingState.PriceRevisionID != "" && m.BillingState.PriceRevisionID != t.Current.PriceRevisionID &&
			m.Updated.After(t.Current.ValidFrom) && !timelineReferencesRevision(t.Segments, m.BillingState.PriceRevisionID) {
			// Legacy writer: the compatibility pointer is newer than the
			// timeline. Preserve it read-only until the next timeline write.
			m.CurrentPrice = &TimelineSegment{
				ValidFrom: m.Updated, PriceRevisionID: m.BillingState.PriceRevisionID,
				Source: m.BillingState.Source, SourceID: m.BillingState.SourceID,
				Locked: m.BillingState.Locked, Billing: m.Billing,
			}
			m.PricingGap = false
		} else {
			m.Billing = t.Current.Billing
			m.BillingState = &PriceRevisionState{
				Source:            t.Current.Source,
				SourceID:          t.Current.SourceID,
				Locked:            t.Current.Locked,
				PriceRevisionID:   t.Current.PriceRevisionID,
				RevisionCreatedAt: t.Current.RevisionCreatedAt,
				UpdatedAt:         m.Updated,
				PricingVersion:    t.PricingVersion,
				EffectiveFrom:     &t.Current.ValidFrom,
				NextChangeAt:      t.NextChange,
				SegmentCount:      len(t.Segments),
			}
		}
	} else {
		m.Billing = Billing{}
	}
}

// PriceTimelines lists every timeline, including scopes that currently have no
// price (for example an override deleted from the old compatibility row while
// its history remains).
func (s *Store) PriceTimelines(ctx context.Context) ([]PriceTimeline, error) {
	rows, err := s.Pool.Query(ctx, `select t.ledger_id::text,t.upstream_id::text
from price_timelines t order by t.ledger_id,t.upstream_id nulls first`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type key struct {
		ledger   string
		upstream *string
	}
	keys := []key{}
	for rows.Next() {
		var k key
		if err := rows.Scan(&k.ledger, &k.upstream); err != nil {
			return nil, err
		}
		keys = append(keys, k)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	out := make([]PriceTimeline, 0, len(keys))
	for _, k := range keys {
		t, err := readLedgerTimeline(ctx, s.Pool, k.ledger, k.upstream)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, nil
}

// TimelineState keeps the merged timeline for display alongside the raw
// version segments used to attribute every event to its exact revision.
type TimelineState struct {
	Timeline PriceTimeline
	Raw      []TimelineSegment
}

// ModelTimelineStates returns the global timeline and every upstream override
// for one model. The recalc worker uses the raw segments so adjacent identical
// prices still map to the revision that was effective at the event time.
func (s *Store) ModelTimelineStates(ctx context.Context, modelID string) ([]TimelineState, error) {
	var live bool
	if err := s.Pool.QueryRow(ctx, `select exists(select 1 from models where model_id=$1 and archived_at is null)`, modelID).Scan(&live); err != nil {
		return nil, normalize(err)
	}
	if !live {
		return nil, ErrNotFound
	}
	ledgerID, err := currentLedgerID(ctx, s.Pool, modelID)
	if err != nil {
		return nil, err
	}
	if ledgerID == "" {
		return nil, ErrNotFound
	}
	return s.timelineStatesForLedger(ctx, modelID, ledgerID)
}

// timelineStatesForLedger reads every timeline of one ledger. A recalculation
// job must price its events with the ledger it captured, not the model's
// current binding, so it calls this with the job's ledger id.
func (s *Store) timelineStatesForLedger(ctx context.Context, modelID, ledgerID string) ([]TimelineState, error) {
	rows, err := s.Pool.Query(ctx, `select upstream_id::text
from price_timelines where ledger_id=$1 order by upstream_id nulls first`, ledgerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var upstreams []*string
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
	rows.Close()
	out := make([]TimelineState, 0, len(upstreams))
	for _, up := range upstreams {
		t, err := readLedgerTimeline(ctx, s.Pool, ledgerID, up)
		if err != nil {
			return nil, err
		}
		raw, err := readTimelineSegments(ctx, s.Pool, t.ID, t.Version)
		if err != nil {
			return nil, err
		}
		out = append(out, TimelineState{Timeline: t, Raw: raw})
	}
	hasGlobal := false
	for i := range out {
		if out[i].Timeline.UpstreamID == nil {
			hasGlobal = true
			break
		}
	}
	if !hasGlobal {
		var revisionID string
		var createdAt time.Time
		if err := s.Pool.QueryRow(ctx, `select m.billing_revision_id::text,r.created_at
from models m join price_revisions r on r.id=m.billing_revision_id where m.model_id=$1 and m.archived_at is null`, modelID).Scan(&revisionID, &createdAt); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return out, nil
			}
			return nil, normalize(err)
		}
		seg, err := scanTimelineSegment(s.Pool.QueryRow(ctx, `select ''::text,$2::timestamptz,null::timestamptz,
r.id::text,r.created_at,
r.input_usd_per_mtok::float8,r.cached_input_usd_per_mtok::float8,r.cache_write_usd_per_mtok::float8,
r.audio_input_usd_per_mtok::float8,r.audio_output_usd_per_mtok::float8,r.reasoning_usd_per_mtok::float8,
r.output_usd_per_mtok::float8,r.image_input_usd_per_mtok::float8,r.cached_image_input_usd_per_mtok::float8,
r.image_output_usd_per_mtok::float8,r.tiers::text,r.source,r.source_id,r.locked
from price_revisions r where r.id=$1`, revisionID, time.Time{}))
		if err != nil {
			return nil, err
		}
		out = append(out, TimelineState{
			Timeline: PriceTimeline{ModelID: modelID, Scope: "global", Version: 1, Segments: []TimelineSegment{seg}},
			Raw:      []TimelineSegment{seg},
		})
	}
	return out, nil
}

func timelineReferencesRevision(segs []TimelineSegment, revisionID string) bool {
	for i := range segs {
		if segs[i].PriceRevisionID == revisionID {
			return true
		}
	}
	return false
}

func mergeTimelineSegments(in []TimelineSegment) []TimelineSegment {
	if len(in) == 0 {
		return []TimelineSegment{}
	}
	out := make([]TimelineSegment, 0, len(in))
	for _, seg := range in {
		if len(out) > 0 {
			last := &out[len(out)-1]
			if sameBilling(last.Billing, seg.Billing) && last.Locked == seg.Locked &&
				last.ValidTo != nil && last.ValidTo.Equal(seg.ValidFrom) {
				last.ValidTo = seg.ValidTo
				last.PriceRevisionID = seg.PriceRevisionID
				last.RevisionCreatedAt = seg.RevisionCreatedAt
				last.Source = seg.Source
				last.SourceID = seg.SourceID
				continue
			}
		}
		out = append(out, seg)
	}
	return out
}

// sameTimelineInputs reports an identical timeline. A no-op publish must not
// create a version, bump pricing_version, or enqueue a recalculation.
func sameTimelineInputs(in []TimelineSegmentInput, cur []TimelineSegment) bool {
	if len(in) != len(cur) {
		return false
	}
	for i := range in {
		if !in[i].ValidFrom.Equal(cur[i].ValidFrom) || !sameBilling(in[i].Billing, cur[i].Billing) || in[i].Locked != cur[i].Locked {
			return false
		}
		if (in[i].ValidTo == nil) != (cur[i].ValidTo == nil) {
			return false
		}
		if in[i].ValidTo != nil && !in[i].ValidTo.Equal(*cur[i].ValidTo) {
			return false
		}
	}
	return true
}

// lockOnlyTimelineInputs reports a change that only flips profile lock flags.
// The lock is profile metadata, so it is persisted without creating a price
// timeline version or a recalculation job.
func lockOnlyTimelineInputs(in []TimelineSegmentInput, cur []TimelineSegment) bool {
	if len(in) != len(cur) {
		return false
	}
	changed := false
	for i := range in {
		if !in[i].ValidFrom.Equal(cur[i].ValidFrom) || !sameBilling(in[i].Billing, cur[i].Billing) {
			return false
		}
		if (in[i].ValidTo == nil) != (cur[i].ValidTo == nil) {
			return false
		}
		if in[i].ValidTo != nil && !in[i].ValidTo.Equal(*cur[i].ValidTo) {
			return false
		}
		if in[i].Locked != cur[i].Locked {
			changed = true
		}
	}
	return changed
}

// applyTimelineLockOnly writes lock flags onto the existing revision rows and
// the compatibility pointer without publishing a new version.
func applyTimelineLockOnly(ctx context.Context, tx pgx.Tx, modelID string, upstreamID *string, raw []TimelineSegment, in []TimelineSegmentInput, now time.Time) error {
	if len(in) == 0 {
		return nil
	}
	locked := in[0].Locked
	for _, input := range in {
		if input.Locked != locked {
			return fmt.Errorf("%w: profile lock must be uniform", ErrTimelineInvalid)
		}
	}
	seen := map[string]bool{}
	for i := range raw {
		if !seen[raw[i].PriceRevisionID] {
			if _, err := tx.Exec(ctx, `update price_revisions set locked=$1 where id=$2`, locked, raw[i].PriceRevisionID); err != nil {
				return normalize(err)
			}
			seen[raw[i].PriceRevisionID] = true
		}
		raw[i].Locked = locked
	}
	return applyCompatibilityPrice(ctx, tx, modelID, upstreamID, mergeTimelineSegments(raw), now)
}

// normalizeTimelineLock makes the current version's revision lock flags match
// the profile-level lock without creating a new revision.
func normalizeTimelineLock(ctx context.Context, tx pgx.Tx, timelineID string, version int64, locked bool) error {
	_, err := tx.Exec(ctx, `update price_revisions r set locked=$2
where r.id in (select price_revision_id from price_timeline_segments where timeline_id=$1 and version=$3)`,
		timelineID, locked, version)
	return normalize(err)
}

// applyProfileLockOnly applies the profile-level lock to every revision in the
// current timeline without publishing a new version.
func applyProfileLockOnly(ctx context.Context, tx pgx.Tx, modelID string, upstreamID *string, locked bool, now time.Time) error {
	var timelineID string
	var current int64
	var upstreamArg any
	if upstreamID != nil {
		upstreamArg = *upstreamID
	}
	err := tx.QueryRow(ctx, `select t.id::text,t.current_version from price_timelines t
join model_price_ledger_bindings b on b.ledger_id=t.ledger_id and b.model_id=$1 and b.released_at is null
where t.upstream_id is not distinct from $2::uuid for update of t`, modelID, upstreamArg).Scan(&timelineID, &current)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return normalize(err)
	}
	raw, err := readTimelineSegments(ctx, tx, timelineID, current)
	if err != nil {
		return err
	}
	seen := map[string]bool{}
	for i := range raw {
		if !seen[raw[i].PriceRevisionID] {
			if _, err := tx.Exec(ctx, `update price_revisions set locked=$1 where id=$2`, locked, raw[i].PriceRevisionID); err != nil {
				return normalize(err)
			}
			seen[raw[i].PriceRevisionID] = true
		}
		raw[i].Locked = locked
	}
	return applyCompatibilityPrice(ctx, tx, modelID, upstreamID, mergeTimelineSegments(raw), now)
}

func deriveTimelineWindow(t *PriceTimeline, now time.Time) {
	t.Current, t.NextChange, t.PricingGap = nil, nil, true
	for i := range t.Segments {
		seg := &t.Segments[i]
		if !seg.ValidFrom.After(now) && (seg.ValidTo == nil || seg.ValidTo.After(now)) && t.Current == nil {
			t.Current = seg
			t.PricingGap = false
		}
		if seg.ValidFrom.After(now) && (t.NextChange == nil || seg.ValidFrom.Before(*t.NextChange)) {
			v := seg.ValidFrom
			t.NextChange = &v
		}
	}
}

func timelineKey(seg TimelineSegment) string {
	to := "open"
	if seg.ValidTo != nil {
		to = seg.ValidTo.UTC().Format(time.RFC3339Nano)
	}
	b, _ := json.Marshal(struct {
		Billing
		Locked bool `json:"locked"`
	}{seg.Billing, seg.Locked})
	return seg.ValidFrom.UTC().Format(time.RFC3339Nano) + "|" + to + "|" + string(b)
}

// validateTimelineInputs checks ordering and overlap and merges adjacent
// identical billing blocks in the editable part. Historical blocks are kept
// separate so their revisions remain attributable.
func validateTimelineInputs(segs []TimelineSegmentInput, now time.Time) ([]TimelineSegmentInput, error) {
	if len(segs) == 0 {
		return nil, fmt.Errorf("%w: at least one segment is required", ErrTimelineInvalid)
	}
	sort.SliceStable(segs, func(i, j int) bool { return segs[i].ValidFrom.Before(segs[j].ValidFrom) })
	out := make([]TimelineSegmentInput, 0, len(segs))
	for i, seg := range segs {
		if seg.ValidTo != nil && !seg.ValidTo.After(seg.ValidFrom) {
			return nil, fmt.Errorf("%w: segment %d ends before it starts", ErrTimelineInvalid, i)
		}
		if i > 0 {
			prev := &out[len(out)-1]
			if prev.ValidTo == nil {
				return nil, fmt.Errorf("%w: open segment before segment %d", ErrTimelineInvalid, i)
			}
			if prev.ValidTo.After(seg.ValidFrom) {
				return nil, fmt.Errorf("%w: segment %d overlaps the previous segment", ErrTimelineInvalid, i)
			}
			if prev.ValidTo.Equal(seg.ValidFrom) && seg.ValidFrom.After(now) &&
				sameBilling(prev.Billing, seg.Billing) && prev.Locked == seg.Locked {
				prev.ValidTo = seg.ValidTo
				continue
			}
		}
		out = append(out, seg)
	}
	return out, nil
}

// deriveStartOnlySegments accepts an explicit end for clients that need to
// preserve an internal pricing gap. A missing end is derived from the next
// segment's start; the final segment always stays open.
func deriveStartOnlySegments(in []TimelineSegmentInput) ([]TimelineSegmentInput, error) {
	if len(in) == 0 {
		return nil, fmt.Errorf("%w: at least one segment is required", ErrTimelineInvalid)
	}
	sort.SliceStable(in, func(i, j int) bool { return in[i].ValidFrom.Before(in[j].ValidFrom) })
	out := make([]TimelineSegmentInput, len(in))
	for i, seg := range in {
		if i > 0 && seg.ValidFrom.Equal(out[i-1].ValidFrom) {
			return nil, fmt.Errorf("%w: two segments start at the same time", ErrTimelineInvalid)
		}
		out[i] = seg
	}
	for i := 0; i < len(out)-1; i++ {
		if out[i].ValidTo != nil {
			continue
		}
		end := out[i+1].ValidFrom
		out[i].ValidTo = &end
	}
	return out, nil
}

func findCoveringInput(segs []TimelineSegmentInput, at time.Time) *TimelineSegmentInput {
	for i := range segs {
		if !segs[i].ValidFrom.After(at) && (segs[i].ValidTo == nil || segs[i].ValidTo.After(at)) {
			return &segs[i]
		}
	}
	return nil
}

func findCovering(segs []TimelineSegment, at time.Time) *TimelineSegment {
	for i := range segs {
		if !segs[i].ValidFrom.After(at) && (segs[i].ValidTo == nil || segs[i].ValidTo.After(at)) {
			return &segs[i]
		}
	}
	return nil
}

func latestSegment(segs []TimelineSegment) *TimelineSegment {
	if len(segs) == 0 {
		return nil
	}
	return &segs[len(segs)-1]
}

func sourceRevision(segs []TimelineSegment, modelID string, upstreamID *string, b Billing, locked bool, source, sourceID string) *TimelineSegment {
	for i := len(segs) - 1; i >= 0; i-- {
		if sameBilling(segs[i].Billing, b) && segs[i].Locked == locked {
			return &segs[i]
		}
	}
	return nil
}

func appendUpstreamRevisionWithSource(ctx context.Context, tx pgx.Tx, modelID, upstreamID string, b Billing, source string, sourceID *string, locked bool) (string, error) {
	id := uuid.NewString()
	tiers, err := marshalTiers(b.Tiers)
	if err != nil {
		return "", err
	}
	var returned string
	err = tx.QueryRow(ctx, `
insert into price_revisions(id,ledger_id,upstream_id,input_usd_per_mtok,cached_input_usd_per_mtok,cache_write_usd_per_mtok,audio_input_usd_per_mtok,audio_output_usd_per_mtok,reasoning_usd_per_mtok,output_usd_per_mtok,
  image_input_usd_per_mtok,cached_image_input_usd_per_mtok,image_output_usd_per_mtok,tiers,source,source_id,locked,scope)
select $1,b.ledger_id,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'upstream'
from model_price_ledger_bindings b where b.model_id=$2 and b.released_at is null returning id::text`,
		append([]any{id, modelID, upstreamID}, append(roundedBilling(b).params(), tiers, source, sourceID, locked)...)...).Scan(&returned)
	return returned, normalize(err)
}

func appendTimelineRevision(ctx context.Context, tx pgx.Tx, modelID string, upstreamID *string, b Billing, source string, sourceID *string, locked bool) (string, error) {
	if upstreamID != nil {
		return appendUpstreamRevisionWithSource(ctx, tx, modelID, *upstreamID, b, source, sourceID, locked)
	}
	return AppendGlobalRevision(ctx, tx, modelID, b, source, sourceID, locked)
}

// ensureTimeline creates a missing timeline with one segment backed by the
// supplied revision. It is used by the model create path and as a safety net
// for legacy rows created before the timeline migration.
// ensureTimelineForNewModel appends a new open segment to a retained global
// timeline when a deleted model ID is created again. Historical segments stay
// readable; future segments from the old incarnation are dropped.
func ensureTimelineForNewModel(ctx context.Context, tx pgx.Tx, modelID string, revisionID string, from time.Time, billing Billing, locked bool) (string, error) {
	var timelineID string
	var current int64
	err := tx.QueryRow(ctx, `select t.id::text,t.current_version from price_timelines t
join model_price_ledger_bindings b on b.ledger_id=t.ledger_id and b.model_id=$1 and b.released_at is null
where t.upstream_id is null for update of t`, modelID).Scan(&timelineID, &current)
	if errors.Is(err, pgx.ErrNoRows) {
		return ensureTimeline(ctx, tx, modelID, nil, revisionID, from)
	}
	if err != nil {
		return "", normalize(err)
	}
	raw, err := readTimelineSegments(ctx, tx, timelineID, current)
	if err != nil {
		return "", err
	}
	if err := normalizeTimelineLock(ctx, tx, timelineID, current, locked); err != nil {
		return "", err
	}
	for i := range raw {
		raw[i].Locked = locked
	}
	next := []TimelineSegmentInput{}
	for _, seg := range raw {
		if !seg.ValidFrom.Before(from) {
			continue
		}
		if seg.ValidTo == nil || seg.ValidTo.After(from) {
			end := from
			next = append(next, TimelineSegmentInput{ValidFrom: seg.ValidFrom, ValidTo: &end, Locked: seg.Locked, Billing: seg.Billing})
			continue
		}
		next = append(next, TimelineSegmentInput{ValidFrom: seg.ValidFrom, ValidTo: seg.ValidTo, Locked: seg.Locked, Billing: seg.Billing})
	}
	next = append(next, TimelineSegmentInput{ValidFrom: from, Locked: locked, Billing: billing})
	next, err = validateTimelineInputs(next, from)
	if err != nil {
		return "", err
	}
	version, err := writeTimelineVersionForce(ctx, tx, timelineID, modelID, nil, current, next, "system", "model re-created", "manual", revisionID, from)
	if err != nil {
		return "", err
	}
	updated, err := readTimelineSegments(ctx, tx, timelineID, version)
	if err != nil {
		return "", err
	}
	if err := applyCompatibilityPrice(ctx, tx, modelID, nil, mergeTimelineSegments(updated), from); err != nil {
		return "", err
	}
	return timelineID, nil
}

func ensureTimeline(ctx context.Context, tx pgx.Tx, modelID string, upstreamID *string, revisionID string, from time.Time) (string, error) {
	scope := "global"
	var upstreamArg any
	if upstreamID != nil {
		scope = "upstream"
		upstreamArg = *upstreamID
	}
	var id string
	err := tx.QueryRow(ctx, `select t.id::text from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id and b.model_id=$1 and b.released_at is null where t.upstream_id is not distinct from $2::uuid for update of t`, modelID, upstreamArg).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", normalize(err)
	}
	id = uuid.NewString()
	if _, err = tx.Exec(ctx, `insert into price_timelines(id,ledger_id,upstream_id,scope,current_version) select $1,b.ledger_id,$3,$4,1 from model_price_ledger_bindings b where b.model_id=$2 and b.released_at is null`, id, modelID, upstreamArg, scope); err != nil {
		return "", normalize(err)
	}
	if _, err = tx.Exec(ctx, `insert into price_timeline_versions(timeline_id,version,reason) values($1,1,'initial')`, id); err != nil {
		return "", normalize(err)
	}
	if _, err = tx.Exec(ctx, `insert into price_timeline_segments(id,timeline_id,version,valid_from,valid_to,price_revision_id) values($1,$2,1,$3,null,$4)`, uuid.NewString(), id, from, revisionID); err != nil {
		return "", normalize(err)
	}
	return id, nil
}

// splitReusableSegment expands a submitted interval at existing raw revision
// boundaries when the whole interval shares one billing/lock block. The Web
// editor posts the merged display view; this keeps raw revision identity.
func splitReusableSegment(in TimelineSegmentInput, existing []TimelineSegment) []TimelineSegmentInput {
	for _, seg := range existing {
		if seg.ValidTo != nil && !seg.ValidTo.After(in.ValidFrom) {
			continue
		}
		if in.ValidTo != nil && !seg.ValidFrom.Before(*in.ValidTo) {
			break
		}
		if !sameBilling(seg.Billing, in.Billing) || seg.Locked != in.Locked {
			return []TimelineSegmentInput{in}
		}
	}
	start := in.ValidFrom
	out := []TimelineSegmentInput{}
	for _, seg := range existing {
		if !seg.ValidFrom.After(start) {
			continue
		}
		if in.ValidTo != nil && !seg.ValidFrom.Before(*in.ValidTo) {
			break
		}
		if !sameBilling(seg.Billing, in.Billing) || seg.Locked != in.Locked {
			return []TimelineSegmentInput{in}
		}
		boundary := seg.ValidFrom
		out = append(out, TimelineSegmentInput{ValidFrom: start, ValidTo: &boundary, Locked: in.Locked, Billing: in.Billing})
		start = boundary
	}
	out = append(out, TimelineSegmentInput{ValidFrom: start, ValidTo: in.ValidTo, Locked: in.Locked, Billing: in.Billing})
	return out
}

// writeTimelineVersion persists a new immutable version. Existing segments
// whose interval and billing match are reused; every other segment gets a new
// price_revision. The caller must hold the timeline row lock.
