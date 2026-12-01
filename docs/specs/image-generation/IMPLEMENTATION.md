# 生图能力与图像计费 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 未开始
- Lifecycle: active
- Catalog note: 按 OpenAI Images API 与 Responses `image_generation` tool 补齐生图；`/v1/images/variations` 按协议返回 `410`。

## Implementation Coverage

- Requirement coverage: 需求来源为 `../../prd.md` 的 FR-3 与 FR-28；尚无实现，`REQ-IMG-001` 至 `REQ-IMG-015` 均未落地。
- Verification commands: 规范契约检查使用 `bun --no-install <skills>/bin/spec_contract_check.ts --path docs/specs/image-generation/SPEC.md`。
- Rollout facts: 尚无 rollout；当前数据面仍是 chat、responses、embeddings 与 models 五类端点。

## Coverage / rollout summary

- 当前尚未记录额外 rollout 事实。

## Remaining Gaps

- 数据面图像端点、multipart 改写、图像 SSE 扫描、图像 token 维度、图像价格列、限额与超时配置、指标标签、OpenAPI 与文档均未实现。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
