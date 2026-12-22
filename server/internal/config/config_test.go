package config

import (
	"encoding/base64"
	"strings"
	"testing"
)

func TestLoad(t *testing.T) {
	for k, v := range map[string]string{"MASTER_KEY": base64.StdEncoding.EncodeToString(make([]byte, 32)), "PUBLIC_ORIGIN": "https://example.com", "DATABASE_URL": "postgres://user:password@db/token_ne", "ADMIN_USERNAME": "admin", "ADMIN_PASSWORD": "secret", "SESSION_SECRET": strings.Repeat("s", 32), "METRICS_TOKEN": "metrics", "CORE_CONTROL_TOKEN": strings.Repeat("c", 32), "HTTP_LISTEN": "0.0.0.0:8080", "METRICS_LISTEN": "0.0.0.0:9090", "ALLOW_PRIVATE_UPSTREAMS": "false"} {
		t.Setenv(k, v)
	}
	t.Setenv("STREAM_USAGE_INJECTION", "")
	if _, e := Load(); e != nil {
		t.Fatal(e)
	}
	if c, _ := Load(); !c.StreamUsageInjection {
		t.Fatal("stream usage injection must default to enabled")
	}
	if c, _ := Load(); c.ImageGeneration {
		t.Fatal("image generation must default to disabled")
	}
	if c, _ := Load(); c.XrayProxyPortMin != 15000 || c.XrayProxyPortMax != 15999 {
		t.Fatalf("xray proxy port defaults: %d-%d", c.XrayProxyPortMin, c.XrayProxyPortMax)
	}
	t.Setenv("XRAY_PROXY_PORT_MIN", "20000")
	t.Setenv("XRAY_PROXY_PORT_MAX", "20009")
	if c, e := Load(); e != nil || c.XrayProxyPortMin != 20000 || c.XrayProxyPortMax != 20009 {
		t.Fatalf("xray proxy port env: %+v %v", c, e)
	}
	if c, _ := Load(); c.XrayAPIURL != "xray:10085" || c.XrayReconcileIntervalSeconds != 30 {
		t.Fatalf("xray api defaults: %q %d", c.XrayAPIURL, c.XrayReconcileIntervalSeconds)
	}
	t.Setenv("XRAY_API_URL", "xray-api:10085")
	t.Setenv("XRAY_RECONCILE_INTERVAL_SECONDS", "5")
	if c, e := Load(); e != nil || c.XrayAPIURL != "xray-api:10085" || c.XrayReconcileIntervalSeconds != 5 {
		t.Fatalf("xray api env: %+v %v", c, e)
	}
	t.Setenv("XRAY_API_URL", "")
	t.Setenv("XRAY_RECONCILE_INTERVAL_SECONDS", "")
	t.Setenv("XRAY_PROXY_PORT_MIN", "")
	t.Setenv("XRAY_PROXY_PORT_MAX", "")
	t.Setenv("STREAM_USAGE_INJECTION", "false")
	if c, _ := Load(); c.StreamUsageInjection {
		t.Fatal("STREAM_USAGE_INJECTION=false was ignored")
	}
	t.Setenv("STREAM_USAGE_INJECTION", "")
	for _, tc := range []struct{ k, v string }{{"MASTER_KEY", "bad"}, {"PUBLIC_ORIGIN", "https://example.com/path"}, {"DATABASE_URL", "file:///tmp/db"}, {"SESSION_SECRET", "short"}, {"METRICS_TOKEN", ""}, {"CORE_CONTROL_TOKEN", "short"}, {"ALLOW_PRIVATE_UPSTREAMS", "maybe"}, {"HTTP_LISTEN", "bad"}, {"STREAM_USAGE_INJECTION", "maybe"}, {"XRAY_PROXY_PORT_MIN", "1023"}, {"XRAY_PROXY_PORT_MAX", "70000"}, {"XRAY_PROXY_PORT_MIN", "none"}, {"XRAY_API_URL", "no-port"}, {"XRAY_API_URL", "xray:70000"}, {"XRAY_RECONCILE_INTERVAL_SECONDS", "1"}, {"XRAY_RECONCILE_INTERVAL_SECONDS", "3601"}, {"XRAY_RECONCILE_INTERVAL_SECONDS", "none"}} {
		t.Run(tc.k, func(t *testing.T) {
			t.Setenv(tc.k, tc.v)
			if _, e := Load(); e == nil {
				t.Fatal("invalid configuration accepted")
			}
		})
	}
}

