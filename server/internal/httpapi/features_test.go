package httpapi

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/features"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

func TestFeatureEndpoints(t *testing.T) {
	h, repo, cfg, cookie := testAPI(t)

	w := request(h, cfg, cookie, "GET", "/api/features", "")
	if w.Code != 200 {
		t.Fatalf("list features: %d %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"key":"`+features.PriceSync+`"`) ||
		!strings.Contains(w.Body.String(), `"enabled":false`) ||
		!strings.Contains(w.Body.String(), `"source":"default"`) {
		t.Fatalf("default feature payload: %s", w.Body.String())
	}
	contract(t, "/api/features", "GET", w)

	w = request(h, cfg, cookie, "PUT", "/api/features/"+features.PriceSync, `{"enabled":true,"expected_revision":0}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"enabled":true`) {
		t.Fatalf("enable feature: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/features/{key}", "PUT", w)
	if repo.featureStates[features.PriceSync].Revision != 1 {
		t.Fatalf("revision = %d", repo.featureStates[features.PriceSync].Revision)
	}
	if len(repo.audits) == 0 || repo.audits[len(repo.audits)-1].Action != "settings.feature.update" {
		t.Fatalf("missing feature audit: %+v", repo.audits)
	}

	w = request(h, cfg, cookie, "PUT", "/api/features/"+features.PriceSync, `{"enabled":false,"expected_revision":0}`)
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"conflict"`) {
		t.Fatalf("stale revision: %d %s", w.Code, w.Body.String())
	}

	w = request(h, cfg, cookie, "PUT", "/api/features/unknown.feature", `{"enabled":true,"expected_revision":0}`)
	if w.Code != 404 || !strings.Contains(w.Body.String(), `"feature_unknown"`) {
		t.Fatalf("unknown feature: %d %s", w.Code, w.Body.String())
	}
}

func TestPriceSyncFeatureGate(t *testing.T) {
	base, fake, cfg, cookie := priceSyncTestAPI(t)
	fake.featureStates = nil
	w := request(base, cfg, cookie, "GET", "/api/price-sources", "")
	if w.Code != 403 || !strings.Contains(w.Body.String(), `"feature_disabled"`) || !strings.Contains(w.Body.String(), features.PriceSync) {
		t.Fatalf("disabled price sync: %d %s", w.Code, w.Body.String())
	}

	fake.featureStates = map[string]store.FeatureState{
		features.PriceSync: {Key: features.PriceSync, Value: json.RawMessage(`true`), Revision: 1},
	}
	w = request(base, cfg, cookie, "GET", "/api/price-sources", "")
	if w.Code != 200 {
		t.Fatalf("enabled price sync: %d %s", w.Code, w.Body.String())
	}
}

func TestFeatureTypedValue(t *testing.T) {
	h, repo, cfg, cookie := testAPI(t)

	w := request(h, cfg, cookie, "PUT", "/api/features/"+features.ImagesGenerate, `{"value":true,"expected_revision":0}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"value":true`) || !strings.Contains(w.Body.String(), `"enabled":true`) {
		t.Fatalf("enable images.generate: %d %s", w.Code, w.Body.String())
	}
	if repo.featureStates[features.ImagesGenerate].Revision != 1 {
		t.Fatalf("revision = %d", repo.featureStates[features.ImagesGenerate].Revision)
	}
	if !strings.Contains(w.Body.String(), `"lifecycle":"experimental"`) || !strings.Contains(w.Body.String(), `"owner":"platform"`) {
		t.Fatalf("experimental metadata missing: %s", w.Body.String())
	}

	w = request(h, cfg, cookie, "PUT", "/api/features/"+features.ImagesGenerate, `{"value":"yes","expected_revision":1}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"validation_failed"`) {
		t.Fatalf("invalid toggle value: %d %s", w.Code, w.Body.String())
	}
}
