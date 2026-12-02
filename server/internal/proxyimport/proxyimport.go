// Package proxyimport parses and normalizes proxy subscription content into
// egress proxy profiles.
//
// It understands the three formats XP subscriptions use: raw share-link lines,
// a Base64-encoded blob of share-link lines, and a Clash YAML document whose
// top-level proxies array is the only node source. Parsing is deliberately
// side-effect free; it never writes to the database and never fetches a
// subscription URL.
//
// Issues carry a stable Code plus a human-readable Message that never contains
// a password, UUID, full share link or subscription token. Nodes do carry the
// credentials the caller must persist, so Node's String and GoString methods
// redact them for logging.
package proxyimport

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Format is the recognized encoding of a subscription document.
type Format string

const (
	// FormatRaw is plain share-link lines.
	FormatRaw Format = "raw"
	// FormatBase64 is a Base64 blob whose decoded content is share-link lines
	// (or, when XP wraps a Clash document, a Clash document).
	FormatBase64 Format = "base64"
	// FormatClash is a Clash YAML document with a top-level proxies array.
	FormatClash Format = "clash"
)

// Issue codes. They are stable so the API layer can map them to problem codes.
const (
	// CodeEmpty means the content was recognized but contained no entries.
	CodeEmpty = "empty"
	// CodeInvalidContent means the content matched none of the supported
	// formats, or the recognized format was structurally broken.
	CodeInvalidContent = "invalid_content"
	// CodeInvalidURI means one line was not a share link or was malformed.
	CodeInvalidURI = "invalid_uri"
	// CodeUnsupportedScheme means the line's scheme or Clash type is not
	// supported.
	CodeUnsupportedScheme = "unsupported_scheme"
	// CodeInvalidServer means the node server is missing or malformed.
	CodeInvalidServer = "invalid_server"
	// CodeInvalidPort means the node port is missing or out of range.
	CodeInvalidPort = "invalid_port"
	// CodeInvalidCredentials means the protocol's credentials are missing or
	// inconsistent.
	CodeInvalidCredentials = "invalid_credentials"
	// CodeInvalidTransport means the transport/TLS option set is unsupported.
	CodeInvalidTransport = "invalid_transport"
	// CodeInvalidTLS means the TLS/REALITY option set is unsupported.
	CodeInvalidTLS = "invalid_tls"
	// CodeInvalidName means the normalized display name exceeds the profile
	// name limit or contains control characters.
	CodeInvalidName = "invalid_name"
	// CodeDuplicateName means the normalized display name occurred more than
	// once; every entry sharing it is rejected.
	CodeDuplicateName = "duplicate_name"
	// CodeDuplicate means a manual import would collide on node identity.
	CodeDuplicate = "duplicate"
	// CodeTooMany means the document holds more entries than the parser
	// accepts, so it is rejected before building an unbounded result slice.
	CodeTooMany = "too_many"
)

// maxEntries is a hard safety bound applied while parsing. It sits above the
// API's 500-entry import limit and the subscription service's 1000-node limit:
// both reject oversized documents with their own stable code, while a
// pathological 2 MiB document cannot allocate an entry slice per line.
const maxEntries = 10000

// Node is one normalized proxy node. Transport, TLS and Credentials are
// canonical JSON objects using the same keys as xray.TransportOption,
// xray.TLSOption and xray.Credentials, plus the XHTTP "mode" and "extra"
// transport keys.
//
// Line is the one-based source line for previews; it is zero when the caller
// assembled the node itself.
type Node struct {
	Name           string          `json:"name"`
	SourceName     string          `json:"source_name,omitempty"`
	Protocol       string          `json:"protocol"`
	Server         string          `json:"server"`
	Port           int             `json:"port"`
	Transport      json.RawMessage `json:"transport,omitempty"`
	TLS            json.RawMessage `json:"tls,omitempty"`
	Credentials    json.RawMessage `json:"credentials,omitempty"`
	HasCredentials bool            `json:"has_credentials"`
	Line           int             `json:"line,omitempty"`
}

// String keeps credentials out of logs even when a whole node is printed.
func (n Node) String() string {
	return fmt.Sprintf("proxyimport.Node{name=%q, protocol=%s, server=%s, port=%d, credentials=redacted}",
		n.Name, n.Protocol, n.Server, n.Port)
}

// GoString keeps credentials out of %#v renderings.
func (n Node) GoString() string { return n.String() }

