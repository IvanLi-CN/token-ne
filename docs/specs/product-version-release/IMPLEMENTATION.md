# 产品版本发布实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 机制，避免这些细节散落到 PR / Git 历史里。具体发布版本不属于本文档：版本真相是 tag、GitHub Release 与镜像 digest。

## Current Status

- Implementation: 已实现；同版本核心自动部署已实现
- Lifecycle: active
- Catalog note: release workflow 在 publish job 中更新 `latest` 部署通道

## Implementation Coverage

- Requirement coverage:
  - `REQ-PVR-001`、`REQ-PVR-002`、`REQ-PVR-003`、`REQ-PVR-008`: `ops/release/version_policy.py`、`.github/workflows/release.yml`
  - `REQ-PVR-004`、`REQ-PVR-009`: `core/build.rs`、`server/internal/version`、`core/Dockerfile`、`server/Dockerfile`
  - `REQ-PVR-005`、`REQ-PVR-006`、`REQ-PVR-010`: release workflow 的 web/core/API/publish job、Docker build args 和 latest 通道验证
  - `REQ-PVR-007`: `server/internal/httpapi/version.go`、`web/src/components/version-badge.tsx`、`web/src/features/cores/model.ts`、`web/src/features/cores/api.ts`
  - `REQ-PVR-011`: `server/internal/cores/runtime.go`、`server/cmd/api/main.go`、`ops/compose.yaml`、`ops/caddy/bootstrap.json`
  - `REQ-PVR-012`: `.github/quality-gates.json`、`.github/workflows/ci.yml`、`.github/workflows/release.yml`、GitHub ruleset `main-ci-gate`
  - `REQ-PVR-013`: `.github/release-failure-notification.json`、`.github/workflows/release.yml`、`ops/release/test_release_failure_notification_contract.py`
- Verification commands:
  - `python3 -m unittest discover -s ops/release -p 'test_*.py'`
  - `python3 <skills>/policies/quality-gates/assets/scripts/check_quality_gates.py --repo-root . --github-required-checks-file <snapshot> --github-branch-protection-file <snapshot>`
  - `cd core && APP_VERSION=9.9.9 cargo test`
  - `cd server && go test ./...`
  - `cd web && bun run typecheck && bun run lint && bun run test && VITE_APP_VERSION=9.9.9 bun run build`
  - `bun --no-install <skills>/bin/spec_contract_check.ts --path docs/specs/product-version-release/SPEC.md`
- Rollout facts: 发布由 `.github/workflows/release.yml` 的 target-only 手动入口触发；版本真相是 tag、GitHub Release 与镜像 digest，本文件不记录具体发布版本。`latest` 是控制面部署通道，不作为 core 实例身份；动态 core 由控制面按自身构建版本登记并部署同版本精确镜像。

## Planned Implementation

### Release workflow

`.github/workflows/release.yml` 使用 `workflow_dispatch` 的单一 `target` 输入（`patch`、`minor`、`major`、`X.Y.Z`、`rc`、`X.Y.Z-rc.N`），job graph 为：

```text
resolve -> tag -> (web, core-image) -> api-image -> publish
      \-> (any failure) -> failure-context -> notify-failure
```

