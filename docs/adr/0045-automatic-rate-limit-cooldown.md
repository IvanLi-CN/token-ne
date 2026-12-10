# Automatic rate-limit cooldown

Status: accepted; the cooldown key is superseded by [ADR 0049](./0049-upstream-model-serves-multiple-system-models.md).

上游限流需要自动识别，但不能为每个上游增加新的配置参数。我们决定在 core 内按 `(upstream_id, model_id)` 记录 **Rate-limit cooldown**：只对 `429` 触发，优先使用 `Retry-After`，缺失时按 1/2/4/8/16 秒指数退避并以 30 秒封顶；冷却期内该候选不参与选路，成功一次即清零。所有候选都在冷却时返回 `429` 并带最早的 `Retry-After`，不进入排队；状态只存在于当前 core，不落库、不进快照，也不把 `401/403/5xx` 当作限流信号。

## Consequences

- 多 core 各自学习冷却，跨实例一致需要后续把状态上报控制面再广播。
- 冷却只影响候选选择，不改变上游档位、绑定或人工配置。
- 限流优先级沿用现有档位与亲和顺序，不新增请求优先级字段。
