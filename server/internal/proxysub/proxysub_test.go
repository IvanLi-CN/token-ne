package proxysub

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/proxyimport"
)

const testVLESS = "vless://11111111-1111-4111-8111-111111111111@proxy.example.com:443?encryption=none&security=reality&type=xhttp&sni=www.example.com&fp=chrome&pbk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&sid=abcd&mode=stream-one&path=%2Fxp-xhttp#Tokyo%20A\n"

func TestValidateFetchAndParse(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(testVLESS))
	}))
	defer server.Close()
	service := &Service{AllowPrivate: true}
	format, nodes, issues, err := service.Validate(context.Background(), server.URL)
	if err != nil {
		t.Fatal(err)
	}
	if format != proxyimport.FormatRaw || len(nodes) != 1 || nodes[0].Protocol != "vless" || len(issues) != 0 {
		t.Fatalf("validate: format=%s nodes=%d issues=%v", format, len(nodes), issues)
	}
}

func TestValidateRejectsPrivateWhenNotAllowed(t *testing.T) {
	service := &Service{}
	_, _, _, err := service.Validate(context.Background(), "https://127.0.0.1:1234/sub")
	if Code(err) != "proxy_subscription_url_invalid" {
		t.Fatalf("code = %q, err = %v", Code(err), err)
	}
}

func TestValidateBodyLimit(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(strings.Repeat("x", MaxBodyBytes+1)))
	}))
	defer server.Close()
	service := &Service{AllowPrivate: true}
	_, _, _, err := service.Validate(context.Background(), server.URL)
	if Code(err) != "payload_too_large" {
		t.Fatalf("code = %q, err = %v", Code(err), err)
	}
}

func TestValidateRejectsMoreThanMaxNodes(t *testing.T) {
	var body strings.Builder
	for i := 0; i < MaxNodes+1; i++ {
		line := strings.Replace(testVLESS, ":443", fmt.Sprintf(":%d", 1000+i), 1)
		body.WriteString(strings.Replace(line, "#Tokyo%20A", "#Node"+strconv.Itoa(i), 1))
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(body.String()))
	}))
	defer server.Close()
	service := &Service{AllowPrivate: true}
	_, _, _, err := service.Validate(context.Background(), server.URL)
	if Code(err) != "proxy_subscription_too_many_nodes" {
		t.Fatalf("code = %q, err = %v", Code(err), err)
	}
}

type timeoutError struct{}

func (timeoutError) Error() string   { return "timeout" }
func (timeoutError) Timeout() bool   { return true }
func (timeoutError) Temporary() bool { return true }

func TestFetchTimeoutClassification(t *testing.T) {
	if !isFetchTimeout(context.DeadlineExceeded) || !isFetchTimeout(timeoutError{}) {
		t.Fatal("timeout errors were not classified as timeouts")
	}
	if isFetchTimeout(errors.New("connection refused")) {
		t.Fatal("non-timeout classified as timeout")
	}
}

func TestBackoffAndJitterStayBounded(t *testing.T) {
	interval := 10 * time.Minute
	if got := backoff(0, interval); got != 30*time.Second {
		t.Fatalf("first backoff = %s", got)
	}
	if got := backoff(2, interval); got != interval {
		t.Fatalf("capped backoff = %s", got)
	}
	if got := jitter(3600); got < time.Hour || got >= time.Hour+6*time.Minute {
		t.Fatalf("jitter out of range: %s", got)
	}
}
