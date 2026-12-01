# HUB Companion 设计

## Decision

HUB 互操作采用**浏览器伴生客户端**，默认以 userscript 交付，不把 HUB 账号密码、Cookie 或长期 JWT 放进 token-ne 控制面。它在用户浏览器内复用已登录的 HUB 会话，完成市场检索、HUB LLM Key 生命周期和上游创建；token-ne 只接收新建的 HUB LLM Key 与必要的非敏感元数据。

这个边界的理由不是“脚本更方便”，而是 HUB 当前只对浏览器 JWT 开放 `/admin/graphql` 与 `/admin/marketplace/channels`。服务端方案必须保存用户密码或长期会话，或者退化成只能创建 Key、不能检索市场也不能管理生命周期的 service-account 方案。两者都不满足“市场检索 + Key 管理 + 快捷上游”的完整目标。

## Delivery Form

HUB Companion 默认以 Tampermonkey/Violentmonkey userscript 交付，MV3 扩展是可选打包。直接约束是部署者没有 Chrome Web Store 开发者账号，且目标用户是已安装脚本管理器的自托管技术用户；不把商店分发作为首发前提。

| 维度 | userscript（默认） | MV3 扩展（可选） |
| --- | --- | --- |
| 安装/更新 | 脚本管理器安装，`@updateURL` 自动更新 | 未打包侧载或商店 |
| 权限 | `@match` / `@connect` / `@grant` | `host_permissions` / optional permissions |
| UI | Shadow DOM 注入式面板 | side panel |
| 凭据 | HUB session token 内存副本；Companion token 存 `GM_setValue` | HUB session token 内存副本；Companion token 存 `storage.local` |
| 网络 | HUB 同源 `fetch`；token-ne 用 `GM_xmlhttpRequest` | HUB/token-ne 由 service worker `fetch` |
| 适合 | 默认、自托管、小圈子 | 商店分发、side panel、更强隔离 |

## Context

```mermaid
flowchart LR
  subgraph Browser
    HUB[hub.linux.do<br/>已登录的 HUB SPA]
    EXT[HUB Companion<br/>userscript panel]
    TN[token-ne 管理页<br/>配对与状态]
    HUB <-->|HUB session token / GraphQL / marketplace| EXT
    EXT <-->|scoped Bearer| TN
  end
  TN -->|加密保存| UP[(upstreams)]
  TN -->|映射| LINK[(hub_links)]
  UP --> CORE[core]
  CORE -->|Bearer HUB LLM Key| HUB
```

信任边界：

- HUB session token 由 HUB 页面自身持久化；脚本只在闭包内存持有副本，不进入 token-ne、日志或页面 DOM。
- token-ne 管理员会话 Cookie 只属于 token-ne；脚本不读取、不转发、不持久化。
- 脚本与 token-ne 之间使用独立、可撤销的 scoped Bearer token。
- HUB LLM Key 是唯一跨边界的凭据；它只作为上游 `api_key` 加密保存，并只随 core 配置下发；不进入日志、URL、审计或脚本长期存储。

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
- `bulkArchiveAPIKeys` 与 `updateAPIKeyStatus` 的可用性按版本探测；不可用时只提供 HUB 页面跳转。

## Companion Design

### Delivery Profiles

- 默认 userscript：Tampermonkey/Violentmonkey；`@match https://hub.linux.do/*`，`@connect` token-ne origin；Shadow DOM 面板；`GM_xmlhttpRequest` 访问 token-ne。
- 可选 MV3：WXT 打包；service worker、side panel、host permissions；只在需要商店分发、side panel 或更强隔离时构建。
- 两种形态共用 `src/core`；HUB 同源请求、GraphQL 文档、状态机、Zod 校验和错误映射只有一份。

### Source Layout

