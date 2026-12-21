package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/modelglob"
	"github.com/jackc/pgx/v5"
)

// LiveInstance is one core as the live view sees it: routing weight, applied
// revision, heartbeat, spool and whether the instance declared the
// live_snapshot capability. Nothing here is a live-time fact about a request.
type LiveInstance struct {
	ID              string
	Address         string
	State           string
	Weight          int
	Revision        *int64
	HeartbeatAt     *time.Time
	LiveSupported   bool
	SpoolAttached   *bool
	SpoolUnacked    *int64
	SpoolBytes      *int64
	OldestUnackedAt *time.Time
}

// LiveInstances lists every registered core instance, including instances that
// cannot serve a live snapshot. The caller decides reachability; this query
// must not silently hide a rolling-upgrade instance.
func (s *Store) LiveInstances(ctx context.Context) ([]LiveInstance, error) {
	rows, err := s.Pool.Query(ctx, `select i.id::text,i.address,i.state,i.weight,i.config_revision_applied,i.last_heartbeat_at,
 coalesce(i.control_status->'features' ? 'live_snapshot', false),
 (i.control_status->'spool'->>'attached')::boolean,
 nullif(i.control_status->'spool'->>'unacked_events','')::bigint,
 nullif(i.control_status->'spool'->>'bytes','')::bigint,
 nullif(i.control_status->'spool'->>'oldest_unacked_at','')::timestamptz
 from core_instances i where i.pruned_at is null order by i.id`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (LiveInstance, error) {
		var v LiveInstance
		err := row.Scan(&v.ID, &v.Address, &v.State, &v.Weight, &v.Revision, &v.HeartbeatAt,
			&v.LiveSupported, &v.SpoolAttached, &v.SpoolUnacked, &v.SpoolBytes, &v.OldestUnackedAt)
		if v.HeartbeatAt != nil {
			u := v.HeartbeatAt.UTC()
			v.HeartbeatAt = &u
		}
		if v.OldestUnackedAt != nil {
			u := v.OldestUnackedAt.UTC()
			v.OldestUnackedAt = &u
		}
		return v, err
	})
}

// ServingCoresDeclare reports whether every serving core (a running instance
// with a positive routing weight) declared feature. It returns true when no
// core currently serves, because there is nothing to gate yet.
func (s *Store) ServingCoresDeclare(ctx context.Context, feature string) (bool, error) {
	var ok bool
	err := s.Pool.QueryRow(ctx, `select coalesce(bool_and(coalesce(control_status->'features','[]'::jsonb) ? $1::text), true)
 from core_instances where pruned_at is null and state='running' and weight>0`, feature).Scan(&ok)
	return ok, err
}

// LiveEvent is one recent terminal usage row with the extra dimensions the
// live topics aggregate over. It extends the request-list row instead of
// inventing a parallel shape.
type LiveEvent struct {
	RequestSummary
	StatusRewrittenFrom *int
}

// LiveEvents returns the bounded terminal window that feeds conversations,
// model performance, error distribution and routing decisions. The hard limit
// keeps a burst from turning one snapshot into an unbounded read.
func (s *Store) LiveEvents(ctx context.Context, from, to time.Time, limit int) ([]LiveEvent, error) {
	if limit < 1 || limit > 5000 {
		return nil, errors.New("live event limit must be between 1 and 5000")
	}
	rows, err := s.Pool.Query(ctx, `select `+requestColumns+`,
 u.status_rewritten_from
 `+requestFrom+` where occurred_at >= $1 and occurred_at < $2
 order by occurred_at desc,event_id desc limit $3`, from, to, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (LiveEvent, error) {
		var v LiveEvent
		err := row.Scan(append(v.fields(), &v.StatusRewrittenFrom)...)
		v.OccurredAt = v.OccurredAt.UTC()
		return v, err
	})
}

// LiveFreshness is the ingest side of data freshness. A nil LastEventAt or
// IngestLagMS means the window held no observation; callers must render that
// as unknown, never as zero.
type LiveFreshness struct {
	LastEventAt *time.Time
	IngestLagMS *float64
}

