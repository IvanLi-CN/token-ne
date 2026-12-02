# HTTP 压缩实现状态

> 规范正文以 `./SPEC.md` 为准；本文件只记录当前实现覆盖、rollout 与剩余缺口。

## 当前状态

- 需求契约已定稿。
- 实现未开始。

## 已覆盖

- None

## 剩余缺口

- core：下游请求体解码；上游请求体编码；上游响应编码接受与流式解码；字节计数。
- 控制面：data-plane settings、上游 API/UI、数据库迁移、能力门禁、审计。
- 协议：配置快照新增 `features.http_compression` 与上游有效压缩字段。
- 观测：用量事件、实时快照、记录 API、保留/归档/导入链路。
- 文档：`docs/upstream-http.md`、`docs/errors.md`、`docs/architecture.md` 已同步到新合同。
- 测试：见 `SPEC.md` REQ-HC-011。

## Rollout

- 既有上游默认 `identity` + `balanced`，升级不改变现行为。
- 未声明 `http_compression` 的 core 不接收压缩快照字段，继续按 identity 工作。
- 启用非 identity 策略前需确认全部承载流量的 core 已声明该能力。
