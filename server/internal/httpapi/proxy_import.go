package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/proxyimport"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

const proxyImportLimit = 2 << 20
const proxyImportMaxEntries = 500

type proxyImportRequest struct {
	Content string `json:"content"`
}

type proxyImportEntryView struct {
	Line           int    `json:"line,omitempty"`
	Name           string `json:"name,omitempty"`
	Protocol       string `json:"protocol,omitempty"`
	Server         string `json:"server,omitempty"`
	Port           int    `json:"port,omitempty"`
	Transport      string `json:"transport,omitempty"`
	TLS            string `json:"tls,omitempty"`
	HasCredentials bool   `json:"has_credentials,omitempty"`
	Status         string `json:"status"`
	Code           string `json:"code,omitempty"`
	Message        string `json:"message,omitempty"`
	ID             string `json:"id,omitempty"`
}

type proxyImportView struct {
	Format   string                 `json:"format"`
	Entries  []proxyImportEntryView `json:"entries"`
	Imported int                    `json:"imported"`
	Skipped  int                    `json:"skipped"`
	Rejected int                    `json:"rejected"`
}

func readProxyImport(w http.ResponseWriter, r *http.Request) (proxyImportRequest, bool) {
	var in proxyImportRequest
	r.Body = http.MaxBytesReader(w, r.Body, proxyImportLimit)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			fail(w, r, 413, "payload_too_large", "proxy import content exceeds 2 MiB", nil)
			return in, false
		}
		fail(w, r, 400, "malformed_request", "invalid proxy import request", nil)
		return in, false
	}
	if strings.TrimSpace(in.Content) == "" {
		fail(w, r, 422, "proxy_import_empty", "content is empty", detail("content", "is required"))
		return in, false
	}
	return in, true
}

func (a *API) previewProxyImport(w http.ResponseWriter, r *http.Request) {
	in, ok := readProxyImport(w, r)
	if !ok {
		return
	}
	format, nodes, issues := proxyimport.ParseFormat(in.Content)
	if proxyImportTooMany(nodes, issues) {
		fail(w, r, 422, "proxy_import_too_many", "proxy import exceeds 500 entries", detail("content", "split the import"))
		return
	}
	nodes, duplicateIssues := proxyimport.Deduplicate(nodes)
	issues = append(issues, duplicateIssues...)
	writeJSON(w, 200, proxyImportView{Format: string(format), Entries: proxyImportEntries(nodes, issues)})
}

func (a *API) importProxyNodes(w http.ResponseWriter, r *http.Request) {
	in, ok := readProxyImport(w, r)
	if !ok {
		return
	}
	format, nodes, issues := proxyimport.ParseFormat(in.Content)
	if proxyImportTooMany(nodes, issues) {
		fail(w, r, 422, "proxy_import_too_many", "proxy import exceeds 500 entries", detail("content", "split the import"))
		return
	}
	nodes, duplicateIssues := proxyimport.Deduplicate(nodes)
	issues = append(issues, duplicateIssues...)
	if len(nodes) == 0 {
		fail(w, r, 422, "proxy_import_empty", "proxy import contains no valid nodes", nil)
		return
	}
	// A retired node_key stays reserved until an explicit purge. Check the whole
	// batch before writing anything so one retired identity cannot leave a
	// partially applied import behind.
	if repo, ok := a.repo.(interface {
		RetiredEgressNodeKeys(context.Context, []string) (map[string]bool, error)
	}); ok {
		keys := make([]string, len(nodes))
		for i, node := range nodes {
			keys[i] = proxyimport.Identity(node)
		}
		retired, err := repo.RetiredEgressNodeKeys(r.Context(), keys)
		if err != nil {
			a.egressError(w, r, err)
			return
		}
		if len(retired) > 0 {
			details := []Detail{}
			for i, key := range keys {
				if retired[key] {
					node := nodes[i]
					details = append(details, Detail{Path: "content", Reason: fmt.Sprintf("node %q (line %d) belongs to a retired profile; purge it before importing", node.Name, node.Line)})
				}
			}
			fail(w, r, 409, "egress_profile_retired", "a retired profile still owns an imported node identity", details)
			return
		}
	}
	view := proxyImportView{Format: string(format), Entries: proxyImportEntries(nodes, issues)}
	for _, issue := range issues {
		if issue.Code == proxyimport.CodeDuplicate {
			view.Skipped++
		} else {
			view.Rejected++
		}
	}
	for index, node := range nodes {
		p := store.EgressProxy{
			ID:          uuid.NewString(),
			Name:        node.Name,
			Protocol:    node.Protocol,
			Server:      node.Server,
			Port:        node.Port,
			Transport:   objectOrEmpty(node.Transport),
			TLS:         objectOrEmpty(node.TLS),
			NodeKey:     proxyimport.Identity(node),
			Enabled:     false,
			Source:      "manual",
			SourceState: "active",
		}
		if node.HasCredentials {
			if len(node.Credentials) > 16384 {
				view.Rejected++
				view.Entries[index].Status = "invalid"
				view.Entries[index].Code = "validation_failed"
				view.Entries[index].Message = "credentials must not exceed 16384 bytes"
				continue
			}
			ciphertext, nonce, err := auth.Encrypt(a.cfg.MasterKey, string(node.Credentials))
			if err != nil {
				view.Rejected++
				view.Entries[index].Status = "invalid"
				view.Entries[index].Code = "internal_error"
				view.Entries[index].Message = "credential encryption failed"
				continue
			}
			p.Ciphertext, p.Nonce = ciphertext, nonce
		}
		audit := auditFor(r, "egress_proxy.import", "egress_proxy", p.ID)
		audit.Payload = egressAuditPayload(p)
		_, err := a.repo.SaveEgressProxy(r.Context(), p, true, a.egressPorts(), audit)
		if errors.Is(err, store.ErrEgressProfileDuplicate) {
			view.Skipped++
			view.Entries[index].Status = "duplicate"
			view.Entries[index].Code = proxyimport.CodeDuplicate
			view.Entries[index].Message = "duplicate node identity"
			continue
		}
		if err != nil {
			view.Rejected++
			view.Entries[index].Status = "invalid"
			view.Entries[index].Code, view.Entries[index].Message = importSaveError(err)
			continue
		}
		view.Imported++
	}
	summary, _ := json.Marshal(map[string]int{"imported": view.Imported, "skipped": view.Skipped, "rejected": view.Rejected})
	audit := auditFor(r, "egress_proxy.import", "egress_proxy", "")
	audit.Payload = summary
	if err := a.repo.RecordAudit(r.Context(), audit); err != nil {
		storageError(w, r, err, "")
		return
	}
	writeJSON(w, 200, view)
}

