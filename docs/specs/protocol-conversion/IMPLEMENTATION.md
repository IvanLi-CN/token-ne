# 协议转换实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 核心、控制面与 Web 已实现；真实上游回放待办
- Lifecycle: active
- Catalog note: core 转换器、候选分组、流式事件合成、控制面字段/迁移/能力门禁、Web 协议选择与契约文档已落地；真实 aidock/HUB 联调待补

## Implementation Coverage

- Requirement coverage:
  - `REQ-CONV-001`、`REQ-CONV-003` 至 `REQ-CONV-010`: `core/src/proxy/conversion.rs`、`core/src/proxy/body.rs`、`core/src/proxy/retry.rs`、`core/src/proxy/commit.rs`、`core/src/proxy/routing.rs`
  - `REQ-CONV-002`、`REQ-CONV-012`: `server/internal/store/{types,resources,catalog,live}.go`、`server/internal/cores/{protocol,snapshot,snapshot_validation}.go`、`server/internal/httpapi/{upstreams,catalog,validation}.go`、`server/migrations/00023_upstream_wire_protocol.sql`
  - `REQ-CONV-011`: `core/src/proxy/{commit,usage}.rs`、`server/internal/usage/event.go`、`server/internal/store/usage_ingest.go`、`server/internal/metrics/metrics.go`、`docs/schemas/usage-batch.schema.json`
  - Web: `web/src/features/upstreams/{api.ts,page.tsx,egress.test.tsx}` 的协议选择、保存载荷与 `409 core_feature_unavailable` 提示。
- Verification commands:
  - `cd core && cargo fmt --check && cargo clippy -- -D warnings && cargo test`
  - 本地临时回放：完整 1058 项抓取请求转换通过（5 张工具结果图片、329 个 tool 消息）；原始 2.4 MB 请求未入库。
  - `cd server && go vet ./... && go test -count=1 ./...`
  - `bunx --bun @redocly/cli@latest lint openapi.yaml`
  - `bun --no-install <skills>/bin/spec_contract_check.ts --path docs/specs/protocol-conversion/SPEC.md`
- Rollout facts: 非空 `wire_protocol` 依赖 core 声明 `protocol_conversion`；旧 core 不接收该字段，滚动升级完成前管理 API 拒绝启用。快照对未声明能力的 core 返回 `ErrFeature`，发布路径映射为 `409 unsupported_feature`。

## Pending Contract Updates

- `docs/fixtures/usage-batch.v1.json` 尚未加入 `conversion` 样例；schema 已允许该可选字段。

## Remaining Gaps

- 尚未用真实 aidock/HUB 回放抓取请求；`core/tests/fixtures/conversion/responses-tool-images.json` 覆盖了 5 个工具结果媒体的形状，但不是完整 1058 项原始会话。
- 尚未确认真实 DeepSeek/OpenAI 兼容上游在 reasoning 与流式工具参数上的差异。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
