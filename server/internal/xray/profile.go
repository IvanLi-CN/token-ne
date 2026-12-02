package xray

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"

	"github.com/google/uuid"
	xnet "github.com/xtls/xray-core/common/net"
	core "github.com/xtls/xray-core/core"
	"github.com/xtls/xray-core/infra/conf"
	xtls "github.com/xtls/xray-core/transport/internet/tls"

	"github.com/xtls/xray-core/app/router"
)

// Protocol is one of the upstream proxy protocols the control plane supports.
type Protocol string

const (
	ProtocolHTTP        Protocol = "http"
	ProtocolSOCKS5      Protocol = "socks5"
	ProtocolShadowsocks Protocol = "shadowsocks"
	ProtocolVMess       Protocol = "vmess"
	ProtocolVLESS       Protocol = "vless"
	ProtocolTrojan      Protocol = "trojan"
)

// ListenAddress is where each per-profile SOCKS5 inbound listens inside the
// Xray container. Core reaches it over the egress network, so it must not be
// loopback.
const ListenAddress = "0.0.0.0"

// TransportOption is the closed transport option set. The JSON keys are the
// control-plane spelling stored in egress_proxies.transport; any other key is a
// caller error. Network is tcp|ws|grpc|httpupgrade|xhttp.
type TransportOption struct {
	// Network is tcp, ws, grpc, httpupgrade or xhttp. Empty means tcp.
	Network string `json:"network"`
	// Host is the WebSocket/HTTPUpgrade Host header, or the gRPC authority.
	Host string `json:"host"`
	// Path is the WebSocket/HTTPUpgrade request path.
	Path string `json:"path"`
	// ServiceName is the gRPC service name.
	ServiceName string `json:"service_name"`
	// Headers are extra WebSocket handshake headers.
	Headers map[string]string `json:"headers"`
	// Mode is the XHTTP mode: auto, packet-up, stream-up or stream-one. Empty
	// means auto. Only valid for network "xhttp".
	Mode string `json:"mode"`
	// Extra is the closed XHTTP extra JSON object (XMUX and the other SplitHTTP
	// client options); nil means none. Only valid for network "xhttp".
	Extra json.RawMessage `json:"extra"`
}

// TLSOption is the closed TLS option set. Mode is none|tls|reality.
type TLSOption struct {
	// Mode is none, tls or reality. Empty means none.
	Mode string `json:"mode"`
	// ServerName is the SNI sent to the proxy server, and the REALITY server
	// name.
	ServerName string `json:"server_name"`
	// ALPN lists the ALPN protocols. Allowed for "tls", and for "reality" only
	// over "xhttp", where it stays an identity/negotiation hint because Xray's
	// REALITY settings have no ALPN field.
	ALPN []string `json:"alpn"`
	// Fingerprint is the uTLS client hello fingerprint (tls and reality).
	Fingerprint string `json:"fingerprint"`
	// PublicKey is the REALITY server public key (base64url, 32 bytes).
	PublicKey string `json:"public_key"`
	// ShortID is the REALITY short id (hex, at most 16 characters).
	ShortID string `json:"short_id"`
	// SpiderX is the REALITY spider path. Empty means "/".
	SpiderX string `json:"spider_x"`
}

// Profile is the non-secret half of one egress_proxies row. RuntimeState and
// SwapPhase carry the currently persisted values so the reconciler knows
// whether a swap is already in flight and how far it got.
type Profile struct {
	ID           string
	Protocol     Protocol
	Server       string
	Port         int
	Transport    json.RawMessage
	TLS          json.RawMessage
	InboundPort  int
	Enabled      bool
	RuntimeState string
	SwapPhase    string
}

// Credentials is one profile's decrypted proxy credentials. Its String and
// GoString methods redact every field, so printing a Credentials, Desired or
// Profile value cannot leak them; the package never puts a credential in an
// error or a log line either.
type Credentials struct {
	Username string `json:"username"`
	Password string `json:"password"`
	UUID     string `json:"uuid"`
	Cipher   string `json:"cipher"`
	Flow     string `json:"flow"`
}

// String redacts every credential field.
func (Credentials) String() string { return "xray.Credentials{redacted}" }