- `resolve`：校验 `main`、target、trusted final baseline、source SHA 和当前 SHA 的 `ci` 结果。
- `tag`：创建或确认不可变 `vX.Y.Z`；同 SHA 已有 tag 只允许恢复。
- `web`：独立 `bun install` 与 `bun run build`，注入 `VITE_APP_VERSION`，上传 `web/dist`。
- `core-image`：Buildx 构建并推送 `token-ne-core:X.Y.Z`；若 tag 已存在，校验 OCI revision/version 后复用原 digest，不覆盖。
- `api-image`：下载 `web/dist`，构建并推送 `token-ne-api:X.Y.Z`；不在 Docker 内重建前端；已有镜像同样校验后复用。
- `publish`：重新校验 tag 指向 source SHA，对两个 GHCR 精确镜像执行匿名 `docker pull`，对比拉取 digest 与构建 digest；随后发布并匿名验证 `latest` 部署通道，再创建 GitHub Release。新 package 默认 private，首次发布需要 owner 在 package settings 中切到 public 后重跑同 identity 发布。
- `resolve` 的 `Verify source and CI` 由 `ops/release/ci_gate.py` 执行：按 SHA 读取最新 `ci` workflow run 的 jobs，要求 `.github/quality-gates.json` 的**全部** `required_checks` 为 `completed:success`。它不读取 `commits/{sha}/check-runs`，因此其它 workflow（包括 release 自身的同名 job）无法满足或污染门禁；同一 job 在 `always()` 下写出 `release-context` artifact（`repository`、`workflow`、`run_id`、`run_attempt`、`run_url`、`actor`、`event`、`target`、`source_sha`、`version`、`tag`、`recovery`；未解析时写 `unresolved`）。
- `failure-context`：任一阶段失败时把 `release-context` 转存为 7 天的 `release-failure` artifact；不重试、不发布、不改 identity。
- `notify-failure`：读取 `release-failure`，写出 metadata-only step summary。transport 为 GitHub 原生（run 失败即通过 GitHub 通知设置送达），选择记录在 `.github/release-failure-notification.json`，无 secret、无外部 notifier、不 checkout 调用方代码。

### Pre-release channel

- `ops/release/version_policy.py` 用同一 target 字段解析 final 与 `-rc.N`；符号 `rc` 从 baseline 的下一个 final 切出，序号按 base 递增，`rc.0` 非法。
- 预发布 tag 不推进 trusted final baseline；`release.yml` 的 `publish` 在 `prerelease=true` 时跳过 `latest` 别名更新，并以 `--prerelease` 创建 Release。
- `deploy-demo.yml` 在 `workflow_run` 路径上检测到预发布 tag 即跳过站点发布。
- final 与预发布在 source 维度互斥；恢复仍只允许同一 identity 的 re-run。

### Compatibility assessment

- `.github/workflows/version-impact.yml` + `ops/release/version_impact.py` 生成 `version-impact.json`，记录 `public-api` 与 `persistent-state` 的 planned/current/verified 影响。
- 该记录显式声明 `target_selection: out-of-scope`，不作为 required check、不写 `main`、不参与发布解析（`docs/specs/version-compatibility/SPEC.md`）。

### Quality gates

- `.github/quality-gates.json` 是仓内质量门禁真相：`main` PR-only、`disallow_direct_pushes`、`require_signed_commits`、9 个 required checks，`web-e2e` 为 informational。
- GitHub 规则集 `main-ci-gate` 与本声明对齐：required status checks、`pull_request`、`required_signatures`、`deletion`、`non_fast_forward`。
- 含 required checks 的 PR gate workflow 必须声明 `merge_group` 触发，否则 `check_quality_gates.py` 报 merge-queue drift。
- 校验命令及真 GitHub 快照由 owner 提供；checker 报告 `status: ok` 且无 `github_alignment` / `branch_protection_alignment` drift 才算对齐。

### Version propagation

- `core/build.rs` 从 `APP_VERSION` 写入 `TOKEN_NE_VERSION`，core 的 `/internal/v1/meta` 与状态接口报告该版本。
- `server/internal/version` 由 `-ldflags` 注入 `Version`、`Commit`、`BuiltAt`。
- `server/internal/httpapi` 增加公开 `GET /api/version`。
- `web/vite.config.ts` 注入 `VITE_APP_VERSION`，构建时生成 `web/dist/version.json`。
- Web 版本展示读取 `GET /api/version`，不直接使用 `web/package.json`。页脚同时读取 `GET /api/cores`；前台标签页内活跃 core 版本每 20 秒、控制面版本每 60 秒重读；无正权重实例显示 `未接流`，读取失败显示 `不可用`，加载中显示 `…`。
- 开发构建报告 manifest 默认版本；发布构建显示精确 `X.Y.Z`。
- 控制面以同一构建注入的 `version.Version` 与 commit 登记当前 core 版本，缺少同版本 active/warming 实例时自动创建精确 tag 的部署；控制循环周期性重试，API 重启和滚动版本升级均保持幂等。
- Compose 不声明 core service；Caddy bootstrap 的 `/v1/*` 路由为空池时 fail-closed 返回 503，核心配置确认后由运行时完整配置接管。

