# 请求详情与上游错误观测 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 新主题，Lifecycle 为 `active`。
- 新字段为可空列，旧 Core 与历史行保持 `null`；下游错误契约不变。
- v1 摄入协议忽略未知字段，新 Core 向旧 API 发送新字段不会导致摄入失败。

## Replacements / Background

- 请求 `01a23f92-71ae-73c5-8f59-9b15af975b59` 失败时，上游返回 `200` + SSE `event: error`，实际原因为 `gateway_concurrency_limit` / `rate_limit_error`。Core 只记录 `upstream_stream_error` 与固定文案 `upstream stream failed`，上游 170 B 错误体被丢弃。
- 排障需要在请求详情中看到上游结构化错误，同时保持“不保存请求/响应正文”的边界；取舍见 ADR 0035。
- 请求详情此前是页面内本地状态，无法复制 URL 分享；本主题引入 `/requests?request=<request_id>` 深链。

## Related Changes

- None. Record PR, commit, review, and compatibility references here; do not add task history to `SPEC.md`.

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
