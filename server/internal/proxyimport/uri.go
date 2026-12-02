package proxyimport

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
)

func issuef(code, format string, args ...any) *Issue {
	return &Issue{Code: code, Message: fmt.Sprintf(format, args...)}
}

// parseRaw parses one share link per non-empty, non-comment line.
func parseRaw(content string) ([]Node, []Issue) {
	var nodes []Node
	var issues []Issue
	for i, line := range strings.Split(content, "\n") {
		lineNo := i + 1
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "//") {
			continue
		}
		if len(nodes)+len(issues) >= maxEntries {
			return nil, []Issue{{Code: CodeTooMany, Message: fmt.Sprintf("content exceeds %d entries", maxEntries)}}
		}
		node, issue := parseURI(line)
		if issue != nil {
			if issue.Name == "" {
				if _, fragment, ok := strings.Cut(line, "#"); ok {
					name := NormalizeName(decodeName(fragment), "", "", 0)
					if validImportName(name) {
						issue.Name = name
					}
				}
			}
			issue.Line = lineNo
			issues = append(issues, *issue)
			continue
		}
		node.Line = lineNo
		nodes = append(nodes, node)
	}
	if len(nodes) == 0 && len(issues) == 0 {
		issues = append(issues, Issue{Code: CodeEmpty, Message: "content has no proxy entries"})
	}
	return nodes, issues
}

func parseURI(link string) (Node, *Issue) {
	scheme, _, ok := strings.Cut(strings.ToLower(link), "://")
	if !ok {
		return Node{}, issuef(CodeInvalidURI, "line is not a share link")
	}
	switch scheme {
	case "vless":
		return parseVLESS(link)
	case "vmess":
		return parseVMess(link)
	case "ss":
		return parseShadowsocks(link)
	case "trojan":
		return parseTrojan(link)
	case "http", "https":
		return parseHTTPProxy(link, scheme)
	case "socks5", "socks5h":
		return parseSOCKSProxy(link)
	default:
		return Node{}, issuef(CodeUnsupportedScheme, "unsupported scheme %q", scheme)
	}
}

func parseURLWithFragment(link string) (*url.URL, error) {
	base, rawFragment := link, ""
	if i := strings.IndexByte(link, '#'); i >= 0 {
		base, rawFragment = link[:i], link[i+1:]
	}
	u, err := url.Parse(base)
	if err != nil {
		return nil, err
	}
	u.Fragment = decodeName(rawFragment)
	return u, nil
}

func parseVLESS(link string) (Node, *Issue) {
	u, err := parseURLWithFragment(link)
	if err != nil || u.Host == "" {
		return Node{}, issuef(CodeInvalidURI, "malformed vless share link")
	}
	server, port, issue := hostPortFromURL(u, 0)
	if issue != nil {
		return Node{}, issue
	}
	if u.User == nil || u.User.Username() == "" {
		return Node{}, issuef(CodeInvalidCredentials, "vless requires a UUID")
	}
	q, issue := queryValues(u)
	if issue != nil {
		return Node{}, issue
	}
	tr, issue := transportFromQuery(q)
	if issue != nil {
		return Node{}, issue
	}
	return assemble("vless", u.Fragment, server, port, tr, tlsFromQuery(q, "none"),
		credentials{UUID: u.User.Username(), Flow: q.Get("flow")})
}

func parseTrojan(link string) (Node, *Issue) {
	u, err := parseURLWithFragment(link)
	if err != nil || u.Host == "" {
		return Node{}, issuef(CodeInvalidURI, "malformed trojan share link")
	}
	server, port, issue := hostPortFromURL(u, 0)
	if issue != nil {
		return Node{}, issue
	}
	password := ""
	if u.User != nil {
		password = u.User.Username()
		if extra, ok := u.User.Password(); ok {
			password += ":" + extra
		}
	}
	if password == "" {
		return Node{}, issuef(CodeInvalidCredentials, "trojan requires a password")
	}
	q, issue := queryValues(u)
	if issue != nil {
		return Node{}, issue
	}
	tr, issue := transportFromQuery(q)
	if issue != nil {
		return Node{}, issue
	}
	return assemble("trojan", u.Fragment, server, port, tr, tlsFromQuery(q, "tls"),
		credentials{Password: password})
}

