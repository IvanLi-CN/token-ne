# ADR 0035: 请求详情保留上游结构化错误字段

## Status

Accepted.

## Context

上游常用 `200` + SSE `event: error` 表达失败。Core 目前在提交前扫描到 error 事件后，只记录网关分类 `upstream_stream_error` 和固定文案 `upstream stream failed`，上游返回的结构化错误对象被丢弃。请求 `01a23f92-71ae-73c5-8f59-9b15af975b59` 的实际原因是 `gateway_concurrency_limit` / `rate_limit_error`，但请求详情只能显示通用分类，无法判断是限流、鉴权还是网络问题。

排障需要保留上游原因，但仓库同时明确不保存请求/响应正文；上游 `message` 可能回显用户内容，存在隐私风险。决策必须在可诊断性与数据最小化之间取平衡。

## Decision

- 在 `usage_events` 增加可空列 `upstream_error_code`、`upstream_error_type`、`upstream_error_message`。
- 只解析上游响应中的结构化 `error` 对象并保存这三个字段；不保存原始响应体、响应头或请求正文。
- `message` 截断到 1024 字符；`code` 与 `type` 截断到 128 字符。非字符串或缺失字段写 `null`。
- 这三个字段只用于管理面请求详情，不进入下游错误响应，也不主动写入应用日志。
- 网关自身的 `error_class`、`error_code`、`error_message` 继续表示**网关错误分类**，不与被上游字段混用。
- 历史行和未提供这些字段的旧 Core 保持 `null`；界面显示 `—`。

## Considered Options

- **只存 `code` 与 `type`**：隐私最稳，但缺少上游给出的可读原因；拒绝。
- **保存原始响应体**：信息最全，但体积、隐私和渲染风险不可控；拒绝。
- **只在 Core 日志记录**：无法从历史请求详情查看，排障仍需登录宿主机；拒绝。
- **保存 `code`、`type`、截断后的 `message`**：采用。在可控体积下保留排障信息，并用“仅管理面、不落日志、不存正文”约束隐私边界。

## Consequences

正面：

- 请求详情可以区分上游限流、鉴权、模型不存在、协议错误等原因。
- 不需要保存正文即可解释大多数上游失败。
- 下游错误契约不变，旧 Core 与历史数据保持兼容。

负面：

- `usage_events` 增加三列，摄入、查询与 OpenAPI 契约需要同步。
- 上游 `message` 仍可能包含用户内容；数据库备份、保留策略和管理面访问控制成为隐私边界。
- 上游错误对象可能不是标准 OpenAI 形状；解析失败时只能保留网关分类。

## References

- `docs/errors.md`
- `docs/api.md`
- `core/src/proxy/sse.rs`
- `core/src/proxy/commit/observation.rs`
