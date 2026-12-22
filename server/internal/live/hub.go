package live

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/cores"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

const sseChannelSize = 8192

// Hub owns the in-memory live view: connection registry, per-topic replay
// rings and the aggregated core active snapshot. It has no persistent state.
type Hub struct {
	opts Options
	q    Queries
	peer Peer
	now  func() time.Time

	mu       sync.Mutex
	conns    map[*conn]struct{}
	topics   map[string]*topicState
	active   ActivePayload
	previous map[string]map[string]cores.ActiveRecord
	missing  map[string]missingRecord
	buildMu  sync.Mutex
	// buildNow pins the clock for one refresh batch so every affinity topic
	// reads the same snapshot and captured_at even when their phases differ.
	buildNow time.Time
	skipped  atomic.Uint64
	probeMu  sync.Mutex
	probes   map[string]ProbeView

	// aff caches one working-set affinity snapshot per publish window so
	// live.conversations and live.upstreams publish the same captured_at however
	// their per-topic refresh phases interleave.
	affMu sync.Mutex
	aff   *affinityTick
}

func (h *Hub) buildTime() time.Time {
	if !h.buildNow.IsZero() {
		return h.buildNow
	}
	return h.now()
}

type conn struct {
	ch      chan []byte
	subs    map[string]bool
	ready   bool
	skipped atomic.Uint64
}

func NewHub(o Options) *Hub {
	o = o.withDefaults()
	now := o.Now()
	return &Hub{
		opts:     o,
		q:        o.Queries,
		peer:     o.Peer,
		now:      o.Now,
		conns:    map[*conn]struct{}{},
		topics:   map[string]*topicState{},
		previous: map[string]map[string]cores.ActiveRecord{},
		missing:  map[string]missingRecord{},
		probes:   map[string]ProbeView{},
		active:   ActivePayload{CapturedAt: now, Instances: []ActiveInstance{}, Records: []cores.ActiveRecord{}},
	}
}

// Run polls cores and refreshes subscribed topics until ctx ends.
func (h *Hub) Run(ctx context.Context) {
	ticker := time.NewTicker(h.opts.Tick)
	defer ticker.Stop()
	lastPoll := time.Time{}
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			now := h.now()
			if lastPoll.IsZero() || now.Sub(lastPoll) >= h.opts.Poll {
				h.poll(ctx)
				lastPoll = now
			}
			h.refresh(ctx)
			h.prune()
		}
	}
}

// Active returns a shallow copy of the current aggregated snapshot. Records
// and instance slices are replaced as a whole on every poll, never mutated in
// place, so the copy is safe to read without the hub lock.
func (h *Hub) Active() ActivePayload {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.active
}

type requestError struct {
	status        int
	code, message string
}

func (e *requestError) Error() string { return e.message }

type streamRequest struct {
	subs   []spec
	resume *cursorValue
}

func parseStream(r *http.Request, maxTopics int) (streamRequest, error) {
	raw := r.URL.Query().Get("topics")
	if raw == "" {
		return streamRequest{}, &requestError{400, "malformed_request", "topics is required"}
	}
	if len(raw) > 16<<10 {
		return streamRequest{}, &requestError{400, "malformed_request", "topics is too long"}
	}
	encoded := []byte(raw)
	if decoded, err := base64.RawURLEncoding.DecodeString(raw); err == nil {
		encoded = decoded
	} else if decoded, err := base64.URLEncoding.DecodeString(raw); err == nil {
		encoded = decoded
	} else {
		return streamRequest{}, &requestError{400, "malformed_request", "topics must be base64url encoded JSON"}
	}
	var items []json.RawMessage
	if err := json.Unmarshal(encoded, &items); err != nil || items == nil {
		return streamRequest{}, &requestError{400, "malformed_request", "topics must be a JSON array"}
	}
	if len(items) > maxTopics {
		return streamRequest{}, &requestError{429, "too_many_topics", "subscription exceeds the topic limit"}
	}
	out := streamRequest{}
	for i, item := range items {
		dec := json.NewDecoder(bytes.NewReader(item))
		dec.DisallowUnknownFields()
		var v struct {
			Name   string          `json:"name"`
			Params json.RawMessage `json:"params"`
		}
		if err := dec.Decode(&v); err != nil || v.Name == "" {
			return streamRequest{}, &requestError{400, "malformed_request", "topics[" + strconv.Itoa(i) + "] must name a topic"}
		}
		s := parseSpec(v.Name, v.Params)
		out.subs = append(out.subs, s)
	}
	resume, err := decodeCursor(r.URL.Query().Get("resume"))
	if err == nil {
		out.resume = resume
	}
	return out, nil
}

