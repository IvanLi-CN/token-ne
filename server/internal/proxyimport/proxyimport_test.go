package proxyimport

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"reflect"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

const (
	testUUID1      = "11111111-1111-1111-1111-111111111111"
	testUUID2      = "22222222-2222-2222-2222-222222222222"
	testRealityKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
)

func decodeObject(t *testing.T, raw json.RawMessage) map[string]any {
	t.Helper()
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil {
		t.Fatalf("decode object %q: %v", string(raw), err)
	}
	return obj
}

func wantObject(t *testing.T, raw json.RawMessage, want map[string]any) {
	t.Helper()
	got := decodeObject(t, raw)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("object mismatch:\n got: %#v\nwant: %#v", got, want)
	}
}

func wantIssue(t *testing.T, issues []Issue, code string) {
	t.Helper()
	if len(issues) != 1 {
		t.Fatalf("issues = %#v, want exactly one %q", issues, code)
	}
	if issues[0].Code != code {
		t.Fatalf("issue code = %q (%s), want %q", issues[0].Code, issues[0].Message, code)
	}
}

func TestParseVLESSXHTTPReality(t *testing.T) {
	extra := `{"xmux":{"max-connections":16,"h-keep-alive-period":30},"noGRPCHeader":true}`
	link := fmt.Sprintf(
		"vless://%s@edge.example.com:443?type=xhttp&security=reality&sni=www.example.com&fp=chrome&pbk=%s&sid=ab12&spx=%%2F&path=%%2Fx&host=cdn.example.com&mode=packet-up&alpn=h2&extra=%s#XP%%20XHTTP",
		testUUID1, testRealityKey, url.QueryEscape(extra),
	)
	nodes, issues := Parse(link)
	if len(issues) != 0 {
		t.Fatalf("issues = %#v", issues)
	}
	if len(nodes) != 1 {
		t.Fatalf("nodes = %d, want 1", len(nodes))
	}
	node := nodes[0]
	if node.Name != "XP XHTTP" || node.Protocol != "vless" || node.Server != "edge.example.com" || node.Port != 443 {
		t.Fatalf("node = %s %s %s:%d", node.Name, node.Protocol, node.Server, node.Port)
	}
	if !node.HasCredentials || node.Line != 1 {
		t.Fatalf("has_credentials = %v line = %d", node.HasCredentials, node.Line)
	}
	wantObject(t, node.Transport, map[string]any{
		"network": "xhttp",
		"host":    "cdn.example.com",
		"path":    "/x",
		"mode":    "packet-up",
		"extra": map[string]any{
			"xmux": map[string]any{
				"maxConnections":   float64(16),
				"hKeepAlivePeriod": float64(30),
			},
			"noGRPCHeader": true,
		},
	})
	wantObject(t, node.TLS, map[string]any{
		"mode":        "reality",
		"server_name": "www.example.com",
		"alpn":        []any{"h2"},
		"fingerprint": "chrome",
		"public_key":  testRealityKey,
		"short_id":    "ab12",
		"spider_x":    "/",
	})
	wantObject(t, node.Credentials, map[string]any{"uuid": testUUID1})
	if got := fmt.Sprintf("%v %#v", node, node); strings.Contains(got, testUUID1) {
		t.Fatalf("node printing leaked the UUID: %s", got)
	}
}

func TestParseVLESSXHTTPAliasAndDefaults(t *testing.T) {
	link := fmt.Sprintf("vless://%s@edge.example.com:8443?net=xhttp&path=%%2Falias&host=a.example.com#Alias", testUUID1)
	nodes, issues := Parse(link)
	if len(issues) != 0 || len(nodes) != 1 {
		t.Fatalf("nodes = %d issues = %#v", len(nodes), issues)
	}
	wantObject(t, nodes[0].Transport, map[string]any{
		"network": "xhttp",
		"host":    "a.example.com",
		"path":    "/alias",
		"mode":    "auto",
	})
	wantObject(t, nodes[0].TLS, map[string]any{"mode": "none"})
}

func TestParseVMessJSON(t *testing.T) {
	payload := fmt.Sprintf(
		`{"v":"2","ps":"VMess WS","add":"vm.example.com","port":"8443","id":"%s","net":"ws","path":"/ws","host":"cdn.example.com","tls":"tls","sni":"vm.example.com","alpn":"h2,http/1.1","fp":"chrome"}`,
		testUUID2,
	)
	content := "vmess://" + base64.RawURLEncoding.EncodeToString([]byte(payload))
	nodes, issues := Parse(content)
	if len(issues) != 0 || len(nodes) != 1 {
		t.Fatalf("nodes = %d issues = %#v", len(nodes), issues)
	}
	node := nodes[0]
	if node.Name != "VMess WS" || node.Protocol != "vmess" || node.Server != "vm.example.com" || node.Port != 8443 {
		t.Fatalf("node = %s %s %s:%d", node.Name, node.Protocol, node.Server, node.Port)
	}
	wantObject(t, node.Transport, map[string]any{
		"network": "ws",
		"host":    "cdn.example.com",
		"path":    "/ws",
	})
	wantObject(t, node.TLS, map[string]any{
		"mode":        "tls",
		"server_name": "vm.example.com",
		"alpn":        []any{"h2", "http/1.1"},
		"fingerprint": "chrome",
	})
	wantObject(t, node.Credentials, map[string]any{"uuid": testUUID2})
}

