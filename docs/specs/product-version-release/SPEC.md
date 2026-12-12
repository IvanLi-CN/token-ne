# 产品版本发布

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: token-ne 需要一个可审计、可恢复的产品版本发布能力，使 core、控制面 API 和内嵌 Web 使用同一个发布版本，同时保持核心控制协议版本独立。
- In scope: release target 选择、canonical version 解析、tag/Release/镜像身份、构建注入、UI 版本展示、发布失败恢复、控制面按自身运行版本自动部署同版本 core。
- In scope: `main` 的 PR-only 质量门禁对齐、发布失败通知的 metadata-only sidecar 与 transport 选择记录。
- In scope: `-rc.N` 预发布通道及其与 final baseline、`latest`、部署路径的隔离。
- Out of scope: PR label release、发布队列、SemVer 兼容性自动分类（见 `docs/specs/version-compatibility/`，独立于发布）、数据库迁移版本管理、core 控制协议版本管理。

## Terms and Interfaces

- `Release target`: owner 在手动发布入口提供的单一意图值，允许 `patch`、`minor`、`major`、`rc`、完整 `X.Y.Z` 或完整 `X.Y.Z-rc.N`。
- `Canonical version`: 执行端根据 release target 和 trusted final tag baseline 解析出的完整产品版本。
- `Effective version`: 某个构建产物实际携带并对外报告的版本；发布构建等于 canonical version。
- `Release identity`: `source SHA + canonical version + tag + image digest + GitHub Release` 的组合。
- `Mutable deployment channel`: 指向某个 release identity 的可移动标签，用于部署系统发现更新；不参与 release identity 和审计。
- `Trusted final baseline`: 当前 `main` 可达的最高 final `vX.Y.Z` tag；没有时使用虚拟 baseline `0.0.0`。预发布 tag 不参与该 baseline。
- `Pre-release`: `X.Y.Z-rc.N` 形式的候选版本；不推进 trusted final baseline、不推进 `latest`、不进入生产部署。
- `Pre-release base`: 预发布训练的 final 版本；符号 `rc` 取 baseline 的下一个 patch，显式形式取自身前三段。
- Interface: `.github/workflows/release.yml` 的 `workflow_dispatch.target`、`vX.Y.Z` tag、GHCR 精确镜像标签和 `latest` 通道、`GET /api/version`。

## Requirements

### REQ-PVR-001

- 发布入口 MUST 只由 owner 手动触发，并只接收一个 `target` 字段。
- Inputs: `patch`、`minor`、`major` 或完整 `X.Y.Z`。
- Outputs: 被接受的 target 与本次 workflow run 的固定 source SHA。

### REQ-PVR-002

- 执行端 MUST 使用 trusted final tag baseline 解析 canonical version，并拒绝从 `VERSION`、PR label、package manifest 或提交数量推导 target。
- Inputs: release target、当前 `main` 可达的 final tags。
- Outputs: 唯一 canonical version；无 baseline 时以 `0.0.0` 为虚拟 baseline。

### REQ-PVR-003

- 发布 MUST 在固定 source SHA 上建立不可变 `vX.Y.Z` tag，并拒绝把已存在 tag 静默移动到其他 SHA。
- Inputs: canonical version、source SHA、已有 tag。
- Outputs: tag 与 source 的绑定；同一 SHA 的已有 tag 只允许 same-identity recovery。

### REQ-PVR-004

- core、控制面 API 和内嵌 Web MUST 在发布构建中携带同一 canonical version。
- Inputs: canonical version、source SHA、build time。
- Outputs: core 二进制、API 二进制、Web bundle 和 `GET /api/version` 使用同一版本字符串。

### REQ-PVR-005

- Web MUST 独立构建并作为 API 镜像的静态资产发布；API 镜像 MUST NOT 在容器构建中重新构建前端。
- Inputs: `web/` source、canonical version。
- Outputs: 带 `VITE_APP_VERSION` 的 `web/dist` artifact，以及复用该 artifact 的 API 镜像。

### REQ-PVR-006

