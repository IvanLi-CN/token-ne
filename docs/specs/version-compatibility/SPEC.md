# 版本兼容性治理

## Context and Scope

- Context: 变更可能改变 public API 或持久状态合同，需要一条可审查的方式记录兼容性影响，且不得让该记录变成发布目标、发布资格或每 PR 必填证据。
- In scope: `public-api` 与 `persistent-state` 两个 scope 的 planned / current / verified 影响分类，以及分类所依据的证据。
- Out of scope: release target 选择、版本号分配、tag/Release、`latest` 通道、质量门禁、迁移实施、回滚编排。

## Terms and Interfaces

- `Compatibility scope`: 被明确选择参与分类的合同集合，取值 `public-api`、`persistent-state`。
- `Impact`: `patch`、`minor`、`major` 的兼容性结论，不是版本号。
- `Scope drift`: current 结论与 owner 声明的 planned 结论不一致的状态。
- Interface: `.github/workflows/version-impact.yml` 的 `workflow_dispatch` 输入与 `version-impact` artifact；实现位于 `ops/release/version_impact.py`。

## Requirements

### REQ-VCG-001

- 分类 MUST 由 owner 手动触发，MUST NOT 成为 required check、PR 必需文件或发布资格门禁。
- 工作流 MUST NOT 写 `main`，MUST NOT 创建 tag 或 Release。
- Inputs: `scope`、`base`、`head`、`impact`、`reasoning`、`state_applicable`。
- Outputs: `version-impact.json` artifact，其中 `usage.target_selection` 为 `out-of-scope`。

### REQ-VCG-002

- `public-api` 与 `persistent-state` MUST 分开记录各自的 rationale、支持范围与证据。
- 声明 `persistent-state` 在 scope 内且 `state_applicable=true` 时，若没有状态面证据 MUST 失败，不得静默产出 `patch`。
- Inputs: base/head 的变更路径集合。
- Outputs: 两个合同各自的分类对象。

### REQ-VCG-003

- release unit 的 `maximum_verified_impact` MUST 取各 scope 已验证影响的最高值。
- planned 与 current 不一致时 MUST 记录 `scope_drift.detected=true` 并给出说明。
- Inputs: 各 scope 的影响。
- Outputs: 聚合结论与漂移标记。

### REQ-VCG-004

- 记录 MUST NOT 包含 release target、exact version、tag 或 release eligibility 字段。
- 兼容性结论 MUST NOT 自动决定发布是否使用 `rc`，也不得自动决定 target 段位（见 ADR 0051）。
- Inputs: 分类结果。
- Outputs: 只描述兼容性的记录。

## Verification

### VER-VCG-001

- Method: `ops/release/test_version_impact.py` 与 `version-impact.yml` 的 `jq -e '.usage.target_selection == "out-of-scope"'` 断言。
- covers: `REQ-VCG-001`
- Pass condition: 记录声明不参与发布选择；工作流无写入权限。

### VER-VCG-002

- Method: `test_version_impact.py` 的 state-scope 用例。
- covers: `REQ-VCG-002`
- Pass condition: 无状态证据时抛错；`server/internal/store/` 变更被识别为状态面证据。

### VER-VCG-003

- Method: `test_version_impact.py` 的聚合与漂移用例。
- covers: `REQ-VCG-003`
- Pass condition: 聚合取最高影响；漂移字段存在且有说明。

### VER-VCG-004

- Method: `test_version_impact.py` 的 `test_record_carries_no_release_target`。
- covers: `REQ-VCG-004`
- Pass condition: 记录中不出现 release target 或 tag 字段。

## Related ADRs

- [ADR 0051: 预发布通道与独立的兼容性治理](../../adr/0051-prerelease-channel.md)
- [ADR 0010: 产品版本采用 target-only 手动发布并统一 core、API、Web](../../adr/0010-product-version-release.md)

## References

- [产品版本发布 Spec](../product-version-release/SPEC.md)
- [产品版本发布 Runbook](../../runbooks/release.md)
