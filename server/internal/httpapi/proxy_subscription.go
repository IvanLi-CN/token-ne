package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/proxysub"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

type proxySubscriptionInput struct {
	Name            string          `json:"name"`
	URL             string          `json:"url"`
	Enabled         bool            `json:"enabled"`
	CronExpression  json.RawMessage `json:"cron_expression"`
	IntervalSeconds json.RawMessage `json:"interval_seconds"`
}

type proxySubscriptionView struct {
	ID                  string     `json:"id"`
	Name                string     `json:"name"`
	URL                 string     `json:"url"`
	HasURL              bool       `json:"has_url"`
	IntervalSeconds     int        `json:"interval_seconds"`
	CronExpression      string     `json:"cron_expression"`
	Enabled             bool       `json:"enabled"`
	LastRefreshAt       *time.Time `json:"last_refresh_at"`
	LastSuccessAt       *time.Time `json:"last_success_at"`
	LastError           *string    `json:"last_error"`
	ConsecutiveFailures int        `json:"consecutive_failures"`
	NextRunAt           *time.Time `json:"next_run_at"`
	NodeCount           int        `json:"node_count"`
	Created             time.Time  `json:"created_at"`
	Updated             time.Time  `json:"updated_at"`
}

func (a *API) subscriptionService() (*proxysub.Service, bool) {
	s, ok := a.repo.(proxysub.Store)
	if !ok {
		return nil, false
	}
	return &proxysub.Service{Store: s, MasterKey: a.cfg.MasterKey, AllowPrivate: a.cfg.AllowPrivateUpstreams, Metrics: a.metrics,
		Timezone: a.cfg.Timezone, TimezoneSet: a.cfg.TimezoneSet}, true
}

func (a *API) proxySubscriptionView(r *http.Request, p store.ProxySubscription) proxySubscriptionView {
	var task *store.ScheduledTask
	if repo, ok := a.repo.(interface {
		ScheduledTask(context.Context, string) (store.ScheduledTask, error)
	}); ok {
		if value, err := repo.ScheduledTask(r.Context(), store.ProxySubscriptionTaskKey()); err == nil {
			task = &value
		}
	}
	var count *int
	if repo, ok := a.repo.(interface {
		ProxySubscriptionNodeCount(context.Context, string) (int, error)
	}); ok {
		if value, err := repo.ProxySubscriptionNodeCount(r.Context(), p.ID); err == nil {
			count = &value
		}
	}
	return a.proxySubscriptionViewBase(r, p, task, count)
}

func (a *API) proxySubscriptionViewBase(r *http.Request, p store.ProxySubscription, task *store.ScheduledTask, count *int) proxySubscriptionView {
	view := proxySubscriptionView{ID: p.ID, Name: p.Name, URL: "••••••", HasURL: len(p.URLCiphertext) > 0,
		IntervalSeconds: p.IntervalSeconds, Enabled: p.Enabled, LastRefreshAt: p.LastRefreshAt, LastSuccessAt: p.LastSuccessAt,
		LastError: p.LastError, ConsecutiveFailures: p.ConsecutiveFailures, Created: p.Created, Updated: p.Updated}
	if len(p.URLCiphertext) > 0 {
		if raw, err := auth.Decrypt(a.cfg.MasterKey, p.URLCiphertext, p.URLNonce); err == nil {
			view.URL = maskSubscriptionURL(string(raw))
		}
	}
	if count != nil {
		view.NodeCount = *count
	}
	if task != nil {
		if p.Enabled && task.Enabled {
			view.NextRunAt = task.NextRunAt
		}
		view.CronExpression = task.CronExpression
		view.IntervalSeconds = task.IntervalSeconds
	}
	return view
}

