# 远程价格快照与手动价格更新主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 主题新增，当前生命周期为 `active`。
- 本主题仅对价格更新补充 `docs/specs/model-upstream-management/SPEC.md` 的“运行时不联网”边界；内置价目表仍按发布期构建，不从远程快照生成，也不被远程快照替代。
- 新增标准功能 `prices.auto_refresh`，默认关闭，依赖 `prices.sync`；开启只激活定时抓取和站内提醒，不自动改价。
- 远程快照最多保留 3 个不同版本；只用于快速设置模型价格，不参与计费、路由、模型目录或其他系统功能。
- 用户可见的“获取报价”入口由“更新数据源 → 手动批准”流程替换；报价匹配、基线校验与价格时间轴写入继续作为内部复用契约，不新增第二个改价入口。

## Replacements / Background

- 内置价目表是随发布内嵌的只读快照，无法在运行时反映远程价格变化；本主题新增独立的远程快照存储，避免把内置价目表改成外部构建。
- 自动抓取与自动改价被拆开：定时任务只抓取和比较，提醒只提示可更新的候选，价格写入必须由用户在确认界面手动批准。
- 只保存内容不同的版本，避免每次抓取都挤掉有用历史；保留 3 版用于比较和回看，不参与计费。
- 批准后的写入复用现有价格修订/时间轴，历史价格与历史费用语义不变。

## Related Changes

- `docs/prd.md`：新增 FR-32，更新第二期范围与“不包含”边界。
- `docs/specs/feature-switches/SPEC.md`：新增 `prices.auto_refresh` 的注册、依赖与本地控件要求。
- `docs/specs/model-upstream-management/SPEC.md` / `HISTORY.md`：补充“内置价目表仍按发布期构建；固定远程快照由本主题定义”的边界说明。
- `GLOSSARY.md`：新增内置价目表、远程价格快照、自动更新价格源、价格更新提醒、价格更新候选与价格更新批准。
- `docs/adr/0037-runtime-price-snapshots.md`：记录运行时远程抓取、3 版保留与手动批准的取舍。
- `DESIGN.md`：实现阶段补充价格源卡片的“更新数据源”、提醒与确认抽屉设计。

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
- `../../adr/0037-runtime-price-snapshots.md`
