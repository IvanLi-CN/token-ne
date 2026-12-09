package store

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"
)

// Upstream compatibility is a bounded, declarative set of gateway-side request
// adaptations. It is stored as JSON on the upstream row so the management API
// and the core snapshot share one shape without a second migration for every
// provider-specific field.
type Compatibility struct {
	EndpointPaths    map[string]string          `json:"endpoint_paths,omitempty"`
	RequestHeaders   map[string]string          `json:"request_headers,omitempty"`
	BodyDefaults     map[string]json.RawMessage `json:"body_defaults,omitempty"`
	RewriteOps       []RewriteOp                `json:"rewrite_ops,omitempty"`
	TransformOptions *TransformOptions          `json:"transform_options,omitempty"`
	SessionHeader    *SessionHeader             `json:"session_header,omitempty"`
}

type RewriteOp struct {
	Op    string          `json:"op"`
	Path  string          `json:"path,omitempty"`
	From  string          `json:"from,omitempty"`
	To    string          `json:"to,omitempty"`
	Value json.RawMessage `json:"value,omitempty"`
	When  *RewriteWhen    `json:"when,omitempty"`
}

type RewriteWhen struct {
	Path      string          `json:"path"`
	Exists    *bool           `json:"exists,omitempty"`
	Equals    json.RawMessage `json:"equals,omitempty"`
	NotEquals json.RawMessage `json:"not_equals,omitempty"`
}

type TransformOptions struct {
	ReasoningEffortMap        map[string]string `json:"reasoning_effort_map,omitempty"`
	MaxTokensField            string            `json:"max_tokens_field,omitempty"`
	ResponseFormatDowngrade   bool              `json:"response_format_downgrade,omitempty"`
	ToolChoiceAuto            bool              `json:"tool_choice_auto,omitempty"`
	DeveloperToSystem         bool              `json:"developer_to_system,omitempty"`
	ForceArrayStop            bool              `json:"force_array_stop,omitempty"`
	MergeConsecutiveToolCalls bool              `json:"merge_consecutive_tool_calls,omitempty"`
	UserIDNormalize           bool              `json:"user_id_normalize,omitempty"`
	RequestIDFallback         bool              `json:"request_id_fallback,omitempty"`
}

type SessionHeader struct {
	Name   string `json:"name"`
	Source string `json:"source"`
	Hash   bool   `json:"hash"`
}

// Compatibility feature names. They are declared by the core and gate whether
// a snapshot may carry the corresponding field.
const (
	FeatureUpstreamEndpointPaths  = "upstream_endpoint_paths"
	FeatureUpstreamRequestHeaders = "upstream_request_headers"
	FeatureUpstreamBodyDefaults   = "upstream_body_defaults"
	FeatureUpstreamRewriteOps     = "upstream_rewrite_ops"
	FeatureUpstreamSessionHeader  = "upstream_session_header"
)

var endpointPathKinds = map[string]bool{
	"chat_completions":   true,
	"responses":          true,
	"embeddings":         true,
	"images_generations": true,
	"images_edits":       true,
}

var headerNamePattern = regexp.MustCompile("^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$")

var forbiddenHeaders = map[string]bool{
	"authorization":     true,
	"cookie":            true,
	"host":              true,
	"content-length":    true,
	"content-type":      true,
	"connection":        true,
	"keep-alive":        true,
	"te":                true,
	"trailer":           true,
	"transfer-encoding": true,
	"upgrade":           true,
	"accept-encoding":   true,
	"content-encoding":  true,
	"x-api-key":         true,
	"api-key":           true,
	"x-goog-api-key":    true,
	"origin":            true,
	"referer":           true,
}

var reservedCompatRoots = map[string]bool{
	"model":            true,
	"messages":         true,
	"input":            true,
	"stream":           true,
	"prompt_cache_key": true,
}

func trimCompat(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte("{}")) {
		return nil
	}
	return json.RawMessage(trimmed)
}

// NormalizeCompatibility turns absent, null and empty objects into nil so a
// snapshot never carries a no-op field.
func NormalizeCompatibility(raw json.RawMessage) json.RawMessage {
	return trimCompat(raw)
}

func DecodeCompatibility(raw json.RawMessage) (Compatibility, error) {
	var out Compatibility
	trimmed := trimCompat(raw)
	if len(trimmed) == 0 {
		return out, nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&out); err != nil {
		return out, err
	}
	if dec.More() {
		return out, errTrailingCompatibility
	}
	return out, nil
}

var errTrailingCompatibility = &FieldError{Path: "compatibility", Reason: "must be one JSON object", Kind: ErrReference}

