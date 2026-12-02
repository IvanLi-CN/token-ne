package proxyimport

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"
)

// clashRootKeys are the top-level keys that identify a Clash document. Any
// YAML mapping is not enough: a raw share link whose name contains ": " parses
// as a one-key mapping, and treating that as Clash would lose the whole
// document. The list covers the structural keys Clash and Mihomo emit even
// when the document carries no proxies array.
var clashRootKeys = map[string]struct{}{
	"proxies":                   {},
	"proxy-groups":              {},
	"proxy-providers":           {},
	"rules":                     {},
	"rule-providers":            {},
	"mixed-port":                {},
	"port":                      {},
	"socks-port":                {},
	"redir-port":                {},
	"tproxy-port":               {},
	"allow-lan":                 {},
	"bind-address":              {},
	"mode":                      {},
	"log-level":                 {},
	"external-controller":       {},
	"external-ui":               {},
	"secret":                    {},
	"dns":                       {},
	"tun":                       {},
	"hosts":                     {},
	"profile":                   {},
	"sniffer":                   {},
	"experimental":              {},
	"ipv6":                      {},
	"unified-delay":             {},
	"tcp-concurrent":            {},
	"find-process-mode":         {},
	"global-client-fingerprint": {},
	"geodata-mode":              {},
	"geox-url":                  {},
	"interface-name":            {},
	"routing-mark":              {},
	"keep-alive-interval":       {},
}

// yamlMapping reports whether text is a YAML mapping that carries a Clash
// top-level key. XP's Clash documents are recognized even when proxies is
// spelled later; other YAML mappings fall through to the share-link sniffers.
func yamlMapping(text string) (*yaml.Node, bool) {
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(text), &doc); err != nil {
		return nil, false
	}
	root := yamlRoot(&doc)
	if root == nil || root.Kind != yaml.MappingNode || len(root.Content) == 0 {
		return nil, false
	}
	for i := 0; i+1 < len(root.Content); i += 2 {
		if _, ok := clashRootKeys[root.Content[i].Value]; ok {
			return &doc, true
		}
	}
	return nil, false
}

func yamlRoot(doc *yaml.Node) *yaml.Node {
	if doc == nil {
		return nil
	}
	node := doc
	if node.Kind == yaml.DocumentNode {
		if len(node.Content) == 0 {
			return nil
		}
		node = node.Content[0]
	}
	return node
}

func yamlMapGet(node *yaml.Node, key string) *yaml.Node {
	if node == nil || node.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(node.Content); i += 2 {
		if node.Content[i].Value == key {
			return node.Content[i+1]
		}
	}
	return nil
}

func yamlIsNull(node *yaml.Node) bool {
	return node == nil || (node.Kind == yaml.ScalarNode && node.Tag == "!!null")
}

// parseClash reads only the top-level proxies array. proxy-groups, rules,
// proxy-providers, smux, dialer-proxy and every other key are ignored.
func parseClash(doc *yaml.Node) ([]Node, []Issue) {
	root := yamlRoot(doc)
	proxies := yamlMapGet(root, "proxies")
	if yamlIsNull(proxies) {
		return nil, []Issue{{Code: CodeEmpty, Message: "Clash document has no proxies list"}}
	}
	if proxies.Kind != yaml.SequenceNode {
		return nil, []Issue{{Line: proxies.Line, Code: CodeInvalidContent, Message: `"proxies" must be a list`}}
	}
	if len(proxies.Content) == 0 {
		return nil, []Issue{{Code: CodeEmpty, Message: "Clash document has an empty proxies list"}}
	}
	if len(proxies.Content) > maxEntries {
		return nil, []Issue{{Code: CodeTooMany, Message: fmt.Sprintf("content exceeds %d entries", maxEntries)}}
	}
	nodes := make([]Node, 0, len(proxies.Content))
	var issues []Issue
	for _, item := range proxies.Content {
		line := item.Line
		if item.Kind != yaml.MappingNode {
			issues = append(issues, Issue{Line: line, Code: CodeInvalidContent, Message: "proxy entry is not a mapping"})
			continue
		}
		var raw map[string]any
		if err := item.Decode(&raw); err != nil || raw == nil {
			issues = append(issues, Issue{Line: line, Code: CodeInvalidContent, Message: "proxy entry is not a valid mapping"})
			continue
		}
		node, issue := parseClashEntry(raw)
		if issue != nil {
			if issue.Name == "" {
				name := NormalizeName(scalarString(raw["name"]), "", "", 0)
				if validImportName(name) {
					issue.Name = name
				}
			}
			issue.Line = line
			issues = append(issues, *issue)
			continue
		}
		node.Line = line
		nodes = append(nodes, node)
	}
	return nodes, issues
}

