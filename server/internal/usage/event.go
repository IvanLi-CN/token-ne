package usage

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
)

const (
	MaxBytes      = 4 << 20
	MaxEvents     = 1000
	MaxRejections = 100
)

type Event struct {
	EventID    string    `json:"event_id"`
	RequestID  string    `json:"request_id"`
	OccurredAt time.Time `json:"occurred_at"`
	// CoreVersion, CoreInstance, Endpoint and Stream describe the gateway
	// attempt that produced the event; imported history has no gateway and
	// leaves them empty, so they are optional on the wire.
	CoreVersion     *string `json:"core_version"`
	CoreInstance    *string `json:"core_instance"`
	DownstreamKeyID *string `json:"downstream_key_id"`
	// PromptCacheKey is optional metadata for live conversation grouping. It is
	// never a body, never affects cost or authorization, and ingest normalizes it
	// before validation instead of rejecting the event.
	PromptCacheKey *string `json:"prompt_cache_key"`
	// Affinity fields record the binding context of the terminal attempt.
	// AffinityUpstreamID is the first attempt's target; a later switch is
	// described by AffinitySource rather than by rewriting this id.
	AffinityEpoch      *int64  `json:"affinity_epoch"`
	AffinityGeneration *int64  `json:"affinity_generation"`
	AffinitySource     *string `json:"affinity_source"`
	AffinityUpstreamID *string `json:"affinity_upstream_id"`
	UpstreamID         *string `json:"upstream_id"`
	Endpoint           *string `json:"endpoint"`
	RequestedModel     *string `json:"requested_model"`
	ResolvedModel      *string `json:"resolved_model"`
	UpstreamModel      *string `json:"upstream_model"`
	// EgressMode and EgressProxyID record the egress of the attempt that
	// produced the terminal state; a request that retried across direct and
	// proxied candidates carries only the terminal attempt's value. Events with
	// no upstream attempt omit both.
	EgressMode    *string `json:"egress_mode"`
	EgressProxyID *string `json:"egress_proxy_id"`
	// Conversion names the converter chosen for the terminal attempt, or stays
	// null when the upstream wire protocol already matched the downstream
	// endpoint. It is metadata for attribution, never request content.
	Conversion          *string `json:"conversion"`
	Stream              *bool   `json:"stream"`
	HTTPStatus          *int    `json:"http_status"`
	StatusRewrittenFrom *int    `json:"status_rewritten_from"`
	Outcome             string  `json:"outcome"`
	ErrorClass          *string `json:"error_class"`
	ErrorCode           *string `json:"error_code"`
	ErrorMessage        *string `json:"error_message"`
	// Upstream error detail is the structured error object the upstream
	// returned. It is separate from the gateway classification above and stays
	// null for old cores, imported history and non-structured failures.
	UpstreamErrorCode    *string `json:"upstream_error_code"`
	UpstreamErrorType    *string `json:"upstream_error_type"`
	UpstreamErrorMessage *string `json:"upstream_error_message"`
	// RewrittenCode is the status rewrite rule code returned downstream. It is
	// null for pass-through responses, fixed local mappings and old cores.
	RewrittenCode *string `json:"rewritten_code"`
	// ReasoningEffort is the effort the client asked for; display metadata only.
	ReasoningEffort   *string        `json:"reasoning_effort"`
	AttemptCount      int            `json:"attempt_count"`
	Attempts          []Attempt      `json:"attempts"`
	Route             *RouteSnapshot `json:"route_trace"`
	TextInputTokens   *int64         `json:"text_input_tokens"`
	TextOutputTokens  *int64         `json:"text_output_tokens"`
	InputTokens       *int64         `json:"input_tokens"`
	CachedInputTokens *int64         `json:"cached_input_tokens"`
	CacheWriteTokens  *int64         `json:"cache_write_tokens"`
	AudioInputTokens  *int64         `json:"audio_input_tokens"`
	AudioOutputTokens *int64         `json:"audio_output_tokens"`
	// Image token dimensions are independent of the text dimensions. Image
	// input excludes cached image input, so each dimension bills at its own
	// rate. cached_image_input_tokens stays null when the provider reports no
	// cached image partition.
	ImageInputTokens       *int64 `json:"image_input_tokens"`
	CachedImageInputTokens *int64 `json:"cached_image_input_tokens"`
	ImageOutputTokens      *int64 `json:"image_output_tokens"`
	OutputTokens           *int64 `json:"output_tokens"`
	ReasoningTokens        *int64 `json:"reasoning_tokens"`
	TotalTokens            *int64 `json:"total_tokens"`
	TTFT                   *int   `json:"ttft_ms"`
	AttemptTTFB            *int   `json:"attempt_ttfb_ms"`
	Duration               *int   `json:"duration_ms"`
	AttemptDuration        *int   `json:"attempt_duration_ms"`
	// UpstreamTTFB and UpstreamDuration are deprecated v1 aliases. The core
	// dual-writes them with the attempt_* fields; ingest prefers attempt_*.
	UpstreamTTFB     *int   `json:"upstream_ttfb_ms"`
	UpstreamDuration *int   `json:"upstream_duration_ms"`
	RequestBytes     *int64 `json:"request_bytes"`
	ResponseBytes    *int64 `json:"response_bytes"`
	// Transport compression facts of the terminal attempt. All are optional so
	// imported history and phase-one cores persist them as NULL; request_bytes
	// and response_bytes remain the downstream-wire aliases.
	RequestBytesDownstream            *int64  `json:"request_bytes_downstream"`
	RequestBytesDecoded               *int64  `json:"request_bytes_decoded"`
	RequestBytesUpstream              *int64  `json:"request_bytes_upstream"`
	RequestContentEncodingDownstream  *string `json:"request_content_encoding_downstream"`
	RequestContentEncodingUpstream    *string `json:"request_content_encoding_upstream"`
	RequestCompressionAlgorithm       *string `json:"request_compression_algorithm"`
	RequestCompressionMode            *string `json:"request_compression_mode"`
	RequestCompressionLevel           *string `json:"request_compression_level"`
	RequestBodyRewritten              *bool   `json:"request_body_rewritten"`
	ResponseBytesUpstream             *int64  `json:"response_bytes_upstream"`
	ResponseBytesDecoded              *int64  `json:"response_bytes_decoded"`
	ResponseBytesDownstream           *int64  `json:"response_bytes_downstream"`
	ResponseContentEncodingUpstream   *string `json:"response_content_encoding_upstream"`
	ResponseContentEncodingDownstream *string `json:"response_content_encoding_downstream"`
	ResponseCompressionMode           *string `json:"response_compression_mode"`
}

