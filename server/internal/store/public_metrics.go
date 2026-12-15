package store

import (
	"context"
	"fmt"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

// PublicTokenMetricsTimezone is the fixed, DST-free timezone used by the
// anonymous public metrics contract.
const PublicTokenMetricsTimezone = "Etc/GMT-8"

const PublicTokenMetricsCacheControl = "public, max-age=15, s-maxage=30, stale-while-revalidate=30"

// PublicTokenPoint is one sampled cumulative usage value.
type PublicTokenPoint struct {
	At    time.Time
	Value *int64
}

type PublicTokenDay struct {
	Date  string
	Value *int64
}

type PublicTokenUsage struct {
	TokensPerMinute []PublicTokenPoint
	TodayTokens     []PublicTokenPoint
	TokenActivity   []PublicTokenDay
	ActivityStatus  string
}

// PublicTokenUsage reads persisted gateway usage events. Complete calendar days
// inside gateway retention are covered. Older complete days are served by the
// configured hourly rollups, which carry every source, so a day stays unknown
// only when neither half holds an hour for it.
func (s *Store) PublicTokenUsage(ctx context.Context, now time.Time) (PublicTokenUsage, error) {
	if now.IsZero() {
		return PublicTokenUsage{}, fmt.Errorf("sample time is required")
	}
	now = now.UTC().Truncate(time.Second)
	loc, err := time.LoadLocation(PublicTokenMetricsTimezone)
	if err != nil {
		return PublicTokenUsage{}, err
	}
	out := PublicTokenUsage{}
	recentRows, err := s.Pool.Query(ctx, `with samples as (
 select $1::timestamptz - (11 - n) * interval '5 minutes' as at
 from generate_series(0,11) as n
)
select samples.at, coalesce(sum(u.total_tokens),0)::text
from samples left join usage_events u
 on u.occurred_at > samples.at - interval '1 minute' and u.occurred_at <= samples.at
 and u.source='gateway'
group by samples.at order by samples.at`, now)
	if err != nil {
		return PublicTokenUsage{}, err
	}
	out.TokensPerMinute, err = collectPublicTokenPoints(recentRows)
	if err != nil {
		return PublicTokenUsage{}, err
	}
	if len(out.TokensPerMinute) != 12 || out.TokensPerMinute[11].Value == nil || !out.TokensPerMinute[11].At.Equal(now) {
		return PublicTokenUsage{}, fmt.Errorf("incomplete token trend")
	}

	localNow := now.In(loc)
	dayStart := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc)
	nextDay := time.Date(localNow.Year(), localNow.Month(), localNow.Day()+1, 0, 0, 0, 0, loc)
	currentHour := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), localNow.Hour(), 0, 0, 0, loc)
	hourlyRows, err := s.Pool.Query(ctx, `select date_trunc('hour',occurred_at at time zone $1) at time zone $1 as bucket,
 coalesce(sum(total_tokens),0)::text
from usage_events where occurred_at >= $2 and occurred_at <= $3 and source='gateway'
group by bucket order by bucket`, PublicTokenMetricsTimezone, dayStart, now)
	if err != nil {
		return PublicTokenUsage{}, err
	}
	hourly, err := collectPublicTokenPoints(hourlyRows)
	if err != nil {
		return PublicTokenUsage{}, err
	}
	hourlyByTime := make(map[int64]*int64, len(hourly))
	for _, point := range hourly {
		hourlyByTime[point.At.Unix()] = point.Value
	}
	out.TodayTokens = make([]PublicTokenPoint, 0, 25)
	var cumulative int64
	for hour := 0; hour <= 24; hour++ {
		at := dayStart.Add(time.Duration(hour) * time.Hour)
		var value *int64
		if !at.After(currentHour) {
			if hour > 0 {
				if previous, exists := hourlyByTime[at.Add(-time.Hour).Unix()]; exists {
					cumulative += *previous
				}
			}
			current := cumulative
			if at.Equal(currentHour) {
				if currentBucket, exists := hourlyByTime[at.Unix()]; exists {
					current += *currentBucket
				}
			}
			value = &current
		}
		out.TodayTokens = append(out.TodayTokens, PublicTokenPoint{At: at.UTC(), Value: value})
	}
	if len(out.TodayTokens) != 25 || !out.TodayTokens[24].At.Equal(nextDay.UTC()) || !out.TodayTokens[localNow.Hour()].At.Equal(currentHour.UTC()) || out.TodayTokens[localNow.Hour()].Value == nil {
		return PublicTokenUsage{}, fmt.Errorf("incomplete current-day trend")
	}

	retentionDays := s.UsageRetentionDays
	if retentionDays < 1 || retentionDays > 3650 {
		retentionDays = 30
	}
	cutoff := RollupCutoff(now, retentionDays)
	firstDate := time.Date(localNow.Year(), localNow.Month(), localNow.Day()-89, 0, 0, 0, 0, loc)
	firstCovered := nextDay
	for day := firstDate; day.Before(nextDay); day = time.Date(day.Year(), day.Month(), day.Day()+1, 0, 0, 0, 0, loc) {
		dayEnd := time.Date(day.Year(), day.Month(), day.Day()+1, 0, 0, 0, 0, loc)
		if !day.Before(cutoff) && !dayEnd.After(now) {
			firstCovered = day
			break
		}
	}
	byDate := map[string]int64{}
	// The window spans both halves of the read boundary: hours below it come from
	// the hourly rollups that carry every source, hours at or after it stay raw.
	// One statement keeps the day totals on the same boundary the usage reads use.
	rawFrom := cutoff
	if rawFrom.Before(firstDate) {
		rawFrom = firstDate
	}
	dailyRows, queryErr := s.Pool.Query(ctx, `with hourly as (
		select (bucket_start at time zone $1) as at, total_tokens
		from usage_rollup_hourly where bucket_start >= $2 and bucket_start < $3
		union all
		select (occurred_at at time zone $1) as at, total_tokens
		from usage_events where occurred_at >= $4 and occurred_at < $5
		)
		select to_char(date_trunc('day',at),'YYYY-MM-DD'), coalesce(sum(total_tokens),0)::bigint
		from hourly group by 1 order by 1`,
		PublicTokenMetricsTimezone, firstDate, cutoff, rawFrom, nextDay)
	if queryErr != nil {
		return PublicTokenUsage{}, queryErr
	}
	daily, collectErr := pgx.CollectRows(dailyRows, func(row pgx.CollectableRow) (PublicTokenDay, error) {
		var point PublicTokenDay
		var value int64
		if scanErr := row.Scan(&point.Date, &value); scanErr != nil {
			return PublicTokenDay{}, scanErr
		}
		point.Value = &value
		return point, nil
	})
	if collectErr != nil {
		return PublicTokenUsage{}, collectErr
	}
	for i := range daily {
		byDate[daily[i].Date] = *daily[i].Value
	}
	out.TokenActivity = make([]PublicTokenDay, 0, 90)
	knownDays := 0
	for day := firstDate; day.Before(nextDay); day = time.Date(day.Year(), day.Month(), day.Day()+1, 0, 0, 0, 0, loc) {
		point := PublicTokenDay{Date: day.Format("2006-01-02")}
		dayEnd := time.Date(day.Year(), day.Month(), day.Day()+1, 0, 0, 0, 0, loc)
		// A complete day is known when an hour covers it. Inside gateway retention
		// a missing hour is a measured zero; before it, no hour means no data.
		value, covered := byDate[point.Date]
		if !dayEnd.After(now) && (covered || !day.Before(firstCovered)) {
			point.Value = &value
			knownDays++
		}
		out.TokenActivity = append(out.TokenActivity, point)
	}
	switch {
	case knownDays == len(out.TokenActivity):
		out.ActivityStatus = "available"
	case knownDays > 0:
		out.ActivityStatus = "partial"
	default:
		out.ActivityStatus = "unavailable"
	}
	if len(out.TokenActivity) != 90 {
		return PublicTokenUsage{}, fmt.Errorf("incomplete daily activity")
	}
	return out, nil
}

