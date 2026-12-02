package proxyimport

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/IvanLi-CN/token-ne/server/internal/xray"
	"github.com/google/uuid"
)

// transport mirrors the xray.TransportOption JSON keys and adds the XHTTP mode
// and extra keys. The spellings are the control-plane ones; drift here makes a
// profile undecodable by the reconciler.
type transport struct {
	Network     string            `json:"network"`
	Host        string            `json:"host,omitempty"`
	Path        string            `json:"path,omitempty"`
	ServiceName string            `json:"service_name,omitempty"`
	Headers     map[string]string `json:"headers,omitempty"`
	Mode        string            `json:"mode,omitempty"`
	Extra       json.RawMessage   `json:"extra,omitempty"`
}

// tlsConfig mirrors xray.TLSOption.
type tlsConfig struct {
	Mode        string   `json:"mode,omitempty"`
	ServerName  string   `json:"server_name,omitempty"`
	ALPN        []string `json:"alpn,omitempty"`
	Fingerprint string   `json:"fingerprint,omitempty"`
	PublicKey   string   `json:"public_key,omitempty"`
	ShortID     string   `json:"short_id,omitempty"`
	SpiderX     string   `json:"spider_x,omitempty"`
}

// credentials mirrors xray.Credentials.
type credentials struct {
	Username string `json:"username,omitempty"`
	Password string `json:"password,omitempty"`
	UUID     string `json:"uuid,omitempty"`
	Cipher   string `json:"cipher,omitempty"`
	Flow     string `json:"flow,omitempty"`
}

var extraKeys = map[string]struct{}{
	"xmux":                 {},
	"xPaddingBytes":        {},
	"xPaddingObfsMode":     {},
	"xPaddingKey":          {},
	"xPaddingHeader":       {},
	"xPaddingPlacement":    {},
	"xPaddingMethod":       {},
	"uplinkHTTPMethod":     {},
	"sessionPlacement":     {},
	"sessionKey":           {},
	"seqPlacement":         {},
	"seqKey":               {},
	"uplinkDataPlacement":  {},
	"uplinkDataKey":        {},
	"uplinkChunkSize":      {},
	"noGRPCHeader":         {},
	"noSSEHeader":          {},
	"scMaxEachPostBytes":   {},
	"scMinPostsIntervalMs": {},
	"scMaxBufferedPosts":   {},
	"scStreamUpServerSecs": {},
	"serverMaxHeaderBytes": {},
}

var xmuxKeys = map[string]struct{}{
	"max-connections":     {},
	"maxConnections":      {},
	"max-concurrency":     {},
	"maxConcurrency":      {},
	"c-max-reuse-times":   {},
	"cMaxReuseTimes":      {},
	"h-max-request-times": {},
	"hMaxRequestTimes":    {},
	"h-max-reusable-secs": {},
	"hMaxReusableSecs":    {},
	"h-keep-alive-period": {},
	"hKeepAlivePeriod":    {},
}

