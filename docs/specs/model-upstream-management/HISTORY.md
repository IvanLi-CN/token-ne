# 模型与上游管理主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 主题由第一期的全局模型、名称映射和上游能力边界扩展而来，当前生命周期为 `active`。
- 第二期保持 `/internal/v1` 线协议路径与配置 schema 版本；路由和承接策略通过可选核心能力 `model_name_routing`、`upstream_model_policy` 协商，只有快照实际携带对应数组时才要求核心声明。
- 全局核心能力集合未变；未声明二期能力的核心仍可通过 `GET /internal/v1/config` 拉取一期快照，但包含路由或策略内容的快照不会被发布给它。
- 管理 API 的开发阶段开关已被删除（ADR 0021）。API 始终要求 `capabilities_revision` 并返回 `capabilities_revision`/`billing_state`；价格同步改由 `prices.sync` 功能开关控制，见 `docs/specs/feature-switches/`。
- 迁移是增量的：`00006` 建表并为既有 Model 回填初始 global 价格修订，`00007` 为回填遗漏的 Model 补建修订后把 `models.billing_revision_id` 收紧为 `NOT NULL`。两期共用同一 `/v1` 与 `/api` 路径，不引入并行版本。
- ADR 0050 放宽上游侧唯一性：同一上游内一条系统模型仍至多一条绑定，一条上游模型可以服务多个系统模型。迁移 `00053` 把绑定主键改为 `(upstream_id, model_id)`；含重复上游模型的快照要求核心能力 `upstream_multi_binding`，未声明该能力的核心不会收到此类快照。

## Replacements / Background

- ADR 0050 取代 ADR 0017 的上游侧唯一性条款；目录项可关联多条绑定，429 冷却按上游模型而非系统模型记录。系统模型侧唯一、绑定作为唯一命名转换、`priority`/`weight` 移除继续有效。
- ADR 0009 先确立“全局模型、映射、上游能力分离”。本主题将上游发现结果、请求名称路由、上游过滤策略和价格作用域继续分离，避免同步结果或价格源直接改变流量。
- 固化的边界：目录成员不自动成为可路由绑定；策略只过滤已有绑定；路由规则只指向系统模型；价格报价只是候选，应用才追加修订；报价应用在事务内重检基线。
- 受限 Glob 是唯一模糊名称语言，服务端控制面、配置校验与 core 三处共用同一语义（仅 `*` 与 `?`，区分大小写，拒绝方括号、花括号、反斜线和控制字符）。
- 内置价格源是仓库内嵌的版本化数据集（`server/internal/pricesource/datasets/builtin.json`），运行时不联网、不接受管理员提交的 URL；更新价格数据即更新该文件并随发布发布。
- 价格更新的固定远程快照由 `price-snapshots` 主题补充：内置价目表仍按发布期构建，不从远程快照生成；远程快照只用于快速设置模型价格，不参与计费、路由或其他系统功能。
- 控制面优先以 `PUT /internal/v1/config` 推送快照，core 仍保留 `GET /internal/v1/config` 拉取路径。

## Related Changes

- ADR 0018 scopes model routes to global or one upstream, replaces `priority` with a dragged `position` inside each scope, drops machine uniqueness and overlap constraints on `pattern`, and removes the system-model-ID short-circuit. It also deletes `default_upstream_model`, leaving the binding as the only naming conversion; catalog install therefore returns only `created` or `exists`.

- ADR 0017 renames the upstream capability relation to an **upstream model binding** (`upstream_model_id` + `model_id`), removes `upstream_model_name`, and drops `priority`/`weight` from the table, snapshot, core contract and upstream surface; candidates fall back to a stable order. Migration `00012` backfills `coalesce(upstream_model_name, model_id)` and dedupes collided fallbacks with an upstream-ID prefix (breaking every pre-existing config snapshot's binding shape).

- The price-source catalog switch is a non-destructive sync mark: turning it on only ensures the global model exists, turning it off deletes nothing, and acceptance plus deletion belong to the Models surface. A deleted model makes the catalog row render off through absence, never through a mark write (ADR 0015, `REQ-MUM-013`/`REQ-MUM-014`).
- [PR #28](https://github.com/IvanLi-CN/token-ne/pull/28) settles the second-phase management contract, including stateless policy publication, producer-side `resolved_model` validation, price-revision backfill, and the shared restricted Glob language.
- [PR #33](https://github.com/IvanLi-CN/token-ne/pull/33) 把二期 schema 迁移 `00006` 合入 `main`。
- 其余实现 PR 编号由 Git 提交记录补全；第二期专用 ADR 见 ADR 0014 与 ADR 0015，主题的取舍同时沿用 ADR 0009。

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
- `../../adr/0009-global-models-with-upstream-capabilities.md`
- `../../adr/0014-model-upstream-management-boundaries.md`
- `../../adr/0015-catalog-sync-mark-vs-model-acceptance.md`
- `../../adr/0050-upstream-model-serves-multiple-system-models.md`
