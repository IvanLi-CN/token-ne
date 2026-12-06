# 功能配置中心、功能生命周期与生图门禁 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 新增需求：功能生命周期分为普通与实验性；控件支持 `toggle`、`select`、`number`；数据库/设置界面是唯一权威，环境变量只作一次性迁移种子。
- 明确禁止产品功能层的灰度、百分比、按 Key cohort 与隐藏部署开关；core 权重和上游流量分配不属于功能中心。
- 生图门禁从 `IMAGE_GENERATION_ENABLED` 迁移到实验性功能 `images.generate`；关闭时 `/v1/models` 隐藏图像模型，图像端点返回 `403 feature_disabled`。
- 新增主题：`feature-switches`。
- 取代 `SECOND_PHASE_MODEL_MANAGEMENT` 所代表的开发阶段契约开关。
- 兼容性：移除该开关会改变管理 API 的默认形状和校验，属于破坏性变更。

## Replacements / Background

- 原 `SECOND_PHASE_MODEL_MANAGEMENT` 同时控制 Web 入口、API 响应形状和严格 `capabilities_revision` 校验。它把开发阶段当成用户可见开关，产生“界面未启用但端点仍可调用”的混合状态。
- 新模型把“功能是否启用”和“API 契约版本”拆开：契约始终为当前版本；功能开关只表达产品能力。
- `prices.sync` 保持为普通功能；`images.generate` 注册为实验性功能。`模型与价格档案管理`、`流式 usage 注入` 不进入功能中心。
- 价格同步关闭时保留全部数据，重新开启后恢复；关闭是停用能力，不是删除或归档。
- 价格同步的本地入口从独立卡片并入价格源卡片标题行；价格源筛选与模型列表合并为同一卡片。关闭功能时开关与说明仍保留。价格更新的站内提醒与手动确认抽屉由 `price-snapshots` 主题实现。
- 新增标准功能 `prices.auto_refresh`（自动更新价格源），默认关闭，依赖 `prices.sync`；只激活远程价格快照的定时抓取和站内提醒，不自动改价。

## Related Changes

- 实现：`server/migrations/00019_feature_states.sql`、`server/migrations/00031_feature_lifecycle_and_model_kind.sql`、`server/internal/features`、`server/internal/store/features.go`、`server/internal/httpapi/features.go`、`server/internal/cores/snapshot.go`、`core/src/server.rs`、`core/src/proxy/routing.rs`、`web/src/features/features/*`。
- 兼容性：删除 `SECOND_PHASE_MODEL_MANAGEMENT`，管理 API 始终使用当前契约；这是破坏性变更，需要主版本提升。

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