// GoString redacts every credential field for %#v.
func (Credentials) GoString() string { return "xray.Credentials{redacted}" }

// Desired is one profile plus its decrypted credentials: the complete desired
// state of one Xray inbound/outbound/route.
type Desired struct {
	Profile     Profile
	Credentials Credentials
}

// String keeps credentials out of logs even when the whole desired state is
// printed.
func (d Desired) String() string {
	return "xray.Desired{profile=" + d.Profile.ID + ", protocol=" + string(d.Profile.Protocol) + ", credentials=redacted}"
}

// GoString keeps credentials out of %#v renderings.
func (d Desired) GoString() string { return d.String() }

// Objects is the rendered Xray configuration for one profile under its stable
// tags. Render has already validated the generated protobufs by calling Build.
type Objects struct {
	Inbound  *core.InboundHandlerConfig
	Outbound *core.OutboundHandlerConfig
	Rule     *router.RoutingRule
}

// Render turns one desired profile into the Xray objects for its stable tags.
// Anything outside the enumerated option set returns a *ValidationError
// carrying a request field path, so the API layer can answer 422 without
// guessing a downgrade.
func Render(d Desired) (Objects, error) {
	p := d.Profile
	if p.ID == "" {
		return Objects{}, invalid("id", "is required")
	}
	if p.InboundPort < 1024 || p.InboundPort > 65535 {
		return Objects{}, invalid("inbound_port", "must be between 1024 and 65535")
	}
	if p.Server == "" {
		return Objects{}, invalid("server", "is required")
	}
	if p.Port < 1 || p.Port > 65535 {
		return Objects{}, invalid("port", "must be between 1 and 65535")
	}
	tr, tls, err := decodeOptions(p)
	if err != nil {
		return Objects{}, err
	}
	if err := validateCredentials(p.Protocol, tr, tls, d.Credentials); err != nil {
		return Objects{}, err
	}
	in, err := buildInbound(p)
	if err != nil {
		return Objects{}, reject(p.ID, "render_inbound", err)
	}
	out, err := buildOutbound(d, OutboundTag(p.ID))
	if err != nil {
		return Objects{}, reject(p.ID, "render_outbound", err)
	}
	return Objects{Inbound: in, Outbound: out, Rule: NewRule(p.ID, OutboundTag(p.ID))}, nil
}

// RenderStagedOutbound renders the outbound under the :staged tag used by the
// swap sequence.
func RenderStagedOutbound(d Desired) (*core.OutboundHandlerConfig, error) {
	if _, err := Render(d); err != nil {
		return nil, err
	}
	out, err := buildOutbound(d, StagedOutboundTag(d.Profile.ID))
	if err != nil {
		return nil, reject(d.Profile.ID, "render_staged", err)
	}
	return out, nil
}

// NewRule is the routing rule that sends the profile's inbound to one outbound.
func NewRule(profileID, outboundTag string) *router.RoutingRule {
	return &router.RoutingRule{
		TargetTag:  &router.RoutingRule_Tag{Tag: outboundTag},
		RuleTag:    RuleTag(profileID),
		InboundTag: []string{InboundTag(profileID)},
	}
}

func reject(profileID, step string, err error) error {
	return &RejectedError{ProfileID: profileID, Step: step, Reason: err.Error()}
}

// DecodeOptions validates the closed transport/TLS option set and returns it in
// normalised form. Middleware and handlers use it to reject a profile without
// rendering it.
func DecodeOptions(p Profile) (TransportOption, TLSOption, error) { return decodeOptions(p) }

