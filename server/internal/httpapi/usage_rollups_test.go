package httpapi

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/config"
	"github.com/IvanLi-CN/token-ne/server/internal/metrics"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

func TestUsageRollupsEndpointReadsReasoningEffort(t *testing.T) {
	_, repo, cfg, cookie := testAPI(t)
	h := NewRouterWithUsage(cfg, repo, metrics.New())
	repo.groups = []store.UsageGroup{{
		Key: "high",
		UsageTotals: store.UsageTotals{
			Requests:        3,
			TotalTokens:     json.Number("1200"),
			ReasoningTokens: 200,
		},
	}}
	w := request(h, cfg, cookie, "GET", "/api/usage/rollups?group_by=reasoning_effort&limit=5", "")
	if w.Code != 200 {
		t.Fatalf("rollups: %d %s", w.Code, w.Body.String())
	}
	if repo.breakdownGroup != "reasoning_effort" {
		t.Fatalf("group = %q", repo.breakdownGroup)
	}
	if !strings.Contains(w.Body.String(), `"key":"high"`) || !strings.Contains(w.Body.String(), `"reasoning_tokens":200`) {
		t.Fatalf("rollups body = %s", w.Body.String())
	}

	w = request(h, cfg, cookie, "GET", "/api/usage/rollups?group_by=unknown", "")
	if w.Code != 400 {
		t.Fatalf("invalid group: %d %s", w.Code, w.Body.String())
	}

	w = request(h, cfg, cookie, "GET", "/api/overview?include_rollup=1", "")
	if w.Code != 200 {
		t.Fatalf("rollup overview: %d %s", w.Code, w.Body.String())
	}
	w = request(h, cfg, cookie, "GET", "/api/usage/breakdown?group_by=model&include_rollup=1", "")
	if w.Code != 200 {
		t.Fatalf("rollup breakdown: %d %s", w.Code, w.Body.String())
	}
	w = request(h, cfg, cookie, "GET", "/api/usage/timeseries?include_rollup=1&interval=1h", "")
	if w.Code != 200 {
		t.Fatalf("rollup timeseries: %d %s", w.Code, w.Body.String())
	}
	w = request(h, cfg, cookie, "GET", "/api/usage/timeseries?include_rollup=1&interval=5m&from=2020-01-01T00:00:00Z&to=2020-01-02T00:00:00Z", "")
	if w.Code != 400 {
		t.Fatalf("old 5m rollup range: %d %s", w.Code, w.Body.String())
	}
}

// A mistyped flag must fail loudly: silently reading raw rows on an old range
// under-reports instead of erroring.
func TestIncludeRollupParsingIsStrict(t *testing.T) {
	_, repo, cfg, cookie := testAPI(t)
	h := NewRouterWithUsage(cfg, repo, metrics.New())

	for _, value := range []string{"yes", "on", "2", "nope"} {
		w := request(h, cfg, cookie, "GET", "/api/overview?include_rollup="+value, "")
		if w.Code != 400 {
			t.Fatalf("include_rollup=%s: %d %s", value, w.Code, w.Body.String())
		}
	}
	for _, value := range []string{"", "1", "true", "false", "0", "TRUE"} {
		w := request(h, cfg, cookie, "GET", "/api/overview?include_rollup="+value, "")
		if w.Code != 200 {
			t.Fatalf("include_rollup=%s: %d %s", value, w.Code, w.Body.String())
		}
	}
}

