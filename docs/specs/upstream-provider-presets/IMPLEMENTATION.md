# 上游厂商预设 — 实现覆盖

Status: 未开始。需求契约已落；实现待排期。

- 控制面：预设目录、`GET /api/upstream-providers`、上游 `provider_preset` / `compatibility` 字段、审计与能力门禁未实现。
- Core：`endpoint_paths`、`request_headers`、`body_defaults`、`rewrite_ops`、`session_header` 的出站应用未实现；`/internal/v1/meta` 新 capability 未声明。
- Web：厂商选择、预设应用、Edited state、Base URL 自动填充与“替换为预设”按钮未实现。
- 测试：单元、API 集成、core 快照与请求构造、Web 交互与视觉证据均待补。
