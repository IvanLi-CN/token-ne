package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

// priceTimelineRepository is the narrow store surface used by the timeline
// endpoints. NewRouter keeps accepting store.Repository so existing fakes stay
// valid; an implementation that lacks these methods gets an explicit 501.
type priceTimelineRepository interface {
	PriceTimeline(ctx context.Context, modelID string, upstreamID *string) (store.PriceTimeline, error)
	PriceTimelines(ctx context.Context) ([]store.PriceTimeline, error)
	SavePriceTimeline(ctx context.Context, modelID string, upstreamID *string, expectedVersion int64, segments []store.TimelineSegmentInput, reason string, confirm bool, confirmHistory bool, mapping *store.SourceMappingInput, a store.Audit) (store.PriceTimeline, error)
}

type priceTimelineAPI struct {
	api  *API
	repo priceTimelineRepository
}

func registerPriceTimelines(m *http.ServeMux, a *API) {
	repo, ok := a.repo.(priceTimelineRepository)
	if !ok {
		registerUnavailable(m, a,
			"GET /api/pricing/timelines",
			"GET /api/models/{model_id}/price-timeline",
			"PUT /api/models/{model_id}/price-timeline",
			"GET /api/upstreams/{upstream_id}/models/{model_id}/price-timeline",
			"PUT /api/upstreams/{upstream_id}/models/{model_id}/price-timeline")
		return
	}
	p := priceTimelineAPI{api: a, repo: repo}
	m.HandleFunc("GET /api/pricing/timelines", a.protect(p.list))
	m.HandleFunc("GET /api/models/{model_id}/price-timeline", a.protect(p.getGlobal))
	m.HandleFunc("PUT /api/models/{model_id}/price-timeline", a.protect(p.putGlobal))
	m.HandleFunc("GET /api/upstreams/{upstream_id}/models/{model_id}/price-timeline", a.protect(p.getUpstream))
	m.HandleFunc("PUT /api/upstreams/{upstream_id}/models/{model_id}/price-timeline", a.protect(p.putUpstream))
}

func (p priceTimelineAPI) list(w http.ResponseWriter, r *http.Request) {
	v, e := p.repo.PriceTimelines(r.Context())
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	writeJSON(w, 200, map[string]any{"data": emptySlice(v)})
}

func (p priceTimelineAPI) getGlobal(w http.ResponseWriter, r *http.Request) {
	modelID := r.PathValue("model_id")
	if !validName(modelID, 256) {
		fail(w, r, 422, "validation_failed", "invalid model", detail("model_id", "must contain 1 to 256 characters"))
		return
	}
	v, e := p.repo.PriceTimeline(r.Context(), modelID, nil)
	if e != nil {
		priceTimelineError(w, r, e)
		return
	}
	writeJSON(w, 200, v)
}

func (p priceTimelineAPI) getUpstream(w http.ResponseWriter, r *http.Request) {
	upstreamID := r.PathValue("upstream_id")
	if _, e := uuid.Parse(upstreamID); e != nil {
		fail(w, r, 422, "validation_failed", "invalid price timeline", detail("upstream_id", "must be a UUID"))
		return
	}
	modelID := r.PathValue("model_id")
	if !validName(modelID, 256) {
		fail(w, r, 422, "validation_failed", "invalid price timeline", detail("model_id", "must contain 1 to 256 characters"))
		return
	}
	v, e := p.repo.PriceTimeline(r.Context(), modelID, &upstreamID)
	if e != nil {
		priceTimelineError(w, r, e)
		return
	}
	writeJSON(w, 200, v)
}

func (p priceTimelineAPI) putGlobal(w http.ResponseWriter, r *http.Request) {
	modelID := r.PathValue("model_id")
	if !validName(modelID, 256) {
		fail(w, r, 422, "validation_failed", "invalid price timeline", detail("model_id", "must contain 1 to 256 characters"))
		return
	}
	p.put(w, r, modelID, nil)
}

func (p priceTimelineAPI) putUpstream(w http.ResponseWriter, r *http.Request) {
	upstreamID := r.PathValue("upstream_id")
	if _, e := uuid.Parse(upstreamID); e != nil {
		fail(w, r, 422, "validation_failed", "invalid price timeline", detail("upstream_id", "must be a UUID"))
		return
	}
	modelID := r.PathValue("model_id")
	if !validName(modelID, 256) {
		fail(w, r, 422, "validation_failed", "invalid price timeline", detail("model_id", "must contain 1 to 256 characters"))
		return
	}
	p.put(w, r, modelID, &upstreamID)
}

