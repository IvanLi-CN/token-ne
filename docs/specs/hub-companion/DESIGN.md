# HUB Companion 设计

## Decision

HUB 互操作采用**浏览器伴生插件**，不把 HUB 账号密码、Cookie 或长期 JWT 放进 token-ne 控制面。插件在用户浏览器内复用已登录的 HUB 会话，完成市场检索、HUB LLM Key 生命周期和上游创建；token-ne 只接收新建的 HUB LLM Key 与必要的非敏感元数据。

这个边界的理由不是“插件更方便”，而是 HUB 当前只对浏览器 JWT 开放 `/admin/graphql` 与 `/admin/marketplace/channels`。服务端方案必须保存用户密码或长期会话，或者退化成只能创建 Key、不能检索市场也不能管理生命周期的 service-account 方案。两者都不满足“市场检索 + Key 管理 + 快捷上游”的完整目标。

## Context

```mermaid
flowchart LR
  subgraph Browser
    HUB[hub.linux.do<br/>已登录的 HUB SPA]
    EXT[HUB Companion<br/>MV3 side panel]
    TN[token-ne 管理页<br/>配对与状态]
    HUB <-->|HUB JWT / GraphQL / marketplace| EXT
    EXT <-->|scoped Bearer| TN
  end
  TN -->|加密保存| UP[(upstreams)]
  TN -->|映射| LINK[(hub_links)]
  UP --> CORE[core]
  CORE -->|Bearer HUB LLM Key| HUB
```

信任边界：

- HUB JWT 只存在于浏览器扩展内存；不进入 token-ne，不进入日志，不进入页面 DOM。
- token-ne 管理员会话 Cookie 只属于 token-ne；插件不读取、不转发、不持久化。
- 插件与 token-ne 之间使用独立、可撤销的 scoped Bearer token。
- HUB LLM Key 是唯一跨边界的凭据；它只作为上游 `api_key` 加密保存，并只随 core 配置下发；不进入日志、URL、审计或插件长期存储。

## Observed HUB Surface

以下是 2026-12-01 观察到的 HUB 部署（`/health` 返回 `v0.9.32`）及其上游 AxonHub v0.9.32 源码事实。HUB 的资源市场是定制扩展，不在 AxonHub 上游 tag 中；这些接口必须按“可漂移私有依赖”对待。

| 接口 | 认证 | 用途 | 证据状态 |
| --- | --- | --- | --- |
| `GET https://hub.linux.do/admin/marketplace/channels?search=&page=` | HUB 用户 JWT | 市场 listing 分页、搜索 | 端点已观察（401）；分页与字段来自第三方 userscript，待真实账号验证 |
| `POST https://hub.linux.do/admin/graphql` | HUB 用户 JWT | 创建/更新/禁用/归档 Key，读取项目与渠道 | 端点已观察；schema 来自 v0.9.32 源码 |
| `GET https://hub.linux.do/v1/models` | HUB LLM Key | 模型目录 | 已观察；无 Key 返回 `401` |
| `GET https://hub.linux.do/health` | 无 | 版本与健康 | 已观察 |

HUB SPA 在 v0.9.32 把用户 JWT 存在 `localStorage.axonhub_access_token`（依据上游 AxonHub v0.9.32 前端源码）。这是实现细节，不是稳定契约；插件 MUST 在读取失败时提示重新登录，不得假设该键永远存在。

### GraphQL 文档

插件只使用 HUB 管理面已经存在的能力，并按支持的 HUB 版本固定查询文本。以下字段来自 v0.9.32 schema，HUB 升级后必须重新验证：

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
- 创建响应必须包含 `id` 与 `key`；缺少任一字段即视为失败。
- `updateAPIKeyProfiles` 必须立即调用；固定完成前 Key 不得交给 token-ne。
- `apiKeys` 的过滤语法、分页字段和 `APIKeyWhereInput` 必须以实际 HUB 版本为准；不确定时先取回一页在客户端按 `token-ne/` 前缀过滤。
- `bulkArchiveAPIKeys` 与 `updateAPIKeyStatus` 的可用性按版本探测；不可用时只提供 HUB 页面跳转。

## Extension Design

### Package

