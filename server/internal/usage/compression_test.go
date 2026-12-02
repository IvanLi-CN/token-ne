package usage

import (
	"encoding/json"
	"testing"
	"time"
)

func decodeCompressionEvent(t *testing.T, mutate func(map[string]any)) (Batch, *Problem) {
	t.Helper()
	now, _ := time.Parse(time.RFC3339, "2026-11-21T10:00:00Z")
	var envelope map[string]any
	if err := json.Unmarshal([]byte(eventFixture), &envelope); err != nil {
		t.Fatal(err)
	}
	event := envelope["payload"].(map[string]any)["events"].([]any)[0].(map[string]any)
	if mutate != nil {
		mutate(event)
	}
	body, _ := json.Marshal(envelope)
	return Decode(body, "0193f0c2-7b1a-7c3e-9f00-000000000006", "0193f0c2-7b1a-7c3e-9f00-000000000007", "", now)
}

// Every compression observation survives the wire decode, and the deprecated
// byte aliases fill the explicit downstream counters when only they are sent.
func TestDecodeCompressionObservations(t *testing.T) {
	batch, p := decodeCompressionEvent(t, func(e map[string]any) {
		e["request_bytes"] = 120
		e["response_bytes"] = 240
		e["request_bytes_decoded"] = 80
		e["request_bytes_upstream"] = 96
		e["request_content_encoding_downstream"] = "gzip"
		e["request_content_encoding_upstream"] = "zstd"
		e["request_compression_algorithm"] = "zstd"
		e["request_compression_mode"] = "recompressed"
		e["request_compression_level"] = "fast"
		e["request_body_rewritten"] = true
		e["response_bytes_upstream"] = 200
		e["response_bytes_decoded"] = 400
		e["response_content_encoding_upstream"] = "deflate"
		e["response_content_encoding_downstream"] = "identity"
		e["response_compression_mode"] = "decoded"
	})
	if p != nil {
		t.Fatalf("valid compression event rejected: %#v", p)
	}
	event := batch.Events[0]
	if event.RequestBytesDownstream == nil || *event.RequestBytesDownstream != 120 ||
		event.ResponseBytesDownstream == nil || *event.ResponseBytesDownstream != 240 {
		t.Fatalf("aliases did not fill downstream counters: %+v", event)
	}
	for name, got := range map[string]*string{
		"request_content_encoding_downstream":  event.RequestContentEncodingDownstream,
		"request_content_encoding_upstream":    event.RequestContentEncodingUpstream,
		"request_compression_algorithm":        event.RequestCompressionAlgorithm,
		"request_compression_mode":             event.RequestCompressionMode,
		"request_compression_level":            event.RequestCompressionLevel,
		"response_content_encoding_upstream":   event.ResponseContentEncodingUpstream,
		"response_content_encoding_downstream": event.ResponseContentEncodingDownstream,
		"response_compression_mode":            event.ResponseCompressionMode,
	} {
		if got == nil {
			t.Fatalf("%s was dropped", name)
		}
	}
	if event.RequestBytesDecoded == nil || *event.RequestBytesDecoded != 80 ||
		event.RequestBytesUpstream == nil || *event.RequestBytesUpstream != 96 ||
		event.ResponseBytesUpstream == nil || *event.ResponseBytesUpstream != 200 ||
		event.ResponseBytesDecoded == nil || *event.ResponseBytesDecoded != 400 {
		t.Fatalf("byte counters lost: %+v", event)
	}
	if event.RequestBodyRewritten == nil || !*event.RequestBodyRewritten {
		t.Fatalf("body rewritten flag lost: %+v", event.RequestBodyRewritten)
	}

	// An older core sends none of the fields; they stay unknown, not zero.
	batch, p = decodeCompressionEvent(t, nil)
	if p != nil {
		t.Fatalf("legacy event rejected: %#v", p)
	}
	legacy := batch.Events[0]
	if legacy.RequestBytesDownstream != nil || legacy.RequestCompressionAlgorithm != nil ||
		legacy.ResponseBytesDownstream != nil || legacy.ResponseCompressionMode != nil {
		t.Fatalf("legacy event invented compression facts: %+v", legacy)
	}
}

// The closed vocabularies are validated at ingestion with the event field path.
func TestDecodeCompressionRejectsUnknownVocabulary(t *testing.T) {
	for _, tc := range []struct {
		name  string
		field string
		value any
	}{
		{"algorithm", "request_compression_algorithm", "lz4"},
		{"request encoding", "request_content_encoding_downstream", "br"},
		{"response encoding", "response_content_encoding_upstream", "compress"},
		{"request mode", "request_compression_mode", "decoded"},
		{"response mode", "response_compression_mode", "recompressed"},
		{"level", "request_compression_level", "max"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, p := decodeCompressionEvent(t, func(e map[string]any) { e[tc.field] = tc.value })
			if p == nil || p.Status != 422 || p.Path != "events[0]."+tc.field {
				t.Fatalf("problem = %#v, want events[0].%s", p, tc.field)
			}
		})
	}

	_, p := decodeCompressionEvent(t, func(e map[string]any) {
		e["request_bytes"] = 10
		e["request_bytes_downstream"] = 11
	})
	if p == nil || p.Status != 422 || p.Path != "events[0].request_bytes" {
		t.Fatalf("alias conflict = %#v", p)
	}
}

func TestCompressionAliasesFillFromCanonicalCounters(t *testing.T) {
	requestDownstream, responseDownstream := int64(11), int64(22)
	event := Event{
		RequestBytesDownstream:  &requestDownstream,
		ResponseBytesDownstream: &responseDownstream,
	}
	event.normalizeCompression()
	if event.RequestBytes == nil || *event.RequestBytes != requestDownstream ||
		event.ResponseBytes == nil || *event.ResponseBytes != responseDownstream {
		t.Fatalf("canonical counters did not fill aliases: %+v", event)
	}
}
