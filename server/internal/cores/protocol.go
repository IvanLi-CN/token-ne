package cores

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

const (
	Protocol = 1
	// SchemaCurrent is the newest snapshot shape this control plane produces;
	// SchemaFloor is the oldest it can still render. Between them lies the range a
	// deployment may hold at once, which is what makes a rolling upgrade possible:
	// the publisher renders the shape each instance declared instead of demanding
	// that every instance match one constant.
	//
	// SchemaCurrent 2 replaced model_routes[].priority with position and reshaped
	// upstream_models[] around a required upstream_model_id. A schema 1 core cannot
	// decode those fields, so Build renders it the older shape and, because the two
	// shapes resolve routes differently, leaves routing out of that snapshot
	// entirely (see renderSchemaOne).
	// SchemaCurrent 3 adds upstreams[].tier. Schema 2 readers keep receiving the
	// older shape (no tier, enabled as the routability flag); schema 3 makes the
	// tier authoritative and requires enabled to match its routability.
	// SchemaCurrent 4 adds upstream_models[].tier (nullable, inherited from the
	// upstream). Schema 3 readers receive enabled derived from the effective
	// binding tier and are gated when that tier would route differently.
	SchemaCurrent   = 4
	SchemaFloor     = 1
	MaxSnapshot     = 8 << 20
	ProtocolHeader  = "X-Token-Ne-Protocol-Version"
	RequestHeader   = "X-Token-Ne-Request-Id"
	InstanceHeader  = "X-Token-Ne-Instance-Id"
	RevisionHeader  = "X-Token-Ne-Config-Revision"
	SignatureHeader = "X-Token-Ne-Config-Signature"
)

var (
	ErrUnknown       = errors.New("unknown core resource")
	ErrConflict      = errors.New("core state conflict")
	ErrCompatibility = errors.New("incompatible protocol or configuration schema")
	ErrFeature       = errors.New("core lacks required configuration features")
	ErrOverride      = errors.New("manual override active")
	ErrStaleRevision = errors.New("stale configuration revision")
	ErrInvalid       = errors.New("invalid core control input")
)

var features = []string{"chat_completions", "responses", "embeddings", "stream_usage_injection", "status_rewrite"}

// Optional second-phase capabilities. They are deliberately absent from
// features: every core must declare the global set, while routing and policy
// semantics are only required by snapshots that actually carry them.
const (
	FeatureModelNameRouting       = "model_name_routing"
	FeatureUpstreamModelPolicy    = "upstream_model_policy"
	FeatureEgressProxy            = "egress_proxy"
	FeatureEgressProxyPool        = "egress_proxy_pool"
	FeatureImages                 = "images"
	FeatureHTTPCompression        = "http_compression"
	FeatureProtocolConversion     = store.FeatureProtocolConversion
	FeatureUpstreamMultiBinding   = store.FeatureUpstreamMultiBinding
	FeatureConversationAffinity   = "conversation_affinity"
	FeatureRouteTrace             = "route_trace"
	FeatureUpstreamInsecureEgress = store.FeatureUpstreamInsecureEgress
)

func UUID(id string, v7 bool) bool {
	u, err := uuid.Parse(id)
	return err == nil && u.String() == id && (!v7 || u.Version() == 7)
}

func Hash(b []byte) string {
	h := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(h[:])
}

type Meta struct {
	Protocol  int      `json:"protocol_version"`
	SchemaMin int      `json:"config_schema_min"`
	SchemaMax int      `json:"config_schema_max"`
	Version   string   `json:"version"`
	Features  []string `json:"features"`
	Build     struct {
		Commit  string `json:"commit"`
		BuiltAt string `json:"built_at"`
	} `json:"build"`
}

// BrokerMeta is this control plane's own declaration: it produces the newest
// shape and still renders every shape down to the floor.
func BrokerMeta() Meta {
	return Meta{Protocol: Protocol, SchemaMin: SchemaFloor, SchemaMax: SchemaCurrent, Version: "v1", Features: append([]string{}, features...)}
}

// SchemaFor picks the shape to publish for a core that declared [min, max]. The
// answer is the newest shape both sides understand, so a control plane can serve
// a mixed fleet: an older core keeps receiving the older shape while the rest
// move on. Overlap is required; a core that shares no version cannot be served.
func SchemaFor(min, max int) (int, error) {
	if min > max || max < SchemaFloor || min > SchemaCurrent {
		return 0, ErrCompatibility
	}
	if max > SchemaCurrent {
		max = SchemaCurrent
	}
	return max, nil
}