- Manifest V3，Chrome/Edge 首发；Firefox 在后续版本单独验证。
- Service worker 负责 HUB/token-ne 网络请求、状态机和缓存；side panel 负责 UI；content script 只负责在 `hub.linux.do` 读取会话并向 service worker 传递内存中的 JWT。
- 不使用远程代码、远程配置或 `eval`；依赖锁定，构建可复现。

### Permissions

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

- `optional_host_permissions` 只用于用户在配对时填写的 token-ne origin；插件 MUST 在运行时请求精确 origin，不得默认启用全部 HTTPS。
- 不申请 `cookies`、`history`、`tabs` 全量读取、`webRequest` 或 `<all_urls>`。
- `hub-session.js` 在隔离世界读取 `localStorage.axonhub_access_token`，只通过 `chrome.runtime.sendMessage` 传给 service worker；不得写入 DOM 或页面可读变量。

### State Machine

```mermaid
stateDiagram-v2
  [*] --> selected
  selected --> key_created: createAPIKey
  key_created --> profile_pinned: updateAPIKeyProfiles
  profile_pinned --> upstream_created: token-ne POST /api/upstreams
  upstream_created --> linked: POST /api/integrations/hub/links
  linked --> [*]
  key_created --> failed: profile pin failed
  failed --> orphaned: archive failed
  profile_pinned --> failed: upstream create failed
  upstream_created --> failed: link write failed
  failed --> key_created: retry with held key
  orphaned --> [*]: manual cleanup
```

| 阶段 | 保留的数据 | 失败动作 |
| --- | --- | --- |
| `selected` | listing、目标模型 | 返回市场 |
| `key_created` | Key 明文、Key ID、名称 | 立即固定 profile |
| `profile_pinned` | Key 明文、Key ID、profile | 调 token-ne 创建上游 |
| `upstream_created` | 上游 ID、Key ID | 写 `hub_links` |
| `linked` | 上游 ID、链接 ID | 完成 |
| `failed` | 失败阶段、Key ID、可重试请求 | 重试或归档 |
| `orphaned` | Key ID、名称、人工链接 | 显示 HUB 管理入口 |

Key 明文只在 `key_created` 到 `linked` 之间存在于 service worker 内存；成功链接后立即清除。用户放弃时，插件 MUST 用 Key ID 归档；归档失败时 MUST 显示 Key ID 与名称，不得静默丢弃。

### Marketplace UI

Side panel 包含三个视图：

- **Market**：搜索框、模型筛选、免费/价格/客户端限制筛选、listing 卡片、分页。
- **Managed Keys**：按 `token-ne/` 前缀筛选的 Key 列表、状态、profile、关联上游、禁用/归档。
- **Settings**：token-ne origin、配对状态、撤销、HUB 登录状态、诊断开关。

Listing 卡片至少显示：渠道名、模型、价格摘要、免费状态、成功率、客户端限制、listing ID。缺失字段显示“未知”。所有字段按纯文本渲染。

创建流程使用四步进度：`创建 HUB Key` → `固定 Key profile` → `创建 token-ne 上游` → `关联映射`。每一步显示失败阶段和恢复动作，不显示“成功”直到对应步骤返回成功。

### token-ne API

复用现有上游 API，新增配对与映射端点。所有扩展端点使用 `Authorization: Bearer`；不依赖 Cookie。

| 方法 | 路径 | 认证 | 用途 |
| --- | --- | --- | --- |
| `POST` | `/api/integrations/hub/pairing-codes` | 管理员会话 | 生成一次性配对码，TTL ≤ 10 分钟 |
| `POST` | `/api/integrations/hub/token` | 配对码 | 换取 scoped Extension token，明文只返回一次 |
| `DELETE` | `/api/integrations/hub/token` | Bearer | 撤销当前 Extension token |
| `GET` | `/api/integrations/hub/tokens` | 管理员会话 | 列出 Extension token、最后使用时间与撤销状态 |
| `DELETE` | `/api/integrations/hub/tokens/{token_id}` | 管理员会话 | 撤销指定 Extension token |
| `GET` | `/api/integrations/hub/links` | Bearer | 列出映射 |
| `POST` | `/api/integrations/hub/links` | Bearer | 写入上游与 HUB Key 映射 |
| `DELETE` | `/api/integrations/hub/links/{upstream_id}` | Bearer | 标记映射为 orphaned |
| `POST` | `/api/upstreams` | Bearer（`upstreams:write`） | 复用现有上游创建 |
| `POST` | `/api/upstreams/models/fetch` | Bearer（`models:fetch`） | 复用现有模型发现 |

