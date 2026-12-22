package config

import (
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/IvanLi-CN/token-ne/server/internal/businesstime"
	"github.com/IvanLi-CN/token-ne/server/internal/xray"
)

type AuthEnvSet struct {
	OIDCEnabled       bool
	OIDCIssuerURL     bool
	OIDCClientID      bool
	OIDCClientSecret  bool
	OIDCScopes        bool
	LocalLoginEnabled bool
	SessionTTLHours   bool
}

type Config struct {
	HTTPListen, MetricsListen, PublicOrigin, DatabaseURL                        string
	AdminUsername, AdminPassword, SessionSecret, MetricsToken, CoreControlToken string
	MasterKey                                                                   []byte
	AllowPrivateUpstreams                                                       bool

	OIDCEnabled      bool
	OIDCIssuerURL    string
	OIDCClientID     string
	OIDCClientSecret string
	OIDCScopes       []string
	OIDCCaFile       string
	// XrayProxyPortMin and XrayProxyPortMax bound the internal SOCKS5 inbound
	// ports the control plane allocates to egress proxy profiles. A profile keeps
	// its port until it is deleted, so enable/disable never reallocates.
	XrayProxyPortMin int
	XrayProxyPortMax int
	// XrayAPIURL is the gRPC API of the Xray singleton on the egress network.
	// The control plane is its only intended writer; the API is unauthenticated,
	// so any container on that network can call it.
	XrayAPIURL string
	// XrayReconcileIntervalSeconds is the egress reconcile period. It is a count,
	// not a Duration, so the env override and its bounds stay explicit.
	XrayReconcileIntervalSeconds int

	LocalLoginEnabled bool
	SessionTTLHours   int
	// Timezone is the deployment default business timezone from TZ. It cuts
	// KPI days and anchors cron wall-clock times unless a stored setting
	// overrides it.
	Timezone    string
	TimezoneSet bool

	AuthEnv              AuthEnvSet
	StreamUsageInjection bool
	// ImageGeneration seeds the images.generate feature when no stored value
	// exists. Afterwards the feature center is the only authority.
	ImageGeneration             bool
	ImageMaxRequestBodyBytes    int64
	ImageFirstByteTimeoutMS     int64
	ImageIdleTimeoutMS          int64
	ImageNonstreamInspectBytes  int64
	ImageSSEEventBytes          int64
	RejectionBudgetPerMinute    int
	RejectionBurst              int
	UsageRetentionDays          int
	RouteRejectionRetentionDays int
	// UsageRollupRetentionDays keeps hourly rollups bounded when set. Zero
	// keeps them forever, which is the default for long-term statistics.
	UsageRollupRetentionDays int
	// ConversationRetentionDays bounds durable conversations and staged OMP
	// reports. ConversationIdleAfterMinutes and ConversationEndAfterMinutes
	// drive the server-side status machine.
	ConversationRetentionDays    int
	ConversationIdleAfterMinutes int
	ConversationEndAfterMinutes  int
}