func (a *API) listProxySubscriptions(w http.ResponseWriter, r *http.Request) {
	repo, ok := a.repo.(interface {
		ProxySubscriptions(context.Context) ([]store.ProxySubscription, error)
		ScheduledTask(context.Context, string) (store.ScheduledTask, error)
		ProxySubscriptionNodeCounts(context.Context, []string) (map[string]int, error)
	})
	if !ok {
		fail(w, r, 503, "storage_unavailable", "proxy subscriptions are unavailable", nil)
		return
	}
	rows, err := repo.ProxySubscriptions(r.Context())
	if err != nil {
		a.egressError(w, r, err)
		return
	}
	ids := make([]string, len(rows))
	for i := range rows {
		ids[i] = rows[i].ID
	}
	var task *store.ScheduledTask
	if value, err := repo.ScheduledTask(r.Context(), store.ProxySubscriptionTaskKey()); err == nil {
		task = &value
	}
	counts, err := repo.ProxySubscriptionNodeCounts(r.Context(), ids)
	if err != nil {
		a.egressError(w, r, err)
		return
	}
	out := make([]proxySubscriptionView, len(rows))
	for i := range rows {
		var count *int
		if value, ok := counts[rows[i].ID]; ok {
			count = &value
		}
		out[i] = a.proxySubscriptionViewBase(r, rows[i], task, count)
	}
	writeJSON(w, 200, map[string]any{"data": out})
}

func (a *API) getProxySubscription(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "subscription_id") {
		return
	}
	repo, ok := a.repo.(interface {
		ProxySubscription(context.Context, string) (store.ProxySubscription, error)
	})
	if !ok {
		fail(w, r, 503, "storage_unavailable", "proxy subscriptions are unavailable", nil)
		return
	}
	p, err := repo.ProxySubscription(r.Context(), r.PathValue("subscription_id"))
	if err != nil {
		a.egressError(w, r, err)
		return
	}
	writeJSON(w, 200, a.proxySubscriptionView(r, p))
}

func (a *API) saveProxySubscription(w http.ResponseWriter, r *http.Request) {
	create := r.Method == "POST"
	if !create && !validUUID(w, r, "subscription_id") {
		return
	}
	var in proxySubscriptionInput
	if !decode(w, r, &in, "name", "enabled") {
		return
	}
	if len(in.CronExpression) > 0 || len(in.IntervalSeconds) > 0 {
		details := []Detail{}
		if len(in.CronExpression) > 0 {
			details = append(details, Detail{Path: "cron_expression", Reason: "must not be sent to the subscription API"})
		}
		if len(in.IntervalSeconds) > 0 {
			details = append(details, Detail{Path: "interval_seconds", Reason: "must not be sent to the subscription API"})
		}
		fail(w, r, 422, "validation_failed", "frequency is edited only through the scheduled task", details)
		return
	}
	repo, ok := a.repo.(interface {
		ProxySubscription(context.Context, string) (store.ProxySubscription, error)
		ProxySubscriptionByFingerprint(context.Context, []byte) (store.ProxySubscription, error)
		ScheduledTask(context.Context, string) (store.ScheduledTask, error)
		SaveProxySubscription(context.Context, store.ProxySubscription, bool, store.Audit) (store.ProxySubscription, error)
	})
	if !ok {
		fail(w, r, 503, "storage_unavailable", "proxy subscriptions are unavailable", nil)
		return
	}
	details := validateSubscriptionInput(in, create, a.cfg.AllowPrivateUpstreams)
	if len(details) > 0 {
		code := "validation_failed"
		for _, d := range details {
			if d.Path == "url" {
				code = "proxy_subscription_url_invalid"
				break
			}
		}
		fail(w, r, 422, code, "invalid proxy subscription", details)
		return
	}
	p := store.ProxySubscription{Name: in.Name, Enabled: in.Enabled, IntervalSeconds: 3600}
	var previous store.ProxySubscription
	if create {
		p.ID = uuid.NewString()
		if task, err := repo.ScheduledTask(r.Context(), store.ProxySubscriptionTaskKey()); err == nil {
			p.IntervalSeconds = task.IntervalSeconds
		}
	} else {
		old, err := repo.ProxySubscription(r.Context(), r.PathValue("subscription_id"))
		if err != nil {
			a.egressError(w, r, err)
			return
		}
		previous = old
		p = old
		p.Name, p.Enabled = in.Name, in.Enabled
	}
	rawURL := strings.TrimSpace(in.URL)
	if rawURL == "" && !create {
		p.URLCiphertext, p.URLNonce, p.URLFingerprint = previous.URLCiphertext, previous.URLNonce, previous.URLFingerprint
	} else {
		if rawURL == "" {
			fail(w, r, 422, "validation_failed", "subscription URL is required", detail("url", "is required"))
			return
		}
		ciphertext, nonce, err := auth.Encrypt(a.cfg.MasterKey, rawURL)
		if err != nil {
			fail(w, r, 500, "internal_error", "subscription URL encryption failed", nil)
			return
		}
		fingerprint := sha256.Sum256([]byte(rawURL))
		existing, err := repo.ProxySubscriptionByFingerprint(r.Context(), fingerprint[:])
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			a.egressError(w, r, err)
			return
		}
		if err == nil && existing.ID != p.ID {
			fail(w, r, 409, "proxy_subscription_url_exists", "this subscription URL already exists", nil)
			return
		}
		p.URLCiphertext, p.URLNonce, p.URLFingerprint = ciphertext, nonce, fingerprint[:]
	}
	action, status := "proxy_subscription.update", 200
	if create {
		action, status = "proxy_subscription.create", 201
	}
	audi := auditFor(r, action, "proxy_subscription", p.ID)
	audi.Payload, _ = json.Marshal(map[string]any{"name": p.Name, "enabled": p.Enabled, "interval_seconds": p.IntervalSeconds})
	saved, err := repo.SaveProxySubscription(r.Context(), p, create, audi)
	if err != nil {
		a.egressError(w, r, err)
		return
	}
	writeJSON(w, status, a.proxySubscriptionView(r, saved))
}