func (m Meta) Compatible() error {
	if _, err := SchemaFor(m.SchemaMin, m.SchemaMax); err != nil {
		return err
	}
	return RequireFeatures(m.Features)
}

func RequireFeatures(got []string) error {
	have := make(map[string]bool, len(got))
	for _, f := range got {
		have[f] = true
	}
	for _, f := range features {
		if !have[f] {
			return fmt.Errorf("%w: %s", ErrFeature, f)
		}
	}
	return nil
}

// SnapshotFeatures reports which optional capabilities a snapshot body
// activates through its content: a non-empty model_routes array requires
// model_name_routing and a non-empty upstream_policies array requires
// upstream_model_policy; a bound upstream requires egress_proxy and
// features.images=true requires images; a repeated
// (upstream_id, upstream_model_id) binding requires upstream_multi_binding.
// An empty or absent array requires nothing, so a phase-one snapshot never
// constrains the target core.
func SnapshotFeatures(body []byte) ([]string, error) {
	var probe struct {
		Features         map[string]json.RawMessage `json:"features"`
		ModelRoutes      []json.RawMessage          `json:"model_routes"`
		UpstreamPolicies []json.RawMessage          `json:"upstream_policies"`
		EgressProxies    []json.RawMessage          `json:"egress_proxies"`
		UpstreamEgress   json.RawMessage            `json:"upstream_egress"`
		UpstreamModels   []struct {
			UpstreamID        string `json:"upstream_id"`
			UpstreamModelID   string `json:"upstream_model_id"`
			UpstreamModelName string `json:"upstream_model_name"`
		} `json:"upstream_models"`
		RequestCompressionLevel json.RawMessage `json:"request_compression_level"`
		Upstreams               []struct {
			EgressProxyID   json.RawMessage `json:"egress_proxy_id"`
			EgressProxyIDs  json.RawMessage `json:"egress_proxy_ids"`
			EgressSelection json.RawMessage `json:"egress_selection"`
			// Compression fields are gated the same way: a core that ignores
			// them would keep identity behaviour while the admin believes the
			// override applies, so any emitted field requires the capability.
			RequestCompressionAlgorithm json.RawMessage `json:"request_compression_algorithm"`
			WireProtocol                json.RawMessage `json:"wire_protocol"`
			Compatibility               json.RawMessage `json:"compatibility"`
		} `json:"upstreams"`
	}
	if err := json.Unmarshal(body, &probe); err != nil {
		return nil, fmt.Errorf("%w: invalid snapshot body", ErrInvalid)
	}
	var required []string
	if len(probe.ModelRoutes) > 0 {
		required = append(required, FeatureModelNameRouting)
	}
	if len(probe.UpstreamPolicies) > 0 {
		required = append(required, FeatureUpstreamModelPolicy)
	}
	// A published egress policy overrides the core's deployment default; a core
	// that ignored it would keep enforcing the old policy for every request.
	if nonNullJSON(probe.UpstreamEgress) {
		required = append(required, FeatureUpstreamInsecureEgress)
	}
	// One upstream model may serve several system models only on a core that
	// accepts the repeated pair; an older reader rejects the whole snapshot.
	seenBindings := make(map[[2]string]struct{}, len(probe.UpstreamModels))
	for _, binding := range probe.UpstreamModels {
		modelID := binding.UpstreamModelID
		if modelID == "" {
			// Schema 1 renders the provider-facing name as upstream_model_name.
			modelID = binding.UpstreamModelName
		}
		if modelID == "" {
			continue
		}
		key := [2]string{binding.UpstreamID, modelID}
		if _, exists := seenBindings[key]; exists {
			required = append(required, FeatureUpstreamMultiBinding)
			break
		}
		seenBindings[key] = struct{}{}
	}
	// A bound upstream needs the capability even when egress_proxies is empty:
	// a core that ignored the binding would route direct.
	bound := len(probe.EgressProxies) > 0
	converted := false
	pooled := false
	for _, u := range probe.Upstreams {
		if nonNullJSON(u.EgressProxyID) {
			bound = true
		}
		// A non-empty pool is the multi-member shape: a core that ignored it
		// would route one member or direct. An empty array is still direct
		// egress and requires nothing.
		if nonEmptyJSONArray(u.EgressProxyIDs) {
			bound = true
			pooled = true
		}
		if nonNullJSON(u.EgressSelection) {
			pooled = true
		}
		if nonNullJSON(u.WireProtocol) {
			converted = true
		}
		if nonNullJSON(u.Compatibility) {
			required = append(required, store.CompatibilityFeatures(u.Compatibility)...)
		}
	}
	if bound {
		required = append(required, FeatureEgressProxy)
	}
	if pooled {
		required = append(required, FeatureEgressProxyPool)
	}
	if enabled, ok := featureTrue(probe.Features, FeatureHTTPCompression); ok && enabled {
		required = append(required, FeatureHTTPCompression)
	}
	if nonNullJSON(probe.RequestCompressionLevel) {
		required = append(required, FeatureHTTPCompression)
	}
	for _, u := range probe.Upstreams {
		if nonNullJSON(u.RequestCompressionAlgorithm) {
			required = append(required, FeatureHTTPCompression)
			break
		}
	}
	// A declared wire protocol changes the request and response shape the core
	// sends; a core that ignores it would speak the wrong protocol to the
	// upstream. The value itself is never sent without the capability.
	if converted {
		required = append(required, FeatureProtocolConversion)
	}
	// The image flag is a deployment decision rather than content, so it is the
	// only requirement read from features itself: a body that activates images
	// must not reach a core that would ignore the endpoints.
	if enabled, ok := featureTrue(probe.Features, FeatureImages); ok && enabled {
		required = append(required, FeatureImages)
	}
	if enabled, ok := featureTrue(probe.Features, FeatureConversationAffinity); ok && enabled {
		required = append(required, FeatureConversationAffinity)
	}
	if enabled, ok := featureTrue(probe.Features, FeatureRouteTrace); ok && enabled {
		required = append(required, FeatureRouteTrace)
	}
	return required, nil
}

