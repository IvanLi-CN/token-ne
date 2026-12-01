# 实时管理界面 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 未开始
- Lifecycle: active
- Catalog note: 需求契约已落；SSE、core 活跃快照与前端页面均未实现。

## Implementation Coverage

- Requirement coverage: 0 / 25。尚无模块覆盖 `REQ-LIVE-*`。
- Verification commands: 计划使用 `cd core && cargo test`、`cd server && go test ./...`、`cd web && bun run test`、`cd web && bun run build` 与 Playwright；当前无新增测试。
- Rollout facts: 尚无迁移、接口或前端变更；`usage_events.prompt_cache_key` 未添加。

## Coverage / rollout summary

- 当前没有可报告的 rollout 事实。

## Remaining Gaps

- `/api/events` SSE 通道、topic/replay/心跳与重连。
- core 活跃登记表、`GET /internal/v1/live`、控制面 500ms 差量与多实例去重。
- `usage_events.prompt_cache_key` 迁移与 core 请求字段采集。
- `/live` 页面、KPI/趋势/时间线/热图/模型性能/工作集/实时记录/错误/路由/出站代理/新鲜度面板。
- demo 场景、mock `/api/events`、Playwright 与视觉证据。
- PRD FR-28、DESIGN 页面与 ADR 0021/0022 已记录，但实现仍未开始。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