```text
extensions/hub-companion/
  package.json
  src/
    core/                 # 纯 TS；注入 fetch/transport
      hub-client.ts
      hub-queries.ts
      tokenne-client.ts
      state-machine.ts
      schemas.ts
      ports.ts
    userscript/
      index.ts            # 主交付；import ../core
      meta.ts             # @match/@grant/@connect/@updateURL
      ui/panel.tsx
    extension/            # 可选 MV3；WXT
      entrypoints/
        background.ts
        hub.content.ts
        sidepanel/
  scripts/
    build-userscript.ts
  dist/                   # gitignore
```

- `src/core` MUST NOT import `chrome.*`、`GM_*` 或 DOM；浏览器能力由 `ports.ts` 注入。
- userscript 是首发构建目标；`build:userscript` 输出 `dist/hub-companion.user.js`。
- `build:extension` 输出可选 MV3 zip；不进入 server 镜像或 `web/dist`。

### Toolchain

- TypeScript + Vite 构建 userscript；可选 MV3 用 WXT（Vite 基座）。
- React 19 + Tailwind 4 复用 `web` 的版本和设计 token；不共享 `web` 的页面组件、路由或会话代码。
- Zod 做 HUB/token-ne 响应运行时校验；不使用 GraphQL codegen，手写最小查询 + 字段断言。
- 状态机用 discriminated union + 纯 reducer；不引入 XState。
- Vitest 测 core；Playwright + 未打包 MV3 或本地页面注入测 UI；Biome 负责 lint/format。
- 脚本元数据由 `scripts/build-userscript.ts` 从 `meta.ts` 注入；版本留在 `package.json`。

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

- `@connect` MUST 指向构建时注入的 token-ne origin；不支持 `@connect *`，通用发布由部署者用自身 origin 构建。Settings 里的运行时 origin 只用于请求目标，不改变 `@connect`；修改 origin 必须重新构建/安装。
- 不申请 `GM_cookie`、`GM_download`、`GM_webRequest`。
- HUB session token 用 `unsafeWindow.localStorage` 读取，只放闭包内存；Companion token 用 `GM_setValue`，两者不得共用存储。
- UI 用 Shadow DOM，并在 shadow root 内注入 `<style>` 或 `adoptedStyleSheets`；若 HUB CSP 阻止内联样式，降级为无自定义样式，不使用 `GM_addStyle` 注入页面。
- 更新通过 `@updateURL`/`@downloadURL` 指向发布产物；版本提升必须同时更新 `@version`。

### Capability Check

| 能力 | userscript 实现 | 结论 |
| --- | --- | --- |
| 读取 HUB 会话 | `unsafeWindow.localStorage.axonhub_access_token`；TM/VM 沙箱均提供 `unsafeWindow` | 达标 |
| HUB 市场与 GraphQL | 页面上下文 `fetch` + `Authorization: Bearer` | 达标 |
| token-ne 跨域 API | `GM_xmlhttpRequest` + `@connect`；支持自定义 `Authorization` 头 | 达标；依赖 token-ne 对 Bearer 和配对兑换跳过同源校验 |
| Companion token 存储 | `GM_setValue`，与 HUB session token 分离 | 达标；隔离弱于 `storage.local`，按可信用户模型接受 |
| 注入式 UI | Shadow DOM + shadow root 内 `<style>`/`adoptedStyleSheets`；CSP 阻止时降级无自定义样式 | 达标 |
| SPA 路由变化 | Tampermonkey `window.onurlchange` v5.3+；Violentmonkey 用 history 包装兜底 | 达标，需兼容分支 |
| 自动更新 | `@updateURL` / `@downloadURL` 指向发布产物 | 达标；无商店账号要求 |
| 浏览器覆盖 | Tampermonkey（Chrome/Edge/Firefox）、Violentmonkey（Chrome/Edge/Firefox）；Safari 未验证 | 达标；首发按 TM/VM 验证 |
| 构建与测试 | Vite/TS 打包；Vitest 测 core；Playwright/本地页面注入测 UI | 达标 |
| HUB 私有契约 | 市场字段、`createAPIKey`、`updateAPIKeyProfiles`、项目 ID | 非 userscript 能力缺口；需真实账号 Spike |

