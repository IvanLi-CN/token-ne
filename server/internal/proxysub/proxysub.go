// Package proxysub fetch, parses and applies proxy subscriptions and schedules
// their periodic refresh.
package proxysub

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/businesstime"
	"github.com/IvanLi-CN/token-ne/server/internal/metrics"
	"github.com/IvanLi-CN/token-ne/server/internal/proxyimport"
	"github.com/IvanLi-CN/token-ne/server/internal/schedule"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

const (
	// FetchTimeout bounds one subscription request.
	FetchTimeout = 10 * time.Second
	// MaxBodyBytes bounds one subscription response.
	MaxBodyBytes = 2 << 20
	// MaxNodes bounds one parsed subscription.
	MaxNodes = 1000
	// TaskKind is the only scheduler kind in this release.
	TaskKind = "proxy.subscription.refresh"
	// RefreshLease bounds one refresh before another process may retry.
	RefreshLease = 10 * time.Minute
)

// fetchSlots bounds concurrent outbound subscription requests across scheduled
// refreshes and interactive validation previews.
var fetchSlots = make(chan struct{}, 4)

// Error is a stable, credential-free refresh failure.
type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Message }

func errf(code, format string, args ...any) error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// Store is the persistence surface the refresher needs.
type Store interface {
	ProxySubscription(context.Context, string) (store.ProxySubscription, error)
	ProxySubscriptions(context.Context) ([]store.ProxySubscription, error)
	ProxySubscriptionURL(context.Context, string, []byte) (string, error)
	ApplyProxySubscriptionRefresh(context.Context, string, []proxyimport.Node, int, []byte, store.Audit) (store.ProxySubscriptionRefreshResult, error)
	RecordProxySubscriptionRefresh(context.Context, string, bool, *string, store.Audit) error
	FinishScheduledTask(context.Context, string, bool, *string, *time.Time, *time.Time, bool, store.Audit) error
	RenewScheduledTaskLease(context.Context, string, time.Duration, time.Time) error
	ClaimScheduledTask(context.Context, string, time.Duration) (store.ScheduledTask, bool, error)
	ClaimDueScheduledTask(context.Context, string, time.Duration) (store.ScheduledTask, bool, error)
	StartScheduledTaskRun(context.Context, string, string) (store.ScheduledTaskRun, error)
	FinishScheduledTaskRun(context.Context, string, string, any, *string) error
	CleanupScheduledTaskRuns(context.Context, time.Time) error
	BusinessTimezone(context.Context) (string, bool, error)
}

// Service owns subscription fetching and diff application.
type Service struct {
	Store        Store
	MasterKey    []byte
	AllowPrivate bool
	Metrics      *metrics.Registry
	// Timezone and TimezoneSet are the deployment default business timezone;
	// a stored setting overrides them when resolving cron wall-clock times.
	Timezone    string
	TimezoneSet bool
}

// RefreshResult is one refresh attempt and its diff summary.
type RefreshResult struct {
	Run    store.ScheduledTaskRun
	Result store.ProxySubscriptionRefreshResult
	Format proxyimport.Format
}

// Validate fetches and parses a candidate subscription without touching the
// database. It is used by the create/update preview endpoint.
func (s *Service) Validate(ctx context.Context, rawURL string) (proxyimport.Format, []proxyimport.Node, []proxyimport.Issue, error) {
	return s.fetch(ctx, rawURL)
}

// Refresh manually refreshes one subscription. It takes the global
// subscription-update lease, so a concurrent scheduled or manual run returns
// ErrRunning. The execution is recorded under the single subscription-update
// task, never as a per-subscription task.
func (s *Service) Refresh(ctx context.Context, subscriptionID string, audit store.Audit) (RefreshResult, error) {
	sub, err := s.Store.ProxySubscription(ctx, subscriptionID)
	if err != nil {
		return RefreshResult{}, err
	}
	return s.refresh(ctx, sub, "manual", audit, false, store.ScheduledTask{})
}