// ValidateCompatibility is the management-boundary check. The core repeats the
// safety checks it needs at request time; this function is what keeps invalid
// values out of the database and the snapshot.
func ValidateCompatibility(raw json.RawMessage) *FieldError {
	c, err := DecodeCompatibility(raw)
	if err != nil {
		if field, ok := err.(*FieldError); ok {
			return field
		}
		return &FieldError{Path: "compatibility", Reason: "must be a JSON object with known fields", Kind: ErrReference}
	}
	if e := validateNonNullCompatibilityFields(raw); e != nil {
		return e
	}
	if len(c.EndpointPaths) > 0 {
		for kind, path := range c.EndpointPaths {
			if !endpointPathKinds[kind] {
				return &FieldError{Path: "compatibility.endpoint_paths." + kind, Reason: "unknown endpoint kind", Kind: ErrReference}
			}
			if !validEndpointPath(path) {
				return &FieldError{Path: "compatibility.endpoint_paths." + kind, Reason: "must start with / and contain no scheme, query, fragment or ..", Kind: ErrReference}
			}
		}
	}
	if len(c.RequestHeaders) > 64 {
		return &FieldError{Path: "compatibility.request_headers", Reason: "at most 64 headers", Kind: ErrReference}
	}
	totalHeaderBytes := 0
	for name, value := range c.RequestHeaders {
		lower := strings.ToLower(name)
		if !headerNamePattern.MatchString(name) || forbiddenHeaders[lower] || strings.HasPrefix(lower, "proxy-") || strings.HasPrefix(lower, "x-token-ne-") {
			return &FieldError{Path: "compatibility.request_headers." + name, Reason: "header is not allowed", Kind: ErrReference}
		}
		if len(value) > 1024 || strings.ContainsAny(value, "\r\n") || strings.ContainsFunc(value, func(r rune) bool { return (r < 0x20 && r != '\t') || r == 0x7f }) {
			return &FieldError{Path: "compatibility.request_headers." + name, Reason: "header value is invalid", Kind: ErrReference}
		}
		totalHeaderBytes += len(name) + len(value)
	}
	if totalHeaderBytes > 8192 {
		return &FieldError{Path: "compatibility.request_headers", Reason: "headers exceed 8192 bytes", Kind: ErrReference}
	}
	if len(c.BodyDefaults) > 0 {
		if len(c.BodyDefaults) > 64 {
			return &FieldError{Path: "compatibility.body_defaults", Reason: "at most 64 root fields", Kind: ErrReference}
		}
		for key := range c.BodyDefaults {
			if reservedCompatRoots[key] {
				return &FieldError{Path: "compatibility.body_defaults." + key, Reason: "reserved request field", Kind: ErrReference}
			}
		}
		if encoded, err := json.Marshal(c.BodyDefaults); err != nil || len(encoded) > 32768 {
			return &FieldError{Path: "compatibility.body_defaults", Reason: "body defaults exceed 32768 bytes", Kind: ErrReference}
		}
	}
	if len(c.RewriteOps) > 64 {
		return &FieldError{Path: "compatibility.rewrite_ops", Reason: "at most 64 operations", Kind: ErrReference}
	}
	for i, op := range c.RewriteOps {
		path := "compatibility.rewrite_ops[" + itoa(i) + "]"
		if !validRewriteOp(op) {
			return &FieldError{Path: path, Reason: "invalid operation", Kind: ErrReference}
		}
		for _, target := range []string{op.Path, op.From, op.To} {
			if target != "" && (!validJSONPointer(target) || reservedCompatRoot(target)) {
				return &FieldError{Path: path, Reason: "invalid or reserved path", Kind: ErrReference}
			}
		}
		if op.When != nil {
			if !validJSONPointer(op.When.Path) || reservedCompatRoot(op.When.Path) {
				return &FieldError{Path: path + ".when.path", Reason: "invalid or reserved path", Kind: ErrReference}
			}
		}
	}
	if c.TransformOptions != nil {
		if c.TransformOptions.MaxTokensField != "" && c.TransformOptions.MaxTokensField != "max_tokens" && c.TransformOptions.MaxTokensField != "max_completion_tokens" {
			return &FieldError{Path: "compatibility.transform_options.max_tokens_field", Reason: "must be max_tokens or max_completion_tokens", Kind: ErrReference}
		}
	}
	if c.SessionHeader != nil {
		h := c.SessionHeader
		if !headerNamePattern.MatchString(h.Name) || forbiddenHeaders[strings.ToLower(h.Name)] || strings.HasPrefix(strings.ToLower(h.Name), "x-token-ne-") {
			return &FieldError{Path: "compatibility.session_header.name", Reason: "header is not allowed", Kind: ErrReference}
		}
		if h.Source != "affinity" && h.Source != "uuid" {
			return &FieldError{Path: "compatibility.session_header.source", Reason: "must be affinity or uuid", Kind: ErrReference}
		}
		for name := range c.RequestHeaders {
			if strings.EqualFold(name, h.Name) {
				return &FieldError{Path: "compatibility.session_header.name", Reason: "conflicts with request_headers", Kind: ErrReference}
			}
		}
	}
	return nil
}