结论：userscript 能覆盖首发所需的全部数据流；剩余风险是 token-ne 的 Bearer 同源豁免、`@connect` 的发版配置和 HUB 私有契约验证，不是脚本运行时能力不足。

### Optional MV3 Permissions

```json
{
  "manifest_version": 3,
  "permissions": ["storage", "sidePanel", "scripting"],
  "host_permissions": ["https://hub.linux.do/*"],
  "optional_host_permissions": ["https://*/*", "http://localhost/*"],
  "background": { "service_worker": "background.js" },
  "content_scripts": [
    {
      "matches": ["https://hub.linux.do/*"],
      "js": ["hub-session.js"],
      "run_at": "document_idle"
    }
  ],
  "side_panel": { "default_path": "sidepanel.html" }
}
```

- `optional_host_permissions` 只用于用户在配对时填写的 token-ne origin；MV3 打包 MUST 在运行时请求精确 origin，不得默认启用全部 HTTPS。
- 不申请 `cookies`、`history`、`tabs` 全量读取、`webRequest` 或 `<all_urls>`。
- `hub-session.js` 在隔离世界读取 `localStorage.axonhub_access_token`，只通过 `chrome.runtime.sendMessage` 传给 service worker；不得写入 DOM 或页面可读变量。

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
  upstream_created --> linked: POST /api/integrations/hub/links
  linked --> [*]
  key_created --> failed: profile pin failed
  key_imported --> failed: invalid key
  failed --> archived: archive created key
  failed --> needs_cleanup: archive failed
  models_selected --> failed: upstream create failed
  upstream_created --> failed: link write failed
  failed --> key_imported: retry import
  failed --> models_selected: retry upstream
  failed --> upstream_created: retry link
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
| `upstream_created` | 上游 ID、Key ID | 写 `hub_links` |
| `linked` | 上游 ID、链接 ID | 完成 |
| `failed` | 失败阶段、Key ID、上游 ID、可重试请求；仅 `models_selected` 阶段的重试保留 Key 明文至当前会话结束 | 导入/上游/链接按阶段重试；pin 失败只归档，仅脚本创建的 Key 可归档 |
| `archived` | Key ID、名称 | 结束 |
| `needs_cleanup` | Key ID、名称、人工链接 | 显示 HUB 管理入口 |

脚本创建的 Key 明文在 `key_created` 到 `upstream_created` 之间、导入 Key 明文在 `key_imported` 到 `upstream_created` 之间存在于脚本闭包内存；上游创建成功且凭据加密入库后立即清除；仅 `models_selected` 阶段的重试可按 `REQ-HUB-010` 保留至当前会话结束。用户放弃时，只有脚本创建的 Key 可以归档；导入 Key MUST NOT 被创建、改名、固定 profile 或归档，只能丢弃本地引用。归档失败时 MUST 显示 Key ID 与名称，不得静默丢弃。

### Marketplace UI

注入式面板（默认）或 side panel（可选 MV3）包含三个视图：

- **Market**：搜索框、模型筛选、免费/价格/客户端限制筛选、listing 卡片、分页。
- **Managed Keys**：由 `token-ne/` 创建和通过 `HUB link` 关联的导入 Key 列表、状态、profile、关联上游、禁用/归档；提供“导入已有 Key”入口，先从 HUB Key 列表选择 id/name/project，再粘贴明文。
- **Settings**：token-ne origin（仅请求目标；`@connect` 由构建时固定）、配对状态、撤销、HUB 登录状态、诊断开关。

Listing 卡片至少显示：渠道名、模型、价格摘要、免费状态、成功率、客户端限制、listing ID。缺失字段显示“未知”。所有字段按纯文本渲染。

创建流程使用五步进度：`创建/导入 Key` → `固定 profile（仅创建）` → `发现并选择模型` → `创建 token-ne 上游` → `关联映射`。模型发现必须在创建上游之前完成，创建时带入选定的模型绑定；每一步显示失败阶段和恢复动作，不显示“成功”直到对应步骤返回成功。

