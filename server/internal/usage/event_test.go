package usage

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

const eventFixture = `{"protocol_version":1,"message_id":"0193f0c2-7b1a-7c3e-9f00-000000000006","sent_at":"2026-11-21T10:00:00Z","type":"usage_batch","payload":{"batch_id":"0193f0c2-7b1a-7c3e-9f00-000000000007","core_instance_id":"0193f0c2-7b1a-7c3e-9f00-000000000002","events":[{"event_id":"0193f0c2-7b1a-7c3e-9f00-000000000001","request_id":"req_1","occurred_at":"2026-11-21T09:59:59Z","core_version":"0.2.0","core_instance":"0193f0c2-7b1a-7c3e-9f00-000000000002","endpoint":"/v1/chat/completions","stream":true,"outcome":"success","attempt_count":1,"input_tokens":3,"cached_input_tokens":1,"output_tokens":2,"total_tokens":99,"duration_ms":1}]}}`

func TestDecodeUsageBatchAndEventPath(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	h := func(b []byte) (Batch, *Problem) {
		return Decode(b, "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	}
	batch, p := h([]byte(eventFixture))
	if p != nil || len(batch.Events) != 1 {
		t.Fatalf("valid batch: batch=%#v problem=%#v", batch, p)
	}
	if !batch.Events[0].NormalizeTotal() || *batch.Events[0].TotalTokens != 5 {
		t.Fatal("input plus output must override inconsistent total")
	}
	invalid := strings.Replace(eventFixture, `"core_instance":"0193f0c2-7b1a-7c3e-9f00-000000000002"`, `"core_instance":"0193f0c2-7b1a-7c3e-9f00-000000000003"`, 1)
	_, p = h([]byte(invalid))
	if p == nil || p.Status != 422 || p.Path != "events[0].core_instance" {
		t.Fatalf("expected precise 422 path, got %#v", p)
	}
	_, p = Decode([]byte(eventFixture), "wrong", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	if p == nil || p.Status != 400 {
		t.Fatal("header/message mismatch must be malformed")
	}
}

func TestDecodeLimitsAndBatchDuplicateIDs(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	var envelope map[string]any
	if err := json.Unmarshal([]byte(eventFixture), &envelope); err != nil {
		t.Fatal(err)
	}
	payload := envelope["payload"].(map[string]any)
	event := payload["events"].([]any)[0]
	payload["events"] = []any{event, event}
	body, _ := json.Marshal(envelope)
	_, p := Decode(body, "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	if p == nil || p.Status != 422 || p.Path != "events[1].event_id" {
		t.Fatalf("duplicate path: %#v", p)
	}
	payload["events"] = make([]any, 1001)
	body, _ = json.Marshal(envelope)
	_, p = Decode(body, "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	if p == nil || p.Status != 413 {
		t.Fatalf("expected event limit 413, got %#v", p)
	}
}

func TestDecodeLatencyAliases(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	decode := func(mutate func(map[string]any)) (Batch, *Problem) {
		var envelope map[string]any
		if err := json.Unmarshal([]byte(eventFixture), &envelope); err != nil {
			t.Fatal(err)
		}
		event := envelope["payload"].(map[string]any)["events"].([]any)[0].(map[string]any)
		mutate(event)
		body, _ := json.Marshal(envelope)
		return Decode(body, "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	}
	batch, p := decode(func(e map[string]any) {
		e["upstream_ttfb_ms"] = 7
		e["upstream_duration_ms"] = 8
	})
	if p != nil || batch.Events[0].AttemptTTFB == nil || *batch.Events[0].AttemptTTFB != 7 ||
		batch.Events[0].AttemptDuration == nil || *batch.Events[0].AttemptDuration != 8 {
		t.Fatalf("legacy aliases must fill attempt fields: batch=%#v problem=%#v", batch, p)
	}
	_, p = decode(func(e map[string]any) {
		e["upstream_ttfb_ms"] = 7
		e["attempt_ttfb_ms"] = 9
	})
	if p == nil || p.Status != 422 || p.Path != "events[0].attempt_ttfb_ms" {
		t.Fatalf("conflicting latency aliases must be rejected: %#v", p)
	}
	batch, p = decode(func(e map[string]any) {
		e["attempt_ttfb_ms"] = 7
		e["upstream_ttfb_ms"] = 7
		e["attempt_duration_ms"] = 8
		e["upstream_duration_ms"] = 8
	})
	if p != nil || batch.Events[0].AttemptTTFB == nil || *batch.Events[0].AttemptTTFB != 7 ||
		batch.Events[0].AttemptDuration == nil || *batch.Events[0].AttemptDuration != 8 {
		t.Fatalf("equal latency aliases must be accepted: batch=%#v problem=%#v", batch, p)
	}
	_, p = decode(func(e map[string]any) {
		e["upstream_duration_ms"] = 8
		e["attempt_duration_ms"] = 9
	})
	if p == nil || p.Status != 422 || p.Path != "events[0].attempt_duration_ms" {
		t.Fatalf("conflicting duration aliases must be rejected: %#v", p)
	}
}

// The prompt cache key is metadata: empty and NUL-bearing values become absent,
// an overlong value is truncated, and none of those cases reject the event.
func TestDecodeNormalizesPromptCacheKey(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	decode := func(value string) (Batch, *Problem) {
		body := strings.Replace(eventFixture, `"duration_ms":1`, `"duration_ms":1,"prompt_cache_key":`+value, 1)
		return Decode([]byte(body), "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	}
	batch, p := decode(`""`)
	if p != nil || batch.Events[0].PromptCacheKey != nil {
		t.Fatalf("empty key must normalize to null: %#v", p)
	}
	batch, p = decode(`"\u0000abc"`)
	if p != nil || batch.Events[0].PromptCacheKey != nil {
		t.Fatalf("NUL key must not reject or survive: %#v", p)
	}
	long := strings.Repeat("界", 300)
	batch, p = decode(`"` + long + `"`)
	if p != nil || batch.Events[0].PromptCacheKey == nil || len([]rune(*batch.Events[0].PromptCacheKey)) != PromptCacheKeyMaxRunes {
		t.Fatalf("overlong key must truncate to %d runes: %#v", PromptCacheKeyMaxRunes, p)
	}
	batch, p = decode(`" conv "`)
	if p != nil || batch.Events[0].PromptCacheKey == nil || *batch.Events[0].PromptCacheKey != "conv" {
		t.Fatalf("surrounding whitespace must be trimmed: %#v", p)
	}
	boundary := strings.Repeat("a", 255) + " b"
	batch, p = decode(`"` + boundary + `"`)
	if p != nil || batch.Events[0].PromptCacheKey == nil || *batch.Events[0].PromptCacheKey != strings.Repeat("a", 255) {
		t.Fatalf("truncation boundary must be idempotent: %#v", p)
	}
}

func TestDecodeAcceptsAffinityOnZeroAttempt(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	body := strings.Replace(eventFixture, `"outcome":"success","attempt_count":1`, `"outcome":"local_error","attempt_count":0,"affinity_source":"disabled"`, 1)
	batch, p := Decode([]byte(body), "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	if p != nil || len(batch.Events) != 1 || batch.Events[0].AffinitySource == nil || *batch.Events[0].AffinitySource != "disabled" {
		t.Fatalf("zero-attempt affinity facts must not reject the event: %#v", p)
	}
}

func TestDecodeUpstreamErrorDetail(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	decode := func(mutate func(map[string]any)) (Batch, *Problem) {
		var envelope map[string]any
		if err := json.Unmarshal([]byte(eventFixture), &envelope); err != nil {
			t.Fatal(err)
		}
		event := envelope["payload"].(map[string]any)["events"].([]any)[0].(map[string]any)
		mutate(event)
		body, _ := json.Marshal(envelope)
		return Decode(body, "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	}
	batch, p := decode(func(e map[string]any) {
		e["outcome"] = "upstream_error"
		e["error_class"] = "upstream_stream_error"
		e["upstream_error_code"] = "gateway_concurrency_limit"
		e["upstream_error_type"] = "rate_limit_error"
		e["upstream_error_message"] = "Concurrency limit exceeded for user, please retry later"
	})
	if p != nil {
		t.Fatalf("valid upstream detail rejected: %#v", p)
	}
	event := batch.Events[0]
	if event.UpstreamErrorCode == nil || *event.UpstreamErrorCode != "gateway_concurrency_limit" ||
		event.UpstreamErrorType == nil || *event.UpstreamErrorType != "rate_limit_error" ||
		event.UpstreamErrorMessage == nil || *event.UpstreamErrorMessage != "Concurrency limit exceeded for user, please retry later" {
		t.Fatalf("upstream detail not decoded: %#v", event)
	}
	_, p = decode(func(e map[string]any) {
		e["upstream_error_code"] = strings.Repeat("c", 129)
	})
	if p == nil || p.Status != 422 || p.Path != "events[0].upstream_error_code" {
		t.Fatalf("overlong upstream code path: %#v", p)
	}
	_, p = decode(func(e map[string]any) {
		e["upstream_error_code"] = "gateway_concurrency_limit"
	})
	if p == nil || p.Status != 422 || p.Path != "events[0].upstream_error_code" {
		t.Fatalf("success with upstream detail must be rejected: %#v", p)
	}
}

func TestDecodeRewrittenCode(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	decode := func(mutate func(map[string]any)) (Batch, *Problem) {
		var envelope map[string]any
		if err := json.Unmarshal([]byte(eventFixture), &envelope); err != nil {
			t.Fatal(err)
		}
		event := envelope["payload"].(map[string]any)["events"].([]any)[0].(map[string]any)
		mutate(event)
		body, _ := json.Marshal(envelope)
		return Decode(body, "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	}
	batch, p := decode(func(e map[string]any) {
		e["outcome"] = "upstream_error"
		e["error_class"] = "upstream_http_error"
		e["http_status"] = 503
		e["status_rewritten_from"] = 429
		e["rewritten_code"] = "upstream_rate_limited"
	})
	if p != nil {
		t.Fatalf("valid rewritten code rejected: %#v", p)
	}
	if got := batch.Events[0].RewrittenCode; got == nil || *got != "upstream_rate_limited" {
		t.Fatalf("rewritten code not decoded: %#v", batch.Events[0].RewrittenCode)
	}
	_, p = decode(func(e map[string]any) {
		e["rewritten_code"] = strings.Repeat("c", 129)
	})
	if p == nil || p.Status != 422 || p.Path != "events[0].rewritten_code" {
		t.Fatalf("overlong rewritten code path: %#v", p)
	}
	_, p = decode(func(e map[string]any) {
		e["rewritten_code"] = "upstream_rate_limited"
	})
	if p == nil || p.Status != 422 || p.Path != "events[0].rewritten_code" {
		t.Fatalf("success with rewritten code must be rejected: %#v", p)
	}
}

func TestDecodeRejectsStatusRewriteForLocalFailure(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	var envelope map[string]any
	if err := json.Unmarshal([]byte(eventFixture), &envelope); err != nil {
		t.Fatal(err)
	}
	event := envelope["payload"].(map[string]any)["events"].([]any)[0].(map[string]any)
	event["outcome"] = "local_error"
	event["attempt_count"] = 0
	event["http_status"] = 503
	event["status_rewritten_from"] = 500
	event["error_class"] = "local_validation_error"
	body, _ := json.Marshal(envelope)
	_, p := Decode(body, "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	if p == nil || p.Status != 422 || p.Path != "events[0].status_rewritten_from" {
		t.Fatalf("local failure must not claim an upstream status: %#v", p)
	}
}

func TestDecodeReasoningEffort(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	decode := func(mutate func(map[string]any)) (Batch, *Problem) {
		var envelope map[string]any
		if err := json.Unmarshal([]byte(eventFixture), &envelope); err != nil {
			t.Fatal(err)
		}
		event := envelope["payload"].(map[string]any)["events"].([]any)[0].(map[string]any)
		mutate(event)
		body, _ := json.Marshal(envelope)
		return Decode(body, "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	}
	batch, p := decode(func(e map[string]any) {
		e["reasoning_effort"] = "high"
	})
	if p != nil {
		t.Fatalf("valid reasoning effort rejected: %#v", p)
	}
	if got := batch.Events[0].ReasoningEffort; got == nil || *got != "high" {
		t.Fatalf("reasoning effort not decoded: %#v", batch.Events[0].ReasoningEffort)
	}
	_, p = decode(func(e map[string]any) {
		e["reasoning_effort"] = strings.Repeat("e", 65)
	})
	if p == nil || p.Status != 422 || p.Path != "events[0].reasoning_effort" {
		t.Fatalf("overlong reasoning effort path: %#v", p)
	}
	batch, p = decode(func(e map[string]any) {
		e["reasoning_effort"] = ""
	})
	if p != nil {
		t.Fatalf("empty reasoning effort must be accepted: %#v", p)
	}
	if got := batch.Events[0].ReasoningEffort; got == nil || *got != "" {
		t.Fatalf("empty reasoning effort must round-trip as empty: %#v", batch.Events[0].ReasoningEffort)
	}
}

func TestDecodeAcceptsTierPreference(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	body := strings.Replace(eventFixture, `"outcome":"success","attempt_count":1`, `"outcome":"success","attempt_count":1,"affinity_source":"tier_preference","affinity_epoch":1,"affinity_generation":2`, 1)
	batch, p := Decode([]byte(body), "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	if p != nil || len(batch.Events) != 1 || batch.Events[0].AffinitySource == nil || *batch.Events[0].AffinitySource != "tier_preference" {
		t.Fatalf("tier preference must be accepted: %#v", p)
	}
}

func TestDecodeAttemptsAndRouteTrace(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	decode := func(mutate func(map[string]any)) (Batch, *Problem) {
		var envelope map[string]any
		if err := json.Unmarshal([]byte(eventFixture), &envelope); err != nil {
			t.Fatal(err)
		}
		event := envelope["payload"].(map[string]any)["events"].([]any)[0].(map[string]any)
		event["upstream_id"] = "0193f0c2-7b1a-7c3e-9f00-000000000004"
		event["attempt_count"] = 1
		event["attempts"] = []any{map[string]any{
			"attempt_index": 1, "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004",
			"upstream_model": "m", "egress_mode": "direct",
			"started_at": "2026-11-21T09:59:59Z", "retry": false, "terminal": true,
		}}
		event["route_trace"] = map[string]any{
			"requested_model": "m", "resolved_model": "m",
			"candidates": []any{map[string]any{
				"upstream_id":    "0193f0c2-7b1a-7c3e-9f00-000000000004",
				"upstream_model": "m", "tier": "primary", "order": 1,
				"state": "available", "selected": true, "reason_code": "affinity_exact_binding",
			}},
			"excluded": []any{},
		}
		if mutate != nil {
			mutate(event)
		}
		body, _ := json.Marshal(envelope)
		return Decode(body, "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	}
	batch, p := decode(nil)
	if p != nil {
		t.Fatalf("valid attempts: %#v", p)
	}
	candidate := batch.Events[0].Route.Candidates[0]
	if candidate.Tier != "primary" || candidate.Order != 1 || candidate.ReasonCode != "affinity_exact_binding" {
		t.Fatalf("route candidate fields: %#v", candidate)
	}
	if _, p := decode(func(e map[string]any) {
		e["attempts"].([]any)[0].(map[string]any)["terminal"] = false
	}); p == nil || p.Path != "events[0].attempts[0].terminal" {
		t.Fatalf("terminal path: %#v", p)
	}
	if _, p := decode(func(e map[string]any) { e["attempt_count"] = 2 }); p == nil || p.Path != "events[0].attempts" {
		t.Fatalf("count path: %#v", p)
	}
	if _, p := decode(func(e map[string]any) {
		e["attempts"].([]any)[0].(map[string]any)["upstream_model"] = "bad\x00model"
	}); p == nil || p.Path != "events[0].attempts[0].upstream_model" {
		t.Fatalf("attempt NUL path: %#v", p)
	}
	if _, p := decode(func(e map[string]any) {
		e["route_trace"].(map[string]any)["candidates"].([]any)[0].(map[string]any)["order"] = 0
	}); p == nil || p.Path != "events[0].route.candidates[0].order" {
		t.Fatalf("candidate order path: %#v", p)
	}
	if _, p := decode(func(e map[string]any) {
		e["route_trace"].(map[string]any)["requested_model"] = "bad\x00model"
	}); p == nil || p.Path != "events[0].route.requested_model" {
		t.Fatalf("route model NUL path: %#v", p)
	}
	if _, p := decode(func(e map[string]any) {
		e["route_trace"].(map[string]any)["resolution"] = map[string]any{
			"decision": map[string]any{"code": "bad\x00code"},
		}
	}); p == nil || p.Path != "events[0].route.resolution" {
		t.Fatalf("route resolution NUL path: %#v", p)
	}
}

func TestDecodeRejectionOnlyBatch(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	decode := func(mutate func(map[string]any)) (Batch, *Problem) {
		var envelope map[string]any
		if err := json.Unmarshal([]byte(eventFixture), &envelope); err != nil {
			t.Fatal(err)
		}
		payload := envelope["payload"].(map[string]any)
		payload["events"] = []any{}
		payload["rejections"] = []any{map[string]any{
			"occurred_at": "2026-11-21T09:59:59Z", "request_id": "req_r",
			"reason": "no_upstream_available", "http_status": 503,
			"requested_model": "m", "endpoint": "/v1/chat/completions",
		}}
		if mutate != nil {
			mutate(payload)
		}
		body, _ := json.Marshal(envelope)
		return Decode(body, "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	}
	batch, p := decode(nil)
	if p != nil || len(batch.Rejections) != 1 || batch.Rejections[0].Count != 1 {
		t.Fatalf("rejection batch: %#v %#v", batch, p)
	}
	if _, p := decode(func(payload map[string]any) {
		payload["rejections"].([]any)[0].(map[string]any)["http_status"] = 99
	}); p == nil || p.Path != "rejections[0].http_status" {
		t.Fatalf("rejection status path: %#v", p)
	}
	if _, p := decode(func(payload map[string]any) {
		payload["rejections"].([]any)[0].(map[string]any)["count"] = 0
	}); p == nil || p.Path != "rejections[0].count" {
		t.Fatalf("rejection zero count path: %#v", p)
	}
	if _, p := decode(func(payload map[string]any) {
		payload["rejections"].([]any)[0].(map[string]any)["requested_model"] = "bad\x00model"
	}); p == nil || p.Path != "rejections[0].requested_model" {
		t.Fatalf("rejection NUL path: %#v", p)
	}
	if _, p := decode(func(payload map[string]any) {
		payload["rejections"].([]any)[0].(map[string]any)["endpoint"] = strings.Repeat("x", 257)
	}); p == nil || p.Path != "rejections[0].endpoint" {
		t.Fatalf("rejection endpoint length path: %#v", p)
	}
}