// nonNullJSON reports whether a raw field is present and not JSON null.
func nonNullJSON(raw json.RawMessage) bool {
	trimmed := strings.TrimSpace(string(raw))
	return trimmed != "" && trimmed != "null"
}

// nonEmptyJSONArray reports whether a raw field is a present array with at
// least one element. A missing field, null and [] all read as "no pool".
func nonEmptyJSONArray(raw json.RawMessage) bool {
	trimmed := strings.TrimSpace(string(raw))
	if len(trimmed) < 2 || trimmed[0] != '[' {
		return false
	}
	var items []json.RawMessage
	if json.Unmarshal(raw, &items) != nil {
		return false
	}
	return len(items) > 0
}

// RequireSnapshotFeatures verifies that a target instance's declared
// capabilities cover everything its snapshot body activates. It returns
// ErrFeature naming the missing capability so the publication path can keep
// the instance out of traffic instead of sending semantics it would ignore.
func RequireSnapshotFeatures(declared []string, body []byte) error {
	required, err := SnapshotFeatures(body)
	if err != nil {
		return err
	}
	have := make(map[string]bool, len(declared))
	for _, f := range declared {
		have[f] = true
	}
	for _, f := range required {
		if !have[f] {
			return fmt.Errorf("%w: %s", ErrFeature, f)
		}
	}
	return nil
}

type ConfigStatus struct {
	Revision  int64  `json:"revision"`
	Hash      string `json:"hash"`
	Schema    int    `json:"schema_version"`
	Source    string `json:"source"`
	Signature string `json:"signature_state"`
	Override  *bool  `json:"override_active"`
}

type Spool struct {
	// Attached is false when the core runs without opening its usage spool.
	// Older cores omit it during a rolling upgrade, so it stays optional.
	Attached *bool      `json:"attached"`
	Bytes    *int64     `json:"bytes"`
	Unacked  *int64     `json:"unacked_events"`
	Oldest   *time.Time `json:"oldest_unacked_at"`
	AckSeq   *int64     `json:"last_ack_seq"`
	Dropped  *int64     `json:"dropped_total"`
}

type PolicyStatus struct {
	Source string `json:"source"`
	Schema int    `json:"schema_version"`
	Hash   string `json:"hash"`
}

type Status struct {
	Instance     string        `json:"instance_id"`
	Version      string        `json:"version"`
	Config       *ConfigStatus `json:"config"`
	Policy       *PolicyStatus `json:"status_rewrite_policy"`
	ControlledAt *time.Time    `json:"last_controlled_at"`
	Inflight     *int64        `json:"inflight"`
	// RequestsTotal is the core's own data-plane request counter. Older cores
	// omit it during a rolling upgrade, so the control plane must tolerate nil.
	RequestsTotal *int64    `json:"requests_total"`
	Spool         Spool     `json:"spool"`
	Draining      *bool     `json:"draining"`
	StartedAt     time.Time `json:"started_at"`
	Features      []string  `json:"features"`
}