// ServeHTTP streams snapshot/replay/live frames until the client leaves.
func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	req, err := parseStream(r, h.opts.MaxTopics)
	if err != nil {
		re := err.(*requestError)
		writeJSONError(w, re.status, re.code, re.message)
		return
	}

	c := &conn{ch: make(chan []byte, sseChannelSize), subs: map[string]bool{}}
	h.mu.Lock()
	if len(h.conns) >= h.opts.MaxConnections {
		h.mu.Unlock()
		writeJSONError(w, http.StatusTooManyRequests, "too_many_connections", "connection limit reached")
		return
	}
	h.conns[c] = struct{}{}
	h.mu.Unlock()
	defer h.removeConn(c)

	states := make([]*topicState, len(req.subs))
	for i, s := range req.subs {
		st, _ := h.ensureTopic(r.Context(), s)
		states[i] = st
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)
	if flusher != nil {
		flusher.Flush()
	}

	h.mu.Lock()
	for i, st := range states {
		c.subs[st.key] = true
		h.enqueueInitial(c, st, req.resume, req.subs[i])
	}
	c.ready = true
	h.mu.Unlock()

	controller := http.NewResponseController(w)
	heartbeat := time.NewTicker(h.opts.Heartbeat)
	defer heartbeat.Stop()
	deadline := func() { _ = controller.SetWriteDeadline(h.now().Add(h.opts.WriteLimit)) }
	for {
		select {
		case <-r.Context().Done():
			return
		case block := <-c.ch:
			deadline()
			if _, err := w.Write(block); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		case <-heartbeat.C:
			deadline()
			if _, err := w.Write([]byte(":\n\n")); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
	}
}

func (h *Hub) removeConn(c *conn) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.conns, c)
	for key := range c.subs {
		if st := h.topics[key]; st != nil && st.subs > 0 {
			st.subs--
		}
	}
}

func (h *Hub) enqueueInitial(c *conn, st *topicState, resume *cursorValue, sub spec) {
	if st.errCode != "" {
		h.enqueue(c, frameBlock(st, ringFrame{typ: "unavailable", code: st.errCode, message: st.errMsg}, "unavailable"), st)
		return
	}
	if resume != nil && resume.Key == st.key && st.covers(resume.Seq, h.now(), h.opts.RingAge) {
		for _, f := range st.ring {
			if f.seq > resume.Seq {
				h.enqueue(c, frameBlock(st, f, "replay"), st)
			}
		}
		return
	}
	h.enqueue(c, frameBlock(st, ringFrame{seq: st.seq, typ: "snapshot", payload: st.payload}, "snapshot"), st)
}

func (h *Hub) enqueue(c *conn, block []byte, st *topicState) {
	select {
	case c.ch <- block:
	default:
		if st != nil {
			st.skipped++
		}
		c.skipped.Add(1)
		h.skipped.Add(1)
	}
}