func (s *Store) LiveFreshness(ctx context.Context, now time.Time) (LiveFreshness, error) {
	var v LiveFreshness
	err := s.Pool.QueryRow(ctx, `select max(occurred_at),
 avg(extract(epoch from (received_at-occurred_at))*1000)::float8
 from usage_events where received_at >= $1::timestamptz - interval '15 minutes'`, now).Scan(&v.LastEventAt, &v.IngestLagMS)
	if v.LastEventAt != nil {
		u := v.LastEventAt.UTC()
		v.LastEventAt = &u
	}
	return v, normalize(err)
}

// LiveEgressStat aggregates terminal usage by egress profile and mode over the
// four windows the live egress panel shows. An absent profile id is direct
// traffic that never used a proxy.
type LiveEgressStat struct {
	ProfileID string
	Mode      string
	M5        int64
	H1        int64
	H24       int64
	D7        int64
}

func (s *Store) LiveEgressCounts(ctx context.Context, now time.Time) ([]LiveEgressStat, error) {
	rows, err := s.Pool.Query(ctx, `select coalesce(egress_proxy_id::text,''),coalesce(egress_mode,''),
 count(*) filter (where occurred_at >= $1::timestamptz - interval '5 minutes'),
 count(*) filter (where occurred_at >= $1::timestamptz - interval '1 hour'),
 count(*) filter (where occurred_at >= $1::timestamptz - interval '24 hours'),
 count(*) filter (where occurred_at >= $1::timestamptz - interval '7 days')
 from usage_events where occurred_at >= $1::timestamptz - interval '7 days' and egress_mode is not null
 group by 1,2 order by 1,2`, now)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (LiveEgressStat, error) {
		var v LiveEgressStat
		err := row.Scan(&v.ProfileID, &v.Mode, &v.M5, &v.H1, &v.H24, &v.D7)
		return v, err
	})
}

// LiveEgressBucket is one hourly direct/proxy count per profile.
type LiveEgressBucket struct {
	ProfileID string
	Mode      string
	Bucket    time.Time
	Requests  int64
}

func (s *Store) LiveEgressTrend(ctx context.Context, from, to time.Time) ([]LiveEgressBucket, error) {
	rows, err := s.Pool.Query(ctx, `select coalesce(egress_proxy_id::text,''),coalesce(egress_mode,''),
 date_bin('1 hour',occurred_at,'1970-01-01 00:00:00+00'::timestamptz) as bucket,count(*)
 from usage_events where occurred_at >= $1 and occurred_at < $2 and egress_mode is not null
 group by 1,2,3 order by 3,1,2`, from, to)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (LiveEgressBucket, error) {
		var v LiveEgressBucket
		err := row.Scan(&v.ProfileID, &v.Mode, &v.Bucket, &v.Requests)
		v.Bucket = v.Bucket.UTC()
		return v, err
	})
}

// LiveSeriesPoint carries the same totals as a usage series point plus the
// network byte counters the live activity chart needs.
type LiveSeriesPoint struct {
	Bucket time.Time
	UsageTotals
	UploadBytes   int64
	DownloadBytes int64
}

func (s *Store) LiveTimeseries(ctx context.Context, r UsageRange, interval string) ([]LiveSeriesPoint, error) {
	var stride string
	switch interval {
	case "1m":
		stride = "1 minute"
	case "5m":
		stride = "5 minutes"
	case "1h":
		stride = "1 hour"
	case "1d":
		stride = "1 day"
	default:
		return nil, errors.New("unsupported interval")
	}
	where, args := r.window(1)
	query, args, err := liveBucketQuery(r, interval, stride, where, args)
	if err != nil {
		return nil, err
	}
	rows, err := s.Pool.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	points, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (LiveSeriesPoint, error) {
		var p LiveSeriesPoint
		err := row.Scan(append(append([]any{&p.Bucket}, p.fields()...), &p.UploadBytes, &p.DownloadBytes)...)
		if err == nil {
			p.normalize()
		}
		p.Bucket = p.Bucket.UTC()
		return p, err
	})
	if err != nil {
		return nil, err
	}
	if interval == "1d" {
		return fillLiveDayBuckets(points, r)
	}
	return points, nil
}