func parseHTTPProxy(link, scheme string) (Node, *Issue) {
	u, err := parseURLWithFragment(link)
	if err != nil || u.Host == "" {
		return Node{}, issuef(CodeInvalidURI, "malformed %s proxy share link", scheme)
	}
	defaultPort := 80
	mode := "none"
	if scheme == "https" {
		defaultPort = 443
		mode = "tls"
	}
	server, port, issue := hostPortFromURL(u, defaultPort)
	if issue != nil {
		return Node{}, issue
	}
	cred, issue := userCredentials(u)
	if issue != nil {
		return Node{}, issue
	}
	q, issue := queryValues(u)
	if issue != nil {
		return Node{}, issue
	}
	return assemble("http", u.Fragment, server, port, transport{Network: "tcp"}, tlsFromQuery(q, mode), cred)
}

func parseSOCKSProxy(link string) (Node, *Issue) {
	u, err := parseURLWithFragment(link)
	if err != nil || u.Host == "" {
		return Node{}, issuef(CodeInvalidURI, "malformed socks5 share link")
	}
	server, port, issue := hostPortFromURL(u, 0)
	if issue != nil {
		return Node{}, issue
	}
	cred, issue := userCredentials(u)
	if issue != nil {
		return Node{}, issue
	}
	q, issue := queryValues(u)
	if issue != nil {
		return Node{}, issue
	}
	return assemble("socks5", u.Fragment, server, port, transport{Network: "tcp"}, tlsFromQuery(q, "none"), cred)
}

