package cores

import (
	"context"
	"encoding/json"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/jackc/pgx/v5"
)

// compatibilitySection is the per-core gate for upstream provider presets. A
// core that does not declare one of the compatibility capabilities must not
// receive an upstream carrying that field: it would ignore the override and
// route with the wrong path, headers or body shape. Such upstreams are removed
// with their relations, exactly like an unsupported egress binding, instead of
// publishing a field the core would silently drop. The compatibilityGated flag
// then keeps that instance out of the traffic pool so it cannot serve a subset
// of the fleet while reporting healthy.
func (s *Snapshots) compatibilitySection(ctx context.Context, tx pgx.Tx, instance string, c *configBody) error {
	needed := map[string][]string{}
	for _, u := range c.Upstreams {
		if len(u.Compatibility) == 0 {
			continue
		}
		features := store.CompatibilityFeatures(u.Compatibility)
		if len(features) > 0 {
			needed[u.ID] = features
		}
	}
	if len(needed) == 0 {
		return nil
	}
	declared, err := declaredFeatures(ctx, tx, instance)
	if err != nil {
		return err
	}
	removed := map[string]bool{}
	for id, features := range needed {
		for _, feature := range features {
			if !containsFeature(declared, feature) {
				removed[id] = true
				break
			}
		}
	}
	if len(removed) > 0 {
		c.compatibilityGated = true
		c.Upstreams = c.filterBoundUpstreams(removed)
		if c.Capabilities, err = dropUpstreamRelations(c.Capabilities, removed); err != nil {
			return err
		}
		c.ModelRoutes = dropUpstreamRoutes(c.ModelRoutes, removed)
		c.UpstreamPolicies = dropUpstreamPolicies(c.UpstreamPolicies, removed)
	}
	for _, feature := range []string{
		store.FeatureUpstreamEndpointPaths,
		store.FeatureUpstreamRequestHeaders,
		store.FeatureUpstreamBodyDefaults,
		store.FeatureUpstreamRewriteOps,
		store.FeatureUpstreamSessionHeader,
	} {
		delete(c.Features, feature)
	}
	for _, u := range c.Upstreams {
		for _, feature := range store.CompatibilityFeatures(u.Compatibility) {
			c.Features[feature] = true
		}
	}
	return nil
}

// compatibilityRequired is kept next to the section for tests and for callers
// that need to explain why an upstream was removed.
func compatibilityRequired(raw json.RawMessage) []string {
	return store.CompatibilityFeatures(raw)
}