type Batch struct {
	Instance   string
	Events     []Event
	Rejections []Rejection
}

// Rejection is a request refused before any upstream attempt. It never enters
// usage_events; ingest writes it to route_rejections only.
type Rejection struct {
	OccurredAt      time.Time `json:"occurred_at"`
	RequestID       string    `json:"request_id"`
	DownstreamKeyID *string   `json:"downstream_key_id"`
	RequestedModel  *string   `json:"requested_model"`
	Endpoint        *string   `json:"endpoint"`
	Reason          string    `json:"reason"`
	Detail          *string   `json:"detail"`
	HTTPStatus      int       `json:"http_status"`
	Count           int       `json:"count"`
	Sampled         bool      `json:"sampled"`
}

// Attempt is one upstream send within a request. Only the terminal attempt
// feeds accounting; every attempt is retained for routing observability.
type Attempt struct {
	AttemptIndex  int        `json:"attempt_index"`
	UpstreamID    *string    `json:"upstream_id"`
	UpstreamModel *string    `json:"upstream_model"`
	EgressMode    *string    `json:"egress_mode"`
	EgressProxyID *string    `json:"egress_proxy_id"`
	StartedAt     *time.Time `json:"started_at"`
	TTFB          *int       `json:"ttfb_ms"`
	Duration      *int       `json:"duration_ms"`
	HTTPStatus    *int       `json:"http_status"`
	ErrorClass    *string    `json:"error_class"`
	ErrorCode     *string    `json:"error_code"`
	Retry         bool       `json:"retry"`
	Terminal      bool       `json:"terminal"`
}

// RouteSnapshot is the candidate set captured before the first attempt.
type RouteSnapshot struct {
	RequestedModel string           `json:"requested_model"`
	ResolvedModel  string           `json:"resolved_model"`
	Resolution     json.RawMessage  `json:"resolution"`
	Affinity       json.RawMessage  `json:"affinity"`
	Candidates     []RouteCandidate `json:"candidates"`
	Excluded       []RouteExcluded  `json:"excluded"`
	Truncated      bool             `json:"truncated"`
}

type RouteCandidate struct {
	UpstreamID    string  `json:"upstream_id"`
	UpstreamModel string  `json:"upstream_model"`
	Tier          string  `json:"tier,omitempty"`
	Order         int     `json:"order,omitempty"`
	State         string  `json:"state"`
	Selected      bool    `json:"selected"`
	Reason        *string `json:"reason"`
	ReasonCode    string  `json:"reason_code,omitempty"`
}

type RouteExcluded struct {
	UpstreamID    string `json:"upstream_id"`
	UpstreamModel string `json:"upstream_model"`
	Reason        string `json:"reason"`
}

type Problem struct {
	Status              int
	Path, Field, Reason string
}

func (p *Problem) Error() string { return p.Reason }

var ErrUnknownInstance = errors.New("core instance is not registered")

func EventProblem(index int, field, reason string) *Problem {
	return &Problem{422, fmt.Sprintf("events[%d].%s", index, field), field, reason}
}

// PromptCacheKeyMaxRunes bounds the metadata column. Values longer than this
// are truncated by rune, not byte, so the stored value is still valid UTF-8.
const PromptCacheKeyMaxRunes = 256

// NormalizePromptCacheKey turns the optional metadata into what the schema
// accepts: an empty or NUL-bearing value becomes absent, and an overlong value
// keeps its first 256 runes. Usage ingest never rejects an event over this
// field. The affinity management API applies the same normalization before
// looking a conversation up, so a long URL segment addresses the same row the
// data plane would write — and there a nil result is a 422, because a blank key
// addresses no row.
func NormalizePromptCacheKey(v *string) *string {
	if v == nil {
		return nil
	}
	trimmed := strings.TrimSpace(*v)
	if trimmed == "" || strings.ContainsRune(trimmed, 0) {
		return nil
	}
	runes := []rune(trimmed)
	if len(runes) <= PromptCacheKeyMaxRunes {
		return &trimmed
	}
	truncated := strings.TrimSpace(string(runes[:PromptCacheKeyMaxRunes]))
	if truncated == "" {
		return nil
	}
	return &truncated
}