// LiveTimeseriesRollup merges raw and hourly rollup facts for the activity
// chart's window-selected buckets. Minute and five-minute buckets have no
// rollup representation and stay on raw rows; 1h/6h/1d read the shared facts
// union so long windows and all reach beyond raw retention.
func (s *Store) LiveTimeseriesRollup(ctx context.Context, r UsageRange, interval string) ([]LiveSeriesPoint, error) {
	if interval == "1m" || interval == "5m" {
		return s.LiveTimeseries(ctx, r, interval)
	}
	if interval != "1h" && interval != "6h" && interval != "1d" {
		return nil, errors.New("unsupported interval")
	}
	facts, args := s.usageFactsSQL(r)
	var query string
	if interval == "1d" {
		zone := r.Timezone
		if zone == "" {
			zone = "UTC"
		}
		query = `select date_trunc('day', occurred_at at time zone $5) at time zone $5 as bucket, ` + usageTotalsPaired + `,
 coalesce(sum(request_bytes),0), coalesce(sum(response_bytes),0)
 from ` + facts + ` group by bucket order by bucket`
		args = append(args, zone)
	} else {
		stride := "1 hour"
		if interval == "6h" {
			stride = "6 hours"
		}
		query = `select date_bin($5::text::interval, occurred_at, '1970-01-01 00:00:00+00'::timestamptz) as bucket, ` + usageTotalsPaired + `,
 coalesce(sum(request_bytes),0), coalesce(sum(response_bytes),0)
 from ` + facts + ` group by bucket order by bucket`
		args = append(args, stride)
	}
	rows, err := s.Pool.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	points, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (LiveSeriesPoint, error) {
		var p LiveSeriesPoint
		err := row.Scan(append(append([]any{&p.Bucket}, p.fields()...), &p.UploadBytes, &p.DownloadBytes)...)
		if err == nil {
			p.normalize()
		}
		p.Bucket = p.Bucket.UTC()
		return p, err
	})
	if err != nil {
		return nil, err
	}
	if interval == "1d" && r.From.After(time.Unix(0, 0).UTC()) {
		return fillLiveDayBuckets(points, r)
	}
	return points, nil
}

func fillLiveDayBuckets(points []LiveSeriesPoint, r UsageRange) ([]LiveSeriesPoint, error) {
	zone := r.Timezone
	if zone == "" {
		zone = "UTC"
	}
	loc, err := time.LoadLocation(zone)
	if err != nil {
		return nil, err
	}
	byBucket := make(map[int64]LiveSeriesPoint, len(points))
	for _, p := range points {
		byBucket[p.Bucket.Unix()] = p
	}
	out := make([]LiveSeriesPoint, 0, len(points))
	for _, day := range dayBucketStarts(r.From, r.To, loc) {
		if p, ok := byBucket[day.Unix()]; ok {
			out = append(out, p)
			continue
		}
		zero := LiveSeriesPoint{Bucket: day.UTC()}
		zero.TotalTokens = json.Number("0")
		zero.CostUSD = new(float64)
		out = append(out, zero)
	}
	return out, nil
}

// liveBucketQuery mirrors bucketQuery and adds the network byte counters.
func liveBucketQuery(r UsageRange, interval, stride, where string, args []any) (string, []any, error) {
	totals := usageTotals + `,
 coalesce(sum(request_bytes),0),
 coalesce(sum(response_bytes),0)`
	if interval == "1d" {
		zone := r.Timezone
		if zone == "" {
			zone = "UTC"
		}
		n := len(args) + 1
		return fmt.Sprintf(`select date_trunc('day',occurred_at at time zone $%d) at time zone $%d as bucket,
 `, n, n) + totals + ` from usage_events where ` + where + ` group by bucket order by bucket`, append(args, zone), nil
	}
	return fmt.Sprintf(`select date_bin($%d::text::interval,occurred_at,'1970-01-01 00:00:00+00'::timestamptz) as bucket,
 `, len(args)+1) + totals + ` from usage_events where ` + where + ` group by bucket order by bucket`, append(args, stride), nil
}

