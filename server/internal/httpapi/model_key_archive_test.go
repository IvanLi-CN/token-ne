package httpapi

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

func TestModelArchiveContract(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)
	run := func(method, path, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := request(h, cfg, cookie, method, path, body)
		if w.Code != status {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
		return w
	}
	run("POST", "/api/models", `{"model_id":"archive-model","enabled":true,"billing":{"input_usd_per_mtok":1,"cached_input_usd_per_mtok":null,"output_usd_per_mtok":2}}`, 201)
	w := run("POST", "/api/models/archive-model/archive", `{"reason":"duplicate"}`, 204)
	contract(t, "/api/models/{model_id}/archive", "POST", w)

	if f.models["archive-model"].ArchivedAt == nil || f.models["archive-model"].ArchiveReason == nil || *f.models["archive-model"].ArchiveReason != "duplicate" {
		t.Fatalf("archive fields = %+v", f.models["archive-model"])
	}
	run("GET", "/api/models/archive-model", "", 404)
	w = run("GET", "/api/models/archive-model?include_archived=true", "", 200)
	var archived store.Model
	if err := json.Unmarshal(w.Body.Bytes(), &archived); err != nil {
		t.Fatal(err)
	}
	if archived.ArchivedAt == nil || archived.ArchiveReason == nil {
		t.Fatalf("detail archive fields = %+v", archived)
	}
	run("POST", "/api/models/archive-model/restore", "", 204)
	run("GET", "/api/models/archive-model", "", 200)
	run("POST", "/api/models/archive-model/restore", "", 409)
	run("DELETE", "/api/models/archive-model", "", 204)
	if f.models["archive-model"].ArchivedAt == nil {
		t.Fatal("DELETE did not archive the model")
	}
	run("POST", "/api/models/archive-model/purge", `{"reason":"cleanup"}`, 204)
	run("GET", "/api/models/archive-model?include_archived=true", "", 404)

}

func TestDownstreamKeyArchiveContract(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)
	run := func(method, path, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := request(h, cfg, cookie, method, path, body)
		if w.Code != status {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
		return w
	}
	w := run("POST", "/api/downstream-keys", `{"name":"archive-key","allowed_models":["*"]}`, 201)
	var created store.Key
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Plaintext == "" {
		t.Fatal("missing one-time plaintext")
	}
	run("GET", "/api/downstream-keys/"+created.ID, "", 200)
	run("POST", "/api/downstream-keys/"+created.ID+"/archive", `{"reason":"rotated"}`, 204)
	if f.keys[created.ID].ArchivedAt == nil || f.keys[created.ID].ArchiveReason == nil || *f.keys[created.ID].ArchiveReason != "rotated" {
		t.Fatalf("archive fields = %+v", f.keys[created.ID])
	}
	run("GET", "/api/downstream-keys/"+created.ID, "", 404)
	run("GET", "/api/downstream-keys/"+created.ID+"?include_archived=true", "", 200)
	run("POST", "/api/downstream-keys/"+created.ID+"/restore", "", 204)
	run("GET", "/api/downstream-keys/"+created.ID, "", 200)
	run("POST", "/api/downstream-keys/"+created.ID+"/restore", "", 409)
	run("DELETE", "/api/downstream-keys/"+created.ID, "", 204)
	if f.keys[created.ID].ArchivedAt == nil {
		t.Fatal("DELETE did not archive the key")
	}
	run("POST", "/api/downstream-keys/"+created.ID+"/purge", "", 204)
	run("GET", "/api/downstream-keys/"+created.ID+"?include_archived=true", "", 404)
	for _, a := range f.audits {
		if strings.Contains(string(a.Payload), created.Plaintext) {
			t.Fatal("audit contains plaintext key")
		}
	}
}