func parseClashEntry(raw map[string]any) (Node, *Issue) {
	kind := strings.ToLower(strings.TrimSpace(scalarString(raw["type"])))
	protocol := ""
	defaultTLS := "none"
	switch kind {
	case "ss", "shadowsocks":
		protocol = "shadowsocks"
	case "socks5", "socks5h":
		protocol = "socks5"
	case "http":
		protocol = "http"
	case "https":
		protocol = "http"
		defaultTLS = "tls"
	case "vmess":
		protocol = "vmess"
	case "vless":
		protocol = "vless"
	case "trojan":
		protocol = "trojan"
		// Trojan is TLS by default; Mihomo entries usually omit "tls" and
		// only carry "sni".
		defaultTLS = "tls"
	default:
		return Node{}, issuef(CodeUnsupportedScheme, "unsupported Clash proxy type %q", kind)
	}
	if protocol == "shadowsocks" {
		if plugin, ok := raw["plugin"]; ok && plugin != nil {
			text, isText := plugin.(string)
			if !isText || strings.TrimSpace(text) != "" {
				return Node{}, issuef(CodeInvalidTransport, "Shadowsocks plugins are not supported")
			}
		}
		if raw["plugin-opts"] != nil {
			opts := mapValue(raw["plugin-opts"])
			if opts == nil || len(opts) > 0 {
				return Node{}, issuef(CodeInvalidTransport, "Shadowsocks plugins are not supported")
			}
		}
	}

	server := scalarString(raw["server"])
	port, ok := intValue(raw["port"])
	if !ok {
		return Node{}, issuef(CodeInvalidPort, "port is required and must be a number")
	}
	tr, issue := clashTransport(raw)
	if issue != nil {
		return Node{}, issue
	}
	tls, tlsIssue := clashTLS(raw, defaultTLS)
	if tlsIssue != nil {
		return Node{}, tlsIssue
	}
	return assemble(protocol, scalarString(raw["name"]), server, port, tr, tls, clashCredentials(protocol, raw))
}

func clashCredentials(protocol string, raw map[string]any) credentials {
	switch protocol {
	case "http", "socks5":
		return credentials{
			Username: scalarString(raw["username"]),
			Password: scalarString(raw["password"]),
		}
	case "shadowsocks":
		return credentials{
			Cipher:   scalarString(raw["cipher"]),
			Password: scalarString(raw["password"]),
		}
	case "vmess":
		return credentials{UUID: scalarString(raw["uuid"])}
	case "vless":
		return credentials{
			UUID: scalarString(raw["uuid"]),
			Flow: scalarString(raw["flow"]),
		}
	case "trojan":
		return credentials{Password: scalarString(raw["password"])}
	default:
		return credentials{}
	}
}