// LiveUpstreamStat is the full usage aggregate for one upstream over the
// windows the working-set upstream view shows. Counts come from terminal
// usage facts, never from a bounded routing-decision sample.
type LiveUpstreamStat struct {
	UpstreamID string
	M5Requests int64
	M5Success  int64
	M5Failure  int64
	H1Requests int64
	H1Success  int64
	H1Failure  int64
	LastError  *string
}

func (s *Store) LiveUpstreamStats(ctx context.Context, now time.Time) ([]LiveUpstreamStat, error) {
	rows, err := s.Pool.Query(ctx, `select upstream_id::text,
 count(*) filter (where occurred_at >= $1::timestamptz - interval '5 minutes'),
 count(*) filter (where occurred_at >= $1::timestamptz - interval '5 minutes' and outcome='success'),
 count(*) filter (where occurred_at >= $1::timestamptz - interval '5 minutes' and outcome<>'success'),
 count(*) filter (where occurred_at >= $1::timestamptz - interval '1 hour'),
 count(*) filter (where occurred_at >= $1::timestamptz - interval '1 hour' and outcome='success'),
 count(*) filter (where occurred_at >= $1::timestamptz - interval '1 hour' and outcome<>'success'),
 (array_agg(coalesce(error_code,error_class,outcome) order by occurred_at desc)
  filter (where occurred_at >= $1::timestamptz - interval '1 hour' and outcome<>'success'))[1]
 from usage_events where occurred_at >= $1::timestamptz - interval '1 hour' and upstream_id is not null
 group by upstream_id order by upstream_id`, now)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (LiveUpstreamStat, error) {
		var v LiveUpstreamStat
		err := row.Scan(&v.UpstreamID, &v.M5Requests, &v.M5Success, &v.M5Failure,
			&v.H1Requests, &v.H1Success, &v.H1Failure, &v.LastError)
		return v, err
	})
}

// LiveUpstreamUsage is one upstream's usage for the live upstream card: the
// business-day totals plus the five-minute figures the card's header reads.
// Today's totals reuse the upstream-detail aggregate columns so both surfaces
// report the same numbers for the same upstream and day; the M5 fields are a
// separate window on the same scan.
type LiveUpstreamUsage struct {
	UpstreamID string
	LiveUpstreamUsageTotals
	InputTokens    int64
	OutputTokens   int64
	FailureCostUSD *float64
	M5Requests     int64
	M5TotalTokens  int64
	M5CostUSD      *float64
}

// LiveUpstreamUsage aggregates every upstream over the business day and the
// last five minutes in one scan. $1 is always nil (all upstreams) so the shared
// columns keep their $2/$3 placeholders typed; $2 is the business-day start
// and $3 the request time, matching liveUpstreamUsageColumns.
func (s *Store) LiveUpstreamUsage(ctx context.Context, now, dayStart time.Time) ([]LiveUpstreamUsage, error) {
	rows, err := s.Pool.Query(ctx, `select upstream_id::text, `+liveUpstreamUsageColumns+`,
 coalesce(sum(input_tokens) filter (where occurred_at >= $2::timestamptz),0),
 coalesce(sum(output_tokens) filter (where occurred_at >= $2::timestamptz),0),
 (sum(cost_usd) filter (where occurred_at >= $2::timestamptz and outcome<>'success'))::float8,
 coalesce(sum(request_count) filter (where occurred_at >= $3::timestamptz - interval '5 minutes'),0),
 coalesce(sum(total_tokens) filter (where occurred_at >= $3::timestamptz - interval '5 minutes'),0),
 (sum(cost_usd) filter (where occurred_at >= $3::timestamptz - interval '5 minutes'))::float8
 from usage_events
 where ($1::uuid is null or upstream_id = $1::uuid)
   and upstream_id is not null
   and occurred_at >= least($2::timestamptz,$3::timestamptz - interval '5 minutes')
   and occurred_at < $3::timestamptz
 group by upstream_id`, nil, dayStart, now)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (LiveUpstreamUsage, error) {
		var v LiveUpstreamUsage
		args := append([]any{&v.UpstreamID}, v.fields()...)
		args = append(args, &v.InputTokens, &v.OutputTokens, &v.FailureCostUSD,
			&v.M5Requests, &v.M5TotalTokens, &v.M5CostUSD)
		err := row.Scan(args...)
		v.normalize()
		return v, err
	})
}

