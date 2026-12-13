# HUB Companion 设计

## Decision

HUB 互操作采用**浏览器伴生客户端**，默认以 userscript 交付，不把 HUB 账号密码、Cookie 或长期 JWT 放进 token-ne 控制面。它在用户浏览器内复用已登录的 HUB 会话，完成市场检索、HUB LLM Key 生命周期和上游创建；token-ne 只接收新建的 HUB LLM Key 与必要的非敏感元数据。

这个边界的理由不是“脚本更方便”，而是 HUB 当前只对浏览器 JWT 开放 `/admin/graphql` 与 `/admin/marketplace/channels`。服务端方案必须保存用户密码或长期会话，或者退化成只能创建 Key、不能检索市场也不能管理生命周期的 service-account 方案。两者都不满足“市场检索 + Key 管理 + 快捷上游”的完整目标。

## Delivery Form

HUB Companion 只以 Tampermonkey/Violentmonkey userscript 交付；目标是已安装脚本管理器的自托管技术用户，不规划浏览器扩展或商店分发。

- 安装/更新：实例提供 `GET /hub-companion.user.js`，脚本管理器在线安装；服务端按实例 origin 和运行版本生成 `@connect`、`@version`、`@updateURL`，无需部署者本地构建。
- 权限：`@match` / `@connect` / `@grant`。
- UI：Shadow DOM 注入式面板。
- 凭据：HUB session token 内存副本；System API Key 存 `GM_setValue`。
- 网络：HUB 同源 `fetch`；token-ne 用 `GM_xmlhttpRequest`。

## Context

```mermaid
flowchart LR
  subgraph Browser
    HUB[hub.linux.do<br/>已登录的 HUB SPA]
    EXT[HUB Companion<br/>userscript panel]
    TN[token-ne 系统模块<br/>系统 API Key 与状态]
    HUB <-->|HUB session token / GraphQL / marketplace| EXT
    EXT <-->|scoped Bearer| TN
  end
  TN -->|加密保存 + source| UP[(upstreams)]
  UP --> CORE[core]
  CORE -->|Bearer HUB LLM Key| HUB
```

信任边界：

- HUB session token 由 HUB 页面自身持久化；脚本只在闭包内存持有副本，不进入 token-ne、日志或页面 DOM。
- token-ne 管理员会话 Cookie 只属于 token-ne；脚本不读取、不转发、不持久化。
- 脚本与 token-ne 之间使用管理员创建、可撤销的 scoped `System API Key`。
- HUB LLM Key 是唯一从 HUB 进入 token-ne 的凭据；它只作为上游 `api_key` 加密保存，并只随 core 配置下发；不进入日志、URL、审计或脚本长期存储。

## Observed HUB Surface

以下是 2026-12-01 观察到的 HUB 部署（`/health` 返回 `v0.9.32`）及其上游 AxonHub v0.9.32 源码事实。HUB 的资源市场是定制扩展，不在 AxonHub 上游 tag 中；这些接口必须按“可漂移私有依赖”对待。

| 接口 | 认证 | 用途 | 证据状态 |
| --- | --- | --- | --- |
| `GET https://hub.linux.do/admin/marketplace/channels?search=&page=` | HUB 用户 JWT | 市场 listing 分页、搜索 | 端点已观察（401）；分页与字段来自第三方 userscript，待真实账号验证 |
| `POST https://hub.linux.do/admin/graphql` | HUB 用户 JWT | 创建/更新/禁用/归档 Key，读取项目与渠道 | 端点已观察；schema 来自 v0.9.32 源码 |
| `GET https://hub.linux.do/v1/models` | HUB LLM Key | 模型目录 | 已观察；无 Key 返回 `401` |
| `GET https://hub.linux.do/health` | 无 | 版本与健康 | 已观察 |

HUB SPA 在 v0.9.32 把用户 JWT 存在 `localStorage.axonhub_access_token`（依据上游 AxonHub v0.9.32 前端源码）。这是实现细节，不是稳定契约；脚本 MUST 在读取失败时提示重新登录，不得假设该键永远存在。

