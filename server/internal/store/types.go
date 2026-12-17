package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

var (
	ErrNotFound               = errors.New("not found")
	ErrConflict               = errors.New("conflict")
	ErrLeaseLost              = errors.New("scheduled task lease lost")
	ErrEgressProfileDuplicate = errors.New("egress profile identity already exists")
	ErrEgressProfileManaged   = errors.New("subscription egress profile is managed")
	ErrEgressProfileRetired   = errors.New("egress profile identity belongs to a retired profile")
	ErrReference              = errors.New("invalid reference")
	ErrPriceProfileLocked     = errors.New("price profile locked")
)

// FeatureProtocolConversion is the core capability that gates publishing a
// non-null upstream wire_protocol. It lives in this leaf package so the store
// query and the management API agree without importing the core server.
const FeatureProtocolConversion = "protocol_conversion"

// FeatureImageAttemptBudget is the core capability that gates publishing an
// upstream image_max_attempts above 1. A core without it retries image
// endpoints at most once, so the control plane refuses the write instead of
// publishing a budget that core would silently ignore.
const FeatureImageAttemptBudget = "image_attempt_budget"

// FeatureUpstreamInsecureEgress is the core capability that gates a published
// relaxed upstream egress policy. A core without it would keep the deployment
// default, so the control plane refuses the override until every serving core
// declares it.
const FeatureUpstreamInsecureEgress = "upstream_insecure_egress"

// FeatureUpstreamMultiBinding is the core capability that lets one upstream
// model serve several system models. A core without it rejects a snapshot that
// repeats an (upstream_id, upstream_model_id) pair across bindings.
const FeatureUpstreamMultiBinding = "upstream_multi_binding"

type Admin struct {
	ID             string `json:"id"`
	Username       string `json:"username"`
	PasswordHash   string `json:"-"`
	SessionVersion int    `json:"-"`
	// Archive keeps the administrator row and its OIDC identity recoverable.
	// ArchivedAt is null for every live administrator.
	ArchivedAt    *time.Time `json:"-"`
	ArchivedBy    *string    `json:"-"`
	ArchiveReason *string    `json:"-"`
}
type Billing struct {
	Input         *float64    `json:"input_usd_per_mtok"`
	Cached        *float64    `json:"cached_input_usd_per_mtok"`
	CacheWrite    *float64    `json:"cache_write_usd_per_mtok"`
	AudioIn       *float64    `json:"audio_input_usd_per_mtok"`
	AudioOut      *float64    `json:"audio_output_usd_per_mtok"`
	Reasoning     *float64    `json:"reasoning_usd_per_mtok"`
	Output        *float64    `json:"output_usd_per_mtok"`
	ImageIn       *float64    `json:"image_input_usd_per_mtok"`
	CachedImageIn *float64    `json:"cached_image_input_usd_per_mtok"`
	ImageOut      *float64    `json:"image_output_usd_per_mtok"`
	Tiers         []PriceTier `json:"tiers,omitempty"`
}

