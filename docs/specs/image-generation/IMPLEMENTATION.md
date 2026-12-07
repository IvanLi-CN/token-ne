# 生图能力与图像计费 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 核心、控制面与 Web 已实现；`00022` 迁移与 Docker/e2e 通道已通过 CI；`images.generate` 门禁、模型 `kind` 与 `/v1/models` 过滤已实现；生图未计费失败重试与上游级尝试预算已实现（`00045` 迁移、快照字段与 `image_attempt_budget` 能力门控）；`00031` 与 `00045` 的真实 PostgreSQL 迁移验证只在 CI 执行，本地因无 `TEST_DATABASE_URL` 跳过
- Lifecycle: active
- Catalog note: 按 OpenAI Images API 与 Responses `image_generation` tool 补齐生图；`/v1/images/variations` 按协议返回 `410`。

## Implementation Coverage

- Requirement coverage: 需求来源为 `../../prd.md` 的 FR-3、FR-8、FR-23、FR-27 与 FR-29。已实现部分：核心端点、multipart/JSON 改写、图像 SSE 与 usage 在 `core/src/server.rs`、`core/src/proxy/{body,retry,commit,sse,upstream,usage}.rs`；能力/限额在 `core/src/config/`、`server/internal/cores/snapshot.go`；图像 token 与价格在 `server/migrations/00022_image_token_dimensions.sql`、`server/internal/{usage,cost,store}`、`server/internal/httpapi/prices.go` 与 `web/src/features/{prices,models}`。生图重试与上游级尝试预算已落地：未计费失败判定与同一候选重复尝试在 `core/src/proxy/retry.rs`、`core/src/proxy/retry/{setup,deliver}.rs`；快照字段与 core 侧一致性 422 在 `core/src/config/{types,validate}.rs`，`/meta` 能力在 `core/src/telemetry.rs`；控制面的范围校验、更新必填与 409 门禁在 `server/internal/httpapi/{validation,upstreams,catalog}.go`，存储列在 `server/internal/store/{types,resources,catalog}.go`，快照投影、能力门控与发布侧校验在 `server/internal/cores/{snapshot,snapshot_build,snapshot_validation}.go`；编辑器与列动作在 `web/src/features/upstreams`。
- Verification commands: `cargo test`（`core/tests/{images,foundation,routing}.rs` 覆盖 VER-IMG-011/016 的 core 侧）、`go test ./...`（`TestUpstreamImageMaxAttemptsContract` 与 `server/internal/cores/image_attempt_budget_snapshot_test.go`）、`bun run typecheck`、`bun run test src/features/upstreams`（`image-attempts.test.tsx`）；规范契约检查使用 `bun --no-install <skills>/bin/spec_contract_check.ts --path docs/specs/image-generation/SPEC.md`。
- Rollout facts: 实验性功能 `images.generate` 是唯一权威；`IMAGE_GENERATION_ENABLED` 只作一次性迁移种子，已有数据库记录后忽略。功能关闭不改变 core 权重，且未声明 `images` 的 core 快照省略已启用图像模型；开启或删除后，在部署存在已启用图像模型时，未声明 `images` 的 core 保持权重 0，纯文本部署不受影响。价格源当前不提供图像费率，需手工价格修订或显式覆盖。上游级 `image_max_attempts` 默认 1，存量上游行为不变；写入大于 1 需要 core 声明 `image_attempt_budget` 能力，否则返回 `409 core_feature_unavailable`。

## Coverage / rollout summary

- 核心、控制面与 Web 测试通过；PostgreSQL 迁移与 Docker/e2e 已在 CI 执行。

## Remaining Gaps

- 价格源图像费率填充、历史导入的图像 token 字段与真实上游生图仍待验证；Web 请求/用量页仍只展示文本/音频维度。
- 上游是否已计费在本系统中不可观测；重试白名单是按失败类别作出的假设，不是对上游账单的观测。
- `00045_image_max_attempts.sql` 的真库迁移只在 CI 的 PostgreSQL 任务里执行；本地 `go test ./...` 会跳过 DB-backed 用例。

## Related Changes

- 本次实现关联的代码与迁移见上方覆盖清单。

## References

- `./SPEC.md`
- `./HISTORY.md`