// The 5m guard must round the cutoff up like the store, so the documented 400
// boundary is exactly where the store would stop serving rollups.
func TestTimeseriesFiveMinuteGuardUsesRoundedCutoff(t *testing.T) {
	// A real window is what makes the straddling-hour probe reachable: with the
	// default zero the minute-accurate line sits at now, above the rounded
	// cutoff, and the (line, cutoff) interval is empty.
	cfg := config.Config{PublicOrigin: "https://admin.example", SessionSecret: strings.Repeat("s", 32), MasterKey: make([]byte, 32), AllowPrivateUpstreams: true, LocalLoginEnabled: true, SessionTTLHours: 720, OIDCScopes: []string{"openid", "profile", "email"}, StreamUsageInjection: true, UsageRetentionDays: 30}
	_, repo, cookie := testAPIWithConfig(t, cfg)
	h := NewRouterWithUsage(cfg, repo, metrics.New())

	// The handler reads its own clock, so a probe is only meaningful if the
	// boundary did not move while it ran: crossing an hour boundary between the
	// two reads would compare the response against a stale cutoff.
	guard := func(from time.Time) (int, bool) {
		before := store.RollupCutoff(time.Now(), cfg.UsageRetentionDays)
		w := request(h, cfg, cookie, "GET", "/api/usage/timeseries?interval=5m&include_rollup=1&from="+from.Format(time.RFC3339), "")
		after := store.RollupCutoff(time.Now(), cfg.UsageRetentionDays)
		return w.Code, before.Equal(after)
	}

	// The store serves raw rows when from is exactly the rounded cutoff, so the
	// guard must accept that instant. A `!After` comparison instead of `Before`
	// would reject it and is caught only here.
	if code, stable := guard(store.RollupCutoff(time.Now(), cfg.UsageRetentionDays)); stable {
		if code != 200 {
			t.Fatalf("from == cutoff: %d, want 200", code)
		}
	}

	// The hour containing the minute-accurate retention line is below the
	// rounded cutoff, so the guard must reject it. A guard that forgot to round
	// up would accept this instant and only fail later in the store, which is the
	// 503-instead-of-400 drift the handler comment warns about. The probe needs a
	// non-empty (retention line, cutoff) interval, which is empty only when the
	// clock sits exactly on the hour.
	raw := time.Now().UTC().AddDate(0, 0, -cfg.UsageRetentionDays)
	if probe := raw.Add(time.Second); probe.Before(store.RollupCutoff(time.Now(), cfg.UsageRetentionDays)) {
		if code, stable := guard(probe); stable {
			if code != 400 {
				t.Fatalf("from inside the straddling hour: %d, want 400", code)
			}
		}
	}
}

// include_rollup must select the rollup reader and nothing else; a handler that
// ignored the flag would still pass a test that only inspects the payload.
func TestIncludeRollupSelectsTheRollupReader(t *testing.T) {
	_, repo, cfg, cookie := testAPI(t)
	h := NewRouterWithUsage(cfg, repo, metrics.New())

	cases := []struct {
		query string
		raw   func() int
		roll  func() int
	}{
		{"/api/overview", func() int { return repo.overviewRaw }, func() int { return repo.overviewRollup }},
		{"/api/overview?include_rollup=1", func() int { return repo.overviewRaw }, func() int { return repo.overviewRollup }},
		{"/api/usage/timeseries?interval=1h", func() int { return repo.timeseriesRaw }, func() int { return repo.timeseriesRollup }},
		{"/api/usage/timeseries?interval=1h&include_rollup=1", func() int { return repo.timeseriesRaw }, func() int { return repo.timeseriesRollup }},
		{"/api/usage/breakdown?group_by=model", func() int { return repo.breakdownRaw }, func() int { return repo.breakdownRollup }},
		{"/api/usage/breakdown?group_by=model&include_rollup=1", func() int { return repo.breakdownRaw }, func() int { return repo.breakdownRollup }},
	}
	for _, tc := range cases {
		before, beforeRollup := tc.raw(), tc.roll()
		w := request(h, cfg, cookie, "GET", tc.query, "")
		if w.Code != 200 {
			t.Fatalf("%s: %d %s", tc.query, w.Code, w.Body.String())
		}
		wantRollup := strings.Contains(tc.query, "include_rollup=1")
		if got := tc.roll() - beforeRollup; (got == 1) != wantRollup {
			t.Fatalf("%s: rollup reader calls = %d, want rollup=%v", tc.query, got, wantRollup)
		}
		if got := tc.raw() - before; (got == 1) != !wantRollup {
			t.Fatalf("%s: raw reader calls = %d, want raw=%v", tc.query, got, !wantRollup)
		}
	}

	w := request(h, cfg, cookie, "GET", "/api/usage/rollups?group_by=model&limit=7", "")
	if w.Code != 200 || repo.rollupLimit != 7 {
		t.Fatalf("rollups limit forwarded = %d (code %d), want 7", repo.rollupLimit, w.Code)
	}
}
