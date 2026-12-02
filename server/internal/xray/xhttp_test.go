package xray

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	proxyman "github.com/xtls/xray-core/app/proxyman"
	"github.com/xtls/xray-core/transport/internet"
	"github.com/xtls/xray-core/transport/internet/splithttp"
	"google.golang.org/protobuf/proto"
)

const testVLESSID = "11111111-1111-4111-8111-111111111111"

// testRealityKey is a syntactically valid 32-byte REALITY public key.
var testRealityKey = base64.RawURLEncoding.EncodeToString(make([]byte, 32))

func vlessCredentials() Credentials { return Credentials{UUID: testVLESSID} }

// xhttpDesired builds a VLESS profile whose transport and TLS options are the
// raw JSON the control plane stores.
func xhttpDesired(transport, tls string, credentials Credentials) Desired {
	return Desired{
		Profile: Profile{
			ID:          testProfileID,
			Protocol:    ProtocolVLESS,
			Server:      "proxy.example.test",
			Port:        443,
			Transport:   []byte(transport),
			TLS:         []byte(tls),
			InboundPort: 15001,
			Enabled:     true,
		},
		Credentials: credentials,
	}
}

// renderedStream returns the Xray StreamConfig after Render built the outbound
// through infra/conf, so assertions run on Xray's own decoded structures.
func renderedStream(t *testing.T, d Desired) *internet.StreamConfig {
	t.Helper()
	objects, err := Render(d)
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	sender := &proxyman.SenderConfig{}
	if err := proto.Unmarshal(objects.Outbound.GetSenderSettings().GetValue(), sender); err != nil {
		t.Fatalf("decode sender settings: %v", err)
	}
	stream := sender.GetStreamSettings()
	if stream == nil {
		t.Fatal("outbound has no stream settings")
	}
	return stream
}

// renderedSplitHTTP returns the built splithttp.Config of an XHTTP outbound.
func renderedSplitHTTP(t *testing.T, d Desired) *splithttp.Config {
	t.Helper()
	stream := renderedStream(t, d)
	if got := stream.GetProtocolName(); got != "splithttp" {
		t.Fatalf("stream protocol = %q, want %q", got, "splithttp")
	}
	for _, tc := range stream.GetTransportSettings() {
		if tc.GetProtocolName() != "splithttp" {
			continue
		}
		cfg := &splithttp.Config{}
		if err := proto.Unmarshal(tc.GetSettings().GetValue(), cfg); err != nil {
			t.Fatalf("decode xhttp settings: %v", err)
		}
		return cfg
	}
	t.Fatal("outbound has no splithttp transport settings")
	return nil
}

func TestRenderXHTTPModeMatrix(t *testing.T) {
	cases := []struct {
		name      string
		transport string
		wantMode  string
	}{
		{"default is auto", `{"network":"xhttp","host":"cdn.example.test","path":"/tp"}`, "auto"},
		{"auto", `{"network":"xhttp","mode":"auto"}`, "auto"},
		{"packet-up", `{"network":"xhttp","mode":"packet-up"}`, "packet-up"},
		{"stream-up", `{"network":"xhttp","mode":"stream-up"}`, "stream-up"},
		{"stream-one", `{"network":"xhttp","mode":"stream-one"}`, "stream-one"},
		{"uppercase is normalised", `{"network":"XHTTP","mode":"STREAM-UP"}`, "stream-up"},
		{"whitespace is normalised", `{"network":"xhttp","mode":" STREAM-UP "}`, "stream-up"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := xhttpDesired(tc.transport, `{"mode":"none"}`, vlessCredentials())
			cfg := renderedSplitHTTP(t, d)
			if got := cfg.GetMode(); got != tc.wantMode {
				t.Fatalf("mode = %q, want %q", got, tc.wantMode)
			}
			if tc.name != "default is auto" {
				return
			}
			if got := cfg.GetPath(); got != "/tp" {
				t.Fatalf("path = %q, want %q", got, "/tp")
			}
			if got := cfg.GetHost(); got != "cdn.example.test" {
				t.Fatalf("host = %q, want %q", got, "cdn.example.test")
			}
		})
	}
}

