# OMP 会话头作为会话亲和最后回退

Status: accepted

## Context

OMP 19.4.1 只在请求头发送 `X-Session-Id`，其值与 OMP 会话文件 UUID 一致，并在同一 OMP 会话的多次模型请求间保持稳定。token-ne 原先只接受 `prompt_cache_key`、`sticky_key` 及对应请求头；OMP 流量因此没有实时会话键，也没有会话亲和键。

要求 OMP 额外发送 `prompt_cache_key` 需要改客户端配置，不作为默认方案。上游 KV cache 仍按 token 前缀匹配；`X-Session-Id` 只用于网关把同一 OMP 对话的请求固定到同一上游，不参与上游缓存内容识别。

## Considered Options

- 要求客户端发送 `prompt_cache_key`：语义最明确，但需要改 OMP 配置，且其他只发 `X-Session-Id` 的客户端仍不可用。
- 接受通用 `session_id`：覆盖过宽，不同客户端对该字段的稳定性与作用域没有统一约定。
- 只在显式缓存/粘性键之后接受 `X-Session-Id`：覆盖 OMP，同时保留显式键优先。
- 从请求 ID、IP 或内容前缀派生：作用域错误，且内容前缀违反不保存正文的边界。

## Decision

core 在 `prompt_cache_key`、`promptCacheKey`、`metadata` 别名、`sticky_key`/`stickyKey` 及 `x-sticky-key`、`sticky-key`、`x-prompt-cache-key`、`prompt-cache-key`、`x-openai-prompt-cache-key` 全部缺失时，回退请求头 `x-session-id`。显式键存在时 MUST NOT 读取 `x-session-id`。

该值与其他来源使用同一归一化规则（trim、空串视为缺失、截断 256 字符），写入 `usage_events.prompt_cache_key`，并同时用于 **Live conversation** 聚合和 **Affinity key**。不增加通用 `session_id`、`user_id`、客户端 IP 或内容前缀回退。

## Consequences

- OMP 无需修改客户端即可恢复对话级实时聚合与会话亲和。
- 明确依赖 OMP 的 header 语义；若客户端改变 `X-Session-Id` 的作用域，亲和键会随之变化。
- 显式缓存/粘性键仍优先，未来客户端发送 `prompt_cache_key` 时可以平滑切换。
- 通过 session 头建立的自动绑定沿用现有 30 天保留期，不引入单独 TTL 或表结构。
- 上游 KV cache 命中仍由 token 前缀决定；该回退只改变网关选路。