// assemble normalizes the option objects, validates them against the same
// closed sets the Xray renderer uses, and marshals the canonical JSON.
func assemble(protocol, name, server string, port int, tr transport, tls tlsConfig, cred credentials) (Node, *Issue) {
	server = strings.ToLower(strings.TrimSpace(server))
	if strings.HasPrefix(server, "[") && strings.HasSuffix(server, "]") {
		server = server[1 : len(server)-1]
	}
	sourceName := strings.TrimSpace(name)
	name = NormalizeName(name, protocol, server, port)
	if sourceName == "" {
		sourceName = name
	}
	node := Node{Name: name, SourceName: sourceName, Protocol: protocol, Server: server, Port: port}
	if !validImportName(name) {
		return node, &Issue{Code: CodeInvalidName, Message: "name must be at most 128 characters without control characters"}
	}

	if tr.Network == "" {
		tr.Network = "tcp"
	}
	tr.Network = strings.ToLower(strings.TrimSpace(tr.Network))
	if tls.Mode == "" {
		tls.Mode = "none"
	}
	tls.Mode = strings.ToLower(strings.TrimSpace(tls.Mode))
	if tr.Network == "xhttp" {
		tr.Mode = strings.ToLower(strings.TrimSpace(tr.Mode))
		if tr.Mode == "" {
			tr.Mode = "auto"
		}
	}

	if code, message := validate(protocol, server, port, tr, tls, cred); code != "" {
		return node, &Issue{Name: name, Code: code, Message: message}
	}
	if tr.Network == "xhttp" && len(tr.Extra) > 0 {
		if normalized, err := xray.NormalizeXHTTPExtra(tr.Mode, tr.Extra); err == nil {
			tr.Extra = normalized
		}
	}

	transportJSON, err := json.Marshal(tr)
	if err != nil {
		return node, &Issue{Name: name, Code: CodeInvalidTransport, Message: `transport "extra" is not valid JSON`}
	}
	tlsJSON, err := json.Marshal(tls)
	if err != nil {
		return node, &Issue{Name: name, Code: CodeInvalidTLS, Message: "TLS options are not valid JSON"}
	}
	credJSON, err := json.Marshal(cred)
	if err != nil {
		return node, &Issue{Name: name, Code: CodeInvalidCredentials, Message: "credentials are not valid JSON"}
	}
	node.Transport = transportJSON
	node.TLS = tlsJSON
	node.Credentials = credJSON
	node.HasCredentials = cred.Username != "" || cred.Password != "" || cred.UUID != "" || cred.Cipher != ""
	return node, nil
}

// validImportName applies the same display-name contract as the profile API:
// at most 128 runes and no control characters.
func validImportName(name string) bool {
	return utf8.ValidString(name) && utf8.RuneCountInString(name) <= 128 && !strings.ContainsFunc(name, unicode.IsControl)
}