func CanonicalUUID(s string, v7 bool) bool {
	u, err := uuid.Parse(s)
	return err == nil && s == u.String() && (!v7 || u.Version() == 7 && u.Variant() == uuid.RFC4122)
}

func utc(t time.Time) bool {
	_, offset := t.Zone()
	return !t.IsZero() && offset == 0 && t.Year() >= 1
}

// Decode ignores unknown fields as required by v1. Known fields use exact wire names.
func Decode(body []byte, messageID, batchID, instanceHeader string, now time.Time) (Batch, *Problem) {
	bad := func(reason string) (Batch, *Problem) { return Batch{}, &Problem{Status: 400, Reason: reason} }
	var envelope struct {
		Version   int       `json:"protocol_version"`
		MessageID string    `json:"message_id"`
		SentAt    time.Time `json:"sent_at"`
		Type      string    `json:"type"`
		Payload   struct {
			BatchID    string            `json:"batch_id"`
			Instance   string            `json:"core_instance_id"`
			Events     []json.RawMessage `json:"events"`
			Rejections []json.RawMessage `json:"rejections"`
		} `json:"payload"`
	}
	if !utf8.Valid(body) || json.Unmarshal(body, &envelope) != nil {
		return bad("invalid JSON or field type")
	}
	p := envelope.Payload
	if envelope.Version != 1 || envelope.Type != "usage_batch" ||
		!CanonicalUUID(envelope.MessageID, true) || messageID != envelope.MessageID ||
		!utc(envelope.SentAt) || envelope.SentAt.After(now.Add(5*time.Minute)) ||
		!CanonicalUUID(p.BatchID, false) || batchID != p.BatchID ||
		!CanonicalUUID(p.Instance, false) || instanceHeader != "" && instanceHeader != p.Instance ||
		len(p.Events) == 0 && len(p.Rejections) == 0 {
		return bad("invalid usage batch envelope or protocol headers")
	}
	if len(p.Events) > MaxEvents {
		return Batch{}, &Problem{Status: 413, Reason: "batch exceeds 1000 events"}
	}
	if len(p.Rejections) > MaxRejections {
		return Batch{}, &Problem{Status: 413, Reason: "batch exceeds 100 rejections"}
	}
	out := Batch{Instance: p.Instance, Events: make([]Event, len(p.Events))}
	seen := make(map[string]bool, len(p.Events))
	for i, raw := range p.Events {
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
			return bad("usage event must be an object")
		}
		e := &out.Events[i]
		if err := json.Unmarshal(raw, e); err != nil {
			return bad("invalid usage event field type")
		}
		// Normalization happens before validation so this optional metadata can
		// never reject a usage fact: empty and NUL-bearing values become absent,
		// and an overlong value is truncated rather than refused.
		e.PromptCacheKey = NormalizePromptCacheKey(e.PromptCacheKey)
		for _, name := range []string{"event_id", "request_id", "occurred_at", "outcome", "attempt_count"} {
			if val := fields[name]; val == nil || string(val) == "null" {
				return Batch{}, EventProblem(i, name, "is required and cannot be null")
			}
		}
		field, reason := e.validate(p.Instance, now)
		if field != "" {
			return Batch{}, EventProblem(i, field, reason)
		}
		e.normalizeLatency()
		e.normalizeCompression()
		if seen[e.EventID] {
			return Batch{}, EventProblem(i, "event_id", "duplicate event ID in batch")
		}
		seen[e.EventID] = true
	}
	out.Rejections = make([]Rejection, len(p.Rejections))
	for i, raw := range p.Rejections {
		var r Rejection
		if err := json.Unmarshal(raw, &r); err != nil {
			return bad("invalid rejection field type")
		}
		var countProbe struct {
			Count *int `json:"count"`
		}
		if err := json.Unmarshal(raw, &countProbe); err != nil {
			return bad("invalid rejection field type")
		}
		if countProbe.Count == nil {
			r.Count = 1
		}
		if field, reason := r.validate(now); field != "" {
			return Batch{}, &Problem{Status: 422, Path: fmt.Sprintf("rejections[%d].%s", i, field), Field: field, Reason: reason}
		}
		out.Rejections[i] = r
	}
	return out, nil
}

func affinitySourceIn(source *string, allowed ...string) bool {
	if source == nil {
		return false
	}
	for _, value := range allowed {
		if *source == value {
			return true
		}
	}
	return false
}

func present(v *string) bool { return v != nil && *v != "" }

func (r Rejection) validate(now time.Time) (string, string) {
	if r.RequestID == "" || len(r.RequestID) > 128 || !utf8.ValidString(r.RequestID) || strings.ContainsRune(r.RequestID, 0) {
		return "request_id", "must be 1-128 characters"
	}
	if !utc(r.OccurredAt) || r.OccurredAt.After(now.Add(5*time.Minute)) {
		return "occurred_at", "must be UTC and no more than five minutes in the future"
	}
	if r.DownstreamKeyID != nil && !CanonicalUUID(*r.DownstreamKeyID, false) {
		return "downstream_key_id", "must be a canonical UUID"
	}
	if r.Reason == "" || len(r.Reason) > 128 || !utf8.ValidString(r.Reason) || strings.ContainsRune(r.Reason, 0) {
		return "reason", "must be 1-128 characters"
	}
	switch r.Reason {
	case "model_not_found", "model_not_allowed", "no_compatible_upstream", "no_upstream_available",
		"rate_limited", "invalid_request", "payload_too_large", "request_timeout", "feature_disabled":
	default:
		return "reason", "must be a known rejection reason"
	}
	if r.RequestedModel != nil && (*r.RequestedModel == "" || len(*r.RequestedModel) > 256 || !utf8.ValidString(*r.RequestedModel) || strings.ContainsRune(*r.RequestedModel, 0)) {
		return "requested_model", "must be 1-256 valid characters"
	}
	if r.Endpoint != nil && (*r.Endpoint == "" || len(*r.Endpoint) > 256 || !utf8.ValidString(*r.Endpoint) || strings.ContainsRune(*r.Endpoint, 0)) {
		return "endpoint", "must be 1-256 valid characters"
	}
	if r.Detail != nil && (len(*r.Detail) > 256 || !utf8.ValidString(*r.Detail) || strings.ContainsRune(*r.Detail, 0)) {
		return "detail", "must be at most 256 valid characters"
	}
	if r.HTTPStatus < 100 || r.HTTPStatus > 599 {
		return "http_status", "must be an HTTP status"
	}
	if r.Count < 1 || r.Count > 1_000_000 {
		return "count", "must be between 1 and 1000000"
	}
	return "", ""
}

