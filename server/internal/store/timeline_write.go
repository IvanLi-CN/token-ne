package store

import (
	"context"
	"errors"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"strings"
	"time"
)

func writeTimelineVersion(ctx context.Context, tx pgx.Tx, timelineID, modelID string, upstreamID *string, currentVersion int64, segs []TimelineSegmentInput, actor, reason, source string) (int64, error) {
	return writeTimelineVersionForce(ctx, tx, timelineID, modelID, upstreamID, currentVersion, segs, actor, reason, source, "", time.Time{})
}

func writeTimelineVersionForce(ctx context.Context, tx pgx.Tx, timelineID, modelID string, upstreamID *string, currentVersion int64, segs []TimelineSegmentInput, actor, reason, source, forcedRevision string, forcedFrom time.Time) (int64, error) {
	next := currentVersion + 1
	if _, err := tx.Exec(ctx, `insert into price_timeline_versions(timeline_id,version,created_by,reason) values($1,$2,$3,$4)`, timelineID, next, actor, reason); err != nil {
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
			// Reuse an untouched revision with the same price and lock state so
			// an edit that only moves a future boundary does not create a new
			// revision for every unaffected block.
			if candidate := sourceRevision(existing, modelID, upstreamID, in.Billing, in.Locked, source, ""); candidate != nil {
				revision = candidate.PriceRevisionID
			}
		}
		if revision == "" {
			var err error
			revision, err = appendTimelineRevision(ctx, tx, modelID, upstreamID, in.Billing, source, nil, in.Locked)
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
	if err := bumpLedgerPricingVersion(ctx, tx, modelID); err != nil {
		return 0, err
	}
	return next, nil
}

func writeEmptyTimelineVersion(ctx context.Context, tx pgx.Tx, timelineID, modelID string, currentVersion int64, actor, reason string) (int64, error) {
	next := currentVersion + 1
	if _, err := tx.Exec(ctx, `insert into price_timeline_versions(timeline_id,version,created_by,reason) values($1,$2,$3,$4)`, timelineID, next, actor, reason); err != nil {
		return 0, normalize(err)
	}
	if _, err := tx.Exec(ctx, `update price_timelines set current_version=$2,updated_at=now() where id=$1`, timelineID, next); err != nil {
		return 0, normalize(err)
	}
	if err := bumpLedgerPricingVersion(ctx, tx, modelID); err != nil {
		return 0, err
	}
	return next, nil
}

// ledgerForModel resolves the ledger of the model's open binding.
func ledgerForModel(ctx context.Context, tx pgx.Tx, modelID string) (string, error) {
	var id string
	if err := tx.QueryRow(ctx, `select ledger_id::text from model_price_ledger_bindings where model_id=$1 and released_at is null`, modelID).Scan(&id); err != nil {
		return "", normalize(err)
	}
	return id, nil
}

func applyCompatibilityPrice(ctx context.Context, tx pgx.Tx, modelID string, upstreamID *string, segs []TimelineSegment, now time.Time) error {
	chosen := findCovering(segs, now)
	if chosen == nil {
		chosen = latestSegment(segs)
	}
	if chosen == nil {
		if upstreamID != nil {
			_, err := tx.Exec(ctx, `delete from model_prices where model_id=$1 and upstream_id=$2`, modelID, *upstreamID)
			return normalize(err)
		}
		// A global gap clears the compatibility pointer of every model bound to
		// the shared ledger, not only the one being edited.
		ledgerID, err := ledgerForModel(ctx, tx, modelID)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `update models m set billing_revision_id=null,updated_at=now()
from model_price_ledger_bindings b
where b.ledger_id=$1 and b.released_at is null and m.model_id=b.model_id`, ledgerID)
		return normalize(err)
	}
	tiers, err := marshalTiers(chosen.Tiers)
	if err != nil {
		return err
	}
	if upstreamID == nil {
		ledgerID, err := ledgerForModel(ctx, tx, modelID)
		if err != nil {
			return err
		}
		return refreshBoundModelGlobalSnapshot(ctx, tx, ledgerID, chosen.PriceRevisionID, chosen.Billing)
	}
	v := roundedBilling(chosen.Billing)
	_, err = tx.Exec(ctx, `insert into model_prices(id,model_id,upstream_id,input_usd_per_mtok,cached_input_usd_per_mtok,cache_write_usd_per_mtok,
  audio_input_usd_per_mtok,audio_output_usd_per_mtok,reasoning_usd_per_mtok,output_usd_per_mtok,
  image_input_usd_per_mtok,cached_image_input_usd_per_mtok,image_output_usd_per_mtok,tiers,source,locked,price_revision_id,updated_at)
values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17,now())
on conflict (model_id,upstream_id) do update set
  input_usd_per_mtok=excluded.input_usd_per_mtok,cached_input_usd_per_mtok=excluded.cached_input_usd_per_mtok,
  cache_write_usd_per_mtok=excluded.cache_write_usd_per_mtok,audio_input_usd_per_mtok=excluded.audio_input_usd_per_mtok,
  audio_output_usd_per_mtok=excluded.audio_output_usd_per_mtok,reasoning_usd_per_mtok=excluded.reasoning_usd_per_mtok,
  output_usd_per_mtok=excluded.output_usd_per_mtok,image_input_usd_per_mtok=excluded.image_input_usd_per_mtok,
  cached_image_input_usd_per_mtok=excluded.cached_image_input_usd_per_mtok,image_output_usd_per_mtok=excluded.image_output_usd_per_mtok,
  tiers=excluded.tiers,source=excluded.source,locked=excluded.locked,price_revision_id=excluded.price_revision_id,updated_at=now()`,
		uuid.NewString(), modelID, *upstreamID, v.input, v.cached, v.write, v.audioIn, v.audioOut, v.reasoning, v.output,
		v.imageIn, v.cachedImageIn, v.imageOut, tiers, chosen.Source, chosen.Locked, chosen.PriceRevisionID)
	return normalize(err)
}

