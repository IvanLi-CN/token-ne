# 预发布通道：`-rc.N` 与独立的兼容性治理

## Status

Accepted. Amends ADR 0010 (target grammar) and ADR 0011 (`latest` semantics for pre-releases).

## Context

ADR 0010 把发布语法固定为 final `X.Y.Z`，`docs/specs/product-version-release/HISTORY.md` 也明确「当前只支持稳定版 `X.Y.Z`，不引入 `rc`、`beta` 或 `dev` channel」。这使得发布前无法在真实发布身份下验证一条链路：`deploy-demo.yml` 的 `ref` 构建只产出 `verify.<sha>` 的站点，不产生 tag、不产生镜像、不覆盖 release identity。

`flux-purr` 与 `televy-backup` 提供了 prerelease channel 的样本，但那是项目适配，不是通用规则。本仓库需要自己的适配，并且必须先解决两个边界：

1. **预发布不能污染部署通道。** 控制面跟随 `latest` 自动更新（ADR 0011）。如果 `rc` 推进 `latest`，一次验证就会把预发布镜像部署到生产。
2. **兼容性分类不能选版本。** `semver-change-governance` 明确排除 target-only manual release：它不读 assessment、不做 required check、不持久化 release state。若把 `patch`/`minor`/`major` 直接映射成发布目标，会越过它的边界。

## Decision

### 1. `rc` 作为独立 target grammar

- 发布入口仍只有一个字段 `target`。新增可接受值：`rc`（符号形式）与 `X.Y.Z-rc.N`（显式形式）。
- 符号 `rc` 从 **下一个 final 版本**切出：`v1.4.0` 之上的 `rc` 解析为 `1.4.1-rc.1`。显式形式必须大于 trusted final baseline。
- 序号 `N` 从当前 base 下可达的最高 `-rc.N` 递增；`rc.0` 不合法。
- 预发布 tag **不推进** trusted final baseline。`v1.4.1-rc.3` 存在时，final `patch` 仍解析为 `1.4.1`。

### 2. identity 与产物

- 预发布使用精确版本 `X.Y.Z-rc.N` 作为镜像标签与 OCI `version`，与 final 同样不可变。
- 预发布创建 GitHub Release 时必须带 `--prerelease`，并在 notes 中标注 base 与恢复方式。
- 同一个 source 只能承载一种身份：既有 final tag 就不能发预发布，既有预发布 tag 就不能发 final，同时带两种 tag 视为无效 source。
- 历史中其他 source 上的预发布 tag 不阻塞新的 final 发布；互斥只针对被 dispatch 的 source。

### 3. 部署边界

- **预发布不推进 `latest`。** `latest` 是部署通道，只能由 final 发布推进；预发布即使更高也不移动它。
- 预发布**不触发**动态 core 自动部署。控制面按自身构建版本登记 core（REQ-PVR-011），预发布控制面不会进入生产。
- 预发布只用于验证构建链路、产物 identity 与 release surface，不是可部署版本。

### 4. 恢复语义

- 预发布与 final 共用同一套 fail-closed 规则：tag 已存在且指向同一 source 时，仅 `run_attempt > 1` 的 re-run 可复用；跨 source 冲突、低于 baseline、多 tag 全部失败。
- 预发布恢复不重算序号、不移动 tag、不创建 successor。

### 5. 兼容性治理与发布的绑定

- `semver-change-governance` 保持**独立**：`.github/workflows/version-impact.yml` 手工触发，输出 `patch`/`minor`/`major` 的 planned/current/verified 分类与证据，作为 artifact 与 step summary。
- 该工作流**不**消费 release target，**不**作为 required check，**不**写 `main`，**不**持久化到仓库。
- 本文件的「compatibility-to-release mapping」是显式的：**兼容性分类不自动决定是否发 `rc`，也不自动决定 target 段位**。owner 依然在单一 `target` 字段里选择；`rc` 只是一个独立的预发布段位选项。

## Consequences

- 可以在不推进生产的前提下验证完整发布链路：`gh workflow run release.yml --ref main -f target=rc`。
- `latest` 的单调性维持不变（ADR 0011），只由 final 发布推进。
- 发布语义增加一个分支，`ops/release/version_policy.py` 必须同时处理两种 grammar，并由 `test_version_policy.py` 覆盖 base 计算、序号递增、baseline 隔离、source 互斥与恢复。
- `docs/specs/product-version-release/HISTORY.md` 中「不引入 rc」的表述被本 ADR 取代。
- 预发布产物会留在 GHCR 中，清理策略属于后续维护工作，不在本 ADR 范围内。
- 兼容性治理仍是可选摩擦：不做 assessment 也能发版，`version-impact.yml` 失败不影响发布。

## References

- [ADR 0010: 产品版本采用 target-only 手动发布并统一 core、API、Web](./0010-product-version-release.md)
- [ADR 0011: 发布同时提供不可变版本和可变部署通道](./0011-mutable-deployment-channel.md)
- [产品版本发布 Spec](../specs/product-version-release/SPEC.md)
- [产品版本发布 Runbook](../runbooks/release.md)
