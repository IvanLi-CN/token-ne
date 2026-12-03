package cores

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/metrics"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func TestAffinityInvalidateClient(t *testing.T) {
	var body string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut || r.URL.Path != "/internal/v1/affinity/invalidate" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		id := r.Header.Get(RequestHeader)
		parsed, idErr := uuid.Parse(id)
		if r.Header.Get("Authorization") != "Bearer control" || r.Header.Get(ProtocolHeader) != "1" || idErr != nil || id != parsed.String() || parsed.Version() != 7 {
			t.Errorf("missing protocol headers: %v", r.Header)
		}
		raw, _ := io.ReadAll(r.Body)
		body = string(raw)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	client := NewClient("control")
	address := strings.TrimPrefix(srv.URL, "http://")
	requestID, _ := uuid.NewV7()
	if err := client.AffinityInvalidate(context.Background(), address, requestID.String(), []byte(`{"manual_epoch":2,"clear_all":false}`)); err != nil {
		t.Fatal(err)
	}
	if body != `{"manual_epoch":2,"clear_all":false}` {
		t.Fatalf("body = %s", body)
	}
}

func TestAffinityInvalidateRejectsFailure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "no", http.StatusBadGateway)
	}))
	defer srv.Close()
	client := NewClient("control")
	address := strings.TrimPrefix(srv.URL, "http://")
	if err := client.AffinityInvalidate(context.Background(), address, "00000000-0000-0000-0000-000000000001", []byte(`{}`)); err == nil {
		t.Fatal("expected a non-2xx failure")
	}
}

type affinityPeer struct {
	calls    int
	failures int
	bodies   []string
}

func (p *affinityPeer) Meta(context.Context, string) (Meta, error) { return Meta{}, nil }
func (p *affinityPeer) Live(context.Context, string) bool          { return true }
func (p *affinityPeer) Ready(context.Context, string) bool         { return true }
func (p *affinityPeer) Status(context.Context, string, string) (Status, error) {
	return Status{}, nil
}
func (p *affinityPeer) Push(context.Context, string, string, Snapshot) error { return nil }
func (p *affinityPeer) AffinityInvalidate(_ context.Context, _, _ string, body []byte) error {
	p.calls++
	p.bodies = append(p.bodies, string(body))
	if p.failures > 0 {
		p.failures--
		return errors.New("temporary")
	}
	return nil
}

func TestPushAffinityInvalidationUsesEpochAndRetries(t *testing.T) {
	db := &fakeDB{
		row: func(q string, _ []any) fakeRow {
			if strings.Contains(q, "affinity_manual_epoch") {
				return fakeRow{values: []any{int64(7)}}
			}
			return fakeRow{err: pgx.ErrNoRows}
		},
		rows: func(q string, _ []any) [][]any {
			if strings.Contains(q, "core_instances") {
				return [][]any{{"core:8080"}}
			}
			return nil
		},
	}
	peer := &affinityPeer{failures: 1}
	runtime := &Runtime{Pool: db, Peer: peer, Metrics: metrics.New()}
	runtime.PushAffinityInvalidation(context.Background(), []store.AffinityKey{{DownstreamKeyID: "downstream", PromptCacheKey: "prompt"}}, false)
	if peer.calls != 2 {
		t.Fatalf("calls = %d", peer.calls)
	}
	if !strings.Contains(peer.bodies[1], `"manual_epoch":7`) || !strings.Contains(peer.bodies[1], `"prompt_cache_key":"prompt"`) {
		t.Fatalf("body = %s", peer.bodies[1])
	}
	if len(db.reads) == 0 || !strings.Contains(db.reads[0], "conversation_affinity") || !strings.Contains(db.reads[0], "state in ('running','draining','stopping')") {
		t.Fatalf("core capability predicate missing: %v", db.reads)
	}
}