// proxyImportTooMany rejects a document before its per-entry response is
// built. The parser reports CodeTooMany for a hard safety bound that sits
// above this API limit, so both shapes map to the same error.
func proxyImportTooMany(nodes []proxyimport.Node, issues []proxyimport.Issue) bool {
	if len(nodes)+len(issues) > proxyImportMaxEntries {
		return true
	}
	return len(issues) == 1 && issues[0].Code == proxyimport.CodeTooMany
}

// importSaveError maps the store's field-scoped conflicts onto the same code
// vocabulary the manual egress endpoints use instead of reporting every failed
// row as a storage outage. A name collision is a deterministic conflict with
// an existing profile and is shown as such on that entry.
func importSaveError(err error) (string, string) {
	var field *store.FieldError
	switch {
	case errors.Is(err, store.ErrEgressProfileRetired):
		return "conflict", "node identity belongs to a retired profile; purge it before importing"
	case errors.As(err, &field) && errors.Is(field, store.ErrConflict):
		return "conflict", field.Path + ": " + field.Reason
	case errors.As(err, &field):
		return "validation_failed", field.Path + ": " + field.Reason
	case errors.Is(err, store.ErrConflict):
		return "conflict", "an egress proxy with this name already exists"
	case errors.Is(err, store.ErrReference), errors.Is(err, store.ErrNotFound):
		return "validation_failed", "egress proxy reference is invalid"
	default:
		return "storage_unavailable", "profile could not be created"
	}
}

func safeImportOptions(raw json.RawMessage, keys ...string) string {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return "{}"
	}
	out := make(map[string]json.RawMessage, len(keys))
	for _, key := range keys {
		if value, ok := fields[key]; ok {
			out[key] = value
		}
	}
	encoded, err := json.Marshal(out)
	if err != nil {
		return "{}"
	}
	return string(encoded)
}

func proxyImportEntries(nodes []proxyimport.Node, issues []proxyimport.Issue) []proxyImportEntryView {
	entries := make([]proxyImportEntryView, 0, len(nodes)+len(issues))
	for _, n := range nodes {
		entries = append(entries, proxyImportEntryView{
			Line: n.Line, Name: n.Name, Protocol: n.Protocol, Server: n.Server, Port: n.Port,
			Transport: safeImportOptions(n.Transport, "network", "mode"), TLS: safeImportOptions(n.TLS, "mode"),
			HasCredentials: n.HasCredentials, Status: "valid",
		})
	}
	for _, issue := range issues {
		status := "invalid"
		if issue.Code == proxyimport.CodeDuplicate {
			status = "duplicate"
		}
		entries = append(entries, proxyImportEntryView{
			Line: issue.Line, Name: issue.Name, Status: status, Code: issue.Code, Message: issue.Message,
		})
	}
	return entries
}