### token-ne API

复用现有上游 API，新增配对与映射端点。管理员的配对码签发与 token 管理使用管理员会话 Cookie；脚本的日常调用使用 `Companion token` Bearer；配对兑换只使用 pairing code。

| 方法 | 路径 | 认证 | 用途 |
| --- | --- | --- | --- |
| `POST` | `/api/integrations/hub/pairing-codes` | 管理员会话 | 生成一次性配对码，TTL ≤ 10 分钟 |
| `POST` | `/api/integrations/hub/token` | 配对码（豁免 Origin） | 换取 scoped Companion token，明文只返回一次 |
| `DELETE` | `/api/integrations/hub/token` | Bearer | 撤销当前 Companion token |
| `GET` | `/api/integrations/hub/tokens` | 管理员会话 | 列出 Companion token、最后使用时间与撤销状态 |
| `DELETE` | `/api/integrations/hub/tokens/{token_id}` | 管理员会话 | 撤销指定 Companion token |
| `GET` | `/api/integrations/hub/links` | Bearer（`hub_links:read`） | 列出映射 |
| `POST` | `/api/integrations/hub/links` | Bearer（`hub_links:write`） | 写入上游与 HUB LLM Key 映射 |
| `DELETE` | `/api/integrations/hub/links/{link_id}` | Bearer（`hub_links:write`） | 手动撤销/清理映射 |
| `POST` | `/api/upstreams` | Bearer（`upstreams:write`） | 复用现有上游创建 |
| `GET` | `/api/upstreams` | Bearer（`upstreams:read`） | 重试前按名称预检查已有上游 |
| `POST` | `/api/upstreams/models/fetch` | Bearer（`models:fetch`） | 复用现有模型发现 |

配对：

1. 管理员在 token-ne 设置页点击“配对 HUB Companion”，服务端生成一次性 code。
2. 脚本提交 code、`install_id`、脚本版本；服务端校验后签发随机 token。
3. 服务端只保存 token 的 SHA-256；返回 `scopes`、创建时间、撤销入口。
4. `Companion token` 绑定管理员、安装 ID 和名称；最后使用时间可查；撤销立即生效。

Scope 最小集合：`upstreams:write`、`upstreams:read`、`models:fetch`、`hub_links:write`、`hub_links:read`。不得授予设置、认证、用户管理、核心控制或下游 Key 权限。Bearer 请求不需要同源 `Origin` 校验；Bearer 写请求仍要求 JSON 内容类型、CSRF 无关的显式头、速率限制与审计。

实现上，`POST /api/integrations/hub/token` 只由 pairing code 认证，并在现有 `/api/*` 同源 `Origin` 校验之前被识别；有效 `Companion token` 的 Bearer 请求也必须在 Origin 校验之前识别，豁免 MUST 覆盖 `/api/integrations/hub/*`、`/api/upstreams` 和 `/api/upstreams/models/fetch`。其余管理端点（配对码签发、token 列表/撤销）继续使用管理员会话 Cookie 与现有同源校验。Bearer 鉴权 MUST NOT 复用 `protect` 的 Cookie 读取路径，也不得让扩展 token 获得管理员会话的全部权限。

Bearer 中间件 MUST 把 token 解析为绑定管理员，并在调用现有上游 handler 前注入同一请求上下文；Bearer 写请求的审计 actor MUST 为 `companion:<install_id>`，绑定管理员 ID 写入审计 payload，不得伪造管理员会话。Bearer 创建上游 MUST 通过请求上下文携带 `hub_key_name`、`hub_key_id`、`hub_project_id`、`listing`、`imported` 等 companion 审计元数据（导入路径 `listing` 为空、`imported=true`），上游 handler MUST 将其合并到审计 payload，而不是只记录 upstream 行。

上游重试不使用当前 API 不存在的幂等头：脚本 MUST 使用确定性的 upstream 名称，创建前通过 `GET /api/upstreams` 按名称预检查；创建返回名称冲突时接管已有 upstream，MUST NOT 创建第二个。