func (e Event) validate(instance string, now time.Time) (string, string) {
	if field, reason := e.validateIdentity(instance, now); field != "" {
		return field, reason
	}
	if field, reason := e.validateAffinity(); field != "" {
		return field, reason
	}
	if field, reason := e.validateTextFields(); field != "" {
		return field, reason
	}
	if field, reason := e.validateOutcome(); field != "" {
		return field, reason
	}
	if field, reason := e.validateErrorFields(); field != "" {
		return field, reason
	}
	if field, reason := e.validateEgress(); field != "" {
		return field, reason
	}
	if field, reason := e.validateConversion(); field != "" {
		return field, reason
	}
	if field, reason := e.validateStatusRewrite(); field != "" {
		return field, reason
	}
	if field, reason := e.validateLatency(); field != "" {
		return field, reason
	}
	if field, reason := e.validateAttempts(); field != "" {
		return field, reason
	}
	if field, reason := e.validateRoute(); field != "" {
		return field, reason
	}
	if field, reason := e.validateTraceSize(); field != "" {
		return field, reason
	}
	if field, reason := e.validateCounters(); field != "" {
		return field, reason
	}
	if field, reason := e.validateCompression(); field != "" {
		return field, reason
	}
	return e.validateCachedTokens()
}

// validateIdentity checks the event's own identity and clock. The id is what
// deduplicates a batch, so it is rejected before any relationship rule runs.
func (e Event) validateIdentity(instance string, now time.Time) (string, string) {
	if !CanonicalUUID(e.EventID, true) {
		return "event_id", "must be a canonical UUIDv7"
	}
	if e.CoreInstance != nil && *e.CoreInstance != instance {
		return "core_instance", "must match the batch instance"
	}
	if !utc(e.OccurredAt) || e.OccurredAt.After(now.Add(5*time.Minute)) {
		return "occurred_at", "must be UTC and no more than five minutes in the future"
	}
	return "", ""
}

// validateAffinity checks the binding as a unit: the reference UUIDs, the
// epoch/generation pair, the source vocabulary and which sources may carry
// which companions.
func (e Event) validateAffinity() (string, string) {
	for _, v := range []struct {
		name  string
		value *string
	}{{"downstream_key_id", e.DownstreamKeyID}, {"upstream_id", e.UpstreamID}, {"affinity_upstream_id", e.AffinityUpstreamID}} {
		if v.value != nil && !CanonicalUUID(*v.value, false) {
			return v.name, "must be a canonical UUID"
		}
	}
	if e.AffinityEpoch != nil && *e.AffinityEpoch < 0 {
		return "affinity_epoch", "must be zero or greater"
	}
	if e.AffinityGeneration != nil && *e.AffinityGeneration < 1 {
		return "affinity_generation", "must be positive"
	}
	if e.AffinitySource != nil {
		switch *e.AffinitySource {
		case "fresh", "exact", "temporary_failover", "fault_failover", "tier_preference", "manual", "disabled":
		default:
			return "affinity_source", "invalid affinity source"
		}
	}
	if e.AffinityGeneration != nil {
		if e.AffinityEpoch == nil {
			return "affinity_epoch", "is required when affinity_generation is present"
		}
		if !affinitySourceIn(e.AffinitySource, "exact", "manual", "fault_failover", "temporary_failover", "tier_preference") {
			return "affinity_source", "must be exact, manual, fault_failover, temporary_failover or tier_preference with a generation"
		}
	}
	if e.AffinitySource != nil && *e.AffinitySource == "disabled" && (e.AffinityEpoch != nil || e.AffinityGeneration != nil || e.AffinityUpstreamID != nil) {
		return "affinity_source", "disabled affinity must not carry epoch, generation or target"
	}
	if e.AffinitySource != nil && *e.AffinitySource == "fresh" && (e.AffinityGeneration != nil || e.AffinityUpstreamID != nil) {
		return "affinity_source", "fresh affinity must not carry a generation or target"
	}
	if e.AffinityUpstreamID != nil && !affinitySourceIn(e.AffinitySource, "exact", "manual", "temporary_failover") {
		return "affinity_source", "must describe the affinity target"
	}
	if e.AttemptCount > 0 && e.AffinityUpstreamID == nil && affinitySourceIn(e.AffinitySource, "exact", "manual", "temporary_failover") {
		return "affinity_upstream_id", "is required when an attempt used an affinity binding"
	}
	return "", ""
}

