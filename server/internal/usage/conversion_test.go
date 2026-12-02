package usage

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// The conversion dimension is optional: null means the attempt passed through
// unchanged, while the two converter names identify the direction. Unknown
// values are rejected so a typo cannot silently become an unattributed
// conversion.
func TestDecodeConversion(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	decode := func(value string) (Batch, *Problem) {
		body := strings.Replace(eventFixture, `"duration_ms":1`, `"duration_ms":1,"conversion":`+value, 1)
		return Decode([]byte(body), "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
	}

	batch, p := decode(`null`)
	if p != nil || batch.Events[0].Conversion != nil {
		t.Fatalf("null conversion must stay unknown: %#v", p)
	}
	for _, value := range []string{"openai_responses_to_chat", "openai_chat_to_responses"} {
		batch, p = decode(`"` + value + `"`)
		if p != nil || batch.Events[0].Conversion == nil || *batch.Events[0].Conversion != value {
			t.Fatalf("%s: batch=%#v problem=%#v", value, batch, p)
		}
		encoded, err := json.Marshal(batch.Events[0])
		if err != nil || !strings.Contains(string(encoded), `"conversion":"`+value+`"`) {
			t.Fatalf("%s did not round-trip: %s %v", value, encoded, err)
		}
	}
	_, p = decode(`"openai_responses_to_responses"`)
	if p == nil || p.Status != 422 || p.Path != "events[0].conversion" {
		t.Fatalf("unknown conversion path: %#v", p)
	}
}
