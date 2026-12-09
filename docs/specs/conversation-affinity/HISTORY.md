# 会话亲和 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 新增主题，`Lifecycle=active`。
- 2026-12-06：Live 可见性扩展：有效亲和目标、切换瞬态、每模型 chip、原始 key 详情 URL 与上游亲和计数；5 分钟工作集口径不变。
- 2026-12-06：深链与隐私协调：详情页与管理 API 直接使用 `(downstream_key_id, prompt_cache_key)` 寻址，不引入指纹、注册表或映射表；`usage_events.affinity_previous_upstream_id` 属契约变更：列、捕获与摄入校验尚未落地，因此 `fault_failover` 的 `from` 暂不可得。URL 携带原始 key 是接受的取舍，当前仅有文档级 `no-referrer` 缓解；响应头级策略与访问日志脱敏仍待服务端补齐（绑定审计已用散列目标，不记录原始 key）。
- 2026-12-06：Live 亲和可见性落地：工作集快照每 tick 解析每模型有效目标与切换瞬态，会话卡片 chip/tooltip 与上游亲和计数读取同一快照；逐卡亲和请求移除。
- 2026-12-07：会话详情深链落地：详情页与 scoped 记录直接按 `(downstream_key_id, prompt_cache_key)` 寻址，新增 `00046` 会话时窗索引与 `/requests` 子资源；上游详情由实时主题的 `live.upstream-detail` 批量提供指标。
- 2026-12-09：候选故障覆盖档位偏好：候选上游失败后 core 本地按亲和键记录 30 秒 **Candidate fault**，窗口内该候选排到最后、档位偏好不提升故障候选；故障的自动绑定触发故障接管。完整成功或过期后恢复。该标记不跨 core 共享，也不是上游健康评分；见 ADR 0048。
- 主版本兼容：配置快照只新增可缺省字段，不改变 `config_schema_version`；旧 core 忽略新字段，新 core 在能力缺失时回退原有稳定候选顺序。
- 数据兼容：新增四张亲和表（含 observe 幂等表）与 `usage_events` 可空亲和列；不迁移历史用量为绑定，不回填旧请求。
- 发布兼容：控制面只对声明 `conversation_affinity` 的实例下发 `true`；滚动升级期间允许新旧核心混跑。

## Replacements / Background

- 现有路由只按上游 ID 与上游模型 ID 稳定升序选择候选；同一对话的连续请求会随候选集合变化落到不同上游，丢失上游 prompt cache 命中，并在多上游之间来回切换。
- 参考实现：
  - codex-vibe-monitor：SQLite `pool_sticky_routes`（all-model fallback）与 `pool_sticky_model_routes`（`sticky_key + model_key`），自动亲和按 `promptCacheKey + 归一化模型` 隔离，首次成功写入，人工绑定 conversation-wide，代际栅栏。
  - gpt-load：进程内 LRU + TTL、`Observation/version` CAS、first-success-wins、配置 revision 清空缓存；证明“core 本地缓存”可行，但没有跨实例共享。
  - new-api：可配置 key sources、`prefer|strict` 模式与亲和命中统计；无 CAS。
  - CLIProxyAPI：`InvalidationEpoch`、`CompareAndDelete(expected)`、released-session 检查，用于阻止迟到成功复活旧绑定。
  - LiteLLM：`claim`/`read_affinity_pin` 的本地 pin + 共享层语义；但在调用前写 pin，失败请求也占住 TTL。
  - magpie：`answered`/`opened`/`unanswered` 首次成功三态；文件持久化单机可用、多实例不安全。
- 设计结论：控制面 PostgreSQL 持有权威 **Sticky binding**，core 使用内存 LRU 缓存并在 miss 时回源；自动路由只写精确桶，fallback 只由人工创建；自动精确桶目标失效时故障接管，目标仍在候选但本次失败时不改绑；人工 fallback 或 `manual_seed` 目标不可路由时返回 `503`，不做故障接管。
- OMP 19.4.1 只发送请求头 `X-Session-Id`，其值与 OMP 会话 UUID 一致。该头在显式缓存/粘性键之后作为最后回退，避免要求客户端额外发送 `prompt_cache_key`；见 [ADR 0032](../../adr/0032-omp-session-header-affinity.md)。
- 决策取舍见 [ADR 0030](../../adr/0030-conversation-affinity-bindings.md)。

## Related Changes

- None. Record PR, commit, review, and compatibility references here; do not add task history to `SPEC.md`.

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
- `./contracts/affinity.md`
