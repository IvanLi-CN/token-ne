package live

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type EgressWindow struct {
	Direct int64 `json:"direct"`
	Proxy  int64 `json:"proxy"`
}

type EgressWindows struct {
	M5  EgressWindow `json:"m5"`
	H1  EgressWindow `json:"h1"`
	H24 EgressWindow `json:"h24"`
	D7  EgressWindow `json:"d7"`
}

type EgressTrendPoint struct {
	Bucket time.Time `json:"bucket"`
	Direct int64     `json:"direct"`
	Proxy  int64     `json:"proxy"`
}

type EgressProfile struct {
	ID                string             `json:"id"`
	Name              string             `json:"name"`
	RuntimeState      string             `json:"runtime_state"`
	EffectiveEnabled  bool               `json:"effective_enabled"`
	BoundUpstreams    int                `json:"bound_upstreams"`
	LastTest          *ProbeView         `json:"last_test"`
	LastError         *string            `json:"last_error"`
	AffectedUpstreams []EgressUpstream   `json:"affected_upstreams"`
	Windows           EgressWindows      `json:"windows"`
	Trend             []EgressTrendPoint `json:"trend"`
}

type EgressUpstream struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type EgressPayload struct {
	Profiles  []EgressProfile `json:"profiles"`
	Truncated int             `json:"truncated"`
}

func (h *Hub) buildEgress(ctx context.Context) (any, error) {
	now := h.now()
	profiles, err := h.q.EgressProxies(ctx)
	if err != nil {
		return nil, err
	}
	upstreams, err := h.q.Upstreams(ctx)
	if err != nil {
		return nil, err
	}
	counts, err := h.q.LiveEgressCounts(ctx, now)
	if err != nil {
		return nil, err
	}
	trend, err := h.q.LiveEgressTrend(ctx, now.Add(-7*24*time.Hour), now)
	if err != nil {
		return nil, err
	}
	bound := map[string]int{}
	boundList := map[string][]EgressUpstream{}
	for _, u := range upstreams {
		for _, id := range u.EgressProxyIDs {
			bound[id]++
			boundList[id] = append(boundList[id], EgressUpstream{ID: u.ID, Name: u.Name})
		}
	}
	type key struct{ id, mode string }
	stat := map[key]store.LiveEgressStat{}
	for _, c := range counts {
		stat[key{c.ProfileID, c.Mode}] = c
	}
	trendMap := map[key]map[time.Time]int64{}
	for _, b := range trend {
		k := key{b.ProfileID, b.Mode}
		if trendMap[k] == nil {
			trendMap[k] = map[time.Time]int64{}
		}
		// Six-hour buckets keep a seven-day trend inside one bounded frame.
		trendMap[k][b.Bucket.Truncate(6*time.Hour)] += b.Requests
	}
	// Keep degraded and bound profiles in the bounded frame even when a bulk
	// subscription pushes the inventory beyond maxEgressProfiles.
	priority := func(p store.EgressProxy) int {
		if p.RuntimeState == "degraded" {
			return 0
		}
		if bound[p.ID] > 0 {
			return 1
		}
		if p.Effective && (p.RuntimeState == "ready" || p.RuntimeState == "swapping") {
			return 2
		}
		return 3
	}
	sort.SliceStable(profiles, func(i, j int) bool { return priority(profiles[i]) < priority(profiles[j]) })
	out := EgressPayload{Profiles: make([]EgressProfile, 0, len(profiles))}
	for _, p := range profiles {
		direct := stat[key{p.ID, "direct"}]
		proxy := stat[key{p.ID, "proxy"}]
		trendDirect := trendMap[key{p.ID, "direct"}]
		trendProxy := trendMap[key{p.ID, "proxy"}]
		points := make([]EgressTrendPoint, 0, len(trendProxy))
		buckets := map[time.Time]struct{}{}
		for b := range trendDirect {
			buckets[b] = struct{}{}
		}
		for b := range trendProxy {
			buckets[b] = struct{}{}
		}
		for b := range buckets {
			points = append(points, EgressTrendPoint{Bucket: b, Direct: trendDirect[b], Proxy: trendProxy[b]})
		}
		sort.Slice(points, func(i, j int) bool { return points[i].Bucket.Before(points[j].Bucket) })
		var affected []EgressUpstream
		if !p.Effective || p.RuntimeState != "ready" && p.RuntimeState != "swapping" {
			affected = boundList[p.ID]
		}
		if affected == nil {
			affected = []EgressUpstream{}
		}
		out.Profiles = append(out.Profiles, EgressProfile{
			ID: p.ID, Name: p.Name, RuntimeState: p.RuntimeState, EffectiveEnabled: p.Effective,
			BoundUpstreams:    bound[p.ID],
			LastTest:          h.probe("egress", p.ID),
			LastError:         redact(p.LastError, p.Server),
			AffectedUpstreams: affected,
			Windows: EgressWindows{
				M5:  EgressWindow{Direct: direct.M5, Proxy: proxy.M5},
				H1:  EgressWindow{Direct: direct.H1, Proxy: proxy.H1},
				H24: EgressWindow{Direct: direct.H24, Proxy: proxy.H24},
				D7:  EgressWindow{Direct: direct.D7, Proxy: proxy.D7},
			},
			Trend: points,
		})
		if len(out.Profiles) >= maxEgressProfiles {
			break
		}
	}
	// The count cap alone is not a byte cap: 200 profiles with seven-day trends
	// can exceed the live frame limit, and the hub drops the whole topic frame.
	for {
		out.Truncated = len(profiles) - len(out.Profiles)
		raw, err := json.Marshal(out)
		if err != nil || len(raw) <= maxEgressFrameBytes || len(out.Profiles) == 0 {
			break
		}
		out.Profiles = out.Profiles[:len(out.Profiles)-1]
	}
	return out, nil
}