func TestRenderXHTTPExtraPassesXMUXToXray(t *testing.T) {
	cases := []struct {
		name  string
		extra string
		check func(t *testing.T, cfg *splithttp.Config)
	}{
		{
			name:  "camelCase xmux",
			extra: `{"xmux":{"maxConcurrency":"16-32","cMaxReuseTimes":64,"hMaxRequestTimes":"800-900","hMaxReusableSecs":"1800-3000","hKeepAlivePeriod":30}}`,
			check: func(t *testing.T, cfg *splithttp.Config) {
				xmux := cfg.GetXmux()
				if got := xmux.GetMaxConcurrency().GetFrom(); got != 16 {
					t.Fatalf("maxConcurrency.from = %d, want 16", got)
				}
				if got := xmux.GetMaxConcurrency().GetTo(); got != 32 {
					t.Fatalf("maxConcurrency.to = %d, want 32", got)
				}
				if got := xmux.GetCMaxReuseTimes().GetFrom(); got != 64 {
					t.Fatalf("cMaxReuseTimes.from = %d, want 64", got)
				}
				if got := xmux.GetHMaxRequestTimes().GetTo(); got != 900 {
					t.Fatalf("hMaxRequestTimes.to = %d, want 900", got)
				}
				if got := xmux.GetHMaxReusableSecs().GetFrom(); got != 1800 {
					t.Fatalf("hMaxReusableSecs.from = %d, want 1800", got)
				}
				if got := xmux.GetHKeepAlivePeriod(); got != 30 {
					t.Fatalf("hKeepAlivePeriod = %d, want 30", got)
				}
			},
		},
		{
			name:  "kebab-case xmux is normalised",
			extra: `{"xmux":{"max-connections":"4-8","c-max-reuse-times":64,"h-max-request-times":"800-900","h-max-reusable-secs":"1800-3000","h-keep-alive-period":30}}`,
			check: func(t *testing.T, cfg *splithttp.Config) {
				xmux := cfg.GetXmux()
				if got := xmux.GetMaxConnections().GetFrom(); got != 4 {
					t.Fatalf("maxConnections.from = %d, want 4", got)
				}
				if got := xmux.GetMaxConnections().GetTo(); got != 8 {
					t.Fatalf("maxConnections.to = %d, want 8", got)
				}
				if got := xmux.GetHKeepAlivePeriod(); got != 30 {
					t.Fatalf("hKeepAlivePeriod = %d, want 30", got)
				}
			},
		},
		{
			name:  "top-level SplitHTTP option",
			extra: `{"noGRPCHeader":true,"scMaxEachPostBytes":"1000000-2000000","xmux":{"maxConcurrency":4}}`,
			check: func(t *testing.T, cfg *splithttp.Config) {
				if !cfg.GetNoGRPCHeader() {
					t.Fatal("noGRPCHeader was not passed through")
				}
				if got := cfg.GetScMaxEachPostBytes().GetTo(); got != 2000000 {
					t.Fatalf("scMaxEachPostBytes.to = %d, want 2000000", got)
				}
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			transport := `{"network":"xhttp","path":"/x","mode":"packet-up","extra":` + tc.extra + `}`
			cfg := renderedSplitHTTP(t, xhttpDesired(transport, `{"mode":"tls","server_name":"cdn.example.test"}`, vlessCredentials()))
			tc.check(t, cfg)
			if got := cfg.GetMode(); got != "packet-up" {
				t.Fatalf("mode = %q, want packet-up (top-level transport wins)", got)
			}
		})
	}
}