func decodeOptions(p Profile) (TransportOption, TLSOption, error) {
	var tr TransportOption
	if err := decodeStrict(p.Transport, "transport", &tr); err != nil {
		return tr, TLSOption{}, err
	}
	var tls TLSOption
	if err := decodeStrict(p.TLS, "tls", &tls); err != nil {
		return tr, tls, err
	}
	tr.Network = strings.ToLower(tr.Network)
	if tr.Network == "" {
		tr.Network = "tcp"
	}
	tls.Mode = strings.ToLower(tls.Mode)
	if tls.Mode == "" {
		tls.Mode = "none"
	}
	switch p.Protocol {
	case ProtocolHTTP, ProtocolSOCKS5, ProtocolShadowsocks, ProtocolVMess, ProtocolVLESS, ProtocolTrojan:
	default:
		return tr, tls, invalid("protocol", `must be one of "http", "socks5", "shadowsocks", "vmess", "vless", "trojan"`)
	}
	switch tr.Network {
	case "tcp", "ws", "grpc", "httpupgrade", "xhttp":
	default:
		return tr, tls, invalid("transport.network", `must be one of "tcp", "ws", "grpc", "httpupgrade", "xhttp"`)
	}
	if tr.Network == "xhttp" {
		// XHTTP is an Xray VLESS transport only.
		if p.Protocol != ProtocolVLESS {
			return tr, tls, invalid("transport.network", `"xhttp" is only supported for "vless"`)
		}
		tr.Mode = strings.ToLower(strings.TrimSpace(tr.Mode))
		switch tr.Mode {
		case "":
			tr.Mode = "auto"
		case "auto", "packet-up", "stream-up", "stream-one":
		default:
			return tr, tls, invalid("transport.mode", `must be one of "auto", "packet-up", "stream-up", "stream-one"`)
		}
		extra, err := normalizeXHTTPExtra(tr.Mode, tr.Extra)
		if err != nil {
			return tr, tls, err
		}
		tr.Extra = extra
	} else {
		if tr.Mode != "" {
			return tr, tls, invalid("transport.mode", `is only supported for "xhttp"`)
		}
		if len(bytes.TrimSpace(tr.Extra)) > 0 && !bytes.Equal(bytes.TrimSpace(tr.Extra), []byte("null")) {
			return tr, tls, invalid("transport.extra", `is only supported for "xhttp"`)
		}
		tr.Extra = nil
	}
	switch tls.Mode {
	case "none", "tls", "reality":
	default:
		return tr, tls, invalid("tls.mode", `must be one of "none", "tls", "reality"`)
	}
	if tr.Network != "ws" && tr.Network != "httpupgrade" && tr.Network != "xhttp" && tr.Path != "" {
		return tr, tls, invalid("transport.path", `is only supported for "ws", "httpupgrade" and "xhttp"`)
	}
	if tr.Network != "ws" && tr.Network != "httpupgrade" && len(tr.Headers) > 0 {
		return tr, tls, invalid("transport.headers", `is only supported for "ws"`)
	}
	if tr.Network == "tcp" && tr.Host != "" {
		return tr, tls, invalid("transport.host", `is only supported for "ws", "httpupgrade", "grpc" and "xhttp"`)
	}
	if tr.Network != "grpc" && tr.ServiceName != "" {
		return tr, tls, invalid("transport.service_name", `is only supported for "grpc"`)
	}
	switch tls.Mode {
	case "none":
		if tls.ServerName != "" {
			return tr, tls, invalid("tls.server_name", `requires "tls" or "reality"`)
		}
		if len(tls.ALPN) > 0 {
			return tr, tls, invalid("tls.alpn", `requires "tls"`)
		}
		if tls.Fingerprint != "" {
			return tr, tls, invalid("tls.fingerprint", `requires "tls" or "reality"`)
		}
		if tls.PublicKey != "" {
			return tr, tls, invalid("tls.public_key", `requires "reality"`)
		}
		if tls.ShortID != "" {
			return tr, tls, invalid("tls.short_id", `requires "reality"`)
		}
		if tls.SpiderX != "" {
			return tr, tls, invalid("tls.spider_x", `requires "reality"`)
		}
	case "tls":
		if tls.PublicKey != "" {
			return tr, tls, invalid("tls.public_key", `requires "reality"`)
		}
		if tls.ShortID != "" {
			return tr, tls, invalid("tls.short_id", `requires "reality"`)
		}
		if tls.SpiderX != "" {
			return tr, tls, invalid("tls.spider_x", `requires "reality"`)
		}
	case "reality":
		// Xray only supports REALITY over RAW/TCP, gRPC and XHTTP.
		if tr.Network != "tcp" && tr.Network != "grpc" && tr.Network != "xhttp" {
			return tr, tls, invalid("transport.network", `"reality" requires network "tcp", "grpc" or "xhttp"`)
		}
		// Xray's REALITY settings have no ALPN field. The hint is part of the
		// profile identity for XHTTP and is negotiated by the XHTTP transport, so
		// it is accepted there and only there.
		if len(tls.ALPN) > 0 && tr.Network != "xhttp" {
			return tr, tls, invalid("tls.alpn", `is not supported by "reality"`)
		}
		if tls.ServerName == "" {
			return tr, tls, invalid("tls.server_name", `is required by "reality"`)
		}
		if tls.PublicKey == "" {
			return tr, tls, invalid("tls.public_key", `is required by "reality"`)
		}
		if key, err := base64.RawURLEncoding.DecodeString(tls.PublicKey); err != nil || len(key) != 32 {
			return tr, tls, invalid("tls.public_key", "must be 32 bytes encoded as base64url without padding")
		}
		if len(tls.ShortID) > 16 {
			return tr, tls, invalid("tls.short_id", "must be at most 16 hex characters")
		}
		if _, err := hex.DecodeString(tls.ShortID); err != nil {
			return tr, tls, invalid("tls.short_id", "must be hexadecimal")
		}
		if tls.SpiderX != "" && !strings.HasPrefix(tls.SpiderX, "/") {
			return tr, tls, invalid("tls.spider_x", `must start with "/"`)
		}
	}
	return tr, tls, nil
}

