package httpapi

import (
	"encoding/json"
	"strings"
	"testing"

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