// PriceTier replaces the base rates once the prompt reaches ThresholdTokens.
type PriceTier struct {
	ThresholdTokens int64    `json:"threshold_tokens"`
	Input           *float64 `json:"input_usd_per_mtok"`
	Cached          *float64 `json:"cached_input_usd_per_mtok"`
	CacheWrite      *float64 `json:"cache_write_usd_per_mtok"`
	AudioIn         *float64 `json:"audio_input_usd_per_mtok"`
	AudioOut        *float64 `json:"audio_output_usd_per_mtok"`
	Reasoning       *float64 `json:"reasoning_usd_per_mtok"`
	Output          *float64 `json:"output_usd_per_mtok"`
	ImageIn         *float64 `json:"image_input_usd_per_mtok"`
	CachedImageIn   *float64 `json:"cached_image_input_usd_per_mtok"`
	ImageOut        *float64 `json:"image_output_usd_per_mtok"`
}
type Model struct {
	ID            string              `json:"model_id"`
	Enabled       bool                `json:"enabled"`
	Kind          string              `json:"kind"`
	Shutdown      *string             `json:"shutdown_date"`
	Billing       Billing             `json:"billing"`
	BillingState  *PriceRevisionState `json:"billing_state,omitempty"`
	BillingLocked *bool               `json:"billing_locked,omitempty"`
	ConfirmLocked *bool               `json:"confirm_locked,omitempty"`
	// Archive keeps the model row and its price/usage facts recoverable.
	// ArchivedAt is null for every live row.
	ArchivedAt    *time.Time `json:"archived_at"`
	ArchivedBy    *string    `json:"archived_by"`
	ArchiveReason *string    `json:"archive_reason"`
	// BillingProvided distinguishes a metadata-only PUT from a request that
	// explicitly carried billing. It is never accepted from JSON.
	BillingProvided *bool            `json:"-"`
	Created         time.Time        `json:"created_at"`
	Updated         time.Time        `json:"updated_at"`
	TimelineVersion int64            `json:"timeline_version,omitempty"`
	CurrentPrice    *TimelineSegment `json:"current_price,omitempty"`
	NextChange      *time.Time       `json:"next_change,omitempty"`
	PricingGap      bool             `json:"pricing_gap"`
	// PriceLedgerID and PriceLedgerBoundAt report the model's current shared
	// ledger binding. They are written by the binding mutation, never by JSON.
	PriceLedgerID      *string    `json:"price_ledger_id,omitempty"`
	PriceLedgerBoundAt *time.Time `json:"price_ledger_bound_at,omitempty"`
	// The ledger summary lets the model list show a shared ledger once without
	// loading every scope.
	LedgerOverrideCount int `json:"ledger_override_count"`
	LedgerMappingCount  int `json:"ledger_mapping_count"`
}

// PriceRevisionState is the immutable revision currently published for a
// price profile. RevisionCreatedAt never changes for a given revision;
// UpdatedAt is when the owning profile row last changed.
type PriceRevisionState struct {
	Source            string     `json:"source"`
	SourceID          *string    `json:"source_id"`
	Locked            bool       `json:"locked"`
	PriceRevisionID   string     `json:"price_revision_id"`
	RevisionCreatedAt time.Time  `json:"revision_created_at"`
	UpdatedAt         time.Time  `json:"updated_at"`
	PricingVersion    int64      `json:"pricing_version,omitempty"`
	EffectiveFrom     *time.Time `json:"effective_from,omitempty"`
	NextChangeAt      *time.Time `json:"next_change_at,omitempty"`
	SegmentCount      int        `json:"segment_count,omitempty"`
}

// PriceProfile is one effective billing profile. Global profiles live on
// models; Scope is "upstream" for rows returned by Prices.
type PriceProfile struct {
	Billing
	PriceRevisionState
	ModelID         string           `json:"model_id"`
	UpstreamID      string           `json:"upstream_id"`
	Scope           string           `json:"scope,omitempty"`
	TimelineVersion int64            `json:"timeline_version,omitempty"`
	CurrentPrice    *TimelineSegment `json:"current_price,omitempty"`
	NextChange      *time.Time       `json:"next_change,omitempty"`
	PricingGap      bool             `json:"pricing_gap"`
}

// Capability binds one upstream-reported model ID to the global model it
// serves. The upstream receives UpstreamModelID verbatim; there is no separate
// name override.
type Capability struct {
	UpstreamModelID string `json:"upstream_model_id"`
	ModelID         string `json:"model_id"`
	// Tier is the binding's explicit routing tier; nil inherits the upstream's
	// default tier. The effective value is BindingTier(upstream.Tier, Tier).
	Tier *string `json:"tier"`
}

// UpstreamSource records who created an upstream. It is immutable after
// creation and never contains credentials.
type UpstreamSource struct {
	Type             string   `json:"type"`
	SystemAPIKeyID   *string  `json:"system_api_key_id,omitempty"`
	SystemAPIKeyName *string  `json:"system_api_key_name,omitempty"`
	HubKeyID         *string  `json:"hub_key_id,omitempty"`
	HubKeyName       *string  `json:"hub_key_name,omitempty"`
	HubProjectID     *string  `json:"hub_project_id,omitempty"`
	HubListingID     *string  `json:"hub_listing_id,omitempty"`
	HubChannelIDs    []string `json:"hub_channel_ids,omitempty"`
	HubModelIDs      []string `json:"hub_model_ids,omitempty"`
	Imported         bool     `json:"imported,omitempty"`
}