// Issue is one rejected entry or document-level parse failure. Name is the
// normalized display name when it could be derived before the failure. Message
// is safe to show to an administrator and to log.
type Issue struct {
	Line    int    `json:"line,omitempty"`
	Name    string `json:"name,omitempty"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Parse parses content in any supported format and returns the valid nodes and
// the per-entry issues. It is equivalent to dropping the format from
// ParseFormat.
func Parse(content string) ([]Node, []Issue) {
	_, nodes, issues := ParseFormat(content)
	return nodes, issues
}

// ParseFormat parses content and also reports which encoding was recognized.
// A recognized document with no usable nodes returns CodeEmpty; content that
// matches no format returns CodeInvalidContent, so the two cases stay
// distinguishable.
func ParseFormat(content string) (Format, []Node, []Issue) {
	return parseFormat(content, true)
}

// ParseFormatSubscription parses subscription content using the subscription
// identity rule: normalized display name, not endpoint identity. Two nodes
// with the same endpoint and credentials but different names remain distinct.
func ParseFormatSubscription(content string) (Format, []Node, []Issue) {
	return parseFormat(content, false)
}

func parseFormat(content string, dedupeIdentity bool) (Format, []Node, []Issue) {
	text := normalizeInput(content)
	if text == "" {
		return FormatRaw, nil, []Issue{{Code: CodeEmpty, Message: "content is empty"}}
	}
	if doc, ok := yamlMapping(text); ok {
		nodes, issues := parseClash(doc)
		nodes, issues = finish(nodes, issues, dedupeIdentity)
		return FormatClash, nodes, issues
	}
	if hasShareLink(text) {
		nodes, issues := parseRaw(text)
		nodes, issues = finish(nodes, issues, dedupeIdentity)
		return FormatRaw, nodes, issues
	}
	if decoded, ok := decodeBase64Text(text); ok {
		decoded = normalizeInput(decoded)
		if decoded == "" {
			return FormatBase64, nil, []Issue{{Code: CodeEmpty, Message: "content is empty"}}
		}
		if doc, ok := yamlMapping(decoded); ok {
			nodes, issues := parseClash(doc)
			nodes, issues = finish(nodes, issues, dedupeIdentity)
			return FormatBase64, nodes, issues
		}
		if hasShareLink(decoded) {
			nodes, issues := parseRaw(decoded)
			nodes, issues = finish(nodes, issues, dedupeIdentity)
			return FormatBase64, nodes, issues
		}
		return FormatBase64, nil, []Issue{{Code: CodeInvalidContent, Message: "decoded content has no proxy entries"}}
	}
	return FormatRaw, nil, []Issue{{Code: CodeInvalidContent, Message: "content is not a recognized subscription format"}}
}

// NormalizeName canonicalizes a display name and falls back to the endpoint
// when the subscription leaves it empty.
func NormalizeName(name, protocol, server string, port int) string {
	name = strings.Join(strings.Fields(name), " ")
	if name != "" {
		return name
	}
	host := server
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]"
	}
	if host == "" {
		return protocol
	}
	return protocol + "://" + host + ":" + strconv.Itoa(port)
}

// Identity is the deterministic node identity used to deduplicate a manual
// import: protocol, lower-case host, port, canonical transport/TLS JSON and
// canonical credentials JSON. The returned value is a SHA-256 hex digest, so it
// is safe to log.
func Identity(n Node) string {
	h := sha256.New()
	writePart := func(part string) {
		h.Write([]byte(strconv.Itoa(len(part))))
		h.Write([]byte{':'})
		h.Write([]byte(part))
	}
	writePart(n.Protocol)
	writePart(strings.ToLower(n.Server))
	writePart(strconv.Itoa(n.Port))
	writePart(canonicalTransport(n.Transport))
	writePart(canonicalTLS(n.TLS))
	if n.HasCredentials {
		creds := canonicalJSON(n.Credentials)
		if creds == "" || creds == "{}" || creds == "null" {
			creds = ""
		}
		writePart(creds)
	} else {
		// assemble always marshals a credentials object, while a manually
		// created no-auth profile has none; both mean "no credentials".
		writePart("")
	}
	return hex.EncodeToString(h.Sum(nil))
}

// canonicalTransport normalizes omitted defaults before hashing so an empty
// object, an explicit default and a fully normalized import produce the same
// identity. It also drops an empty extra object, which means no XHTTP options.
func canonicalTransport(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return `{"network":"tcp"}`
	}
	var tr transport
	if err := json.Unmarshal(trimmed, &tr); err != nil {
		return canonicalJSON(raw)
	}
	tr.Network = strings.ToLower(strings.TrimSpace(tr.Network))
	if tr.Network == "" {
		tr.Network = "tcp"
	}
	if tr.Network == "xhttp" {
		tr.Mode = strings.ToLower(strings.TrimSpace(tr.Mode))
		if tr.Mode == "" {
			tr.Mode = "auto"
		}
	}
	extra := ""
	if len(bytes.TrimSpace(tr.Extra)) > 0 {
		extra = canonicalJSON(tr.Extra)
		if extra == "{}" || extra == "null" {
			extra = ""
		}
	}
	tr.Extra = nil
	encoded, err := json.Marshal(tr)
	if err != nil {
		return canonicalJSON(raw)
	}
	if extra != "" {
		var obj map[string]json.RawMessage
		if err := json.Unmarshal(encoded, &obj); err == nil {
			obj["extra"] = json.RawMessage(extra)
			if merged, err := json.Marshal(obj); err == nil {
				encoded = merged
			}
		}
	}
	return string(encoded)
}

// canonicalTLS normalizes omitted defaults the same way canonicalTransport
// does: `{}`, an explicit `{"mode":"none"}` and a nil object hash alike.
func canonicalTLS(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return `{"mode":"none"}`
	}
	var t tlsConfig
	if err := json.Unmarshal(trimmed, &t); err != nil {
		return canonicalJSON(raw)
	}
	t.Mode = strings.ToLower(strings.TrimSpace(t.Mode))
	if t.Mode == "" {
		t.Mode = "none"
	}
	encoded, err := json.Marshal(t)
	if err != nil {
		return canonicalJSON(raw)
	}
	return string(encoded)
}

// Deduplicate keeps the first node of every identity and returns an issue for
// each later occurrence. Credentials are part of the identity, so the same
// endpoint with rotated credentials is a different node.
func Deduplicate(nodes []Node) ([]Node, []Issue) {
	seen := make(map[string]struct{}, len(nodes))
	kept := make([]Node, 0, len(nodes))
	var issues []Issue
	for _, n := range nodes {
		id := Identity(n)
		if _, ok := seen[id]; ok {
			issues = append(issues, Issue{
				Line:    n.Line,
				Name:    n.Name,
				Code:    CodeDuplicate,
				Message: "duplicate node identity",
			})
			continue
		}
		seen[id] = struct{}{}
		kept = append(kept, n)
	}
	return kept, issues
}

func normalizeInput(content string) string {
	content = strings.TrimPrefix(content, "\ufeff")
	return strings.TrimSpace(content)
}

func hasShareLink(text string) bool {
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.Contains(line, "://") {
			return true
		}
	}
	return false
}

func decodeBase64Text(s string) (string, bool) {
	b, ok := decodeBase64Bytes(s)
	if !ok || !utf8.Valid(b) || bytes.IndexByte(b, 0) >= 0 {
		return "", false
	}
	return string(b), true
}

func decodeBase64Bytes(s string) ([]byte, bool) {
	compact := strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		return r
	}, s)
	if compact == "" {
		return nil, false
	}
	encodings := []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	}
	for _, enc := range encodings {
		if b, err := enc.DecodeString(compact); err == nil && len(b) > 0 {
			return b, true
		}
	}
	trimmed := strings.TrimRight(compact, "=")
	for _, enc := range []*base64.Encoding{base64.RawStdEncoding, base64.RawURLEncoding} {
		if b, err := enc.DecodeString(trimmed); err == nil && len(b) > 0 {
			return b, true
		}
	}
	return nil, false
}

func canonicalJSON(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return ""
	}
	var v any
	if err := json.Unmarshal(trimmed, &v); err != nil {
		return string(trimmed)
	}
	b, err := json.Marshal(v)
	if err != nil {
		return string(trimmed)
	}
	return string(b)
}

// finish deduplicates identities first, then rejects duplicate normalized
// display names, and keeps issues ordered by source line for a stable preview.
func finish(nodes []Node, issues []Issue, dedupeIdentity bool) ([]Node, []Issue) {
	// Identity duplicates are a normal subscription condition: keep the first
	// occurrence and report the rest as duplicates before applying the stricter
	// display-name uniqueness rule. Doing this after duplicate-name rejection
	// would turn two identical links into two duplicate_name errors and discard
	// the one valid node.
	if dedupeIdentity {
		var duplicateIssues []Issue
		nodes, duplicateIssues = Deduplicate(nodes)
		issues = append(issues, duplicateIssues...)
	}
	counts := make(map[string]int, len(nodes))
	for _, n := range nodes {
		counts[n.Name]++
	}
	kept := make([]Node, 0, len(nodes))
	for _, n := range nodes {
		if counts[n.Name] > 1 {
			issues = append(issues, Issue{
				Line:    n.Line,
				Name:    n.Name,
				Code:    CodeDuplicateName,
				Message: "duplicate normalized display name",
			})
			continue
		}
		kept = append(kept, n)
	}
	sort.SliceStable(issues, func(i, j int) bool {
		if issues[i].Line != issues[j].Line {
			return issues[i].Line < issues[j].Line
		}
		return issues[i].Code < issues[j].Code
	})
	if len(kept) == 0 {
		return nil, issues
	}
	return kept, issues
}
