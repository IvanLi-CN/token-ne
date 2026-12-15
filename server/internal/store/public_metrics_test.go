package store

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

// The public card reads one stable UTC+08:00 calendar and only claims the days
// that are complete, taking days inside gateway retention from raw rows and older
// days from the hourly rollups that carry every source.
func TestPublicTokenUsageFixedTrendsAndRetention(t *testing.T) {
	ctx, repo := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	version, instance := "public-metrics-"+suffix, uuid.NewString()
	versionID := uuid.NewString()
	if _, err := repo.Pool.Exec(ctx, `insert into core_versions(id,version,image_ref,protocol_version,config_schema_min,config_schema_max)
 values($1,$2,'image',1,2,2)`, versionID, version); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 10, 8, 0, 30, 0, time.UTC)
	if _, err := repo.Pool.Exec(ctx, `insert into core_instances(id,version_id,container_name,address,state,weight,inflight,last_heartbeat_at)
 values($1,$2,$3,'127.0.0.1:1','running',100,3,$4)`, instance, versionID, "public-metrics-"+suffix, now); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = repo.Pool.Exec(cleanup, `delete from core_instances where id=$1`, instance)
		_, _ = repo.Pool.Exec(cleanup, `delete from core_versions where id=$1`, versionID)
	})

	local := time.FixedZone("UTC+8", 8*60*60)
	oldDay := time.Date(2026, 9, 12, 12, 0, 0, 0, local)
	currentDay := now.Add(-10 * time.Minute)
	priorDay := time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC)
	rollup := now.Truncate(time.Minute)
	importedDay := time.Date(2026, 11, 11, 12, 0, 0, 0, local)
	tokens := func(value int64) *int64 { return &value }
	ids := make([]string, 6)
	for i := range ids {
		ids[i] = uuid.NewString()
	}
	for i, row := range []struct {
		request, source, outcome string
		at                       time.Time
		tokens                   *int64
	}{
		{"current", "gateway", "success", currentDay, tokens(25)},
		{"prior", "gateway", "success", priorDay, tokens(10)},
		{"old", "imported-old", "success", oldDay, tokens(7)},
		{"rollup:1700000000", "imported-rollup", "success", rollup, tokens(900)},
		{"imported-day", "imported-day", "success", importedDay, tokens(7)},
		// A failed request still writes a gateway row, but no token total. It must
		// contribute nothing instead of poisoning the bucket.
		{"failed", "gateway", "upstream_error", currentDay, nil},
	} {
		if _, err := repo.Pool.Exec(ctx, `insert into usage_events(event_id,request_id,occurred_at,source,outcome,total_tokens,request_count)
 values($1,$2,$3,$4,$5,$6,1)`, ids[i], row.request, row.at, row.source, row.outcome, row.tokens); err != nil {
			t.Fatalf("insert %d: %v", i, err)
		}
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = repo.Pool.Exec(cleanup, `delete from usage_events where event_id=any($1::uuid[])`, ids)
	})
	rollupHour := oldDay.Truncate(time.Hour)
	if _, err := repo.Pool.Exec(ctx, `insert into usage_rollup_hourly(bucket_start,source,requests,total_tokens)
 values($1,'imported-old',1,7)`, rollupHour); err != nil {
		t.Fatalf("insert rollup: %v", err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = repo.Pool.Exec(cleanup, `delete from usage_rollup_hourly where source='imported-old' and bucket_start=$1`, rollupHour)
	})

	repo.UsageRetentionDays = 30
	usage, err := repo.PublicTokenUsage(ctx, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(usage.TokensPerMinute) != 12 || usage.TokensPerMinute[11].Value == nil || *usage.TokensPerMinute[11].Value != 0 || usage.TokensPerMinute[9].Value == nil || *usage.TokensPerMinute[9].Value != 25 {
		t.Fatalf("tpm points = %+v", usage.TokensPerMinute)
	}
	if len(usage.TodayTokens) != 25 || usage.TodayTokens[15].Value == nil || *usage.TodayTokens[15].Value != 0 || usage.TodayTokens[16].Value == nil || *usage.TodayTokens[16].Value != 25 || usage.TodayTokens[17].Value != nil || usage.TodayTokens[24].Value != nil {
		t.Fatalf("today points = %+v", usage.TodayTokens)
	}
	if len(usage.TokenActivity) != 90 || usage.TokenActivity[0].Value == nil || *usage.TokenActivity[0].Value != 7 || usage.TokenActivity[59].Value != nil || usage.TokenActivity[60].Value == nil || *usage.TokenActivity[60].Value != 7 || usage.TokenActivity[88].Value == nil || *usage.TokenActivity[88].Value != 10 || usage.TokenActivity[89].Value != nil || usage.ActivityStatus != "partial" {
		t.Fatalf("daily status or points = %s %+v", usage.ActivityStatus, usage.TokenActivity)
	}

	instances, err := repo.PublicTokenMetricInstances(ctx)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, candidate := range instances {
		if candidate.ID == instance {
			found = candidate.State == "running" && !candidate.LiveSupported && candidate.HeartbeatAt != nil
		}
	}
	if !found {
		t.Fatalf("metric instance missing from %+v", instances)
	}
}

func TestPublicTokenMetricsTimezoneIsFixedOffset(t *testing.T) {
	loc, err := time.LoadLocation(PublicTokenMetricsTimezone)
	if err != nil {
		t.Fatal(err)
	}
	_, january := time.Date(2026, 1, 1, 0, 0, 0, 0, loc).Zone()
	_, july := time.Date(2026, 7, 1, 0, 0, 0, 0, loc).Zone()
	if january != 8*60*60 || july != january {
		t.Fatalf("timezone offsets = %d/%d, want fixed UTC+08:00", january, july)
	}
}