### GraphQL 文档

脚本只使用 HUB 管理面已经存在的能力，并按支持的 HUB 版本固定查询文本。以下字段来自 v0.9.32 schema，HUB 升级后必须重新验证：

```graphql
mutation CreateHUBKey($input: CreateAPIKeyInput!) {
  createAPIKey(input: $input) {
    id
    key
    name
    status
  }
}
```

```graphql
mutation PinHUBKeyProfile($id: ID!, $input: UpdateAPIKeyProfilesInput!) {
  updateAPIKeyProfiles(id: $id, input: $input) {
    id
    profiles {
      activeProfile
      profiles {
        name
        channelIDs
        modelIDs
      }
    }
  }
}
```

```graphql
query ListHUBKeys($first: Int, $after: Cursor, $where: APIKeyWhereInput) {
  apiKeys(first: $first, after: $after, where: $where) {
    edges {
      node {
        id
        name
        projectID
        status
        profiles {
          activeProfile
          profiles {
            name
            channelIDs
            modelIDs
          }
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
```

```graphql
mutation DisableHUBKey($id: ID!, $status: APIKeyStatus!) {
  updateAPIKeyStatus(id: $id, status: $status) {
    id
    status
  }
}
```

```graphql
mutation ArchiveHUBKeys($ids: [ID!]!) {
  bulkArchiveAPIKeys(ids: $ids)
}
```

约束：

- `createAPIKey` 只接受 `name`、`type`、`scopes`、`projectID`，不携带 profile；创建与固定 profile 必须是两步。
- 创建响应必须包含 `id`、`key` 与 `name`；缺少任一字段即视为失败。
- `updateAPIKeyProfiles` 必须立即调用；固定完成前 Key 不得交给 token-ne。
- `apiKeys` 的过滤语法、分页字段和 `APIKeyWhereInput` 必须以实际 HUB 版本为准；不确定时先取回一页在客户端按 `token-ne/` 前缀过滤。
- HUB 前端的项目作用域来自 `localStorage.axonhub_selected_project_id`，GraphQL 请求带 `X-Project-ID` 头；脚本 MUST 读取同一选择并携带该头。没有项目选择时 MUST 显示权限/项目提示，不得把 privacy deny 误报为会话过期。
- `bulkArchiveAPIKeys` 与 `updateAPIKeyStatus` 的可用性按版本探测；不可用时只提供 HUB 页面跳转。

## Companion Design

### Delivery Profiles

- userscript：Tampermonkey/Violentmonkey；`@match https://hub.linux.do/*`，`@connect` token-ne origin；Shadow DOM 面板；`GM_xmlhttpRequest` 访问 token-ne。
- `src/core` 只实现一份：HUB 同源请求、GraphQL 文档、状态机、Zod 校验和错误映射。

### Source Layout

```text
extensions/hub-companion/
  package.json
  src/
    core/                 # 纯 TS；注入 fetch/transport
      companion.ts
      compat.ts
      errors.ts
      flow.ts
      graphql.ts
      hub-client.ts
      managed-keys.ts
      market.ts
      names.ts
      ports.ts
      schemas.ts
      tokenne-client.ts
    userscript/
      index.tsx           # 主交付；import ../core
      app.ts              # runtime 装配
      hub-handoff.ts      # 跨窗口预填与提交
      hub-hijack.ts       # 市场创建按钮拦截
      meta.ts             # 构建时版本与 origin 访问器
      metadata.ts         # @match/@grant/@connect/@updateURL 单一来源
      runtime.ts          # GM/DOM/传输适配
      ui/panel.tsx
  scripts/
    dev-build.sh
  dist/                   # gitignore
```

- `src/core` MUST NOT import `chrome.*`、`GM_*` 或 DOM；浏览器能力由 `ports.ts` 注入。
- `bun run build` 输出唯一构建产物 `dist/hub-companion.user.js`；发布构建将其作为模板放入 API 镜像，由 `GET /hub-companion.user.js` 动态注入实例 origin 与版本。

