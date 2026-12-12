package httpapi

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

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
	_, repo, cfg, cookie := testAPI(t)
	h := NewRouterWithUsage(cfg, repo, metrics.New())

	days := cfg.UsageRetentionDays
	if days <= 0 {
		days = 30
	}
	cutoff := time.Now().UTC().AddDate(0, 0, -days)
	if aligned := cutoff.Truncate(time.Hour); !aligned.Equal(cutoff) {
		cutoff = aligned.Add(time.Hour)
	}

	inside := cutoff.Add(time.Hour).Format(time.RFC3339)
	w := request(h, cfg, cookie, "GET", "/api/usage/timeseries?interval=5m&include_rollup=1&from="+inside, "")
	if w.Code != 200 {
		t.Fatalf("inside window: %d %s", w.Code, w.Body.String())
	}

	below := cutoff.Add(-time.Hour).Format(time.RFC3339)
	w = request(h, cfg, cookie, "GET", "/api/usage/timeseries?interval=5m&include_rollup=1&from="+below, "")
	if w.Code != 400 {
		t.Fatalf("below cutoff: %d %s", w.Code, w.Body.String())
	}
}
