package cores

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/xray"
)

// runEgress reconciles the egress proxy profiles against Xray on its own timer.
// Xray is a Compose service the control plane never restarts, so a failed pass
// is a logged result to retry, never a reason to touch the container.
func (r *Runtime) runEgress(ctx context.Context) {
	if r.Egress == nil {
		return
	}
	interval := r.EgressInterval
	if interval <= 0 {
		interval = xray.DefaultReconcileInterval
	}
	tick := time.NewTicker(interval)
	defer tick.Stop()
	for {
		// The first pass runs immediately: control-plane start and Xray restart
		// both need the runtime rebuilt before the first interval elapses.
		passCtx, cancel := context.WithTimeout(ctx, egressReconcileTimeout)
		if err := r.ReconcileEgress(passCtx); err != nil {
			slog.Warn("egress proxy reconciliation failed", "error", err)
		}
		cancel()
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

// egressReconcileTimeout bounds one pass. Xray applies a swap step per profile
// with a 10-second call timeout, so the pass needs room for the whole set while
// still ending before the next tick.
const egressReconcileTimeout = 25 * time.Second

// ReconcileEgress loads every profile with its decrypted credentials, asks the
// Xray engine to apply the complete desired state, and persists the projection.
// No credential, endpoint or server address reaches a log line or an audit row.
func (r *Runtime) ReconcileEgress(ctx context.Context) error {
	if r.Egress == nil {
		return nil
	}
	profiles, e := r.DB.EgressProxies(ctx)
	if e != nil {
		return e
	}
	targets := make([]xray.Target, 0, len(profiles))
	var failures []error
	for _, p := range profiles {
		credentials := xray.Credentials{}
		raw, credErr := r.DB.EgressProxyCredential(ctx, p.ID, r.Master)
		if credErr != nil && !errors.Is(credErr, store.ErrNotFound) {
			failures = append(failures, fmt.Errorf("egress proxy %s credentials: %w", p.ID, credErr))
			continue
		}
		if len(raw) > 0 {
			if credErr = json.Unmarshal(raw, &credentials); credErr != nil {
				failures = append(failures, fmt.Errorf("egress proxy %s credentials are not an object", p.ID))
				continue
			}
		}
		swapPhase := ""
		if p.SwapPhase != nil {
			swapPhase = *p.SwapPhase
		}
		targets = append(targets, xray.Target{
			Desired: xray.Desired{
				Profile: xray.Profile{ID: p.ID, Protocol: xray.Protocol(p.Protocol), Server: p.Server, Port: p.Port,
					Transport: p.Transport, TLS: p.TLS, InboundPort: p.InboundPort, Enabled: p.Enabled,
					RuntimeState: p.RuntimeState, SwapPhase: swapPhase},
				Credentials: credentials,
			},
			PreviouslyEffectiveEnabled: p.Effective,
		})
	}

	summary := r.Egress.StartupReconcile(ctx, targets)
	if summary.Unreachable {
		// One alerting line, not one per profile: Xray being down says nothing
		// about any individual profile, and nothing here may restart it.
		slog.Warn("xray api unreachable; egress profiles keep their previous state", "error", summary.Error)
		if r.Metrics != nil {
			r.Metrics.ObserveXrayReconcile("unreachable")
		}
		return errors.Join(failures...)
	}
	if r.Metrics != nil {
		r.Metrics.ObserveXrayReconcile(xrayReconcileOutcome(summary))
	}
	for _, result := range summary.Results {
		state := store.EgressProxyState{RuntimeState: result.RuntimeState(), LastError: optionalString(result.Error)}
		if result.Phase != "" {
			phase := result.Phase
			state.SwapPhase = &phase
		}
		if e = r.DB.SetEgressProxyState(ctx, result.ProfileID, state, store.Audit{Actor: "system", Action: "egress_proxy.reconcile",
			TargetType: "egress_proxy", TargetID: &result.ProfileID, Payload: egressAuditPayload(result)}); e != nil {
			failures = append(failures, e)
		}
	}
	// The gauge mirrors the persisted projection, not the desired state: Xray
	// exposes no trustworthy per-profile counters, so reconcile is the source.
	if r.Metrics != nil {
		states := make(map[string]int, len(summary.Results))
		for _, result := range summary.Results {
			states[result.RuntimeState()]++
		}
		r.Metrics.ObserveEgressProxyStates(states)
	}
	if summary.Degraded() {
		slog.Warn("egress proxy reconciliation degraded at least one profile", "profiles", len(summary.Results))
	}
	return errors.Join(failures...)
}

// egressAuditPayload records the audit-visible outcome. It carries tags, phase
// and state only: an error string is bounded by the xray package to reason
// text that never contains a credential.
func egressAuditPayload(result xray.Result) json.RawMessage {
	payload, _ := json.Marshal(struct {
		Status  string `json:"status"`
		Phase   string `json:"phase,omitempty"`
		Written bool   `json:"written"`
		Enabled bool   `json:"effective_enabled"`
		Changed bool   `json:"effective_enabled_changed"`
		Error   string `json:"error,omitempty"`
	}{string(result.Status), result.Phase, result.Written, result.EffectiveEnabled, result.EffectiveEnabledChanged, result.Error})
	return payload
}

func optionalString(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

// xrayReconcileOutcome folds one pass into the bounded result labels the metric
// declares: a degraded profile is a rejection, everything else succeeded.
func xrayReconcileOutcome(summary xray.Summary) string {
	if summary.Degraded() {
		return "rejected"
	}
	return "success"
}
