package httpapi

import "github.com/IvanLi-CN/token-ne/server/internal/retention"

func (a *API) retentionService() (*retention.Service, bool) {
	s, ok := a.repo.(retention.Store)
	if !ok {
		return nil, false
	}
	return &retention.Service{Store: s}, true
}