func TestRenderXHTTPRealityAllowsALPN(t *testing.T) {
	tls := `{"mode":"reality","server_name":"www.example.test","public_key":"` + testRealityKey +
		`","short_id":"0123456789abcdef","fingerprint":"chrome","alpn":["h2","http/1.1"]}`
	d := xhttpDesired(`{"network":"xhttp","host":"www.example.test","path":"/rt"}`, tls, vlessCredentials())
	stream := renderedStream(t, d)
	if got := stream.GetSecurityType(); got == "" {
		t.Fatal("REALITY security settings were not built")
	}
	if got := stream.GetProtocolName(); got != "splithttp" {
		t.Fatalf("protocol = %q, want splithttp", got)
	}
	// ALPN has no REALITY field in Xray; it must not turn into a broken
	// realitySettings value, and Render must accept the profile.
	cfg := renderedSplitHTTP(t, d)
	if got := cfg.GetPath(); got != "/rt" {
		t.Fatalf("path = %q, want /rt", got)
	}

	// Non-XHTTP REALITY keeps rejecting ALPN, as before.
	_, err := Render(xhttpDesired(`{"network":"tcp"}`, tls, vlessCredentials()))
	assertValidationPath(t, err, "tls.alpn")
}

func TestRenderXHTTPRejectsFlow(t *testing.T) {
	d := xhttpDesired(`{"network":"xhttp","path":"/x"}`, `{"mode":"none"}`, Credentials{UUID: testVLESSID, Flow: "xtls-rprx-vision"})
	_, err := Render(d)
	assertValidationPath(t, err, "credentials.flow")

	// Without flow the same profile renders.
	if _, err := Render(xhttpDesired(`{"network":"xhttp","path":"/x"}`, `{"mode":"none"}`, vlessCredentials())); err != nil {
		t.Fatalf("flow-free XHTTP rejected: %v", err)
	}
}

func TestRenderXHTTPIsVlessOnly(t *testing.T) {
	for protocol, credentials := range validProfiles() {
		if protocol == ProtocolVLESS {
			continue
		}
		t.Run(string(protocol), func(t *testing.T) {
			d := xhttpDesired(`{"network":"xhttp","path":"/x"}`, `{"mode":"none"}`, credentials)
			d.Profile.Protocol = protocol
			_, err := Render(d)
			assertValidationPath(t, err, "transport.network")
		})
	}
}

func TestRenderXHTTPRejectsUnknownOptions(t *testing.T) {
	cases := []struct {
		name      string
		transport string
		wantPath  string
	}{
		{"unknown mode", `{"network":"xhttp","mode":"stream-down"}`, "transport.mode"},
		{"mode on non-xhttp", `{"network":"ws","path":"/p","mode":"auto"}`, "transport.mode"},
		{"extra on non-xhttp", `{"network":"ws","path":"/p","extra":{"xmux":{"maxConcurrency":4}}}`, "transport.extra"},
		{"extra is not an object", `{"network":"xhttp","extra":["xmux"]}`, "transport.extra"},
		{"unknown extra key", `{"network":"xhttp","extra":{"host":"cdn.example.test"}}`, "transport.extra.host"},
		{"unknown xmux key", `{"network":"xhttp","extra":{"xmux":{"max-conn":4}}}`, "transport.extra.xmux.max-conn"},
		{"xmux is not an object", `{"network":"xhttp","extra":{"xmux":4}}`, "transport.extra.xmux"},
		{"xmux range is not a range", `{"network":"xhttp","extra":{"xmux":{"maxConcurrency":"many"}}}`, "transport.extra.xmux.maxConcurrency"},
		{"xmux keep-alive is not an integer", `{"network":"xhttp","extra":{"xmux":{"hKeepAlivePeriod":"30s"}}}`, "transport.extra.xmux.hKeepAlivePeriod"},
		{"headers on xhttp", `{"network":"xhttp","headers":{"x-test":"1"}}`, "transport.headers"},
		{"path on tcp", `{"network":"tcp","path":"/p"}`, "transport.path"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Render(xhttpDesired(tc.transport, `{"mode":"none"}`, vlessCredentials()))
			assertValidationPath(t, err, tc.wantPath)
		})
	}
}

