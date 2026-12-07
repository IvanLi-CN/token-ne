package store

import (
	"encoding/json"
	"testing"
)

// auditPayload decodes one audit fact for assertions shared by the integration
// suites.
func auditPayload(t *testing.T, a Audit) map[string]any {
	t.Helper()
	var payload map[string]any
	if err := json.Unmarshal(a.Payload, &payload); err != nil {
		t.Fatalf("audit payload: %v (%s)", err, a.Payload)
	}
	return payload
}