// Upstream lifecycle states accepted by the list query. Active is the default;
// all is reserved for the administrator session.
const (
	UpstreamStateActive   = "active"
	UpstreamStateArchived = "archived"
	UpstreamStateAll      = "all"
)

type Upstream struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	BaseURL   string `json:"base_url"`
	AuthStyle string `json:"auth_style"`
	Hint      string `json:"api_key_hint"`
	Masked    string `json:"api_key_masked"`
	LastFour  string `json:"api_key_last_four"`
	Enabled   bool   `json:"enabled"`
	// Tier is the canonical manual routing tier. Enabled remains the
	// management/catalog flag: blocked keeps syncing, disabled stops.
	Tier      string `json:"tier"`
	Connect   int    `json:"connect_timeout_ms"`
	FirstByte int    `json:"first_byte_timeout_ms"`
	Idle      int    `json:"idle_timeout_ms"`
	// ImageMaxAttempts bounds the attempts the image endpoints may make against
	// this upstream, including the first; 1 disables retries. The column is
	// not-null with a 1-10 range and a default of 1.
	ImageMaxAttempts int            `json:"image_max_attempts"`
	Models           []Capability   `json:"models"`
	Source           UpstreamSource `json:"source"`
	Created          time.Time      `json:"created_at"`
	Updated          time.Time      `json:"updated_at"`
	Ciphertext       []byte         `json:"-"`
	Nonce            []byte         `json:"-"`
	// EgressProxyIDs is the upstream's egress proxy pool. An empty pool is
	// direct egress; a non-empty pool never falls back to direct, and one
	// unavailable member only leaves the selection window. The slice is always
	// non-nil so the management payload carries [] rather than null.
	EgressProxyIDs []string `json:"egress_proxy_ids"`
	// EgressSelection picks a pool member: sticky (default), lru or
	// load_balance. It is meaningless for an empty pool.
	EgressSelection string `json:"egress_selection"`
	// RequestCompressionAlgorithm overrides the global default for this
	// upstream. nil means inherit; the compression level is always global.
	RequestCompressionAlgorithm *string `json:"request_compression_algorithm"`
	// WireProtocol fixes the OpenAI wire format the upstream speaks; nil keeps
	// the downstream endpoint's protocol and the existing pass-through path.
	WireProtocol *string `json:"wire_protocol"`
	// ProviderPreset is nullable management metadata naming the catalog entry
	// used to fill this upstream. Core ignores it; saved values stay concrete.
	ProviderPreset *string `json:"provider_preset,omitempty"`
	// Compatibility carries the bounded gateway-side request adaptations for
	// this upstream. An absent or empty object means no overrides.
	Compatibility json.RawMessage `json:"compatibility,omitempty"`
	// Archive keeps the row recoverable. ArchivedAt is null for every live row;
	// archived rows stay out of live reads until an explicit restore.
	ArchivedAt    *time.Time `json:"archived_at"`
	ArchivedBy    *string    `json:"archived_by"`
	ArchiveReason *string    `json:"archive_reason"`
	// RejectRepeatedUpstreamModel is request-scoped policy. When true, a
	// replace-set that repeats an upstream model ID is rejected unless the
	// serving fleet declares upstream_multi_binding. It is never persisted.
	RejectRepeatedUpstreamModel bool `json:"-"`
}

