# HUB Companion 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 未实现；方案已锁定为 userscript-first，仅完成 PRD、需求与设计文档
- Lifecycle: active
- Catalog note: 需要先用真实 HUB 测试账号完成 Spike，验证市场分页、Key 创建、profile 固定、模型发现和上游创建；验证前不进入产品实现

## Implementation Coverage

- Requirement coverage:
  - 暂无。`REQ-HUB-001` 至 `REQ-HUB-013` 均未实现。
- Verification commands:
  - 暂无自动化验证；实现后按 `./SPEC.md` 的 `VER-HUB-*` 补齐。
- Rollout facts:
  - HUB Companion 为可选安装项，未安装脚本时不改变现有部署。
  - token-ne 的系统 API Key 端点、`system_api_keys` 与 `hub_links` 尚未落地。
  - HUB 市场接口为私有扩展，必须先完成兼容性验证。

## Implemented Files

| Path | Change |
| --- | --- |
| `docs/specs/hub-companion/PRD.md` | 产品定位、场景、范围、成功指标与风险 |
| `docs/specs/hub-companion/SPEC.md` | 需求契约与验证条目 |
| `docs/specs/hub-companion/DESIGN.md` | 架构、HUB 接口、token-ne API、数据模型、安全与失败恢复 |
| `docs/adr/0021-hub-companion-browser-boundary.md` | 浏览器会话边界的架构决策 |
| `docs/api.md` | System API Key 与 HUB Companion 管理 API 说明（planned） |
| `openapi.yaml` | System API Key、HUB link 安全方案与 planned 路径 |

## Remaining Gaps

- 真实 HUB 账号 Spike：市场分页、`createAPIKey`、`updateAPIKeyProfiles`、导入已有 Key、`/v1/models`、token-ne 上游创建与归档。
- 市场 listing 与项目 `channelID` 的映射验证。
- 系统 API Key、scope、撤销、最后使用时间、审计与迁移。
- `/api/*` 写请求的 Bearer Origin 豁免、`protect` 绕过与审计操作者注入。
- `hub_links` 数据模型与上游删除时的 orphaned 语义。
- userscript 骨架、注入式面板、状态机与 `@match`/`@connect`/`GM_*` 权限清单。
- 可选 MV3 打包、side panel 与 optional host permissions。
- 失败恢复：Key 归档、上游重试、映射重试与人工兜底。
- 兼容矩阵：HUB 版本、脚本版本、token-ne API 版本。
- userscript 自动更新与可选的浏览器商店/侧载分发。

## Related Changes

- None

## References

- `./PRD.md`
- `./SPEC.md`
- `./DESIGN.md`
- `./HISTORY.md`