func validate(protocol, server string, port int, tr transport, tls tlsConfig, cred credentials) (string, string) {
	if server == "" {
		return CodeInvalidServer, "server is required"
	}
	if !utf8.ValidString(server) || utf8.RuneCountInString(server) > 255 || strings.ContainsFunc(server, unicode.IsControl) {
		return CodeInvalidServer, "server must be at most 255 characters without control characters"
	}
	if strings.ContainsAny(server, " \t\r\n/@?#") {
		return CodeInvalidServer, "server is not a valid host"
	}
	if port < 1 || port > 65535 {
		return CodeInvalidPort, "port must be between 1 and 65535"
	}
	switch protocol {
	case "http", "socks5", "shadowsocks", "vmess", "vless", "trojan":
	default:
		return CodeInvalidURI, "protocol is not supported"
	}

	switch tr.Network {
	case "tcp", "ws", "grpc", "httpupgrade", "xhttp":
	default:
		return CodeInvalidTransport, `transport network must be one of "tcp", "ws", "grpc", "httpupgrade", "xhttp"`
	}
	if tr.Network == "xhttp" {
		if protocol != "vless" {
			return CodeInvalidTransport, `transport "xhttp" is only supported for "vless"`
		}
		if cred.Flow != "" {
			return CodeInvalidTransport, `"flow" is not supported with "xhttp"`
		}
		switch tr.Mode {
		case "auto", "packet-up", "stream-up", "stream-one":
		default:
			return CodeInvalidTransport, `transport mode must be one of "auto", "packet-up", "stream-up", "stream-one"`
		}
		if len(tr.Extra) > 0 {
			// The renderer runs conf.SplitHTTPConfig.Build after decoding; these
			// are the same semantic checks, so an accepted import can always be
			// rendered instead of degrading after the first reconcile.
			if _, err := xray.NormalizeXHTTPExtra(tr.Mode, tr.Extra); err != nil {
				return CodeInvalidTransport, err.Error()
			}
		}
	} else {
		if tr.Mode != "" {
			return CodeInvalidTransport, `transport "mode" is only supported for "xhttp"`
		}
		if len(tr.Extra) > 0 {
			return CodeInvalidTransport, `transport "extra" is only supported for "xhttp"`
		}
	}
	if tr.Path != "" && tr.Network != "ws" && tr.Network != "httpupgrade" && tr.Network != "xhttp" {
		return CodeInvalidTransport, `transport "path" is only supported for "ws", "httpupgrade" and "xhttp"`
	}
	if tr.Host != "" && tr.Network != "ws" && tr.Network != "grpc" && tr.Network != "httpupgrade" && tr.Network != "xhttp" {
		return CodeInvalidTransport, `transport "host" is only supported for "ws", "grpc", "httpupgrade" and "xhttp"`
	}
	if len(tr.Headers) > 0 && tr.Network != "ws" && tr.Network != "httpupgrade" {
		return CodeInvalidTransport, `transport "headers" is only supported for "ws"`
	}
	if tr.ServiceName != "" && tr.Network != "grpc" {
		return CodeInvalidTransport, `transport "service_name" is only supported for "grpc"`
	}

	switch tls.Mode {
	case "none":
		if tls.ServerName != "" {
			return CodeInvalidTLS, `"server_name" requires "tls" or "reality"`
		}
		if len(tls.ALPN) > 0 {
			return CodeInvalidTLS, `"alpn" requires "tls" or "reality"`
		}
		if tls.Fingerprint != "" {
			return CodeInvalidTLS, `"fingerprint" requires "tls" or "reality"`
		}
		if tls.PublicKey != "" {
			return CodeInvalidTLS, `"public_key" requires "reality"`
		}
		if tls.ShortID != "" {
			return CodeInvalidTLS, `"short_id" requires "reality"`
		}
		if tls.SpiderX != "" {
			return CodeInvalidTLS, `"spider_x" requires "reality"`
		}
	case "tls":
		if tls.PublicKey != "" {
			return CodeInvalidTLS, `"public_key" requires "reality"`
		}
		if tls.ShortID != "" {
			return CodeInvalidTLS, `"short_id" requires "reality"`
		}
		if tls.SpiderX != "" {
			return CodeInvalidTLS, `"spider_x" requires "reality"`
		}
	case "reality":
		if tr.Network != "tcp" && tr.Network != "grpc" && tr.Network != "xhttp" {
			return CodeInvalidTLS, `"reality" requires network "tcp", "grpc" or "xhttp"`
		}
		if tls.ServerName == "" {
			return CodeInvalidTLS, `"server_name" is required by "reality"`
		}
		if tls.PublicKey == "" {
			return CodeInvalidTLS, `"public_key" is required by "reality"`
		}
		if key, err := base64.RawURLEncoding.DecodeString(tls.PublicKey); err != nil || len(key) != 32 {
			return CodeInvalidTLS, `"public_key" must be 32 bytes encoded as base64url without padding`
		}
		if len(tls.ShortID) > 16 {
			return CodeInvalidTLS, `"short_id" must be at most 16 hex characters`
		}
		if _, err := hex.DecodeString(tls.ShortID); err != nil {
			return CodeInvalidTLS, `"short_id" must be hexadecimal`
		}
		if tls.SpiderX != "" && !strings.HasPrefix(tls.SpiderX, "/") {
			return CodeInvalidTLS, `"spider_x" must start with "/"`
		}
		if len(tls.ALPN) > 0 && tr.Network != "xhttp" {
			return CodeInvalidTLS, `"alpn" with "reality" is only supported for "xhttp"`
		}
	default:
		return CodeInvalidTLS, `TLS mode must be one of "none", "tls", "reality"`
	}
	if tls.Mode == "tls" || tls.Mode == "reality" {
		if err := xray.ValidateFingerprint(tls.Mode, tls.Fingerprint); err != nil {
			return CodeInvalidTLS, err.Error()
		}
	}

	return validateCredentials(protocol, tls, cred)
}