// TestRenderXHTTPRejectsBuildInvalidExtra covers the semantic rules
// conf.SplitHTTPConfig.Build applies after decoding; the type schema alone
// accepts these values.
func TestRenderXHTTPRejectsBuildInvalidExtra(t *testing.T) {
	cases := []struct {
		name     string
		mode     string
		extra    string
		wantPath string
	}{
		{"GET outside packet-up", "stream-one", `{"uplinkHTTPMethod":"GET"}`, "transport.extra.uplinkHTTPMethod"},
		{"uplink data cookie outside packet-up", "auto", `{"uplinkDataPlacement":"cookie"}`, "transport.extra.uplinkDataPlacement"},
		{"bad padding placement", "auto", `{"xPaddingPlacement":"body"}`, "transport.extra.xPaddingPlacement"},
		{"bad padding method", "auto", `{"xPaddingMethod":"rot13"}`, "transport.extra.xPaddingMethod"},
		{"padding bytes disabled", "auto", `{"xPaddingBytes":"0-100"}`, "transport.extra.xPaddingBytes"},
		{"xmux mutual exclusion", "auto", `{"xmux":{"maxConnections":4,"maxConcurrency":8}}`, "transport.extra.xmux"},
		{"negative header limit", "auto", `{"serverMaxHeaderBytes":-1}`, "transport.extra.serverMaxHeaderBytes"},
		{"bad session placement", "auto", `{"sessionPlacement":"body"}`, "transport.extra.sessionPlacement"},
		{"bad seq placement", "auto", `{"seqPlacement":"body"}`, "transport.extra.seqPlacement"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			transport := `{"network":"xhttp","mode":"` + tc.mode + `","extra":` + tc.extra + `}`
			_, err := Render(xhttpDesired(transport, `{"mode":"none"}`, vlessCredentials()))
			assertValidationPath(t, err, tc.wantPath)
		})
	}

	// The packet-up mode makes the same options valid.
	transport := `{"network":"xhttp","mode":"packet-up","extra":{"uplinkHTTPMethod":"GET","uplinkDataPlacement":"cookie"}}`
	if _, err := Render(xhttpDesired(transport, `{"mode":"none"}`, vlessCredentials())); err != nil {
		t.Fatalf("packet-up options rejected: %v", err)
	}
}

func TestRenderShadowsocks2022Ciphers(t *testing.T) {
	cases := []struct {
		cipher string
		keyLen int
	}{
		{"2022-blake3-aes-128-gcm", 16},
		{"2022-blake3-aes-256-gcm", 32},
		{"2022-blake3-chacha20-poly1305", 32},
	}
	for _, tc := range cases {
		t.Run(tc.cipher, func(t *testing.T) {
			d := Desired{
				Profile: Profile{ID: testProfileID, Protocol: ProtocolShadowsocks, Server: "ss.example.test", Port: 8388,
					Transport: json.RawMessage(`{"network":"tcp"}`), TLS: json.RawMessage(`{"mode":"none"}`), InboundPort: 15001, Enabled: true},
				Credentials: Credentials{Cipher: tc.cipher, Password: base64.StdEncoding.EncodeToString(make([]byte, tc.keyLen))},
			}
			objects, err := Render(d)
			if err != nil {
				t.Fatalf("Render: %v", err)
			}
			if got := objects.Outbound.GetProxySettings().GetType(); !strings.Contains(got, "shadowsocks_2022") {
				t.Fatalf("outbound settings type = %q, want the 2022 client config", got)
			}
		})
	}
	if !IsSupportedShadowsocksCipher("2022-blake3-aes-128-gcm") || IsSupportedShadowsocksCipher("rc4-md5") {
		t.Fatal("the cipher predicate does not match the renderer allowlist")
	}
	d := Desired{
		Profile: Profile{ID: testProfileID, Protocol: ProtocolShadowsocks, Server: "ss.example.test", Port: 8388,
			Transport: json.RawMessage(`{"network":"tcp"}`), TLS: json.RawMessage(`{"mode":"none"}`), InboundPort: 15001, Enabled: true},
		Credentials: Credentials{Cipher: "rc4-md5", Password: "secret"},
	}
	_, err := Render(d)
	assertValidationPath(t, err, "credentials.cipher")
}

