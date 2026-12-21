package live

import (
	"context"
	"encoding/json"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/cores"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

// Queries is the store surface the live topics read. Every method is bounded;
// none of them touches spool files or a live table.
type Queries interface {
	UsageOverview(context.Context, store.UsageRange) (store.UsageOverview, error)
	UsageOverviewRollup(context.Context, store.UsageRange) (store.UsageOverview, error)
	UsageTimeseries(context.Context, store.UsageRange, string) ([]store.UsagePoint, error)
	UsageRequests(context.Context, store.RequestFilter) ([]store.RequestSummary, error)
	LiveInstances(context.Context) ([]store.LiveInstance, error)
	LiveEvents(context.Context, time.Time, time.Time, int) ([]store.LiveEvent, error)
	LiveFreshness(context.Context, time.Time) (store.LiveFreshness, error)
	LiveEgressCounts(context.Context, time.Time) ([]store.LiveEgressStat, error)
	LiveEgressTrend(context.Context, time.Time, time.Time) ([]store.LiveEgressBucket, error)
	LiveTimeseries(context.Context, store.UsageRange, string) ([]store.LiveSeriesPoint, error)
	LiveTimeseriesRollup(context.Context, store.UsageRange, string) ([]store.LiveSeriesPoint, error)
	LiveUpstreamStats(context.Context, time.Time) ([]store.LiveUpstreamStat, error)
	LiveUpstreamUsage(context.Context, time.Time, time.Time) ([]store.LiveUpstreamUsage, error)
	LiveUpstreamUsageWindow(context.Context, time.Time, time.Time, time.Time) (map[string]store.UpstreamUsageWindow, error)
	LiveUpstreamLatency5m(context.Context, time.Time) (map[string]store.UpstreamLatency5m, error)
	LiveUpstreamRecent(context.Context, time.Time, time.Time, int) ([]store.LiveEvent, error)
	LiveConversationUsage(context.Context, []store.AffinityKey, time.Time, time.Time, time.Time) (map[store.AffinityKey]store.ConversationUsage, error)
	LiveConversationRecent(context.Context, []store.AffinityKey, time.Time, time.Time, time.Time, int) (map[store.AffinityKey][]store.RequestSummary, error)
	LiveUpstreamConversationPage(context.Context, string, time.Time, time.Time, time.Time, string, string, int) ([]store.UpstreamConversationRow, bool, error)
	LiveUpstreamModelPage(context.Context, string, time.Time, time.Time, time.Time, string, int) ([]store.UpstreamModelRow, bool, error)
	LiveUpstreamConversationLatency(context.Context, string, []store.AffinityKey, time.Time, time.Time, time.Time) (map[store.AffinityKey]store.UpstreamLatencyPair, error)
	LiveUpstreamModelLatency(context.Context, string, []string, time.Time, time.Time, time.Time) (map[string]store.UpstreamLatencyPair, error)
	LiveRoutingCandidates(context.Context, []string) (map[string][]store.LiveCandidate, error)
	RecordedRoutes(context.Context, []string) (map[string]store.RecordedRoute, error)
	EgressProxies(context.Context) ([]store.EgressProxy, error)
	EgressProxyMembers(context.Context, []string) (map[string]store.EgressProxy, error)
	Upstreams(context.Context) ([]store.Upstream, error)
	AffinityStatesFor(context.Context, []store.AffinityKey) (map[store.AffinityKey]store.AffinitySnapshotKey, error)
	Conversations(context.Context, store.ConversationFilter) (store.ConversationPage, error)
}

// Peer reads one core's bounded active snapshot. cores.Client implements it.
type Peer interface {
	Active(context.Context, string, string) (cores.LiveActive, error)
}

// Options bounds the hub. Zero values fall back to the contract defaults.
type Options struct {
	Queries Queries
	Peer    Peer
	// RouteTraceEnabled reports whether recorded route facts may be read. It is
	// evaluated per routing build so a feature change takes effect without a
	// control-plane restart; a nil callback keeps the compiled default (enabled).
	RouteTraceEnabled func(context.Context) (bool, error)
	// Zone resolves the business timezone that cuts KPI days and day buckets.
	// Nil or a nil location keeps UTC, the pre-setting behavior.
	Zone func(context.Context) (name string, loc *time.Location, err error)

	Now       func() time.Time
	Tick      time.Duration
	Heartbeat time.Duration
	Poll      time.Duration

	MaxConnections int
	MaxTopics      int
	MaxFrameBytes  int
	MaxActive      int

	RingAge    time.Duration
	RingFrames int
	RingBytes  int

	MissingTTL time.Duration
	BuildLimit time.Duration
	WriteLimit time.Duration
}

func (o Options) withDefaults() Options {
	if o.Now == nil {
		o.Now = func() time.Time { return time.Now().UTC() }
	}
	if o.RouteTraceEnabled == nil {
		o.RouteTraceEnabled = func(context.Context) (bool, error) { return true, nil }
	}
	if o.Zone == nil {
		o.Zone = func(context.Context) (string, *time.Location, error) { return "UTC", time.UTC, nil }
	}
	if o.Tick <= 0 {
		o.Tick = 250 * time.Millisecond
	}
	if o.Heartbeat <= 0 {
		o.Heartbeat = 15 * time.Second
	}
	if o.Poll <= 0 {
		o.Poll = 500 * time.Millisecond
	}
	if o.MaxConnections <= 0 {
		o.MaxConnections = 32
	}
	if o.MaxTopics <= 0 {
		o.MaxTopics = 16
	}
	if o.MaxFrameBytes <= 0 {
		o.MaxFrameBytes = 256 << 10
	}
	if o.MaxActive <= 0 {
		o.MaxActive = 1000
	}
	if o.RingAge <= 0 {
		o.RingAge = 60 * time.Second
	}
	if o.RingFrames <= 0 {
		o.RingFrames = 512
	}
	if o.RingBytes <= 0 {
		o.RingBytes = 1 << 20
	}
	if o.MissingTTL <= 0 {
		o.MissingTTL = 5 * time.Second
	}
	if o.BuildLimit <= 0 {
		o.BuildLimit = 3 * time.Second
	}
	if o.WriteLimit <= 0 {
		o.WriteLimit = 5 * time.Second
	}
	return o
}

// Subscription is one requested topic and its raw params object.
type Subscription struct {
	Name   string
	Params json.RawMessage
}

// spec is a parsed subscription: params are validated and canonicalized so
// two equivalent topics share one replay ring.
type spec struct {
	Subscription
	value     any
	canonical []byte
	unknown   bool
	paramErr  *Unavailable
}

func (s spec) key() string { return s.Name + "|" + string(s.canonical) }

// Envelope is one SSE data frame. Unavailable frames carry an error code
// instead of a payload.
type Envelope struct {
	Type      string          `json:"type"`
	Topic     string          `json:"topic"`
	Cursor    string          `json:"cursor"`
	Payload   json.RawMessage `json:"payload,omitempty"`
	ErrorCode string          `json:"error_code,omitempty"`
	Message   string          `json:"message,omitempty"`
}

// Unavailable reports one topic-local failure. It never closes the stream.
type Unavailable struct {
	Code    string
	Message string
}

// ProbeView is the in-memory result of the last admin-triggered egress or
// upstream test. It is never persisted: a control-plane restart makes the
// result unknown instead of reviving a stale verdict.
type ProbeView struct {
	OK         bool      `json:"ok"`
	At         time.Time `json:"at"`
	ErrorClass *string   `json:"error_class"`
}

func unavailable(code, message string) *Unavailable {
	return &Unavailable{Code: code, Message: message}
}