// RefreshAll runs the global subscription-update task once. A scheduled run
// updates every enabled subscription; a manual run uses the same path.
func (s *Service) RefreshAll(ctx context.Context, audit store.Audit) (RefreshResult, error) {
	return s.refreshAll(ctx, "manual", audit, false, store.ScheduledTask{})
}

func (s *Service) refresh(ctx context.Context, sub store.ProxySubscription, trigger string, audit store.Audit, claimed bool, claimedTask store.ScheduledTask) (out RefreshResult, retErr error) {
	// A refresh writes several audit facts in separate transactions. Clearing the
	// pre-generated request audit ID lets each transaction allocate its own row.
	audit.ID = ""
	task, err := s.claim(ctx, claimed, claimedTask)
	if err != nil {
		return RefreshResult{}, err
	}
	taskKey := store.ProxySubscriptionTaskKey()
	audit.Payload, _ = json.Marshal(map[string]string{"trigger": trigger})
	run, err := s.Store.StartScheduledTaskRun(ctx, taskKey, trigger)
	if err != nil {
		next := task.NextRunAt
		if trigger == "scheduled" {
			next = s.nextRun(ctx, task, trigger, false, time.Now())
		}
		message := "scheduled task run could not be started"
		_ = s.finishTask(ctx, taskKey, false, &message, next, task.LastStartedAt, trigger != "scheduled", audit)
		return RefreshResult{}, err
	}
	result, format, refreshErr := s.refreshOne(ctx, sub, trigger, audit)
	success := refreshErr == nil
	// A single-subscription manual run must leave the global schedule alone: an
	// already-due slot still belongs to the batch refresh for other subscriptions.
	next := task.NextRunAt
	if trigger == "scheduled" {
		next = s.nextRun(ctx, task, trigger, success, time.Now())
	}
	var lastError *string
	if refreshErr != nil {
		message := refreshErr.Error()
		lastError = &message
		_ = s.finishRun(ctx, run.ID, "failed", map[string]any{}, &message)
		run.Status = "failed"
	} else {
		summary := map[string]any{
			"mode":            "single",
			"subscription_id": sub.ID,
			"discovered":      result.Discovered,
			"added":           result.Added,
			"updated":         result.Updated,
			"missing":         result.Missing,
			"rejected":        result.Rejected,
		}
		_ = s.finishRun(ctx, run.ID, "succeeded", summary, nil)
		run.Status = "succeeded"
		run.Summary, _ = json.Marshal(summary)
	}
	_ = s.finishTask(ctx, taskKey, success, lastError, next, task.LastStartedAt, success || trigger != "scheduled", audit)
	return RefreshResult{Run: run, Result: result, Format: format}, refreshErr
}