func Load() (Config, error) {
	c := Config{
		HTTPListen:        env("HTTP_LISTEN", "0.0.0.0:8080"),
		MetricsListen:     env("METRICS_LISTEN", "0.0.0.0:9090"),
		PublicOrigin:      os.Getenv("PUBLIC_ORIGIN"),
		DatabaseURL:       os.Getenv("DATABASE_URL"),
		AdminUsername:     os.Getenv("ADMIN_USERNAME"),
		AdminPassword:     os.Getenv("ADMIN_PASSWORD"),
		SessionSecret:     os.Getenv("SESSION_SECRET"),
		MetricsToken:      os.Getenv("METRICS_TOKEN"),
		CoreControlToken:  os.Getenv("CORE_CONTROL_TOKEN"),
		OIDCScopes:        []string{"openid", "profile", "email"},
		LocalLoginEnabled: true,
		SessionTTLHours:   720,
		XrayProxyPortMin:  15000,
		XrayProxyPortMax:  15999,
		XrayAPIURL:        xray.DefaultAPIAddress,

		XrayReconcileIntervalSeconds: int(xray.DefaultReconcileInterval / time.Second),
		Timezone:                     "UTC",
		RejectionBudgetPerMinute:     60,
		RejectionBurst:               120,
		UsageRetentionDays:           30,
		RouteRejectionRetentionDays:  7,
		UsageRollupRetentionDays:     0,
		ConversationRetentionDays:    30,
		ConversationIdleAfterMinutes: 5,
		ConversationEndAfterMinutes:  30,
	}
	var e error
	c.MasterKey, e = base64.StdEncoding.DecodeString(os.Getenv("MASTER_KEY"))
	if e != nil || len(c.MasterKey) != 32 {
		return c, errors.New("MASTER_KEY must be base64 encoded 32 bytes")
	}
	if v, ok := lookup("TZ"); ok {
		name, err := businesstime.Normalize(v)
		if err != nil {
			return c, errors.New("TZ must be an IANA timezone region name")
		}
		c.Timezone, c.TimezoneSet = name, true
	}
	for _, item := range []struct {
		name string
		dst  *int
		min  int
		max  int
	}{
		{"REJECTION_BUDGET_PER_MINUTE", &c.RejectionBudgetPerMinute, 1, 600},
		{"REJECTION_BURST", &c.RejectionBurst, 1, 1200},
		{"USAGE_RETENTION_DAYS", &c.UsageRetentionDays, 1, 3650},
		{"ROUTE_REJECTION_RETENTION_DAYS", &c.RouteRejectionRetentionDays, 1, 3650},
		{"USAGE_ROLLUP_RETENTION_DAYS", &c.UsageRollupRetentionDays, 0, 36500},
		{"CONVERSATION_RETENTION_DAYS", &c.ConversationRetentionDays, 1, 3650},
		{"CONVERSATION_IDLE_AFTER_MINUTES", &c.ConversationIdleAfterMinutes, 1, 1440},
		{"CONVERSATION_END_AFTER_MINUTES", &c.ConversationEndAfterMinutes, 1, 10080},
	} {
		if value, ok := lookup(item.name); ok {
			n, err := strconv.Atoi(value)
			if err != nil || n < item.min || n > item.max {
				return c, fmt.Errorf("%s must be an integer between %d and %d", item.name, item.min, item.max)
			}
			*item.dst = n
		}
	}
	if s := os.Getenv("ALLOW_PRIVATE_UPSTREAMS"); s != "" {
		c.AllowPrivateUpstreams, e = strconv.ParseBool(s)
		if e != nil {
			return c, errors.New("ALLOW_PRIVATE_UPSTREAMS must be boolean")
		}
	}
	if v, ok := lookup("OIDC_ENABLED"); ok {
		c.AuthEnv.OIDCEnabled = true
		c.OIDCEnabled, e = strconv.ParseBool(v)
		if e != nil {
			return c, errors.New("OIDC_ENABLED must be boolean")
		}
	}
	if v, ok := lookup("OIDC_ISSUER_URL"); ok {
		c.AuthEnv.OIDCIssuerURL = true
		c.OIDCIssuerURL = v
	}
	if v, ok := lookup("OIDC_CLIENT_ID"); ok {
		c.AuthEnv.OIDCClientID = true
		c.OIDCClientID = v
	}
	if v, ok := lookup("OIDC_CLIENT_SECRET"); ok {
		c.AuthEnv.OIDCClientSecret = true
		c.OIDCClientSecret = v
	}
	if v, ok := lookup("OIDC_SCOPES"); ok {
		c.AuthEnv.OIDCScopes = true
		c.OIDCScopes = strings.Fields(v)
	}
	if v, ok := lookup("AUTH_LOCAL_LOGIN_ENABLED"); ok {
		c.AuthEnv.LocalLoginEnabled = true
		c.LocalLoginEnabled, e = strconv.ParseBool(v)
		if e != nil {
			return c, errors.New("AUTH_LOCAL_LOGIN_ENABLED must be boolean")
		}
	}
	if v, ok := lookup("AUTH_SESSION_TTL_HOURS"); ok {
		c.AuthEnv.SessionTTLHours = true
		c.SessionTTLHours, e = strconv.Atoi(v)
		if e != nil {
			return c, errors.New("AUTH_SESSION_TTL_HOURS must be an integer")
		}
	}
	c.OIDCCaFile = os.Getenv("OIDC_CA_FILE")
	if v, ok := lookup("XRAY_PROXY_PORT_MIN"); ok {
		if c.XrayProxyPortMin, e = strconv.Atoi(v); e != nil {
			return c, errors.New("XRAY_PROXY_PORT_MIN must be an integer")
		}
	}
	if v, ok := lookup("XRAY_PROXY_PORT_MAX"); ok {
		if c.XrayProxyPortMax, e = strconv.Atoi(v); e != nil {
			return c, errors.New("XRAY_PROXY_PORT_MAX must be an integer")
		}
	}
	if v := strings.TrimSpace(os.Getenv("XRAY_API_URL")); v != "" {
		c.XrayAPIURL = v
	}
	if v, ok := lookup("XRAY_RECONCILE_INTERVAL_SECONDS"); ok {
		if c.XrayReconcileIntervalSeconds, e = strconv.Atoi(v); e != nil {
			return c, errors.New("XRAY_RECONCILE_INTERVAL_SECONDS must be an integer")
		}
	}
	c.StreamUsageInjection = true
	if s := os.Getenv("STREAM_USAGE_INJECTION"); s != "" {
		c.StreamUsageInjection, e = strconv.ParseBool(s)
		if e != nil {
			return c, errors.New("STREAM_USAGE_INJECTION must be boolean")
		}
	}
	if s := os.Getenv("IMAGE_GENERATION_ENABLED"); s != "" {
		c.ImageGeneration, e = strconv.ParseBool(s)
		if e != nil {
			return c, errors.New("IMAGE_GENERATION_ENABLED must be boolean")
		}
	}
	c.ImageMaxRequestBodyBytes = 134217728
	c.ImageFirstByteTimeoutMS = 300000
	c.ImageIdleTimeoutMS = 300000
	c.ImageNonstreamInspectBytes = 67108864
	c.ImageSSEEventBytes = 67108864
	for _, limit := range []struct {
		name   string
		target *int64
		max    int64
	}{
		{"IMAGE_MAX_REQUEST_BODY_BYTES", &c.ImageMaxRequestBodyBytes, 1 << 30},
		{"IMAGE_FIRST_BYTE_TIMEOUT_MS", &c.ImageFirstByteTimeoutMS, 86400000},
		{"IMAGE_IDLE_TIMEOUT_MS", &c.ImageIdleTimeoutMS, 86400000},
		{"IMAGE_NONSTREAM_INSPECT_BYTES", &c.ImageNonstreamInspectBytes, 1 << 30},
		{"IMAGE_SSE_EVENT_BYTES", &c.ImageSSEEventBytes, 1 << 30},
	} {
		if s := os.Getenv(limit.name); s != "" {
			v, err := strconv.ParseInt(s, 10, 64)
			if err != nil || v < 1 || v > limit.max {
				return c, fmt.Errorf("%s must be an integer in [1,%d]", limit.name, limit.max)
			}
			*limit.target = v
		}
	}
	if v := strings.TrimSpace(os.Getenv("SECOND_PHASE_MODEL_MANAGEMENT")); v != "" {
		slog.Warn("SECOND_PHASE_MODEL_MANAGEMENT is obsolete and ignored; the management API always uses the current contract", "value", v)
	}
	return c, c.Validate()
}