// UpstreamTrash is the recycle-bin projection. The counts describe the rows a
// restore keeps and a purge must either remove or refuse to cross.
type UpstreamTrash struct {
	Upstream
	BindingCount           int      `json:"binding_count"`
	RouteCount             int      `json:"route_count"`
	PriceOverrideCount     int      `json:"price_override_count"`
	EgressProxyNames       []string `json:"egress_proxy_names"`
	ExternalReferenceCount int      `json:"external_reference_count"`
}
type Key struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	Prefix      string     `json:"key_prefix"`
	Enabled     bool       `json:"enabled"`
	Allowed     []string   `json:"allowed_models"`
	MaxInflight int        `json:"max_inflight"`
	Created     time.Time  `json:"created_at"`
	LastUsed    *time.Time `json:"last_used_at"`
	Hash        []byte     `json:"-"`
	Plaintext   string     `json:"plaintext_key,omitempty"`
	// Archive keeps the key row, its hash and its affinity rows recoverable.
	// ArchivedAt is null for every live row.
	ArchivedAt    *time.Time `json:"archived_at"`
	ArchivedBy    *string    `json:"archived_by"`
	ArchiveReason *string    `json:"archive_reason"`
}
type SystemAPIKey struct {
	ID        string     `json:"id"`
	AdminID   string     `json:"-"`
	Name      string     `json:"name"`
	Scopes    []string   `json:"scopes"`
	Created   time.Time  `json:"created_at"`
	LastUsed  *time.Time `json:"last_used_at"`
	Revoked   *time.Time `json:"revoked_at"`
	Hash      []byte     `json:"-"`
	Plaintext string     `json:"key,omitempty"`
}
type AuthSettings struct {
	Revision               int64
	OIDCEnabled            bool
	IssuerURL              *string
	ClientID               *string
	ClientSecretCiphertext []byte
	ClientSecretNonce      []byte
	Scopes                 []string
	LocalLoginEnabled      bool
	SessionTTLHours        int
	UpdatedAt              time.Time
	UpdatedBy              *string
}

// FeatureState is the persisted half of one product feature. Metadata lives in
// the compiled registry; revision drives optimistic writes.
type FeatureState struct {
	Key       string          `json:"key"`
	Value     json.RawMessage `json:"value"`
	Revision  int64           `json:"revision"`
	UpdatedAt time.Time       `json:"updated_at"`
	UpdatedBy *string         `json:"updated_by"`
}
type OIDCBinding struct {
	Issuer  string    `json:"issuer"`
	Subject string    `json:"subject"`
	BoundAt time.Time `json:"bound_at"`
	AdminID string    `json:"-"`
}
type AuthFlow struct {
	ID                     string
	StateHash              []byte
	Nonce                  string
	PKCEVerifierCiphertext []byte
	PKCEVerifierNonce      []byte
	Mode                   string
	AdminID                *string
	ReturnTo               *string
	ExpiresAt              time.Time
	ConsumedAt             *time.Time
}
type Audit struct {
	ID         string          `json:"id"`
	Actor      string          `json:"actor"`
	Action     string          `json:"action"`
	TargetType string          `json:"target_type"`
	TargetID   *string         `json:"target_id"`
	Payload    json.RawMessage `json:"payload"`
	ClientIP   *string         `json:"client_ip"`
	Created    time.Time       `json:"created_at"`
}
type Cursor struct {
	Time time.Time `json:"t"`
	ID   string    `json:"id"`
}

// EgressProxy is one outbound proxy profile. Transport and TLS carry the
// closed, non-secret option objects. Credentials are write-only: only
// EgressProxyCredential can reveal them and neither the ciphertext nor the
// plaintext is part of this JSON shape.
type EgressProxy struct {
	ID             string          `json:"id"`
	Name           string          `json:"name"`
	Source         string          `json:"source"`
	SubscriptionID *string         `json:"subscription_id,omitempty"`
	NodeKey        string          `json:"node_key,omitempty"`
	SourceName     *string         `json:"source_name,omitempty"`
	SourceState    string          `json:"source_state"`
	LastSeenAt     *time.Time      `json:"last_seen_at,omitempty"`
	Protocol       string          `json:"protocol"`
	Server         string          `json:"server"`
	Port           int             `json:"port"`
	Transport      json.RawMessage `json:"transport,omitempty"`
	TLS            json.RawMessage `json:"tls,omitempty"`
	Enabled        bool            `json:"enabled"`
	Effective      bool            `json:"effective_enabled"`
	RuntimeState   string          `json:"runtime_state"`
	SwapPhase      *string         `json:"swap_phase"`
	InboundPort    int             `json:"inbound_port"`
	HasInboundPort bool            `json:"has_inbound_port"`
	LastError      *string         `json:"last_error"`
	HasCredentials bool            `json:"has_credentials"`
	Created        time.Time       `json:"created_at"`
	Updated        time.Time       `json:"updated_at"`
	RetiredAt      *time.Time      `json:"-"`
	RetiredBy      *string         `json:"-"`
	RetireReason   *string         `json:"-"`
	Ciphertext     []byte          `json:"-"`
	Nonce          []byte          `json:"-"`
}