### Toolchain

- TypeScript + Vite 构建 userscript；不共享 `web` 的页面组件、路由或会话代码。
- Zod 做 HUB/token-ne 响应运行时校验；不使用 GraphQL codegen，手写最小查询 + 字段断言。
- 状态机用 discriminated union + 纯 reducer；不引入 XState。
- Vitest 测 core；当前没有 Playwright/Biome 配置，UI 检查为手工。
- 脚本元数据由 `vite.config.ts` 从 `userscript/metadata.ts` 注入；版本留在 `package.json`。

### Userscript Package

```js
// @match        https://hub.linux.do/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addElement
// @connect      <token-ne-host>
// @run-at       document-idle
// @noframes
```

- `@connect` MUST 指向构建时注入的 token-ne origin；不支持 `@connect *`，通用发布由部署者用自身 origin 构建。Settings 不提供运行时 origin；请求目标就是构建 origin，切换 origin 必须从目标实例重新安装。
- 不申请 `GM_cookie`、`GM_download`、`GM_webRequest`。
- HUB session token 用 `unsafeWindow.localStorage` 读取，只放闭包内存；System API Key 用 `GM_setValue`，两者不得共用存储。
- UI 用 Shadow DOM，并在 shadow root 内注入 `<style>` 或 `adoptedStyleSheets`；若 HUB CSP 阻止内联样式，降级为无自定义样式，不使用 `GM_addStyle` 注入页面。
- 更新通过 `@updateURL`/`@downloadURL` 指向发布产物；版本提升必须同时更新 `@version`。

### Capability Check

| 能力 | userscript 实现 | 结论 |
| --- | --- | --- |
| 读取 HUB 会话 | `unsafeWindow.localStorage.axonhub_access_token`；TM/VM 沙箱均提供 `unsafeWindow` | 达标 |
| HUB 市场与 GraphQL | 页面上下文 `fetch` + `Authorization: Bearer` | 达标 |
| token-ne 跨域 API | `GM_xmlhttpRequest` + `@connect`；支持自定义 `Authorization` 头 | 达标；依赖 token-ne 对 System API Key Bearer 跳过同源校验 |
| System API Key 存储 | `GM_setValue`，与 HUB session token 分离 | 达标；按可信用户模型接受 |
| 注入式 UI | Shadow DOM + shadow root 内 `<style>`/`adoptedStyleSheets`；CSP 阻止时降级无自定义样式 | 达标 |
| SPA 路由变化 | Tampermonkey `window.onurlchange` v5.3+；Violentmonkey 用 history 包装兜底 | 达标，需兼容分支 |
| 自动更新 | `@updateURL` / `@downloadURL` 指向发布产物 | 达标；无需商店审核 |
| 浏览器覆盖 | Tampermonkey（Chrome/Edge/Firefox）、Violentmonkey（Chrome/Edge/Firefox）；Safari 未验证 | 达标；首发按 TM/VM 验证 |
| 构建与测试 | Vite/TS 打包；Vitest 测 core；UI 为手工检查 | 达标 |
| HUB 私有契约 | 市场字段、`createAPIKey`、`updateAPIKeyProfiles`、项目 ID | 非 userscript 能力缺口；需真实账号 Spike |

结论：userscript 能覆盖首发所需的全部数据流；剩余风险是 token-ne 的 Bearer 同源豁免、`@connect` 的发版配置和 HUB 私有契约验证，不是脚本运行时能力不足。

### State Machine