func validateSubscriptionInput(in proxySubscriptionInput, create, allowPrivate bool) []Detail {
	var details []Detail
	if !validName(in.Name, 100) {
		details = append(details, Detail{Path: "name", Reason: "must contain 1 to 100 characters without control characters"})
	}
	rawURL := strings.TrimSpace(in.URL)
	if strings.Contains(rawURL, "••") {
		details = append(details, Detail{Path: "url", Reason: "must not contain the masked URL; send an empty string to keep the stored URL"})
	} else if rawURL != "" {
		u, err := url.Parse(rawURL)
		if err != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") {
			details = append(details, Detail{Path: "url", Reason: "must be an http(s) URL"})
		} else if !allowPrivate && u.Scheme != "https" {
			details = append(details, Detail{Path: "url", Reason: "must use https unless ALLOW_PRIVATE_UPSTREAMS is enabled"})
		}
	}
	if create && rawURL == "" {
		details = append(details, Detail{Path: "url", Reason: "is required"})
	}
	return details
}

func (a *API) deleteProxySubscription(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "subscription_id") {
		return
	}
	repo, ok := a.repo.(interface {
		RetireProxySubscription(context.Context, string, *string, store.Audit) (store.ProxySubscription, error)
	})
	if !ok {
		fail(w, r, 503, "storage_unavailable", "proxy subscriptions are unavailable", nil)
		return
	}
	id := r.PathValue("subscription_id")
	if _, err := repo.RetireProxySubscription(r.Context(), id, nil, auditFor(r, "proxy_subscription.retire", "proxy_subscription", id)); err != nil {
		a.egressError(w, r, err)
		return
	}
	w.WriteHeader(204)
}

func (a *API) purgeProxySubscription(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "subscription_id") {
		return
	}
	reason, ok := readLifecycleReason(w, r)
	if !ok {
		return
	}
	repo, ok := a.repo.(interface {
		PurgeProxySubscription(context.Context, string, *string, store.Audit) error
	})
	if !ok {
		fail(w, r, 503, "storage_unavailable", "proxy subscriptions are unavailable", nil)
		return
	}
	id := r.PathValue("subscription_id")
	if err := repo.PurgeProxySubscription(r.Context(), id, reason, auditFor(r, "proxy_subscription.purge", "proxy_subscription", id)); err != nil {
		var conflict *store.ReferenceConflict
		if errors.As(err, &conflict) {
			fail(w, r, 409, "proxy_subscription_bound", "a subscription node is still bound by an upstream", referenceDetails(conflict.Refs))
			return
		}
		a.egressError(w, r, err)
		return
	}
	w.WriteHeader(204)
}

func (a *API) validateProxySubscription(w http.ResponseWriter, r *http.Request) {
	var in struct {
		URL string `json:"url"`
	}
	if !decode(w, r, &in, "url") {
		return
	}
	service, ok := a.subscriptionService()
	if !ok {
		fail(w, r, 503, "storage_unavailable", "proxy subscriptions are unavailable", nil)
		return
	}
	ctx, cancel := manualRefreshContext(w, r)
	defer cancel()
	format, nodes, issues, err := service.Validate(ctx, strings.TrimSpace(in.URL))
	if err != nil {
		a.writeRefreshError(w, r, err)
		return
	}
	writeJSON(w, 200, proxyImportView{Format: string(format), Entries: proxyImportEntries(nodes, issues)})
}

