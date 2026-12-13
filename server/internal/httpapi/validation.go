package httpapi

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/upstreampolicy"
	"github.com/google/uuid"
)

type Detail struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

func detail(p, r string) []Detail { return []Detail{{p, r}} }

func normalizeUpstreamBaseURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	path := strings.TrimRight(u.EscapedPath(), "/")
	if path != "/v1" && !strings.HasSuffix(path, "/v1") {
		return raw
	}
	path = strings.TrimSuffix(path, "/v1")
	u.RawPath = path
	u.Path, err = url.PathUnescape(path)
	if err != nil {
		return raw
	}
	return u.String()
}

func validName(s string, max int) bool {
	return strings.TrimSpace(s) != "" && utf8.RuneCountInString(s) <= max && !strings.ContainsFunc(s, unicode.IsControl)
}

// sameUpstreamOrigin reports whether two upstream base URLs point at the same
// scheme, host and port. A saved API key is bound to that origin, so reusing it
// for any other address would hand one provider's secret to another host.
// Unparsable input is never "the same": the caller then asks for the key.
func sameUpstreamOrigin(a, b string) bool {
	ua, err := url.Parse(normalizeUpstreamBaseURL(a))
	if err != nil || ua.Hostname() == "" {
		return false
	}
	ub, err := url.Parse(normalizeUpstreamBaseURL(b))
	if err != nil || ub.Hostname() == "" {
		return false
	}
	return strings.EqualFold(ua.Scheme, ub.Scheme) && strings.EqualFold(ua.Host, ub.Host)
}