`Tab bridge` 只用于 Spike：脚本通过已登录的 token-ne 标签页发起同源请求。发布版不得把“保持标签页打开”作为前置条件。

### Data Model

```sql
create table hub_links (
  id uuid primary key,
  upstream_id uuid unique references upstreams(id) on delete set null,
  hub_key_id text unique,
  hub_key_name text not null,
  hub_project_id text not null,
  hub_listing_id text,
  hub_channel_ids text[] not null default '{}',
  hub_model_ids text[] not null default '{}',
  state text not null check (state in ('active', 'orphaned', 'revoked')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table companion_tokens (
  id uuid primary key,
  admin_id uuid not null references admin_users(id),
  install_id text not null,
  name text not null,
  token_sha256 bytea not null unique,
  scopes text[] not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create table companion_pairing_codes (
  code_sha256 bytea primary key,
  admin_id uuid not null references admin_users(id),
  expires_at timestamptz not null,
  consumed_at timestamptz
);
```

`upstream_id` 在映射有效时唯一；上游删除时由控制面在同一事务中把映射标记为 `orphaned` 并清空 `upstream_id`，保留 HUB LLM Key 元数据供人工清理。`hub_key_id` 非空时唯一，保证一个 HUB LLM Key 最多支撑一个 **Managed upstream**。

`DELETE /api/integrations/hub/links/{link_id}` 对 `active` 映射标记为 `revoked` 并清空 `upstream_id`；`orphaned`/`revoked` 行只有在用户显式确认后才删除。同一 `hub_key_id` 的 `orphaned` 行重新关联时 MUST 转回 `active` 并写入新 `upstream_id`，不得插入第二行；同一 `hub_key_id` + `upstream_id` 的 `active` 行 MUST 作为幂等成功返回；同一 key 指向不同 upstream MUST 返回冲突；`revoked` 行必须先删除才能重新关联。导入路径 `hub_listing_id` MAY 为 NULL。`hub_channel_ids` 暂按 `text[]` 保存，待真实 HUB 账号确认 ID 类型后再收紧。

`hub_links` 不保存 HUB 密码、session token、Cookie 或 HUB LLM Key 明文。HUB LLM Key 仍只存在于 `upstreams.api_key_ciphertext` 与 `api_key_nonce`。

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
  E->>T: POST /api/upstreams/models/fetch (Bearer key)
  T-->>E: 模型候选
  E->>U: 选择模型绑定
  E->>T: POST /api/upstreams (Bearer key + models)
  T-->>E: upstream_id
  E->>T: POST /api/integrations/hub/links
  T-->>E: link
  E-->>U: 完成与打开上游
