# 上游档位看板与绑定档位 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 新增主题，`Lifecycle=active`。它扩展 `navigation-ia` 的 **Presentation** 枚举为 `live|list|model`，并取代 ADR 0044 中“档位是上游级字段”的作用域部分；亲和重试行为仍由 ADR 0044 承载。
- 绑定级档位需要数据库迁移、core snapshot schema 升级与旧 core 门禁；管理 API 的绑定载荷从独立启用布尔改为可空档位。上游级 `enabled` 保留为 `tier != 'disabled'` 的派生值。
- 2026-12-13: 实现落地：迁移 00054、绑定档位 snapshot schema 4 与旧 core 门禁、窄写入接口、上游“模型”看板与 demo 场景；本地 Go/Rust/Web 测试通过。视觉证据已确认并落盘。

## Replacements / Background

- owner 要求在上游界面增加“模型”看板：行是系统模型、列是档位、芯片是上游，拖动控制路由档位。
- 讨论中 owner 明确档位必须拆成 `(上游, 系统模型, 档位)` 三元组；上游自身档位是该三元组的缺省值；既有“停用”折叠为三元组的 `关闭`。
- 三元组复用既有 `upstream_models` 绑定行（`(upstream_id, model_id)` 唯一），只增加可空 `tier` 列；`NULL` 表示继承。
- 目录同步资格继续由上游缺省档位决定；绑定级 `blocked` 与 `disabled` 只影响该模型的路由，不改变同步。
- 拖动写显式覆盖，恢复默认才清除；看板内不增删绑定。

## Related Changes

- PR #151: feat(upstreams): add binding tier board and tier-aware routing.

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