func TestLoadImageGeneration(t *testing.T) {
	for k, v := range map[string]string{
		"MASTER_KEY":         base64.StdEncoding.EncodeToString(make([]byte, 32)),
		"PUBLIC_ORIGIN":      "https://example.com",
		"DATABASE_URL":       "postgres://user:password@db/token_ne",
		"ADMIN_USERNAME":     "admin",
		"ADMIN_PASSWORD":     "secret",
		"SESSION_SECRET":     strings.Repeat("s", 32),
		"METRICS_TOKEN":      "metrics",
		"CORE_CONTROL_TOKEN": strings.Repeat("c", 32),
	} {
		t.Setenv(k, v)
	}
	t.Setenv("IMAGE_GENERATION_ENABLED", "")
	if c, e := Load(); e != nil || c.ImageGeneration {
		t.Fatalf("default image generation: %+v %v", c, e)
	}
	if c, e := Load(); e != nil || c.ImageMaxRequestBodyBytes != 134217728 || c.ImageFirstByteTimeoutMS != 300000 || c.ImageIdleTimeoutMS != 300000 || c.ImageNonstreamInspectBytes != 67108864 || c.ImageSSEEventBytes != 67108864 {
		t.Fatalf("default image limits: %+v %v", c, e)
	}
	t.Setenv("IMAGE_GENERATION_ENABLED", "true")
	if c, e := Load(); e != nil || !c.ImageGeneration {
		t.Fatalf("IMAGE_GENERATION_ENABLED=true was ignored: %v", e)
	}
	t.Setenv("IMAGE_GENERATION_ENABLED", "maybe")
	if _, e := Load(); e == nil {
		t.Fatal("IMAGE_GENERATION_ENABLED=maybe was accepted")
	}
	t.Setenv("IMAGE_GENERATION_ENABLED", "true")
	t.Setenv("IMAGE_MAX_REQUEST_BODY_BYTES", "1024")
	t.Setenv("IMAGE_FIRST_BYTE_TIMEOUT_MS", "2000")
	t.Setenv("IMAGE_IDLE_TIMEOUT_MS", "3000")
	t.Setenv("IMAGE_NONSTREAM_INSPECT_BYTES", "4096")
	t.Setenv("IMAGE_SSE_EVENT_BYTES", "8192")
	if c, e := Load(); e != nil || c.ImageMaxRequestBodyBytes != 1024 || c.ImageFirstByteTimeoutMS != 2000 || c.ImageIdleTimeoutMS != 3000 || c.ImageNonstreamInspectBytes != 4096 || c.ImageSSEEventBytes != 8192 {
		t.Fatalf("image limit env: %+v %v", c, e)
	}
	t.Setenv("IMAGE_SSE_EVENT_BYTES", "0")
	if _, e := Load(); e == nil {
		t.Fatal("IMAGE_SSE_EVENT_BYTES=0 was accepted")
	}
}

func TestLoadOIDC(t *testing.T) {
	base := map[string]string{
		"MASTER_KEY":    base64.StdEncoding.EncodeToString(make([]byte, 32)),
		"PUBLIC_ORIGIN": "https://example.com", "DATABASE_URL": "postgres://user:password@db/token_ne",
		"ADMIN_USERNAME": "admin", "ADMIN_PASSWORD": "secret", "SESSION_SECRET": strings.Repeat("s", 32),
		"METRICS_TOKEN": "metrics", "CORE_CONTROL_TOKEN": strings.Repeat("c", 32),
	}
	for k, v := range base {
		t.Setenv(k, v)
	}
	c, e := Load()
	if e != nil || c.LocalLoginEnabled != true || c.SessionTTLHours != 720 || len(c.OIDCScopes) != 3 {
		t.Fatalf("defaults: %+v %v", c, e)
	}
	t.Setenv("OIDC_ENABLED", "true")
	t.Setenv("OIDC_ISSUER_URL", "https://auth.example.com")
	t.Setenv("OIDC_CLIENT_ID", "token-ne")
	t.Setenv("OIDC_CLIENT_SECRET", "secret")
	t.Setenv("OIDC_SCOPES", "openid profile email")
	t.Setenv("AUTH_LOCAL_LOGIN_ENABLED", "false")
	t.Setenv("AUTH_SESSION_TTL_HOURS", "2160")
	c, e = Load()
	if e != nil || !c.OIDCEnabled || c.OIDCIssuerURL != "https://auth.example.com" || c.SessionTTLHours != 2160 || c.LocalLoginEnabled {
		t.Fatalf("OIDC env: %+v %v", c, e)
	}
	if !c.AuthEnv.OIDCEnabled || !c.AuthEnv.OIDCIssuerURL || !c.AuthEnv.OIDCClientSecret || !c.AuthEnv.SessionTTLHours {
		t.Fatal("env set markers missing")
	}
	for _, tc := range []struct{ k, v string }{
		{"AUTH_SESSION_TTL_HOURS", "0"},
		{"AUTH_SESSION_TTL_HOURS", "2161"},
		{"OIDC_SCOPES", "profile"},
		{"OIDC_ISSUER_URL", "http://example.com"},
		{"OIDC_ENABLED", "maybe"},
		{"AUTH_LOCAL_LOGIN_ENABLED", "maybe"},
		{"OIDC_CA_FILE", "/nonexistent/ca.pem"},
	} {
		t.Run(tc.k+tc.v, func(t *testing.T) {
			t.Setenv(tc.k, tc.v)
			if _, e := Load(); e == nil {
				t.Fatal("invalid OIDC configuration accepted")
			}
		})
	}
}