func TestParseShadowsocks(t *testing.T) {
	sip002 := "ss://" + base64.RawURLEncoding.EncodeToString([]byte("aes-256-gcm:fake-ss-pass")) + "@ss.example.com:8388#SS%20Node"
	legacy := "ss://" + base64.StdEncoding.EncodeToString([]byte("chacha20-ietf-poly1305:legacy-pass@legacy.example.com:8389")) + "#Legacy"

	cases := []struct {
		name     string
		link     string
		reveal   string
		server   string
		port     int
		cipher   string
		password string
	}{
		{"sip002", sip002, "SS Node", "ss.example.com", 8388, "aes-256-gcm", "fake-ss-pass"},
		{"ss2022 literal", "ss://2022-blake3-aes-128-gcm:MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=@ss2022.example.com:8388#SS2022", "SS2022", "ss2022.example.com", 8388, "2022-blake3-aes-128-gcm", "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="},
		{"ss2022 aes-256", "ss://2022-blake3-aes-256-gcm:MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=@ss2022.example.com:8388#SS2022-256", "SS2022-256", "ss2022.example.com", 8388, "2022-blake3-aes-256-gcm", "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="},
		{"ss2022 chacha20", "ss://2022-blake3-chacha20-poly1305:MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=@ss2022.example.com:8388#SS2022-ChaCha", "SS2022-ChaCha", "ss2022.example.com", 8388, "2022-blake3-chacha20-poly1305", "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="},
		{"legacy", legacy, "Legacy", "legacy.example.com", 8389, "chacha20-ietf-poly1305", "legacy-pass"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			nodes, issues := Parse(tc.link)
			if len(issues) != 0 || len(nodes) != 1 {
				t.Fatalf("nodes = %d issues = %#v", len(nodes), issues)
			}
			node := nodes[0]
			if node.Name != tc.reveal || node.Protocol != "shadowsocks" || node.Server != tc.server || node.Port != tc.port {
				t.Fatalf("node = %s %s %s:%d", node.Name, node.Protocol, node.Server, node.Port)
			}
			wantObject(t, node.Transport, map[string]any{"network": "tcp"})
			wantObject(t, node.TLS, map[string]any{"mode": "none"})
			wantObject(t, node.Credentials, map[string]any{"cipher": tc.cipher, "password": tc.password})
		})
	}
}

func TestSS2022RejectsInvalidPSK(t *testing.T) {
	_, issues := Parse("ss://2022-blake3-aes-128-gcm:ZmFrZS1wYXNz@ss2022.example.com:8388#bad")
	wantIssue(t, issues, CodeInvalidCredentials)
}

func TestParseHTTPAndSOCKS(t *testing.T) {
	cases := []struct {
		name     string
		link     string
		protocol string
		port     int
		tls      map[string]any
		creds    map[string]any
	}{
		{
			name: "http", link: "http://user:fake-pass@proxy.example.com:8080#HTTP%20Proxy",
			protocol: "http", port: 8080, tls: map[string]any{"mode": "none"},
			creds: map[string]any{"username": "user", "password": "fake-pass"},
		},
		{
			name: "https default port", link: "https://user:fake-pass@proxy.example.com#HTTPS%20Proxy",
			protocol: "http", port: 443, tls: map[string]any{"mode": "tls"},
			creds: map[string]any{"username": "user", "password": "fake-pass"},
		},
		{
			name: "http without auth", link: "http://proxy.example.com:8080#NoAuth",
			protocol: "http", port: 8080, tls: map[string]any{"mode": "none"},
			creds: map[string]any{},
		},
		{
			name: "socks5h", link: "socks5h://user:fake-pass@socks.example.com:1080#SOCKS",
			protocol: "socks5", port: 1080, tls: map[string]any{"mode": "none"},
			creds: map[string]any{"username": "user", "password": "fake-pass"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			nodes, issues := Parse(tc.link)
			if len(issues) != 0 || len(nodes) != 1 {
				t.Fatalf("nodes = %d issues = %#v", len(nodes), issues)
			}
			node := nodes[0]
			if node.Protocol != tc.protocol || node.Port != tc.port {
				t.Fatalf("protocol = %s port = %d", node.Protocol, node.Port)
			}
			wantObject(t, node.TLS, tc.tls)
			wantObject(t, node.Credentials, tc.creds)
			if node.HasCredentials != (len(tc.creds) > 0) {
				t.Fatalf("has_credentials = %v, want %v", node.HasCredentials, len(tc.creds) > 0)
			}
		})
	}
}