// SourceMappingInput is the scope mapping a source fill publishes together with
// its timeline draft. It is never applied on its own.
type SourceMappingInput struct {
	SourceID      string
	SourceModelID string
}

// SavePriceTimeline replaces the editable part of a timeline. It refuses to
// rewrite segments that ended before now, and requires confirm when a locked
// price is changed.
//
//nolint:gocognit // timeline publication keeps version, lock, history, and recalc decisions atomic.
func (s *Store) SavePriceTimeline(ctx context.Context, modelID string, upstreamID *string, expectedVersion int64, in []TimelineSegmentInput, reason string, confirm bool, confirmHistory bool, mapping *SourceMappingInput, a Audit) (PriceTimeline, error) {
	var out PriceTimeline
	err := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		if strings.TrimSpace(reason) == "" {
			reason = "timeline published"
		}
		var one int
		if err := tx.QueryRow(ctx, "select 1 from models where model_id=$1 and archived_at is null for update", modelID).Scan(&one); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return normalize(err)
		}
		var compatLocked bool
		if upstreamID != nil {
			err := tx.QueryRow(ctx, `select locked from model_prices where model_id=$1 and upstream_id=$2`, modelID, *upstreamID).Scan(&compatLocked)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return normalize(err)
			}
		} else if err := tx.QueryRow(ctx, `select r.locked from models m join price_revisions r on r.id=m.billing_revision_id where m.model_id=$1 and m.archived_at is null`, modelID).Scan(&compatLocked); err != nil {
			// A freshly created ledger starts as an unpriced gap: the model has
			// no compatibility revision yet, which is not an error here.
			if !errors.Is(err, pgx.ErrNoRows) {
				return normalize(err)
			}
		}
		var timelineID, scope string
		var current int64
		var ledgerLocked bool
		var upstreamArg any
		if upstreamID != nil {
			upstreamArg = *upstreamID
		}
		err := tx.QueryRow(ctx, `select t.id::text,t.scope,t.current_version,coalesce(l.locked,false)
from price_timelines t
join model_price_ledger_bindings b on b.ledger_id=t.ledger_id and b.model_id=$1 and b.released_at is null
left join price_ledgers l on l.id=b.ledger_id
where t.upstream_id is not distinct from $2::uuid for update of t`, modelID, upstreamArg).
			Scan(&timelineID, &scope, &current, &ledgerLocked)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return normalize(err)
		}
		if expectedVersion != current {
			return ErrTimelineConflict
		}
		now := time.Now().UTC()
		raw, err := readTimelineSegments(ctx, tx, timelineID, current)
		if err != nil {
			return err
		}
		segs, err := deriveStartOnlySegments(in)
		if err != nil {
			return err
		}
		segs, err = validateTimelineInputs(segs, now)
		if err != nil {
			return err
		}
		cur := mergeTimelineSegments(raw)
		if sameTimelineInputs(segs, cur) {
			out, err = readTimeline(ctx, tx, modelID, upstreamID)
			return err
		}
		if lockOnlyTimelineInputs(segs, cur) {
			for i := range cur {
				if (cur[i].Locked || compatLocked) && cur[i].Locked != segs[i].Locked && !confirm {
					return ErrPriceProfileLocked
				}
			}
			if err := applyTimelineLockOnly(ctx, tx, modelID, upstreamID, raw, segs, now); err != nil {
				return err
			}
			out, err = readTimeline(ctx, tx, modelID, upstreamID)
			return err
		}
		// Locked segments still require explicit confirmation regardless of
		// whether history is being rewritten.
		lockedChanged := false
		for _, old := range cur {
			if !old.Locked {
				continue
			}
			same := false
			for _, next := range segs {
				if next.ValidFrom.Equal(old.ValidFrom) && sameBilling(next.Billing, old.Billing) && next.Locked == old.Locked {
					same = true
					break
				}
			}
			if !same {
				lockedChanged = true
				break
			}
		}
		if !lockedChanged {
			for _, old := range cur {
				if old.Locked {
					// A locked profile requires confirmation for any effective
					// timeline edit, including adding a new future segment or
					// pricing a gap that has no current segment.
					lockedChanged = true
					break
				}
			}
		}
		if (lockedChanged || compatLocked || ledgerLocked) && !confirm {
			if ledgerLocked {
				return ErrPriceLedgerLocked
			}
			return ErrPriceProfileLocked
		}
		if len(segs) > 0 {
			profileLocked := segs[0].Locked
			if err := normalizeTimelineLock(ctx, tx, timelineID, current, profileLocked); err != nil {
				return err
			}
			for i := range raw {
				raw[i].Locked = profileLocked
			}
			cur = mergeTimelineSegments(raw)
		}
		if !confirmHistory {
			// Historical segments and the part of the current segment before now
			// cannot be rewritten. The current segment may only be truncated at or
			// after now.
			if len(cur) > 0 && len(segs) > 0 && !cur[0].ValidFrom.After(now) && !segs[0].ValidFrom.After(now) && segs[0].ValidFrom.Before(cur[0].ValidFrom) {
				return ErrTimelineHistory
			}
			// A segment starting before the editable window must already exist in
			// the current version; otherwise the write invents past coverage.
			for _, next := range segs {
				if !next.ValidFrom.Before(now.Add(-timelineEditTolerance)) {
					continue
				}
				known := false
				for _, old := range cur {
					if !next.ValidFrom.Equal(old.ValidFrom) || !sameBilling(next.Billing, old.Billing) {
						continue
					}
					if old.ValidTo == nil || old.ValidTo.After(now) {
						known = true
						break
					}
					if next.ValidTo != nil && next.ValidTo.Equal(*old.ValidTo) {
						known = true
						break
					}
				}
				if !known {
					return ErrTimelineHistory
				}
			}
			for _, old := range cur {
				if old.ValidFrom.After(now) {
					continue
				}
				if old.ValidTo != nil && !old.ValidTo.After(now) {
					found := false
					for _, next := range segs {
						if next.ValidFrom.Equal(old.ValidFrom) && next.ValidTo != nil && old.ValidTo != nil &&
							next.ValidTo.Equal(*old.ValidTo) && sameBilling(next.Billing, old.Billing) {
							found = true
							break
						}
					}
					if !found {
						return ErrTimelineHistory
					}
					continue
				}
				// Current segment. Its start and billing are history; only the end
				// may move, and it may not end before now.
				found := false
				for _, next := range segs {
					if !next.ValidFrom.Equal(old.ValidFrom) || !sameBilling(next.Billing, old.Billing) {
						continue
					}
					if next.ValidTo != nil && next.ValidTo.Before(now.Add(-timelineEditTolerance)) {
						return ErrTimelineHistory
					}
					found = true
					break
				}
				if !found {
					return ErrTimelineHistory
				}
			}
		}
		if _, err := writeTimelineVersion(ctx, tx, timelineID, modelID, upstreamID, current, segs, a.Actor, reason, "manual"); err != nil {
			return err
		}
		updated, err := readTimelineSegments(ctx, tx, timelineID, current+1)
		if err != nil {
			return err
		}
		updated = mergeTimelineSegments(updated)
		if err := applyCompatibilityPrice(ctx, tx, modelID, upstreamID, updated, now); err != nil {
			return err
		}
		var forceFrom *time.Time
		if confirmHistory {
			first := time.Time{}
			if len(raw) > 0 {
				first = raw[0].ValidFrom
			}
			for _, seg := range segs {
				if first.IsZero() || seg.ValidFrom.Before(first) {
					first = seg.ValidFrom
				}
			}
			if !first.IsZero() {
				forceFrom = &first
			}
		}
		if err := enqueueAutoRecalcFrom(ctx, tx, a.Actor, modelID, forceFrom, confirmHistory); err != nil {
			return err
		}
		if mapping != nil {
			var ledgerID string
			if err := tx.QueryRow(ctx, `select ledger_id::text from model_price_ledger_bindings where model_id=$1 and released_at is null`, modelID).Scan(&ledgerID); err != nil {
				return normalize(err)
			}
			if err := setSourceMappingTx(ctx, tx, ledgerID, upstreamID, mapping.SourceID, mapping.SourceModelID); err != nil {
				return err
			}
			// One audit fact for the publish; a source fill is a draft action
			// and never writes its own audit.
			a.Payload = priceAuditPayload(map[string]any{
				"model_id":        modelID,
				"upstream_id":     upstreamID,
				"source_id":       mapping.SourceID,
				"source_model_id": mapping.SourceModelID,
			})
		}
		out, err = readTimeline(ctx, tx, modelID, upstreamID)
		return err
	})
	return out, err
}

