// Package features is the compiled registry of product capabilities that an
// administrator may enable at runtime. Metadata lives in code so every listed
// switch has an implementation; the store owns only the persisted state.
package features

// Definition is one product feature. Key follows the lowercase dot-separated
// module.capability convention and is stable across releases.
type Definition struct {
	Key            string
	Name           string
	Description    string
	DefaultEnabled bool
	LocalSurface   string
}

const (
	PriceSync            = "prices.sync"
	ConversationAffinity = "routing.conversation_affinity"
)

var registry = []Definition{
	{
		Key:            PriceSync,
		Name:           "价格同步",
		Description:    "从受控价格源获取报价，审核差异并应用到全局或上游价格档案。",
		DefaultEnabled: false,
		LocalSurface:   "/system/models#prices",
	},
	{
		Key:            ConversationAffinity,
		Name:           "对话亲和",
		Description:    "将对话与上游选择绑定，并允许在实时对话中查看和修复亲和状态。",
		DefaultEnabled: true,
		LocalSurface:   "/live",
	},
}

// All returns a copy of the registry so callers cannot mutate package state.
func All() []Definition {
	out := make([]Definition, len(registry))
	copy(out, registry)
	return out
}

// Lookup returns one definition by key.
func Lookup(key string) (Definition, bool) {
	for _, definition := range registry {
		if definition.Key == key {
			return definition, true
		}
	}
	return Definition{}, false
}