// LoadForAuthCLI loads only the settings required to open the database and
// bootstrap the administrator. Authentication environment variables are
// intentionally ignored: a broken OIDC configuration must not block
// break-glass recovery.
func LoadForAuthCLI() (Config, error) {
	c := Config{
		DatabaseURL:       os.Getenv("DATABASE_URL"),
		AdminUsername:     os.Getenv("ADMIN_USERNAME"),
		AdminPassword:     os.Getenv("ADMIN_PASSWORD"),
		LocalLoginEnabled: true,
		SessionTTLHours:   720,
		OIDCScopes:        []string{"openid", "profile", "email"},
	}
	var e error
	c.MasterKey, e = base64.StdEncoding.DecodeString(os.Getenv("MASTER_KEY"))
	if e != nil || len(c.MasterKey) != 32 {
		return c, errors.New("MASTER_KEY must be base64 encoded 32 bytes")
	}
	if strings.TrimSpace(c.DatabaseURL) == "" {
		return c, errors.New("DATABASE_URL is required")
	}
	if strings.TrimSpace(c.AdminUsername) == "" || c.AdminPassword == "" {
		return c, errors.New("ADMIN_USERNAME and ADMIN_PASSWORD are required for bootstrap")
	}
	return c, nil
}

// LoadForAdminCLI loads only the database URL for administrator lifecycle
// commands. Credentials, session secrets and OIDC settings are not required:
// break-glass recovery must work with a broken authentication environment.
func LoadForAdminCLI() (Config, error) {
	c := Config{DatabaseURL: os.Getenv("DATABASE_URL")}
	if strings.TrimSpace(c.DatabaseURL) == "" {
		return c, errors.New("DATABASE_URL is required")
	}
	return c, nil
}