// maxEgressProfiles bounds one egress frame; the panel never lists more.
const maxEgressProfiles = 200

// maxEgressFrameBytes leaves room for the topic envelope inside the 256 KiB
// single-frame budget.
const maxEgressFrameBytes = 240 << 10

// maxUpstreamsFrameBytes applies the same envelope headroom to live.upstreams,
// whose affinity breakdowns scale with the working set, not just card count.
const maxUpstreamsFrameBytes = 240 << 10

type UpstreamWindow struct {
	Requests int64 `json:"requests"`
	Success  int64 `json:"success"`
	Failure  int64 `json:"failure"`
}

type UpstreamWindows struct {
	M5 UpstreamWindow `json:"m5"`
	H1 UpstreamWindow `json:"h1"`
}

// UpstreamAffinityTarget is one (model, effective target) row of an upstream
// card's affinity breakdown: how many of the card's conversations resolved that
// model to that target. EffectiveUpstreamID is null for a 待分配 model, and
// EffectiveUpstreamName is null for an archived or unroutable target.
type UpstreamAffinityTarget struct {
	Model                 string  `json:"model"`
	EffectiveUpstreamID   *string `json:"effective_upstream_id"`
	EffectiveUpstreamName *string `json:"effective_upstream_name"`
	ConversationCount     int     `json:"conversation_count"`
}

// UpstreamEgressMember is one pool member of an upstream card: the profile's
// admin and runtime state as the control plane knows it. Selection and cooldown
// are core-local and never appear here.
type UpstreamEgressMember struct {
	ID           string  `json:"id"`
	Name         string  `json:"name"`
	RuntimeState *string `json:"runtime_state"`
	Effective    bool    `json:"effective"`
}

type UpstreamCard struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Enabled bool   `json:"enabled"`
	// EgressProxies lists every pool member with the control plane's view of
	// it. Selection and cooldown are core-local, so they never appear here.
	EgressProxies []UpstreamEgressMember `json:"egress_proxies"`
	BoundModels   int                    `json:"bound_models"`
	// AffinityConversations, AffinityModels and AffinityTargets come from the
	// same tick's working-set snapshot. All three stay null when that snapshot is
	// unavailable: the card shows unknown instead of zero.
	AffinityConversations *int                     `json:"affinity_conversations"`
	AffinityModels        []string                 `json:"affinity_models"`
	AffinityTargets       []UpstreamAffinityTarget `json:"affinity_targets"`
	Windows               UpstreamWindows          `json:"windows"`
	LastError             *string                  `json:"last_error"`
	LastTest              *ProbeView               `json:"last_test"`
}