func TestParseMalformed(t *testing.T) {
	cases := []struct {
		name    string
		content string
		code    string
	}{
		{"empty", "", CodeEmpty},
		{"whitespace", " \n\t\n ", CodeEmpty},
		{"unrecognized", "this is not a subscription", CodeInvalidContent},
		{"invalid base64", "%%%%", CodeInvalidContent},
		{"missing port", fmt.Sprintf("vless://%s@a.example.com#P", testUUID1), CodeInvalidPort},
		{"port out of range", fmt.Sprintf("vless://%s@a.example.com:70000#P", testUUID1), CodeInvalidPort},
		{"bad uuid", "vless://not-a-uuid@a.example.com:443?security=tls&sni=a#U", CodeInvalidCredentials},
		{"unsupported scheme", "hysteria2://fake@a.example.com:443#H", CodeUnsupportedScheme},
		{"unsupported cipher", "ss://rc4-md5:fake-pass@ss.example.com:8388#BadCipher", CodeInvalidCredentials},
		{"http username without password", "http://user@a.example.com:8080#H", CodeInvalidCredentials},
		{"xhttp on trojan", "trojan://fake-pass@a.example.com:443?type=xhttp&security=tls&sni=a#T", CodeInvalidTransport},
		{"flow with xhttp", fmt.Sprintf("vless://%s@a.example.com:443?type=xhttp&security=tls&sni=a&flow=xtls-rprx-vision#X", testUUID1), CodeInvalidTransport},
		{"reality alpn on tcp", fmt.Sprintf("vless://%s@a.example.com:443?type=tcp&security=reality&sni=a&pbk=%s&alpn=h2#R", testUUID1, testRealityKey), CodeInvalidTLS},
		{"double encoded extra", fmt.Sprintf("vless://%s@a.example.com:443?type=xhttp&extra=%s#E", testUUID1, url.QueryEscape("%7B%22xmux%22%3A%7B%7D%7D")), CodeInvalidTransport},
		{"unknown extra key", fmt.Sprintf("vless://%s@a.example.com:443?type=xhttp&extra=%s#E", testUUID1, url.QueryEscape(`{"bogus":true}`)), CodeInvalidTransport},
		{"unknown xmux key", fmt.Sprintf("vless://%s@a.example.com:443?type=xhttp&extra=%s#E", testUUID1, url.QueryEscape(`{"xmux":{"bogus":1}}`)), CodeInvalidTransport},
		{"unknown transport", fmt.Sprintf("vless://%s@a.example.com:443?type=quic&security=tls&sni=a#Q", testUUID1), CodeInvalidTransport},
		{"tcp header obfs", fmt.Sprintf("vless://%s@a.example.com:443?type=tcp&headerType=http&host=cdn.example.com&path=/x#T", testUUID1), CodeInvalidTransport},
		{"empty flow with xhttp mode", fmt.Sprintf("vless://%s@a.example.com:443?type=xhttp&mode=ladder#M", testUUID1), CodeInvalidTransport},
		{"xhttp GET outside packet-up", fmt.Sprintf("vless://%s@a.example.com:443?type=xhttp&mode=stream-one&extra=%s#G", testUUID1, url.QueryEscape(`{"uplinkHTTPMethod":"GET"}`)), CodeInvalidTransport},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			nodes, issues := Parse(tc.content)
			if len(nodes) != 0 {
				t.Fatalf("nodes = %d, want 0", len(nodes))
			}
			wantIssue(t, issues, tc.code)
		})
	}
}

func TestParseRawLineErrorsAndDuplicates(t *testing.T) {
	content := fmt.Sprintf("vless://%s@a.example.com:443?security=tls&sni=a#OK\nnot a link", testUUID1)
	nodes, issues := Parse(content)
	if len(nodes) != 1 || nodes[0].Name != "OK" || nodes[0].Line != 1 {
		t.Fatalf("nodes = %#v", nodes)
	}
	if len(issues) != 1 || issues[0].Code != CodeInvalidURI || issues[0].Line != 2 {
		t.Fatalf("issues = %#v", issues)
	}

	duplicated := fmt.Sprintf(
		"vless://%s@a.example.com:443?security=tls&sni=a#Same\nvless://%s@b.example.com:443?security=tls&sni=b#Same",
		testUUID1, testUUID2,
	)
	nodes, issues = Parse(duplicated)
	if len(nodes) != 0 {
		t.Fatalf("duplicate names produced nodes: %#v", nodes)
	}
	if len(issues) != 2 {
		t.Fatalf("issues = %#v, want 2 duplicate_name", issues)
	}
	for i, issue := range issues {
		if issue.Code != CodeDuplicateName || issue.Line != i+1 || issue.Name != "Same" {
			t.Fatalf("issue[%d] = %#v", i, issue)
		}
	}
}

func TestSubscriptionIdentityKeepsDifferentNames(t *testing.T) {
	content := fmt.Sprintf(
		"vless://%s@a.example.com:443?security=tls&sni=a#One\nvless://%s@a.example.com:443?security=tls&sni=a#Two",
		testUUID1, testUUID1,
	)
	_, manualNodes, _ := ParseFormat(content)
	if len(manualNodes) != 1 {
		t.Fatalf("manual identity kept %d nodes, want 1", len(manualNodes))
	}
	_, subscriptionNodes, subscriptionIssues := ParseFormatSubscription(content)
	if len(subscriptionNodes) != 2 || len(subscriptionIssues) != 0 {
		t.Fatalf("subscription identity nodes=%d issues=%#v, want 2/0", len(subscriptionNodes), subscriptionIssues)
	}
}

