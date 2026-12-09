package upstreamproviders

import (
	"net/url"
	"strings"
	"testing"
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
	}
}