// clashTransport maps Mihomo transport keys onto the canonical transport
// object. xhttp-opts is the Clash spelling of the VLESS XHTTP transport.
func clashTransport(raw map[string]any) (transport, *Issue) {
	network := strings.ToLower(strings.TrimSpace(scalarString(raw["network"])))
	xhttpOpts := mapValue(raw["xhttp-opts"])
	if raw["xhttp-opts"] != nil && xhttpOpts == nil {
		return transport{}, issuef(CodeInvalidTransport, `"xhttp-opts" must be a mapping`)
	}
	switch network {
	case "", "tcp", "raw", "ws", "grpc", "httpupgrade", "http-upgrade", "xhttp", "splithttp", "split-http":
	default:
		return transport{}, issuef(CodeInvalidTransport, "unsupported Clash network %q", network)
	}
	if xhttpOpts != nil && network != "" && network != "xhttp" && network != "splithttp" && network != "split-http" {
		return transport{}, issuef(CodeInvalidTransport, `"xhttp-opts" requires network "xhttp"`)
	}
	if xhttpOpts != nil && network == "" {
		network = "xhttp"
	}
	wsOpts := mapValue(raw["ws-opts"])
	if raw["ws-opts"] != nil && wsOpts == nil {
		return transport{}, issuef(CodeInvalidTransport, `"ws-opts" must be a mapping`)
	}
	if network == "" && boolValue(wsOpts["v2ray-http-upgrade"]) {
		network = "ws"
	}

	tr := transport{}
	switch network {
	case "", "tcp", "raw":
		tr.Network = "tcp"
	case "ws":
		opts := wsOpts
		tr.Network = "ws"
		if boolValue(opts["v2ray-http-upgrade"]) {
			tr.Network = "httpupgrade"
		}
		tr.Host = scalarString(opts["host"])
		tr.Path = scalarString(opts["path"])
		headers, issue := clashHeaders(opts["headers"])
		if issue != nil {
			return transport{}, issue
		}
		if tr.Host == "" {
			tr.Host = takeHeader(headers, "host")
		}
		tr.Headers = headers
	case "httpupgrade", "http-upgrade":
		tr.Network = "httpupgrade"
		opts := wsOpts
		tr.Host = scalarString(opts["host"])
		tr.Path = scalarString(opts["path"])
		headers, issue := clashHeaders(opts["headers"])
		if issue != nil {
			return transport{}, issue
		}
		if tr.Host == "" {
			tr.Host = takeHeader(headers, "host")
		}
		tr.Headers = headers
	case "grpc":
		tr.Network = "grpc"
		opts := mapValue(raw["grpc-opts"])
		if raw["grpc-opts"] != nil && opts == nil {
			return transport{}, issuef(CodeInvalidTransport, `"grpc-opts" must be a mapping`)
		}
		tr.Host = scalarString(opts["authority"])
		tr.ServiceName = firstNonEmpty(
			scalarString(opts["grpc-service-name"]),
			scalarString(opts["service-name"]),
			scalarString(opts["serviceName"]),
		)
	case "xhttp", "splithttp", "split-http":
		tr.Network = "xhttp"
		opts := xhttpOpts
		tr.Host = scalarString(opts["host"])
		tr.Path = scalarString(opts["path"])
		tr.Mode = strings.ToLower(strings.TrimSpace(scalarString(opts["mode"])))
		if tr.Mode == "" {
			tr.Mode = "auto"
		}
		headers, issue := clashHeaders(opts["headers"])
		if issue != nil {
			return transport{}, issue
		}
		if tr.Host == "" {
			tr.Host = takeHeader(headers, "host")
		}
		tr.Headers = headers
		extra, issue := clashExtra(opts["extra"])
		if issue != nil {
			return transport{}, issue
		}
		tr.Extra = extra
	}
	return tr, nil
}

func clashTLS(raw map[string]any, defaultMode string) (tlsConfig, *Issue) {
	mode := defaultMode
	reality := mapValue(raw["reality-opts"])
	if raw["reality-opts"] != nil && reality == nil {
		return tlsConfig{}, issuef(CodeInvalidTLS, `"reality-opts" must be a mapping`)
	}
	tlsValue := scalarString(raw["tls"])
	switch {
	case reality != nil:
		mode = "reality"
	case strings.EqualFold(tlsValue, "reality"):
		mode = "reality"
	case boolValue(raw["tls"]):
		mode = "tls"
	case strings.EqualFold(tlsValue, "tls"):
		mode = "tls"
	}
	cfg := tlsConfig{
		Mode:        mode,
		ServerName:  firstNonEmpty(scalarString(raw["servername"]), scalarString(raw["server-name"]), scalarString(raw["sni"])),
		ALPN:        clashALPN(raw["alpn"]),
		Fingerprint: firstNonEmpty(scalarString(raw["client-fingerprint"]), scalarString(raw["fingerprint"])),
	}
	if reality != nil {
		cfg.PublicKey = firstNonEmpty(scalarString(reality["public-key"]), scalarString(reality["public_key"]))
		cfg.ShortID = firstNonEmpty(scalarString(reality["short-id"]), scalarString(reality["short_id"]))
		cfg.SpiderX = firstNonEmpty(scalarString(reality["spider-x"]), scalarString(reality["spider_x"]))
	}
	return cfg, nil
}