func (p priceTimelineAPI) put(w http.ResponseWriter, r *http.Request, modelID string, upstreamID *string) {
	type segmentInput struct {
		ValidFrom time.Time  `json:"valid_from"`
		ValidTo   *time.Time `json:"valid_to"`
		Locked    *bool      `json:"locked"`
		store.Billing
	}
	var in struct {
		ExpectedVersion int64          `json:"expected_version"`
		Reason          string         `json:"reason"`
		ConfirmLocked   bool           `json:"confirm_locked"`
		ConfirmHistory  bool           `json:"confirm_history"`
		Segments        []segmentInput `json:"segments"`
		SourceMapping   *struct {
			SourceID      string `json:"source_id"`
			SourceModelID string `json:"source_model_id"`
		} `json:"source_mapping"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.ExpectedVersion < 1 {
		fail(w, r, 422, "validation_failed", "invalid price timeline", detail("expected_version", "must be at least 1"))
		return
	}
	if len(in.Segments) == 0 {
		fail(w, r, 422, "validation_failed", "invalid price timeline", detail("segments", "at least one segment is required"))
		return
	}
	if utf8.RuneCountInString(in.Reason) > 200 {
		fail(w, r, 422, "validation_failed", "invalid price timeline", detail("reason", "must be at most 200 characters"))
		return
	}
	segments := make([]store.TimelineSegmentInput, 0, len(in.Segments))
	locked := false
	for i, seg := range in.Segments {
		path := "segments[" + strconv.Itoa(i) + "]"
		if seg.ValidFrom.IsZero() {
			fail(w, r, 422, "validation_failed", "invalid price timeline", detail(path+".valid_from", "is required"))
			return
		}
		if seg.Locked == nil {
			fail(w, r, 422, "validation_failed", "invalid price timeline", detail(path+".locked", "is required"))
			return
		}
		if i == 0 {
			locked = *seg.Locked
		} else if *seg.Locked != locked {
			fail(w, r, 422, "validation_failed", "invalid price timeline", detail(path+".locked", "profile lock must be uniform"))
			return
		}
		if d := validateBillingFields(path+".", seg.Billing); len(d) > 0 {
			fail(w, r, 422, "validation_failed", "invalid price timeline", d)
			return
		}
		segments = append(segments, store.TimelineSegmentInput{
			ValidFrom: seg.ValidFrom, ValidTo: seg.ValidTo, Locked: *seg.Locked, Billing: seg.Billing,
		})
	}
	action := "price.timeline.update"
	kind := "model"
	target := modelID
	if upstreamID != nil {
		kind = "model_price"
		target = modelID + "@" + *upstreamID
	}
	var mapping *store.SourceMappingInput
	if in.SourceMapping != nil {
		mapping = &store.SourceMappingInput{SourceID: in.SourceMapping.SourceID, SourceModelID: in.SourceMapping.SourceModelID}
	}
	v, e := p.repo.SavePriceTimeline(r.Context(), modelID, upstreamID, in.ExpectedVersion, segments, in.Reason, in.ConfirmLocked, in.ConfirmHistory, mapping,
		auditFor(r, action, kind, target))
	if e != nil {
		priceTimelineError(w, r, e)
		return
	}
	writeJSON(w, 200, v)
}

func priceTimelineError(w http.ResponseWriter, r *http.Request, e error) {
	switch {
	case errors.Is(e, store.ErrTimelineConflict):
		fail(w, r, 409, "price_timeline_conflict", "price timeline version is stale", detail("expected_version", "reload the timeline and retry"))
	case errors.Is(e, store.ErrTimelineHistory):
		fail(w, r, 409, "price_history_immutable", "price history is immutable", detail("segments", "only future boundaries and the current segment may change"))
	case errors.Is(e, store.ErrTimelineInvalid):
		fail(w, r, 422, "validation_failed", "invalid price timeline", detail("segments", "segments must be sorted, non-overlapping, and non-empty"))
	case errors.Is(e, store.ErrPriceLedgerLocked):
		fail(w, r, 409, "price_ledger_locked", "price ledger is locked", detail("confirm_locked", "explicit confirmation required"))
	case errors.Is(e, store.ErrPriceProfileLocked):
		fail(w, r, 409, "price_profile_locked", "price profile is locked", detail("confirm_locked", "explicit confirmation required"))
	default:
		storageError(w, r, e, "model_id")
	}
}