- 发布 MUST 产出同一版本的 core 与 API 镜像，使用精确 `X.Y.Z` 标签；`<semver>-<sha>` 后缀 MUST NOT 作为 release identity。
- 发布 MUST 同时更新 `token-ne-core:latest` 与 `token-ne-api:latest`，两者 MUST 指向本次 release identity 对应的镜像；`latest` 只作为可变部署通道，MUST NOT 参与 release identity、回滚目标或审计事实。
- core 与 API 镜像 MUST 是 public，并在创建 GitHub Release 前通过匿名拉取验证精确标签和 `latest` 通道的 OCI version/revision。
- Inputs: canonical version、source SHA。
- Outputs: `token-ne-core:X.Y.Z`、`token-ne-api:X.Y.Z`、两个 `latest` 通道，带 OCI version/revision/source labels。

### REQ-PVR-007

- Web UI MUST 提供稳定的运行时版本查看位点，并 MUST 使用控制面运行时值作为展示真相。
- 同一位点 MUST 列出全部 **Active version**（至少一个实例持有正权重）；滚动升级期间有多个活跃版本时 MUST 全部显示，MUST NOT 只显示其中一个。活跃判定 MUST 以权重为准，MUST NOT 引入实例生命周期状态判断；零权重实例（含已排水、已清理）MUST NOT 计入。
- 该位点 MUST 在前台标签页内于 60 秒内反映控制面版本变化、于 20 秒内反映活跃 core 版本变化；页面长时间停留后 MUST NOT 继续显示已被替换的版本。
- Inputs: `GET /api/version`、`GET /api/cores`。
- Outputs: 页脚或设置页以 `API:` 与 `Core:` 两个并列字段分别显示 canonical version 与 short commit、以及活跃 core 版本集合；core 实例明细继续在 Cores 页与实时页运行态展示。

### REQ-PVR-008

- 发布失败 MUST 只允许对同一 canonical version、tag 和 source SHA 重试；MUST NOT 重新计算 successor 或覆盖已存在镜像 tag。
- Inputs: 失败 run、已有 tag、已有镜像。
- Outputs: 同一 identity 的恢复结果或明确失败。

### REQ-PVR-009

- 产品版本 MUST 与 `protocol_version`、`config_schema_version` 和数据库迁移版本保持独立。
- Inputs: canonical version、core 协议元数据。
- Outputs: 互不替代的版本字段与兼容性检查。

### REQ-PVR-010

- 发布 workflow MUST 复用已有前端构建产物，并 MUST 在可用时并行执行互不依赖的构建；普通 PR CI MUST NOT 为每个 PR 构建生产镜像。
- Inputs: workflow jobs、cache 配置、artifact。
- Outputs: 单次前端构建、并行 core/web 构建、无多架构 QEMU 的 `linux/amd64` 产物。

### REQ-PVR-011

- 运行中的控制面 MUST 以自身 `GET /api/version` 使用的构建版本登记并部署相同产品版本的 core；MUST NOT 依赖 Compose 声明的基线核心或让动态 core 使用 `latest`。
- 当该版本已有运行中或预热实例，或存在进行中的部署时，控制循环 MUST 幂等复用，不得重复创建同版本部署；新实例必须通过现有配置确认和权重切换流程后才能接流量。
- 同版本自动部署失败 MUST 保留现有流量实例、停止该版本的自动重建，并要求管理员检查后显式重试；短暂镜像拉取或 Docker 错误可以受限频率重试，不得每个控制循环都重建 deployment。
- Inputs: 控制面构建版本与 commit、核心镜像仓库、已登记版本/实例/部署状态。
- Outputs: 通过兼容检查的同版本精确镜像动态 core 部署；控制面启动或更新失败时 Caddy 的空核心池保持 503。

### REQ-PVR-012

- `main` MUST 是 PR-only 分支：直接 push MUST 被拒绝，required checks MUST 覆盖 `.github/quality-gates.json` 声明的全部 required checks。
- 发布 MUST 校验同一 SHA 的**全部** required checks，MUST NOT 只校验其中一个子集。
- `main` MUST 要求签名提交；受保护分支、required checks 与 GitHub 规则集 MUST 与仓内声明保持一致。
- Inputs: `.github/quality-gates.json`、`.github/workflows/ci.yml` 的 job 集合、GitHub ruleset。
- Outputs: PR-only 的 `main`、required checks 与声明一致的 GitHub 状态。

### REQ-PVR-013