func TestParseBase64(t *testing.T) {
	raw := fmt.Sprintf(
		"vless://%s@a.example.com:443?security=tls&sni=a#One\ntrojan://fake-pass@b.example.com:443?security=tls&sni=b#Two",
		testUUID1,
	)
	for name, encoded := range map[string]string{
		"standard padded":   base64.StdEncoding.EncodeToString([]byte(raw)),
		"url-safe unpadded": base64.RawURLEncoding.EncodeToString([]byte(raw)),
	} {
		t.Run(name, func(t *testing.T) {
			format, nodes, issues := ParseFormat(encoded)
			if format != FormatBase64 {
				t.Fatalf("format = %q, want %q", format, FormatBase64)
			}
			if len(issues) != 0 || len(nodes) != 2 {
				t.Fatalf("nodes = %d issues = %#v", len(nodes), issues)
			}
			if nodes[0].Name != "One" || nodes[0].Line != 1 || nodes[1].Name != "Two" || nodes[1].Line != 2 {
				t.Fatalf("nodes = %#v", nodes)
			}
		})
	}

	format, nodes, issues := ParseFormat("vless://" + testUUID1 + "@a.example.com:443?security=tls&sni=a#Raw")
	if format != FormatRaw || len(nodes) != 1 || len(issues) != 0 {
		t.Fatalf("format = %q nodes = %d issues = %#v", format, len(nodes), issues)
	}
}

func TestParseClash(t *testing.T) {
	content := `mixed-port: 7890
proxies:
  - name: "XP XHTTP"
    type: vless
    server: edge.example.com
    port: 443
    uuid: ` + testUUID1 + `
    network: xhttp
    tls: true
    servername: www.example.com
    client-fingerprint: chrome
    dialer-proxy: DIRECT
    xhttp-opts:
      path: /xp
      host: cdn.example.com
      mode: stream-up
      extra:
        xmux:
          max-connections: 16
          h-keep-alive-period: 30
    smux:
      enabled: true
  - name: "SS2022"
    type: ss
    server: ss.example.com
    port: 8388
    cipher: 2022-blake3-aes-128-gcm
    password: MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=
    udp: true
    smux:
      enabled: true
      protocol: h2mux
  - name: "VMess WS"
    type: vmess
    server: vm.example.com
    port: 443
    uuid: ` + testUUID2 + `
    alterId: 0
    cipher: auto
    network: ws
    ws-opts:
      path: /ws
      headers:
        Host: cdn.example.com
    tls: true
    servername: vm.example.com
    alpn: [h2, http/1.1]
  - name: "Trojan"
    type: trojan
    server: tr.example.com
    port: 443
    password: fake-trojan-pass
    sni: tr.example.com
    network: tcp
    reality-opts:
      public-key: ` + testRealityKey + `
      short-id: ab12
proxy-groups:
  - name: auto
    type: url-test
    proxies: [XP XHTTP]
rules:
  - MATCH,auto
`
	format, nodes, issues := ParseFormat(content)
	if format != FormatClash {
		t.Fatalf("format = %q, want %q", format, FormatClash)
	}
	if len(issues) != 0 {
		t.Fatalf("issues = %#v", issues)
	}
	if len(nodes) != 4 {
		t.Fatalf("nodes = %d, want 4", len(nodes))
	}
	for i, node := range nodes {
		if node.Line <= 0 {
			t.Fatalf("node[%d] has no source line", i)
		}
	}

	xhttp := nodes[0]
	if xhttp.Name != "XP XHTTP" || xhttp.Protocol != "vless" {
		t.Fatalf("xhttp node = %#v", xhttp)
	}
	wantObject(t, xhttp.Transport, map[string]any{
		"network": "xhttp",
		"host":    "cdn.example.com",
		"path":    "/xp",
		"mode":    "stream-up",
		"extra": map[string]any{
			"xmux": map[string]any{
				"maxConnections":   float64(16),
				"hKeepAlivePeriod": float64(30),
			},
		},
	})
	wantObject(t, xhttp.TLS, map[string]any{
		"mode":        "tls",
		"server_name": "www.example.com",
		"fingerprint": "chrome",
	})

	ss2022 := nodes[1]
	wantObject(t, ss2022.Transport, map[string]any{"network": "tcp"})
	wantObject(t, ss2022.Credentials, map[string]any{
		"cipher":   "2022-blake3-aes-128-gcm",
		"password": "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
	})
	rendered := string(ss2022.Transport) + string(ss2022.TLS) + string(ss2022.Credentials)
	if strings.Contains(strings.ToLower(rendered), "smux") {
		t.Fatalf("smux leaked into the normalized node: %s", rendered)
	}

	vmess := nodes[2]
	wantObject(t, vmess.Transport, map[string]any{
		"network": "ws",
		"host":    "cdn.example.com",
		"path":    "/ws",
	})
	wantObject(t, vmess.TLS, map[string]any{
		"mode":        "tls",
		"server_name": "vm.example.com",
		"alpn":        []any{"h2", "http/1.1"},
	})

	trojan := nodes[3]
	wantObject(t, trojan.TLS, map[string]any{
		"mode":        "reality",
		"server_name": "tr.example.com",
		"public_key":  testRealityKey,
		"short_id":    "ab12",
	})
	wantObject(t, trojan.Credentials, map[string]any{"password": "fake-trojan-pass"})
}

