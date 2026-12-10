# 路由轨迹与逐尝试观测 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 新主题，Lifecycle 为 `active`。
- usage event 增加可选 `attempts[]` 与 `route_trace`，usage batch 增加可选顶层 `rejections[]`；旧 core、导入历史与功能关闭期间保持无事实，不回填、不伪造。
- 新增独立表 `request_routes`、`request_attempts`、`route_rejections`；终态 `usage_events` 的记账口径不变。
- 功能开关 `routing.route_trace` 为标准功能，默认启用；关闭停止新事实并隐藏轨迹读面，保留历史，重新启用后恢复。

## Replacements / Background

- 2026-12 需求整理：现有 `usage_events` 每个请求只记录产生终态的那次尝试；实时路由的候选由当前配置重算；请求详情的失败链只覆盖终态；上游记录只统计终态命中。因此无法回答“试过哪些候选、为什么切走、哪些请求经过了这个上游”，转发前拒绝也不可见。
- 关键取舍：逐尝试、决策快照与拒绝事实独立存储，不写入 `usage_events`，避免污染 KPI/费用聚合与列表读取；拒绝事实由 core 按每实例预算聚合，防止 404 风暴打爆写入。
- 展示取舍：请求详情把失败链折叠进终态尝试，只保留一个因果视图；上游记录增加“经过此上游”口径，但对话/模型聚合仍保持落地口径，避免把只尝试过的调用计入 Token、费用与延迟。
- 功能开关取舍：使用标准功能而非实验性功能；关闭是运维降级手段，不改变导航、路由或设置入口的存在性。
- 未采用：历史配置回放、旧数据重算/回填、拒绝到具体上游的归属、跨 core 轨迹拼接。

## Related Changes

- None. Record PR, commit, review, and compatibility references here; do not add task history to `SPEC.md`.

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
- `./contracts/events.md`
- `./contracts/http-apis.md`
- `./contracts/db.md`