func TestShadowsocks2022PasswordShapes(t *testing.T) {
	key := func(n int) string { return base64.StdEncoding.EncodeToString(make([]byte, n)) }
	cases := []struct {
		cipher   string
		password string
		valid    bool
	}{
		{"2022-blake3-aes-128-gcm", key(16), true},
		{"2022-blake3-aes-256-gcm", key(32), true},
		{"2022-blake3-aes-256-gcm", key(32) + ":" + key(32), true},
		{"2022-blake3-chacha20-poly1305", key(32) + ":" + key(32), false},
		{"2022-blake3-aes-256-gcm", key(8), false},
		{"2022-blake3-aes-256-gcm", key(64), true},
		{"2022-blake3-aes-256-gcm", "not-base64", false},
	}
	for _, tc := range cases {
		if got := IsValidShadowsocksPassword(tc.cipher, tc.password); got != tc.valid {
			t.Fatalf("%s password valid=%v, want %v", tc.cipher, got, tc.valid)
		}
	}
}

func TestRenderExistingTransportsUnchanged(t *testing.T) {
	cases := []struct {
		name         string
		transport    string
		tls          string
		wantProtocol string
		wantSecurity string
	}{
		{"tcp", `{"network":"tcp"}`, `{"mode":"none"}`, "tcp", ""},
		{"ws", `{"network":"ws","host":"cdn.example.test","path":"/ws"}`, `{"mode":"tls","server_name":"cdn.example.test"}`, "websocket", "tls"},
		{"grpc", `{"network":"grpc","host":"cdn.example.test","service_name":"svc"}`, `{"mode":"tls","server_name":"cdn.example.test"}`, "grpc", "tls"},
		{"httpupgrade", `{"network":"httpupgrade","host":"cdn.example.test","path":"/up","headers":{"X-Test":"1"}}`, `{"mode":"tls","server_name":"cdn.example.test"}`, "httpupgrade", "tls"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			stream := renderedStream(t, xhttpDesired(tc.transport, tc.tls, vlessCredentials()))
			if got := stream.GetProtocolName(); got != tc.wantProtocol {
				t.Fatalf("protocol = %q, want %q", got, tc.wantProtocol)
			}
			if got := stream.GetSecurityType(); tc.wantSecurity == "" && got != "" {
				t.Fatalf("security = %q, want none", got)
			} else if tc.wantSecurity != "" && !strings.Contains(strings.ToLower(got), tc.wantSecurity) {
				t.Fatalf("security = %q, want %q", got, tc.wantSecurity)
			}
			for _, transport := range stream.GetTransportSettings() {
				if transport.GetProtocolName() == "splithttp" {
					t.Fatal("non-XHTTP profile rendered XHTTP transport settings")
				}
			}
		})
	}
}

// TestDecodeOptionsNormalisesXHTTP checks the shared decode path used by the API
// and reconciler, not just the rendered outbound.
func TestDecodeOptionsNormalisesXHTTP(t *testing.T) {
	p := Profile{
		Protocol:  ProtocolVLESS,
		Transport: json.RawMessage(`{"network":"xhttp","extra":{"xmux":{"max-connections":"2-4"}}}`),
	}
	tr, _, err := DecodeOptions(p)
	if err != nil {
		t.Fatalf("DecodeOptions: %v", err)
	}
	if tr.Mode != "auto" {
		t.Fatalf("mode = %q, want auto", tr.Mode)
	}
	want := `{"xmux":{"maxConnections":"2-4"}}`
	if string(tr.Extra) != want {
		t.Fatalf("extra = %s, want %s", tr.Extra, want)
	}
}

func assertValidationPath(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected a rejection with path %q", want)
	}
	var validation *ValidationError
	if !errors.As(err, &validation) {
		t.Fatalf("error is not a ValidationError: %v", err)
	}
	if validation.Path != want {
		t.Fatalf("path = %q, want %q (%v)", validation.Path, want, err)
	}
}