func TestParseClashHTTPUpgradeHeaders(t *testing.T) {
	content := "proxies:\n" +
		"  - name: up\n    type: vless\n    server: a.example.com\n    port: 443\n    uuid: " + testUUID1 + "\n" +
		"    network: httpupgrade\n    ws-opts:\n      path: /up\n      headers:\n        X-Test: marker\n"
	nodes, issues := Parse(content)
	if len(nodes) != 1 || len(issues) != 0 {
		t.Fatalf("nodes=%d issues=%#v", len(nodes), issues)
	}
	if !strings.Contains(string(nodes[0].Transport), "X-Test") {
		t.Fatalf("httpupgrade headers dropped: %s", nodes[0].Transport)
	}
}

func TestParseClashRejections(t *testing.T) {
	cases := []struct {
		name    string
		content string
		code    string
	}{
		{"empty list", "proxies: []\n", CodeEmpty},
		{"missing list", "proxy-groups:\n  - name: auto\n", CodeEmpty},
		{"proxies not a list", "proxies: nope\n", CodeInvalidContent},
		{"invalid yaml", "proxies: [\n", CodeInvalidContent},
		{
			"non-vless xhttp",
			"proxies:\n  - name: v\n    type: vmess\n    server: a.example.com\n    port: 443\n    uuid: " + testUUID1 + "\n    network: xhttp\n    xhttp-opts:\n      path: /x\n",
			CodeInvalidTransport,
		},
		{
			"unknown xhttp extra",
			"proxies:\n  - name: v\n    type: vless\n    server: a.example.com\n    port: 443\n    uuid: " + testUUID1 + "\n    network: xhttp\n    xhttp-opts:\n      extra:\n        bogus: true\n",
			CodeInvalidTransport,
		},
		{
			"xhttp-opts with ws network",
			"proxies:\n  - name: v\n    type: vless\n    server: a.example.com\n    port: 443\n    uuid: " + testUUID1 + "\n    network: ws\n    xhttp-opts:\n      path: /x\n",
			CodeInvalidTransport,
		},
		{
			"xhttp-opts not a mapping",
			"proxies:\n  - name: v\n    type: vless\n    server: a.example.com\n    port: 443\n    uuid: " + testUUID1 + "\n    network: xhttp\n    xhttp-opts: /x\n",
			CodeInvalidTransport,
		},
		{
			"ws-opts not a mapping",
			"proxies:\n  - name: v\n    type: vless\n    server: a.example.com\n    port: 443\n    uuid: " + testUUID1 + "\n    network: ws\n    ws-opts: nope\n",
			CodeInvalidTransport,
		},
		{
			"grpc-opts not a mapping",
			"proxies:\n  - name: v\n    type: vless\n    server: a.example.com\n    port: 443\n    uuid: " + testUUID1 + "\n    network: grpc\n    grpc-opts: nope\n",
			CodeInvalidTransport,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			nodes, issues := Parse(tc.content)
			if len(nodes) != 0 {
				t.Fatalf("nodes = %d, want 0", len(nodes))
			}
			wantIssue(t, issues, tc.code)
		})
	}

	content := "proxies:\n" +
		"  - name: good\n    type: trojan\n    server: a.example.com\n    port: 443\n    password: fake-pass\n    sni: a.example.com\n" +
		"  - name: hysteria\n    type: hysteria2\n    server: b.example.com\n    port: 443\n    password: fake-pass\n"
	nodes, issues := Parse(content)
	if len(nodes) != 1 || nodes[0].Name != "good" {
		t.Fatalf("nodes = %#v", nodes)
	}
	if len(issues) != 1 || issues[0].Code != CodeUnsupportedScheme {
		t.Fatalf("issues = %#v", issues)
	}

	duplicated := "proxies:\n" +
		"  - name: same\n    type: trojan\n    server: a.example.com\n    port: 443\n    password: fake-pass\n    sni: a.example.com\n" +
		"  - name: same\n    type: trojan\n    server: b.example.com\n    port: 443\n    password: fake-pass\n    sni: b.example.com\n"
	nodes, issues = Parse(duplicated)
	if len(nodes) != 0 || len(issues) != 2 {
		t.Fatalf("nodes = %d issues = %#v", len(nodes), issues)
	}
	for _, issue := range issues {
		if issue.Code != CodeDuplicateName {
			t.Fatalf("issue = %#v", issue)
		}
	}
}

func TestClashInfersXHTTPFromOptions(t *testing.T) {
	content := "proxies:\n" +
		"  - name: inferred\n    type: vless\n    server: a.example.com\n    port: 443\n    uuid: " + testUUID1 + "\n" +
		"    xhttp-opts:\n      path: /x\n      extra:\n        xmux:\n          max-connections: 4\n"
	nodes, issues := Parse(content)
	if len(issues) != 0 || len(nodes) != 1 {
		t.Fatalf("nodes = %d issues = %#v", len(nodes), issues)
	}
	wantObject(t, nodes[0].Transport, map[string]any{
		"network": "xhttp",
		"path":    "/x",
		"mode":    "auto",
		"extra": map[string]any{
			"xmux": map[string]any{"maxConnections": float64(4)},
		},
	})
}