var shadowCiphers = map[string]bool{
	"aes-128-gcm":                   true,
	"aes-256-gcm":                   true,
	"chacha20-ietf-poly1305":        true,
	"chacha20-poly1305":             true,
	"xchacha20-ietf-poly1305":       true,
	"2022-blake3-aes-128-gcm":       true,
	"2022-blake3-aes-256-gcm":       true,
	"2022-blake3-chacha20-poly1305": true,
}

// IsSupportedShadowsocksCipher reports whether the renderer accepts method as
// a Shadowsocks cipher. The import validator uses it so a pasted subscription
// cannot create a profile the renderer would reject.
func IsSupportedShadowsocksCipher(method string) bool {
	return shadowCiphers[strings.ToLower(method)]
}

// IsValidShadowsocksPassword checks the key shape the Xray renderer will
// accept. SS2022 uses colon-separated standard-base64 PSKs; each segment must
// decode to at least the method key length (sing-shadowsocks truncates longer
// keys and rejects shorter ones).
func IsValidShadowsocksPassword(method, password string) bool {
	method = strings.ToLower(method)
	if !strings.HasPrefix(method, "2022-blake3-") {
		return password != ""
	}
	keyLen := 32
	if method == "2022-blake3-aes-128-gcm" {
		keyLen = 16
	}
	parts := strings.Split(password, ":")
	if method == "2022-blake3-chacha20-poly1305" && len(parts) > 1 {
		return false
	}
	for _, part := range parts {
		decoded, err := base64.StdEncoding.DecodeString(part)
		if err != nil || len(decoded) < keyLen {
			return false
		}
	}
	return true
}

// ValidateFlow applies the flow/network restriction independently of the
// credential source. The API uses it after merging stored transport and
// credentials, where the request alone does not carry both values.
func ValidateFlow(network, flow string) error {
	if flow == "" {
		return nil
	}
	if network == "xhttp" {
		return invalid("credentials.flow", `must be empty for "xhttp"`)
	}
	return nil
}