func (s *Service) refreshAll(ctx context.Context, trigger string, audit store.Audit, claimed bool, claimedTask store.ScheduledTask) (out RefreshResult, retErr error) {
	audit.ID = ""
	task, err := s.claim(ctx, claimed, claimedTask)
	if err != nil {
		return RefreshResult{}, err
	}
	taskKey := store.ProxySubscriptionTaskKey()
	run, err := s.Store.StartScheduledTaskRun(ctx, taskKey, trigger)
	if err != nil {
		next := s.nextRun(ctx, task, trigger, false, time.Now())
		message := "scheduled task run could not be started"
		_ = s.finishTask(ctx, taskKey, false, &message, next, task.LastStartedAt, trigger != "scheduled", audit)
		return RefreshResult{}, err
	}
	subs, err := s.Store.ProxySubscriptions(ctx)
	if err != nil {
		message := "subscriptions are unavailable"
		_ = s.finishRun(ctx, run.ID, "failed", map[string]any{}, &message)
		_ = s.finishTask(ctx, taskKey, false, &message, s.nextRun(ctx, task, trigger, false, time.Now()), task.LastStartedAt, trigger != "scheduled", audit)
		run.Status = "failed"
		run.Error = &message
		return RefreshResult{Run: run}, err
	}
	aggregate := store.ProxySubscriptionRefreshResult{}
	total, succeeded, failed := 0, 0, 0
	interrupted := false
	var firstError *string
	for _, sub := range subs {
		if !sub.Enabled {
			continue
		}
		if ctx.Err() != nil {
			interrupted = true
			if firstError == nil {
				message := "subscription refresh was interrupted"
				firstError = &message
			}
			break
		}
		total++
		if task.LastStartedAt != nil {
			if err := s.renewLease(ctx, taskKey, RefreshLease, *task.LastStartedAt); err != nil {
				if firstError == nil {
					message := "subscription refresh lease was lost"
					firstError = &message
				}
				failed++
				break
			}
		}
		subAudit := audit
		subAudit.TargetType = "proxy_subscription"
		subAudit.TargetID = &sub.ID
		result, _, err := s.refreshOne(ctx, sub, trigger, subAudit)
		aggregate.Discovered += result.Discovered
		aggregate.Added += result.Added
		aggregate.Updated += result.Updated
		aggregate.Missing += result.Missing
		aggregate.Rejected += result.Rejected
		if err != nil {
			failed++
			if firstError == nil {
				message := err.Error()
				firstError = &message
			}
		} else {
			succeeded++
		}
	}
	now := time.Now()
	success := failed == 0 && !interrupted
	next := s.nextRun(ctx, task, trigger, success, now)
	summary := map[string]any{
		"mode":          "all",
		"subscriptions": total,
		"succeeded":     succeeded,
		"failed":        failed,
		"discovered":    aggregate.Discovered,
		"added":         aggregate.Added,
		"updated":       aggregate.Updated,
		"missing":       aggregate.Missing,
		"rejected":      aggregate.Rejected,
	}
	_ = s.finishRun(ctx, run.ID, map[bool]string{true: "succeeded", false: "failed"}[success], summary, firstError)
	_ = s.finishTask(ctx, taskKey, success, firstError, next, task.LastStartedAt, success || trigger != "scheduled", audit)
	run.Status = map[bool]string{true: "succeeded", false: "failed"}[success]
	run.Summary, _ = json.Marshal(summary)
	if firstError != nil {
		retErr = errf("proxy_subscription_batch_failed", "%s", *firstError)
	}
	out = RefreshResult{Run: run, Result: aggregate}
	return out, retErr
}

func (s *Service) claim(ctx context.Context, claimed bool, claimedTask store.ScheduledTask) (store.ScheduledTask, error) {
	if claimed {
		return claimedTask, nil
	}
	task, ok, err := s.Store.ClaimScheduledTask(ctx, store.ProxySubscriptionTaskKey(), RefreshLease)
	if err != nil {
		return store.ScheduledTask{}, err
	}
	if !ok {
		if s.Metrics != nil {
			s.Metrics.ScheduledTaskLeaseConflict(TaskKind)
		}
		return store.ScheduledTask{}, errf("proxy_subscription_running", "subscription refresh is already running")
	}
	return task, nil
}

func (s *Service) nextRun(ctx context.Context, task store.ScheduledTask, trigger string, success bool, now time.Time) *time.Time {
	if !task.Enabled {
		return nil
	}
	if trigger == "scheduled" {
		if !success {
			value := now.Add(backoff(task.ConsecutiveFailures, time.Duration(task.IntervalSeconds)*time.Second))
			return &value
		}
		return s.nextScheduled(ctx, task, now)
	}
	if task.NextRunAt != nil && task.NextRunAt.After(now) {
		return task.NextRunAt
	}
	return s.nextScheduled(ctx, task, now)
}

// zone resolves the business timezone. A settings read failure keeps the
// refresh on UTC rather than failing a completed run: the schedule phase is
// corrected by the next settings save, which recomputes every task.
func (s *Service) zone(ctx context.Context) *time.Location {
	projection, err := businesstime.Resolve(ctx, s.Store, s.Timezone, s.TimezoneSet)
	if err != nil {
		return time.UTC
	}
	return projection.Location
}

func fetchFailureClass(class string) bool {
	switch class {
	case "proxy_subscription_url_invalid", "proxy_subscription_fetch_failed", "proxy_subscription_fetch_timeout",
		"proxy_subscription_redirect_limit", "payload_too_large", "proxy_subscription_parse_failed",
		"proxy_subscription_empty", "proxy_subscription_too_many_nodes":
		return true
	default:
		return false
	}
}