func parseVMess(link string) (Node, *Issue) {
	rest := link[len("vmess://"):]
	payload, name := rest, ""
	if i := strings.Index(rest, "#"); i >= 0 {
		payload, name = rest[:i], decodeName(rest[i+1:])
	}
	payload = strings.TrimSpace(payload)
	if payload == "" {
		return Node{}, issuef(CodeInvalidURI, "vmess payload is empty")
	}
	if strings.Contains(payload, "@") {
		return parseVMessURL(link)
	}
	decoded, ok := decodeBase64Text(payload)
	if !ok {
		return Node{}, issuef(CodeInvalidURI, "vmess payload is not valid base64")
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal([]byte(decoded), &obj); err != nil || obj == nil {
		return Node{}, issuef(CodeInvalidURI, "vmess payload is not a JSON object")
	}
	server := strings.ToLower(rawString(obj, "add"))
	port, ok := rawPort(obj, "port")
	if !ok {
		return Node{}, issuef(CodeInvalidPort, "port is required and must be a number")
	}
	if name == "" {
		name = rawString(obj, "ps")
	}
	uuid := rawString(obj, "id")
	if uuid == "" {
		return Node{}, issuef(CodeInvalidCredentials, "vmess requires a UUID")
	}
	tr, issue := transportFromVMess(obj)
	if issue != nil {
		return Node{}, issue
	}
	return assemble("vmess", name, server, port, tr, tlsFromVMess(obj), credentials{UUID: uuid})
}

func parseVMessURL(link string) (Node, *Issue) {
	u, err := parseURLWithFragment(link)
	if err != nil || u.Host == "" {
		return Node{}, issuef(CodeInvalidURI, "malformed vmess share link")
	}
	server, port, issue := hostPortFromURL(u, 0)
	if issue != nil {
		return Node{}, issue
	}
	if u.User == nil || u.User.Username() == "" {
		return Node{}, issuef(CodeInvalidCredentials, "vmess requires a UUID")
	}
	q, issue := queryValues(u)
	if issue != nil {
		return Node{}, issue
	}
	tr, issue := transportFromQuery(q)
	if issue != nil {
		return Node{}, issue
	}
	return assemble("vmess", u.Fragment, server, port, tr, tlsFromQuery(q, "none"),
		credentials{UUID: u.User.Username()})
}

func parseShadowsocks(link string) (Node, *Issue) {
	rest := link[len("ss://"):]
	name := ""
	if i := strings.Index(rest, "#"); i >= 0 {
		name = decodeName(rest[i+1:])
		rest = rest[:i]
	}
	rawQuery := ""
	if i := strings.IndexByte(rest, '?'); i >= 0 {
		rawQuery = rest[i+1:]
		rest = rest[:i]
	}
	if rawQuery != "" {
		query, err := url.ParseQuery(rawQuery)
		if err != nil {
			return Node{}, issuef(CodeInvalidURI, "query string is malformed")
		}
		if strings.TrimSpace(query.Get("plugin")) != "" {
			return Node{}, issuef(CodeInvalidTransport, "Shadowsocks plugins are not supported")
		}
	}
	rest = strings.TrimSpace(rest)

	var method, password, hostport string
	if at := strings.LastIndex(rest, "@"); at >= 0 {
		// Only the userinfo form spells the host as a URL path, so a trailing
		// slash there is a separator.
		rest = strings.TrimRight(rest, "/")
		at = strings.LastIndex(rest, "@")
		m, p, issue := splitSSCredential(rest[:at])
		if issue != nil {
			return Node{}, issue
		}
		method, password = m, p
		hostport = rest[at+1:]
	} else {
		// The legacy form is one Base64 blob. "/" is part of the Base64
		// alphabet and may be its last character, so it must reach the decoder
		// untouched; trimming it first corrupts an otherwise valid payload.
		decoded, ok := decodeBase64Text(rest)
		if !ok {
			return Node{}, issuef(CodeInvalidURI, "shadowsocks payload is not valid base64")
		}
		at := strings.LastIndex(decoded, "@")
		if at < 0 {
			return Node{}, issuef(CodeInvalidURI, "shadowsocks payload is malformed")
		}
		m, p, issue := splitSSLiteral(decoded[:at])
		if issue != nil {
			return Node{}, issue
		}
		method, password = m, p
		hostport = decoded[at+1:]
	}
	server, port, issue := parseHostPort(hostport, 0)
	if issue != nil {
		return Node{}, issue
	}
	return assemble("shadowsocks", name, server, port, transport{Network: "tcp"}, tlsConfig{Mode: "none"},
		credentials{Cipher: method, Password: password})
}

func splitSSLiteral(value string) (string, string, *Issue) {
	if method, password, ok := strings.Cut(value, ":"); ok && method != "" {
		return method, password, nil
	}
	return "", "", issuef(CodeInvalidCredentials, "shadowsocks credentials are malformed")
}

func splitSSCredential(value string) (string, string, *Issue) {
	unescaped := value
	if decoded, err := url.PathUnescape(value); err == nil {
		unescaped = decoded
		if method, password, ok := strings.Cut(decoded, ":"); ok && method != "" {
			return method, password, nil
		}
	}
	if decoded, ok := decodeBase64Text(unescaped); ok {
		if method, password, ok := strings.Cut(decoded, ":"); ok && method != "" {
			return method, password, nil
		}
	}
	return "", "", issuef(CodeInvalidCredentials, "shadowsocks credentials are malformed")
}

func decodeName(name string) string {
	if decoded, err := url.PathUnescape(name); err == nil {
		return decoded
	}
	return name
}

func hostPortFromURL(u *url.URL, defaultPort int) (string, int, *Issue) {
	server := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if server == "" {
		return "", 0, issuef(CodeInvalidServer, "server is required")
	}
	port := defaultPort
	if rawPort := u.Port(); rawPort != "" {
		parsed, err := strconv.Atoi(rawPort)
		if err != nil {
			return "", 0, issuef(CodeInvalidPort, "port is not a number")
		}
		port = parsed
	}
	if port < 1 || port > 65535 {
		return "", 0, issuef(CodeInvalidPort, "port is required and must be between 1 and 65535")
	}
	return server, port, nil
}

func parseHostPort(hostport string, defaultPort int) (string, int, *Issue) {
	hostport = strings.TrimRight(strings.TrimSpace(hostport), "/")
	if hostport == "" {
		return "", 0, issuef(CodeInvalidServer, "server is required")
	}
	var host, rawPort string
	if strings.HasPrefix(hostport, "[") {
		parsedHost, parsedPort, err := net.SplitHostPort(hostport)
		if err != nil {
			return "", 0, issuef(CodeInvalidURI, "server address is malformed")
		}
		host, rawPort = parsedHost, parsedPort
	} else if i := strings.LastIndex(hostport, ":"); i >= 0 {
		host, rawPort = hostport[:i], hostport[i+1:]
	} else if defaultPort > 0 {
		host = hostport
	} else {
		return "", 0, issuef(CodeInvalidPort, "port is required")
	}
	host = strings.ToLower(strings.TrimSpace(host))
	if host == "" {
		return "", 0, issuef(CodeInvalidServer, "server is required")
	}
	port := defaultPort
	if rawPort != "" {
		parsed, err := strconv.Atoi(rawPort)
		if err != nil {
			return "", 0, issuef(CodeInvalidPort, "port is not a number")
		}
		port = parsed
	}
	if port < 1 || port > 65535 {
		return "", 0, issuef(CodeInvalidPort, "port must be between 1 and 65535")
	}
	return host, port, nil
}

func userCredentials(u *url.URL) (credentials, *Issue) {
	if u.User == nil {
		return credentials{}, nil
	}
	username := u.User.Username()
	password, hasPassword := u.User.Password()
	if username == "" && !hasPassword {
		return credentials{}, nil
	}
	if username == "" || !hasPassword || password == "" {
		return credentials{}, issuef(CodeInvalidCredentials, "username and password must be set together")
	}
	return credentials{Username: username, Password: password}, nil
}

func queryValues(u *url.URL) (url.Values, *Issue) {
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return nil, issuef(CodeInvalidURI, "query string is malformed")
	}
	return q, nil
}