func TestTrojanDefaultsToTLS(t *testing.T) {
	nodes, issues := Parse("trojan://fake-pass@tr.example.com:443#Trojan")
	if len(issues) != 0 || len(nodes) != 1 {
		t.Fatalf("nodes = %d issues = %#v", len(nodes), issues)
	}
	wantObject(t, nodes[0].TLS, map[string]any{"mode": "tls"})
}

func TestIssuesAndNodesRedactCredentials(t *testing.T) {
	ss := "ss://" + base64.RawURLEncoding.EncodeToString([]byte("aes-256-gcm:VERY-SECRET-PASS")) + "@ss.example.com:8388#SS"
	vmess := "vmess://" + base64.RawURLEncoding.EncodeToString([]byte("not a json object"))
	content := ss + "\n" + vmess + "\nvless://SECRET-UUID-STRING@a.example.com:443?security=tls&sni=a#Bad"

	nodes, issues := Parse(content)
	if len(nodes) != 1 {
		t.Fatalf("nodes = %d, want 1", len(nodes))
	}
	node := nodes[0]
	rendered := fmt.Sprintf("%v %#v %s", node, node, node.String())
	for _, secret := range []string{"VERY-SECRET-PASS", testUUID1, "ss://", "vmess://"} {
		if strings.Contains(rendered, secret) {
			t.Fatalf("node rendering leaked %q: %s", secret, rendered)
		}
	}
	if !strings.Contains(rendered, "credentials=redacted") {
		t.Fatalf("node rendering is not marked redacted: %s", rendered)
	}

	if len(issues) != 2 {
		t.Fatalf("issues = %#v", issues)
	}
	for _, issue := range issues {
		encoded, err := json.Marshal(issue)
		if err != nil {
			t.Fatalf("marshal issue: %v", err)
		}
		text := string(encoded) + issue.Message + issue.Name
		for _, secret := range []string{"VERY-SECRET-PASS", "SECRET-UUID-STRING", "ss://", "vmess://", "vless://"} {
			if strings.Contains(text, secret) {
				t.Fatalf("issue leaked %q: %s", secret, text)
			}
		}
	}
}

func TestDeduplicate(t *testing.T) {
	content := fmt.Sprintf("vless://%s@a.example.com:443?security=tls&sni=a#One", testUUID1)
	nodes, issues := Parse(content)
	if len(issues) != 0 || len(nodes) != 1 {
		t.Fatalf("nodes = %d issues = %#v", len(nodes), issues)
	}
	kept, dupIssues := Deduplicate(append(append([]Node{}, nodes...), nodes[0]))
	if len(kept) != 1 || len(dupIssues) != 1 {
		t.Fatalf("kept = %d issues = %#v", len(kept), dupIssues)
	}
	if dupIssues[0].Code != CodeDuplicate || dupIssues[0].Name != "One" {
		t.Fatalf("issue = %#v", dupIssues[0])
	}

	rotated := nodes[0]
	rotated.Credentials = json.RawMessage(`{"uuid":"` + testUUID2 + `"}`)
	if Identity(nodes[0]) == Identity(rotated) {
		t.Fatal("rotated credentials must produce a different identity")
	}
	kept, dupIssues = Deduplicate([]Node{nodes[0], rotated})
	if len(kept) != 2 || len(dupIssues) != 0 {
		t.Fatalf("kept = %d issues = %#v", len(kept), dupIssues)
	}
}

func TestNormalizeName(t *testing.T) {
	if got := NormalizeName("  XP   Node  ", "vless", "a.example.com", 443); got != "XP Node" {
		t.Fatalf("normalized name = %q", got)
	}
	if got := NormalizeName("", "vless", "::1", 443); got != "vless://[::1]:443" {
		t.Fatalf("fallback name = %q", got)
	}
}

func xhttpExtraLink(mode, extra string) string {
	return fmt.Sprintf("vless://%s@a.example.com:443?type=xhttp&mode=%s&extra=%s#X", testUUID1, mode, url.QueryEscape(extra))
}

