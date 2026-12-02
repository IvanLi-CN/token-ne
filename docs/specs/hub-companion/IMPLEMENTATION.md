# HUB Companion 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 已实现控制面 System API Key、上游 `source`、Web 管理页、userscript 与市场按钮 hijack；真实 HUB 的 Key 创建与上游落库验证待完成
- Lifecycle: active
- Catalog note: 服务端、Web 与 userscript 已通过本地测试；真实 HUB 账号下已确认市场卡片 hijack、配置缺失提示和 `/health` 版本读取，Key 创建、profile 固定与导入流程仍待验证

## Implementation Coverage

- Requirement coverage:
  - `REQ-HUB-001` 至 `REQ-HUB-014` 已实现；真实 HUB 账号与发布环境的验证仍待完成。
- Verification commands:
  - `cd server && go test ./...`
  - `cd web && bun run build && bun run test && bun run lint`
  - `cd extensions/hub-companion && bun run typecheck && bun run test && bun run build`
  - `npx @redocly/cli lint openapi.yaml`
- Rollout facts:
  - HUB Companion 为可选安装项，未安装脚本时不改变现有部署。
  - 控制面已新增 `system_api_keys`、Bearer scope 校验和 `upstreams.source` 迁移。
  - Web 系统模块已增加“系统 API Key”页；上游列表显示来源。
  - 市场卡片“创建 API 密钥”已由 capture 阶段拦截；未配置 token-ne 时直接打开 Settings 并显示原因。
  - 单模型卡片直接进入创建流程；channel 级多模型卡片打开预填项目的模型选择准备页。
  - Settings 保存 System API Key 前用候选 Key 调用 `/api/upstreams` 验证；失败显示原因并允许显式继续保存。
  - profile 固定后在新窗口打开 token-ne 创建上游页，预填 HUB Key 与模型候选；模型绑定在页面内完成，保存/取消通过 postMessage 回传，取消会归档脚本创建的 HUB Key（导入 Key 只丢弃本地引用）。
  - 实例提供 `GET /hub-companion.user.js`；打开该链接即可由 Tampermonkey/Violentmonkey 安装，`@connect`、`@version`、`@updateURL` 在请求时按实例 origin 与运行版本动态替换。
  - HUB 市场接口为私有扩展，必须先完成兼容性验证。

## Implemented Files

| Path | Change |
| --- | --- |
| `docs/specs/hub-companion/PRD.md` | 产品定位、场景、范围、成功指标与风险 |
| `docs/specs/hub-companion/SPEC.md` | 需求契约与验证条目 |
| `docs/specs/hub-companion/DESIGN.md` | 架构、HUB 接口、token-ne API、数据模型、安全与失败恢复 |
| `docs/adr/0029-hub-companion-browser-boundary.md` | 浏览器会话边界的架构决策 |
| `docs/api.md` | System API Key 与上游来源 API 说明 |
| `openapi.yaml` | System API Key、上游 source、Bearer 认证与 scope |
| `server/migrations/00029_hub_companion.sql` | `system_api_keys` 与 `upstreams.source` |
| `server/internal/httpapi/hub_companion.go` | 实例动态生成 `/hub-companion.user.js` |
| `server/internal/store/system_api_keys.go` | System API Key 持久化、哈希查询、撤销 |
| `server/internal/httpapi/system_api_keys.go` | System API Key 管理端点 |
| `server/internal/httpapi/system_api_keys_auth.go` | Bearer 认证、scope、审计主体与 Origin 豁免 |
| `server/internal/httpapi/upstream_source.go` | 服务端派生 upstream source |
| `web/src/features/system-api-keys/*` | 系统 API Key 管理页 |
| `extensions/hub-companion/*` | userscript、核心流程与测试 |
| `extensions/hub-companion/src/userscript/hub-hijack.ts` | HUB 市场卡片点击拦截、fiber 元数据读取与配置预检 |
| `extensions/hub-companion/src/userscript/hub-handoff.ts` | token-ne 新窗口预填、保存回传、取消归档与弹窗生命周期 |
| `web/src/features/upstreams/page.tsx` | `hub_handoff` 等待页、预填编辑器与仅回传配置的保存路径 |

## Remaining Gaps

- 真实 HUB 账号 Spike：市场分页、`createAPIKey`、`updateAPIKeyProfiles`、导入已有 Key、`/v1/models`、token-ne 上游创建与归档。
- HUB 市场卡片 DOM/fiber 结构变化时的 fail-closed 演练与版本兼容说明。
- 市场 listing 与项目 `channelID` 的映射验证。
- HUB GraphQL 输入形状与 `projects` 查询的真实版本确认。
- 实例在线安装的真实浏览器兼容矩阵（Tampermonkey/Violentmonkey）。
- 失败恢复：Key 归档、上游重试与人工兜底的真实 HUB 演练。

## Related Changes

- None

## References

- `./PRD.md`
- `./SPEC.md`
- `./DESIGN.md`
- `./HISTORY.md`
