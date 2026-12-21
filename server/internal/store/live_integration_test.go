package store

import (
	"context"
	"os"
	"testing"
	"time"
)

// Live topic queries run with bound parameters. PostgreSQL infers each
// parameter's type from the expression, so a bare `$1 - interval` collapses to
// interval and the comparison fails at plan time; the routing candidate query
// also depends on real catalogue columns. Fake-query unit tests cannot see any
// of that, so this exercises the four live surfaces against a real schema.
func TestLiveQueriesIntegration(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	repo, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer repo.Close()

	now := time.Now().UTC()
	checks := []struct {
		name string
		run  func() error
	}{
		{"LiveFreshness", func() error {
			_, err := repo.LiveFreshness(ctx, now)
			return err
		}},
		{"LiveEgressCounts", func() error {
			_, err := repo.LiveEgressCounts(ctx, now)
			return err
		}},
		{"LiveUpstreamStats", func() error {
			_, err := repo.LiveUpstreamStats(ctx, now)
			return err
		}},
		{"LiveUpstreamUsageWindow", func() error {
			_, err := repo.LiveUpstreamUsageWindow(ctx, now.Add(-24*time.Hour), now, now)
			return err
		}},
		{"LiveUpstreamLatency5m", func() error {
			_, err := repo.LiveUpstreamLatency5m(ctx, now)
			return err
		}},
		{"LiveUpstreamRecent", func() error {
			_, err := repo.LiveUpstreamRecent(ctx, now.Add(-5*time.Minute), now, 4)
			return err
		}},
		{"LiveTimeseriesRollup 5m", func() error {
			_, err := repo.LiveTimeseriesRollup(ctx, UsageRange{From: now.Add(-5 * time.Minute), To: now}, "5m")
			return err
		}},
		{"LiveTimeseriesRollup 1h", func() error {
			_, err := repo.LiveTimeseriesRollup(ctx, UsageRange{From: now.Add(-24 * time.Hour), To: now}, "1h")
			return err
		}},
		{"LiveTimeseriesRollup 1d", func() error {
			_, err := repo.LiveTimeseriesRollup(ctx, UsageRange{From: now.Add(-7 * 24 * time.Hour), To: now, Timezone: "Asia/Shanghai"}, "1d")
			return err
		}},
		{"LiveRoutingCandidates", func() error {
			_, err := repo.LiveRoutingCandidates(ctx, []string{"integration-model"})
			return err
		}},
		{"LiveEvents", func() error {
			_, err := repo.LiveEvents(ctx, now.Add(-5*time.Minute), now, 10)
			return err
		}},
		{"UsageRequests", func() error {
			_, err := repo.UsageRequests(ctx, RequestFilter{
				UsageRange: UsageRange{From: now.Add(-5 * time.Minute), To: now},
				Limit:      10,
			})
			return err
		}},
	}
	for _, check := range checks {
		if err := check.run(); err != nil {
			t.Errorf("%s: %v", check.name, err)
		}
	}
}
