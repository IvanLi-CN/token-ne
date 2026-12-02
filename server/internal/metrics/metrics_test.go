package metrics

import (
	"context"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
)

func TestMetricsLabelsAreBoundedAndOmitIdentities(t *testing.T) {
	r := New()
	d := 100
	stream, endpoint := true, "/v1/chat/completions"
	result := usage.Result{Inserted: []usage.AcceptedEvent{{Event: usage.Event{
		EventID: "0193f0c2-7b1a-7c3e-9f00-000000000001", RequestID: "private-request",
		CoreVersion: strPtr("0.2.0"), CoreInstance: strPtr("0193f0c2-7b1a-7c3e-9f00-000000000002"),
		RequestedModel: strPtr("gpt-5"), Endpoint: &endpoint, Stream: &stream, Outcome: "success",
		AttemptCount: 2, Duration: &d,
	}, ModelLabel: "gpt-5", VersionLabel: "0.2.0", UpstreamLabel: "primary"}}}
	r.Committed(result, time.Millisecond, time.Now())
	r.OIDCLogin("success")
	r.OIDCDiscovery("failure")
	page := httptest.NewRecorder()
	r.Handler("secret", nil)(page, httptest.NewRequest("GET", "/metrics", nil))
	if page.Code != 401 {
		t.Fatalf("unauthenticated metrics returned %d", page.Code)
	}
	req := httptest.NewRequest("GET", "/metrics", nil)
	req.Header.Set("Authorization", "Bearer secret")
	page = httptest.NewRecorder()
	r.Handler("secret", nil)(page, req)
	body := page.Body.String()
	if !strings.Contains(body, `token_ne_proxy_requests_total{core_version="0.2.0",model="gpt-5",upstream="primary",status="unknown",stream="true"} 1`) {
		t.Fatal("missing proxy request sample")
	}
	if strings.Contains(body, "private-request") || strings.Contains(body, "event_id") || strings.Contains(body, "core_instance=") || strings.Contains(body, "api_key") {
		t.Fatalf("identity leaked into labels: %s", body)
	}
	if !strings.Contains(body, "token_ne_proxy_request_duration_seconds_bucket") {
		t.Fatal("histogram buckets absent")
	}
	if !strings.Contains(body, `token_ne_admin_oidc_login_total{result="success"} 1`) || !strings.Contains(body, `token_ne_admin_oidc_discovery_total{result="failure"} 1`) {
		t.Fatal("OIDC metrics absent")
	}
	if body == "" {
		t.Fatal("metrics body empty")
	}
}

func strPtr(s string) *string { return &s }

func TestCoreAndCaddyMetricsAreExported(t *testing.T) {
	r := New()
	r.ObserveCoreConfig(Core{Version: "0.2.0", Instance: "i1"}, "cache", "invalid", true)
	r.ObserveCaddyApply(false)
	r.ObserveAffinityInvalidate("ok")
	cores := []Core{{Version: "0.2.0", Instance: "i1", State: "running", Weight: 10}}
	page := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/metrics", nil)
	req.Header.Set("Authorization", "Bearer secret")
	r.Handler("secret", &staticSource{cores: cores})(page, req)
	body := page.Body.String()
	for _, want := range []string{
		`token_ne_core_config_source{version="0.2.0",instance="i1",source="cache"} 1`,
		`token_ne_core_config_override_active{version="0.2.0",instance="i1"} 1`,
		`token_ne_core_config_signature_invalid_total{version="0.2.0",instance="i1"} 1`,
		`token_ne_caddy_apply_total{result="error"} 1`,
		`token_ne_affinity_invalidate_total{result="ok"} 1`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing %s in %s", want, body)
		}
	}
}

func TestObserveAffinityInvalidateIsConcurrentSafe(t *testing.T) {
	r := New()
	var wait sync.WaitGroup
	for range 100 {
		wait.Go(func() { r.ObserveAffinityInvalidate("ok") })
	}
	wait.Wait()
	page := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/metrics", nil)
	req.Header.Set("Authorization", "Bearer secret")
	r.Handler("secret", &staticSource{})(page, req)
	if !strings.Contains(page.Body.String(), `token_ne_affinity_invalidate_total{result="ok"} 100`) {
		t.Fatalf("affinity invalidation counter lost updates: %s", page.Body.String())
	}
}

type staticSource struct{ cores []Core }

func (s *staticSource) UsageMetricCores(context.Context) ([]Core, error) { return s.cores, nil }
func (s *staticSource) UsageMetricPool() map[string]int32                { return nil }

func TestCoreAutoPruneMetricHasBoundedResults(t *testing.T) {
	r := New()
	for _, result := range []string{"success", "failed", "blocked", "labels_incomplete", "instance-0193f0c2", ""} {
		r.ObserveCoreAutoPrune(result)
	}
	page := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/metrics", nil)
	req.Header.Set("Authorization", "Bearer secret")
	r.Handler("secret", nil)(page, req)
	body := page.Body.String()
	for _, want := range []string{
		`token_ne_core_auto_prune_total{result="success"} 1`,
		// An unrecognised value is folded into the bounded failure bucket rather
		// than becoming its own label.
		`token_ne_core_auto_prune_total{result="failed"} 3`,
		`token_ne_core_auto_prune_total{result="blocked"} 1`,
		`token_ne_core_auto_prune_total{result="labels_incomplete"} 1`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing %s in %s", want, body)
		}
	}
	if strings.Contains(body, "0193f0c2") || strings.Count(body, "core_auto_prune_total{") != 4 {
		t.Fatalf("unbounded auto-prune labels: %s", body)
	}
}