// applyImmediatePrice implements the legacy endpoints' "effective now" rule:
// keep history and future segments, truncate the current segment at now, and
// insert the new price from now until the next future boundary.
func applyImmediatePrice(ctx context.Context, tx pgx.Tx, modelID string, upstreamID *string, b Billing, locked bool, confirm bool, actor, reason string) error {
	var timelineID string
	var current int64
	var upstreamArg any
	if upstreamID != nil {
		upstreamArg = *upstreamID
	}
	err := tx.QueryRow(ctx, `select t.id::text,t.current_version from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id and b.model_id=$1 and b.released_at is null where t.upstream_id is not distinct from $2::uuid for update of t`, modelID, upstreamArg).Scan(&timelineID, &current)
	if errors.Is(err, pgx.ErrNoRows) {
		revision, err := appendTimelineRevision(ctx, tx, modelID, upstreamID, b, "manual", nil, locked)
		if err != nil {
			return err
		}
		now := time.Now().UTC()
		if _, err := ensureTimeline(ctx, tx, modelID, upstreamID, revision, now); err != nil {
			return err
		}
		segs := []TimelineSegment{{
			ValidFrom: now, PriceRevisionID: revision, Source: "manual", Locked: locked, Billing: b,
		}}
		if err := bumpLedgerPricingVersion(ctx, tx, modelID); err != nil {
			return err
		}
		if err := applyCompatibilityPrice(ctx, tx, modelID, upstreamID, segs, now); err != nil {
			return err
		}
		if err := enqueueAutoRecalc(ctx, tx, actor, modelID, false); err != nil {
			return err
		}
		return nil
	}
	if err != nil {
		return normalize(err)
	}
	now := time.Now().UTC()
	raw, err := readTimelineSegments(ctx, tx, timelineID, current)
	if err != nil {
		return err
	}
	currentSeg := findCovering(raw, now)
	if currentSeg != nil && currentSeg.Locked && (!sameBilling(currentSeg.Billing, b) || currentSeg.Locked != locked) && !confirm {
		return ErrPriceProfileLocked
	}
	if err := normalizeTimelineLock(ctx, tx, timelineID, current, locked); err != nil {
		return err
	}
	for i := range raw {
		raw[i].Locked = locked
	}
	if currentSeg != nil && sameBilling(currentSeg.Billing, b) && currentSeg.Locked == locked {
		// No price change. Ensure the compatibility row exists for a new
		// upstream override and stop without a new version.
		return applyCompatibilityPrice(ctx, tx, modelID, upstreamID, mergeTimelineSegments(raw), now)
	}
	// Build the new version from raw segments, clipping the current segment at
	// now and replacing any segment that starts at or after now only up to the
	// next future boundary. Existing future segments are preserved.
	next, err := validateTimelineInputs(immediateInputs(raw, now, b, locked), now)
	if err != nil {
		return err
	}
	if _, err := writeTimelineVersion(ctx, tx, timelineID, modelID, upstreamID, current, next, actor, reason, "manual"); err != nil {
		return err
	}
	segs, err := readTimelineSegments(ctx, tx, timelineID, current+1)
	if err != nil {
		return err
	}
	if err := applyCompatibilityPrice(ctx, tx, modelID, upstreamID, mergeTimelineSegments(segs), now); err != nil {
		return err
	}
	if err := enqueueAutoRecalc(ctx, tx, actor, modelID, false); err != nil {
		return err
	}
	return nil
}