// EgressProxyState is the runtime projection the reconciler owns. The control
// plane writes it through SetEgressProxyState instead of the profile save path
// so a reconcile result never races the admin's desired state.
type EgressProxyState struct {
	RuntimeState string
	SwapPhase    *string
	LastError    *string
}

// ProxySubscription is one imported subscription. The URL is a credential:
// only the store's encrypted columns and the validator may see it in plaintext.
type ProxySubscription struct {
	ID                  string     `json:"id"`
	Name                string     `json:"name"`
	URLFingerprint      []byte     `json:"-"`
	URLCiphertext       []byte     `json:"-"`
	URLNonce            []byte     `json:"-"`
	IntervalSeconds     int        `json:"interval_seconds"`
	Enabled             bool       `json:"enabled"`
	LastRefreshAt       *time.Time `json:"last_refresh_at,omitempty"`
	LastSuccessAt       *time.Time `json:"last_success_at,omitempty"`
	LastError           *string    `json:"last_error,omitempty"`
	ConsecutiveFailures int        `json:"consecutive_failures"`
	Created             time.Time  `json:"created_at"`
	Updated             time.Time  `json:"updated_at"`
	RetiredAt           *time.Time `json:"-"`
	RetiredBy           *string    `json:"-"`
	RetireReason        *string    `json:"-"`
}

// ScheduledTask is one durable recurring task. NextRunAt is null while the
// task is disabled; LeaseUntil is the single-execution guard.
type ScheduledTask struct {
	Key                 string     `json:"key"`
	Kind                string     `json:"kind"`
	SubjectID           *string    `json:"subject_id"`
	IntervalSeconds     int        `json:"interval_seconds"`
	CronExpression      string     `json:"cron_expression"`
	Enabled             bool       `json:"enabled"`
	NextRunAt           *time.Time `json:"next_run_at"`
	LeaseUntil          *time.Time `json:"lease_until,omitempty"`
	LastStartedAt       *time.Time `json:"last_started_at,omitempty"`
	LastFinishedAt      *time.Time `json:"last_finished_at,omitempty"`
	LastStatus          *string    `json:"last_status,omitempty"`
	LastError           *string    `json:"last_error,omitempty"`
	ConsecutiveFailures int        `json:"consecutive_failures"`
	Created             time.Time  `json:"created_at"`
	Updated             time.Time  `json:"updated_at"`
}

type ScheduledTaskRun struct {
	ID         string          `json:"id"`
	TaskKey    string          `json:"task_key"`
	Trigger    string          `json:"trigger"`
	Status     string          `json:"status"`
	StartedAt  time.Time       `json:"started_at"`
	FinishedAt *time.Time      `json:"finished_at,omitempty"`
	Summary    json.RawMessage `json:"summary"`
	Error      *string         `json:"error,omitempty"`
}

// PortRange is the configured pool of internal SOCKS5 inbound ports. A profile
// keeps its port for the lifetime of its row.
type PortRange struct {
	Min int
	Max int
}