// ActiveRecord is one in-flight request in a core's bounded active snapshot.
// The field set is the `/internal/v1/live` contract; nothing here carries a
// body, header or credential.
type ActiveRecord struct {
	RequestID       string    `json:"request_id"`
	InstanceID      string    `json:"instance_id"`
	DownstreamKeyID *string   `json:"downstream_key_id"`
	PromptCacheKey  *string   `json:"prompt_cache_key"`
	RequestedModel  *string   `json:"requested_model"`
	ResolvedModel   *string   `json:"resolved_model"`
	UpstreamID      *string   `json:"upstream_id"`
	UpstreamModel   *string   `json:"upstream_model"`
	Phase           string    `json:"phase"`
	StartedAt       time.Time `json:"started_at"`
	TTFTMS          *int      `json:"ttft_ms"`
	AttemptCount    int       `json:"attempt_count"`
	RequestBytes    int64     `json:"request_bytes"`
	ResponseBytes   int64     `json:"response_bytes"`
	// Compression observations. request_bytes/response_bytes keep their v1
	// meaning (downstream wire bytes); the explicit fields are optional so an
	// older core and an in-flight request that has not reached the phase yet
	// stay valid.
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
	EgressMode                        *string `json:"egress_mode"`
	EgressProxyID                     *string `json:"egress_proxy_id"`
	ErrorClass                        *string `json:"error_class"`
	// Unknown is set only by the control plane when a record vanished from a
	// reachable core's snapshot and has not reached a terminal event yet. A core
	// never sends it.
	Unknown bool `json:"unknown,omitempty"`
}

// LiveActive is the bounded in-flight snapshot a core exposes at
// `/internal/v1/live`. It is a read-only observation and never persisted.
type LiveActive struct {
	InstanceID string         `json:"instance_id"`
	CapturedAt time.Time      `json:"captured_at"`
	Overflow   int            `json:"overflow"`
	Active     []ActiveRecord `json:"active"`
}

// Validate enforces the `/internal/v1/live` contract so a misbehaving core
// cannot inject an unbounded or malformed payload into the live view.
func (a LiveActive) Validate(now time.Time) error {
	if !UUID(a.InstanceID, false) || a.Overflow < 0 || len(a.Active) > 200 || !utcReading(a.CapturedAt, now) {
		return ErrInvalid
	}
	for _, r := range a.Active {
		if r.RequestID == "" || len(r.RequestID) > 128 || r.InstanceID != a.InstanceID ||
			!UUID(r.InstanceID, false) || !utcReading(r.StartedAt, now) ||
			r.AttemptCount < 0 || r.AttemptCount > 10 || r.TTFTMS != nil && *r.TTFTMS < 0 || r.RequestBytes < 0 || r.ResponseBytes < 0 ||
			!validLiveCompression(r) {
			return ErrInvalid
		}
		switch r.Phase {
		case "queued", "requesting", "responding":
		default:
			return ErrInvalid
		}
	}
	return nil
}

// utcReading bounds an observation timestamp from a core: it must be UTC and
// may not sit far in the future.
func utcReading(t time.Time, now time.Time) bool {
	_, offset := t.Zone()
	return !t.IsZero() && offset == 0 && !t.After(now.Add(5*time.Minute))
}

// validLiveCompression checks the optional compression observations of one
// in-flight request. A core that predates the fields sends none; a core that
// sends one must send contract values, so the live view never renders an
// unknown algorithm as if it were a real policy.
func validLiveCompression(r ActiveRecord) bool {
	for _, v := range []*int64{r.RequestBytesDownstream, r.RequestBytesDecoded, r.RequestBytesUpstream,
		r.ResponseBytesUpstream, r.ResponseBytesDecoded, r.ResponseBytesDownstream} {
		if v != nil && *v < 0 {
			return false
		}
	}
	for _, v := range []*string{r.RequestContentEncodingDownstream, r.RequestContentEncodingUpstream,
		r.ResponseContentEncodingUpstream, r.ResponseContentEncodingDownstream} {
		if v != nil && !validContentEncoding(*v) {
			return false
		}
	}
	if r.RequestCompressionAlgorithm != nil && !validRequestCompressionAlgorithm(*r.RequestCompressionAlgorithm) {
		return false
	}
	if r.RequestCompressionMode != nil && !oneOf(*r.RequestCompressionMode, "identity", "passthrough", "recompressed") {
		return false
	}
	if r.RequestCompressionLevel != nil && !validRequestCompressionLevel(*r.RequestCompressionLevel) {
		return false
	}
	if r.ResponseCompressionMode != nil && !oneOf(*r.ResponseCompressionMode, "identity", "passthrough", "decoded") {
		return false
	}
	return true
}