// PublicTokenMetricInstances returns only serving and draining cores and caps
// the public endpoint's peer fanout at 4096 instances.
func (s *Store) PublicTokenMetricInstances(ctx context.Context) ([]LiveInstance, error) {
	rows, err := s.Pool.Query(ctx, `select i.id::text,i.address,i.state,i.weight,i.config_revision_applied,i.last_heartbeat_at,
 coalesce(i.control_status->'features' ? 'live_snapshot', false),
 (i.control_status->'spool'->>'attached')::boolean,
 nullif(i.control_status->'spool'->>'unacked_events','')::bigint,
 nullif(i.control_status->'spool'->>'bytes','')::bigint,
 nullif(i.control_status->'spool'->>'oldest_unacked_at','')::timestamptz
from core_instances i where i.pruned_at is null and i.state in ('running','draining')
order by i.id limit 4097`)
	if err != nil {
		return nil, err
	}
	instances, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (LiveInstance, error) {
		var instance LiveInstance
		err := row.Scan(&instance.ID, &instance.Address, &instance.State, &instance.Weight, &instance.Revision, &instance.HeartbeatAt,
			&instance.LiveSupported, &instance.SpoolAttached, &instance.SpoolUnacked, &instance.SpoolBytes, &instance.OldestUnackedAt)
		return instance, err
	})
	if err != nil {
		return nil, err
	}
	if len(instances) > 4096 {
		return nil, fmt.Errorf("public metrics instance cap exceeded")
	}
	return instances, nil
}

func collectPublicTokenPoints(rows pgx.Rows) ([]PublicTokenPoint, error) {
	points, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (PublicTokenPoint, error) {
		var point PublicTokenPoint
		var raw *string
		if scanErr := row.Scan(&point.At, &raw); scanErr != nil {
			return PublicTokenPoint{}, scanErr
		}
		if raw != nil {
			value, parseErr := strconv.ParseInt(*raw, 10, 64)
			if parseErr != nil {
				return PublicTokenPoint{}, parseErr
			}
			point.Value = &value
		}
		point.At = point.At.UTC()
		return point, nil
	})
	if err != nil {
		return nil, err
	}
	return points, nil
}
