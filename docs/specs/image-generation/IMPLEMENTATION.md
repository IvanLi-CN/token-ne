# 生图能力与图像计费 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 核心、控制面与 Web 已实现；`00022` 迁移与 Docker/e2e 通道已通过 CI；`images.generate` 门禁、模型 `kind` 与 `/v1/models` 过滤已实现；`00031` 的真实 PostgreSQL 迁移验证待补；生图未计费失败重试与上游级尝试预算已落规格，实现待落
- Lifecycle: active
- Catalog note: 按 OpenAI Images API 与 Responses `image_generation` tool 补齐生图；`/v1/images/variations` 按协议返回 `410`。

## Implementation Coverage

- Requirement coverage: 需求来源为 `../../prd.md` 的 FR-3、FR-8、FR-23、FR-27 与 FR-29。已实现部分：核心端点、multipart/JSON 改写、图像 SSE 与 usage 在 `core/src/server.rs`、`core/src/proxy/{body,retry,commit,sse,upstream,usage}.rs`；能力/限额在 `core/src/config/`、`server/internal/cores/snapshot.go`；图像 token 与价格在 `server/migrations/00022_image_token_dimensions.sql`、`server/internal/{usage,cost,store}`、`server/internal/httpapi/prices.go` 与 `web/src/features/{prices,models}`。生图重试与上游级尝试预算的落点（实现待落）为 `core/src/proxy/retry/{setup,deliver}.rs`、`core/src/config/types.rs`（快照 `Upstream` 结构体与 `Features` 布尔）、`core/src/config/validate.rs`（core 侧 feature/字段一致性 422）、`core/src/telemetry.rs`（`/meta` 的 `FEATURES` 能力表）、`server/internal/httpapi/{validation,upstreams}.go`（校验范围、更新必填与能力门禁）、`server/internal/store/{types,resources,catalog}.go`、`server/internal/cores/{snapshot,snapshot_build,snapshot_validation}.go` 与 `web/src/features/upstreams`。
- Verification commands: `cargo test`、`go test ./...`、`bun run typecheck`、`bun run test src/features/prices/prices.test.tsx src/features/models/management.test.tsx src/features/upstreams/catalog.test.tsx`（新增字段的上游编辑器用例同目录）；规范契约检查使用 `bun --no-install <skills>/bin/spec_contract_check.ts --path docs/specs/image-generation/SPEC.md`。
- Rollout facts: 实验性功能 `images.generate` 是唯一权威；`IMAGE_GENERATION_ENABLED` 只作一次性迁移种子，已有数据库记录后忽略。功能关闭不改变 core 权重，且未声明 `images` 的 core 快照省略已启用图像模型；开启或删除后，在部署存在已启用图像模型时，未声明 `images` 的 core 保持权重 0，纯文本部署不受影响。价格源当前不提供图像费率，需手工价格修订或显式覆盖。上游级 `image_max_attempts` 默认 1，存量上游行为不变；写入大于 1 需要 core 声明 `image_attempt_budget` 能力，否则返回 `409 core_feature_unavailable`。

## Coverage / rollout summary

- 核心、控制面与 Web 测试通过；PostgreSQL 迁移与 Docker/e2e 已在 CI 执行。

## Remaining Gaps

- 价格源图像费率填充、历史导入的图像 token 字段与真实上游生图仍待验证；Web 请求/用量页仍只展示文本/音频维度。
- 生图重试的 fake-upstream 验证、上游是否计费的假设核对，以及新上游字段迁移（`00045_image_max_attempts.sql`）的迁移验证仍待补；合并前需复核该编号仍未被 main 占用。
- 文档面已按本规格更新：`docs/schemas/config.schema.json`（`features.image_attempt_budget`、`upstreams[].image_max_attempts` 与 `≥2 ⇒ 能力为 true` 的 `if/then` 绑定）与 `docs/protocol.md`（能力清单、字段规则、校验范围）。代码仍待落：`server/internal/cores/snapshot_validation.go` 的 `upstreamFieldSet`（当前会拒绝该字段并报 `unknown upstream field`）、快照发布路径、`core/src/config/types.rs` 的快照 `Upstream` 结构与 `Features` 布尔（不新增则字段在反序列化时被静默丢弃、能力永不声明）、`core/src/config/validate.rs` 与 `core/src/telemetry.rs`（`FEATURES` 不新增则该能力无人声明，409 门禁永不解除）、`server/internal/httpapi/{validation,upstreams}.go`（范围校验、更新必填与 409 能力门禁）、`server/internal/store/{types,resources,catalog}.go` 与 Web 上游表单。

## Related Changes

- 本次实现关联的代码与迁移见上方覆盖清单。

## References

- `./SPEC.md`
- `./HISTORY.md`
