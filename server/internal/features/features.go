// Package features is the compiled registry of product capabilities that an
// administrator may configure at runtime. Metadata lives in code so every listed
// feature has an implementation; the store owns only the persisted value.
package features

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"
)

// Lifecycle is the durable lifecycle of a feature. Standard features may live
// indefinitely; experimental features must carry an owner, exit criteria, and a
// removal deadline.
type Lifecycle string

const (
	Standard     Lifecycle = "standard"
	Experimental Lifecycle = "experimental"
)

// ControlType names the typed control a feature exposes.
type ControlType string

const (
	Toggle ControlType = "toggle"
	Select ControlType = "select"
	Number ControlType = "number"
)

// Control describes the value a feature accepts. Options applies to select;
// Min and Max apply to number.
type Control struct {
	Type    ControlType `json:"type"`
	Options []string    `json:"options,omitempty"`
	Min     *float64    `json:"min,omitempty"`
	Max     *float64    `json:"max,omitempty"`
}

// Definition is one product feature. Key follows the lowercase dot-separated
// module.capability convention and is stable across releases.
type Definition struct {
	Key          string
	Name         string
	Description  string
	Lifecycle    Lifecycle
	Control      Control
	DefaultValue any
	LocalSurface string
	Owner        string
	ExitCriteria string
	RemoveAfter  string
}

const (
	PriceSync            = "prices.sync"
	PriceAutoRefresh     = "prices.auto_refresh"
	ConversationAffinity = "routing.conversation_affinity"
	RouteTrace           = "routing.route_trace"
	ImagesGenerate       = "images.generate"
)

var registry = []Definition{
	{
		Key:          PriceSync,
		Name:         "价格同步",
		Description:  "管理价格源目录与远程价格快照；价格更新必须手动批准。",
		Lifecycle:    Standard,
		Control:      Control{Type: Toggle},
		DefaultValue: false,
		LocalSurface: "/system/models#prices",
	},
	{
		Key:          PriceAutoRefresh,
		Name:         "自动更新价格源",
		Description:  "定时抓取远程价格快照并在存在可更新模型时站内提醒；不会自动修改模型价格。",
		Lifecycle:    Standard,
		Control:      Control{Type: Toggle},
		DefaultValue: false,
		LocalSurface: "/system/models#prices",
	},
	{
		Key:          ImagesGenerate,
		Name:         "生图",
		Description:  "开放 OpenAI Images 端点并允许图像模型出现在 /v1/models。",
		Lifecycle:    Experimental,
		Control:      Control{Type: Toggle},
		DefaultValue: false,
		Owner:        "platform",
		ExitCriteria: "生图连续稳定运行 30 天；删除该功能并让能力无条件开启。",
		RemoveAfter:  "2027-06-30",
	},
	{
		Key:          ConversationAffinity,
		Name:         "会话亲和",
		Description:  "将会话与上游选择绑定，并允许在实时会话中查看和修复亲和状态。",
		Lifecycle:    Standard,
		Control:      Control{Type: Toggle},
		DefaultValue: true,
		LocalSurface: "/live",
	},
	{
		Key:          RouteTrace,
		Name:         "路由轨迹",
		Description:  "记录每次上游尝试、决策快照与转发前拒绝，并在请求、会话和上游详情中展示。",
		Lifecycle:    Standard,
		Control:      Control{Type: Toggle},
		DefaultValue: true,
	},
}

// All returns a copy of the registry so callers cannot mutate package state.
func All() []Definition {
	out := make([]Definition, len(registry))
	for i, definition := range registry {
		out[i] = definition
		out[i].Control.Options = append([]string(nil), definition.Control.Options...)
	}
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

// DefaultRaw returns the registered default as JSON.
func DefaultRaw(definition Definition) (json.RawMessage, error) {
	raw, err := json.Marshal(definition.DefaultValue)
	if err != nil {
		return nil, err
	}
	return raw, nil
}

// Validate returns the canonical JSON value for a definition, or an error when
// the value does not match the registered control schema.
func Validate(definition Definition, raw json.RawMessage) (json.RawMessage, error) {
	if len(raw) == 0 {
		return nil, errors.New("value is required")
	}
	var probe any
	if err := json.Unmarshal(raw, &probe); err != nil {
		return nil, errors.New("value must be valid JSON")
	}
	if probe == nil {
		return nil, errors.New("value is required")
	}
	switch definition.Control.Type {
	case Toggle:
		var value bool
		if err := json.Unmarshal(raw, &value); err != nil {
			return nil, errors.New("value must be a boolean")
		}
		return json.Marshal(value)
	case Select:
		var value string
		if err := json.Unmarshal(raw, &value); err != nil {
			return nil, errors.New("value must be a string")
		}
		for _, option := range definition.Control.Options {
			if value == option {
				return json.Marshal(value)
			}
		}
		return nil, fmt.Errorf("value must be one of %v", definition.Control.Options)
	case Number:
		var value float64
		if err := json.Unmarshal(raw, &value); err != nil || math.IsNaN(value) || math.IsInf(value, 0) {
			return nil, errors.New("value must be a finite number")
		}
		if definition.Control.Min != nil && value < *definition.Control.Min {
			return nil, fmt.Errorf("value must be at least %v", *definition.Control.Min)
		}
		if definition.Control.Max != nil && value > *definition.Control.Max {
			return nil, fmt.Errorf("value must be at most %v", *definition.Control.Max)
		}
		return json.Marshal(value)
	default:
		return nil, fmt.Errorf("unsupported control type %q", definition.Control.Type)
	}
}

// DecodeBool returns a toggle value.
func DecodeBool(definition Definition, raw json.RawMessage) (bool, error) {
	if definition.Control.Type != Toggle {
		return false, errors.New("feature is not a toggle")
	}
	if _, err := Validate(definition, raw); err != nil {
		return false, err
	}
	var value bool
	if err := json.Unmarshal(raw, &value); err != nil {
		return false, err
	}
	return value, nil
}

// Expired reports whether an experimental feature is past its removal deadline.
func Expired(definition Definition, now time.Time) bool {
	if definition.Lifecycle != Experimental || definition.RemoveAfter == "" {
		return false
	}
	deadline, err := time.Parse(time.DateOnly, definition.RemoveAfter)
	if err != nil {
		return true
	}
	return !now.Before(deadline.AddDate(0, 0, 1))
}