func immediateInputs(raw []TimelineSegment, now time.Time, b Billing, locked bool) []TimelineSegmentInput {
	// Preserve segments that ended before now exactly.
	out := []TimelineSegmentInput{}
	futureStart := (*time.Time)(nil)
	var currentEnd *time.Time
	for _, seg := range raw {
		if seg.ValidFrom.After(now) {
			if futureStart == nil || seg.ValidFrom.Before(*futureStart) {
				v := seg.ValidFrom
				futureStart = &v
			}
			continue
		}
		if seg.ValidTo != nil && !seg.ValidTo.After(now) {
			out = append(out, TimelineSegmentInput{ValidFrom: seg.ValidFrom, ValidTo: seg.ValidTo, Locked: seg.Locked, Billing: seg.Billing})
			continue
		}
		// Current segment: keep the part before now, then the new price from
		// now. If it already started exactly at now it is replaced.
		currentEnd = seg.ValidTo
		if seg.ValidFrom.Before(now) {
			end := now
			out = append(out, TimelineSegmentInput{ValidFrom: seg.ValidFrom, ValidTo: &end, Locked: seg.Locked, Billing: seg.Billing})
		}
	}
	// Preserve future segments after the new immediate interval.
	for _, seg := range raw {
		if seg.ValidFrom.After(now) {
			out = append(out, TimelineSegmentInput{ValidFrom: seg.ValidFrom, ValidTo: seg.ValidTo, Locked: seg.Locked, Billing: seg.Billing})
		}
	}
	end := futureStart
	if currentEnd != nil && (end == nil || currentEnd.Before(*end)) {
		end = currentEnd
	}
	out = append(out, TimelineSegmentInput{ValidFrom: now, ValidTo: end, Locked: locked, Billing: b})
	return out
}