func validateCredentials(protocol string, tls tlsConfig, c credentials) (string, string) {
	if c.Flow != "" {
		if protocol != "vless" {
			return CodeInvalidCredentials, `"flow" is only supported for "vless"`
		}
		switch c.Flow {
		case "xtls-rprx-vision", "xtls-rprx-vision-udp443":
		default:
			return CodeInvalidCredentials, `"flow" must be "xtls-rprx-vision" or "xtls-rprx-vision-udp443"`
		}
		if tls.Mode == "none" {
			return CodeInvalidCredentials, `"flow" requires "tls" or "reality"`
		}
	}
	switch protocol {
	case "http", "socks5":
		if c.Username == "" && c.Password == "" {
			return "", ""
		}
		if c.UUID != "" || c.Cipher != "" {
			return CodeInvalidCredentials, `"uuid" and "cipher" do not apply to "http" and "socks5"`
		}
		if (c.Username == "") != (c.Password == "") {
			return CodeInvalidCredentials, `"username" and "password" must be set together`
		}
	case "shadowsocks":
		if c.Cipher == "" {
			return CodeInvalidCredentials, `"cipher" is required for shadowsocks`
		}
		if !xray.IsSupportedShadowsocksCipher(c.Cipher) {
			return CodeInvalidCredentials, `"cipher" must be a supported Shadowsocks method`
		}
		if c.Password == "" {
			return CodeInvalidCredentials, `"password" is required for shadowsocks`
		}
		if !xray.IsValidShadowsocksPassword(c.Cipher, c.Password) {
			return CodeInvalidCredentials, `"password" is not a valid base64 PSK for this method`
		}
		if c.UUID != "" {
			return CodeInvalidCredentials, `"uuid" does not apply to shadowsocks`
		}
	case "vmess", "vless":
		if c.UUID == "" {
			return CodeInvalidCredentials, `"uuid" is required for ` + protocol
		}
		if _, err := uuid.Parse(c.UUID); err != nil {
			return CodeInvalidCredentials, `"uuid" must be a UUID`
		}
		if c.Password != "" || c.Cipher != "" {
			return CodeInvalidCredentials, `"password" and "cipher" do not apply to "vmess" and "vless"`
		}
	case "trojan":
		if c.Password == "" {
			return CodeInvalidCredentials, `"password" is required for trojan`
		}
		if c.UUID != "" || c.Cipher != "" {
			return CodeInvalidCredentials, `"uuid" and "cipher" do not apply to trojan`
		}
	}
	return "", ""
}

// validateExtra parses an XHTTP extra object, rejects unknown keys, and returns
// a canonical JSON object. Unknown keys are rejected instead of passed through,
// so a misspelled Xray option cannot silently change transport behaviour.
func validateExtra(raw []byte) (json.RawMessage, *Issue) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil
	}
	if trimmed[0] != '{' {
		return nil, issuef(CodeInvalidTransport, `transport "extra" must be a JSON object`)
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return nil, issuef(CodeInvalidTransport, `transport "extra" must be a JSON object`)
	}
	for key := range obj {
		if _, ok := extraKeys[key]; !ok {
			return nil, issuef(CodeInvalidTransport, `transport "extra" has an unsupported key %q`, key)
		}
	}
	if rawXMUX, ok := obj["xmux"]; ok {
		var xmux map[string]json.RawMessage
		if err := json.Unmarshal(rawXMUX, &xmux); err != nil || xmux == nil {
			return nil, issuef(CodeInvalidTransport, `transport "extra.xmux" must be a JSON object`)
		}
		for key := range xmux {
			if _, ok := xmuxKeys[key]; !ok {
				return nil, issuef(CodeInvalidTransport, `transport "extra.xmux" has an unsupported key %q`, key)
			}
		}
	}
	canonical, err := json.Marshal(obj)
	if err != nil {
		return nil, issuef(CodeInvalidTransport, `transport "extra" is not valid JSON`)
	}
	return canonical, nil
}
