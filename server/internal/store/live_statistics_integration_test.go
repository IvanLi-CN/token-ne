package store

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"
)

// A conversation-hour row can contain several models. Reading the row must not
// fan out its counters through the model array: request counts, tokens and cost
// stay one per rollup row, and only the distinct model list expands.
func TestLiveConversationRollupWithMultipleModelsIsNotDoubleCountedIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	now := time.Now().UTC()
	hour := now.Truncate(time.Hour).Add(-(60*24 + time.Duration(uuid.New().ID()%1000)) * time.Hour)
	downstream := uuid.NewString()
	upstream := uuid.NewString()
	prompt := "rollup-multi-model-" + uuid.NewString()[:8]

	if _, err := s.Pool.Exec(ctx, `delete from usage_conversation_rollup_hourly where bucket_start = $1`, hour); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `
insert into usage_conversation_rollup_hourly(
 bucket_start, downstream_key_id, prompt_cache_key, upstream_id, models,
 requests, success_requests, failure_requests, cost_known_requests,
 total_tokens, input_tokens, cached_input_tokens, cached_input_tokens_paired, input_tokens_paired, output_tokens,
 cost_usd, failure_cost_usd, first_occurred_at, last_occurred_at,
 duration_hist, ttft_hist, ttfb_hist, duration_sum_ms, ttft_sum_ms, ttfb_sum_ms)
values($1::timestamptz, $2::uuid, $3, $4::uuid, array['model-a','model-b'],
 10, 9, 1, 10, 1000, 600, 300, 300, 600, 400,
 0.05, 0.01, $1::timestamptz, $1::timestamptz + interval '1 hour',
 array_fill(0::bigint, array[23]), array_fill(0::bigint, array[23]), array_fill(0::bigint, array[23]), 0, 0, 0)`,
		hour, downstream, prompt, upstream); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_conversation_rollup_hourly where bucket_start = $1`, hour)
	})

	key := AffinityKey{DownstreamKeyID: downstream, PromptCacheKey: prompt}
	usage, err := s.LiveConversationUsage(ctx, []AffinityKey{key}, hour, hour.Add(time.Hour), now)
	if err != nil {
		t.Fatal(err)
	}
	got, ok := usage[key]
	if !ok {
		t.Fatalf("missing conversation usage for %+v", key)
	}
	if got.Requests != 10 || got.SuccessRequests != 9 || got.FailureRequests != 1 ||
		got.TotalTokens != 1000 || got.InputTokens != 600 || got.CachedInputTokens != 300 ||
		got.OutputTokens != 400 || got.CostUSD == nil || *got.CostUSD != 0.05 {
		t.Fatalf("conversation usage = %+v", got)
	}
	if !reflect.DeepEqual(got.Models, []string{"model-a", "model-b"}) {
		t.Fatalf("conversation models = %v", got.Models)
	}

	rows, _, err := s.LiveUpstreamConversationPage(ctx, upstream, hour, hour.Add(time.Hour), now, "", "", 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 {
		t.Fatalf("upstream conversation rows = %d, want 1", len(rows))
	}
	row := rows[0]
	if row.Requests != 10 || row.SuccessRequests != 9 || row.FailureRequests != 1 ||
		row.TotalTokens != 1000 || row.CachedInputTokens != 300 ||
		row.CostUSD == nil || *row.CostUSD != 0.05 ||
		!reflect.DeepEqual(row.Models, []string{"model-a", "model-b"}) {
		t.Fatalf("upstream conversation row = %+v", row)
	}
}

func TestLiveConversationUsageBoundaryHourIntegration(t *testing.T) {
	s, keyID, modelID, upstream := affinityIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	s.UsageRetentionDays = 1
	now := time.Date(2026, 12, 21, 12, 30, 0, 0, time.UTC)
	from := now.Add(-24 * time.Hour)
	to := now
	boundaryHour := from.Truncate(time.Hour)
	prompt := "boundary-" + uuid.NewString()[:8]
	if _, err := s.Pool.Exec(ctx, `delete from usage_conversation_rollup_hourly where bucket_start = $1`, boundaryHour); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `
insert into usage_conversation_rollup_hourly(
 bucket_start, downstream_key_id, prompt_cache_key, upstream_id, models,
 requests, success_requests, failure_requests, cost_known_requests,
 total_tokens, input_tokens, cached_input_tokens, cached_input_tokens_paired, input_tokens_paired, output_tokens,
 cost_usd, failure_cost_usd, first_occurred_at, last_occurred_at,
 duration_hist, ttft_hist, ttfb_hist, duration_sum_ms, ttft_sum_ms, ttfb_sum_ms)
values($1::timestamptz, $2::uuid, $3, $4::uuid, array[$5],
 100, 100, 0, 100, 1000, 600, 300, 300, 600, 400,
 0.5, 0, $1::timestamptz, $1::timestamptz + interval '1 hour',
 array_fill(0::bigint, array[23]), array_fill(0::bigint, array[23]), array_fill(0::bigint, array[23]), 0, 0, 0)`,
		boundaryHour, keyID, prompt, upstream, modelID); err != nil {
		t.Fatal(err)
	}
	ids := make([]string, 0, 3)
	for _, at := range []time.Time{
		from.Add(-15 * time.Minute),
		from.Add(15 * time.Minute),
		from.Add(45 * time.Minute),
	} {
		id := uuid.NewString()
		ids = append(ids, id)
		if _, err := s.Pool.Exec(ctx, `insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,downstream_key_id,upstream_id,endpoint,requested_model,resolved_model,prompt_cache_key,stream,outcome,request_count,success_count,failure_count,total_tokens)
values($1::uuid,$2,$3,'test','test',$4::uuid,$5::uuid,'/v1/chat/completions',$6,$6,$7,false,'success',1,1,0,10)`,
			id, "boundary-"+uuid.NewString()[:8], at, keyID, upstream, modelID, prompt); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_conversation_rollup_hourly where bucket_start = $1`, boundaryHour)
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_events where event_id=any($1::uuid[])`, ids)
	})
	usage, err := s.LiveConversationUsage(ctx, []AffinityKey{{DownstreamKeyID: keyID, PromptCacheKey: prompt}}, from, to, now)
	if err != nil {
		t.Fatal(err)
	}
	if got := usage[AffinityKey{DownstreamKeyID: keyID, PromptCacheKey: prompt}].Requests; got != 101 {
		t.Fatalf("boundary-hour requests = %d, want 101 (rollup boundary hour + raw cutoff tail)", got)
	}
}

func TestLiveConversationUsagePromptOnlyIntegration(t *testing.T) {
	s, _, modelID, upstream := affinityIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	now := time.Now().UTC().Truncate(time.Microsecond)
	prompt := "prompt-only-" + uuid.NewString()[:8]
	id := uuid.NewString()
	if _, err := s.Pool.Exec(ctx, `insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,downstream_key_id,upstream_id,endpoint,requested_model,resolved_model,prompt_cache_key,stream,outcome,request_count,success_count,failure_count,total_tokens)
values($1::uuid,$2,$3,'test','test',null,$4::uuid,'/v1/chat/completions',$5,$5,$6,false,'success',1,1,0,10)`,
		id, "prompt-only-"+uuid.NewString()[:8], now.Add(-time.Minute), upstream, modelID, prompt); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_events where event_id=$1::uuid`, id)
	})
	key := AffinityKey{DownstreamKeyID: "", PromptCacheKey: prompt}
	usage, err := s.LiveConversationUsage(ctx, []AffinityKey{key}, now.Add(-5*time.Minute), now, now)
	if err != nil {
		t.Fatal(err)
	}
	if got := usage[key].Requests; got != 1 {
		t.Fatalf("prompt-only requests = %d, want 1", got)
	}
	recent, err := s.LiveConversationRecent(ctx, []AffinityKey{key}, now.Add(-5*time.Minute), now, now, 3)
	if err != nil {
		t.Fatal(err)
	}
	if got := len(recent[key]); got != 1 {
		t.Fatalf("prompt-only recent rows = %d, want 1", got)
	}
	rows, more, err := s.LiveUpstreamConversationPage(ctx, upstream, now.Add(-5*time.Minute), now, now, "", "", 10)
	if err != nil {
		t.Fatal(err)
	}
	if more {
		t.Fatal("prompt-only upstream page unexpectedly truncated")
	}
	found := false
	for _, row := range rows {
		if row.DownstreamKeyID == "" && row.PromptCacheKey == prompt && row.Requests == 1 {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("prompt-only upstream conversation rows = %+v", rows)
	}
}