// validateTextFields bounds the free-form labels. Lengths are counted in runes
// and NUL is refused because the schema's text domain excludes it.
func (e Event) validateTextFields() (string, string) {
	for _, v := range []struct {
		name     string
		value    *string
		min, max int
	}{
		{"request_id", &e.RequestID, 1, 128}, {"core_version", e.CoreVersion, 1, 128}, {"endpoint", e.Endpoint, 1, 256},
		{"requested_model", e.RequestedModel, 0, 256}, {"resolved_model", e.ResolvedModel, 1, 256}, {"upstream_model", e.UpstreamModel, 0, 256},
		{"error_code", e.ErrorCode, 0, 128}, {"error_message", e.ErrorMessage, 0, 1024},
		{"upstream_error_code", e.UpstreamErrorCode, 0, 128}, {"upstream_error_type", e.UpstreamErrorType, 0, 128},
		{"upstream_error_message", e.UpstreamErrorMessage, 0, 1024},
		{"rewritten_code", e.RewrittenCode, 0, 128},
		{"reasoning_effort", e.ReasoningEffort, 0, 64},
	} {
		if v.value != nil {
			n := utf8.RuneCountInString(*v.value)
			if n < v.min || n > v.max || strings.ContainsRune(*v.value, 0) {
				return v.name, "invalid string length or NUL character"
			}
		}
	}
	return "", ""
}

// validateOutcome checks the terminal state and the attempt count that must
// agree with it; an event with no attempt cannot claim an egress path.
func (e Event) validateOutcome() (string, string) {
	switch e.Outcome {
	case "success", "upstream_error", "local_error", "client_disconnected", "aborted":
	default:
		return "outcome", "invalid outcome"
	}
	if e.AttemptCount < 0 || e.AttemptCount > 10 || e.AttemptCount == 0 && e.Outcome != "local_error" {
		return "attempt_count", "must be 1 to 10, or 0 for a local error"
	}
	if e.AttemptCount == 0 && (e.EgressMode != nil || e.EgressProxyID != nil) {
		return "egress_mode", "must be omitted when no upstream attempt was made"
	}
	return "", ""
}

// validateErrorFields keeps the error columns consistent with the outcome and
// bounds the HTTP status the upstream reported.
func (e Event) validateErrorFields() (string, string) {
	if e.ErrorMessage != nil && *e.ErrorMessage != "" && e.Outcome == "success" {
		return "error_message", "success cannot carry an error message"
	}
	if e.ErrorClass != nil && *e.ErrorClass != "" && e.Outcome == "success" {
		return "error_class", "success cannot carry an error class"
	}
	if e.Outcome == "success" {
		switch {
		case present(e.RewrittenCode):
			return "rewritten_code", "success cannot carry a rewritten code"
		case present(e.UpstreamErrorCode):
			return "upstream_error_code", "success cannot carry upstream error detail"
		case present(e.UpstreamErrorType):
			return "upstream_error_type", "success cannot carry upstream error detail"
		case present(e.UpstreamErrorMessage):
			return "upstream_error_message", "success cannot carry upstream error detail"
		}
	}
	if e.ErrorClass != nil {
		switch *e.ErrorClass {
		case "connect_error", "dns_error", "tls_error", "first_byte_timeout", "idle_timeout", "upstream_http_error", "upstream_stream_error", "upstream_soft_error", "local_validation_error", "client_disconnected", "aborted", "unknown":
		default:
			return "error_class", "invalid error class"
		}
	}
	if e.HTTPStatus != nil && (*e.HTTPStatus < 100 || *e.HTTPStatus > 599) {
		return "http_status", "must be between 100 and 599"
	}
	return "", ""
}

// validateEgress keeps the egress mode and proxy id consistent, and an event
// that never made an upstream attempt must not claim one: PostgreSQL's check
// constraint cannot catch a NULL comparison on its own, and a claimed proxy
// that never ran would misattribute usage.
func (e Event) validateEgress() (string, string) {
	switch {
	case e.EgressMode == nil && e.EgressProxyID != nil:
		return "egress_proxy_id", "requires egress_mode proxy"
	case e.EgressMode != nil && *e.EgressMode == "direct" && e.EgressProxyID != nil:
		return "egress_proxy_id", "must be null for direct egress"
	case e.EgressMode != nil && *e.EgressMode == "proxy" && e.EgressProxyID == nil:
		return "egress_proxy_id", "is required for proxy egress"
	case e.EgressMode != nil && *e.EgressMode != "direct" && *e.EgressMode != "proxy":
		return "egress_mode", `must be "direct" or "proxy"`
	}
	if e.EgressProxyID != nil && !CanonicalUUID(*e.EgressProxyID, false) {
		return "egress_proxy_id", "must be a canonical UUID"
	}
	return "", ""
}

// validateConversion bounds the converter label to the two supported
// directions.
func (e Event) validateConversion() (string, string) {
	if e.Conversion != nil {
		switch *e.Conversion {
		case "openai_responses_to_chat", "openai_chat_to_responses":
		default:
			return "conversion", "invalid conversion"
		}
	}
	return "", ""
}