func frameBlock(st *topicState, f ringFrame, typ string) []byte {
	env := Envelope{Type: typ, Topic: st.spec.Name, Cursor: encodeCursor(st.key, f.seq)}
	switch typ {
	case "unavailable":
		env.ErrorCode, env.Message = f.code, f.message
		// Every frame carries payload, including an empty object for a
		// topic-local failure, so a strict client parser cannot drop it.
		env.Payload = json.RawMessage("{}")
	default:
		env.Payload = f.payload
	}
	b, _ := json.Marshal(env)
	return append(append([]byte("data: "), b...), '\n', '\n')
}

func (h *Hub) topicReady(st *topicState, s spec, now time.Time) bool {
	if st == nil || !st.built || st.errCode != "" && !s.unknown {
		return false
	}
	return s.unknown || now.Sub(st.lastBuilt) < refreshInterval(s.Name)
}

func (h *Hub) ensureTopic(ctx context.Context, s spec) (*topicState, *Unavailable) {
	key := s.key()
	h.mu.Lock()
	st := h.topics[key]
	if h.topicReady(st, s, h.now()) {
		st.subs++
		h.mu.Unlock()
		return st, nil
	}
	h.mu.Unlock()

	h.buildMu.Lock()
	defer h.buildMu.Unlock()
	h.mu.Lock()
	st = h.topics[key]
	if st == nil {
		st = &topicState{key: key, spec: s}
		h.topics[key] = st
	}
	if h.topicReady(st, s, h.now()) {
		st.subs++
		h.mu.Unlock()
		return st, nil
	}
	h.mu.Unlock()

	now := h.now()
	h.buildNow = now
	active := h.Active()
	// Publishing a rebuilt topic must not depend on the new subscriber's
	// request lifetime: a canceled subscribe must not poison sibling or
	// existing subscribers with an unavailable frame.
	buildCtx := context.WithoutCancel(ctx)
	payload, uerr := h.build(buildCtx, s, active)
	if isAffinityTopic(s.Name) {
		// Rebuild every other subscribed affinity topic under the same pinned
		// clock so a newly subscribed topic cannot publish a newer captured_at
		// than its siblings and make the client hide affinity for a tick.
		h.mu.Lock()
		others := make([]*topicState, 0, len(h.topics))
		for otherKey, other := range h.topics {
			if otherKey == key || other == st || other.subs == 0 || !other.built || !isAffinityTopic(other.spec.Name) {
				continue
			}
			others = append(others, other)
		}
		h.mu.Unlock()
		for _, other := range others {
			otherPayload, otherErr := h.build(buildCtx, other.spec, active)
			h.mu.Lock()
			if current := h.topics[other.key]; current == other {
				h.publish(other, otherPayload, otherErr, now)
			}
			h.mu.Unlock()
		}
	}
	h.buildNow = time.Time{}
	h.mu.Lock()
	defer h.mu.Unlock()
	if st.built {
		// Preserve cursor continuity for any existing subscriber: a rebuild is
		// just another payload, not a new stream.
		h.publish(st, payload, uerr, now)
	} else {
		st.built = true
		st.lastBuilt = now
		if uerr != nil {
			st.errCode, st.errMsg = uerr.Code, uerr.Message
		} else if len(payload) > h.opts.MaxFrameBytes {
			st.errCode, st.errMsg = "payload_too_large", "topic snapshot exceeds the frame limit"
		} else {
			st.errCode, st.errMsg = "", ""
			st.payload = payload
			st.seq = 1
		}
	}
	st.subs++
	return st, nil
}

