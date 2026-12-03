# Cores 管理页 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 2026-12：新增主题，`Lifecycle=active`。
- 本主题替换当前 Cores 单页“部署进度 → 数据面设置 → 核心实例 → 核心版本”的四卡布局。
- `/system/cores` 仍是唯一入口；数据面设置继续留在同一页，不新增独立路由。
- 旧锚点 `#core-instances` 与 `#core-versions` 不再作为导航入口；合并区域使用 `#core-inventory`。
- `/api/cores` 与 `/api/data-plane-settings` 的请求/响应契约不变；部署记录仍受服务端最近 100 条上限约束。

## Replacements / Background

- owner 指出数据面设置在 Cores 下没有子导航入口；同时希望把核心实例与核心版本合成一个按版本倒序、每页 10 条的列表。
- owner 认为部署进度当前把全部部署记录铺开价值不高；最终决定摘要区只显示活跃版本、最后一个不活跃版本与进行中部署，完整历史移到独立页面。
- 版本主行保留版本级操作，实例操作放在展开子行；不引入新的版本生命周期状态，避免用合成状态掩盖事实。
- 数据面设置被明确为控制面全局配置，不是单个核心实例的属性；本主题只调整入口和位置，不改变设置语义。

## Related Changes

- 2026-12：规范、实现状态与主题历史创建；无代码变更。

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