// validateStatusRewrite bounds a rewritten status and forbids rewriting a
// transport failure into an HTTP status.
func (e Event) validateStatusRewrite() (string, string) {
	if from := e.StatusRewrittenFrom; from != nil {
		if *from < 100 || *from > 599 || e.HTTPStatus == nil || *from == *e.HTTPStatus {
			return "status_rewritten_from", "must be a valid upstream status different from http_status"
		}
		if e.ErrorClass != nil {
			switch *e.ErrorClass {
			case "connect_error", "dns_error", "tls_error", "first_byte_timeout", "idle_timeout",
				"local_validation_error", "aborted":
				return "status_rewritten_from", "cannot rewrite a status without an upstream HTTP error"
			}
		}
	}
	return "", ""
}

// validateLatency checks the deprecated/canonical latency pairs, their bounds,
// and that a non-streaming request carries no ttft.
func (e Event) validateLatency() (string, string) {
	if e.AttemptTTFB != nil && e.UpstreamTTFB != nil && *e.AttemptTTFB != *e.UpstreamTTFB {
		return "attempt_ttfb_ms", "must equal upstream_ttfb_ms when both are present"
	}
	if e.AttemptDuration != nil && e.UpstreamDuration != nil && *e.AttemptDuration != *e.UpstreamDuration {
		return "attempt_duration_ms", "must equal upstream_duration_ms when both are present"
	}
	for _, v := range []struct {
		name  string
		value *int
	}{
		{"ttft_ms", e.TTFT}, {"attempt_ttfb_ms", e.AttemptTTFB}, {"upstream_ttfb_ms", e.UpstreamTTFB},
		{"duration_ms", e.Duration}, {"attempt_duration_ms", e.AttemptDuration}, {"upstream_duration_ms", e.UpstreamDuration},
	} {
		if v.value != nil && (*v.value < 0 || *v.value > 86400000) {
			return v.name, "must be between 0 and 86400000"
		}
	}
	if e.Stream != nil && !*e.Stream && e.TTFT != nil {
		return "ttft_ms", "must be null for a non-streaming request"
	}
	return "", ""
}

// validateCounters rejects negative token and byte counters and inconsistent
// deprecated/canonical byte aliases.
func (e Event) validateCounters() (string, string) {
	for _, v := range []struct {
		name  string
		value *int64
	}{
		{"text_input_tokens", e.TextInputTokens}, {"text_output_tokens", e.TextOutputTokens},
		{"input_tokens", e.InputTokens}, {"cached_input_tokens", e.CachedInputTokens},
		{"cache_write_tokens", e.CacheWriteTokens}, {"audio_input_tokens", e.AudioInputTokens},
		{"audio_output_tokens", e.AudioOutputTokens}, {"output_tokens", e.OutputTokens},
		{"image_input_tokens", e.ImageInputTokens}, {"cached_image_input_tokens", e.CachedImageInputTokens},
		{"image_output_tokens", e.ImageOutputTokens},
		{"reasoning_tokens", e.ReasoningTokens}, {"total_tokens", e.TotalTokens},
		{"request_bytes", e.RequestBytes}, {"response_bytes", e.ResponseBytes},
		{"request_bytes_downstream", e.RequestBytesDownstream}, {"request_bytes_decoded", e.RequestBytesDecoded},
		{"request_bytes_upstream", e.RequestBytesUpstream},
		{"response_bytes_upstream", e.ResponseBytesUpstream}, {"response_bytes_decoded", e.ResponseBytesDecoded},
		{"response_bytes_downstream", e.ResponseBytesDownstream},
	} {
		if v.value != nil && *v.value < 0 {
			return v.name, "must be non-negative"
		}
	}
	if e.RequestBytes != nil && e.RequestBytesDownstream != nil && *e.RequestBytes != *e.RequestBytesDownstream {
		return "request_bytes", "must equal request_bytes_downstream when both are present"
	}
	if e.ResponseBytes != nil && e.ResponseBytesDownstream != nil && *e.ResponseBytes != *e.ResponseBytesDownstream {
		return "response_bytes", "must equal response_bytes_downstream when both are present"
	}
	return "", ""
}