func (s *Service) refreshOne(ctx context.Context, sub store.ProxySubscription, trigger string, audit store.Audit) (out store.ProxySubscriptionRefreshResult, format proxyimport.Format, retErr error) {
	started := time.Now()
	defer func() {
		if s.Metrics == nil {
			return
		}
		result := "succeeded"
		if retErr != nil {
			result = "failed"
		}
		s.Metrics.ProxySubscriptionRefresh(result, trigger, time.Since(started),
			out.Discovered, out.Added, out.Updated, out.Missing, out.Rejected)
		if retErr != nil {
			class := Code(retErr)
			if fetchFailureClass(class) {
				s.Metrics.ProxySubscriptionFetchError(class)
			}
		}
	}()
	audit.Payload, _ = json.Marshal(map[string]string{"trigger": trigger})
	fail := func(cause error) (store.ProxySubscriptionRefreshResult, proxyimport.Format, error) {
		message := cause.Error()
		_ = s.recordRefresh(ctx, sub.ID, false, &message, audit)
		return store.ProxySubscriptionRefreshResult{}, "", cause
	}
	rawURL, err := s.Store.ProxySubscriptionURL(ctx, sub.ID, s.MasterKey)
	if err != nil {
		return fail(errf("proxy_subscription_fetch_failed", "subscription URL is unavailable"))
	}
	format, nodes, issues, err := s.fetch(ctx, rawURL)
	if err != nil {
		return fail(err)
	}
	out, err = s.Store.ApplyProxySubscriptionRefresh(ctx, sub.ID, nodes, len(issues), s.MasterKey, audit)
	if err != nil {
		if ctx.Err() != nil {
			return fail(errf("proxy_subscription_fetch_timeout", "subscription refresh budget was exhausted"))
		}
		return fail(errf("proxy_subscription_apply_failed", "subscription refresh could not be applied"))
	}
	return out, format, nil
}

// bookkeepingContext keeps audit/lease writes alive after a request deadline so
// a timed-out manual refresh does not leave its global lease stuck for 10 minutes.
func bookkeepingContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
}

func (s *Service) recordRefresh(ctx context.Context, id string, success bool, lastError *string, audit store.Audit) error {
	writeCtx, cancel := bookkeepingContext(ctx)
	defer cancel()
	return s.Store.RecordProxySubscriptionRefresh(writeCtx, id, success, lastError, audit)
}

func (s *Service) finishRun(ctx context.Context, runID, status string, summary any, errMessage *string) error {
	writeCtx, cancel := bookkeepingContext(ctx)
	defer cancel()
	return s.Store.FinishScheduledTaskRun(writeCtx, runID, status, summary, errMessage)
}

func (s *Service) finishTask(ctx context.Context, key string, success bool, lastError *string, next *time.Time, token *time.Time, preserveEdited bool, audit store.Audit) error {
	writeCtx, cancel := bookkeepingContext(ctx)
	defer cancel()
	return s.Store.FinishScheduledTask(writeCtx, key, success, lastError, next, token, preserveEdited, audit)
}

func (s *Service) renewLease(ctx context.Context, key string, lease time.Duration, token time.Time) error {
	writeCtx, cancel := bookkeepingContext(ctx)
	defer cancel()
	return s.Store.RenewScheduledTaskLease(writeCtx, key, lease, token)
}

