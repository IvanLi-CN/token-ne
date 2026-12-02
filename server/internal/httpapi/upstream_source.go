package httpapi

import (
	"net/http"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

// deriveUpstreamSource keeps provenance under server control. A Cookie-created
// upstream is always manual; a System API Key may request hub_companion metadata
// but never chooses the recorded key identity.
func deriveUpstreamSource(r *http.Request, in store.UpstreamSource) (store.UpstreamSource, []Detail) {
	key, ok := systemPrincipal(r)
	if !ok {
		return store.UpstreamSource{Type: "manual"}, nil
	}
	if in.Type != "" && in.Type != "manual" && in.Type != "hub_companion" && in.Type != "system_api_key" {
		return store.UpstreamSource{}, detail("source.type", "must be manual, hub_companion or system_api_key")
	}
	out := in
	out.SystemAPIKeyID = &key.ID
	out.SystemAPIKeyName = &key.Name
	hub := in.Type == "hub_companion" || in.HubKeyID != nil || in.HubKeyName != nil ||
		in.HubProjectID != nil || in.HubListingID != nil || len(in.HubChannelIDs) > 0 || len(in.HubModelIDs) > 0 || in.Imported
	if !hub {
		out.Type = "system_api_key"
		out.HubKeyID = nil
		out.HubKeyName = nil
		out.HubProjectID = nil
		out.HubListingID = nil
		out.HubChannelIDs = nil
		out.HubModelIDs = nil
		out.Imported = false
		return out, nil
	}
	out.Type = "hub_companion"
	if out.HubKeyID == nil || *out.HubKeyID == "" {
		return store.UpstreamSource{}, detail("source.hub_key_id", "is required for hub_companion")
	}
	if out.HubKeyName == nil || *out.HubKeyName == "" {
		return store.UpstreamSource{}, detail("source.hub_key_name", "is required for hub_companion")
	}
	return out, nil
}