type Repository interface {
	Ping(context.Context) error
	AdminByUsername(context.Context, string) (Admin, error)
	AdminByID(context.Context, string) (Admin, error)
	InvalidateSession(context.Context, string, Audit) error
	AuthSettings(context.Context) (AuthSettings, error)
	SaveAuthSettings(context.Context, AuthSettings, int64, bool, string, Audit) (AuthSettings, error)
	OIDCBinding(context.Context, string) (OIDCBinding, error)
	OIDCBindingAny(context.Context) (OIDCBinding, error)
	ReplaceOIDCBinding(context.Context, string, string, string, Audit) (int, error)
	CreateAuthFlow(context.Context, AuthFlow) error
	AuthFlow(context.Context, []byte) (AuthFlow, error)
	ConsumeAuthFlow(context.Context, string, time.Time) error
	Models(context.Context) ([]Model, error)
	Model(context.Context, string) (Model, error)
	ModelIncludingArchived(context.Context, string) (Model, error)
	SaveModel(context.Context, Model, bool, Audit) (Model, error)
	SaveModelWithLedger(context.Context, Model, bool, *string, Audit) (Model, error)
	BindModelToLedger(context.Context, string, string, Audit) (time.Time, error)
	ArchiveModel(context.Context, string, *string, Audit) (Model, error)
	RestoreModel(context.Context, string, *string, Audit) (Model, error)
	PurgeModel(context.Context, string, *string, Audit) error
	Delete(context.Context, string, string, Audit) error
	Upstreams(context.Context) ([]Upstream, error)
	Upstream(context.Context, string) (Upstream, error)
	ArchivedUpstreams(context.Context) ([]UpstreamTrash, error)
	UpstreamsByState(context.Context, string) ([]Upstream, error)
	UpstreamNames(context.Context, []string) ([]UpstreamName, error)
	UpstreamIncludingArchived(context.Context, string) (Upstream, error)
	ArchiveUpstream(context.Context, string, *string, Audit) (Upstream, error)
	RestoreUpstream(context.Context, string, *string, Audit, bool) (Upstream, error)
	PurgeUpstream(context.Context, string, *string, Audit) error
	SaveUpstream(context.Context, Upstream, bool, Audit, bool) (Upstream, error)
	Keys(context.Context) ([]Key, error)
	Key(context.Context, string) (Key, error)
	KeyIncludingArchived(context.Context, string) (Key, error)
	SaveKey(context.Context, Key, bool, Audit) (Key, error)
	ArchiveKey(context.Context, string, *string, Audit) (Key, error)
	RestoreKey(context.Context, string, *string, Audit) (Key, error)
	PurgeKey(context.Context, string, *string, Audit) error
	Audits(context.Context, *Cursor, int) ([]Audit, error)
	RecordAudit(context.Context, Audit) error
	StreamUsageInjection(context.Context) (bool, error)
	SetStreamUsageInjection(context.Context, bool, Audit) error
	UpstreamEgress(context.Context) (bool, bool, error)
	SetUpstreamEgress(context.Context, *bool, Audit, func([]Upstream) ([]UpstreamEgressConflict, error)) ([]UpstreamEgressConflict, error)
	BusinessTimezone(context.Context) (string, bool, error)
	SetBusinessTimezone(context.Context, string, Audit) error
	SetDataPlaneSettings(context.Context, bool, *string, *string, *int64, *int64, Audit) error
	RequestCompressionDefaults(context.Context) (RequestCompressionDefaults, error)
	AffinityPreferences(context.Context) (AffinityPreferences, error)
	SetRequestCompressionDefaults(context.Context, RequestCompressionDefaults, Audit) error
	FeatureStates(context.Context) (map[string]FeatureState, error)
	SetFeatureState(context.Context, string, json.RawMessage, int64, string, Audit) (FeatureState, error)
	SeedFeatureState(context.Context, string, json.RawMessage) error
	EgressProxies(context.Context) ([]EgressProxy, error)
	EgressProxy(context.Context, string) (EgressProxy, error)
	SaveEgressProxy(context.Context, EgressProxy, bool, PortRange, Audit) (EgressProxy, error)
	RetireEgressProxy(context.Context, string, *string, Audit) (EgressProxy, error)
	PurgeEgressProxy(context.Context, string, *string, Audit) error
	SetEgressProxyState(context.Context, string, EgressProxyState, Audit) error
	EgressProxyCredential(context.Context, string, []byte) (json.RawMessage, error)
}
