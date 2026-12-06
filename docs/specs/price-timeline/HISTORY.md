# 价格时间轴与历史费用重算主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 主题新增，当前生命周期为 `active`。
- 用户可见的价格更新入口由 `price-snapshots` 主题的远程快照手动批准流程替换；本主题的报价应用、基线与时间轴写入继续作为内部契约。
- 本主题取代 `docs/prd.md` 中“价格历史、按时间段重算历史费用”在 out-of-scope 中的条款，以及 `docs/prd.md#fr-20-价格管理` 中“价格修改只影响后续用量、已有 `cost_usd` 不重算”的规则。
- 本主题同时取代 `docs/specs/model-upstream-management/SPEC.md` 中 `REQ-MUM-007` 的“改价不重算历史费用”与 `REQ-MUM-008` 仅按修订基线拒绝过期报价的条款；价格档案内容、作用域优先级、报价审核和锁定确认仍沿用原契约。
- core 与 `/internal/v1` 契约不变；时间轴、报价基线和重算全部在控制面。
- `usage_events.price_revision_id` 继续作为单条用量的计价身份；不新增逐行 `priced_model` 或 `priced_version`。判定陈旧靠“存储修订 vs 时间轴预期修订”。
- 导入历史（`source <> 'gateway'`）默认不参与本地重算；其成本是来源事实，rollup 桶行也不是单请求事实。

## Replacements / Background

- 现状是“点值价格”：摄入时用当前全局/上游档案选价，并把当时的 `price_revision_id` 写入用量事实。延迟到达、回放、旧版本和覆盖删除后的历史事件可能命中错误价格；这正是本次要修正的“费用计算准确性”。
- 价格时间轴把每个 `(model_id, upstream_id|null)` 档案变成左闭右开的区段集合；区段引用`price_revisions`（billing/tiers 不可变；lock 元数据可更新）。每次有效编辑创建不可变时间轴版本，用于审计和乐观锁。
- 费用重算不是保存价格的同步副作用，而是持久化队列上的异步任务：全局单 worker、批次 + 每模型子任务、每有效计价区间的结果与计数器、短事务分批、失败继续、可重试、可取消、可被更新的 `pricing_version` 取代。
- 选择“修订比对”而不是逐行价格版本的原因见 ADR 0034：`usage_events` 已有 `price_revision_id`，比对能精确找出真正变化的行；逐行版本会增加索引与写入推进成本，导入历史又是数十 GB 量级，且 rollup 桶行没有单请求价格版本语义。
- 计费模型采用严格口径：`resolved_model` 非空时只认它；没有解析模型才用 `requested_model`。这移除了旧摄入的 fallback，解析模型缺价时费用为 `null` 而不是错误归因到请求模型。
- 手动重算支持单模型、多模型和全部模型；一次请求创建一个批次，每个模型一个子任务。全部模型在创建时快照，之后新增模型需要另建批次。

## Related Changes

- `docs/prd.md`：已删除“价格历史、按时间段重算历史费用”的 out-of-scope 条目，更新 FR-20 的“不重算历史费用”规则，并在价格术语中补充时间轴、区段、计价版本、重算任务与计费归属模型。
- `DESIGN.md`：系统 → 模型价格区已补充时间轴编辑器、当前价/下一次变更、重算批次面板；旧价格编辑器改为“从当前时刻改价”的兼容入口。
- `docs/architecture.md`、`docs/api.md`、`docs/protocol.md`、`docs/feasibility.md`：已更新严格计费模型、事件时点选价、历史费用异步重算和 `usage_events.price_revision_id` 的权威读路径。
- `openapi.yaml`：时间轴与批次端点已同步；接口契约见 `./SPEC.md` 的 Interfaces。
- `docs/specs/model-upstream-management/SPEC.md`：`REQ-MUM-007` 与 `REQ-MUM-008` 已增加指向本 spec 的取代说明。
- `docs/specs/usage-analytics/HISTORY.md`：导入 rollup 桶在 `GET /api/usage/sources` 的 `requests`、breakdown 排序、请求列表/详情桶标注与尝试/延迟均值排除，由本主题 `REQ-PTL-009` 接管。
- ADR 0034 记录“不引入逐行价格版本”的取舍。

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
- `../../adr/0034-price-revision-comparison.md`