func validateCredentials(p Protocol, tr TransportOption, tls TLSOption, c Credentials) error {
	if c.Flow != "" {
		if p != ProtocolVLESS {
			return invalid("credentials.flow", `is only supported for "vless"`)
		}
		// XHTTP has no Vision flow; the combination must be rejected instead of
		// degraded to RAW/TCP.
		if tr.Network == "xhttp" {
			return invalid("credentials.flow", `must be empty for "xhttp"`)
		}
		switch c.Flow {
		case "xtls-rprx-vision", "xtls-rprx-vision-udp443":
		default:
			return invalid("credentials.flow", `must be "xtls-rprx-vision" or "xtls-rprx-vision-udp443"`)
		}
		if tls.Mode == "none" {
			return invalid("credentials.flow", `"xtls-rprx-vision" requires "tls" or "reality"`)
		}
	}
	switch p {
	case ProtocolHTTP, ProtocolSOCKS5:
		if c.Username == "" && c.Password == "" {
			return nil
		}
		if c.UUID != "" || c.Cipher != "" {
			return invalid("credentials", `"uuid" and "cipher" do not apply to "http" and "socks5"`)
		}
		if (c.Username == "") != (c.Password == "") {
			return invalid("credentials", `"username" and "password" must be set together`)
		}
	case ProtocolShadowsocks:
		if c.Cipher == "" {
			return invalid("credentials.cipher", "is required for shadowsocks")
		}
		if !shadowCiphers[strings.ToLower(c.Cipher)] {
			return invalid("credentials.cipher", "must be a supported method (aes-128-gcm, aes-256-gcm, chacha20-poly1305, xchacha20-poly1305 or 2022-blake3-*)")
		}
		if c.Password == "" {
			return invalid("credentials.password", "is required for shadowsocks")
		}
		if !IsValidShadowsocksPassword(c.Cipher, c.Password) {
			return invalid("credentials.password", "is not a valid base64 PSK for this method")
		}
		if c.UUID != "" {
			return invalid("credentials.uuid", "does not apply to shadowsocks")
		}
	case ProtocolVMess, ProtocolVLESS:
		if c.UUID == "" {
			return invalid("credentials.uuid", "is required for "+string(p))
		}
		if _, err := uuid.Parse(c.UUID); err != nil {
			return invalid("credentials.uuid", "must be a UUID")
		}
		if c.Password != "" || c.Cipher != "" {
			return invalid("credentials", `"password" and "cipher" do not apply to "vmess" and "vless"`)
		}
	case ProtocolTrojan:
		if c.Password == "" {
			return invalid("credentials.password", "is required for trojan")
		}
		if c.UUID != "" || c.Cipher != "" {
			return invalid("credentials", `"uuid" and "cipher" do not apply to "trojan"`)
		}
	}
	return nil
}

func buildInbound(p Profile) (*core.InboundHandlerConfig, error) {
	settings := json.RawMessage(`{"auth":"noauth","udp":false}`)
	network := conf.TransportProtocol("tcp")
	cfg := &conf.InboundDetourConfig{
		Protocol:      "socks",
		PortList:      &conf.PortList{Range: []conf.PortRange{{From: uint32(p.InboundPort), To: uint32(p.InboundPort)}}},
		ListenOn:      &conf.Address{Address: xnet.ParseAddress(ListenAddress)},
		Settings:      &settings,
		Tag:           InboundTag(p.ID),
		StreamSetting: &conf.StreamConfig{Network: &network},
	}
	return cfg.Build()
}

func buildOutbound(d Desired, tag string) (*core.OutboundHandlerConfig, error) {
	p := d.Profile
	tr, tls, err := decodeOptions(p)
	if err != nil {
		return nil, err
	}
	settings, protocol, err := outboundSettings(p, d.Credentials)
	if err != nil {
		return nil, err
	}
	stream, err := streamSettings(tr, tls)
	if err != nil {
		return nil, err
	}
	cfg := &conf.OutboundDetourConfig{
		Protocol:      protocol,
		Tag:           tag,
		Settings:      &settings,
		StreamSetting: stream,
	}
	return cfg.Build()
}

func outboundSettings(p Profile, c Credentials) (json.RawMessage, string, error) {
	base := map[string]any{"address": p.Server, "port": p.Port}
	var protocol string
	switch p.Protocol {
	case ProtocolHTTP:
		base["user"], base["pass"] = c.Username, c.Password
		protocol = "http"
	case ProtocolSOCKS5:
		base["user"], base["pass"] = c.Username, c.Password
		protocol = "socks"
	case ProtocolShadowsocks:
		base["method"], base["password"] = strings.ToLower(c.Cipher), c.Password
		protocol = "shadowsocks"
	case ProtocolVMess:
		base["id"], base["security"] = c.UUID, "auto"
		protocol = "vmess"
	case ProtocolVLESS:
		base["id"], base["encryption"] = c.UUID, "none"
		if c.Flow != "" {
			base["flow"] = c.Flow
		}
		protocol = "vless"
	case ProtocolTrojan:
		base["password"] = c.Password
		protocol = "trojan"
	default:
		return nil, "", invalid("protocol", "is not supported")
	}
	raw, err := json.Marshal(base)
	if err != nil {
		return nil, "", err
	}
	return raw, protocol, nil
}

