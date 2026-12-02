# HTTP 压缩实现状态

> 规范正文以 `./SPEC.md` 为准；本文件只记录当前实现覆盖、rollout 与剩余缺口。

## 当前状态

- core、控制面与 Web 已实现；核心压缩 round trip 测试通过。
- 数据库集成测试在本机无 PostgreSQL 时跳过，沿用仓库现有 CI 门禁。

## 已覆盖

- core：下游请求体解码；上游 request compression policy 与级别；上游响应接受、流式解码与下游透传/解码协商；请求/响应字节与算法观测。
- 控制面：`00023_http_compression.sql` 迁移、上游覆盖字段、全局默认设置、API 校验、快照有效策略解析与 `http_compression` 能力门禁。
- 用量：`usage_events` 持久化 15 个压缩/字节字段；记录与详情 API 返回；旧 `request_bytes`/`response_bytes` 口径不变。
- 实时：live 快照携带请求侧压缩事实与可得的响应侧事实。
- Web：上游编辑/列表、全局默认设置、调用详情“传输压缩”区域；Web Demo 与测试夹具同步。
- 文档：`docs/upstream-http.md`、`docs/errors.md`、`docs/architecture.md`、`docs/protocol.md`、`docs/schemas/config.schema.json`、`openapi.yaml` 已同步。

## 剩余缺口

- 真实 PostgreSQL 集成回填需在 CI 或提供 `TEST_DATABASE_URL` 的环境验证。
- 生产启用非 identity 策略前，应确认全部承载流量的 core 已发布并声明 `http_compression`。
