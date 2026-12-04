package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"
	"unicode/utf8"
)

// readLifecycleReason accepts an absent body or {"reason":"..."} for the
// explicit retire, archive, restore and purge actions. DELETE never calls it:
// the implicit action carries no reason.
func readLifecycleReason(w http.ResponseWriter, r *http.Request) (*string, bool) {
	if r.Body == nil || r.ContentLength == 0 {
		return nil, true
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	b, e := io.ReadAll(r.Body)
	if e != nil {
		var max *http.MaxBytesError
		if errors.As(e, &max) {
			fail(w, r, 413, "payload_too_large", "request exceeds 1 MiB", nil)
		} else {
			fail(w, r, 400, "malformed_request", "cannot read request", nil)
		}
		return nil, false
	}
	if len(strings.TrimSpace(string(b))) == 0 {
		return nil, true
	}
	ct, _, e := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if e != nil || ct != "application/json" {
		fail(w, r, 400, "malformed_request", "Content-Type must be application/json", nil)
		return nil, false
	}
	var body struct {
		Reason *string `json:"reason"`
	}
	if e = json.Unmarshal(b, &body); e != nil {
		fail(w, r, 400, "malformed_request", "request must be a JSON object", nil)
		return nil, false
	}
	if body.Reason == nil {
		return nil, true
	}
	reason := strings.TrimSpace(*body.Reason)
	if reason == "" {
		return nil, true
	}
	if utf8.RuneCountInString(reason) > 1024 {
		fail(w, r, 422, "validation_failed", "lifecycle reason is too long", detail("reason", "maximum length is 1024"))
		return nil, false
	}
	return &reason, true
}