配对：

1. 管理员在 token-ne 设置页点击“配对 HUB Companion”，服务端生成一次性 code。
2. 插件提交 code、`install_id`、插件版本；服务端校验后签发随机 token。
3. 服务端只保存 token 的 SHA-256；返回 `scopes`、创建时间、撤销入口。
4. `Extension token` 绑定管理员、安装 ID 和名称；最后使用时间可查；撤销立即生效。

Scope 最小集合：`upstreams:write`、`models:fetch`、`hub_links:write`。不得授予设置、认证、用户管理、核心控制或下游 Key 权限。Bearer 请求不需要同源 `Origin` 校验，但仍要求 JSON 内容类型、CSRF 无关的显式头、速率限制和审计。

实现上，`/api/integrations/hub/*` 的 Bearer 写请求 MUST 在现有 `/api/*` 同源 `Origin` 校验之前被识别，或在校验中显式豁免 Bearer；Cookie 请求 MUST 继续执行同源校验。Bearer 鉴权 MUST NOT 复用 `protect` 的 Cookie 读取路径，也不得让扩展 token 获得管理员会话的全部权限。

`Tab bridge` 只用于 Spike：插件通过已登录的 token-ne 标签页发起同源请求。发布版不得把“保持标签页打开”作为前置条件。

### Data Model

```sql
create table hub_links (
  id uuid primary key,
  upstream_id uuid unique references upstreams(id) on delete set null,
  hub_key_id text,
  hub_key_name text not null,
  hub_project_id text not null,
  hub_listing_id text,
  hub_channel_ids integer[] not null default '{}',
  hub_model_ids text[] not null default '{}',
  state text not null check (state in ('active', 'orphaned', 'revoked', 'unknown')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table extension_tokens (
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

create table extension_pairing_codes (
  code_sha256 bytea primary key,
  admin_id uuid not null references admin_users(id),
  expires_at timestamptz not null,
  consumed_at timestamptz
);
```

`upstream_id` 在映射有效时唯一；上游删除时由控制面在同一事务中把映射标记为 `orphaned` 并清空 `upstream_id`，保留 HUB Key 元数据供人工清理。

`hub_links` 不保存 HUB 密码、session token、Cookie 或 HUB LLM Key 明文。HUB LLM Key 仍只存在于 `upstreams.api_key_ciphertext` 与 `api_key_nonce`。

### Sequence

```mermaid
sequenceDiagram
  participant U as 用户
  participant E as Extension
  participant H as hub.linux.do
  participant T as token-ne
  U->>E: 选择 listing 与模型
  E->>H: GET /admin/marketplace/channels
  H-->>E: listing 分页
  E->>H: createAPIKey(name, projectID)
  H-->>E: id + key
  E->>H: updateAPIKeyProfiles(id, channelIDs/modelIDs)
  H-->>E: pinned profile
  E->>T: POST /api/upstreams (Bearer key)
  T-->>E: upstream_id
  E->>T: POST /api/upstreams/models/fetch
  T-->>E: 模型候选
  E->>T: POST /api/integrations/hub/links
  T-->>E: link
  E-->>U: 完成与打开上游
```

## Security

| 威胁 | 处理 |
| --- | --- |
| HUB JWT 被页面脚本读取 | content script 在隔离世界读取，只通过 `chrome.runtime.sendMessage` 传给 service worker；不写 DOM、不写 `window`、不发往 token-ne |
| HUB JWT 被插件日志/存储泄露 | 只在内存；日志过滤器禁止 token；不写 `chrome.storage` |
| token-ne 管理员 Cookie 被插件读取 | 插件不申请 `cookies`，不读取 token-ne Cookie；使用独立 scoped Bearer |
| Extension token 被盗 | 哈希存储、最小 scope、可撤销、最后使用时间；`chrome.storage.local`，不使用 sync |
| CSRF | Bearer token，不依赖 Cookie；写请求要求 JSON 内容类型；不需要跨站 Cookie |
| 恶意 listing 注入 | 纯文本渲染；禁止 `innerHTML`；GraphQL 变量不使用字符串拼接 |
| 供应链 | 锁定依赖、无远程代码、可复现构建、权限清单审查、商店签名 |
| Key 泄露 | 明文只在内存；成功即清除；不写日志/URL/分析；剪贴板操作需用户显式点击 |
| 孤儿 Key | 创建后立即固定；失败即归档；归档失败显示 Key ID；映射记录 orphaned |
| 重复上游 | 幂等键 + 上游名称冲突显式错误；重试不重复创建 |