type UpstreamsPayload struct {
	CapturedAt time.Time      `json:"captured_at"`
	Upstreams  []UpstreamCard `json:"upstreams"`
	// WorkingSetTruncated reports a truncated working set: the affinity counters
	// and model lists then describe part of the window, not all of it.
	WorkingSetTruncated bool `json:"working_set_truncated"`
	// AffinityTruncated reports that affinity breakdowns were dropped to keep the
	// frame inside the byte budget; those cards read as unknown, never as zero.
	AffinityTruncated bool `json:"affinity_truncated,omitempty"`
}

// maxUpstreams bounds the working-set upstream view.
const maxUpstreams = 200

// buildUpstreams renders the working-set upstream view from this tick's
// affinity snapshot — the same instance live.conversations reads — so a
// conversation that is only in flight still counts for its upstream.
func (h *Hub) buildUpstreams(ctx context.Context, active ActivePayload) (any, error) {
	now := h.now()
	snap := h.affinitySnapshotFor(ctx, now, active)
	counts := snap.upstreamCounts()
	upstreams, err := h.q.Upstreams(ctx)
	if err != nil {
		return nil, err
	}
	profiles, err := h.q.EgressProxies(ctx)
	if err != nil {
		return nil, err
	}
	stats, err := h.q.LiveUpstreamStats(ctx, now)
	if err != nil {
		return nil, err
	}
	runtime := map[string]*string{}
	for _, p := range profiles {
		state := p.RuntimeState
		runtime[p.ID] = &state
	}
	names := make(map[string]string, len(profiles))
	effective := make(map[string]bool, len(profiles))
	for _, p := range profiles {
		names[p.ID] = p.Name
		effective[p.ID] = p.Effective
	}
	// A retired member stays in the pool until an administrator removes it.
	// Resolve those rows too so the card shows a name and disabled state rather
	// than an empty placeholder.
	var retired []string
	checked := map[string]bool{}
	for _, u := range upstreams {
		for _, id := range u.EgressProxyIDs {
			if _, ok := names[id]; !ok && !checked[id] {
				checked[id] = true
				retired = append(retired, id)
			}
		}
	}
	if len(retired) > 0 {
		rows, err := h.q.EgressProxyMembers(ctx, retired)
		if err != nil {
			return nil, err
		}
		for id, p := range rows {
			state := p.RuntimeState
			runtime[id] = &state
			names[id] = p.Name
			effective[id] = p.Effective
		}
	}
	byID := map[string]store.LiveUpstreamStat{}
	for _, s := range stats {
		byID[s.UpstreamID] = s
	}
	out := UpstreamsPayload{Upstreams: make([]UpstreamCard, 0, len(upstreams))}
	for _, u := range upstreams {
		stat := byID[u.ID]
		bound := 0
		for _, m := range u.Models {
			if store.TierRoutable(store.BindingTier(u.Tier, m.Tier)) {
				bound++
			}
		}
		members := make([]UpstreamEgressMember, 0, len(u.EgressProxyIDs))
		for _, id := range u.EgressProxyIDs {
			members = append(members, UpstreamEgressMember{ID: id, Name: names[id], RuntimeState: runtime[id], Effective: effective[id]})
		}
		var affinityConversations *int
		var affinityModels []string
		var affinityTargets []UpstreamAffinityTarget
		if snap != nil {
			count := 0
			affinityModels = []string{}
			affinityTargets = []UpstreamAffinityTarget{}
			if c := counts[u.ID]; c != nil {
				count = c.conversations
				affinityModels = make([]string, 0, len(c.models))
				for model := range c.models {
					affinityModels = append(affinityModels, model)
				}
				sort.Strings(affinityModels)
				affinityTargets = make([]UpstreamAffinityTarget, 0, len(c.targets))
				for _, row := range c.targets {
					affinityTargets = append(affinityTargets, UpstreamAffinityTarget{
						Model: row.model, EffectiveUpstreamID: row.id,
						EffectiveUpstreamName: row.name, ConversationCount: row.count,
					})
				}
				sort.SliceStable(affinityTargets, func(i, j int) bool {
					return affinityTargetLess(affinityTargets[i], affinityTargets[j])
				})
			}
			affinityConversations = &count
		}
		out.Upstreams = append(out.Upstreams, UpstreamCard{
			ID: u.ID, Name: u.Name, Enabled: u.Enabled, EgressProxies: members,
			BoundModels:           bound,
			AffinityConversations: affinityConversations, AffinityModels: affinityModels, AffinityTargets: affinityTargets,
			Windows: UpstreamWindows{
				M5: UpstreamWindow{Requests: stat.M5Requests, Success: stat.M5Success, Failure: stat.M5Failure},
				H1: UpstreamWindow{Requests: stat.H1Requests, Success: stat.H1Success, Failure: stat.H1Failure},
			},
			LastError: stat.LastError,
			LastTest:  h.probe("upstream", u.ID),
		})
		if len(out.Upstreams) >= maxUpstreams {
			break
		}
	}
	captured := h.affinityCapturedAt(now)
	if snap != nil {
		captured = snap.capturedAt
	}
	out.CapturedAt = captured
	out.WorkingSetTruncated = snap != nil && snap.truncated
	// The count cap alone is not a byte cap: affinity breakdowns can push the
	// frame past the hub limit, which drops the whole topic. Drop the
	// trailing-most breakdown first — an unknown breakdown is recoverable, a
	// missing card is not — and only shorten the list once none is left.
	for {
		raw, err := json.Marshal(out)
		if err != nil || len(raw) <= maxUpstreamsFrameBytes || len(out.Upstreams) == 0 {
			break
		}
		drop := -1
		for i := len(out.Upstreams) - 1; i >= 0; i-- {
			card := &out.Upstreams[i]
			if card.AffinityConversations != nil || card.AffinityModels != nil || card.AffinityTargets != nil {
				drop = i
				break
			}
		}
		if drop < 0 {
			out.Upstreams = out.Upstreams[:len(out.Upstreams)-1]
			out.AffinityTruncated = true
			continue
		}
		card := &out.Upstreams[drop]
		card.AffinityConversations = nil
		card.AffinityModels = nil
		card.AffinityTargets = nil
		out.AffinityTruncated = true
	}
	return out, nil
}

