package cores

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"

	"go.yaml.in/yaml/v3"
)

type policy struct {
	Schema  int          `json:"schema_version" yaml:"schema_version"`
	Source  string       `json:"policy_source" yaml:"-"`
	Hash    string       `json:"policy_hash" yaml:"-"`
	Enabled *bool        `json:"enabled" yaml:"enabled"`
	Rules   []policyRule `json:"rules" yaml:"rules"`
	Never   struct {
		Statuses    []int `json:"statuses" yaml:"statuses"`
		AfterCommit bool  `json:"after_commit" yaml:"after_commit"`
	} `json:"never_rewrite" yaml:"never_rewrite"`
}

// ExportSnapshot validates and serializes a manual override with explicit
// operator acknowledgement when signature enforcement is configured.
func ExportSnapshot(s *Snapshots, instance string) ([]byte, error) {
	snapshot, err := s.Build(context.Background(), instance, true)
	if err != nil {
		return nil, err
	}
	return snapshot.Body, nil
}

type policyRule struct {
	ID    string `json:"id" yaml:"id"`
	Match struct {
		Statuses  []int    `json:"upstream_status,omitempty" yaml:"upstream_status"`
		Classes   []string `json:"error_class,omitempty" yaml:"error_class"`
		Committed *bool    `json:"committed" yaml:"committed"`
		Exhausted bool     `json:"retry_exhausted" yaml:"retry_exhausted"`
	} `json:"match" yaml:"match"`
	Response struct {
		Status    int     `json:"status" yaml:"status"`
		Code      string  `json:"code" yaml:"code"`
		Message   *string `json:"message,omitempty" yaml:"message"`
		Retryable *bool   `json:"retryable" yaml:"retryable"`
		Preserve  *bool   `json:"preserve_retry_after,omitempty" yaml:"preserve_retry_after"`
		Delay     *int    `json:"default_retry_after_seconds,omitempty" yaml:"default_retry_after_seconds"`
	} `json:"response" yaml:"response"`
}

func (s *Snapshots) readPolicy(last policy) policy {
	if s.PolicyPath == "" {
		return keepOrDefault(last)
	}
	f, openErr := os.Open(s.PolicyPath)
	if openErr != nil {
		if errors.Is(openErr, fs.ErrNotExist) {
			// A missing file must not replace a persisted valid policy.
			return keepOrDefault(last)
		}
		s.reportPolicyRejection(nil)
		return keepOrDefault(last)
	}
	raw, readErr := io.ReadAll(io.LimitReader(f, (1<<20)+1))
	f.Close()
	if readErr == nil && len(raw) <= 1<<20 {
		var p policy
		if yaml.Unmarshal(raw, &p) == nil && p.valid() {
			p.Source = "file"
			p.Hash = Hash(raw)
			return p
		}
	}
	// An invalid edit keeps the previous valid policy and raises a warning.
	s.reportPolicyRejection(raw)
	return keepOrDefault(last)
}

func keepOrDefault(last policy) policy {
	if last.valid() {
		return last
	}
	return defaultPolicyValue()
}

func defaultPolicyValue() policy {
	var p policy
	_ = yaml.Unmarshal([]byte(defaultPolicy), &p)
	p.Source = "default"
	p.Hash = Hash([]byte(defaultPolicy))
	return p
}

func (p policy) valid() bool {
	if p.Schema != 1 || p.Enabled == nil || p.Rules == nil || !p.Never.AfterCommit {
		return false
	}
	blocked := map[int]bool{}
	for _, v := range p.Never.Statuses {
		if v < 100 || v > 599 {
			return false
		}
		blocked[v] = true
	}
	for _, v := range []int{400, 401, 403, 404, 409, 422} {
		if !blocked[v] {
			return false
		}
	}
	ids := map[string]bool{}
	for _, r := range p.Rules {
		m, v := r.Match, r.Response
		if r.ID == "" || len(r.ID) > 128 || ids[r.ID] || m.Committed == nil || *m.Committed || !m.Exhausted || len(m.Statuses)+len(m.Classes) == 0 ||
			v.Status < 500 || v.Status > 599 || v.Code == "" || len(v.Code) > 128 || v.Retryable == nil ||
			v.Message != nil && len(*v.Message) > 1024 || v.Delay != nil && (*v.Delay < 0 || *v.Delay > 86400) {
			return false
		}
		ids[r.ID] = true
		for _, st := range m.Statuses {
			if st != 408 && st != 429 && (st < 500 || st > 599) {
				return false
			}
		}
		for _, cl := range m.Classes {
			switch cl {
			case "connect_error", "dns_error", "tls_error", "first_byte_timeout", "idle_timeout", "upstream_http_error", "upstream_stream_error", "local_validation_error", "client_disconnected", "aborted", "unknown":
			default:
				return false
			}
		}
	}
	return true
}

const defaultPolicy = `{"schema_version":1,"enabled":true,"rules":[
 {"id":"upstream-rate-limit","match":{"upstream_status":[429],"committed":false,"retry_exhausted":true},"response":{"status":503,"code":"upstream_rate_limited","retryable":true,"preserve_retry_after":true,"default_retry_after_seconds":1}},
 {"id":"transient-upstream-status","match":{"upstream_status":[408,500,502,503,504],"committed":false,"retry_exhausted":true},"response":{"status":503,"code":"upstream_unavailable","retryable":true}},
 {"id":"upstream-network-failure","match":{"error_class":["connect_error","dns_error","tls_error","first_byte_timeout","idle_timeout"],"committed":false,"retry_exhausted":true},"response":{"status":503,"code":"upstream_unavailable","retryable":true}},
 {"id":"upstream-stream-error","match":{"error_class":["upstream_stream_error"],"committed":false,"retry_exhausted":true},"response":{"status":503,"code":"upstream_unavailable","retryable":true}}
 ],"never_rewrite":{"statuses":[400,401,403,404,409,422],"after_commit":true}}`
