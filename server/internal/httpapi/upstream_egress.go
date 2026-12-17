package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/upstreampolicy"
)

const (
	upstreamEgressSourceDatabase    = "database"
	upstreamEgressSourceEnvironment = "environment"
	upstreamEgressSourceDefault     = "default"
)

// upstreamEgressPolicy is the effective outbound policy for model upstreams.
// The stored administrator value wins over the deployment default; a missing
// row is not an error.
type upstreamEgressPolicy struct {
	AllowInsecure bool
	Source        string
}

func (a *API) upstreamEgress(ctx context.Context) (upstreamEgressPolicy, error) {
	allow, stored, err := a.repo.UpstreamEgress(ctx)
	if err != nil {
		return upstreamEgressPolicy{}, err
	}
	if stored {
		return upstreamEgressPolicy{AllowInsecure: allow, Source: upstreamEgressSourceDatabase}, nil
	}
	if a.cfg.AllowPrivateUpstreams {
		return upstreamEgressPolicy{AllowInsecure: true, Source: upstreamEgressSourceEnvironment}, nil
	}
	return upstreamEgressPolicy{AllowInsecure: false, Source: upstreamEgressSourceDefault}, nil
}

func upstreamEgressView(p upstreamEgressPolicy) map[string]any {
	return map[string]any{
		"allow_insecure_upstreams": p.AllowInsecure,
		"effective_source":         map[string]string{"allow_insecure_upstreams": p.Source},
	}
}

func (a *API) getUpstreamEgressSettings(w http.ResponseWriter, r *http.Request) {
	policy, err := a.upstreamEgress(r.Context())
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	writeJSON(w, 200, upstreamEgressView(policy))
}

func (a *API) updateUpstreamEgressSettings(w http.ResponseWriter, r *http.Request) {
	var body struct {
		AllowInsecure *bool `json:"allow_insecure_upstreams"`
	}
	if !decode(w, r, &body, "allow_insecure_upstreams") {
		return
	}
	if body.AllowInsecure == nil {
		fail(w, r, 422, "validation_failed", "invalid upstream egress settings", detail("allow_insecure_upstreams", "is required"))
		return
	}
	// A relaxed policy changes how every serving core judges its target, so the
	// write waits until the whole fleet can honour the snapshot field.
	if !a.requireCoreFeature(w, r, store.FeatureUpstreamInsecureEgress, "allow_insecure_upstreams") {
		return
	}
	var check func([]store.Upstream) ([]store.UpstreamEgressConflict, error)
	if !*body.AllowInsecure {
		check = a.upstreamEgressConflictCheck(r.Context())
	}
	audit := auditFor(r, "settings.upstream_egress.update", "system_settings", "upstream_egress")
	audit.Payload, _ = json.Marshal(map[string]any{"allow_insecure_upstreams": *body.AllowInsecure})
	conflicts, err := a.repo.SetUpstreamEgress(r.Context(), body.AllowInsecure, audit, check)
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	if len(conflicts) > 0 {
		fail(w, r, 409, "insecure_upstreams_present", "active upstreams still require relaxed egress", upstreamEgressConflictDetails(conflicts))
		return
	}
	policy, err := a.upstreamEgress(r.Context())
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	writeJSON(w, 200, upstreamEgressView(policy))
}

func (a *API) resetUpstreamEgressSettings(w http.ResponseWriter, r *http.Request) {
	// A reset falls back to the deployment default. Only a transition from a
	// relaxed effective policy to a strict fallback can create a conflict; a
	// no-op delete or a relaxed fallback cannot.
	current, err := a.upstreamEgress(r.Context())
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	var check func([]store.Upstream) ([]store.UpstreamEgressConflict, error)
	if current.AllowInsecure && !a.cfg.AllowPrivateUpstreams {
		check = a.upstreamEgressConflictCheck(r.Context())
	}
	audit := auditFor(r, "settings.upstream_egress.reset", "system_settings", "upstream_egress")
	conflicts, err := a.repo.SetUpstreamEgress(r.Context(), nil, audit, check)
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	if len(conflicts) > 0 {
		fail(w, r, 409, "insecure_upstreams_present", "active upstreams still require relaxed egress", upstreamEgressConflictDetails(conflicts))
		return
	}
	policy, err := a.upstreamEgress(r.Context())
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	writeJSON(w, 200, upstreamEgressView(policy))
}

