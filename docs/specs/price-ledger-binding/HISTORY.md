# 价格台账绑定与共享 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 新增于 2026-12-05，2026-12-06 完成 review 收敛，`Lifecycle=active`。
- 2026-12-05 命名从“价格档案 / Price profile”调整为“价格台账 / Price ledger”；旧 per-model 概念保留为 legacy Price profile，仅用于历史文档与兼容读取。
- 本主题取代 `model-upstream-management` 中按模型持有全局价格档案、按模型生成报价、profile 级锁与价格区编辑入口的条款，以及 `price-timeline` 中以 `(model_id, upstream_id|null)` 为档案键、报价目标、锁粒度与价格编辑入口的条款；报价审核、时间轴版本与重算执行机制继续沿用。
- 锁粒度从 profile 提升为台账：同一台账的全局与全部上游覆盖共享一个锁；需要独立锁或覆盖时使用独立台账。
- 报价目标从模型/profile 改为台账作用域 `(ledger_id, upstream_id|null)`；价格源映射按作用域，每个作用域至多一个映射。
- 没有显式映射的作用域不生成报价，不做台账名称或绑定模型 ID 的名称回退；owner 必须通过源价填入或显式映射建立映射。
- 改绑记录 binding effective instant，并写入带生效区间的绑定历史表；默认 `重算历史` 只处理改绑后事件，改绑前事件需要显式全量重算确认并写审计。
- 摄取按事件 `occurred_at` 从绑定历史解析事件时点台账，而不是直接用模型当前绑定的台账；无法解析时费用为 `null` 并标记可全量重算。
- 台账新增 `pricing_version`，取代按模型的版本作为重算取代依据；任一时间轴发布在同一事务递增台账版本并为全部绑定模型排队。取代只作用于绑定区间被新 job 覆盖的任务。
- 报价与重算引用通过 `price_quote_targets`、`pricing_recalc_batch_ledgers` 和 job 的 `ledger_id` 可查，供删除保护使用；旧运行按迁移的 model → ledger 映射回填。
- 迁移绑定使用 `-infinity` 或最早区段开始时刻，使迁移前事件仍能解析到台账；绑定历史行在删除模型时只标记 `released_at`，不删除。
- 重算 job 在入队时捕获台账、绑定区间与台账 `pricing_version`，调度延迟或之后改绑不改变处理范围。
- 报价基线包含价格源映射身份；映射建立、替换或删除会使未应用报价过期。
- 2026-12-07 收敛：`models.billing_revision_id` 在未定价空洞时改为可空（兼容读缓存），迁移删除旧 `models_fill_billing_revision` 触发器与 `NOT NULL`；绑定行加半开区间、非重叠排他约束与相等拒绝；台账只归档不硬删，并新增 `restore` 与名称冲突；`重算全部历史（含改绑前）` 按历史绑定区间 fan-out。
- 台账不提供硬删路径，只支持归档（`price_revisions`、时间轴与区段受不可变价格历史保护）；归档台账保留并可被事件时点解析与全量重算读取。删除模型后重建同名模型复用未归档的保留台账；台账已归档时新建并写审计。
- 决策记录见 [ADR 0041](../../adr/0041-shared-price-ledgers.md)。

## Replacements / Background

- 背景是同一个官方模型可能由上游以多个品质变体提供；下游用不同系统模型区分，但成本必须按官方模型价格计算。
- 选择共享价格台账而不是每模型复制价格，以避免变体价格漂移、重复报价与重复审核。
- 价格源映射采用多对一：多个作用域可共享同一源行；一个作用域至多一个源行。
- “台账”强调持续维护的历史价格记录，而不是静态归档；“档案”保留给旧的 per-model 概念。

## Related Changes

- ADR 0041: 共享价格台账与按作用域价格源映射。

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