```mermaid
stateDiagram-v2
  [*] --> selected
  selected --> key_created: createAPIKey
  selected --> key_imported: existing HUB LLM Key
  key_created --> profile_pinned: updateAPIKeyProfiles
  key_imported --> models_selected: fetch models + choose
  profile_pinned --> models_selected: fetch models + choose
  models_selected --> upstream_created: POST /api/upstreams
  upstream_created --> [*]
  key_created --> failed: profile pin failed
  key_imported --> failed: invalid key
  key_imported --> failed: model discovery failed
  profile_pinned --> failed: model discovery failed
  failed --> archived: archive created key
  failed --> needs_cleanup: archive failed
  models_selected --> failed: upstream create failed
  failed --> key_imported: retry import
  failed --> models_selected: retry model discovery/upstream
  key_created --> archived: user abandon
  profile_pinned --> archived: user abandon
  models_selected --> archived: user abandon
  key_imported --> [*]: discard imported key
  models_selected --> [*]: discard imported Key
  archived --> [*]
  needs_cleanup --> [*]: manual cleanup
```

| 阶段 | 保留的数据 | 失败动作 |
| --- | --- | --- |
| `selected` | listing、目标模型 | 返回市场 |
| `key_created` | Key 明文、Key ID、名称 | 立即固定 profile |
| `key_imported` | 导入 Key 明文、HUB Key ID/名称/project、目标模型 | 校验 `/v1/models`，不创建/固定/归档 |
| `profile_pinned` | Key 明文、Key ID、profile | 发现模型并选择绑定 |
| `models_selected` | Key 明文、Key ID、模型绑定 | 创建上游 |
| `upstream_created` | 上游 ID、Key ID | 完成 |
| `failed` | 失败阶段、Key ID、上游 ID、可重试请求；仅模型发现或上游创建重试保留 Key 明文至当前会话结束 | 导入/模型发现/上游按阶段重试；pin 失败只归档，仅脚本创建的 Key 可归档 |
| `archived` | Key ID、名称 | 结束 |
| `needs_cleanup` | Key ID、名称、人工链接 | 显示 HUB 管理入口 |

脚本创建的 Key 明文在 `key_created` 到 `upstream_created` 之间、导入 Key 明文在 `key_imported` 到 `upstream_created` 之间存在于脚本闭包内存；上游创建成功且凭据加密入库后立即清除；仅模型发现或上游创建重试可按 `REQ-HUB-010` 保留至当前会话结束。用户放弃时，只有脚本创建的 Key 可以归档；导入 Key MUST NOT 被创建、改名、固定 profile 或归档，只能丢弃本地引用。归档失败时 MUST 显示 Key ID 与名称，不得静默丢弃。

### Marketplace UI

注入式面板包含三个视图：

- **Market**：搜索框、模型筛选、免费/价格/客户端限制筛选、listing 卡片、分页。
- **Managed Keys**：由 `token-ne/` 创建的 Key，以及关联到 `source.type=hub_companion` 上游的导入 Key 列表、状态、profile、关联上游、禁用/归档；提供“导入已有 Key”入口，先从 HUB Key 列表选择 id/name/project，再粘贴明文。归档 Key 时同步归档其关联上游（`POST /api/upstreams/{id}/archive`，可 restore），否则已归档 Key 的上游会持续 100% 失败；禁用 Key 不归档上游，但提示会持续报错。已归档的 Key 行不再提供禁用/归档，但关联上游仍活动时 MUST 提供「归档关联上游」：两侧不一致时必须能在面板里操作成一致。Key 不在当前 HUB 列表且上游仍活动时同理。
- **Settings**：只读的 token-ne 构建 origin、System API Key 配置状态（仅本地；保存前用候选 Key 调用 `GET /api/upstreams` 验证，失败显示原因并允许显式“仍然保存”；服务端状态与撤销通过“在 token-ne 中管理”链接完成）、HUB 登录状态、诊断开关。

Listing 卡片至少显示：渠道名、模型、价格摘要、免费状态、成功率、客户端限制、listing ID。缺失字段显示“未知”。所有字段按纯文本渲染。

