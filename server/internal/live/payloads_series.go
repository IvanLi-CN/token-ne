package live

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type TimeseriesPoint struct {
	Bucket        time.Time `json:"bucket"`
	Requests      int64     `json:"requests"`
	TotalTokens   int64     `json:"total_tokens"`
	CostUSD       *float64  `json:"cost_usd"`
	UploadBytes   int64     `json:"upload_bytes"`
	DownloadBytes int64     `json:"download_bytes"`
}

type TimeseriesPayload struct {
	Metric   string            `json:"metric"`
	Window   string            `json:"window,omitempty"`
	Interval string            `json:"interval"`
	Points   []TimeseriesPoint `json:"points"`
}

func (h *Hub) buildTimeseries(ctx context.Context, p TimeseriesParams) (any, error) {
	now := h.buildTime()
	from := now.Add(-24 * time.Hour)
	interval := p.Interval
	if p.Window != "" {
		r := resolveWindow(p.Window, now)
		from, interval = r.From, r.Interval
	} else if interval == "1d" {
		from = now.Add(-7 * 24 * time.Hour)
	}
	to := now
	if p.From != nil {
		from = p.From.UTC()
	}
	if p.To != nil {
		to = p.To.UTC()
	}
	if !from.Before(to) || (p.Window != windowAll && to.Sub(from) > 31*24*time.Hour) {
		return nil, errInvalidTimeseries
	}
	span := store.UsageRange{From: from, To: to}
	if interval == "1d" {
		zone, _, zoneErr := h.opts.Zone(ctx)
		if zoneErr != nil {
			return nil, zoneErr
		}
		span.Timezone = zone
	}
	points, err := h.q.LiveTimeseriesRollup(ctx, span, interval)
	if err != nil {
		return nil, err
	}
	out := TimeseriesPayload{Metric: p.Metric, Window: p.Window, Interval: interval, Points: make([]TimeseriesPoint, 0, len(points))}
	for _, v := range points {
		out.Points = append(out.Points, TimeseriesPoint{
			Bucket: v.Bucket, Requests: v.Requests, TotalTokens: tokensOf(v.TotalTokens),
			CostUSD: v.CostUSD, UploadBytes: v.UploadBytes, DownloadBytes: v.DownloadBytes,
		})
	}
	if !p.Heatmap {
		out.Points, out.Interval = compactSeries(out.Points, maxSeriesPoints, out.Interval)
	}
	return out, nil
}

// maxSeriesPoints bounds one timeseries frame. A seven-day window at five
// minutes would otherwise exceed the 256 KiB frame limit once counters are
// real; adjacent buckets are merged instead of dropping history or fabricating
// an empty chart.
const maxSeriesPoints = 1024

func compactSeries(points []TimeseriesPoint, limit int, interval string) ([]TimeseriesPoint, string) {
	if len(points) <= limit {
		return points, interval
	}
	stride := (len(points) + limit - 1) / limit
	out := make([]TimeseriesPoint, 0, limit)
	for i := 0; i < len(points); i += stride {
		end := i + stride
		if end > len(points) {
			end = len(points)
		}
		merged := points[i]
		for _, p := range points[i+1 : end] {
			merged.Requests += p.Requests
			merged.TotalTokens += p.TotalTokens
			merged.UploadBytes += p.UploadBytes
			merged.DownloadBytes += p.DownloadBytes
			if p.CostUSD != nil {
				if merged.CostUSD == nil {
					merged.CostUSD = new(float64)
				}
				*merged.CostUSD += *p.CostUSD
			}
		}
		out = append(out, merged)
	}
	return out, compactedInterval(interval, stride)
}

// compactedInterval keeps the wire label in sync with the merged buckets so a
// consumer never sees a multi-day point labelled as one day.
func compactedInterval(interval string, stride int) string {
	if stride <= 1 {
		return interval
	}
	switch interval {
	case "1m":
		return fmt.Sprintf("%dm", stride)
	case "5m":
		return fmt.Sprintf("%dm", 5*stride)
	case "1h":
		return fmt.Sprintf("%dh", stride)
	case "6h":
		return fmt.Sprintf("%dh", 6*stride)
	case "1d":
		return fmt.Sprintf("%dd", stride)
	default:
		return interval
	}
}

var errInvalidTimeseries = &requestError{400, "invalid_params", "invalid timeseries window"}

func encodeRequestCursor(c store.Cursor) string {
	b, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(b)
}
