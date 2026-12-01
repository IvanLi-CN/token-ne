# 实时会话只采集 prompt_cache_key，不保留请求正文

Status: accepted

codex-vibe-monitor 的“正在工作的对话”依赖 `prompt_cache_key`，而 token-ne 明确不持久化请求/响应正文。决定在 core 解析可选 `prompt_cache_key` 并随用量事件落库，空串归一化为 `null`、超长截断到 256；实时会话键为 `(downstream_key_id, prompt_cache_key)`，无 key 的请求各自成为单请求会话，只服务于在途与最近 5 分钟的聚合，不提供会话历史页。正文留证继续作为独立主题与后续演进。

## Considered Options

- 不引入会话标识：拒绝，实时页会退化成请求列表，无法回答“同一任务当前在做什么”。
- 捕获并保留完整请求/响应正文：拒绝，违反“默认不保存正文”的安全承诺，需要脱敏、加密、TTL、访问审计与存储预算，且与实时时效无关。
- 只在内存缓存正文供实时预览：拒绝，仍然把敏感内容带进控制面，崩溃与日志路径不可控。

## Consequences

- `usage_events` 增加可空 `prompt_cache_key`，既有聚合与历史行不受影响。
- 会话只表达元数据聚合，不表达任务成功、用户意图或消息内容。
- demo 必须使用合成 key；事件、SSE、缓存与详情接口都不得出现正文或请求头。
- 若未来要做正文留证，必须单独立项并重新评估安全与保留边界，不能复用本 ADR。