// validateNonNullCompatibilityFields rejects explicit JSON nulls where the core
// expects a non-null scalar or map value. Go's decoder silently turns null into
// the zero value; the Rust snapshot type is stricter and would reject the whole
// config if such a row were published.
func validateNonNullCompatibilityFields(raw json.RawMessage) *FieldError {
	trimmed := trimCompat(raw)
	if len(trimmed) == 0 {
		return nil
	}
	var object map[string]json.RawMessage
	if json.Unmarshal(trimmed, &object) != nil {
		return nil
	}
	if e := validateNoNullMap(object["endpoint_paths"], "compatibility.endpoint_paths"); e != nil {
		return e
	}
	if e := validateNoNullMap(object["request_headers"], "compatibility.request_headers"); e != nil {
		return e
	}
	if e := validateNoNullRewriteOps(object["rewrite_ops"]); e != nil {
		return e
	}
	if e := validateNoNullTransformOptions(object["transform_options"]); e != nil {
		return e
	}
	return validateSessionHeader(object["session_header"])
}

func validateNoNullMap(raw json.RawMessage, path string) *FieldError {
	if len(raw) == 0 || isNullJSON(raw) {
		return nil
	}
	var entries map[string]json.RawMessage
	if json.Unmarshal(raw, &entries) != nil {
		return nil
	}
	for name, entry := range entries {
		if isNullJSON(entry) {
			return &FieldError{Path: path + "." + name, Reason: "must not be null", Kind: ErrReference}
		}
	}
	return nil
}

func validateNoNullRewriteOps(raw json.RawMessage) *FieldError {
	if len(raw) == 0 || isNullJSON(raw) {
		return nil
	}
	var operations []map[string]json.RawMessage
	if json.Unmarshal(raw, &operations) != nil {
		return nil
	}
	for index, operation := range operations {
		path := "compatibility.rewrite_ops[" + itoa(index) + "]"
		for _, field := range []string{"op", "path", "from", "to"} {
			if entry, present := operation[field]; present && isNullJSON(entry) {
				return &FieldError{Path: path + "." + field, Reason: "must not be null", Kind: ErrReference}
			}
		}
		when, present := operation["when"]
		if !present || isNullJSON(when) {
			continue
		}
		var condition map[string]json.RawMessage
		if json.Unmarshal(when, &condition) != nil {
			continue
		}
		for _, field := range []string{"path", "exists"} {
			if entry, present := condition[field]; present && isNullJSON(entry) {
				return &FieldError{Path: path + ".when." + field, Reason: "must not be null", Kind: ErrReference}
			}
		}
	}
	return nil
}

func validateNoNullTransformOptions(raw json.RawMessage) *FieldError {
	if len(raw) == 0 || isNullJSON(raw) {
		return nil
	}
	var options map[string]json.RawMessage
	if json.Unmarshal(raw, &options) != nil {
		return nil
	}
	for _, field := range []string{
		"max_tokens_field",
		"response_format_downgrade",
		"tool_choice_auto",
		"developer_to_system",
		"force_array_stop",
		"merge_consecutive_tool_calls",
		"user_id_normalize",
		"request_id_fallback",
	} {
		if entry, present := options[field]; present && isNullJSON(entry) {
			return &FieldError{Path: "compatibility.transform_options." + field, Reason: "must not be null", Kind: ErrReference}
		}
	}
	return validateNoNullMap(options["reasoning_effort_map"], "compatibility.transform_options.reasoning_effort_map")
}

func validateSessionHeader(raw json.RawMessage) *FieldError {
	if len(raw) == 0 || isNullJSON(raw) {
		return nil
	}
	var header map[string]json.RawMessage
	if json.Unmarshal(raw, &header) != nil {
		return nil
	}
	for _, field := range []string{"name", "source", "hash"} {
		if entry, present := header[field]; present && isNullJSON(entry) {
			return &FieldError{Path: "compatibility.session_header." + field, Reason: "must not be null", Kind: ErrReference}
		}
	}
	if _, present := header["hash"]; !present {
		return &FieldError{Path: "compatibility.session_header.hash", Reason: "is required", Kind: ErrReference}
	}
	return nil
}