// affinityTargetLess orders one upstream's breakdown rows by model, then by
// effective target, so a model with two targets reads as two adjacent rows and
// a 待分配 row sorts last.
func affinityTargetLess(a, b UpstreamAffinityTarget) bool {
	if a.Model != b.Model {
		return a.Model < b.Model
	}
	switch {
	case a.EffectiveUpstreamID == nil:
		return false
	case b.EffectiveUpstreamID == nil:
		return true
	}
	return *a.EffectiveUpstreamID < *b.EffectiveUpstreamID
}

// redact removes the profile's third-party address from a runtime error. The
// live payload must never carry a real upstream address.
func redact(v *string, server string) *string {
	if v == nil {
		return nil
	}
	s := *v
	if server != "" {
		s = strings.ReplaceAll(s, server, "[redacted]")
	}
	if len(s) > 512 {
		s = s[:512]
	}
	return &s
}

type SpoolSummary struct {
	// Attached is false when a serving core reports no usage spool; nil means
	// no serving core reported the field yet (rolling upgrade).
	Attached        *bool      `json:"attached"`
	UnackedEvents   int64      `json:"unacked_events"`
	Bytes           int64      `json:"bytes"`
	OldestUnackedAt *time.Time `json:"oldest_unacked_at"`
}

type SystemInstance struct {
	InstanceID     string `json:"instance_id"`
	State          string `json:"state"`
	Weight         int    `json:"weight"`
	HeartbeatAgeMS *int64 `json:"heartbeat_age_ms"`
	ConfigRevision *int64 `json:"config_revision"`
	Inflight       int    `json:"inflight"`
	LiveSupported  bool   `json:"live_supported"`
	SpoolAttached  *bool  `json:"spool_attached"`
}