- 预期成功的 workflow MUST 在失败时产生 metadata-only 的失败上下文，MUST NOT 依赖人工轮询 Actions。
- 通知 MUST 是可核验的 sidecar：MUST NOT 在 notifier job 中 checkout 或执行调用方代码，MUST NOT 读取 secret（除非项目已选定带 secret 的 transport）。
- transport MUST 通过已检入的选择记录声明；未选定或配置缺失时 MUST 显式暴露，MUST NOT 静默跳过。
- Inputs: `.github/release-failure-notification.json`、release identity snapshot、失败的 `workflow_run`。
- Outputs: 带 repository、workflow、run URL、head SHA、run attempt、actor 与已解析 release identity 的失败记录。

### REQ-PVR-014

- 发布入口 MUST 接受 `rc` 与显式 `X.Y.Z-rc.N` 作为 target，并与 final target 共用同一字段。
- 符号 `rc` MUST 从 baseline 的下一个 final 版本切出，序号 MUST 从当前 base 下可达的 `-rc.N` 递增；`rc.0` MUST 被拒绝。
- 预发布 tag MUST NOT 推进 trusted final baseline。
- Inputs: release target、当前 `main` 可达的 final 与预发布 tags。
- Outputs: 唯一 canonical 预发布版本，且 `prerelease` 标记为 `true`。

### REQ-PVR-015

- 预发布 MUST NOT 推进 `latest`，MUST NOT 触发 demo 站点部署，MUST NOT 进入生产部署路径。
- 预发布 MUST 创建带 `--prerelease` 的 GitHub Release，并在 notes 中记录 base baseline 与 `latest` 未移动。
- Inputs: `prerelease` 标记、canonical version、baseline。
- Outputs: 与 `latest` 和部署系统解耦的预发布产物。

### REQ-PVR-016

- 同一个 source MUST NOT 同时承载 final 与预发布 tag；被 dispatch 的 source 若已有 final tag 则 MUST NOT 发预发布，若已有预发布 tag 则 MUST NOT 发 final。历史中其他 source 上的预发布 tag MUST NOT 阻塞新的 final 发布。
- 预发布恢复 MUST 复用同一 identity：只有在 `run_attempt > 1` 且 tag 指向同一 source 时才允许；MUST NOT 重算序号或移动 tag。
- Inputs: source tags、`run_attempt`、baseline。
- Outputs: 互斥判定结果或同一 identity 的恢复结果。

## Verification

### VER-PVR-001

- Method: `ops/release/test_version_policy.py` 覆盖 target 接受与拒绝。
- covers: `REQ-PVR-001`
- Pass condition: 仅接受规定 target；多个输入字段或未知 target 失败。

### VER-PVR-002

- Method: version policy 单元测试覆盖无 baseline、有 baseline、精确版本、tag 不存在与非法 baseline。
- covers: `REQ-PVR-002`
- Pass condition: canonical version 只由 target 与 trusted baseline 决定。

### VER-PVR-003

- Method: version policy 测试与 release workflow 的 tag guard。
- covers: `REQ-PVR-003`
- Pass condition: 同 SHA 已有 tag 可恢复；跨 SHA 冲突失败；tag 不被移动。

### VER-PVR-004

- Method: 构建带测试版本执行 `GET /api/version`、core `/internal/v1/meta`，并检查 Web `version.json`。
- covers: `REQ-PVR-004`
- Pass condition: 三个构建产物的版本字符串完全一致。

### VER-PVR-005

- Method: release workflow artifact 检查与 API Docker build 上下文检查。
- covers: `REQ-PVR-005`
- Pass condition: API 镜像使用下载的 `web/dist`，Docker build 不执行 Bun。

### VER-PVR-006

- Method: 检查 GHCR 精确标签和 `latest`、OCI labels、匿名 `docker pull`、拉取 digest 与构建 digest 对比和 release notes。
- covers: `REQ-PVR-006`
- Pass condition: 两个精确 `X.Y.Z` 镜像匿名拉取成功且 digest 与构建 digest 一致；两个 `latest` 匿名拉取成功且 OCI version/revision 与本次 release 一致后才创建 Release。

### VER-PVR-007

- Method: Web 组件测试（fake timer 断言 60 秒 / 20 秒轮询间隔）与浏览器检查（前台标签页 Network 面板观察 `/api/version` 约 60 秒、`/api/cores` 约 20 秒重复请求，标签页隐藏时停止）。
- covers: `REQ-PVR-007`
- Pass condition: UI 显示 API 运行时版本；不会读取旧的 package manifest 版本；两个活跃 core 版本同时出现，零权重与已清理实例不出现；前台停留超过 60 秒后控制面版本、超过 20 秒后活跃 core 版本会重新读取。