// validateAttempts bounds the per-attempt facts and keeps the terminal
// attempt consistent with the accounting event.
func (e Event) validateAttempts() (string, string) {
	if len(e.Attempts) == 0 {
		return "", ""
	}
	if len(e.Attempts) > 10 {
		return "attempts", "must contain at most 10 attempts"
	}
	if e.AttemptCount != len(e.Attempts) {
		return "attempts", "must match attempt_count"
	}
	for i, a := range e.Attempts {
		path := fmt.Sprintf("attempts[%d]", i)
		if a.AttemptIndex != i+1 {
			return path + ".attempt_index", "must be contiguous from 1"
		}
		if a.UpstreamID == nil || !CanonicalUUID(*a.UpstreamID, false) {
			return path + ".upstream_id", "must be a canonical UUID"
		}
		if a.UpstreamModel != nil && (!utf8.ValidString(*a.UpstreamModel) || strings.ContainsRune(*a.UpstreamModel, 0) || utf8.RuneCountInString(*a.UpstreamModel) > 128) {
			return path + ".upstream_model", "must be at most 128 valid characters"
		}
		if a.ErrorClass != nil && (!utf8.ValidString(*a.ErrorClass) || strings.ContainsRune(*a.ErrorClass, 0) || utf8.RuneCountInString(*a.ErrorClass) > 64) {
			return path + ".error_class", "must be at most 64 valid characters"
		}
		if a.ErrorCode != nil && (!utf8.ValidString(*a.ErrorCode) || strings.ContainsRune(*a.ErrorCode, 0) || utf8.RuneCountInString(*a.ErrorCode) > 64) {
			return path + ".error_code", "must be at most 64 valid characters"
		}
		if a.EgressMode == nil || (*a.EgressMode != "direct" && *a.EgressMode != "proxy") {
			return path + ".egress_mode", "must be direct or proxy"
		}
		if *a.EgressMode == "proxy" {
			if a.EgressProxyID == nil || !CanonicalUUID(*a.EgressProxyID, false) {
				return path + ".egress_proxy_id", "must be a canonical UUID when egress_mode is proxy"
			}
		} else if a.EgressProxyID != nil {
			return path + ".egress_proxy_id", "must be absent when egress_mode is direct"
		}
		if a.StartedAt == nil || !utc(*a.StartedAt) {
			return path + ".started_at", "must be UTC"
		}
		if a.TTFB != nil && *a.TTFB < 0 {
			return path + ".ttfb_ms", "must be non-negative"
		}
		if a.Duration != nil && *a.Duration < 0 {
			return path + ".duration_ms", "must be non-negative"
		}
		if a.HTTPStatus != nil && (*a.HTTPStatus < 100 || *a.HTTPStatus > 599) {
			return path + ".http_status", "must be an HTTP status"
		}
		if a.Terminal != (i == len(e.Attempts)-1) {
			return path + ".terminal", "only the last attempt may be terminal"
		}
		if a.Terminal && a.Retry {
			return path + ".retry", "the terminal attempt cannot retry"
		}
	}
	last := e.Attempts[len(e.Attempts)-1]
	if e.UpstreamID == nil || last.UpstreamID == nil || *e.UpstreamID != *last.UpstreamID {
		return "upstream_id", "must match the terminal attempt"
	}
	if e.EgressMode != nil && last.EgressMode != nil && *e.EgressMode != *last.EgressMode {
		return "egress_mode", "must match the terminal attempt"
	}
	if last.EgressMode != nil && *last.EgressMode == "proxy" {
		if e.EgressProxyID == nil || last.EgressProxyID == nil || *e.EgressProxyID != *last.EgressProxyID {
			return "egress_proxy_id", "must match the terminal attempt"
		}
	} else if e.EgressProxyID != nil || last.EgressProxyID != nil {
		return "egress_proxy_id", "must be absent when the terminal attempt is direct"
	}
	return "", ""
}

func (e Event) validateRoute() (string, string) {
	if e.Route == nil {
		return "", ""
	}
	if e.Route.RequestedModel == "" {
		return "route.requested_model", "must not be empty"
	}
	if !utf8.ValidString(e.Route.RequestedModel) || strings.ContainsRune(e.Route.RequestedModel, 0) || utf8.RuneCountInString(e.Route.RequestedModel) > 256 {
		return "route.requested_model", "must be 1-256 valid characters"
	}
	if e.Route.ResolvedModel == "" {
		return "route.resolved_model", "must not be empty"
	}
	if !utf8.ValidString(e.Route.ResolvedModel) || strings.ContainsRune(e.Route.ResolvedModel, 0) || utf8.RuneCountInString(e.Route.ResolvedModel) > 256 {
		return "route.resolved_model", "must be 1-256 valid characters"
	}
	if field, reason := validateRouteMetadata(e.Route.Resolution, "route.resolution"); field != "" {
		return field, reason
	}
	if field, reason := validateRouteMetadata(e.Route.Affinity, "route.affinity"); field != "" {
		return field, reason
	}
	if len(e.Route.Candidates) > 8 || len(e.Route.Excluded) > 8 {
		return "route", "candidates and excluded entries must each be at most 8"
	}
	for i, c := range e.Route.Candidates {
		if !CanonicalUUID(c.UpstreamID, false) {
			return fmt.Sprintf("route.candidates[%d].upstream_id", i), "must be a canonical UUID"
		}
		if !utf8.ValidString(c.UpstreamModel) || strings.ContainsRune(c.UpstreamModel, 0) || utf8.RuneCountInString(c.UpstreamModel) > 128 {
			return fmt.Sprintf("route.candidates[%d].upstream_model", i), "must be at most 128 valid characters"
		}
		if !utf8.ValidString(c.Tier) || strings.ContainsRune(c.Tier, 0) || utf8.RuneCountInString(c.Tier) > 64 ||
			!utf8.ValidString(c.ReasonCode) || strings.ContainsRune(c.ReasonCode, 0) || utf8.RuneCountInString(c.ReasonCode) > 64 {
			return fmt.Sprintf("route.candidates[%d]", i), "tier and reason_code must be at most 64 valid characters"
		}
		if c.Reason != nil && (!utf8.ValidString(*c.Reason) || strings.ContainsRune(*c.Reason, 0) || utf8.RuneCountInString(*c.Reason) > 64) {
			return fmt.Sprintf("route.candidates[%d].reason", i), "must be at most 64 valid characters"
		}
		if c.Order < 1 || c.Order > 8 {
			return fmt.Sprintf("route.candidates[%d].order", i), "must be between 1 and 8"
		}
	}
	for i, entry := range e.Route.Excluded {
		if !CanonicalUUID(entry.UpstreamID, false) {
			return fmt.Sprintf("route.excluded[%d].upstream_id", i), "must be a canonical UUID"
		}
		if !utf8.ValidString(entry.UpstreamModel) || strings.ContainsRune(entry.UpstreamModel, 0) || utf8.RuneCountInString(entry.UpstreamModel) > 128 ||
			!utf8.ValidString(entry.Reason) || strings.ContainsRune(entry.Reason, 0) || utf8.RuneCountInString(entry.Reason) > 64 {
			return fmt.Sprintf("route.excluded[%d]", i), "upstream_model and reason must be valid and bounded"
		}
	}
	raw, err := json.Marshal(e.Route)
	if err != nil {
		return "route", "must serialize"
	}
	if len(raw) > 8192 {
		return "route", "must stay within 8192 bytes"
	}
	return "", ""
}

