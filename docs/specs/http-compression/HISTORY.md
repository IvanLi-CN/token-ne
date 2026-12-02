# HTTP 压缩主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整取舍保留在 `docs/adr/`。规范正文以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 主题以 `active` 生命周期引入，替换 `docs/upstream-http.md` 原先「固定 identity、非 identity 直接 502」的压缩合同。
- 既有上游默认 `identity` + `balanced`，升级后请求行为不变；压缩能力需要显式配置后才生效。
- 既有用量字段 `request_bytes` / `response_bytes` 保留原口径，新增字段不改变统计图表。
- 旧 core 未声明 `http_compression` 时，控制面省略压缩快照字段；旧 core 继续以 identity 工作。

## Replacements / Background

- 旧合同把 SSE 扫描、非流式错误检查和字节计数的一致性建立在「永不解压」上。新合同改为「按需解码 + 原始字节透传」，一致性由流式解码与显式字节计数保证。
- 响应侧不重新编码成另一种下游编码：下游接受上游编码时透传，否则解码为 identity。这样避免重复压缩 CPU，并保持图片 payload 的字节语义。
- 编码链与 brotli 不在第一期；它们会扩大流式解码矩阵，而当前上游主流只使用单层 gzip/deflate/zstd。
- `deflate` 同时兼容 zlib-wrapped 与 raw DEFLATE，原因是 HTTP 实现长期存在两种写法；只接受 zlib 会误伤真实上游。

## Related Changes

- 需求定稿：2026-12。
- 后续实现 PR 应在此追加链接与迁移编号。