// LiveUpstreamRecent returns the newest terminal events of every upstream in
// [from, to), at most perUpstream per upstream. The bound is per upstream so
// one busy upstream cannot starve the cards beside it.
func (s *Store) LiveUpstreamRecent(ctx context.Context, from, to time.Time, perUpstream int) ([]LiveEvent, error) {
	if perUpstream < 1 || perUpstream > 20 {
		return nil, errors.New("live upstream recent limit must be between 1 and 20")
	}
	rows, err := s.Pool.Query(ctx, `select `+requestColumns+`,
 u.status_rewritten_from
 from (select u.*, row_number() over (partition by u.upstream_id order by u.occurred_at desc, u.event_id desc) as rn
  from usage_events u where u.occurred_at >= $1 and u.occurred_at < $2 and u.upstream_id is not null) u
 left join upstreams up on up.id=u.upstream_id
 left join downstream_api_keys k on k.id=u.downstream_key_id
 where u.rn <= $3
 order by u.occurred_at desc, u.event_id desc`, from, to, perUpstream)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (LiveEvent, error) {
		var v LiveEvent
		err := row.Scan(append(v.fields(), &v.StatusRewrittenFrom)...)
		v.OccurredAt = v.OccurredAt.UTC()
		return v, err
	})
}

// LiveUpstreamLatency is one latency window of an upstream-detail row. A nil
// figure means the window held no sample: callers render unknown, never zero.
type LiveUpstreamLatency struct {
	TTFTAvgMS     *float64
	TTFTP95MS     *float64
	TTFBAvgMS     *float64
	TTFBP95MS     *float64
	DurationAvgMS *float64
	DurationP95MS *float64
}

// LiveUpstreamUsageTotals is the aggregate every upstream-detail row carries.
// Every figure counts only terminal rows whose upstream_id is the requested
// upstream; the totals cover the business day that starts at dayStart, while
// M5 covers the five minutes before now.
type LiveUpstreamUsageTotals struct {
	Requests          int64
	SuccessRequests   int64
	FailureRequests   int64
	TotalTokens       int64
	CachedInputTokens int64
	CostUSD           *float64
	LastAt            *time.Time
	M5                LiveUpstreamLatency
	Today             LiveUpstreamLatency
}

// LiveUpstreamConversationUsage is one conversation row's aggregate: all of
// the conversation's calls that landed on the requested upstream, whatever
// model served them.
type LiveUpstreamConversationUsage struct {
	DownstreamKeyID string
	PromptCacheKey  string
	LiveUpstreamUsageTotals
}

// LiveUpstreamModelUsage is one model row's aggregate of the requested
// upstream's calls.
type LiveUpstreamModelUsage struct {
	Model string
	LiveUpstreamUsageTotals
}

// liveUpstreamUsageColumns is the aggregate list both upstream-detail queries
// share. $1 is the upstream, $2 the business-day start and $3 the request
// time; the m5 window is derived from $3 so one scan feeds both windows.
// PostgreSQL infers a bare parameter used in arithmetic as interval, so every
// timestamp is cast at its use site.
//
// The p95 columns are nearest-rank (`percentile_disc`), the same rule the KPI
// summary and the requests page use: one window must not report two different
// p95 values for the same samples.
const liveUpstreamUsageColumns = `coalesce(sum(request_count) filter (where occurred_at >= $2::timestamptz),0),
 coalesce(sum(success_count) filter (where occurred_at >= $2::timestamptz),0),
 coalesce(sum(failure_count) filter (where occurred_at >= $2::timestamptz),0),
 coalesce(sum(total_tokens) filter (where occurred_at >= $2::timestamptz),0),
 coalesce(sum(cached_input_tokens) filter (where occurred_at >= $2::timestamptz),0),
 (sum(cost_usd) filter (where occurred_at >= $2::timestamptz))::float8,
 max(occurred_at) filter (where occurred_at >= $2::timestamptz),
 avg(ttft_ms) filter (where occurred_at >= $3::timestamptz - interval '5 minutes'),
 percentile_disc(0.95) within group (order by ttft_ms::float8) filter (where occurred_at >= $3::timestamptz - interval '5 minutes'),
 avg(attempt_ttfb_ms) filter (where occurred_at >= $3::timestamptz - interval '5 minutes'),
 percentile_disc(0.95) within group (order by attempt_ttfb_ms::float8) filter (where occurred_at >= $3::timestamptz - interval '5 minutes'),
 avg(duration_ms) filter (where occurred_at >= $3::timestamptz - interval '5 minutes'),
 percentile_disc(0.95) within group (order by duration_ms::float8) filter (where occurred_at >= $3::timestamptz - interval '5 minutes'),
 avg(ttft_ms) filter (where occurred_at >= $2::timestamptz),
 percentile_disc(0.95) within group (order by ttft_ms::float8) filter (where occurred_at >= $2::timestamptz),
 avg(attempt_ttfb_ms) filter (where occurred_at >= $2::timestamptz),
 percentile_disc(0.95) within group (order by attempt_ttfb_ms::float8) filter (where occurred_at >= $2::timestamptz),
 avg(duration_ms) filter (where occurred_at >= $2::timestamptz),
 percentile_disc(0.95) within group (order by duration_ms::float8) filter (where occurred_at >= $2::timestamptz)`