func TestLoadForAuthCLIIgnoresBrokenAuthEnv(t *testing.T) {
	for k, v := range map[string]string{
		"MASTER_KEY":      base64.StdEncoding.EncodeToString(make([]byte, 32)),
		"DATABASE_URL":    "postgres://user:password@db/token_ne",
		"ADMIN_USERNAME":  "admin",
		"ADMIN_PASSWORD":  "secret",
		"OIDC_ENABLED":    "not-a-boolean",
		"OIDC_SCOPES":     "profile",
		"OIDC_ISSUER_URL": "http://public.example.com",
	} {
		t.Setenv(k, v)
	}
	c, e := LoadForAuthCLI()
	if e != nil || c.DatabaseURL == "" || c.AdminUsername != "admin" {
		t.Fatalf("auth CLI config: %+v %v", c, e)
	}
	if c.OIDCEnabled || c.OIDCClientSecret != "" || !c.LocalLoginEnabled {
		t.Fatalf("auth CLI unexpectedly loaded OIDC env: %+v", c)
	}
}

func TestValidateConversationThresholds(t *testing.T) {
	for k, v := range map[string]string{
		"MASTER_KEY":         base64.StdEncoding.EncodeToString(make([]byte, 32)),
		"PUBLIC_ORIGIN":      "https://example.com",
		"DATABASE_URL":       "postgres://user:password@db/token_ne",
		"ADMIN_USERNAME":     "admin",
		"ADMIN_PASSWORD":     "secret",
		"SESSION_SECRET":     strings.Repeat("s", 32),
		"METRICS_TOKEN":      "metrics",
		"CORE_CONTROL_TOKEN": strings.Repeat("c", 32),
	} {
		t.Setenv(k, v)
	}
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Validate(); err != nil {
		t.Fatalf("default config rejected: %v", err)
	}
	c.ConversationIdleAfterMinutes = 0
	c.ConversationEndAfterMinutes = 1
	if c.Validate() == nil {
		t.Fatal("zero idle threshold accepted")
	}
	c.ConversationIdleAfterMinutes = 30
	c.ConversationEndAfterMinutes = 30
	if c.Validate() == nil {
		t.Fatal("end equal to idle accepted")
	}
	c.ConversationIdleAfterMinutes = 30
	c.ConversationEndAfterMinutes = 5
	if c.Validate() == nil {
		t.Fatal("end threshold below idle accepted")
	}
	c.ConversationIdleAfterMinutes = 5
	c.ConversationEndAfterMinutes = 30
	c.ConversationRetentionDays = 0
	if c.Validate() == nil {
		t.Fatal("zero retention days accepted")
	}
}

func TestLoadForRetentionCLIValidatesConversationThresholds(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://user:password@db/token_ne")
	t.Setenv("CONVERSATION_IDLE_AFTER_MINUTES", "30")
	t.Setenv("CONVERSATION_END_AFTER_MINUTES", "30")
	if _, err := LoadForRetentionCLI(); err == nil {
		t.Fatal("retention CLI accepted end equal to idle")
	}
	t.Setenv("CONVERSATION_END_AFTER_MINUTES", "45")
	c, err := LoadForRetentionCLI()
	if err != nil {
		t.Fatal(err)
	}
	if c.ConversationIdleAfterMinutes != 30 || c.ConversationEndAfterMinutes != 45 || c.ConversationRetentionDays != 30 {
		t.Fatalf("retention CLI config = %+v", c)
	}
}