```

## Security

| 威胁 | 处理 |
| --- | --- |
| HUB session token 被页面脚本读取 | userscript 用 `unsafeWindow.localStorage` 读取，只放闭包内存；可选 MV3 用 content script + service worker；不写 DOM、`window`、GM 存储或发往 token-ne |
| HUB session token 被脚本日志/存储泄露 | 只在内存；日志过滤器禁止 token；不写 `GM_setValue`/`chrome.storage` |
| token-ne 管理员 Cookie 被脚本读取 | 脚本不申请 `GM_cookie`，不读取 token-ne Cookie；使用独立 scoped Bearer |
| Companion token 被盗 | 哈希存储、最小 scope、可撤销、最后使用时间；userscript 存 `GM_setValue`，可选 MV3 存 `storage.local`，不使用 sync |
| CSRF | Bearer token，不依赖 Cookie；写请求要求 JSON 内容类型；不需要跨站 Cookie |
| 恶意 listing 注入 | 纯文本渲染；禁止 `innerHTML`；GraphQL 变量不使用字符串拼接 |
| 供应链 | 锁定依赖、无远程代码、可复现构建、发布哈希；userscript 依赖脚本管理器信任，MV3 另做商店签名 |
| Key 泄露 | 明文只在内存；上游创建成功且加密入库后即清除；不写日志/URL/分析；剪贴板操作需用户显式点击 |
| 孤儿 Key | 创建后立即固定；失败时仅脚本创建的 Key 归档；导入 Key 不归档；归档失败显示 Key ID；映射记录 orphaned |
| 重复上游 | 确定性名称；重试前按名称预检查，名称冲突时接管已有上游 |

## Compatibility and Versioning

- HUB 是私有定制部署；脚本维护“支持的 HUB 版本/能力矩阵”，至少覆盖 v0.9.32 的 marketplace、GraphQL 和 HUB session token 存储事实。
- 启动时读取 `/health` 版本；未知版本只允许只读市场浏览，阻止创建/固定/归档。
- 每个支持的 HUB 版本固定最小 GraphQL 文档和字段断言；字段缺失时 fail closed，不猜测。
- 脚本版本与 token-ne API 版本独立；破坏性变更提升主版本并保留兼容窗口。
- userscript 首发支持 Tampermonkey/Violentmonkey on Chrome/Edge/Firefox；可选 MV3 的 side panel 与 optional host permissions 单独验证。

## UX

- 注入式面板不遮挡 HUB 主内容；键盘可打开、可关闭、焦点可见。
- 创建流程显示阶段和当前操作，失败显示“哪一步、为什么、下一步”。
- 成功页提供“在 token-ne 中打开上游”和“在 HUB 中管理 Key”两个链接。
- Key 列表显示关联上游；删除上游后显示 orphaned，并提供归档 Key 的入口。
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
- 契约测试：token-ne 配对、Bearer scope、上游创建、模型发现、`hub_links`、撤销与过期。
- E2E：userscript 注入本地 HUB 页面，mock HUB 与 token-ne；可选 MV3 用未打包扩展另跑一套，覆盖成功、profile 失败、上游失败、链接失败、HUB 版本不支持。
- 安全：敏感字符串扫描、依赖锁定、CSP、权限差异审查。

## Rejected Alternatives

- **服务端保存 HUB 邮箱/密码或长期 JWT**：把第三方账号完全交给 token-ne，泄露影响面和合规成本不可接受。
- **只用 service-account Key**：v0.9.32 的 `/openapi/v1/graphql` 只能创建 Key，不能检索市场、不能固定 profile、不能管理生命周期；无法满足目标。
- **服务端 headless 浏览器**：需要保存 HUB 凭据、处理 Cloudflare/邮箱验证和 ToS，故障面与运维成本高于脚本。
- **MV3 扩展作为唯一形态**：没有 Chrome Web Store 开发者账号时分发困难，未打包侧载对非技术用户不可用；商店审核与签名成本不适合首发。
- **等待 HUB 官方 API**：当前没有公开 API；脚本保留 adapter seam，HUB 提供官方 API 后可替换传输层。

## Open Questions

- 市场 listing 的 `id` 是否等于用户项目内的 `channelID`；首版用 `modelIDs` 固定，`channelIDs` 需真实账号验证。
- `ListHUBKeys` MUST 返回 `projectID`；若 HUB 版本不返回，导入 MUST 要求用户选择项目而不是猜测或硬编码 `1`。
- `apiKeys` 的 `APIKeyWhereInput` 是否支持名称前缀过滤；不支持时客户端过滤。
- HUB 对市场/GraphQL 的速率限制与自动化条款。
- Tampermonkey 与 Violentmonkey 在 `unsafeWindow`、`@connect`、`window.onurlchange` 上的差异。
- `Companion token` 的 TTL 与轮换策略；首版建议 90 天或手动撤销。

## References

- [`./PRD.md`](./PRD.md)
- [`./SPEC.md`](./SPEC.md)
- [`../../adr/0021-hub-companion-browser-boundary.md`](../../adr/0021-hub-companion-browser-boundary.md)
- [`../../prd.md`](../../prd.md)
- [`../../api.md`](../../api.md)