func (h *Hub) refresh(ctx context.Context) {
	now := h.now()
	h.mu.Lock()
	due := make([]*topicState, 0, len(h.topics))
	includeAffinity := false
	for _, st := range h.topics {
		if st.subs == 0 || !st.built {
			continue
		}
		if now.Sub(st.lastBuilt) >= refreshInterval(st.spec.Name) {
			due = append(due, st)
			includeAffinity = includeAffinity || isAffinityTopic(st.spec.Name)
		}
	}
	if includeAffinity {
		dueKeys := make(map[string]bool, len(due))
		for _, st := range due {
			dueKeys[st.key] = true
		}
		for key, st := range h.topics {
			if st.subs > 0 && st.built && isAffinityTopic(st.spec.Name) && !dueKeys[key] {
				due = append(due, st)
			}
		}
	}
	h.mu.Unlock()
	if len(due) == 0 {
		return
	}
	h.buildMu.Lock()
	defer h.buildMu.Unlock()
	h.buildNow = now
	defer func() { h.buildNow = time.Time{} }()

	for _, st := range due {
		payload, uerr := h.build(ctx, st.spec, h.Active())
		h.mu.Lock()
		if current := h.topics[st.key]; current == st {
			h.publish(st, payload, uerr, now)
		}
		h.mu.Unlock()
	}
}

func (h *Hub) publish(st *topicState, payload json.RawMessage, uerr *Unavailable, now time.Time) {
	st.lastBuilt = now
	if uerr != nil {
		if st.errCode == uerr.Code && st.errMsg == uerr.Message {
			return
		}
		st.errCode, st.errMsg = uerr.Code, uerr.Message
		st.seq++
		f := ringFrame{seq: st.seq, typ: "unavailable", code: uerr.Code, message: uerr.Message, at: now}
		st.append(f, now, h.opts)
		h.broadcast(st, f)
		return
	}
	if len(payload) > h.opts.MaxFrameBytes {
		h.publish(st, nil, unavailable("payload_too_large", "topic snapshot exceeds the frame limit"), now)
		return
	}
	typ := "live"
	recovered := st.errCode != ""
	if recovered {
		typ = "snapshot"
	}
	st.errCode, st.errMsg = "", ""
	if !recovered && bytes.Equal(st.payload, payload) {
		return
	}
	st.payload = payload
	st.seq++
	f := ringFrame{seq: st.seq, typ: typ, payload: payload, at: now}
	st.append(f, now, h.opts)
	h.broadcast(st, f)
}

func (h *Hub) broadcast(st *topicState, f ringFrame) {
	block := frameBlock(st, f, f.typ)
	for c := range h.conns {
		if !c.ready || !c.subs[st.key] {
			continue
		}
		h.enqueue(c, block, st)
	}
}

func (h *Hub) prune() {
	now := h.now()
	h.mu.Lock()
	defer h.mu.Unlock()
	for key, st := range h.topics {
		if st.subs == 0 && now.Sub(st.lastBuilt) > h.opts.RingAge+30*time.Second {
			delete(h.topics, key)
		}
	}
}

// sortInstances keeps the instance list deterministic across polls.
func sortInstances(list []ActiveInstance) {
	sort.Slice(list, func(i, j int) bool { return list[i].InstanceID < list[j].InstanceID })
}

func unavailableJSON(err error) *Unavailable {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return unavailable("timeout", "topic snapshot timed out")
	}
	var field *store.FieldError
	if errors.As(err, &field) {
		return unavailable("invalid_params", field.Reason)
	}
	return unavailable("unavailable", "topic snapshot is unavailable")
}

func writeJSONError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if status == http.StatusTooManyRequests {
		w.Header().Set("Retry-After", "1")
	}
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": code, "message": message}})
}

// RecordProbe stores one admin-triggered test result for the live panels. The
// value lives only in this process; a restart returns to unknown.
func (h *Hub) RecordProbe(kind, id string, ok bool, at time.Time, errorClass *string) {
	if id == "" {
		return
	}
	h.probeMu.Lock()
	defer h.probeMu.Unlock()
	h.probes[kind+":"+id] = ProbeView{OK: ok, At: at.UTC(), ErrorClass: errorClass}
}

func (h *Hub) probe(kind, id string) *ProbeView {
	h.probeMu.Lock()
	defer h.probeMu.Unlock()
	p, ok := h.probes[kind+":"+id]
	if !ok {
		return nil
	}
	return &p
}
