package store

import (
	"context"
	"crypto/sha256"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestUsageOverviewUsesRollupCountsAndImportedLatencyIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	cleanPriceState(t, ctx, s, []string{}, nil, instance, version)

	now := time.Now().UTC().Add(2 * time.Hour)
	gateway := testEvent(instance, version, "usage-overview-"+suffix, nil, 100, 0, 100)
	gateway.OccurredAt = now.Add(-time.Minute)
	gateway.Duration = intPtr(100)
	gateway.TTFT = intPtr(10)
	ingestOne(t, ctx, s, instance, gateway)

	imported := "imported-" + suffix
	if _, err := s.Pool.Exec(ctx, `
insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,endpoint,requested_model,stream,outcome,source,request_count,total_tokens,cost_usd,attempt_count,duration_ms,ttft_ms)
values($1,$2,$3,$4,$5,'/v1/chat/completions',$6,false,'success',$7,5,1000,0.01,0,null,null)`,
		uuid.NewString(), "rollup:"+suffix, now.Add(-30*time.Second), version, instance, "usage-overview-"+suffix, imported); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `
insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,endpoint,requested_model,stream,outcome,source,request_count,total_tokens,cost_usd,attempt_count,duration_ms,ttft_ms)
values($1,$2,$3,$4,$5,'/v1/chat/completions',$6,false,'success',$7,1,1000,0.01,0,500,50)`,
		uuid.NewString(), "imported-"+suffix, now.Add(-20*time.Second), version, instance, "usage-overview-"+suffix, imported); err != nil {
		t.Fatal(err)
	}

	overview, err := s.UsageOverview(ctx, UsageRange{From: now.Add(-2 * time.Minute), To: now.Add(time.Minute)})
	if err != nil {
		t.Fatal(err)
	}
	if overview.Requests != 7 || overview.LatencySamples != 2 || overview.P95Latency == nil || *overview.P95Latency != 500 {
		t.Fatalf("overview = %+v", overview)
	}
	if overview.TTFTSamples != 2 || overview.AvgTTFT == nil || *overview.AvgTTFT != 30 {
		t.Fatalf("ttft overview = %+v", overview)
	}
	if overview.AvgAttempts == nil || *overview.AvgAttempts != 1 {
		t.Fatalf("attempt average = %v", overview.AvgAttempts)
	}

	sources, err := s.UsageSources(ctx)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]int64{}
	for _, source := range sources {
		got[source.Source] = source.Requests
	}
	if got[imported] != 6 {
		t.Fatalf("sources = %+v", got)
	}

	groups, err := s.UsageBreakdown(ctx, UsageRange{From: now.Add(-2 * time.Minute), To: now.Add(time.Minute)}, "source")
	if err != nil {
		t.Fatal(err)
	}
	if len(groups) != 2 || groups[0].Key != imported || groups[0].Requests != 6 {
		t.Fatalf("groups = %+v", groups)
	}
}

func intPtr(v int) *int { return &v }

func TestUsageRequestReturnsUpstreamErrorDetailIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)

	event := testEvent(instance, version, "usage-error-"+suffix, nil, 10, 0, 10)
	event.Outcome = "upstream_error"
	event.ErrorClass = ptr("upstream_stream_error")
	event.ErrorCode = ptr("upstream_stream_error")
	event.ErrorMessage = ptr("upstream stream failed")
	event.UpstreamErrorCode = ptr("gateway_concurrency_limit")
	event.UpstreamErrorType = ptr("rate_limit_error")
	event.UpstreamErrorMessage = ptr("Concurrency limit exceeded for user, please retry later")
	ingestOne(t, ctx, s, instance, event)

	detail, err := s.UsageRequest(ctx, event.RequestID)
	if err != nil {
		t.Fatal(err)
	}
	if detail.UpstreamErrorCode == nil || *detail.UpstreamErrorCode != "gateway_concurrency_limit" ||
		detail.UpstreamErrorType == nil || *detail.UpstreamErrorType != "rate_limit_error" ||
		detail.UpstreamErrorMessage == nil || *detail.UpstreamErrorMessage != "Concurrency limit exceeded for user, please retry later" {
		t.Fatalf("upstream detail = %+v", detail)
	}
	if detail.ErrorMessage == nil || *detail.ErrorMessage != "upstream stream failed" {
		t.Fatalf("gateway message = %+v", detail.ErrorMessage)
	}
}

func TestUsageRequestsMultiValueFiltersIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	upA := addUpstream(t, ctx, s, "multi-a-"+suffix)
	upB := addUpstream(t, ctx, s, "multi-b-"+suffix)
	modelA, modelB := "multi-a-"+suffix, "multi-b-"+suffix
	keyA, keyB := uuid.NewString(), uuid.NewString()
	for _, key := range []struct {
		id   string
		name string
	}{{keyA, "multi-a-" + suffix}, {keyB, "multi-b-" + suffix}} {
		hash := sha256.Sum256([]byte(key.id))
		if _, err := s.Pool.Exec(ctx, `
insert into downstream_api_keys(id,name,key_prefix,enabled,allowed_models,max_inflight,key_sha256)
values($1,$2,'multi',true,'{}'::text[],1,$3)`,
			key.id, key.name, hash[:]); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from downstream_api_keys where id=any($1::uuid[])`, []string{keyA, keyB})
	})

	// Use a future window so other tests' events cannot leak into the
	// empty-filter assertion when the integration database is shared.
	future := time.Now().UTC().Add(72 * time.Hour)
	eventA := testEvent(instance, version, modelA, &upA, 10, 0, 10)
	eventA.HTTPStatus = intPtr(200)
	eventA.DownstreamKeyID = &keyA
	eventA.OccurredAt = future
	eventB := testEvent(instance, version, modelB, &upB, 10, 0, 10)
	eventB.HTTPStatus = intPtr(503)
	eventB.Outcome = "upstream_error"
	eventB.DownstreamKeyID = &keyB
	eventB.OccurredAt = future
	ingestOne(t, ctx, s, instance, eventA)
	ingestOne(t, ctx, s, instance, eventB)

	window := UsageRange{From: future.Add(-time.Minute), To: future.Add(time.Minute)}
	query := func(filter RequestFilter) []RequestSummary {
		t.Helper()
		filter.UsageRange = window
		filter.Limit = 10
		rows, err := s.UsageRequests(ctx, filter)
		if err != nil {
			t.Fatal(err)
		}
		return rows
	}
	if rows := query(RequestFilter{Models: []string{modelA, modelB}}); len(rows) != 2 {
		t.Fatalf("models OR = %d rows", len(rows))
	}
	if rows := query(RequestFilter{Upstreams: []string{upA, upB}}); len(rows) != 2 {
		t.Fatalf("upstreams OR = %d rows", len(rows))
	}
	if rows := query(RequestFilter{Statuses: []int{200, 503}}); len(rows) != 2 {
		t.Fatalf("statuses OR = %d rows", len(rows))
	}
	if rows := query(RequestFilter{DownstreamKeys: []string{keyA, keyB}}); len(rows) != 2 {
		t.Fatalf("downstream keys OR = %d rows", len(rows))
	}
	if rows := query(RequestFilter{Outcomes: []string{"success", "upstream_error"}}); len(rows) != 2 {
		t.Fatalf("outcomes OR = %d rows", len(rows))
	}
	if rows := query(RequestFilter{DownstreamKeys: []string{keyA}}); len(rows) != 1 || rows[0].RequestID != eventA.RequestID {
		t.Fatalf("downstream key single = %+v", rows)
	}
	if rows := query(RequestFilter{Outcomes: []string{"local_error"}}); len(rows) != 0 {
		t.Fatalf("outcome miss = %d rows", len(rows))
	}
	if rows := query(RequestFilter{DownstreamKeys: []string{keyA}, Outcomes: []string{"upstream_error"}}); len(rows) != 0 {
		t.Fatalf("downstream key AND outcome = %d rows", len(rows))
	}
	if rows := query(RequestFilter{Models: []string{modelA}, Statuses: []int{503}}); len(rows) != 0 {
		t.Fatalf("models AND statuses = %d rows", len(rows))
	}
	rows := query(RequestFilter{Models: []string{modelA}, Statuses: []int{200}})
	if len(rows) != 1 || rows[0].RequestID != eventA.RequestID {
		t.Fatalf("intersection = %+v", rows)
	}
	if rows := query(RequestFilter{}); len(rows) != 2 {
		t.Fatalf("empty filters = %d rows", len(rows))
	}
}

// The record tables read per-row token dimensions and error attribution from
// the list payload, and the cache rate divides two identically filtered totals.
func TestUsageRequestsCarryTokenDimensionsAndPairedTotalsIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	cleanPriceState(t, ctx, s, []string{}, nil, instance, version)

	// A unique future offset: rows a sibling test leaves behind cannot enter this window.
	now := time.Now().UTC().Add(6 * time.Hour)
	model := "usage-dimensions-" + suffix
	gateway := testEvent(instance, version, model, nil, 100, 40, 60)
	gateway.OccurredAt = now.Add(-time.Minute)
	gateway.Outcome = "upstream_error"
	gateway.ErrorClass = ptr("upstream_stream_error")
	gateway.ErrorCode = ptr("conversion_failed")
	gateway.CacheWriteTokens = int64p(15)
	gateway.ReasoningTokens = int64p(5)
	ingestOne(t, ctx, s, instance, gateway)

	// Imported history keeps every unknown dimension null. The two rows split
	// the unknown sides so neither can join the paired cache rate.
	importedInput, importedCached := "imported-input-"+suffix, "imported-cached-"+suffix
	if _, err := s.Pool.Exec(ctx, `
insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,requested_model,outcome,source,request_count,input_tokens)
values($1,$2,$3,$4,$5,$6,'success',$7,1,1000)`,
		uuid.NewString(), importedInput, now.Add(-30*time.Second), version, instance, model, "imported-"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `
insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,requested_model,outcome,source,request_count,cached_input_tokens)
values($1,$2,$3,$4,$5,$6,'success',$7,1,200)`,
		uuid.NewString(), importedCached, now.Add(-20*time.Second), version, instance, model, "imported-"+suffix); err != nil {
		t.Fatal(err)
	}

	window := UsageRange{From: now.Add(-2 * time.Minute), To: now.Add(time.Minute)}
	rows, err := s.UsageRequests(ctx, RequestFilter{UsageRange: window, Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	byRequest := map[string]RequestSummary{}
	for _, row := range rows {
		byRequest[row.RequestID] = row
	}
	got, ok := byRequest[gateway.RequestID]
	if !ok {
		t.Fatalf("gateway row missing: %+v", rows)
	}
	if got.InputTokens == nil || *got.InputTokens != 100 || got.CachedInputTokens == nil || *got.CachedInputTokens != 40 ||
		got.CacheWriteTokens == nil || *got.CacheWriteTokens != 15 || got.OutputTokens == nil || *got.OutputTokens != 60 ||
		got.ReasoningTokens == nil || *got.ReasoningTokens != 5 {
		t.Fatalf("gateway dimensions = %+v", got)
	}
	if got.ErrorClass == nil || *got.ErrorClass != "upstream_stream_error" || got.ErrorCode == nil || *got.ErrorCode != "conversion_failed" {
		t.Fatalf("gateway attribution = %+v", got)
	}
	// Imported history records one side of a counter pair without the other;
	// every dimension the row never observed stays null instead of zero.
	for _, tc := range []struct {
		id     string
		input  *int64
		cached *int64
	}{
		{importedInput, int64p(1000), nil},
		{importedCached, nil, int64p(200)},
	} {
		row, ok := byRequest[tc.id]
		if !ok {
			t.Fatalf("imported row %s missing: %+v", tc.id, rows)
		}
		if row.InputTokens == nil != (tc.input == nil) || row.InputTokens != nil && *row.InputTokens != *tc.input {
			t.Fatalf("imported row %s input = %v, want %v", tc.id, row.InputTokens, tc.input)
		}
		if row.CachedInputTokens == nil != (tc.cached == nil) || row.CachedInputTokens != nil && *row.CachedInputTokens != *tc.cached {
			t.Fatalf("imported row %s cached = %v, want %v", tc.id, row.CachedInputTokens, tc.cached)
		}
		if row.CacheWriteTokens != nil || row.OutputTokens != nil || row.ReasoningTokens != nil || row.ErrorClass != nil || row.ErrorCode != nil {
			t.Fatalf("imported row %s must keep unobserved dimensions null: %+v", tc.id, row)
		}
	}

	overview, err := s.UsageOverview(ctx, window)
	if err != nil {
		t.Fatal(err)
	}
	if overview.InputTokens != 1100 || overview.CachedInputTokens != 240 {
		t.Fatalf("unpaired totals changed: input %d cached %d", overview.InputTokens, overview.CachedInputTokens)
	}
	if overview.InputTokensPaired != 100 || overview.CachedInputTokensPaired != 40 {
		t.Fatalf("paired totals = input %d cached %d", overview.InputTokensPaired, overview.CachedInputTokensPaired)
	}
}