func (s *Service) fetch(ctx context.Context, rawURL string) (proxyimport.Format, []proxyimport.Node, []proxyimport.Issue, error) {
	ctx, cancel := context.WithTimeout(ctx, FetchTimeout)
	defer cancel()
	select {
	case fetchSlots <- struct{}{}:
		defer func() { <-fetchSlots }()
	case <-ctx.Done():
		return "", nil, nil, errf("proxy_subscription_fetch_timeout", "subscription request timed out")
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return "", nil, nil, errf("proxy_subscription_url_invalid", "subscription URL is invalid")
	}
	if !s.AllowPrivate && parsed.Scheme != "https" {
		return "", nil, nil, errf("proxy_subscription_url_invalid", "subscription URL must use https")
	}
	if !s.AllowPrivate {
		if err := s.validateAddress(ctx, parsed.Hostname()); err != nil {
			return "", nil, nil, err
		}
	}
	transport := s.transport()
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Timeout:   FetchTimeout,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 3 {
				return errf("proxy_subscription_redirect_limit", "subscription redirected too many times")
			}
			if !s.AllowPrivate && req.URL.Scheme != "https" {
				return errf("proxy_subscription_redirect_limit", "subscription redirected to a disallowed scheme")
			}
			if !s.AllowPrivate {
				if err := s.validateAddress(req.Context(), req.URL.Hostname()); err != nil {
					return errf("proxy_subscription_redirect_limit", "subscription redirected to a disallowed address")
				}
			}
			return nil
		},
	}
	req, err := http.NewRequestWithContext(ctx, "GET", rawURL, nil)
	if err != nil {
		return "", nil, nil, errf("proxy_subscription_url_invalid", "subscription URL is invalid")
	}
	res, err := client.Do(req)
	if err != nil {
		var refreshErr *Error
		if errors.As(err, &refreshErr) {
			return "", nil, nil, refreshErr
		}
		if isFetchTimeout(err) {
			return "", nil, nil, errf("proxy_subscription_fetch_timeout", "subscription request timed out")
		}
		return "", nil, nil, errf("proxy_subscription_fetch_failed", "subscription request failed")
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return "", nil, nil, errf("proxy_subscription_fetch_failed", "subscription returned status %d", res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, MaxBodyBytes+1))
	if err != nil {
		if isFetchTimeout(err) {
			return "", nil, nil, errf("proxy_subscription_fetch_timeout", "subscription request timed out")
		}
		return "", nil, nil, errf("proxy_subscription_fetch_failed", "subscription body could not be read")
	}
	if len(body) > MaxBodyBytes {
		return "", nil, nil, errf("payload_too_large", "subscription response exceeds 2 MiB")
	}
	format, nodes, issues := proxyimport.ParseFormatSubscription(string(body))
	if len(nodes) == 0 {
		if len(issues) > 0 && issues[0].Code == proxyimport.CodeTooMany {
			return "", nil, nil, errf("proxy_subscription_too_many_nodes", "subscription exceeds %d entries", MaxNodes)
		}
		if len(issues) > 0 && issues[0].Code == proxyimport.CodeInvalidContent {
			return "", nil, nil, errf("proxy_subscription_parse_failed", "subscription format was not recognized")
		}
		return "", nil, nil, errf("proxy_subscription_empty", "subscription contains no usable nodes")
	}
	if len(nodes) > MaxNodes {
		return "", nil, nil, errf("proxy_subscription_too_many_nodes", "subscription exceeds %d nodes", MaxNodes)
	}
	return format, nodes, issues, nil
}

func (s *Service) transport() *http.Transport {
	// Proxy must stay nil: an environment HTTP(S)_PROXY would bypass the address
	// validation below and let the request reach private space.
	return &http.Transport{
		Proxy:                 nil,
		ForceAttemptHTTP2:     true,
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: FetchTimeout,
		IdleConnTimeout:       30 * time.Second,
		DialContext:           s.dialContext,
	}
}

func (s *Service) dialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: FetchTimeout, KeepAlive: 30 * time.Second}
	if s.AllowPrivate {
		return dialer.DialContext(ctx, network, addr)
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, errf("proxy_subscription_fetch_failed", "subscription address is invalid")
	}
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil || len(addrs) == 0 {
		return nil, errf("proxy_subscription_fetch_failed", "subscription host could not be resolved")
	}
	for _, item := range addrs {
		if privateIP(item.IP) {
			return nil, errf("proxy_subscription_url_invalid", "subscription address is not public")
		}
	}
	var lastErr error
	for _, item := range addrs {
		conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(item.IP.String(), port))
		if dialErr == nil {
			return conn, nil
		}
		lastErr = dialErr
	}
	return nil, errf("proxy_subscription_fetch_failed", "subscription host could not be reached: %v", lastErr)
}