## Compatibility and Versioning

- HUB 是私有定制部署；插件维护“支持的 HUB 版本/能力矩阵”，至少覆盖 v0.9.32 的 marketplace、GraphQL 和 JWT 存储事实。
- 启动时读取 `/health` 版本；未知版本只允许只读市场浏览，阻止创建/固定/归档。
- 每个支持的 HUB 版本固定最小 GraphQL 文档和字段断言；字段缺失时 fail closed，不猜测。
- 插件版本与 token-ne API 版本独立；破坏性变更提升主版本并保留兼容窗口。
- Chrome/Edge 首发；Firefox 需单独验证 MV3、side panel 和 optional host permissions。

## UX

- Side panel 不遮挡 HUB 主内容；键盘可打开、可关闭、焦点可见。
- 创建流程显示阶段和当前操作，失败显示“哪一步、为什么、下一步”。
- 成功页提供“在 token-ne 中打开上游”和“在 HUB 中管理 Key”两个链接。
- Key 列表显示关联上游；删除上游后显示 orphaned，并提供归档 Key 的入口。
- 手动导入路径与自动创建路径共用同一上游表单校验；手动路径不依赖插件。
- 状态不只靠颜色；遵循 `prefers-reduced-motion`；窄屏 side panel 保持可读。

## Validation

### Spike

使用真实 HUB 测试账号验证，不提交任何凭据：

1. 读取 HUB JWT，调用市场分页与搜索。
2. 在测试项目创建 `token-ne/spike-*` Key，确认返回 `id` 与 `key`。
3. 调 `updateAPIKeyProfiles` 固定 `modelIDs`，确认 profile 回读一致。
4. 用 Key 调 `/v1/models`，确认模型目录可用。
5. 调 token-ne 创建测试上游，确认加密保存、审计和模型发现。
6. 删除测试上游，归档 HUB Key，确认无孤儿。

### Automated

- 单元测试：GraphQL 变量与响应解析、状态机、名称生成、错误映射、权限清单。
- 契约测试：token-ne 配对、Bearer scope、上游创建、模型发现、`hub_links`、撤销与过期。
- E2E：Chrome MV3 加载未打包扩展，mock HUB 与 token-ne，覆盖成功、profile 失败、上游失败、链接失败、HUB 版本不支持。
- 安全：敏感字符串扫描、依赖锁定、CSP、权限差异审查。

## Rejected Alternatives

- **服务端保存 HUB 邮箱/密码或长期 JWT**：把第三方账号完全交给 token-ne，泄露影响面和合规成本不可接受。
- **只用 service-account Key**：v0.9.32 的 `/openapi/v1/graphql` 只能创建 Key，不能检索市场、不能固定 profile、不能管理生命周期；无法满足目标。
- **服务端 headless 浏览器**：需要保存 HUB 凭据、处理 Cloudflare/邮箱验证和 ToS，故障面与运维成本高于插件。
- **userscript 作为正式产品**：适合 Spike，但缺少权限模型、side panel、可撤销配对和商店分发；只作为原型。
- **等待 HUB 官方 API**：当前没有公开 API；插件保留 adapter seam，HUB 提供官方 API 后可替换传输层。

## Open Questions

- 市场 listing 的 `id` 是否等于用户项目内的 `channelID`；首版用 `modelIDs` 固定，`channelIDs` 需真实账号验证。
- HUB 当前项目 ID 的稳定获取方式；不得硬编码 `1`。
- `apiKeys` 的 `APIKeyWhereInput` 是否支持名称前缀过滤；不支持时客户端过滤。
- HUB 对市场/GraphQL 的速率限制与自动化条款。
- Firefox MV3 side panel 与 optional host permissions 的差异。
- `Extension token` 的 TTL 与轮换策略；首版建议 90 天或手动撤销。

## References

- [`./PRD.md`](./PRD.md)
- [`./SPEC.md`](./SPEC.md)
- [`../../adr/0020-hub-companion-browser-boundary.md`](../../adr/0020-hub-companion-browser-boundary.md)
- [`../../prd.md`](../../prd.md)
- [`../../api.md`](../../api.md)