func ValidateModel(m store.Model) []Detail {
	if !validName(m.ID, 256) {
		return detail("model_id", "must contain 1 to 256 characters")
	}
	if m.Kind != "" && m.Kind != "chat" && m.Kind != "image" {
		return detail("kind", "must be chat or image")
	}
	if m.Shutdown != nil {
		if _, e := time.Parse(time.DateOnly, *m.Shutdown); e != nil {
			return detail("shutdown_date", "must be YYYY-MM-DD")
		}
	}
	if d := validateBillingFields("billing.", m.Billing); len(d) > 0 {
		return d
	}
	return nil
}
func ValidateUpstream(u store.Upstream, allowInsecure bool) []Detail {
	if !validName(u.Name, 128) {
		return detail("name", "must contain 1 to 128 characters")
	}
	tier, _ := store.NormalizeTier(u.Tier, u.Enabled)
	if !store.ValidTier(tier) {
		return detail("tier", "must be primary, standard, last_resort, blocked or disabled")
	}
	if u.Kind != "api_key" {
		return detail("kind", "must be api_key")
	}
	if u.AuthStyle != "bearer" && u.AuthStyle != "api_key" {
		return detail("auth_style", "must be bearer or api_key")
	}
	if u.WireProtocol != nil && *u.WireProtocol != "openai_chat_completions" && *u.WireProtocol != "openai_responses" {
		return detail("wire_protocol", "must be openai_chat_completions or openai_responses")
	}
	v, e := url.Parse(u.BaseURL)
	schemeOK := e == nil && v.Hostname() != "" && v.Scheme == "https"
	if allowInsecure {
		schemeOK = e == nil && v.Hostname() != "" && (v.Scheme == "http" || v.Scheme == "https")
	}
	if !schemeOK || v.User != nil || v.RawQuery != "" || v.Fragment != "" {
		reason := "must be an HTTPS URL without credentials, query or fragment"
		if allowInsecure {
			reason = "must be an HTTP or HTTPS URL without credentials, query or fragment"
		}
		return detail("base_url", reason)
	}
	host := v.Hostname()
	// net.ParseIP rejects scoped IPv6 ("fe80::1%eth0"); strip the zone so a
	// zoned literal cannot skip the address-class check.
	if i := strings.LastIndexByte(host, '%'); i >= 0 {
		host = host[:i]
	}
	if allowInsecure {
		if upstreampolicy.BlockedRelaxedHost(host) {
			return detail("base_url", "cloud metadata hostnames are not allowed")
		}
		if ip := net.ParseIP(host); ip != nil && upstreampolicy.BlockedInsecureIP(ip) {
			return detail("base_url", "link-local, metadata and non-unicast addresses are not allowed")
		}
	} else {
		if ip := net.ParseIP(host); ip != nil && !upstreampolicy.PublicIP(ip) {
			return detail("base_url", "private addresses are not allowed")
		}
		if upstreampolicy.BlockedStrictHost(host) {
			return detail("base_url", "private addresses are not allowed")
		}
	}
	if u.Connect < 100 || u.Connect > 600000 {
		return detail("connect_timeout_ms", "must be between 100 and 600000")
	}
	if u.FirstByte < 100 || u.FirstByte > 3600000 {
		return detail("first_byte_timeout_ms", "must be between 100 and 3600000")
	}
	if u.Idle < 100 || u.Idle > 3600000 {
		return detail("idle_timeout_ms", "must be between 100 and 3600000")
	}
	// The image attempt budget is per upstream and only bounds the image
	// endpoints; 1 keeps the single-attempt behaviour of every text endpoint.
	if u.ImageMaxAttempts < 1 || u.ImageMaxAttempts > 10 {
		return detail("image_max_attempts", "must be between 1 and 10")
	}
	if e := store.ValidateCompatibility(u.Compatibility); e != nil {
		return detail(e.Path, e.Reason)
	}
	// null means inherit the global default; a present value must be a member of
	// the closed contract vocabulary.
	if u.RequestCompressionAlgorithm != nil && !store.ValidRequestCompressionAlgorithm(*u.RequestCompressionAlgorithm) {
		return detail("request_compression_algorithm", "must be follow, identity, gzip, deflate or zstd")
	}
	// One system model appears at most once per upstream; one upstream model may
	// serve several system models.
	seenModel := map[string]bool{}
	for i, c := range u.Models {
		p := "models[" + strconv.Itoa(i) + "]"
		if !validName(c.UpstreamModelID, 256) {
			return detail(p+".upstream_model_id", "must contain 1 to 256 characters")
		}
		if !validName(c.ModelID, 256) || seenModel[c.ModelID] {
			return detail(p+".model_id", "must be a unique model ID")
		}
		seenModel[c.ModelID] = true
		if c.Tier != nil && !store.ValidTier(*c.Tier) {
			return detail(p+".tier", "must be primary, standard, last_resort, blocked, disabled or null")
		}
	}
	return nil
}
func ValidateKey(k store.Key) []Detail {
	if !validName(k.Name, 128) {
		return detail("name", "must contain 1 to 128 characters")
	}
	if k.MaxInflight < 1 || k.MaxInflight > 10000 {
		return detail("max_inflight", "must be between 1 and 10000")
	}
	seen := map[string]bool{}
	for i, m := range k.Allowed {
		if !validName(m, 256) || seen[m] {
			return detail("allowed_models["+strconv.Itoa(i)+"]", "must be a unique model ID or wildcard")
		}
		seen[m] = true
	}
	return nil
}
func EncodeCursor(c store.Cursor) string {
	b, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(b)
}
func DecodeCursor(s string) (*store.Cursor, error) {
	if s == "" {
		return nil, nil
	}
	if len(s) > 512 {
		return nil, errors.New("invalid cursor")
	}
	b, e := base64.RawURLEncoding.DecodeString(s)
	if e != nil {
		return nil, e
	}
	var c store.Cursor
	if e = json.Unmarshal(b, &c); e != nil {
		return nil, e
	}
	if _, e = uuid.Parse(c.ID); e != nil || c.Time.IsZero() {
		return nil, errors.New("invalid cursor")
	}
	return &c, nil
}
func pageLimit(s string) (int, error) {
	return boundedPageLimit(s, 200)
}

// requestPageLimit allows the request list to return enough rows for the
// virtualized table without raising the cap on every cursor list.
func requestPageLimit(s string) (int, error) {
	return boundedPageLimit(s, 1000)
}

func boundedPageLimit(s string, max int) (int, error) {
	if s == "" {
		return 50, nil
	}
	n, e := strconv.Atoi(s)
	if e != nil || n < 1 || n > max {
		return 0, fmt.Errorf("limit must be between 1 and %d", max)
	}
	return n, nil
}