### CI efficiency

- `resolve` 使用 `fetch-depth: 0` 获取 tags；构建 job 使用浅 checkout。
- `web` 与 `core-image` 并行；`api-image` 只依赖 `web`。
- 前端只构建一次，通过 artifact 传递。
- 发布 workflow 不重复跑完整测试，只校验当前 SHA 的 main `ci` 结果。
- Buildx 使用 GHA cache，scope 分别为 `token-ne-core` 与 `token-ne-api`。
- Rust/Go 构建使用 BuildKit cache mount；Bun 使用 `~/.bun/install/cache`。
- 首期只构建 `linux/amd64`，不使用 QEMU。
- PR CI 只增加 version policy 测试，不构建生产镜像。

### File change plan

| Path | Change |
| --- | --- |
| `.github/workflows/release.yml` | 新增 target-only 手动发布 workflow |
| `.github/workflows/ci.yml` | 增加 version policy 测试 job |
| `ops/release/version_policy.py` | target 解析、baseline、tag 冲突和 recovery |
| `ops/release/test_version_policy.py` | version policy 单元测试 |
| `core/build.rs` | 注入 `TOKEN_NE_VERSION` |
| `core/Dockerfile` | 增加 `APP_VERSION`、`GIT_COMMIT`、`BUILD_TIME` build args |
| `core/src/telemetry.rs` | 使用构建版本 |
| `core/src/state.rs` | 使用构建版本 |
| `core/src/proxy/usage.rs` | 使用构建版本 |
| `server/Dockerfile` | ldflags 注入版本，复制 Web dist |
| `server/internal/version/version.go` | 版本变量 |
| `server/internal/httpapi/router.go` | 注册 `GET /api/version` |
| `server/internal/httpapi/version.go` | 版本响应 |
| `server/internal/httpapi/version_test.go` | 版本响应测试 |
| `web/vite.config.ts` | 注入 `VITE_APP_VERSION` 并生成 `dist/version.json` |
| `web/src/components/version-badge.tsx` | 页脚运行时版本展示 |
| `web/src/components/version-badge.test.tsx` | 版本展示测试 |
| `docs/api.md` | 运行时版本接口说明 |
| `openapi.yaml` | `/api/version` 契约 |
| `docs/tech-selection.md` | 镜像标签改为精确 `X.Y.Z` |
| `docs/architecture.md` | 发布和版本传递边界 |
| `docs/runbooks/release.md` | 手动发布与恢复 runbook |
| `GLOSSARY.md` | release target、canonical/effective version、release identity |
| `docs/README.md` | 新 Spec 与 Runbook 索引 |

## Coverage / rollout summary

- 101 为生产实例：控制面跟随 `latest` 通道更新，动态 core 由控制面按自身构建版本自动登记并部署同版本精确镜像。
- 无新增 release identity；本变更只改变运行时 core 选择与部署方式。

## Remaining Gaps

- GHCR package 权限、tag protection 和 `GITHUB_TOKEN` 权限属于 owner 侧前置条件。
- 自动部署失败会保留原版本流量并停止该产品版本的自动重试；需要由管理员检查失败部署后手动重新部署。

## Related Changes

- [ADR 0013](../../adr/0013-runtime-managed-core-lifecycle.md)

## References

- `./SPEC.md`
- `./HISTORY.md`
- [ADR 0011](../../adr/0011-mutable-deployment-channel.md)
