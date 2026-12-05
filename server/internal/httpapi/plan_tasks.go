package httpapi

import "net/http"

type planTaskTriggerParam struct {
	Name    string `json:"name"`
	Label   string `json:"label"`
	Kind    string `json:"kind"`
	Min     *int   `json:"min,omitempty"`
	Max     *int   `json:"max,omitempty"`
	Default *int   `json:"default,omitempty"`
}

type planTaskView struct {
	TaskType      string                 `json:"task_type"`
	Label         string                 `json:"label"`
	GroupKey      string                 `json:"group_key"`
	GroupLabel    string                 `json:"group_label"`
	Lane          string                 `json:"lane"`
	Triggerable   bool                   `json:"triggerable"`
	TriggerParams []planTaskTriggerParam `json:"trigger_params"`
}

// listPlanTasks mirrors octo-rill's server-owned plan-task catalogue. The
// frontend renders labels and grouping from this response instead of a local
// task-type literal.
func (a *API) listPlanTasks(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{"items": []planTaskView{
		{
			TaskType:      "proxy.subscription.refresh",
			Label:         "订阅更新",
			GroupKey:      "proxy",
			GroupLabel:    "代理",
			Lane:          "scheduled",
			Triggerable:   true,
			TriggerParams: []planTaskTriggerParam{},
		},
		{
			TaskType:      "retention.prune",
			Label:         "保留期清理",
			GroupKey:      "system",
			GroupLabel:    "系统",
			Lane:          "scheduled",
			Triggerable:   true,
			TriggerParams: []planTaskTriggerParam{},
		},
	}})
}