func streamSettings(tr TransportOption, tls TLSOption) (*conf.StreamConfig, error) {
	network := conf.TransportProtocol(tr.Network)
	if tr.Network == "xhttp" {
		// Xray's internal TransportProtocol name for XHTTP is "splithttp"; this
		// is also the name its StreamConfig.Build emits.
		network = conf.TransportProtocol("splithttp")
	}
	stream := &conf.StreamConfig{Network: &network, Security: tls.Mode}
	switch tr.Network {
	case "ws":
		stream.WSSettings = &conf.WebSocketConfig{Host: tr.Host, Path: tr.Path, Headers: tr.Headers}
	case "httpupgrade":
		stream.HTTPUPGRADESettings = &conf.HttpUpgradeConfig{Host: tr.Host, Path: tr.Path, Headers: tr.Headers}
	case "grpc":
		stream.GRPCSettings = &conf.GRPCConfig{Authority: tr.Host, ServiceName: tr.ServiceName}
	case "xhttp":
		mode := tr.Mode
		if mode == "" {
			mode = "auto"
		}
		stream.XHTTPSettings = &conf.SplitHTTPConfig{Host: tr.Host, Path: tr.Path, Mode: mode, Extra: tr.Extra}
	}
	switch tls.Mode {
	case "tls":
		cfg := &conf.TLSConfig{ServerName: tls.ServerName, Fingerprint: tls.Fingerprint}
		if len(tls.ALPN) > 0 {
			cfg.ALPN = conf.NewStringList(tls.ALPN)
		}
		stream.TLSSettings = cfg
	case "reality":
		fingerprint := tls.Fingerprint
		if fingerprint == "" {
			fingerprint = "chrome"
		}
		stream.REALITYSettings = &conf.REALITYConfig{
			PublicKey:   tls.PublicKey,
			ShortId:     tls.ShortID,
			ServerName:  tls.ServerName,
			Fingerprint: fingerprint,
			SpiderX:     tls.SpiderX,
		}
	}
	return stream, nil
}

// xhttpExtraKeys is the closed set of top-level SplitHTTP client options the
// control plane accepts in transport.extra. host, path and mode live at the
// transport level because Xray always overrides them from there, and headers,
// downloadSettings and a nested extra are outside the contract.
var xhttpExtraKeys = map[string]bool{
	"xPaddingBytes":        true,
	"xPaddingObfsMode":     true,
	"xPaddingKey":          true,
	"xPaddingHeader":       true,
	"xPaddingPlacement":    true,
	"xPaddingMethod":       true,
	"uplinkHTTPMethod":     true,
	"sessionPlacement":     true,
	"sessionKey":           true,
	"seqPlacement":         true,
	"seqKey":               true,
	"uplinkDataPlacement":  true,
	"uplinkDataKey":        true,
	"uplinkChunkSize":      true,
	"noGRPCHeader":         true,
	"noSSEHeader":          true,
	"scMaxEachPostBytes":   true,
	"scMinPostsIntervalMs": true,
	"scMaxBufferedPosts":   true,
	"scStreamUpServerSecs": true,
	"serverMaxHeaderBytes": true,
	"xmux":                 true,
}

// xmuxKeys maps every accepted XMUX spelling to Xray's canonical camelCase
// key. Xray's config JSON is camelCase while XP and Mihomo-style exports use
// kebab-case, so both are accepted and normalised before Xray sees them.
var xmuxKeys = map[string]string{
	"maxConcurrency":      "maxConcurrency",
	"max-connections":     "maxConnections",
	"maxConnections":      "maxConnections",
	"max-concurrency":     "maxConcurrency",
	"cMaxReuseTimes":      "cMaxReuseTimes",
	"c-max-reuse-times":   "cMaxReuseTimes",
	"hMaxRequestTimes":    "hMaxRequestTimes",
	"h-max-request-times": "hMaxRequestTimes",
	"hMaxReusableSecs":    "hMaxReusableSecs",
	"h-max-reusable-secs": "hMaxReusableSecs",
	"hKeepAlivePeriod":    "hKeepAlivePeriod",
	"h-keep-alive-period": "hKeepAlivePeriod",
}