func clashALPN(value any) []string {
	switch v := value.(type) {
	case string:
		return splitALPN(v)
	case []any:
		var out []string
		for _, item := range v {
			out = append(out, splitALPN(scalarString(item))...)
		}
		return normalizeALPN(out)
	}
	return nil
}

func clashHeaders(value any) (map[string]string, *Issue) {
	if value == nil {
		return nil, nil
	}
	raw := mapValue(value)
	if raw == nil {
		return nil, issuef(CodeInvalidTransport, `"headers" must be a mapping`)
	}
	headers := make(map[string]string, len(raw))
	for key, item := range raw {
		text, ok := scalarStringOK(item)
		if !ok {
			return nil, issuef(CodeInvalidTransport, `"headers" values must be strings`)
		}
		headers[key] = text
	}
	if len(headers) == 0 {
		return nil, nil
	}
	return headers, nil
}

func clashExtra(value any) (json.RawMessage, *Issue) {
	if value == nil {
		return nil, nil
	}
	if text, ok := value.(string); ok {
		return extraFromJSONString(text)
	}
	raw := mapValue(value)
	if raw == nil {
		return nil, issuef(CodeInvalidTransport, `"extra" must be a mapping`)
	}
	encoded, err := json.Marshal(normalizeValue(raw))
	if err != nil {
		return nil, issuef(CodeInvalidTransport, `"extra" is not valid JSON`)
	}
	return validateExtra(encoded)
}

func takeHeader(headers map[string]string, name string) string {
	for key, value := range headers {
		if strings.EqualFold(key, name) {
			delete(headers, key)
			return value
		}
	}
	return ""
}

func mapValue(value any) map[string]any {
	switch m := value.(type) {
	case map[string]any:
		return m
	case map[any]any:
		out := make(map[string]any, len(m))
		for key, item := range m {
			out[scalarString(key)] = item
		}
		return out
	}
	return nil
}

func normalizeValue(value any) any {
	switch v := value.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for key, item := range v {
			out[key] = normalizeValue(item)
		}
		return out
	case map[any]any:
		out := make(map[string]any, len(v))
		for key, item := range v {
			out[scalarString(key)] = normalizeValue(item)
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = normalizeValue(item)
		}
		return out
	}
	return value
}

func scalarString(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case bool:
		return strconv.FormatBool(v)
	case int:
		return strconv.Itoa(v)
	case int64:
		return strconv.FormatInt(v, 10)
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	case json.Number:
		return string(v)
	}
	return ""
}

func scalarStringOK(value any) (string, bool) {
	switch value.(type) {
	case nil, string, bool, int, int64, float64, json.Number:
		return scalarString(value), true
	}
	return "", false
}

func intValue(value any) (int, bool) {
	switch v := value.(type) {
	case int:
		return v, true
	case int64:
		return int(v), true
	case float64:
		if v != float64(int(v)) {
			return 0, false
		}
		return int(v), true
	case string:
		parsed, err := strconv.Atoi(strings.TrimSpace(v))
		return parsed, err == nil
	}
	return 0, false
}

func boolValue(value any) bool {
	switch v := value.(type) {
	case bool:
		return v
	case string:
		normalized := strings.ToLower(strings.TrimSpace(v))
		return normalized == "true" || normalized == "tls" || normalized == "1"
	case int:
		return v != 0
	}
	return false
}