// upstreamEgressConflictCheck runs inside the store's egress transaction. The
// lookup is injectable so the DNS branch can be tested without the network.
func (a *API) upstreamEgressConflictCheck(ctx context.Context) func([]store.Upstream) ([]store.UpstreamEgressConflict, error) {
	return func(rows []store.Upstream) ([]store.UpstreamEgressConflict, error) {
		return upstreamEgressConflicts(ctx, rows, net.DefaultResolver.LookupIPAddr)
	}
}

// upstreamEgressConflicts lists every active upstream the strict policy would
// refuse. http and non-public literal addresses are decidable without DNS;
// hostnames are resolved concurrently and only a resolved non-public answer
// counts. An unresolvable hostname is not a conflict: the request path will
// reject its addresses at dial time.
func upstreamEgressConflicts(ctx context.Context, rows []store.Upstream, lookup func(context.Context, string) ([]net.IPAddr, error)) ([]store.UpstreamEgressConflict, error) {
	reasons := make([]string, len(rows))
	type pendingLookup struct {
		index int
		host  string
	}
	pending := make([]pendingLookup, 0, len(rows))
	for i, u := range rows {
		reason, host := upstreampolicy.StrictBaseURLConflict(u.BaseURL)
		if reason != "" {
			reasons[i] = reason
			continue
		}
		// A bound upstream resolves at the third-party proxy, so a local answer
		// cannot decide whether the strict policy would block it.
		if host != "" && len(u.EgressProxyIDs) == 0 {
			pending = append(pending, pendingLookup{index: i, host: host})
		}
	}
	if len(pending) > 0 {
		lookupCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		var wg sync.WaitGroup
		slots := make(chan struct{}, 8)
		for _, item := range pending {
			wg.Add(1)
			go func(index int, host string) {
				defer wg.Done()
				slots <- struct{}{}
				defer func() { <-slots }()
				ips, lookupErr := lookup(lookupCtx, host)
				if lookupErr != nil {
					return
				}
				for _, ip := range ips {
					if !upstreampolicy.PublicIP(ip.IP) {
						reasons[index] = "resolves to a non-public address"
						return
					}
				}
			}(item.index, item.host)
		}
		wg.Wait()
	}
	conflicts := make([]store.UpstreamEgressConflict, 0)
	for i, u := range rows {
		if reasons[i] == "" {
			continue
		}
		conflicts = append(conflicts, store.UpstreamEgressConflict{ID: u.ID, Name: u.Name, Reason: reasons[i]})
	}
	return conflicts, nil
}

func upstreamEgressConflictDetails(conflicts []store.UpstreamEgressConflict) []Detail {
	details := make([]Detail, 0, len(conflicts))
	for _, conflict := range conflicts {
		details = append(details, Detail{Path: "upstreams." + conflict.ID + ".base_url", Reason: conflict.Name + ": " + conflict.Reason})
	}
	return details
}

// writeUpstreamEgressConflict maps the store's under-lock policy re-check to a
// retryable conflict. It must run before the generic FieldError handling: the
// error unwraps to ErrConflict, but the field-level cause is the policy change.
func writeUpstreamEgressConflict(w http.ResponseWriter, r *http.Request, e error) bool {
	var conflict *store.UpstreamEgressConflictError
	if !errors.As(e, &conflict) {
		return false
	}
	fail(w, r, 409, "insecure_upstreams_present", "upstream egress policy changed while saving", detail(conflict.Path, conflict.Reason))
	return true
}
