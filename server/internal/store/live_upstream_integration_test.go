package store

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestLiveUpstreamConversationsLatencyIntegration pins the p95 scan types and
// the nearest-rank rule: `percentile_disc` over int columns returns int4, which
// pgx cannot scan into *float64, so the columns must be cast to float8. A pair
// of samples (640, 3837) also fixes p95 = 3837, not the interpolated 3677.15.
func TestLiveUpstreamConversationsLatencyIntegration(t *testing.T) {
	s, keyID, modelID, upstream := affinityIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	suffix := uuid.NewString()[:8]
	prompt := "latency-" + suffix
	model := modelID
	now := time.Now().UTC().Truncate(time.Microsecond)
	dayStart := now.Add(-24 * time.Hour)
	ids := make([]string, 0, 2)
	for _, sample := range []struct {
		ttft, ttfb, duration int
	}{{640, 700, 1000}, {3837, 4000, 5000}} {
		id := uuid.NewString()
		ids = append(ids, id)
		if _, err := s.Pool.Exec(ctx, `insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,downstream_key_id,upstream_id,endpoint,requested_model,resolved_model,prompt_cache_key,stream,outcome,ttft_ms,attempt_ttfb_ms,duration_ms)
	values($1::uuid,$2,$3,'test','test',$4::uuid,$5::uuid,'/v1/chat/completions',$6,$6,$7,false,'success',$8,$9,$10)`,
			id, "latency-"+suffix+"-"+id[:8], now.Add(-time.Minute), keyID, upstream, model, prompt,
			sample.ttft, sample.ttfb, sample.duration); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_events where event_id=any($1::uuid[])`, ids)
	})

	rows, err := s.LiveUpstreamConversations(ctx, upstream, []AffinityKey{{DownstreamKeyID: keyID, PromptCacheKey: prompt}}, now, dayStart)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	row := rows[0]
	if row.M5.TTFTP95MS == nil || *row.M5.TTFTP95MS != 3837 {
		t.Fatalf("ttft p95 = %v, want 3837 (nearest rank)", row.M5.TTFTP95MS)
	}
	if row.M5.TTFBAvgMS == nil || *row.M5.TTFBAvgMS != 2350 {
		t.Fatalf("ttfb avg = %v, want 2350", row.M5.TTFBAvgMS)
	}
	if row.M5.DurationP95MS == nil || *row.M5.DurationP95MS != 5000 {
		t.Fatalf("duration p95 = %v, want 5000", row.M5.DurationP95MS)
	}
}
