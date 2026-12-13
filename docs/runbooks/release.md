# 产品版本发布 Runbook

本 Runbook 描述 target-only 手动发布。发布入口只接受一个 `target`，不接受版本文件、PR label 或兼容性分类作为版本来源。

## 前置条件

- `main` 上的 `ci` 检查全部成功，包括 `release-policy`。门禁只读取该 SHA 上最新 `ci` workflow run 的 job 结果，required check 名单来自 `.github/quality-gates.json` 的 `required_checks`；其它 workflow（包括 release 自身的同名 job）产生的 check-run 不参与判定。
- GitHub Actions 有 `contents: write` 和 `packages: write` 权限。
- 已确认当前没有其他 release workflow 在运行；workflow 使用 `concurrency: release` 串行化。
- GHCR 新 package 的默认可见性是 private；首次推送后必须在 GitHub package settings 中把 `token-ne-core` 与 `token-ne-api` 改为 public。控制面匿名拉取依赖 public，release workflow 会在创建 GitHub Release 前用匿名 `docker pull` 校验精确标签和 `latest`；未公开时发布会失败。
- 当前仓库没有 tag protection；如果以后添加 `v*` ruleset，必须允许 Actions 创建 tag。
- `main` 是 PR-only：规则集 `main-ci-gate` 要求 `pull_request`、9 个 required status checks、`required_signatures`、禁止删除与强制推送。直接 push 到 `main` 会被拒绝。
- 仓内质量门禁真相是 `.github/quality-gates.json`；修改 required checks 后必须同步规则集，并让 `check_quality_gates.py` 报告 `status: ok`。

## 正常发布

1. 选择 target：
   - `patch`：修复版本
   - `minor`：向后兼容能力
   - `major`：破坏性变更
   - `X.Y.Z`：bootstrap 或明确版本
   - `rc`：预发布，从 baseline 的下一个 final 切出 `-rc.N`
   - `X.Y.Z-rc.N`：明确预发布版本
2. 从仓库根目录触发：

```bash
gh workflow run release.yml --ref main -f target=minor
```

3. 观察运行：

```bash
gh run list --workflow release.yml --limit 1
gh run watch --workflow release.yml
```

4. 验证结果：

```bash
version=0.1.0
gh release view "v${version}"
docker buildx imagetools inspect "ghcr.io/ivanli-cn/token-ne-core:${version}"
docker buildx imagetools inspect "ghcr.io/ivanli-cn/token-ne-api:${version}"
docker buildx imagetools inspect "ghcr.io/ivanli-cn/token-ne-core:latest"
docker buildx imagetools inspect "ghcr.io/ivanli-cn/token-ne-api:latest"
```

`latest` 是可变部署通道，必须指向刚发布的精确版本；它不参与 release identity。控制面 API 可以使用 `latest` 自动更新，动态 core 实例仍必须使用精确版本或 digest。

5. 部署后验证运行时版本：

```bash
curl -fsS https://$PUBLIC_DOMAIN/api/version
```

返回值中的 `version` 必须等于 release version，`commit` 必须是本次 merge/source SHA 的前缀。

## 预发布（`rc`）

预发布用于在不推进生产的前提下验证完整发布链路。

```bash
gh workflow run release.yml --ref main -f target=rc
```

- 解析：`v1.24.2` 之上执行 `rc` 得到 `1.24.3-rc.1`；再次执行得到 `-rc.2`（按 base 下可达的最高序号递增）。
- 不推进 trusted final baseline：`v1.24.3-rc.2` 存在时，final `patch` 仍解析为 `1.24.3`。
- **`latest` 不移动**：预发布不会进入部署通道，控制面不会自动更新。
- **demo 站点不跟随**：`deploy-demo.yml` 检测到预发布 tag 时直接跳过。
- Release 带 `--prerelease` 标记，notes 记录 base baseline 与「`latest` 未移动」。
- 互斥：同一个 source 只能发一种；带 final tag 的 source 不能发预发布，反之亦然。
- 恢复：与 final 相同，只有在原 run 上 **Re-run all jobs**（`run_attempt > 1`）才能复用同一预发布 identity。