// TestParseXHTTPExtraMatchesRendererRules pins the import parser to the
// semantic checks conf.SplitHTTPConfig.Build applies after decoding.
func TestParseXHTTPExtraMatchesRendererRules(t *testing.T) {
	cases := []struct {
		name  string
		mode  string
		extra string
		code  string
	}{
		{"GET in packet-up", "packet-up", `{"uplinkHTTPMethod":"GET"}`, ""},
		{"GET outside packet-up", "stream-one", `{"uplinkHTTPMethod":"GET"}`, CodeInvalidTransport},
		{"uplink cookie in packet-up", "packet-up", `{"uplinkDataPlacement":"cookie"}`, ""},
		{"uplink cookie outside packet-up", "auto", `{"uplinkDataPlacement":"cookie"}`, CodeInvalidTransport},
		{"padding enums", "auto", `{"xPaddingPlacement":"header","xPaddingMethod":"tokenish"}`, ""},
		{"bad padding placement", "auto", `{"xPaddingPlacement":"body"}`, CodeInvalidTransport},
		{"bad padding method", "auto", `{"xPaddingMethod":"rot13"}`, CodeInvalidTransport},
		{"padding bytes enabled", "auto", `{"xPaddingBytes":"100-200"}`, ""},
		{"padding bytes disabled", "auto", `{"xPaddingBytes":"0-100"}`, CodeInvalidTransport},
		{"xmux single dimension", "auto", `{"xmux":{"maxConnections":4}}`, ""},
		{"xmux mutual exclusion", "auto", `{"xmux":{"maxConnections":4,"maxConcurrency":8}}`, CodeInvalidTransport},
		{"negative header limit", "auto", `{"serverMaxHeaderBytes":-1}`, CodeInvalidTransport},
		{"session placements", "auto", `{"sessionPlacement":"cookie","seqPlacement":"header"}`, ""},
		{"bad session placement", "auto", `{"sessionPlacement":"body"}`, CodeInvalidTransport},
		{"bad seq placement", "auto", `{"seqPlacement":"body"}`, CodeInvalidTransport},
		{"bad range", "auto", `{"uplinkChunkSize":"many"}`, CodeInvalidTransport},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			nodes, issues := Parse(xhttpExtraLink(tc.mode, tc.extra))
			if tc.code == "" {
				if len(issues) != 0 || len(nodes) != 1 {
					t.Fatalf("nodes = %d issues = %#v", len(nodes), issues)
				}
				return
			}
			if len(nodes) != 0 {
				t.Fatalf("nodes = %d, want 0", len(nodes))
			}
			wantIssue(t, issues, tc.code)
		})
	}
}

func TestParseEnforcesProfileLimits(t *testing.T) {
	longName := strings.Repeat("n", 129)
	nodes, issues := Parse(fmt.Sprintf("vless://%s@a.example.com:443?security=tls&sni=a#%s", testUUID1, longName))
	if len(nodes) != 0 {
		t.Fatalf("nodes = %d, want 0", len(nodes))
	}
	wantIssue(t, issues, CodeInvalidName)
	if issues[0].Name != "" {
		t.Fatalf("an over-limit name was echoed into the issue: %q", issues[0].Name)
	}

	if nodes, issues = Parse(fmt.Sprintf("vless://%s@a.example.com:443?security=tls&sni=a#%s", testUUID1, strings.Repeat("n", 128))); len(issues) != 0 || len(nodes) != 1 {
		t.Fatalf("128-rune name: nodes = %d issues = %#v", len(nodes), issues)
	}

	if nodes, issues = Parse(fmt.Sprintf("vless://%s@a.example.com:443?security=tls&sni=a#bad%%00name", testUUID1)); len(nodes) != 0 {
		t.Fatalf("control-character name produced %d nodes", len(nodes))
	} else {
		wantIssue(t, issues, CodeInvalidName)
	}

	if nodes, issues = Parse(fmt.Sprintf("vless://%s@a.example.com:443?security=tls&sni=a#bad%%FFname", testUUID1)); len(nodes) != 0 {
		t.Fatalf("non-UTF-8 name produced %d nodes", len(nodes))
	} else {
		wantIssue(t, issues, CodeInvalidName)
	}

	longServer := strings.Repeat("a", 256)
	if nodes, issues = Parse(fmt.Sprintf("vless://%s@%s:443?security=tls&sni=a#S", testUUID1, longServer)); len(nodes) != 0 {
		t.Fatalf("over-limit server produced %d nodes", len(nodes))
	} else {
		wantIssue(t, issues, CodeInvalidServer)
	}
}

func TestParseBoundsEntries(t *testing.T) {
	content := strings.Repeat("x://y\n", maxEntries+1)
	nodes, issues := Parse(content)
	if len(nodes) != 0 {
		t.Fatalf("nodes = %d, want 0", len(nodes))
	}
	wantIssue(t, issues, CodeTooMany)
}

func TestRawLinksWithColonInNameStayRaw(t *testing.T) {
	content := fmt.Sprintf(
		"vless://%s@a.example.com:443?security=tls&sni=a#Tokyo: Edge\nvless://%s@b.example.com:443?security=tls&sni=b#Osaka: Edge",
		testUUID1, testUUID2,
	)
	// The fixture must be a parseable YAML mapping, otherwise the old sniffing
	// bug would not reproduce.
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(content), &doc); err != nil {
		t.Fatalf("fixture is not YAML-parseable: %v", err)
	}
	if root := yamlRoot(&doc); root == nil || root.Kind != yaml.MappingNode {
		t.Fatalf("fixture is not a YAML mapping: %#v", root)
	}

	format, nodes, issues := ParseFormat(content)
	if format != FormatRaw {
		t.Fatalf("format = %q, want %q", format, FormatRaw)
	}
	if len(issues) != 0 || len(nodes) != 2 {
		t.Fatalf("nodes = %d issues = %#v", len(nodes), issues)
	}
	if nodes[0].Name != "Tokyo: Edge" || nodes[1].Name != "Osaka: Edge" {
		t.Fatalf("names = %q, %q", nodes[0].Name, nodes[1].Name)
	}
}

