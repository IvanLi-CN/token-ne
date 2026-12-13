package httpapi

import (
	"encoding/json"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

func TestUpstreamBindingTierHTTP(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)
	id := uuid.NewString()
	f.upstreams[id] = store.Upstream{
		ID:        id,
		Name:      "primary",
		Kind:      "api_key",
		BaseURL:   "https://example.com",
		AuthStyle: "bearer",
		Enabled:   true,
		Tier:      store.TierStandard,
		Models: []store.Capability{{
			UpstreamModelID: "provider-model",
			ModelID:         "model-a",
		}},
	}
	f.revisions = map[string]int64{id: 1}

	w := request(h, cfg, cookie, "PUT", "/api/upstreams/"+id+"/models/model-a/tier",
		`{"tier":"primary","capabilities_revision":1}`)
	if w.Code != 200 {
		t.Fatalf("set tier: %d %s", w.Code, w.Body.String())
	}
	var reply struct {
		CapabilitiesRevision int64 `json:"capabilities_revision"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &reply); err != nil {
		t.Fatal(err)
	}
	if reply.CapabilitiesRevision != 2 {
		t.Fatalf("revision after set = %d", reply.CapabilitiesRevision)
	}
	if f.upstreams[id].Models[0].Tier == nil || *f.upstreams[id].Models[0].Tier != store.TierPrimary {
		t.Fatalf("stored tier = %+v", f.upstreams[id].Models[0])
	}

	w = request(h, cfg, cookie, "PUT", "/api/upstreams/"+id+"/models/model-a/tier",
		`{"tier":null,"capabilities_revision":2}`)
	if w.Code != 200 {
		t.Fatalf("clear tier: %d %s", w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), &reply); err != nil {
		t.Fatal(err)
	}
	if reply.CapabilitiesRevision != 3 {
		t.Fatalf("revision after clear = %d", reply.CapabilitiesRevision)
	}
	if f.upstreams[id].Models[0].Tier != nil {
		t.Fatalf("cleared tier = %+v", f.upstreams[id].Models[0])
	}

	w = request(h, cfg, cookie, "PUT", "/api/upstreams/"+id+"/models/model-a/tier",
		`{"tier":"standard","capabilities_revision":2}`)
	if w.Code != 409 {
		t.Fatalf("stale revision: %d %s", w.Code, w.Body.String())
	}

	w = request(h, cfg, cookie, "PUT", "/api/upstreams/"+id+"/models/model-a/tier",
		`{"tier":"bogus","capabilities_revision":3}`)
	if w.Code != 422 {
		t.Fatalf("invalid tier: %d %s", w.Code, w.Body.String())
	}

	w = request(h, cfg, cookie, "PUT", "/api/upstreams/"+id+"/models/model-a/tier",
		`{"capabilities_revision":3}`)
	if w.Code != 422 {
		t.Fatalf("missing tier: %d %s", w.Code, w.Body.String())
	}

	w = request(h, cfg, cookie, "PUT", "/api/upstreams/"+id+"/models/missing/tier",
		`{"tier":"primary","capabilities_revision":3}`)
	if w.Code != 404 {
		t.Fatalf("missing binding: %d %s", w.Code, w.Body.String())
	}
}