// LoadForRetentionCLI adds the retention windows to the database-only admin
// loader. Retention is a database-only operation, but its configuration must
// not make the administrator lifecycle commands fail on an unrelated typo.
func LoadForRetentionCLI() (Config, error) {
	c, err := LoadForAdminCLI()
	if err != nil {
		return c, err
	}
	c.UsageRetentionDays = 30
	c.RouteRejectionRetentionDays = 7
	c.UsageRollupRetentionDays = 0
	c.ConversationRetentionDays = 30
	c.ConversationIdleAfterMinutes = 5
	c.ConversationEndAfterMinutes = 30
	for _, item := range []struct {
		name string
		dst  *int
		min  int
		max  int
	}{
		{"USAGE_RETENTION_DAYS", &c.UsageRetentionDays, 1, 3650},
		{"ROUTE_REJECTION_RETENTION_DAYS", &c.RouteRejectionRetentionDays, 1, 3650},
		{"USAGE_ROLLUP_RETENTION_DAYS", &c.UsageRollupRetentionDays, 0, 36500},
		{"CONVERSATION_RETENTION_DAYS", &c.ConversationRetentionDays, 1, 3650},
		{"CONVERSATION_IDLE_AFTER_MINUTES", &c.ConversationIdleAfterMinutes, 1, 1440},
		{"CONVERSATION_END_AFTER_MINUTES", &c.ConversationEndAfterMinutes, 1, 10080},
	} {
		if value, ok := lookup(item.name); ok {
			n, err := strconv.Atoi(value)
			if err != nil || n < item.min || n > item.max {
				return c, fmt.Errorf("%s must be an integer between %d and %d", item.name, item.min, item.max)
			}
			*item.dst = n
		}
	}
	if err := validateConversationThresholds(c); err != nil {
		return c, err
	}
	return c, nil
}

func validateConversationThresholds(c Config) error {
	if c.ConversationRetentionDays <= 0 {
		return errors.New("CONVERSATION_RETENTION_DAYS must be positive")
	}
	if c.ConversationIdleAfterMinutes <= 0 || c.ConversationEndAfterMinutes <= 0 {
		return errors.New("CONVERSATION_IDLE_AFTER_MINUTES and CONVERSATION_END_AFTER_MINUTES must be positive")
	}
	if c.ConversationEndAfterMinutes <= c.ConversationIdleAfterMinutes {
		return errors.New("CONVERSATION_END_AFTER_MINUTES must be greater than CONVERSATION_IDLE_AFTER_MINUTES")
	}
	return nil
}

