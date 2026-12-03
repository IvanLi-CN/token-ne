# 生图能力与图像计费 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 核心、控制面与 Web 已实现；PostgreSQL 迁移与 Docker/e2e 通道已通过 CI；`images.generate` 功能门禁与 `/v1/models` 过滤尚未实现
- Lifecycle: active
- Catalog note: 按 OpenAI Images API 与 Responses `image_generation` tool 补齐生图；`/v1/images/variations` 按协议返回 `410`。

## Implementation Coverage

- Requirement coverage: 需求来源为 `../../prd.md` 的 FR-3、FR-23、FR-27 与 FR-29。核心端点、multipart/JSON 改写、单次尝试、图像 SSE 与 usage 在 `core/src/server.rs`、`core/src/proxy/{body,retry,commit,sse,upstream,usage}.rs`；能力/限额在 `core/src/config.rs`、`server/internal/cores/snapshot.go`；图像 token 与价格在 `server/migrations/00022_image_token_dimensions.sql`、`server/internal/{usage,cost,store}`、`server/internal/httpapi/prices.go` 与 `web/src/features/{prices,models}`。
- Verification commands: `cargo test`、`go test ./...`、`bun run typecheck`、`bun run test src/features/prices/prices.test.tsx src/features/models/management.test.tsx`；规范契约检查使用 `bun --no-install <skills>/bin/spec_contract_check.ts --path docs/specs/image-generation/SPEC.md`。
- Rollout facts: 当前实现仍以 `IMAGE_GENERATION_ENABLED` 默认关闭；目标契约是实验性功能 `images.generate` 为唯一权威，环境变量只作一次性迁移种子。只有声明 `images` 能力的 core 获得生图流量，旧 core 保持权重 0。价格源当前不提供图像费率，需手工价格修订或显式覆盖。

## Coverage / rollout summary

- 核心、控制面与 Web 测试通过；PostgreSQL 迁移与 Docker/e2e 已在 CI 执行。

## Remaining Gaps

- `images.generate` 功能注册、环境变量一次性种子、模型 `kind` 分类、关闭时 `/v1/models` 过滤与 `403 feature_disabled` 尚未实现。
- 价格源图像费率填充、历史导入的图像 token 字段与真实上游生图仍待验证；Web 请求/用量页仍只展示文本/音频维度。

## Related Changes

- 本次实现关联的代码与迁移见上方覆盖清单。

## References

- `./SPEC.md`
- `./HISTORY.md`
