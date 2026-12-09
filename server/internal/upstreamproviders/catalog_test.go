package upstreamproviders

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

func TestCatalogBaseURLsAreCanonical(t *testing.T) {
	seen := map[string]bool{}
	for _, preset := range Catalog() {
		if preset.ID == "" || seen[preset.ID] {
			t.Errorf("preset id %q is empty or duplicated", preset.ID)
		}
		seen[preset.ID] = true
		if strings.HasSuffix(preset.BaseURL, "/") || strings.HasSuffix(preset.BaseURL, "/v1") {
			t.Errorf("%s base_url %q must not end with / or /v1", preset.ID, preset.BaseURL)
		}
		parsed, err := url.Parse(preset.BaseURL)
		if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil {
			t.Errorf("%s base_url %q must be an https URL without userinfo", preset.ID, preset.BaseURL)
		}
		var want []string
		if preset.Compatibility != nil {
			raw, err := json.Marshal(preset.Compatibility)
			if err != nil {
				t.Errorf("%s compatibility marshal: %v", preset.ID, err)
			} else if e := store.ValidateCompatibility(raw); e != nil {
				t.Errorf("%s compatibility invalid: %+v", preset.ID, e)
			}
			want = store.CompatibilityFeatures(raw)
		}
		if preset.WireProtocol != nil {
			want = append(want, store.FeatureProtocolConversion)
		}
		if strings.Join(preset.RequiredCapabilities, ",") != strings.Join(want, ",") {
			t.Errorf("%s capabilities = %v, want %v", preset.ID, preset.RequiredCapabilities, want)
		}
	}
}
