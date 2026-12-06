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
// (conversation, model) pair. fault_failover carries no from target: the old
// binding is gone and must not be reconstructed.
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
}

// affinityTick memoizes one snapshot per tick. A build failure is cached as a
// nil snapshot: the contract renders that as unknown, never as zero.
type affinityTick struct {
	tick time.Time
	snap *affinitySnapshot
}

// affinitySnapshotFor returns this tick's snapshot, building it once. The hub
// is the only caller, and it never runs per conversation card.
func (h *Hub) affinitySnapshotFor(ctx context.Context, now time.Time) *affinitySnapshot {
	tick := now.Truncate(h.opts.Tick)
	h.affMu.Lock()
	defer h.affMu.Unlock()
	if h.aff != nil && h.aff.tick.Equal(tick) {
		return h.aff.snap
	}
	snap := h.buildAffinitySnapshot(ctx, now)
	h.aff = &affinityTick{tick: tick, snap: snap}
	return snap
}

// affinityCapturedAt is the tick time stamped on every frame that carried the
// same affinity snapshot.
func (h *Hub) affinityCapturedAt(now time.Time) time.Time {
	return now.Truncate(h.opts.Tick)
}

// buildAffinitySnapshot reads the 5-minute terminal events and the affinity
// buckets for the conversations they name. It returns nil when either read
// fails, so both topics show unknown instead of a fabricated summary.
func (h *Hub) buildAffinitySnapshot(ctx context.Context, now time.Time) *affinitySnapshot {
	events, err := h.q.LiveEvents(ctx, now.Add(-5*time.Minute), now, 2000)
	if err != nil {
		return nil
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
		models []string
		newest map[string]store.LiveEvent
	}
	groups := map[string]*group{}
	order := make([]string, 0, len(events))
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
		model, ok := conversationModel(e)
		if !ok {
			continue
		}
		key := conversationKey(e.DownstreamKeyID, &prompt, e.RequestID)
		g := groups[key]
		if g == nil {
			g = &group{
				affKey: store.AffinityKey{DownstreamKeyID: *e.DownstreamKeyID, PromptCacheKey: prompt},
				newest: map[string]store.LiveEvent{},
			}
			groups[key] = g
			order = append(order, key)
		}
		// Events arrive newest first, so the first sighting is the latest attempt.
		if _, seen := g.newest[model]; !seen {
			g.newest[model] = e
			g.models = append(g.models, model)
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
	}
	for _, key := range order {
		g := groups[key]
		sort.Strings(g.models)
		list := make([]ConversationAffinity, 0, len(g.models))
		for _, model := range g.models {
			list = append(list, conversationAffinity(model, states[g.affKey], g.newest[model], names))
		}
		snap.byConversation[key] = list
	}
	return snap
}

// upstreamAffinityCount is one upstream's slice of the snapshot: the distinct
// conversations that target it and the deduplicated union of their models.
type upstreamAffinityCount struct {
	conversations int
	models        map[string]bool
}

// upstreamCounts rolls the snapshot up per upstream. A conversation counts
// once for an upstream when at least one of its models targets it, and one
// conversation may count for several upstreams.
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
				c = &upstreamAffinityCount{models: map[string]bool{}}
				out[id] = c
			}
			c.conversations++
			for _, a := range affinities {
				c.models[a.Model] = true
			}
		}
	}
	return out
}

// conversationAffinity resolves one model's display target and switch. An
// archived or missing upstream keeps its id but drops its name: the card must
// render an unavailable target instead of a plain name.
func conversationAffinity(model string, state store.AffinitySnapshotKey, newest store.LiveEvent, names map[string]string) ConversationAffinity {
	exact := exactBindingFor(state, model)
	out := ConversationAffinity{Model: model, Source: "fresh"}
	var automatic *string
	switch {
	case exact != nil:
		target := exact.UpstreamID
		out.EffectiveUpstreamID = &target
		out.EffectiveUpstreamName = upstreamName(names, target)
		if exact.Source == "manual_seed" {
			out.Source = "manual_seed"
		} else {
			out.Source = "exact"
			automatic = &target
		}
		generation := exact.Generation
		out.Generation = &generation
	case state.Fallback != nil && state.Fallback.UpstreamID != "":
		target := state.Fallback.UpstreamID
		out.EffectiveUpstreamID = &target
		out.EffectiveUpstreamName = upstreamName(names, target)
		out.Source = "fallback"
	}
	out.Switch = affinitySwitch(automatic, newest, names)
	return out
}

// affinitySwitch derives the observed failover from the newest terminal
// attempt. Only temporary_failover and fault_failover ever surface.
func affinitySwitch(automatic *string, newest store.LiveEvent, names map[string]string) *AffinitySwitch {
	if newest.AffinitySource == nil {
		return nil
	}
	reason := *newest.AffinitySource
	if reason != "temporary_failover" && reason != "fault_failover" {
		return nil
	}
	to := newest.AffinityUpstreamID
	if to == nil || *to == "" {
		to = newest.UpstreamID
	}
	if to == nil || *to == "" {
		return nil
	}
	if reason == "temporary_failover" {
		// The binding still stands; only report a detour away from the
		// automatic exact target.
		if automatic == nil || *automatic == *to {
			return nil
		}
		from := *automatic
		return &AffinitySwitch{
			FromUpstreamID: &from, FromUpstreamName: upstreamName(names, from),
			ToUpstreamID: to, ToUpstreamName: upstreamName(names, *to),
			Reason: reason,
		}
	}
	return &AffinitySwitch{
		ToUpstreamID: to, ToUpstreamName: upstreamName(names, *to),
		Reason: reason,
	}
}

// exactBindingFor finds the model's exact bucket. A binding is keyed by the
// resolved model, but a conversation whose event only carried a requested
// model still matches it.
func exactBindingFor(state store.AffinitySnapshotKey, model string) *store.AffinityBinding {
	for i := range state.Exacts {
		if state.Exacts[i].ResolvedModelID == model {
			return &state.Exacts[i]
		}
	}
	for i := range state.Exacts {
		if state.Exacts[i].RequestedModel == model {
			return &state.Exacts[i]
		}
	}
	return nil
}

// conversationModel is the conversation-level model of an event: the resolved
// model when the core resolved one, otherwise the requested model.
func conversationModel(e store.LiveEvent) (string, bool) {
	if e.ResolvedModel != nil && *e.ResolvedModel != "" {
		return *e.ResolvedModel, true
	}
	if e.RequestedModel != nil && *e.RequestedModel != "" {
		return *e.RequestedModel, true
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