func (c Config) Validate() error {
	for _, a := range []string{c.HTTPListen, c.MetricsListen} {
		_, port, e := net.SplitHostPort(a)
		if e != nil {
			return errors.New("invalid listener address")
		}
		if n, e := strconv.Atoi(port); e != nil || n < 1 || n > 65535 {
			return errors.New("listener port must be between 1 and 65535")
		}
	}
	if c.HTTPListen == c.MetricsListen {
		return errors.New("HTTP and metrics listeners must differ")
	}
	u, e := url.Parse(c.PublicOrigin)
	if e != nil || u.Hostname() == "" || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("PUBLIC_ORIGIN must be an http(s) origin without path")
	}
	d, e := url.Parse(c.DatabaseURL)
	if e != nil || (d.Scheme != "postgres" && d.Scheme != "postgresql") || d.Hostname() == "" {
		return errors.New("DATABASE_URL must be a PostgreSQL URL")
	}
	if len(c.MasterKey) != 32 || len(c.SessionSecret) < 32 || c.MetricsToken == "" || len(c.CoreControlToken) < 32 {
		return errors.New("MASTER_KEY, CORE_CONTROL_TOKEN (at least 32 bytes), SESSION_SECRET (at least 32 bytes), and METRICS_TOKEN are required")
	}
	if strings.TrimSpace(c.AdminUsername) == "" || len(c.AdminUsername) > 128 || c.AdminPassword == "" {
		return errors.New("ADMIN_USERNAME and ADMIN_PASSWORD are required for bootstrap")
	}
	if c.SessionTTLHours < 1 || c.SessionTTLHours > 2160 {
		return errors.New("AUTH_SESSION_TTL_HOURS must be between 1 and 2160")
	}
	if len(c.OIDCScopes) == 0 {
		return errors.New("OIDC_SCOPES must not be empty")
	}
	hasOpenID := false
	for _, scope := range c.OIDCScopes {
		if !validScope(scope) {
			return errors.New("OIDC_SCOPES contains an invalid scope")
		}
		hasOpenID = hasOpenID || scope == "openid"
	}
	if !hasOpenID {
		return errors.New("OIDC_SCOPES must contain openid")
	}
	if c.OIDCIssuerURL != "" {
		if err := ValidateIssuerURL(c.OIDCIssuerURL); err != nil {
			return err
		}
	}
	if c.OIDCClientID != "" && (len(c.OIDCClientID) > 256 || strings.ContainsFunc(c.OIDCClientID, unicode.IsControl)) {
		return errors.New("OIDC_CLIENT_ID must be 1 to 256 characters without control characters")
	}
	if c.OIDCCaFile != "" {
		if _, err := os.ReadFile(c.OIDCCaFile); err != nil {
			return errors.New("OIDC_CA_FILE must be readable")
		}
	}
	if c.XrayProxyPortMin < 1024 || c.XrayProxyPortMax > 65535 || c.XrayProxyPortMin > c.XrayProxyPortMax {
		return errors.New("XRAY_PROXY_PORT_MIN and XRAY_PROXY_PORT_MAX must define a range inside 1024 to 65535")
	}
	if _, port, err := net.SplitHostPort(c.XrayAPIURL); err != nil {
		return errors.New("XRAY_API_URL must be host:port")
	} else if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
		return errors.New("XRAY_API_URL port must be between 1 and 65535")
	}
	if c.XrayReconcileIntervalSeconds < 5 || c.XrayReconcileIntervalSeconds > 3600 {
		return errors.New("XRAY_RECONCILE_INTERVAL_SECONDS must be between 5 and 3600")
	}
	if _, e := businesstime.Normalize(c.Timezone); e != nil {
		return errors.New("TZ must be an IANA timezone region name")
	}
	return validateConversationThresholds(c)
}

func ValidateIssuerURL(raw string) error {
	u, e := url.Parse(raw)
	if e != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("OIDC issuer must be an absolute URL without credentials, query or fragment")
	}
	if u.Scheme == "https" {
		return nil
	}
	if u.Scheme == "http" && isLoopback(u.Hostname()) {
		return nil
	}
	return errors.New("OIDC issuer must use https, or http on loopback")
}

func isLoopback(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func validScope(scope string) bool {
	if scope == "" || len(scope) > 128 {
		return false
	}
	for _, r := range scope {
		if r > unicode.MaxASCII || unicode.IsSpace(r) || unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func lookup(k string) (string, bool) {
	v, ok := os.LookupEnv(k)
	return v, ok && v != ""
}

func env(k, f string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return f
}