### VER-PVR-008

- Method: release policy 恢复测试与 workflow 幂等检查。
- covers: `REQ-PVR-008`
- Pass condition: 失败发布只能重试同一 identity；不会生成下一个版本或覆盖镜像。

### VER-PVR-009

- Method: core 协议测试与 API 版本响应检查。
- covers: `REQ-PVR-009`
- Pass condition: 产品版本变化不改变 `protocol_version` 或 `config_schema_version`。

### VER-PVR-010

- Method: workflow job graph 检查、缓存配置检查和 CI 运行时间对比。
- covers: `REQ-PVR-010`
- Pass condition: 前端只构建一次；core 与 web 并行；PR CI 不构建生产镜像。

### VER-PVR-011

- Method: 核心运行时测试覆盖首次按 API 版本登记并部署、API 重启后同版本部署去重、已有旧版本活动时保留零停机升级、空核心池 Caddy 配置返回 503。
- covers: `REQ-PVR-011`
- Pass condition: 启动引导创建的 core 产品版本与 API 运行时版本完全相同；新 core 未完成配置确认前不能进入 Caddy；同版本重复 reconcile 不创建第二个 deployment。

### VER-PVR-012

- Method: `quality-gates` checker 对仓内声明、workflow inventory 与 GitHub 快照三方对比。
- covers: `REQ-PVR-012`
- Pass condition: checker 报告 `status: ok`，且 `github_alignment` 与 `branch_protection_alignment` 无 drift。

### VER-PVR-013

- Method: `ops/release/test_release_failure_notification_contract.py` 校验 workflow 分类完整性、notifier 无 secret 且不 checkout 调用方代码。
- covers: `REQ-PVR-013`
- Pass condition: 每个 workflow 只被分类一次；被排除的 workflow 不在通知集合中；notifier job 不含 `secrets.` 与 `actions/checkout@`。

### VER-PVR-014

- Method: `ops/release/test_version_policy.py` 的 `PrereleasePolicyTest` 覆盖 base 计算、序号递增、`rc.0` 拒绝与 baseline 隔离。
- covers: `REQ-PVR-014`
- Pass condition: 符号 `rc` 解析为下一 final 的 `-rc.1`；序号按 base 递增且忽略其他 base；`v1.4.1-rc.3` 存在时 final `patch` 仍为 `1.4.1`。

### VER-PVR-015

- Method: `release.yml` 的 `Publish latest deployment aliases` 与 `deploy-demo.yml` 的预发布守卫，配合 Release notes 断言。
- covers: `REQ-PVR-015`
- Pass condition: 预发布运行时 `latest` 保持不动、demo 站点不部署、Release 带 `--prerelease`。

### VER-PVR-016

- Method: `PrereleasePolicyTest` 的互斥与恢复用例。
- covers: `REQ-PVR-016`
- Pass condition: 带 final tag 的 source 发预发布失败；带预发布 tag 的 source 发 final 失败；`run_attempt=1` 的复用失败；低于 baseline 的预发布恢复失败。

## Related ADRs

- [ADR 0010: 产品版本采用 target-only 手动发布并统一 core、API、Web](../../adr/0010-product-version-release.md)
- [ADR 0011: 发布同时提供不可变版本和可变部署通道](../../adr/0011-mutable-deployment-channel.md)
- [ADR 0013: 运行时管理全部核心实例](../../adr/0013-runtime-managed-core-lifecycle.md)
- [ADR 0051: 预发布通道与独立的兼容性治理](../../adr/0051-prerelease-channel.md)
- [版本兼容性治理](../version-compatibility/SPEC.md)

## Visual Evidence

- `./assets/footer-versions-desktop.png`：页脚在 1440px 视口下显示 `API: 0.0.0-demo · demo-sc` 与 `Core: 1.3.0、1.2.0`。
- `./assets/footer-versions-mobile.png`：390px 下两字段整体换行，不拆散单个字段。
- `./assets/footer-versions-narrow.png`：320px 下同样保持两个完整字段。
- `./assets/overview-without-core-card.png`：总览只剩活动概览、用量分布、最近请求三张卡。

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