func transportFromQuery(q url.Values) (transport, *Issue) {
	kind := strings.ToLower(firstNonEmpty(q.Get("type"), q.Get("net")))
	if kind != "xhttp" && kind != "splithttp" && kind != "split-http" {
		// gRPC share links carry mode=gun or mode=multi; Xray has no such
		// option and the value is ignored instead of rejecting the node.
		if q.Get("mode") != "" && kind != "grpc" {
			return transport{}, issuef(CodeInvalidTransport, `"mode" and "extra" are only supported for "xhttp"`)
		}
		if q.Get("extra") != "" {
			return transport{}, issuef(CodeInvalidTransport, `"extra" is only supported for "xhttp"`)
		}
	}
	tr := transport{}
	switch kind {
	case "", "tcp", "raw":
		headerType := strings.ToLower(strings.TrimSpace(q.Get("headerType")))
		if headerType != "" && headerType != "none" {
			return transport{}, issuef(CodeInvalidTransport, "tcp header obfuscation is not supported")
		}
		if q.Get("host") != "" || q.Get("path") != "" {
			return transport{}, issuef(CodeInvalidTransport, "tcp transport does not support host or path")
		}
		tr.Network = "tcp"
	case "ws":
		tr.Network = "ws"
		tr.Host = q.Get("host")
		tr.Path = q.Get("path")
	case "httpupgrade", "http-upgrade":
		tr.Network = "httpupgrade"
		tr.Host = q.Get("host")
		tr.Path = q.Get("path")
	case "grpc":
		tr.Network = "grpc"
		tr.Host = firstNonEmpty(q.Get("authority"), q.Get("host"))
		tr.ServiceName = firstNonEmpty(q.Get("serviceName"), q.Get("service_name"), q.Get("path"))
	case "xhttp", "splithttp", "split-http":
		tr.Network = "xhttp"
		tr.Host = q.Get("host")
		tr.Path = q.Get("path")
		tr.Mode = strings.ToLower(strings.TrimSpace(q.Get("mode")))
		if tr.Mode == "" {
			tr.Mode = "auto"
		}
		extra, issue := extraFromJSONString(q.Get("extra"))
		if issue != nil {
			return transport{}, issue
		}
		tr.Extra = extra
	default:
		return transport{}, issuef(CodeInvalidTransport, "unsupported transport type %q", kind)
	}
	return tr, nil
}

func transportFromVMess(obj map[string]json.RawMessage) (transport, *Issue) {
	network := strings.ToLower(rawString(obj, "net"))
	host := rawString(obj, "host")
	path := rawString(obj, "path")
	tr := transport{}
	switch network {
	case "", "tcp", "raw":
		tr.Network = "tcp"
	case "ws":
		tr.Network = "ws"
		tr.Host = host
		tr.Path = path
	case "httpupgrade", "http-upgrade":
		tr.Network = "httpupgrade"
		tr.Host = host
		tr.Path = path
	case "grpc":
		tr.Network = "grpc"
		tr.Host = firstNonEmpty(rawString(obj, "authority"), host)
		tr.ServiceName = firstNonEmpty(rawString(obj, "serviceName"), rawString(obj, "service_name"), path)
	case "xhttp", "splithttp", "split-http":
		tr.Network = "xhttp"
		tr.Host = host
		tr.Path = path
		tr.Mode = strings.ToLower(rawString(obj, "mode"))
		if tr.Mode == "" {
			tr.Mode = "auto"
		}
		if raw, ok := obj["extra"]; ok {
			extra, issue := extraFromJSONValue(raw)
			if issue != nil {
				return transport{}, issue
			}
			tr.Extra = extra
		}
	default:
		return transport{}, issuef(CodeInvalidTransport, "unsupported transport type %q", network)
	}
	return tr, nil
}

