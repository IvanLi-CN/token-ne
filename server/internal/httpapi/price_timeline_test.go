package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/config"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

type timelineRecalcFake struct {
	*fakeRepo
	enqueueErr error
	saved      int
	lastInput  []store.TimelineSegmentInput
}

func (f *timelineRecalcFake) PriceTimeline(context.Context, string, *string) (store.PriceTimeline, error) {
	return store.PriceTimeline{}, store.ErrNotFound
}
func (f *timelineRecalcFake) PriceTimelines(context.Context) ([]store.PriceTimeline, error) {
	return nil, nil
}
func (f *timelineRecalcFake) SavePriceTimeline(_ context.Context, _ string, _ *string, _ int64, segments []store.TimelineSegmentInput, _ string, _ bool, _ bool, _ *store.SourceMappingInput, _ store.Audit) (store.PriceTimeline, error) {
	f.saved++
	f.lastInput = segments
	return store.PriceTimeline{ID: uuid.NewString(), ModelID: "example", Scope: "global", Version: 1, Segments: []store.TimelineSegment{}}, nil
}
func (f *timelineRecalcFake) EnqueuePricingRecalc(context.Context, store.Audit, string, []string, bool, *time.Time, *time.Time, bool) (string, error) {
	return "", f.enqueueErr
}
func (f *timelineRecalcFake) RecalcBatch(context.Context, string) (store.RecalcBatch, error) {
	return store.RecalcBatch{}, nil
}
func (f *timelineRecalcFake) RecalcBatches(context.Context) ([]store.RecalcBatch, error) {
	return nil, nil
}
func (f *timelineRecalcFake) CancelRecalcBatch(context.Context, string, store.Audit) (store.RecalcBatch, error) {
	return store.RecalcBatch{}, nil
}
func (f *timelineRecalcFake) RetryRecalcBatch(context.Context, string, store.Audit) (store.RecalcBatch, error) {
	return store.RecalcBatch{}, nil
}

func timelineTestAPI(t *testing.T) (http.Handler, *timelineRecalcFake, *http.Cookie) {
	t.Helper()
	cfg := config.Config{
		PublicOrigin:      "https://admin.example",
		SessionSecret:     strings.Repeat("s", 32),
		MasterKey:         make([]byte, 32),
		LocalLoginEnabled: true,
		SessionTTLHours:   720,
	}
	hash, err := auth.HashPassword("password")
	if err != nil {
		t.Fatal(err)
	}
	base := &fakeRepo{
		admin:     store.Admin{ID: uuid.NewString(), Username: "admin", PasswordHash: hash, SessionVersion: 1},
		models:    map[string]store.Model{},
		upstreams: map[string]store.Upstream{},
		keys:      map[string]store.Key{},
	}
	f := &timelineRecalcFake{fakeRepo: base}
	token, err := auth.EncodeSession([]byte(cfg.SessionSecret), auth.Session{AdminID: base.admin.ID, Expires: time.Now().Add(time.Hour).Unix(), Version: 1})
	if err != nil {
		t.Fatal(err)
	}
	return NewRouter(cfg, f), f, &http.Cookie{Name: auth.CookieName, Value: token}
}

func TestTimelineRejectsOverlongReason(t *testing.T) {
	h, f, cookie := timelineTestAPI(t)
	body := `{"expected_version":1,"reason":"` + strings.Repeat("x", 201) + `","segments":[{"valid_from":"2026-01-01T00:00:00Z","locked":false}]}`
	r := httptest.NewRequest(http.MethodPut, "/api/models/example/price-timeline", strings.NewReader(body))
	r.AddCookie(cookie)
	r.Header.Set("Origin", "https://admin.example")
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}
	if f.saved != 0 {
		t.Fatal("handler saved an invalid reason")
	}
	var payload struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil || payload.Error.Code != "validation_failed" {
		t.Fatalf("error payload = %s", w.Body.String())
	}
}

func TestTimelineRejectsOverlongModelID(t *testing.T) {
	h, _, cookie := timelineTestAPI(t)
	r := httptest.NewRequest(http.MethodGet, "/api/models/"+strings.Repeat("m", 257)+"/price-timeline", nil)
	r.AddCookie(cookie)
	r.Header.Set("Origin", "https://admin.example")
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}
}

func TestRecalcUnknownModelReturns422(t *testing.T) {
	h, f, cookie := timelineTestAPI(t)
	f.enqueueErr = store.ErrNotFound
	r := httptest.NewRequest(http.MethodPost, "/api/pricing/recalc", strings.NewReader(`{"models":["missing"]}`))
	r.AddCookie(cookie)
	r.Header.Set("Origin", "https://admin.example")
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}
}

func TestTimelineAcceptsMultibyteReasonAtLimit(t *testing.T) {
	h, f, cookie := timelineTestAPI(t)
	reason := strings.Repeat("中", 200)
	body := `{"expected_version":1,"reason":"` + reason + `","segments":[{"valid_from":"2026-01-01T00:00:00Z","locked":false}]}`
	r := httptest.NewRequest(http.MethodPut, "/api/models/example/price-timeline", strings.NewReader(body))
	r.AddCookie(cookie)
	r.Header.Set("Origin", "https://admin.example")
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}
	if f.saved != 1 {
		t.Fatalf("saved = %d", f.saved)
	}
}

func TestTimelineRequiresUniformLockedFlag(t *testing.T) {
	for name, body := range map[string]string{
		"missing": `{"expected_version":1,"segments":[{"valid_from":"2026-01-01T00:00:00Z"}]}`,
		"mixed":   `{"expected_version":1,"segments":[{"valid_from":"2026-01-01T00:00:00Z","locked":true},{"valid_from":"2026-02-01T00:00:00Z","locked":false}]}`,
	} {
		t.Run(name, func(t *testing.T) {
			h, f, cookie := timelineTestAPI(t)
			r := httptest.NewRequest(http.MethodPut, "/api/models/example/price-timeline", strings.NewReader(body))
			r.AddCookie(cookie)
			r.Header.Set("Origin", "https://admin.example")
			r.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != http.StatusUnprocessableEntity {
				t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
			}
			if f.saved != 0 {
				t.Fatal("invalid lock state must not be saved")
			}
		})
	}
}

func TestTimelineDecodesFlatBilling(t *testing.T) {
	h, f, cookie := timelineTestAPI(t)
	body := `{"expected_version":1,"segments":[{"valid_from":"2026-01-01T00:00:00Z","locked":false,"input_usd_per_mtok":1.25,"output_usd_per_mtok":2.5}]}`
	r := httptest.NewRequest(http.MethodPut, "/api/models/example/price-timeline", strings.NewReader(body))
	r.AddCookie(cookie)
	r.Header.Set("Origin", "https://admin.example")
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}
	if len(f.lastInput) != 1 || f.lastInput[0].Input == nil || *f.lastInput[0].Input != 1.25 || f.lastInput[0].Output == nil || *f.lastInput[0].Output != 2.5 {
		t.Fatalf("decoded segments = %+v", f.lastInput)
	}
}