// ValidateFingerprint mirrors xray-core's uTLS preset resolution. Empty means
// the default fingerprint; REALITY additionally rejects unsafe/hellogolang.
func ValidateFingerprint(mode, fingerprint string) error {
	fingerprint = strings.ToLower(strings.TrimSpace(fingerprint))
	if fingerprint == "" {
		return nil
	}
	if mode == "reality" && (fingerprint == "unsafe" || fingerprint == "hellogolang") {
		return invalid("tls.fingerprint", `is not supported by reality`)
	}
	// Xray accepts "unsafe" for non-REALITY TLS: its builder skips the lookup
	// and falls back to crypto/tls. Preset names are compared lower-case.
	if fingerprint != "unsafe" && xtls.GetFingerprint(fingerprint) == nil {
		return invalid("tls.fingerprint", `is not a known uTLS fingerprint`)
	}
	return nil
}

// NormalizeXHTTPExtra validates an XHTTP mode and extra pair with the same
// rules the renderer applies, so the API and the import parser can reject a
// value that conf.SplitHTTPConfig.Build would reject instead of persisting a
// profile that can never be reconciled.
func NormalizeXHTTPExtra(mode string, raw json.RawMessage) (json.RawMessage, error) {
	mode = strings.ToLower(strings.TrimSpace(mode))
	switch mode {
	case "":
		mode = "auto"
	case "auto", "packet-up", "stream-up", "stream-one":
	default:
		return nil, invalid("transport.mode", `must be one of "auto", "packet-up", "stream-up", "stream-one"`)
	}
	return normalizeXHTTPExtra(mode, raw)
}

// normalizeXHTTPExtra validates transport.extra against the closed SplitHTTP
// option set and returns it with XMUX keys in Xray's camelCase spelling. A
// missing or null value means no extra settings.
func normalizeXHTTPExtra(mode string, raw json.RawMessage) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &fields); err != nil || fields == nil {
		return nil, invalid("transport.extra", "must be a JSON object")
	}
	out := make(map[string]json.RawMessage, len(fields))
	for key, value := range fields {
		if !xhttpExtraKeys[key] {
			return nil, invalid("transport.extra."+key, "is not a supported option")
		}
		if key == "xmux" {
			xmux, err := normalizeXMUX(value)
			if err != nil {
				return nil, err
			}
			out[key] = xmux
			continue
		}
		out[key] = value
	}
	normalized, err := json.Marshal(out)
	if err != nil {
		return nil, invalid("transport.extra", "is not valid JSON")
	}
	// Xray's own schema validates the value types, so the renderer cannot accept
	// an option that conf.SplitHTTPConfig.Build would reject later.
	var splitHTTP conf.SplitHTTPConfig
	if err := decodeStrict(normalized, "transport.extra", &splitHTTP); err != nil {
		return nil, err
	}
	if err := validateSplitHTTPExtra(mode, &splitHTTP); err != nil {
		return nil, err
	}
	if _, err := (&conf.SplitHTTPConfig{Mode: mode, Extra: normalized}).Build(); err != nil {
		return nil, invalid("transport.extra", err.Error())
	}
	return normalized, nil
}