func validateRouteMetadata(raw json.RawMessage, path string) (string, string) {
	if len(raw) == 0 {
		return "", ""
	}
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return path, "must be valid JSON"
	}
	if routeMetadataContainsNUL(value) {
		return path, "must not contain NUL"
	}
	return "", ""
}

func routeMetadataContainsNUL(value any) bool {
	switch v := value.(type) {
	case string:
		return strings.ContainsRune(v, 0)
	case []any:
		for _, item := range v {
			if routeMetadataContainsNUL(item) {
				return true
			}
		}
	case map[string]any:
		for key, item := range v {
			if strings.ContainsRune(key, 0) || routeMetadataContainsNUL(item) {
				return true
			}
		}
	}
	return false
}

func (e Event) validateTraceSize() (string, string) {
	if len(e.Attempts) == 0 && e.Route == nil {
		return "", ""
	}
	raw, err := json.Marshal(struct {
		Attempts []Attempt      `json:"attempts"`
		Route    *RouteSnapshot `json:"route_trace"`
	}{e.Attempts, e.Route})
	if err != nil {
		return "route_trace", "must serialize"
	}
	if len(raw) > 8192 {
		return "route_trace", "attempts and route_trace must stay within 8192 bytes"
	}
	return "", ""
}

// validateCompression bounds the transport compression vocabulary of the
// terminal attempt.
func (e Event) validateCompression() (string, string) {
	for _, v := range []struct {
		name  string
		value *string
	}{
		{"request_content_encoding_downstream", e.RequestContentEncodingDownstream},
		{"request_content_encoding_upstream", e.RequestContentEncodingUpstream},
		{"response_content_encoding_upstream", e.ResponseContentEncodingUpstream},
		{"response_content_encoding_downstream", e.ResponseContentEncodingDownstream},
	} {
		if v.value != nil && !validContentEncoding(*v.value) {
			return v.name, "must be identity, gzip, deflate or zstd"
		}
	}
	if e.RequestCompressionAlgorithm != nil && !validRequestCompressionAlgorithm(*e.RequestCompressionAlgorithm) {
		return "request_compression_algorithm", "must be follow, identity, gzip, deflate or zstd"
	}
	if e.RequestCompressionMode != nil {
		switch *e.RequestCompressionMode {
		case "identity", "passthrough", "recompressed":
		default:
			return "request_compression_mode", "must be identity, passthrough or recompressed"
		}
	}
	if e.RequestCompressionLevel != nil {
		switch *e.RequestCompressionLevel {
		case "fast", "balanced", "best":
		default:
			return "request_compression_level", "must be fast, balanced or best"
		}
	}
	if e.ResponseCompressionMode != nil {
		switch *e.ResponseCompressionMode {
		case "identity", "passthrough", "decoded":
		default:
			return "response_compression_mode", "must be identity, passthrough or decoded"
		}
	}
	return "", ""
}

// validateCachedTokens keeps the cached partition inside the input total.
func (e Event) validateCachedTokens() (string, string) {
	if e.CachedInputTokens != nil && e.InputTokens != nil && *e.CachedInputTokens > *e.InputTokens {
		return "cached_input_tokens", "cannot exceed input_tokens"
	}
	return "", ""
}

func validContentEncoding(v string) bool {
	switch v {
	case "identity", "gzip", "deflate", "zstd":
		return true
	}
	return false
}

func validRequestCompressionAlgorithm(v string) bool {
	switch v {
	case "follow", "identity", "gzip", "deflate", "zstd":
		return true
	}
	return false
}

// normalizeLatency fills the canonical attempt_* fields from their deprecated
// v1 aliases. A present attempt_* value always wins; Decode rejects conflicts
// before this runs.
func (e *Event) normalizeLatency() {
	if e.AttemptTTFB == nil {
		e.AttemptTTFB = e.UpstreamTTFB
	}
	if e.AttemptDuration == nil {
		e.AttemptDuration = e.UpstreamDuration
	}
}

// normalizeCompression fills the explicit downstream byte counters from their
// deprecated aliases. A conflict is rejected in validate; a core that only
// sends the old field still records both columns consistently.
func (e *Event) normalizeCompression() {
	if e.RequestBytesDownstream == nil {
		e.RequestBytesDownstream = e.RequestBytes
	} else if e.RequestBytes == nil {
		e.RequestBytes = e.RequestBytesDownstream
	}
	if e.ResponseBytesDownstream == nil {
		e.ResponseBytesDownstream = e.ResponseBytes
	} else if e.ResponseBytes == nil {
		e.ResponseBytes = e.ResponseBytesDownstream
	}
}

func (e *Event) NormalizeTotal() bool {
	if e.InputTokens == nil || e.OutputTokens == nil || e.TotalTokens == nil {
		return false
	}
	const max = int64(1<<63 - 1)
	if *e.InputTokens > max-*e.OutputTokens {
		e.TotalTokens = nil
		return true
	}
	total := *e.InputTokens + *e.OutputTokens
	if total == *e.TotalTokens {
		return false
	}
	e.TotalTokens = &total
	return true
}
