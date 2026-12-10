package cores

import (
	"encoding/json"
	"strconv"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

// renderSchemaOne rewrites the assembled body into the shape a schema 1 core
// decodes. Only the fields that changed shape are touched; everything else is
// already identical between the two generations.
//
// Routing and policy are removed rather than translated: the generations resolve
// the same rules differently, so translating would let the two halves of a
// rolling deployment answer the same request with different models. The feature
// flags go with them because a v1 core rejects a body that carries rules or
// policies without the matching declaration.
func renderSchemaOne(c *configBody) error {
	models, err := renameJSONFields(c.Models, nil, func(m map[string]json.RawMessage) {
		// v1 requires the key to be present even when it is null.
		if _, ok := m["default_upstream_model"]; !ok {
			m["default_upstream_model"] = json.RawMessage("null")
		}
	})
	if err != nil {
		return err
	}
	c.Models = models

	var items []map[string]json.RawMessage
	if len(c.Capabilities) > 0 {
		if err := json.Unmarshal(c.Capabilities, &items); err != nil {
			return err
		}
	}
	// The candidates arrive ordered by (upstream_id, upstream_model_id), which is
	// exactly the order v2 tries them and is unique per model. v1 instead sorts by
	// `priority` and breaks ties by weight — a random draw. Writing the position in
	// that ordered list as the priority makes the older reader walk the same
	// sequence: priority is strictly increasing, so no two candidates ever share a
	// tier and the tie-break never runs. A constant priority would collapse the
	// ordering into a uniform random choice across upstreams and move live traffic.
	tier := map[string]int{}
	for _, m := range items {
		var modelID string
		if raw, ok := m["model_id"]; ok {
			_ = json.Unmarshal(raw, &modelID)
		}
		m["priority"] = json.RawMessage(strconv.Itoa(tier[modelID]))
		tier[modelID]++
		// Weight only breaks ties inside a tier. One candidate per tier means any
		// positive value is equivalent, and it keeps v1's `weight > 0` filter happy.
		m["weight"] = json.RawMessage("100")
		// The binding's upstream ID becomes the v1 name override; the system model
		// keeps its own field.
		if raw, ok := m["upstream_model_id"]; ok {
			m["upstream_model_name"] = raw
			delete(m, "upstream_model_id")
		}
	}
	caps, err := json.Marshal(items)
	if err != nil {
		return err
	}
	c.Capabilities = caps

	// Routes are dropped: v1 and v2 read the same rule list differently (v1 tries
	// exact before glob and breaks ties by `priority`; v2 walks the list in order and
	// locks the upstream), so sending them would let one request resolve to two
	// different models across the fleet. Policies stay: the field set and
	// `policy_allows` are unchanged between the two generations (ADR 0006 allows
	// unchanged semantics to keep flowing), and dropping them would silently widen
	// which upstream models a request may see — a security regression, not a
	// degraded feature.
	c.ModelRoutes = nil
	delete(c.Features, FeatureModelNameRouting)
	// A schema 1 core has no compatibility decoder. The per-core section already
	// removes upstreams that need a capability this core did not declare; drop the
	// field and its flags unconditionally so a schema 1 body never carries them.
	for i := range c.Upstreams {
		c.Upstreams[i].Compatibility = nil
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
	return nil
}

// renameJSONFields applies rename to every object in a raw array. The callback
// runs after the renames so it can fill in fields v1 requires.
func renameJSONFields(raw json.RawMessage, rename map[string]string, fill func(map[string]json.RawMessage)) (json.RawMessage, error) {
	if len(raw) == 0 {
		return raw, nil
	}
	var items []map[string]json.RawMessage
	if err := json.Unmarshal(raw, &items); err != nil {
		return nil, err
	}
	for _, item := range items {
		for from, to := range rename {
			if value, ok := item[from]; ok {
				item[to] = value
				delete(item, from)
			}
		}
		fill(item)
	}
	return json.Marshal(items)
}

func filterConfig(modelsRaw, keysRaw, capsRaw []byte) (json.RawMessage, json.RawMessage, json.RawMessage, error) {
	var models []map[string]json.RawMessage
	var keys []map[string]json.RawMessage
	var caps []map[string]json.RawMessage
	if json.Unmarshal(modelsRaw, &models) != nil || json.Unmarshal(keysRaw, &keys) != nil || json.Unmarshal(capsRaw, &caps) != nil {
		return nil, nil, nil, ErrInvalid
	}
	enabled := map[string]bool{}
	for _, m := range models {
		var id string
		var on bool
		_ = json.Unmarshal(m["model_id"], &id)
		_ = json.Unmarshal(m["enabled"], &on)
		enabled[id] = on
	}
	// Disabled models stay in the snapshot: core resolution reserves a global ID
	// even when its model is disabled, and published route targets must reference
	// a model that is present. /v1/models filters them out.
	filteredModels := models
	filteredKeys := []map[string]json.RawMessage{}
	for _, k := range keys {
		var on bool
		_ = json.Unmarshal(k["enabled"], &on)
		if !on {
			continue
		}
		var allowed []string
		_ = json.Unmarshal(k["allowed_models"], &allowed)
		visible := []string{}
		for _, id := range allowed {
			if id == "*" || enabled[id] {
				visible = append(visible, id)
			}
		}
		if allowed != nil && visible == nil {
			visible = []string{}
		}
		raw, _ := json.Marshal(visible)
		k["allowed_models"] = raw
		filteredKeys = append(filteredKeys, k)
	}
	filteredCaps := []map[string]json.RawMessage{}
	for _, c := range caps {
		var up, model string
		var on bool
		_ = json.Unmarshal(c["upstream_id"], &up)
		_ = json.Unmarshal(c["model_id"], &model)
		_ = json.Unmarshal(c["enabled"], &on)
		if on && enabled[model] {
			filteredCaps = append(filteredCaps, c)
		}
	}
	m, e := json.Marshal(filteredModels)
	if e != nil {
		return nil, nil, nil, e
	}
	k, e := json.Marshal(filteredKeys)
	if e != nil {
		return nil, nil, nil, e
	}
	u, e := json.Marshal(filteredCaps)
	return m, k, u, e
}

// hideEnabledImageModels removes image models that the disabled feature must not
// expose. Disabled image models stay in the body because routes may still target
// them; /v1/models already hides disabled models.
func hideEnabledImageModels(raw json.RawMessage) (json.RawMessage, map[string]bool, error) {
	var models []map[string]json.RawMessage
	if err := json.Unmarshal(raw, &models); err != nil {
		return nil, nil, ErrInvalid
	}
	hidden := map[string]bool{}
	kept := make([]map[string]json.RawMessage, 0, len(models))
	for _, m := range models {
		var id, kind string
		var enabled bool
		if json.Unmarshal(m["model_id"], &id) != nil {
			return nil, nil, ErrInvalid
		}
		_ = json.Unmarshal(m["kind"], &kind)
		_ = json.Unmarshal(m["enabled"], &enabled)
		if kind == "image" && enabled {
			hidden[id] = true
			continue
		}
		kept = append(kept, m)
	}
	out, err := json.Marshal(kept)
	return out, hidden, err
}

func filterRoutes(routes []routeRule, hidden map[string]bool) []routeRule {
	kept := make([]routeRule, 0, len(routes))
	for _, route := range routes {
		if !hidden[route.TargetModelID] {
			kept = append(kept, route)
		}
	}
	return kept
}

// dropUpstreamRelations removes the capability relations of upstreams that the
// capability gate removed from the snapshot.
func dropUpstreamRelations(capsRaw []byte, removed map[string]bool) (json.RawMessage, error) {
	var caps []map[string]json.RawMessage
	if e := json.Unmarshal(capsRaw, &caps); e != nil {
		return nil, ErrInvalid
	}
	kept := make([]map[string]json.RawMessage, 0, len(caps))
	for _, c := range caps {
		var up string
		_ = json.Unmarshal(c["upstream_id"], &up)
		if !removed[up] {
			kept = append(kept, c)
		}
	}
	return json.Marshal(kept)
}

func dropUpstreamRoutes(routes []routeRule, removed map[string]bool) []routeRule {
	kept := make([]routeRule, 0, len(routes))
	for _, r := range routes {
		if r.UpstreamID == nil || !removed[*r.UpstreamID] {
			kept = append(kept, r)
		}
	}
	return kept
}

func dropUpstreamPolicies(policies []upstreamPolicy, removed map[string]bool) []upstreamPolicy {
	kept := make([]upstreamPolicy, 0, len(policies))
	for _, p := range policies {
		if !removed[p.UpstreamID] {
			kept = append(kept, p)
		}
	}
	return kept
}