func validContentEncoding(v string) bool { return oneOf(v, "identity", "gzip", "deflate", "zstd") }

func validRequestCompressionAlgorithm(v string) bool {
	return oneOf(v, "follow", "identity", "gzip", "deflate", "zstd")
}

func validRequestCompressionLevel(v string) bool { return oneOf(v, "fast", "balanced", "best") }

func oneOf(v string, allowed ...string) bool {
	for _, a := range allowed {
		if v == a {
			return true
		}
	}
	return false
}

func (s Status) Validate(now time.Time) error {
	if !UUID(s.Instance, false) || s.Version == "" || len(s.Version) > 128 || s.Draining == nil ||
		s.StartedAt.IsZero() || s.StartedAt.After(now.Add(5*time.Minute)) || s.Features == nil ||
		!nonnegative(s.Inflight, s.Spool.Bytes, s.Spool.Unacked, s.Spool.AckSeq, s.Spool.Dropped) ||
		s.RequestsTotal != nil && *s.RequestsTotal < 0 {
		return ErrInvalid
	}
	if s.ControlledAt != nil && (s.ControlledAt.Before(s.StartedAt) || s.ControlledAt.After(now.Add(5*time.Minute))) {
		return ErrInvalid
	}
	if c := s.Config; c != nil {
		// The applied schema must be one this control plane can still reason about,
		// not the newest: a core upgraded later in a rolling deployment keeps
		// reporting the older shape until it is replaced.
		if c.Schema < SchemaFloor || c.Schema > SchemaCurrent {
			return ErrCompatibility
		}
		if c.Revision < 1 || !digest(c.Hash) || c.Override == nil {
			return ErrInvalid
		}
		switch c.Source {
		case "control_plane", "cache", "manual_override":
		default:
			return ErrInvalid
		}
		switch c.Signature {
		case "valid", "invalid", "missing", "off":
		default:
			return ErrInvalid
		}
	}
	return nil
}

func nonnegative(values ...*int64) bool {
	for _, v := range values {
		if v == nil || *v < 0 {
			return false
		}
	}
	return true
}

func digest(s string) bool {
	if len(s) != 71 || s[:7] != "sha256:" {
		return false
	}
	decoded, err := hex.DecodeString(s[7:])
	return err == nil && hex.EncodeToString(decoded) == s[7:]
}

type Heartbeat struct {
	Protocol int       `json:"protocol_version"`
	ID       string    `json:"message_id"`
	SentAt   time.Time `json:"sent_at"`
	Type     string    `json:"type"`
	Status   Status    `json:"payload"`
}

type Snapshot struct {
	Revision  int64
	Hash      string
	Signature string
	Body      []byte
	// Schema is the shape this body was rendered in. Two instances of the same
	// deployment can legitimately hold different schemas, so the applied version
	// is compared against the snapshot's own, never against a global constant.
	Schema int
	// ProxyBound reports whether the deployment held a proxy-bound upstream when
	// this snapshot was built. A core that cannot enforce the binding must not
	// keep a positive weight in that case.
	ProxyBound bool
	// ImagesEnabled reports whether the admission gate applies: the feature is on
	// and the deployment has an enabled image model. A core that does not declare
	// the images capability must not keep a positive weight in that case, even
	// though its snapshot carries features.images=false.
	ImagesEnabled bool
	// TierGated reports that this core cannot express the deployment's routing
	// tiers: schema < 3 cannot express upstream tiers beyond standard/disabled,
	// and schema < 4 cannot express a binding tier that changes the effective
	// route. It must not keep a positive weight: an older reader would route
	// differently while still reporting healthy.
	TierGated bool
	// CompatibilityGated reports that at least one upstream was omitted because
	// this core does not declare its compatibility capability. It must not keep a
	// positive weight: its body would route fewer upstreams than the rest of the
	// fleet while still reporting healthy.
	CompatibilityGated bool
}

func (s Snapshot) Matches(status Status) bool {
	c := status.Config
	return c != nil && c.Schema == s.Schema && c.Source == "control_plane" && c.Override != nil && !*c.Override &&
		c.Revision == s.Revision && c.Hash == s.Hash && status.ControlledAt != nil && RequireFeatures(status.Features) == nil
}

type Peer interface {
	Meta(ctx context.Context, address string) (Meta, error)
	Live(ctx context.Context, address string) bool
	Ready(ctx context.Context, address string) bool
	Status(ctx context.Context, address string, instance string) (Status, error)
	Push(ctx context.Context, address string, instance string, snapshot Snapshot) error
}