## 兼容性评估（可选）

`version-impact.yml` 记录 `public-api` 与 `persistent-state` 的兼容性结论，**不影响发布**：

```bash
gh workflow run version-impact.yml -f scope=public-api,persistent-state \
  -f impact=minor -f reasoning="add optional field" -f state_applicable=false
```

它不是 required check，不写 `main`，不产生版本号；`version-impact.json` artifact 只供审查与 release note 参考。分类规则见 `docs/specs/version-compatibility/SPEC.md`。

## 版本解析

- 正常发布从当前 `main` 可达的最高 final `vX.Y.Z` tag 计算下一版本。
- 没有 final tag 时 baseline 为 `0.0.0`；首个 `minor` 得到 `0.1.0`。
- 精确 `X.Y.Z` 只能大于 baseline，或在当前 source 已有同 tag 时用于恢复。
- 已存在 tag 指向其他 SHA 时 fail closed，不移动 tag。
- workflow 会检查当前 SHA 上最新 `ci` workflow run 的 job 结果；未完成、失败或没有 `ci` run 的 SHA 不允许发布。

## 首次发布

首次发布与其他发布多一个可见性步骤：

1. 正常 dispatch。镜像会先推送到 GHCR，此时两个 package 默认是 private。
2. `publish` job 的匿名 `docker pull` 会失败，workflow 在创建 GitHub Release 前停止。
3. 在 GitHub package settings 中分别把 `token-ne-core` 和 `token-ne-api` 的 visibility 改为 public。
4. 在原 workflow run 上选择 **Re-run all jobs**；同一 SHA/tag 会走 same-identity recovery，精确镜像和 `latest` 的匿名拉取通过后才创建 GitHub Release。

## 失败恢复

- tag 已创建后失败：保留 tag，在原 workflow run 上选择 **Re-run all jobs**。不要在主分支前进后新建 dispatch；新的 dispatch 会解析新版本。
- 同一 SHA 已有唯一 `vX.Y.Z` tag：workflow 识别为 same-identity recovery，复用该版本；该 SHA 必须是当前 `origin/main` 的祖先。
- 恢复时已有镜像不会被重新构建或覆盖；workflow 校验 OCI `revision`/`version` 后复用原 digest。标签或 digest 与 source 不匹配时失败。
- 创建 GitHub Release 前会重新校验 tag 仍指向 source SHA，校验精确标签的匿名 digest 与构建 digest 一致，并校验 `latest` 的 OCI version/revision 与本次 release 一致。
- `latest` 只向前移动；恢复旧版本的同 identity 发布时，如果当前 `latest` 已是更高版本，workflow 不把通道回退。
- GitHub Release 只在两个镜像都成功后创建；已存在时跳过重复创建。
- 不删除 tag、不移动 tag、不重新计算 successor、不生成下一个版本。
- CI 门禁只认 `ci` workflow：release 失败后自身下游 job 产生的同名 `skipped` check-run 不会污染后续判定，不需要为了解除自锁去重跑 `ci`。门禁读取同一 SHA 上最新（按 `created_at`）的 `ci` run 的 job 结果；没有该 run、run 未完成，或任一 required job 不是 `completed:success` 时都会 fail closed。需要刷新结果时，重跑该最新 run 或重新 dispatch `ci.yml`，不要只重跑更旧的 run。
- 检查失败信息形如 `CI check <name>: <state>`；`state` 为 `missing`、非 success 的 `completed:<conclusion>`（如 `completed:failure`、`completed:skipped`），或运行中的状态（如 `in_progress`、`queued`、`waiting`、`pending`）。门禁无法判定时（quality-gates 不可读、`gh api` 或 git 失败）以退出码 2 输出 `release gate: <error>`。门禁实现在 `ops/release/ci_gate.py`，回归测试随 `release-policy` job 运行。