// fields lists the scan targets matching liveUpstreamUsageColumns in order.
func (v *LiveUpstreamUsageTotals) fields() []any {
	return []any{&v.Requests, &v.SuccessRequests, &v.FailureRequests, &v.TotalTokens, &v.CachedInputTokens,
		&v.CostUSD, &v.LastAt,
		&v.M5.TTFTAvgMS, &v.M5.TTFTP95MS, &v.M5.TTFBAvgMS, &v.M5.TTFBP95MS, &v.M5.DurationAvgMS, &v.M5.DurationP95MS,
		&v.Today.TTFTAvgMS, &v.Today.TTFTP95MS, &v.Today.TTFBAvgMS, &v.Today.TTFBP95MS, &v.Today.DurationAvgMS, &v.Today.DurationP95MS}
}

func (v *LiveUpstreamUsageTotals) normalize() {
	if v.LastAt != nil {
		u := v.LastAt.UTC()
		v.LastAt = &u
	}
}

// LiveUpstreamConversations aggregates one page of conversations for one
// upstream, one row per affinity key, counting every call that landed on that
// upstream. keys is the page's affinity-key set; an empty page reads nothing.
func (s *Store) LiveUpstreamConversations(ctx context.Context, upstreamID string, keys []AffinityKey, now, dayStart time.Time) ([]LiveUpstreamConversationUsage, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	downstream := make([]string, 0, len(keys))
	prompts := make([]string, 0, len(keys))
	for _, k := range keys {
		downstream = append(downstream, k.DownstreamKeyID)
		prompts = append(prompts, k.PromptCacheKey)
	}
	rows, err := s.Pool.Query(ctx, `select downstream_key_id::text,prompt_cache_key,
 `+liveUpstreamUsageColumns+`
 from usage_events
 where upstream_id = $1::uuid
  and occurred_at >= least($2::timestamptz,$3::timestamptz - interval '5 minutes') and occurred_at < $3::timestamptz
  and (downstream_key_id::text,prompt_cache_key) in (select d,p from unnest($4::text[],$5::text[]) as k(d,p))
 group by 1,2`, upstreamID, dayStart, now, downstream, prompts)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (LiveUpstreamConversationUsage, error) {
		var v LiveUpstreamConversationUsage
		err := row.Scan(append([]any{&v.DownstreamKeyID, &v.PromptCacheKey}, v.fields()...)...)
		v.normalize()
		return v, err
	})
}

// LiveUpstreamModels aggregates one page of models for one upstream, one row
// per model. models is the page's model set; an empty page reads nothing.
func (s *Store) LiveUpstreamModels(ctx context.Context, upstreamID string, models []string, now, dayStart time.Time) ([]LiveUpstreamModelUsage, error) {
	if len(models) == 0 {
		return nil, nil
	}
	rows, err := s.Pool.Query(ctx, `select coalesce(resolved_model,requested_model),
 `+liveUpstreamUsageColumns+`
 from usage_events
 where upstream_id = $1::uuid
  and occurred_at >= least($2::timestamptz,$3::timestamptz - interval '5 minutes') and occurred_at < $3::timestamptz
  and coalesce(resolved_model,requested_model) = any($4::text[])
 group by 1`, upstreamID, dayStart, now, models)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (LiveUpstreamModelUsage, error) {
		var v LiveUpstreamModelUsage
		err := row.Scan(append([]any{&v.Model}, v.fields()...)...)
		v.normalize()
		return v, err
	})
}

