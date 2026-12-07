# 改写路径保留上游错误并持久化改写结果

## Status

Accepted.

## Context

ADR 0037 建立了 **Upstream error detail** 的采集边界，但只在 SSE 扫描与 `apply_inspection` 中解析上游 `error` 对象。`classify_response` 命中的状态（401/403 映射的 502、408/429/5xx）在 `after_failure` 就被 `terminal_failure` 合成为改写响应，上游 body 从未被读取。

24 小时窗口实测：4,062 次 401/403 映射 502、678 次 429 改写、228 次 5xx 改写的 `upstream_error_*` 全部为 `null`；只有 2,551 次 SSE 断流中的 206 次带上了上游错误。**Failure chain** 的第一段因此长期为空。

同时 `usage_events` 只存 `status_rewritten_from`，不存改写后的错误码。详情页能显示上游 429，却无法解释客户端为什么收到 `upstream_rate_limited`。

## Decision

- Core 在 `after_failure` 中先让 `terminal_failure` 决定是否合成响应，**仅当它返回合成响应时**才读取上游响应体；透传分支（客户端 `x-token-ne-no-status-rewrite`、改写关闭、无规则命中）不读取，否则会把仍要交给客户端的 body 抽干，429 会变成 502、5xx 会变空。读取上限沿用 `limits.nonstream_inspect_bytes`；解析结构化 `error` 对象并写入 `upstream_error_code`、`upstream_error_type`、`upstream_error_message`，截断与隐私边界沿用 ADR 0037。
- `status_rewritten_from` 仅在失败类别确实收到上游 HTTP 状态时写入；传输类（连接、DNS、TLS、首字节/空闲超时）与本地校验/中止类别即使已收到响应头也留空，否则控制面以 422 丢弃整个事件。
- `usage_events` 新增可空 `rewritten_code`；仅在响应被改写时写入改写规则的 `code`。
- 读取超限、超时、非 JSON 或缺少结构化 `error` 对象时放弃解析，三个字段保持 `null`，网关分类与下游状态不变。
- 不持久化原始响应体、响应头或请求体；历史行不回填。

## Considered Options

- **只重做 UI，不动 Core**：失败链第一段永远为空，重做只是把「不知道」排版得更好；拒绝。
- **改写时保留原始响应体**：体积与隐私不可控；拒绝。
- **把改写后的 code 塞进 `error_code`**：会混淆 **Gateway error classification** 与 **Rewrite outcome**，破坏既有语义；拒绝。
- **新增独立 `rewritten_code` 列**：采用，与 `status_rewritten_from` 成对，语义单一。

## Consequences

正面：失败因果链三段在改写请求上完整；不需要正文即可区分限流、鉴权与 5xx。

负面：改写路径多一次有上限的 body 读取；新增一列与一次迁移；上游 `message` 仍可能包含用户内容，隐私边界依赖管理面访问控制。

## References

- `docs/adr/0037-upstream-error-detail-persistence.md`
- `docs/specs/request-detail/SPEC.md`
- `core/src/proxy/retry/deliver.rs`
- `core/src/proxy/retry.rs`
- `core/src/proxy/sse.rs`