func TestEgressMetricsStayBoundedAndSkipDirectEgress(t *testing.T) {
	r := New()
	proxyID := "0193f0c2-7b1a-7c3e-9f00-000000000008"
	mode, direct := "proxy", "direct"
	class := "connect_error"
	r.Committed(usage.Result{Inserted: []usage.AcceptedEvent{
		{Event: usage.Event{EgressMode: &mode, EgressProxyID: &proxyID, Outcome: "success", AttemptCount: 1, ErrorClass: &class}, VersionLabel: "0.2.0"},
		{Event: usage.Event{EgressMode: &direct, Outcome: "success", AttemptCount: 1}, VersionLabel: "0.2.0"},
		{Event: usage.Event{Outcome: "success", AttemptCount: 1}, VersionLabel: "0.2.0"},
	}}, 0, time.Now())
	r.ObserveXrayReconcile("success")
	r.ObserveXrayReconcile("unreachable")
	r.ProxySubscriptionRefresh("succeeded", "scheduled", time.Second, 2, 1, 0, 0, 1)
	r.ProxySubscriptionFetchError("proxy_subscription_fetch_timeout")
	r.ScheduledTaskLeaseConflict("proxy.subscription.refresh")
	r.EgressPortAllocationFailure()
	// An unknown state must not create an unbounded label.
	r.ObserveEgressProxyStates(map[string]int{"ready": 2, "bogus": 1})

	page := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/metrics", nil)
	req.Header.Set("Authorization", "Bearer secret")
	r.Handler("secret", nil)(page, req)
	body := page.Body.String()
	for _, want := range []string{
		`token_ne_egress_proxy_requests_total{proxy="` + proxyID + `",core_version="0.2.0"} 1`,
		`token_ne_egress_proxy_connect_errors_total{proxy="` + proxyID + `",class="connect_error"} 1`,
		`token_ne_egress_proxy_state{state="ready"} 2`,
		`token_ne_egress_proxy_state{state="degraded"} 1`,
		`token_ne_xray_reconcile_total{result="success"} 1`,
		`token_ne_xray_reconcile_total{result="unreachable"} 1`,
		`token_ne_proxy_subscription_refresh_total{result="succeeded",trigger="scheduled"} 1`,
		`token_ne_proxy_subscription_refresh_nodes_total{change="discovered"} 2`,
		`token_ne_proxy_subscription_fetch_errors_total{class="proxy_subscription_fetch_timeout"} 1`,
		`token_ne_scheduled_task_lease_conflicts_total{kind="proxy.subscription.refresh"} 1`,
		`token_ne_egress_port_allocation_failures_total 1`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing %s in %s", want, body)
		}
	}
	if strings.Contains(body, "state=\"bogus\"") {
		t.Fatalf("unbounded egress state label: %s", body)
	}

	// The gauge reports the current state, not a running total: a second pass with
	// the same two profiles must still read 2, not 4.
	r.ObserveEgressProxyStates(map[string]int{"ready": 2})
	page = httptest.NewRecorder()
	r.Handler("secret", nil)(page, req)
	if !strings.Contains(page.Body.String(), `token_ne_egress_proxy_state{state="ready"} 2`) {
		t.Fatalf("the state gauge accumulated across passes: %s", page.Body.String())
	}
}

func TestSpoolAttachmentAndRequestThroughputMetrics(t *testing.T) {
	r := New()
	attached, detached := true, false
	requests := int64(42)
	cores := []Core{
		{Version: "1.5.2", Instance: "a", State: "running", Weight: 100, SpoolAttached: &attached, RequestsTotal: &requests},
		{Version: "1.5.2", Instance: "b", State: "running", Weight: 100, SpoolAttached: &detached},
		{Version: "1.5.2", Instance: "c", State: "stopped", Weight: 0, SpoolAttached: &detached},
		// An older core omits both fields during a rolling upgrade.
		{Version: "1.5.1", Instance: "d", State: "running", Weight: 0},
	}
	r.Committed(usage.Result{Inserted: []usage.AcceptedEvent{{Event: usage.Event{
		EventID: "0193f0c2-7b1a-7c3e-9f00-000000000001", RequestID: "req", Outcome: "success", AttemptCount: 1,
	}}}}, 0, time.Now())
	page := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/metrics", nil)
	req.Header.Set("Authorization", "Bearer secret")
	r.Handler("secret", &staticSource{cores: cores})(page, req)
	body := page.Body.String()
	for _, want := range []string{
		`token_ne_serving_cores_unattached 1`,
		`token_ne_core_spool_attached{version="1.5.2",instance="a"} 1`,
		`token_ne_core_spool_attached{version="1.5.2",instance="b"} 0`,
		`token_ne_core_requests_total{version="1.5.2",instance="a"} 42`,
		"token_ne_usage_last_accepted_timestamp_seconds ",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing %s in %s", want, body)
		}
	}
	// A stopped core and an older core that reports nothing do not inflate the
	// serving-unattached count.
	if strings.Count(body, `token_ne_serving_cores_unattached 1`) != 1 {
		t.Fatalf("serving-unattached gauge repeated: %s", body)
	}
}
