# 上游厂商预设 — 实现覆盖

Status: 控制面、core 与 Web 已实现；本地单元、API、快照与 Web 测试通过。真实 PostgreSQL 迁移/集成与视觉证据待 CI 或部署环境验证。

- 控制面：`00050_upstream_provider_presets.sql` 增加 `provider_preset` 与 `compatibility`；`GET /api/upstream-providers` 提供版本化目录；上游写入校验预设 id、兼容字段与五项 core capability；快照对未声明所需 capability 的 core 整条移除该上游及其能力、路由与策略，并把该 core 挡在流量池外，而不是只剥离兼容覆盖字段；审计记录预设 id、`provider_catalog_version` 与兼容键。
- Core：出站请求移除下游 `Origin`/`Referer`；`Compatibility` 类型与校验；`endpoint_paths`、`request_headers`、`body_defaults`、`rewrite_ops`、`transform_options`、`session_header` 在出站请求上按顺序应用；认证头最后写入；会话头从亲和键哈希派生，缺键时请求级 UUID。
- Web：厂商文档链接使用 `nofollow noopener noreferrer`；上游编辑器厂商选择、编辑器字段 Edited state（compatibility 整体）、Base URL 自动填充、“替换为预设”文本按钮、兼容覆盖 JSON 编辑器、未知预设回显与锁定连接禁用；demo mock 提供同形状的 `/api/upstream-providers` 目录。
- 测试：`server` 全量 `go test ./...`；`core` `cargo test` 与 `cargo fmt --check`；`web` `bun run typecheck`、全量 `bun run test`、`bun run build`、Biome check。
- 待补：真实 PostgreSQL 迁移与集成测试、部署后的 core 能力协商/滚动升级验证、UI 视觉证据。