HUB 市场卡片原生的「创建 API 密钥」按钮由 capture 阶段的点击监听器接管，不再交给 HUB 原生创建流程。监听器从卡片的 React fiber 读取 provider 的 `channel`、`modelID`、健康度或 channel 的 `supportedModels`，生成与市场 API 同形的 listing；项目取 HUB 的 `axonhub_selected_project_id`。provider 卡片的唯一模型直接进入创建流程；channel 卡片的多模型或未知模型进入 Market 的模型选择准备页，由用户显式选择。点击先做同步预检：HUB 会话、System API Key、HUB 项目；任一缺失即打开 Companion 面板并显示具体原因，且不发起 HUB 写请求。卡片 channel/listing 元数据无法识别或已有未结束流程时 fail closed，不创建未关联 Key。

profile 固定或导入 Key 选定后，Companion 在新窗口打开 `token-ne /upstreams/hub-handoff/new?hub_handoff=<id>`：该页面只渲染上游表单，不渲染上游列表、站点导航或抽屉外壳，因而不注册 `beforeunload`，保存回执后由页面自行关闭窗口。通过 `postMessage` 向构建时 token-ne origin 发送表单预填（名称、HUB Base URL、HUB LLM Key 明文、模型候选）；模型绑定、出站与超时由用户在 token-ne 页面选择。token-ne 页面校验 HUB origin、`window.opener` 与 handoff ID，用管理员 cookie 会话加载管理 UI；API Key 与 Base URL 只读。页面保存时只回传配置，由 Companion 使用 System API Key 和 `source.type=hub_companion` 创建上游。取消或关闭页面时 Companion 归档本次创建的 HUB LLM Key；弹窗被阻止、父窗口丢失、消息校验失败或创建失败时显示可恢复错误，不用 cookie 路径伪造 Managed upstream 来源。

创建流程使用四步进度：`创建/导入 Key` → `固定 profile（仅创建）` → `发现并选择模型` → `创建 token-ne 上游`。模型发现必须在创建上游之前完成；上游创建请求携带 `source.type=hub_companion` 与 HUB Key/listing 元数据，不写独立的映射资源。每一步显示失败阶段和恢复动作，不显示“成功”直到对应步骤返回成功。

### token-ne 系统模块

`系统 → 系统 API Key` 子页面负责管理 API 凭据：

- **API Keys**：创建、列出、撤销；创建时输入名称和 scopes，明文只显示一次；列表显示最后使用时间与撤销状态。
- **上游来源**：上游列表显示来源徽标与 HUB Key 名称/ID；`GET /api/upstreams?source=` 供 API 与脚本过滤，Web 列表当前不提供来源筛选，也不展示 listing。

`System API Key` 是管理 API 的通用 scoped 凭据，不绑定脚本安装；HUB Companion 只是第一个消费者。

### token-ne API

复用现有上游 API，新增系统 API Key 端点。系统 API Key 的创建、列表和撤销使用管理员会话 Cookie；脚本的日常调用使用 `System API Key` Bearer，直接调用上游管理 API。

| 方法 | 路径 | 认证 | 用途 |
| --- | --- | --- | --- |
| `GET` | `/api/system-api-keys` | 管理员会话 | 列出 System API Key、scopes、最后使用时间与撤销状态 |
| `POST` | `/api/system-api-keys` | 管理员会话 | 创建 scoped System API Key，明文只返回一次 |
| `DELETE` | `/api/system-api-keys/{key_id}` | 管理员会话 | 撤销指定 System API Key |
| `POST` | `/api/upstreams` | Bearer（`upstreams:write`） | 复用现有上游创建 |
| `GET` | `/api/upstreams?source=hub_companion` | Bearer（`upstreams:read`） | 按名称预检查、按来源查询 |
| `POST` | `/api/upstreams/models/fetch` | Bearer（`models:fetch`） | 复用现有模型发现 |
| `POST` | `/api/upstreams/{upstream_id}/archive` | Bearer（`upstreams:write`，仅限 `source.system_api_key_id` 为本 Key 的上游） | 归档已归档 Key 的关联上游；`restore` 仍限管理员会话 |

System API Key：