// truncateOverrideAtNow keeps history and drops the current/future override.
func truncateOverrideAtNow(ctx context.Context, tx pgx.Tx, modelID, upstreamID string, confirm bool, actor string) error {
	var timelineID string
	var current int64
	err := tx.QueryRow(ctx, `select t.id::text,t.current_version from price_timelines t join model_price_ledger_bindings b on b.ledger_id=t.ledger_id and b.model_id=$1 and b.released_at is null where t.upstream_id=$2 for update of t`, modelID, upstreamID).Scan(&timelineID, &current)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return normalize(err)
	}
	now := time.Now().UTC()
	raw, err := readTimelineSegments(ctx, tx, timelineID, current)
	if err != nil {
		return err
	}
	if len(raw) == 0 {
		return ErrNotFound
	}
	hasOverride := false
	for _, seg := range raw {
		if seg.ValidTo == nil || seg.ValidTo.After(now) || seg.ValidFrom.After(now) {
			hasOverride = true
			break
		}
	}
	if !hasOverride {
		return ErrNotFound
	}
	for _, seg := range raw {
		if seg.Locked && !confirm && (seg.ValidTo == nil || seg.ValidTo.After(now)) {
			return ErrPriceProfileLocked
		}
	}
	currentSeg := findCovering(raw, now)
	if currentSeg != nil && currentSeg.Locked && !confirm {
		return ErrPriceProfileLocked
	}
	next := []TimelineSegmentInput{}
	for _, seg := range raw {
		if seg.ValidTo != nil && !seg.ValidTo.After(now) {
			next = append(next, TimelineSegmentInput{ValidFrom: seg.ValidFrom, ValidTo: seg.ValidTo, Locked: seg.Locked, Billing: seg.Billing})
			continue
		}
		if seg.ValidFrom.Before(now) && (seg.ValidTo == nil || seg.ValidTo.After(now)) {
			end := now
			next = append(next, TimelineSegmentInput{ValidFrom: seg.ValidFrom, ValidTo: &end, Locked: seg.Locked, Billing: seg.Billing})
		}
	}
	if len(next) == 0 {
		// A future-only override disappears, but the timeline keeps an empty
		// current version so later reads do not resurrect the future segment.
		if _, err := writeEmptyTimelineVersion(ctx, tx, timelineID, modelID, current, actor, "override removed"); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `delete from model_prices where model_id=$1 and upstream_id=$2`, modelID, upstreamID); err != nil {
			return normalize(err)
		}
		if err := enqueueAutoRecalc(ctx, tx, actor, modelID, false); err != nil {
			return err
		}
		return nil
	}
	next, err = validateTimelineInputs(next, now)
	if err != nil {
		return err
	}
	if _, err := writeTimelineVersion(ctx, tx, timelineID, modelID, &upstreamID, current, next, actor, "override removed", "manual"); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `delete from model_prices where model_id=$1 and upstream_id=$2`, modelID, upstreamID); err != nil {
		return normalize(err)
	}
	if err := enqueueAutoRecalc(ctx, tx, actor, modelID, false); err != nil {
		return err
	}
	return nil
}

// TimelineRevisionIDs returns the revision IDs used by the current version.
// The recalc worker uses it to map event-time segments to revisions.
func timelineRevisionIDs(segs []TimelineSegment) []string {
	out := make([]string, 0, len(segs))
	for _, seg := range segs {
		out = append(out, seg.PriceRevisionID)
	}
	return out
}

// timelineSegmentsWithin returns the raw segments covering the requested
// interval, preserving the revision ID and billing needed for recalc.
func (s *Store) timelineSegmentsWithin(ctx context.Context, modelID string, upstreamID *string, from, to *time.Time) (PriceTimeline, []TimelineSegment, error) {
	t, err := s.PriceTimeline(ctx, modelID, upstreamID)
	if err != nil {
		return t, nil, err
	}
	out := []TimelineSegment{}
	for _, seg := range t.Segments {
		if from != nil && seg.ValidTo != nil && !seg.ValidTo.After(*from) {
			continue
		}
		if to != nil && seg.ValidFrom.After(*to) {
			continue
		}
		out = append(out, seg)
	}
	return t, out, nil
}