type ConnectionState struct {
	Status        string    `json:"status"`
	LastMessageAt time.Time `json:"last_message_at"`
	Skipped       int64     `json:"skipped"`
}

type SystemPayload struct {
	LastEventAt    *time.Time       `json:"last_event_at"`
	IngestLagMS    *float64         `json:"ingest_lag_ms"`
	Spool          SpoolSummary     `json:"spool"`
	Instances      []SystemInstance `json:"instances"`
	Connection     ConnectionState  `json:"connection"`
	ActiveOverflow int              `json:"active_overflow"`
}

// reportedState prefers the hub poll's view (which marks an unreachable
// eligible instance unknown) over the last persisted instance row.
func reportedState(i store.LiveInstance, reported map[string]ActiveInstance) string {
	if instance, ok := reported[i.ID]; ok && instance.State != "" {
		return instance.State
	}
	return i.State
}

func (h *Hub) buildSystem(ctx context.Context, active ActivePayload) (any, error) {
	now := h.now()
	instances, err := h.q.LiveInstances(ctx)
	if err != nil {
		return nil, err
	}
	freshness, err := h.q.LiveFreshness(ctx, now)
	if err != nil {
		return nil, err
	}
	inflight := make(map[string]int, len(active.Instances))
	reported := make(map[string]ActiveInstance, len(active.Instances))
	for _, instance := range active.Instances {
		reported[instance.InstanceID] = instance
		inflight[instance.InstanceID] = instance.Inflight
	}
	if len(active.Instances) == 0 {
		// Before the first poll the hub has no per-instance counts; derive
		// them from the records, excluding the unknown grace window.
		for _, r := range active.Records {
			if !r.Unknown {
				inflight[r.InstanceID]++
			}
		}
	}
	out := SystemPayload{
		LastEventAt: freshness.LastEventAt, IngestLagMS: freshness.IngestLagMS,
		Instances:      make([]SystemInstance, 0, len(instances)),
		Connection:     ConnectionState{Status: "live", LastMessageAt: now, Skipped: int64(h.skipped.Load())},
		ActiveOverflow: active.Overflow,
	}
	oldest := (*time.Time)(nil)
	var spoolAttached *bool
	attachmentKnown := true
	attachmentMissing := false
	for _, i := range instances {
		if i.State == "running" && i.Weight > 0 {
			if i.SpoolAttached == nil {
				attachmentKnown = false
			} else if !*i.SpoolAttached {
				attachmentMissing = true
			}
		}
		if i.SpoolUnacked != nil {
			out.Spool.UnackedEvents += *i.SpoolUnacked
		}
		if i.SpoolBytes != nil {
			out.Spool.Bytes += *i.SpoolBytes
		}
		if i.SpoolUnacked != nil && *i.SpoolUnacked > 0 && i.OldestUnackedAt != nil {
			if oldest == nil || i.OldestUnackedAt.Before(*oldest) {
				oldest = i.OldestUnackedAt
			}
		}
		out.Instances = append(out.Instances, SystemInstance{
			InstanceID: i.ID, State: reportedState(i, reported), Weight: i.Weight, HeartbeatAgeMS: heartbeatAge(i.HeartbeatAt, now),
			ConfigRevision: i.Revision, Inflight: inflight[i.ID], LiveSupported: i.LiveSupported,
			SpoolAttached: i.SpoolAttached,
		})
	}
	out.Spool.OldestUnackedAt = oldest
	switch {
	case attachmentMissing:
		missing := false
		spoolAttached = &missing
	case attachmentKnown:
		attached := true
		spoolAttached = &attached
	}
	out.Spool.Attached = spoolAttached
	return out, nil
}
