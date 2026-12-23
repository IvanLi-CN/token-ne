package live

import (
	"context"
	"sort"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

// ConversationAffinity is one model's effective affinity target for a
// conversation card in a single hub tick. The target is binding-first
// (exact -> fallback -> unassigned); a switch explains an actual failover
// without rewriting the binding target.
type ConversationAffinity struct {
	Model                 string  `json:"model"`
	EffectiveUpstreamID   *string `json:"effective_upstream_id"`
	EffectiveUpstreamName *string `json:"effective_upstream_name"`
	Source                string  `json:"source"`
	Generation            *int64  `json:"generation"`
	// Switch is emitted only for the two failover sources, as the contract
	// requires, so its absence means the binding held.
	Switch *AffinitySwitch `json:"switch,omitempty"`
}

// AffinitySwitch is the newest terminal attempt's observed failover for one
// (conversation, model) pair: to is where that attempt really went, from is the
// binding target its first attempt used. A fault_failover carries no from
// target: the old binding is gone and must not be reconstructed.
type AffinitySwitch struct {
	FromUpstreamID   *string `json:"from_upstream_id"`
	FromUpstreamName *string `json:"from_upstream_name"`
	ToUpstreamID     *string `json:"to_upstream_id"`
	ToUpstreamName   *string `json:"to_upstream_name"`
	Reason           string  `json:"reason"`
}

// affinitySnapshot is one tick's working-set affinity summary. Both
// live.conversations and live.upstreams read the same instance, so the two
// frames in one tick agree on captured_at and on the counters.
type affinitySnapshot struct {
	capturedAt     time.Time
	byConversation map[string][]ConversationAffinity
	states         map[store.AffinityKey]store.AffinitySnapshotKey
	names          map[string]string
	// truncated reports that the terminal window held more events than one
	// tick reads, so the counters and memberships below describe a part of it.
	truncated bool
}

// affinityTick memoizes one snapshot for one publish window starting at its
// build time. Only a successful build is stored: a failed build is retried by
// the next topic, and a nil snapshot renders as unknown, never as zero.
type affinityTick struct {
	builtAt time.Time
	snap    *affinitySnapshot
}

// affinitySnapshotFor returns the shared snapshot for this publish window,
// building it once from the working set. The cache lifetime starts at the build
// time, and the hub pins one clock across an affinity refresh batch, so two
// affinity topics cannot straddle a 2s bucket boundary and publish different
// captured_at values for the same tick. Every topic passes the same in-flight
// payload, and the hub is the only caller, so it never runs per conversation
// card.
func (h *Hub) affinitySnapshotFor(ctx context.Context, now time.Time, active ActivePayload) *affinitySnapshot {
	h.affMu.Lock()
	defer h.affMu.Unlock()
	if h.aff != nil && !now.Before(h.aff.builtAt) && now.Sub(h.aff.builtAt) < affinityWindow {
		return h.aff.snap
	}
	snap := h.buildAffinitySnapshot(ctx, now, active)
	// Only a successful build is shared: a failure is retried by the next build
	// instead of hiding the affinity for the whole window.
	if snap != nil {
		h.aff = &affinityTick{builtAt: now, snap: snap}
	}
	return snap
}

// affinityWindow is the terminal merge window the affinity topics publish on.
// A snapshot is shared for this long from its build time so the two affinity
// topics, refreshed on independent per-topic phases, cannot be left a tick
// apart by a boundary crossing and make the client hide every affinity number
// (REQ-LIVE-026).
const affinityWindow = 2 * time.Second

func isAffinityTopic(name string) bool {
	switch name {
	case "live.conversations", "live.upstreams", "live.upstream-detail":
		return true
	default:
		return false
	}
}

// affinityCapturedAt is the window time stamped on every frame that carried the
// same affinity snapshot.
func (h *Hub) affinityCapturedAt(now time.Time) time.Time {
	return now.Truncate(affinityWindow)
}

// workingSetEventLimit bounds the terminal events one tick reads. The read asks
// for one row more: a full answer means the window was cut, and the payloads
// carry that fact instead of counting a truncated window as the whole truth.
const workingSetEventLimit = 2000

// buildAffinitySnapshot reads the tick's working set — the in-flight requests
// and the 5-minute terminal events — and the affinity buckets for the
// conversations they name. It returns nil when either read fails, so both
// topics show unknown instead of a fabricated summary.
func (h *Hub) buildAffinitySnapshot(ctx context.Context, now time.Time, active ActivePayload) *affinitySnapshot {
	events, err := h.q.LiveEvents(ctx, now.Add(-5*time.Minute), now, workingSetEventLimit+1)
	if err != nil {
		return nil
	}
	truncated := len(events) > workingSetEventLimit
	if truncated {
		events = events[:workingSetEventLimit]
	}
	upstreams, err := h.q.Upstreams(ctx)
	if err != nil {
		return nil
	}
	names := make(map[string]string, len(upstreams))
	for _, u := range upstreams {
		names[u.ID] = u.Name
	}
	type group struct {
		affKey store.AffinityKey
		models map[string]bool
		// newest holds the newest terminal attempt per model. An in-flight record
		// never enters it: it states no affinity source, so it cannot decide a
		// switch, whether by raising or by ending one.
		newest map[string]store.LiveEvent
	}
	groups := map[string]*group{}
	order := make([]string, 0, len(events)+len(active.Records))
	get := func(key string, affKey store.AffinityKey) *group {
		g := groups[key]
		if g == nil {
			g = &group{affKey: affKey, models: map[string]bool{}, newest: map[string]store.LiveEvent{}}
			groups[key] = g
			order = append(order, key)
		}
		return g
	}
	// The working set is the in-flight requests plus the last five minutes of
	// terminal events, so an in-flight record seeds its (conversation, model)
	// groups first: a conversation whose only attempt is still running still has
	// a card, and a model of a known conversation is not dropped until it
	// finishes. An in-flight record carries no affinity fields yet, so seeding
	// only names the model; the store's bindings resolve its target.
	for i := range active.Records {
		r := &active.Records[i]
		prompt, ok := normalizedPromptKey(r.PromptCacheKey)
		if !ok || r.DownstreamKeyID == nil || *r.DownstreamKeyID == "" {
			// Without a downstream key there is no affinity key, so the card has
			// no affinity information to show rather than an unassigned target.
			continue
		}
		model, ok := conversationModel(r.ResolvedModel, r.RequestedModel)
		if !ok {
			continue
		}
		key := conversationKey(r.DownstreamKeyID, &prompt, r.RequestID)
		get(key, store.AffinityKey{DownstreamKeyID: *r.DownstreamKeyID, PromptCacheKey: prompt}).models[model] = true
	}
	for _, e := range events {
		prompt, ok := normalizedPromptKey(e.PromptCacheKey)
		if !ok {
			continue
		}
		if e.DownstreamKeyID == nil || *e.DownstreamKeyID == "" {
			// Without a downstream key there is no affinity key, so the card has
			// no affinity information to show rather than an unassigned target.
			continue
		}
		model, ok := conversationModel(e.ResolvedModel, e.RequestedModel)
		if !ok {
			continue
		}
		key := conversationKey(e.DownstreamKeyID, &prompt, e.RequestID)
		g := get(key, store.AffinityKey{DownstreamKeyID: *e.DownstreamKeyID, PromptCacheKey: prompt})
		g.models[model] = true
		// Events arrive newest first, so the first sighting is the latest attempt.
		if _, seen := g.newest[model]; !seen {
			g.newest[model] = e
		}
	}
	keys := make([]store.AffinityKey, 0, len(order))
	for _, key := range order {
		keys = append(keys, groups[key].affKey)
	}
	states, err := h.q.AffinityStatesFor(ctx, keys)
	if err != nil {
		return nil
	}
	snap := &affinitySnapshot{
		capturedAt:     h.affinityCapturedAt(now),
		byConversation: make(map[string][]ConversationAffinity, len(order)),
		states:         states,
		names:          names,
		truncated:      truncated,
	}
	for _, key := range order {
		g := groups[key]
		models := make([]string, 0, len(g.models))
		for model := range g.models {
			models = append(models, model)
		}
		sort.Strings(models)
		list := make([]ConversationAffinity, 0, len(models))
		for _, model := range models {
			newest, ok := g.newest[model]
			var newestPtr *store.LiveEvent
			if ok {
				newestPtr = &newest
			}
			list = append(list, conversationAffinity(model, states[g.affKey], newestPtr, names))
		}
		snap.byConversation[key] = list
	}
	return snap
}

// upstreamAffinityTarget is one counted (model, effective target) row of an
// upstream's affinity breakdown: the target the counted conversations resolved
// that model to, its catalogue name (nil for an archived or unroutable target),
// and how many of those conversations landed on it. A nil id is 待分配.
type upstreamAffinityTarget struct {
	model string
	id    *string
	name  *string
	count int
}

// affinityTargetKey identifies one breakdown row: a model plus the id of the
// target it resolved to in the counted conversations. The empty id is 待分配,
// which keeps its own row apart from every real target.
type affinityTargetKey struct {
	model string
	id    string
}

// upstreamAffinityCount is one upstream's slice of the snapshot: the distinct
// conversations that target it, the deduplicated union of their models, and one
// row per (model, effective target) seen among those conversations.
type upstreamAffinityCount struct {
	conversations int
	models        map[string]bool
	targets       map[affinityTargetKey]*upstreamAffinityTarget
}

// upstreamCounts rolls the snapshot up per upstream. A conversation counts
// once for an upstream when at least one of its models targets it, and one
// conversation may count for several upstreams. Each counted conversation
// contributes a row for every model it has, so one model may split across the
// targets it resolved to in different counted conversations.
func (s *affinitySnapshot) upstreamCounts() map[string]*upstreamAffinityCount {
	out := map[string]*upstreamAffinityCount{}
	if s == nil {
		return out
	}
	for _, affinities := range s.byConversation {
		targets := map[string]bool{}
		for _, a := range affinities {
			if a.EffectiveUpstreamID != nil && *a.EffectiveUpstreamID != "" {
				targets[*a.EffectiveUpstreamID] = true
			}
		}
		for id := range targets {
			c := out[id]
			if c == nil {
				c = &upstreamAffinityCount{models: map[string]bool{}, targets: map[affinityTargetKey]*upstreamAffinityTarget{}}
				out[id] = c
			}
			c.conversations++
			for _, a := range affinities {
				c.models[a.Model] = true
				key := affinityTargetKey{model: a.Model}
				if a.EffectiveUpstreamID != nil {
					key.id = *a.EffectiveUpstreamID
				}
				row := c.targets[key]
				if row == nil {
					row = &upstreamAffinityTarget{model: a.Model}
					if key.id != "" {
						target := key.id
						row.id = &target
						row.name = a.EffectiveUpstreamName
					}
					c.targets[key] = row
				}
				row.count++
			}
		}
	}
	return out
}

// conversationAffinity resolves one model's display target and switch. An
// archived or missing upstream keeps its id but drops its name: the card must
// render an unavailable target instead of a plain name.
func conversationAffinity(model string, state store.AffinitySnapshotKey, newest *store.LiveEvent, names map[string]string) ConversationAffinity {
	exact := exactBindingFor(state, model)
	out := ConversationAffinity{Model: model, Source: "fresh"}
	switch {
	case exact != nil:
		target := exact.UpstreamID
		out.EffectiveUpstreamID = &target
		out.EffectiveUpstreamName = upstreamName(names, target)
		if exact.Source == "manual_seed" {
			out.Source = "manual_seed"
		} else {
			out.Source = "exact"
		}
		generation := exact.Generation
		out.Generation = &generation
	case state.Fallback != nil && state.Fallback.UpstreamID != "":
		target := state.Fallback.UpstreamID
		out.EffectiveUpstreamID = &target
		out.EffectiveUpstreamName = upstreamName(names, target)
		out.Source = "fallback"
	}
	// A switch is a deviation from a binding, so a manual seed and a fallback —
	// hard constraints — never report one (REQ-AFF-017), while an automatic
	// bucket and a conversation whose binding is gone both can.
	if out.Source != "manual_seed" && out.Source != "fallback" {
		out.Switch = affinitySwitch(newest, names, exact)
	}
	return out
}

// affinitySwitch derives the observed failover from the newest terminal attempt
// and the bucket that currently stands. The attempt's real upstream is the
// switch's to target; the from target is the bucket, because that is the target
// a deviation is measured against, and because the same bucket no longer
// differing is exactly how a switch ends. Only temporary_failover,
// fault_failover and tier_preference surface, and only a real deviation does.
func affinitySwitch(newest *store.LiveEvent, names map[string]string, binding *store.AffinityBinding) *AffinitySwitch {
	if newest == nil || newest.AffinitySource == nil {
		return nil
	}
	reason := *newest.AffinitySource
	if reason != "temporary_failover" && reason != "fault_failover" && reason != "tier_preference" {
		return nil
	}
	to := newest.UpstreamID
	if to == nil || *to == "" {
		return nil
	}
	out := &AffinitySwitch{
		ToUpstreamID: to, ToUpstreamName: upstreamName(names, *to),
		Reason: reason,
	}
	if reason == "temporary_failover" || reason == "tier_preference" {
		// The binding still stands: without one there is nothing to deviate from,
		// and a bucket that has caught up with the attempt ends the switch.
		if binding == nil || binding.UpstreamID == "" || binding.UpstreamID == *to {
			return nil
		}
		from := binding.UpstreamID
		out.FromUpstreamID = &from
		out.FromUpstreamName = upstreamName(names, from)
		return out
	}
	// fault_failover's from target is usage_events.affinity_previous_upstream_id,
	// which no summary carries yet: the old binding is gone, and the source
	// alone states the deviation, so only the reason and the new target render.
	// Once the takeover has written that target into the bucket the switch is
	// over, even though the fault is still the newest attempt (REQ-AFF-017).
	if binding != nil && binding.UpstreamID == *to {
		return nil
	}
	return out
}

// exactBindingFor finds the model's exact bucket. A binding is keyed by the
// resolved model, but a conversation whose event only carried a requested
// model still matches it.
func exactBindingFor(state store.AffinitySnapshotKey, model string) *store.AffinityBinding {
	var exact *store.AffinityBinding
	for i := range state.Exacts {
		b := &state.Exacts[i]
		if b.ResolvedModelID == model && (exact == nil || b.Generation > exact.Generation) {
			exact = b
		}
	}
	if exact != nil {
		return exact
	}
	for i := range state.Exacts {
		b := &state.Exacts[i]
		if b.RequestedModel == model && (exact == nil || b.Generation > exact.Generation) {
			exact = b
		}
	}
	return exact
}

// conversationModel is the conversation-level model of one attempt — a
// terminal event or an in-flight record: the resolved model when the core
// resolved one, otherwise the requested model.
func conversationModel(resolved, requested *string) (string, bool) {
	if resolved != nil && *resolved != "" {
		return *resolved, true
	}
	if requested != nil && *requested != "" {
		return *requested, true
	}
	return "", false
}

// upstreamName resolves a live catalogue name. An archived or missing upstream
// is an unavailable target: the id stays visible, the name does not exist.
func upstreamName(names map[string]string, id string) *string {
	if name, ok := names[id]; ok {
		return &name
	}
	return nil
}
