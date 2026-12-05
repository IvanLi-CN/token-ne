# 价格台账绑定与共享 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 新增于 2026-12-05，`Lifecycle=active`。
- 2026-12-05 命名从“价格档案 / Price profile”调整为“价格台账 / Price ledger”；旧 per-model 概念保留为 legacy Price profile，仅用于历史文档与兼容读取。
- 本主题取代 `model-upstream-management` 中按模型持有全局价格档案的条款，以及 `price-timeline` 中以 `(model_id, upstream_id)` 为档案键的条款；报价审核、锁、时间轴版本与重算机制继续沿用。
- 旧模型作用域读取端点保留兼容解析；新写入使用价格台账 ID。

## Replacements / Background

- 背景是同一个官方模型可能由上游以多个品质变体提供；下游用不同系统模型区分，但成本必须按官方模型价格计算。
- 选择共享价格台账而不是每模型复制价格，以避免变体价格漂移、重复报价与重复审核。
- 价格源映射采用多对一：多个台账可共享同一源行；一个台账至多一个源行。
- “台账”强调持续维护的历史价格记录，而不是静态归档；“档案”保留给旧的 per-model 概念。

## Related Changes

- None. 记录后续 PR、commit、review 与兼容性引用；不要把任务流水账写入 `SPEC.md`。

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
