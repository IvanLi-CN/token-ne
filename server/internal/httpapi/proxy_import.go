package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/proxyimport"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

const proxyImportLimit = 2 << 20
const proxyImportMaxNodes = 500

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
		if errors.As(err, &maxErr) || errors.Is(err, io.ErrUnexpectedEOF) {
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
	writeJSON(w, 200, proxyImportView{Format: string(format), Entries: proxyImportEntries(nodes, issues)})
}

func (a *API) importProxyNodes(w http.ResponseWriter, r *http.Request) {
	in, ok := readProxyImport(w, r)
	if !ok {
		return
	}
	format, nodes, issues := proxyimport.ParseFormat(in.Content)
	if len(nodes) > proxyImportMaxNodes {
		fail(w, r, 422, "proxy_import_too_many", "proxy import exceeds 500 nodes", detail("content", "split the import"))
		return
	}
	nodes, duplicateIssues := proxyimport.Deduplicate(nodes)
	issues = append(issues, duplicateIssues...)
	if len(nodes) == 0 {
		fail(w, r, 422, "proxy_import_empty", "proxy import contains no valid nodes", nil)
		return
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
		_, err := a.repo.SaveEgressProxy(r.Context(), p, true, a.egressPorts(), auditFor(r, "egress_proxy.import", "egress_proxy", p.ID))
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
			view.Entries[index].Code = "storage_unavailable"
			view.Entries[index].Message = "profile could not be created"
			continue
		}
		view.Imported++
	}
	writeJSON(w, 200, view)
}

func proxyImportEntries(nodes []proxyimport.Node, issues []proxyimport.Issue) []proxyImportEntryView {
	entries := make([]proxyImportEntryView, 0, len(nodes)+len(issues))
	for _, n := range nodes {
		entries = append(entries, proxyImportEntryView{
			Line: n.Line, Name: n.Name, Protocol: n.Protocol, Server: n.Server, Port: n.Port,
			Transport: string(objectOrEmpty(n.Transport)), TLS: string(objectOrEmpty(n.TLS)),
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