1. 管理员在 `系统 → 系统 API Key` 输入名称和 scopes。
2. 服务端生成随机 Key 并返回一次明文，只保存 SHA-256；MUST NOT 保存明文或回显。
3. Key 绑定创建时的管理员；列表显示名称、scopes、创建时间、最后使用时间与撤销状态。
4. 撤销立即生效；撤销后 Bearer 返回 `401`。

Scope 最小集合：`upstreams:write`、`upstreams:read`、`models:fetch`。不得授予设置、认证、用户管理、核心控制或下游 Key 权限。Bearer 请求不需要同源 `Origin` 校验；Bearer 写请求仍要求 JSON 内容类型、CSRF 无关的显式头与审计；当前管理 API 未内置限流。

实现上，有效 `System API Key` 的 Bearer 请求必须在 Origin 校验之前识别，豁免 MUST 覆盖 `/api/upstreams`、`/api/upstreams/models/fetch` 和 `/api/upstreams/{upstream_id}/archive`，且不得扩大到 `restore`、`purge` 或其他上游写端点。Bearer 归档 MUST 校验归属：目标上游的 `source.system_api_key_id` 必须等于当前 Key ID，否则 `403`；管理员会话不受此限制。系统 API Key 管理端点继续使用管理员会话 Cookie 与现有同源校验。Bearer 鉴权 MUST NOT 复用 `protect` 的 Cookie 读取路径，也不得让系统 API Key 获得管理员会话的全部权限。

Bearer 中间件 MUST 把 Key 解析为绑定管理员，并在调用现有上游 handler 前注入同一请求上下文；Bearer 写请求的审计 actor MUST 为 `system_api_key:<key_id>`，绑定管理员 ID 写入审计 payload，不得伪造管理员会话。上游创建 MUST 把请求中的 `source` 元数据写入 `upstreams.source`，并合并到审计 payload；服务端 MUST 根据认证路径与 HUB 元数据派生 `source.type`（Cookie → `manual`，System API Key 且带 HUB 元数据 → `hub_companion`，否则 → `system_api_key`），并用已认证 Key 的 ID/name 覆盖 `source.system_api_key_id`/`source.system_api_key_name`，不得信任客户端伪造值。

上游重试不使用当前 API 不存在的幂等头：脚本 MUST 使用确定性的 upstream 名称，创建前通过 `GET /api/upstreams` 预检查；存在同一 `source.type=hub_companion` 且 `source.hub_key_id` 等于当前 HUB LLM Key ID 的上游时 MUST 接管（名称变化也接管）；仅同名但不同 Key 的上游 MUST 返回冲突并停止；创建返回 `hub_key_id` 唯一约束冲突时 MUST 同样中止并提示“已关联”，MUST NOT 创建第二个。

`Tab bridge` 只用于 Spike：脚本通过已登录的 token-ne 标签页发起同源请求。发布版不得把“保持标签页打开”作为前置条件。

### Data Model

```sql
alter table upstreams
  add column source jsonb not null default '{"type":"manual"}';

create index upstreams_source_type_idx on upstreams ((source->>'type'));
create unique index upstreams_hub_key_id_idx
  on upstreams ((source->>'hub_key_id'))
  where source->>'type' = 'hub_companion'
    and source->>'hub_key_id' is not null;

create table system_api_keys (
  id uuid primary key,
  admin_id uuid not null references admin_users(id),
  name text not null,
  token_sha256 bytea not null unique,
  scopes text[] not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
```

`source` 在创建时确定，后续更新不可修改。`type=manual` 只用于管理员 Cookie 创建；`type=system_api_key` 与 `type=hub_companion` 由 System API Key Bearer 创建，服务端写入 `system_api_key_id` 和 `system_api_key_name`，不得信任客户端伪造值。

`source.type=hub_companion` 可携带 `hub_key_id`、`hub_key_name`、`hub_project_id`、`hub_listing_id`、`hub_channel_ids`、`hub_model_ids` 和 `imported`；`hub_key_id` 在有效上游中唯一，保证一个 HUB LLM Key 最多支撑一个 **Managed upstream**。上游删除时 `source` 随行删除；脚本通过比较 HUB Key 列表与 `GET /api/upstreams?source=hub_companion` 识别未关联 Key。