func (s *Service) validateAddress(ctx context.Context, host string) error {
	if s.AllowPrivate {
		return nil
	}
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return errf("proxy_subscription_fetch_failed", "subscription host could not be resolved")
	}
	for _, addr := range addrs {
		if privateIP(addr.IP) {
			return errf("proxy_subscription_url_invalid", "subscription address is not public")
		}
	}
	return nil
}

func isFetchTimeout(err error) bool {
	var netErr net.Error
	return errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout())
}

var nonPublicNetworks = []*net.IPNet{
	{IP: net.IPv4(0, 0, 0, 0), Mask: net.CIDRMask(8, 32)},
	{IP: net.IPv4(100, 64, 0, 0), Mask: net.CIDRMask(10, 32)},
	{IP: net.IPv4(198, 18, 0, 0), Mask: net.CIDRMask(15, 32)},
}

func privateIP(ip net.IP) bool {
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsUnspecified() || ip.IsMulticast() || ip.Equal(net.ParseIP("169.254.169.254")) {
		return true
	}
	for _, network := range nonPublicNetworks {
		if network.Contains(ip) {
			return true
		}
	}
	return false
}

func backoff(failures int, interval time.Duration) time.Duration {
	delay := 30 * time.Second
	switch {
	case failures >= 2:
		delay = 10 * time.Minute
	case failures >= 1:
		delay = 2 * time.Minute
	}
	if interval > 0 && delay > interval {
		return interval
	}
	return delay
}

func jitter(intervalSeconds int) time.Duration {
	base := time.Duration(intervalSeconds) * time.Second
	// Deterministic 0-10% jitter per call; no global RNG is needed.
	spread := int64(base / 10)
	if spread <= 0 {
		return base
	}
	return base + time.Duration(time.Now().UnixNano()%spread)
}

func (s *Service) nextScheduled(ctx context.Context, task store.ScheduledTask, now time.Time) *time.Time {
	if value, err := schedule.Next(task.CronExpression, now, s.zone(ctx)); err == nil && !value.IsZero() {
		return &value
	}
	value := now.Add(jitter(task.IntervalSeconds))
	return &value
}

// RunScheduler claims due subscription tasks and refreshes them until ctx ends.
func (s *Service) RunScheduler(ctx context.Context, tick time.Duration) {
	if tick <= 0 {
		tick = 30 * time.Second
	}
	s.cleanup(ctx)
	timer := time.NewTicker(tick)
	defer timer.Stop()
	lastCleanup := time.Now()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			s.runDue(ctx)
			if time.Since(lastCleanup) >= 24*time.Hour {
				s.cleanup(ctx)
				lastCleanup = time.Now()
			}
		}
	}
}

func (s *Service) cleanup(ctx context.Context) {
	_ = s.Store.CleanupScheduledTaskRuns(ctx, time.Now().Add(-30*24*time.Hour))
}

func (s *Service) runDue(ctx context.Context) {
	for {
		task, ok, err := s.Store.ClaimDueScheduledTask(ctx, TaskKind, RefreshLease)
		if err != nil {
			slog.Warn("scheduled subscription refresh could not claim its task", "error", err)
			return
		}
		if !ok {
			return
		}
		targetID := store.ProxySubscriptionTaskKey()
		audit := store.Audit{Actor: "scheduler", Action: "proxy_subscription.refresh", TargetType: "scheduled_task", TargetID: &targetID}
		_, _ = s.refreshAll(ctx, "scheduled", audit, true, task)
	}
}

// IsRunning reports the stable error used by the manual refresh API.
func IsRunning(err error) bool {
	var e *Error
	return errors.As(err, &e) && e.Code == "proxy_subscription_running"
}

// Code returns the stable error code, or empty for a non-service error.
func Code(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

// SafeMessage returns the service message without leaking a URL or credentials.
func SafeMessage(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return strings.TrimSpace(e.Message)
	}
	return "subscription refresh failed"
}