// validateSplitHTTPExtra mirrors the semantic checks conf.SplitHTTPConfig.Build
// runs after decoding the option object. Without these the renderer accepts a
// stored profile and only Build rejects it, which permanently degrades the
// profile instead of answering 422 at write time.
func validateSplitHTTPExtra(mode string, c *conf.SplitHTTPConfig) error {
	if c.XPaddingBytes != (conf.Int32Range{}) && (c.XPaddingBytes.From <= 0 || c.XPaddingBytes.To <= 0) {
		return invalid("transport.extra.xPaddingBytes", "cannot be disabled")
	}
	switch c.XPaddingPlacement {
	case "", "cookie", "header", "query", "queryInHeader":
	default:
		return invalid("transport.extra.xPaddingPlacement", `must be one of "cookie", "header", "query", "queryInHeader"`)
	}
	switch c.XPaddingMethod {
	case "", "repeat-x", "tokenish":
	default:
		return invalid("transport.extra.xPaddingMethod", `must be one of "repeat-x", "tokenish"`)
	}
	switch c.UplinkDataPlacement {
	case "", "auto", "body":
	case "cookie", "header":
		if mode != "packet-up" {
			return invalid("transport.extra.uplinkDataPlacement", `can be "cookie" or "header" only in "packet-up" mode`)
		}
	default:
		return invalid("transport.extra.uplinkDataPlacement", `must be one of "auto", "body", "cookie", "header"`)
	}
	if strings.EqualFold(c.UplinkHTTPMethod, "get") && mode != "packet-up" {
		return invalid("transport.extra.uplinkHTTPMethod", `can be "GET" only in "packet-up" mode`)
	}
	switch c.SessionPlacement {
	case "", "path", "cookie", "header", "query":
	default:
		return invalid("transport.extra.sessionPlacement", `must be one of "path", "cookie", "header", "query"`)
	}
	switch c.SeqPlacement {
	case "", "path", "cookie", "header", "query":
	default:
		return invalid("transport.extra.seqPlacement", `must be one of "path", "cookie", "header", "query"`)
	}
	if c.ServerMaxHeaderBytes < 0 {
		return invalid("transport.extra.serverMaxHeaderBytes", "must not be negative")
	}
	if c.Xmux.MaxConnections.To > 0 && c.Xmux.MaxConcurrency.To > 0 {
		return invalid("transport.extra.xmux", "maxConnections cannot be specified together with maxConcurrency")
	}
	return nil
}

// normalizeXMUX validates one XMUX object and rewrites its keys to the spelling
// Xray's xhttpSettings parser expects.
func normalizeXMUX(raw json.RawMessage) (json.RawMessage, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return nil, invalid("transport.extra.xmux", "must be a JSON object")
	}
	out := make(map[string]json.RawMessage, len(fields))
	for _, key := range slices.Sorted(maps.Keys(fields)) {
		value := fields[key]
		canonical, ok := xmuxKeys[key]
		if !ok {
			return nil, invalid("transport.extra.xmux."+key, "is not a supported option")
		}
		if _, duplicate := out[canonical]; duplicate {
			return nil, invalid("transport.extra.xmux."+key, "duplicates "+canonical)
		}
		if canonical == "hKeepAlivePeriod" {
			var period int64
			if err := json.Unmarshal(value, &period); err != nil {
				return nil, invalid("transport.extra.xmux."+key, "must be an integer")
			}
		} else {
			var span conf.Int32Range
			if err := json.Unmarshal(value, &span); err != nil {
				return nil, invalid("transport.extra.xmux."+key, `must be an integer or "from-to" range`)
			}
		}
		out[canonical] = value
	}
	normalized, err := json.Marshal(out)
	if err != nil {
		return nil, invalid("transport.extra.xmux", "is not valid JSON")
	}
	return normalized, nil
}

// decodeStrict decodes one JSON option object, rejecting unknown keys and
// non-object values with the offending field path under prefix.
func decodeStrict(raw json.RawMessage, prefix string, out any) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	if trimmed[0] != '{' {
		return invalid(prefix, "must be a JSON object")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(out); err != nil {
		var typeErr *json.UnmarshalTypeError
		if errors.As(err, &typeErr) {
			path := prefix
			if typeErr.Field != "" {
				path += "." + typeErr.Field
			}
			return invalid(path, "has the wrong type")
		}
		const unknown = `json: unknown field "`
		if msg := err.Error(); strings.HasPrefix(msg, unknown) {
			name := strings.TrimSuffix(strings.TrimPrefix(msg, unknown), `"`)
			return invalid(prefix+"."+name, "is not a supported option")
		}
		return invalid(prefix, "is not valid JSON")
	}
	return nil
}