`source` 不保存 HUB 密码、session token、Cookie 或 HUB LLM Key 明文；HUB LLM Key 仍只存在于 `upstreams.api_key_ciphertext` 与 `api_key_nonce`。`system_api_keys` 只保存 Key 的 SHA-256、名称、scopes、最后使用时间和撤销状态，不保存明文。

### Sequence

```mermaid
sequenceDiagram
  participant U as 用户
  participant E as HUB Companion
  participant H as hub.linux.do
  participant T as token-ne
  U->>E: 选择 listing 与模型
  E->>H: GET /admin/marketplace/channels
  H-->>E: listing 分页
  E->>H: createAPIKey(name, projectID)
  H-->>E: id + key
  E->>H: updateAPIKeyProfiles(id, channelIDs/modelIDs)
  H-->>E: pinned profile
  E->>T: POST /api/upstreams/models/fetch (System API Key + HUB key)
  T-->>E: 模型候选
  E->>U: 选择模型绑定
  E->>T: POST /api/upstreams (System API Key + HUB key + models)
  T-->>E: upstream_id
  E-->>U: 完成与打开上游
```

## Security

| 威胁 | 处理 |
| --- | --- |
| HUB session token 被页面脚本读取 | userscript 用 `unsafeWindow.localStorage` 读取，只放闭包内存；不写 DOM、`window`、GM 存储或发往 token-ne |
| HUB session token 被脚本日志/存储泄露 | 只在内存；日志过滤器禁止 token；不写 `GM_setValue` 或页面存储 |
| token-ne 管理员 Cookie 被脚本读取 | 脚本不申请 `GM_cookie`，不读取 token-ne Cookie；使用独立 scoped `System API Key` |
| System API Key 被盗 | 哈希存储、最小 scope、可撤销、最后使用时间；userscript 存 `GM_setValue`，不使用 sync |
| CSRF | Bearer token，不依赖 Cookie；写请求要求 JSON 内容类型；不需要跨站 Cookie |
| 恶意 listing 注入 | 纯文本渲染；禁止 `innerHTML`；GraphQL 变量不使用字符串拼接 |
| HUB 页面原生创建按钮绕过 Companion | capture 阶段拦截 `marketplace-channel-create-key`；配置或卡片元数据缺失时阻止原生创建，并打开面板说明原因 |
| 跨窗口预填泄露 HUB LLM Key | 只向构建时 token-ne origin 和校验过的 `window.opener` 发送；Key 不进入 URL、GM 存储、日志；页面字段只读，保存由 Companion 的 System API Key 路径完成 |
| 供应链 | 锁定依赖、无远程代码、可复现构建、发布哈希；userscript 依赖脚本管理器信任 |
| Key 泄露 | 明文只在内存；上游创建成功且加密入库后即清除；不写日志/URL/分析；剪贴板操作需用户显式点击 |
| 未关联 Key | 创建后立即固定；失败时仅脚本创建的 Key 归档；导入 Key 不归档；归档失败显示 Key ID；上游 `source` 记录关联，删除上游后脚本通过列表比较标记未关联 |
| 重复上游 | 确定性名称；重试前按名称预检查，名称冲突时接管已有上游 |

## Compatibility and Versioning

- HUB 是私有定制部署；脚本维护“支持的 HUB 版本/能力矩阵”，至少覆盖 v0.9.32 的 marketplace、GraphQL 和 HUB session token 存储事实。
- `/health` 是无需 Bearer 的公开版本探针；Cloudflare 对 `credentials: omit` 返回 403，因此该探针允许携带页面同源 WAF Cookie。API 请求仍使用 `credentials: omit` 和 Bearer，不依赖 Cookie 认证，也不读取或持久化 Cookie 值。
- 启动时读取 `/health` 版本；未知版本只允许只读市场浏览，阻止创建/固定/归档。
- 每个支持的 HUB 版本固定最小 GraphQL 文档和字段断言；字段缺失时 fail closed，不猜测。
- 脚本版本与 token-ne API 版本独立；破坏性变更提升主版本并保留兼容窗口。
- userscript 支持 Tampermonkey/Violentmonkey on Chrome/Edge/Firefox。

