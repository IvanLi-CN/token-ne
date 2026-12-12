# 请求详情与上游错误观测 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 新主题，Lifecycle 为 `active`。
- 新字段为可空列，旧 Core 与历史行保持 `null`；下游错误契约不变。
- v1 摄入协议忽略未知字段，新 Core 向旧 API 发送新字段不会导致摄入失败。
- 2026-12 布局锁定：请求详情固定为结论条 / 失败链 / 关键指标 / 传输 / 明细五段（`REQ-RD-010`，已实现）；思考等级 `reasoning_effort` 已随迁移 `00044` 落地（`REQ-RD-012`）。
- 2026-12 规范扩展：改写路径采集 **Upstream error detail** 并新增可空 `rewritten_code`（`REQ-RD-008`/`REQ-RD-009`，已实现，迁移 `00043`）；历史行保持 `null`，下游错误契约不变。
- 2026-12 传输段改为四段视图（客户端 → 网关 / 网关 → 上游 / 上游 → 网关 / 网关 → 客户端，`REQ-RD-010`，已实现），只展示确实解码过那一段的解码后体积，压缩率按同一段 body 的线上字节取整到 1%。
- 2026-12 修正：改写路径原本把已读到的上游响应体丢掉，`response_bytes_upstream`/`response_bytes_decoded` 恒为空（7 天窗口内 503 有 88.8% 为空、502 全部为空，而当天成功请求 100% 有值）；现随 `REQ-RD-008` 同一次读取写入。

## Replacements / Background

- 请求 `01a23f92-71ae-73c5-8f59-9b15af975b59` 失败时，上游返回 `200` + SSE `event: error`，实际原因为 `gateway_concurrency_limit` / `rate_limit_error`。Core 只记录 `upstream_stream_error` 与固定文案 `upstream stream failed`，上游 170 B 错误体被丢弃。
- 排障需要在请求详情中看到上游结构化错误，同时保持“不保存请求/响应正文”的边界；取舍见 ADR 0037。
- `classify_response` 命中的失败（401/403、408/429/5xx）此前不读取上游 body，24 小时内 4,968 次这类失败的上游错误字段全为空；取舍见 ADR 0040。
- 请求详情此前是页面内本地状态，无法复制 URL 分享；本主题引入 `/requests?request=<request_id>` 深链。

## Related Changes

- 2026-12-11：请求详情深链随一级导航收敛迁移到 `/live/records?mode=history&request=<request_id>`；旧 `/requests?request=` 保留重定向。

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