### 失败通知

- 失败时 `failure-context` 会把 `release-context` 转存为 `release-failure` artifact；`notify-failure` 在 run summary 写出 metadata-only 上下文（repository、workflow、run URL、`source_sha`、`run_attempt`、`actor`、`target`、已解析或 `unresolved` 的 `version`/`tag`/`recovery`）。
- transport 是 GitHub 原生：run 结论为 failure，由 GitHub 通知设置送达。`.github/release-failure-notification.json` 记录选择与 workflow allowlist，无 secret、无外部 notifier、不 checkout 调用方代码。
- 通知只提供上下文，不重试、不发布、不改 identity；恢复仍按上面同一 identity 的步骤执行。
- 新增 workflow 时必须同步 `.github/release-failure-notification.json` 的分类，否则 `ops/release/test_release_failure_notification_contract.py` 会失败。

## Web demo 站点

demo 站点由 `deploy-demo.yml` 在 release 成功后自动发布，也可以手动重发。它不阻塞发布：镜像、`latest` 与 GitHub Release 都已完成后该 workflow 才开始，失败只会留下上一次的站点。

### 首次启用（一次性人工步骤）

1. 仓库 Settings → Pages → **Build and deployment** → Source 选 **GitHub Actions**。不要选择分支。
2. 确认 Actions 允许该 workflow 使用 `pages: write` 与 `id-token: write`（job 级已声明）。
3. 启用之前 `deploy-demo.yml` 会失败，属预期；启用后重跑即可。

### 发布与回滚

```bash
# 正常：release 成功后自动触发，无需操作
gh run list --workflow deploy-demo.yml --limit 1

# 重发某个已发布版本（换域名、修站点、回滚）
gh workflow run deploy-demo.yml -f tag=v0.1.0

# 绑定自定义域名后，让站点以根路径发布
gh workflow run deploy-demo.yml -f tag=v0.1.0 -f base=/
```

`base` 默认 `/token-ne/`（项目站点路径）；一旦由自定义域名提供根路径，就显式传 `base=/`，仓库不改。

站点不含历史快照：每次部署整站替换，旧版本只能按 tag 重发。

### 核验

```bash
BASE=https://ivanli-cn.github.io/token-ne
curl -fsS "$BASE/version.json" | jq -r .version
for p in requests system/models system/cores system/settings; do
  printf '%-18s %s\n' "$p" "$(curl -sSL -o /dev/null -w '%{http_code}' "$BASE/$p/")"
done
curl -s -o /dev/null -w '%{http_code}\n' "$BASE/assets/not-emitted.js"   # 期望 404
```

workflow 的 `Verify the served site` 步骤会做同样的检查，失败即报错。

### 禁止事项

- 不要让 demo 部署成为镜像发布的前置条件；两者互不阻塞。
- 不要手工往 Pages 站点或任何分支提交构建产物；站点只来自 `deploy-demo.yml` 的 artifact。
- 不要把 `base` 写进源码来适配某个域名。

## 禁止事项

- 不把 `latest` 当作 release identity、回滚目标或审计事实；`latest` 只是部署通道。
- 不从 `latest` 启动动态 core；动态 core 必须使用精确版本或 digest。
- 不使用 `<semver>-<sha>` 作为生产镜像标签。
- 不让预发布推进 `latest` 或触发 demo 部署；预发布不是可部署版本。
- 不把兼容性评估当作发布目标的来源。
- 不通过修改 `main` 或版本文件触发发布。
- 不把产品版本写入 `protocol_version`、`config_schema_version` 或数据库迁移版本。
- 发布失败后不要手工推送同名镜像覆盖 identity；先检查现有 tag、digest 和 OCI revision。