func (a *API) refreshProxySubscription(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "subscription_id") {
		return
	}
	service, ok := a.subscriptionService()
	if !ok {
		fail(w, r, 503, "storage_unavailable", "proxy subscriptions are unavailable", nil)
		return
	}
	id := r.PathValue("subscription_id")
	ctx, cancel := manualRefreshContext(w, r)
	defer cancel()
	result, err := service.Refresh(ctx, id, auditFor(r, "proxy_subscription.refresh", "proxy_subscription", id))
	if err != nil {
		a.writeRefreshError(w, r, err)
		return
	}
	p, err := a.repo.(interface {
		ProxySubscription(context.Context, string) (store.ProxySubscription, error)
	}).ProxySubscription(r.Context(), id)
	if err != nil {
		a.egressError(w, r, err)
		return
	}
	if result.Run.FinishedAt == nil {
		finished := time.Now().UTC()
		result.Run.FinishedAt = &finished
	}
	writeJSON(w, 200, map[string]any{"run": result.Run, "subscription": a.proxySubscriptionView(r, p)})
}

const manualRefreshTimeout = 60 * time.Second

// A manual global task refresh walks every enabled subscription serially, so
// its budget must not be the per-subscription 60s request budget.
const manualBatchTimeout = 5 * time.Minute

// manualRefreshContext keeps the documented 60s budget usable under the API
// server's 30s WriteTimeout by extending only this response's write deadline.
func manualRefreshContext(w http.ResponseWriter, r *http.Request) (context.Context, context.CancelFunc) {
	return manualRefreshContextWithTimeout(w, r, manualRefreshTimeout)
}

func manualRefreshContextWithTimeout(w http.ResponseWriter, r *http.Request, timeout time.Duration) (context.Context, context.CancelFunc) {
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(timeout + 30*time.Second))
	return context.WithTimeout(r.Context(), timeout)
}

func (a *API) writeRefreshError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, store.ErrNotFound) {
		fail(w, r, 404, "not_found", "subscription not found", nil)
		return
	}
	if errors.Is(err, context.DeadlineExceeded) {
		fail(w, r, 504, "proxy_subscription_fetch_timeout", "subscription request timed out", detail("url", "timed out"))
		return
	}
	code := proxysub.Code(err)
	if code == "" {
		a.egressError(w, r, err)
		return
	}
	status := 422
	switch code {
	case "proxy_subscription_running":
		status = 409
	case "proxy_subscription_fetch_failed", "proxy_subscription_redirect_limit":
		status = 502
	case "proxy_subscription_fetch_timeout":
		status = 504
	case "payload_too_large":
		status = 413
	case "proxy_subscription_apply_failed":
		status = 500
	case "proxy_subscription_url_invalid", "proxy_subscription_parse_failed", "proxy_subscription_empty", "proxy_subscription_too_many_nodes":
		status = 422
	}
	if code == "proxy_subscription_running" {
		fail(w, r, status, code, proxysub.SafeMessage(err), nil)
		return
	}
	fail(w, r, status, code, proxysub.SafeMessage(err), []Detail{{Path: "url", Reason: proxysub.SafeMessage(err)}})
}

// revealProxySubscriptionURL returns the stored URL only on an explicit admin
// action. The list/detail projections stay domain-masked, and the response is
// covered by the API-wide no-store header.
func (a *API) revealProxySubscriptionURL(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "subscription_id") {
		return
	}
	repo, ok := a.repo.(interface {
		ProxySubscriptionURL(context.Context, string, []byte) (string, error)
	})
	if !ok {
		fail(w, r, 503, "storage_unavailable", "proxy subscriptions are unavailable", nil)
		return
	}
	id := r.PathValue("subscription_id")
	raw, err := repo.ProxySubscriptionURL(r.Context(), id, a.cfg.MasterKey)
	if err != nil {
		a.egressError(w, r, err)
		return
	}
	if err := a.repo.RecordAudit(r.Context(), auditFor(r, "proxy_subscription.reveal_url", "proxy_subscription", id)); err != nil {
		a.egressError(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]string{"url": raw})
}

// maskSubscriptionURL keeps the scheme, host and non-default port so an admin
// can tell subscriptions apart, while hiding the path, query and fragment that
// normally carry the token.
func maskSubscriptionURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "••••••"
	}
	return u.Scheme + "://" + u.Host + "/••••••"
}
