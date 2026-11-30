# 功能配置中心与价格同步开关 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 新增主题：`feature-switches`。
- 取代 `SECOND_PHASE_MODEL_MANAGEMENT` 所代表的开发阶段契约开关。
- 兼容性：移除该开关会改变管理 API 的默认形状和校验，属于破坏性变更。

## Replacements / Background

- 原 `SECOND_PHASE_MODEL_MANAGEMENT` 同时控制 Web 入口、API 响应形状和严格 `capabilities_revision` 校验。它把开发阶段当成用户可见开关，产生“界面未启用但端点仍可调用”的混合状态。
- 新模型把“功能是否启用”和“API 契约版本”拆开：契约始终为当前版本；功能开关只表达产品能力。
- 第一版只注册 `prices.sync`；`模型与价格档案管理`、`流式 usage 注入` 不进入功能中心。
- 价格同步关闭时保留全部数据，重新开启后恢复；关闭是停用能力，不是删除或归档。

## Related Changes

- 实现：`server/migrations/00016_feature_states.sql`，`server/internal/features`，`server/internal/httpapi/features.go`，`web/src/features/features/*`，`web/src/features/prices/feature.tsx`。
- 兼容性：删除 `SECOND_PHASE_MODEL_MANAGEMENT`，管理 API 始终使用当前契约；这是破坏性变更，需要主版本提升。

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