// LiveCandidate is one upstream-model binding for a resolved model with the
// eligibility inputs the live routing view needs. Policy and proxy state are
// applied by the live package so the candidate vocabulary stays in one place.
type LiveCandidate struct {
	ModelID         string
	UpstreamID      string
	UpstreamModelID string
	BindingEnabled  bool
	UpstreamEnabled bool
	BindingTier     *string
	ProxyID         *string
	ProxyEnabled    bool
	ProxyEffective  bool
	ProxyRuntime    string
	PolicyAllowed   bool
}

func (s *Store) LiveRoutingCandidates(ctx context.Context, models []string) (map[string][]LiveCandidate, error) {
	out := map[string][]LiveCandidate{}
	if len(models) == 0 {
		return out, nil
	}
	rows, err := s.Pool.Query(ctx, `select m.model_id,m.upstream_id::text,m.upstream_model_id,m.tier,u.tier,
 ep.id::text,coalesce(ep.enabled,true) and ep.retired_at is null,
 coalesce(ep.enabled and ep.runtime_state in ('ready','swapping'),true) and ep.retired_at is null,coalesce(ep.runtime_state,'')
 from upstream_models m join upstreams u on u.id=m.upstream_id
 join models lm on lm.model_id=m.model_id and lm.archived_at is null
left join lateral (
  select p.id,p.enabled,p.runtime_state,p.retired_at from upstream_egress_proxies b
  join egress_proxies p on p.id=b.proxy_id
  where b.upstream_id=u.id
  order by (p.enabled and p.runtime_state in ('ready','swapping') and p.retired_at is null) desc, p.id
  limit 1
) ep on true
 where m.model_id = any($1::text[]) and m.archived_at is null and u.archived_at is null
 order by m.upstream_id,m.upstream_model_id,m.model_id`, models)
	if err != nil {
		return nil, err
	}
	type policy struct {
		defaultAction string
		allow, deny   []string
	}
	policies := map[string]policy{}
	prows, perr := s.Pool.Query(ctx, `select upstream_id::text,default_action,allow_patterns,deny_patterns from upstream_model_policies`)
	if perr != nil {
		return nil, perr
	}
	for prows.Next() {
		var id string
		var p policy
		if e := prows.Scan(&id, &p.defaultAction, &p.allow, &p.deny); e != nil {
			prows.Close()
			return nil, e
		}
		policies[id] = p
	}
	if e := prows.Err(); e != nil {
		prows.Close()
		return nil, e
	}
	prows.Close()
	for rows.Next() {
		var c LiveCandidate
		var bindingTier *string
		var upstreamTier string
		if e := rows.Scan(&c.ModelID, &c.UpstreamID, &c.UpstreamModelID, &bindingTier, &upstreamTier,
			&c.ProxyID, &c.ProxyEnabled, &c.ProxyEffective, &c.ProxyRuntime); e != nil {
			return nil, e
		}
		c.BindingEnabled = TierRoutable(BindingTier(upstreamTier, bindingTier))
		c.UpstreamEnabled = TierRoutable(upstreamTier)
		c.BindingTier = bindingTier
		p := policies[c.UpstreamID]
		c.PolicyAllowed = true
		if p.defaultAction == "deny" && !matchesAny(p.allow, c.ModelID) {
			c.PolicyAllowed = false
		} else if matchesAny(p.deny, c.ModelID) {
			c.PolicyAllowed = false
		}
		out[c.ModelID] = append(out[c.ModelID], c)
	}
	return out, rows.Err()
}

func matchesAny(patterns []string, model string) bool {
	for _, p := range patterns {
		if modelglob.Match(p, model) {
			return true
		}
	}
	return false
}