func tlsFromQuery(q url.Values, defaultMode string) tlsConfig {
	mode := strings.ToLower(strings.TrimSpace(q.Get("security")))
	if mode == "" {
		mode = defaultMode
	}
	if mode == "" {
		mode = "none"
	}
	if mode == "xtls" {
		mode = "tls"
	}
	return tlsConfig{
		Mode:        mode,
		ServerName:  firstNonEmpty(q.Get("sni"), q.Get("peer"), q.Get("servername"), q.Get("serverName"), q.Get("server_name")),
		ALPN:        splitALPNValues(q["alpn"]),
		Fingerprint: firstNonEmpty(q.Get("fp"), q.Get("fingerprint")),
		PublicKey:   firstNonEmpty(q.Get("pbk"), q.Get("public_key"), q.Get("publicKey")),
		ShortID:     firstNonEmpty(q.Get("sid"), q.Get("short_id"), q.Get("shortId")),
		SpiderX:     firstNonEmpty(q.Get("spx"), q.Get("spider_x"), q.Get("spiderX")),
	}
}

func tlsFromVMess(obj map[string]json.RawMessage) tlsConfig {
	mode := strings.ToLower(strings.TrimSpace(rawString(obj, "tls")))
	if mode == "" {
		mode = "none"
	}
	if mode == "xtls" {
		mode = "tls"
	}
	return tlsConfig{
		Mode:        mode,
		ServerName:  firstNonEmpty(rawString(obj, "sni"), rawString(obj, "peer"), rawString(obj, "servername")),
		ALPN:        rawALPN(obj["alpn"]),
		Fingerprint: rawString(obj, "fp"),
		PublicKey:   firstNonEmpty(rawString(obj, "pbk"), rawString(obj, "public_key")),
		ShortID:     firstNonEmpty(rawString(obj, "sid"), rawString(obj, "short_id")),
		SpiderX:     firstNonEmpty(rawString(obj, "spx"), rawString(obj, "spider_x")),
	}
}

func extraFromJSONString(raw string) (json.RawMessage, *Issue) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	return validateExtra([]byte(raw))
}

// extraFromJSONValue accepts either an inline JSON object or a JSON string
// that contains the object; VMess share links use both shapes.
func extraFromJSONValue(raw json.RawMessage) (json.RawMessage, *Issue) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil
	}
	if trimmed[0] == '"' {
		var inner string
		if err := json.Unmarshal(trimmed, &inner); err != nil {
			return nil, issuef(CodeInvalidTransport, `transport "extra" must be a JSON object`)
		}
		return extraFromJSONString(inner)
	}
	return validateExtra(trimmed)
}

func rawString(obj map[string]json.RawMessage, key string) string {
	raw, ok := obj[key]
	if !ok {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	var n json.Number
	if err := json.Unmarshal(raw, &n); err == nil {
		return n.String()
	}
	return ""
}

func rawPort(obj map[string]json.RawMessage, key string) (int, bool) {
	raw, ok := obj[key]
	if !ok {
		return 0, false
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		n, err := strconv.Atoi(strings.TrimSpace(s))
		return n, err == nil
	}
	var n int
	if err := json.Unmarshal(raw, &n); err == nil {
		return n, true
	}
	return 0, false
}

func rawALPN(raw json.RawMessage) []string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	var one string
	if err := json.Unmarshal(trimmed, &one); err == nil {
		return splitALPN(one)
	}
	var many []string
	if err := json.Unmarshal(trimmed, &many); err == nil {
		return normalizeALPN(many)
	}
	return nil
}

func splitALPNValues(values []string) []string {
	var out []string
	for _, value := range values {
		out = append(out, splitALPN(value)...)
	}
	return normalizeALPN(out)
}

func splitALPN(value string) []string {
	var out []string
	for _, part := range strings.Split(value, ",") {
		part = strings.TrimSpace(part)
		if part != "" {
			out = append(out, part)
		}
	}
	return out
}

func normalizeALPN(values []string) []string {
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value != "" {
			if _, ok := seen[value]; !ok {
				seen[value] = struct{}{}
				out = append(out, value)
			}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}