func TestParseGRPCModeIsIgnored(t *testing.T) {
	for _, mode := range []string{"gun", "multi"} {
		link := fmt.Sprintf("vless://%s@a.example.com:443?type=grpc&serviceName=svc&security=tls&sni=a&mode=%s#G", testUUID1, mode)
		nodes, issues := Parse(link)
		if len(issues) != 0 || len(nodes) != 1 {
			t.Fatalf("mode=%s: nodes = %d issues = %#v", mode, len(nodes), issues)
		}
		wantObject(t, nodes[0].Transport, map[string]any{"network": "grpc", "service_name": "svc"})
	}
	if _, issues := Parse(fmt.Sprintf("vless://%s@a.example.com:443?type=tcp&mode=gun#T", testUUID1)); len(issues) != 1 || issues[0].Code != CodeInvalidTransport {
		t.Fatalf("mode on tcp: issues = %#v", issues)
	}
}

func TestLegacyShadowsocksBase64TrailingSlash(t *testing.T) {
	payload := "aes-256-gcm:fake-pas@legacy.example.com:8388?"
	encoded := base64.StdEncoding.EncodeToString([]byte(payload))
	if !strings.HasSuffix(encoded, "/") {
		t.Fatalf("fixture does not end with a Base64 slash: %q", encoded)
	}
	nodes, issues := Parse("ss://" + encoded)
	if len(nodes) != 0 {
		t.Fatalf("the payload was trimmed before decoding and accepted: %#v", nodes)
	}
	wantIssue(t, issues, CodeInvalidPort)
}

func TestIdentityNormalizesDefaults(t *testing.T) {
	base := Node{Protocol: "http", Server: "proxy.example.com", Port: 8080}
	want := Identity(base)
	variants := []Node{
		base,
		{Protocol: "http", Server: "proxy.example.com", Port: 8080, Transport: json.RawMessage(`{}`), TLS: json.RawMessage(`{}`)},
		{Protocol: "http", Server: "proxy.example.com", Port: 8080, Transport: json.RawMessage(`{"network":"tcp"}`), TLS: json.RawMessage(`{"mode":"none"}`), Credentials: json.RawMessage(`{}`)},
		{Protocol: "http", Server: "proxy.example.com", Port: 8080, HasCredentials: true, Credentials: json.RawMessage(`{}`)},
		{Protocol: "http", Server: "proxy.example.com", Port: 8080, Transport: json.RawMessage(`{"network":"TCP","host":""}`), TLS: json.RawMessage(`{"mode":"none"}`)},
	}
	for i, variant := range variants {
		if got := Identity(variant); got != want {
			t.Fatalf("variant %d identity = %s, want %s", i, got, want)
		}
	}

	// A parsed no-auth node and a manually created one must collide.
	parsed, issues := Parse("http://proxy.example.com:8080#NoAuth")
	if len(issues) != 0 || len(parsed) != 1 {
		t.Fatalf("nodes = %d issues = %#v", len(parsed), issues)
	}
	manual := Node{Protocol: parsed[0].Protocol, Server: parsed[0].Server, Port: parsed[0].Port, Transport: json.RawMessage(`{}`), TLS: json.RawMessage(`{}`)}
	if Identity(parsed[0]) != Identity(manual) {
		t.Fatalf("imported identity %s != manual identity %s", Identity(parsed[0]), Identity(manual))
	}
	kept, duplicates := Deduplicate([]Node{parsed[0], manual})
	if len(kept) != 1 || len(duplicates) != 1 || duplicates[0].Code != CodeDuplicate {
		t.Fatalf("kept = %d duplicates = %#v", len(kept), duplicates)
	}

	xhttpBase := Node{Protocol: "vless", Server: "a.example.com", Port: 443, HasCredentials: true,
		Credentials: json.RawMessage(`{"uuid":"` + testUUID1 + `"}`)}
	xhttpDefault := xhttpBase
	xhttpDefault.Transport = json.RawMessage(`{"network":"xhttp"}`)
	xhttpDefault.TLS = json.RawMessage(`{"mode":"none"}`)
	xhttpExplicit := xhttpBase
	xhttpExplicit.Transport = json.RawMessage(`{"network":"xhttp","mode":"auto","extra":{}}`)
	xhttpExplicit.TLS = json.RawMessage(`{"mode":"none"}`)
	if Identity(xhttpDefault) != Identity(xhttpExplicit) {
		t.Fatalf("xhttp defaults differ: %s vs %s", Identity(xhttpDefault), Identity(xhttpExplicit))
	}

	withCredentials := xhttpBase
	withCredentials.Transport = xhttpDefault.Transport
	withCredentials.TLS = xhttpDefault.TLS
	noCredentials := withCredentials
	noCredentials.HasCredentials = false
	if Identity(withCredentials) == Identity(noCredentials) {
		t.Fatal("credentials must be part of the identity")
	}
}