## UX

- 注入式面板不遮挡 HUB 主内容；键盘可打开、可关闭、焦点可见。
- 创建流程显示阶段和当前操作，失败显示“哪一步、为什么、下一步”。
- 成功页提供“在 token-ne 中打开上游”和“在 HUB 中管理 Key”两个链接。
- Key 列表显示关联上游；删除上游后显示“未关联”，并提供归档 Key 的入口。
- 手动导入路径与自动创建路径共用同一上游表单校验；手动路径不依赖脚本。
- 状态不只靠颜色；遵循 `prefers-reduced-motion`；窄屏面板保持可读。

## Validation

### Spike

使用真实 HUB 测试账号验证，不提交任何凭据：

1. 读取 HUB session token，调用市场分页与搜索。
2. 在测试项目创建 `token-ne/spike-*` Key，确认返回 `id`、`key` 与 `name`。
3. 调 `updateAPIKeyProfiles` 固定 `modelIDs`，确认 profile 回读一致。
4. 用 Key 调 `/v1/models`，确认模型目录可用。
5. 调 token-ne 创建测试上游，确认加密保存、审计和模型发现。
6. 删除测试上游，归档 HUB LLM Key，确认无孤儿。

### Automated

- 单元测试：GraphQL 变量与响应解析、状态机、名称生成、错误映射、权限清单。
- 契约测试：System API Key 创建、Bearer scope、上游创建、`source` 写入与过滤、模型发现、撤销与最后使用时间。
- E2E：userscript 注入本地 HUB 页面，mock HUB 与 token-ne；覆盖成功、profile 失败、上游失败、来源写入失败、HUB 版本不支持。
- 安全：敏感字符串扫描、依赖锁定、CSP、权限差异审查。

## Rejected Alternatives

- **服务端保存 HUB 邮箱/密码或长期 JWT**：把第三方账号完全交给 token-ne，泄露影响面和合规成本不可接受。
- **只用 service-account Key**：v0.9.32 的 `/openapi/v1/graphql` 只能创建 Key，不能检索市场、不能固定 profile、不能管理生命周期；无法满足目标。
- **服务端 headless 浏览器**：需要保存 HUB 凭据、处理 Cloudflare/邮箱验证和 ToS，故障面与运维成本高于脚本。
- **等待 HUB 官方 API**：当前没有公开 API；脚本保留 adapter seam，HUB 提供官方 API 后可替换传输层。

## Open Questions

- ~~市场 listing 的 `id` 是否等于用户项目内的 `channelID`~~：已确认 listing `id` 为 `gid://axonhub/Channel/<n>`，`APIKeyProfileInput.channelIDs` 为 `[Int!]`；脚本取 GID 尾部数字并配合 `channelBindingMode: manual`，真机写入与回读均通过。
- `ListHUBKeys` MUST 返回 `projectID`；若 HUB 版本不返回，导入 MUST 要求用户选择项目而不是猜测或硬编码 `1`。
- `apiKeys` 的 `APIKeyWhereInput` 是否支持名称前缀过滤；不支持时客户端过滤。
- HUB 对市场/GraphQL 的速率限制与自动化条款。
- Tampermonkey 与 Violentmonkey 在 `unsafeWindow`、`@connect`、`window.onurlchange` 上的差异。
- `System API Key` 的过期与轮换策略；首版手动撤销，是否增加 TTL 待定。

## References

- [`./PRD.md`](./PRD.md)
- [`./SPEC.md`](./SPEC.md)
- [`../../adr/0029-hub-companion-browser-boundary.md`](../../adr/0029-hub-companion-browser-boundary.md)
- [`../../prd.md`](../../prd.md)
- [`../../api.md`](../../api.md)
