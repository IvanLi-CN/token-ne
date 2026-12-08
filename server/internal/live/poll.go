package live

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/cores"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

// ActiveInstance is one core as the live view reports it. Inflight is the
// instance's deduplicated non-unknown records plus the core-reported overflow.
type ActiveInstance struct {
	InstanceID     string `json:"instance_id"`
	State          string `json:"state"`
	Weight         int    `json:"weight"`
	Inflight       int    `json:"inflight"`
	ConfigRevision *int64 `json:"config_revision"`
	HeartbeatAgeMS *int64 `json:"heartbeat_age_ms"`
	LiveSupported  bool   `json:"live_supported"`
}

// ActivePayload is the merged in-flight view. Records are deduplicated by
// request_id across instances and bounded by the hub's active cap.
type ActivePayload struct {
	CapturedAt time.Time `json:"captured_at"`
	// Overflow counts active records the bounded snapshot omitted: core-reported
	// displacement plus hub truncation of non-unknown records. Unknown grace
	// records are not active and are not counted.
	Overflow  int                  `json:"overflow"`
	Instances []ActiveInstance     `json:"instances"`
	Records   []cores.ActiveRecord `json:"records"`
}

type missingRecord struct {
	record cores.ActiveRecord
	since  time.Time
}

type pollResult struct {
	inst   store.LiveInstance
	active cores.LiveActive
	ok     bool
}

func eligible(i store.LiveInstance) bool {
	return i.LiveSupported && i.Address != "" && (i.State == "running" || i.State == "warming")
}

func (h *Hub) poll(ctx context.Context) {
	if h.q == nil {
		return
	}
	instances, err := h.q.LiveInstances(ctx)
	if err != nil {
		// A failed instance read is unknown, not a stale "live" answer.
		h.mu.Lock()
		h.active = ActivePayload{CapturedAt: h.now(), Instances: []ActiveInstance{}, Records: []cores.ActiveRecord{}}
		h.previous = map[string]map[string]cores.ActiveRecord{}
		h.missing = map[string]missingRecord{}
		h.mu.Unlock()
		return
	}
	results := h.pollInstances(ctx, instances)
	h.mu.Lock()
	h.applyPoll(results, h.now())
	h.mu.Unlock()
}

func (h *Hub) pollInstances(ctx context.Context, instances []store.LiveInstance) []pollResult {
	results := make([]pollResult, len(instances))
	for i, inst := range instances {
		results[i] = pollResult{inst: inst}
	}
	if h.peer == nil {
		return results
	}
	limit := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for i := range instances {
		if !eligible(instances[i]) {
			continue
		}
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			limit <- struct{}{}
			defer func() { <-limit }()
			callCtx, cancel := context.WithTimeout(ctx, h.opts.Poll)
			defer cancel()
			active, err := h.peer.Active(callCtx, instances[i].Address, instances[i].ID)
			if err == nil {
				results[i].active, results[i].ok = active, true
			}
		}(i)
	}
	wg.Wait()
	return results
}

func (h *Hub) applyPoll(results []pollResult, now time.Time) {
	payload := ActivePayload{CapturedAt: now, Instances: []ActiveInstance{}, Records: []cores.ActiveRecord{}}
	current := map[string]map[string]cores.ActiveRecord{}
	responded := map[string]bool{}
	merged := map[string]cores.ActiveRecord{}
	overflow := 0
	overflowByInstance := map[string]int{}

	for _, r := range results {
		if r.ok {
			seen := make(map[string]cores.ActiveRecord, len(r.active.Active))
			for _, record := range r.active.Active {
				// The record's instance must be the one that answered; a core
				// cannot attribute a request to a sibling.
				record.InstanceID = r.inst.ID
				seen[record.RequestID] = record
				if _, exists := merged[record.RequestID]; !exists {
					merged[record.RequestID] = record
				}
				delete(h.missing, record.RequestID)
			}
			current[r.inst.ID] = seen
			responded[r.inst.ID] = true
			overflow += r.active.Overflow
			overflowByInstance[r.inst.ID] += r.active.Overflow
		}
		state := r.inst.State
		if !r.ok && eligible(r.inst) {
			state = "unknown"
		}
		payload.Instances = append(payload.Instances, ActiveInstance{
			InstanceID:     r.inst.ID,
			State:          state,
			Weight:         r.inst.Weight,
			ConfigRevision: r.inst.Revision,
			HeartbeatAgeMS: heartbeatAge(r.inst.HeartbeatAt, now),
			LiveSupported:  r.inst.LiveSupported,
		})
	}

	// A record that disappeared from a reachable instance stays marked unknown
	// for the grace period, then leaves the live view entirely. An unreachable
	// instance contributes nothing: its history is never counted as active.
	for id, previous := range h.previous {
		if !responded[id] {
			continue
		}
		next := current[id]
		for requestID, record := range previous {
			if _, ok := next[requestID]; ok {
				continue
			}
			if _, tracked := h.missing[requestID]; !tracked {
				h.missing[requestID] = missingRecord{record: record, since: now}
			}
		}
	}
	for requestID, m := range h.missing {
		if _, current := merged[requestID]; current {
			delete(h.missing, requestID)
			continue
		}
		if now.Sub(m.since) >= h.opts.MissingTTL {
			delete(h.missing, requestID)
			continue
		}
		m.record.Unknown = true
		merged[requestID] = m.record
	}
	h.previous = current

	records := make([]cores.ActiveRecord, 0, len(merged))
	for _, record := range merged {
		records = append(records, record)
	}
	sort.Slice(records, func(i, j int) bool {
		if records[i].StartedAt.Equal(records[j].StartedAt) {
			return records[i].RequestID < records[j].RequestID
		}
		return records[i].StartedAt.After(records[j].StartedAt)
	})
	if len(records) > h.opts.MaxActive {
		// Unknown grace records are not active; dropping one must not inflate
		// the in-flight KPI through overflow.
		for _, record := range records[h.opts.MaxActive:] {
			if !record.Unknown {
				overflow++
			}
		}
		records = records[:h.opts.MaxActive]
	}

	perInstance := map[string]int{}
	for _, record := range merged {
		if !record.Unknown {
			perInstance[record.InstanceID]++
		}
	}
	for i := range payload.Instances {
		id := payload.Instances[i].InstanceID
		payload.Instances[i].Inflight = perInstance[id] + overflowByInstance[id]
	}
	sortInstances(payload.Instances)
	payload.Records = records
	payload.Overflow = overflow
	h.active = payload
}

func heartbeatAge(t *time.Time, now time.Time) *int64 {
	if t == nil {
		return nil
	}
	ms := now.Sub(*t).Milliseconds()
	if ms < 0 {
		ms = 0
	}
	return &ms
}
