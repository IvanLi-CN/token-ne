package httpapi

import "github.com/IvanLi-CN/token-ne/server/internal/retention"

func (a *API) retentionService() (*retention.Service, bool) {
	s, ok := a.repo.(retention.Store)
	if !ok {
		return nil, false
	}
	return &retention.Service{
		Store: s, Timezone: a.cfg.Timezone, TimezoneSet: a.cfg.TimezoneSet,
		RetentionDays:                a.cfg.UsageRetentionDays,
		ConversationRetentionDays:    a.cfg.ConversationRetentionDays,
		ConversationIdleAfterMinutes: a.cfg.ConversationIdleAfterMinutes,
		ConversationEndAfterMinutes:  a.cfg.ConversationEndAfterMinutes,
	}, true
}
