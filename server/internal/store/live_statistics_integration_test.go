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