func isNullJSON(raw json.RawMessage) bool {
	return bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}

func validEndpointPath(path string) bool {
	if path == "" || len(path) > 256 || !strings.HasPrefix(path, "/") {
		return false
	}
	return !strings.Contains(path, "://") && !strings.ContainsAny(path, "?#") && !strings.Contains(path, "..")
}

func validJSONPointer(path string) bool {
	if path == "" || len(path) > 256 || !strings.HasPrefix(path, "/") {
		return false
	}
	return !strings.Contains(path, "//") && !strings.Contains(path, "..")
}

func validRewriteOp(op RewriteOp) bool {
	switch op.Op {
	case "set":
		return op.Path != "" && len(op.Value) > 0
	case "set_if_absent":
		return op.Path != "" && len(op.Value) > 0
	case "delete":
		return op.Path != ""
	case "rename":
		return op.From != "" && op.To != ""
	case "copy":
		return op.From != "" && op.To != ""
	default:
		return false
	}
}

func reservedCompatRoot(path string) bool {
	trimmed := strings.TrimPrefix(path, "/")
	root := strings.SplitN(trimmed, "/", 2)[0]
	return reservedCompatRoots[root]
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

// CompatibilityFeatures reports the core capabilities a non-empty
// compatibility object depends on. The management API uses it to reject a save
// while a serving core lacks the capability; the snapshot builder uses it to
// set the feature flags the core validates.
func CompatibilityFeatures(raw json.RawMessage) []string {
	c, err := DecodeCompatibility(raw)
	if err != nil {
		return nil
	}
	var out []string
	if len(c.EndpointPaths) > 0 {
		out = append(out, FeatureUpstreamEndpointPaths)
	}
	if len(c.RequestHeaders) > 0 {
		out = append(out, FeatureUpstreamRequestHeaders)
	}
	if len(c.BodyDefaults) > 0 {
		out = append(out, FeatureUpstreamBodyDefaults)
	}
	if len(c.RewriteOps) > 0 || c.TransformOptions != nil {
		out = append(out, FeatureUpstreamRewriteOps)
	}
	if c.SessionHeader != nil {
		out = append(out, FeatureUpstreamSessionHeader)
	}
	return out
}

// CompatibilityAudit keeps the audit payload useful without persisting header
// values, body defaults or rewrite values.
func CompatibilityAudit(raw json.RawMessage) json.RawMessage {
	encoded, _ := json.Marshal(map[string]any{"keys": compatibilityKeys(raw)})
	return encoded
}

// CompatibilityAuditChange records the resulting compatibility keys and the
// keys that appeared or disappeared. Values are deliberately omitted.
func CompatibilityAuditChange(before, after json.RawMessage) json.RawMessage {
	beforeKeys := compatibilityKeys(before)
	afterKeys := compatibilityKeys(after)
	beforeSet := make(map[string]bool, len(beforeKeys))
	for _, key := range beforeKeys {
		beforeSet[key] = true
	}
	afterSet := make(map[string]bool, len(afterKeys))
	for _, key := range afterKeys {
		afterSet[key] = true
	}
	changed := []string{}
	for _, key := range compatibilityKeyOrder {
		if beforeSet[key] != afterSet[key] {
			changed = append(changed, key)
		}
	}
	encoded, _ := json.Marshal(map[string]any{"keys": afterKeys, "changed": changed})
	return encoded
}

var compatibilityKeyOrder = []string{
	"endpoint_paths", "request_headers", "body_defaults", "rewrite_ops", "transform_options", "session_header",
}

func compatibilityKeys(raw json.RawMessage) []string {
	c, err := DecodeCompatibility(raw)
	if err != nil {
		return []string{}
	}
	keys := make([]string, 0, len(compatibilityKeyOrder))
	if len(c.EndpointPaths) > 0 {
		keys = append(keys, "endpoint_paths")
	}
	if len(c.RequestHeaders) > 0 {
		keys = append(keys, "request_headers")
	}
	if len(c.BodyDefaults) > 0 {
		keys = append(keys, "body_defaults")
	}
	if len(c.RewriteOps) > 0 {
		keys = append(keys, "rewrite_ops")
	}
	if c.TransformOptions != nil {
		keys = append(keys, "transform_options")
	}
	if c.SessionHeader != nil {
		keys = append(keys, "session_header")
	}
	return keys
}
