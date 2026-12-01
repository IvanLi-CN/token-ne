# HUB Companion 产品需求文档（PRD）

## 背景

token-ne 的上游可以指向 hub.linux.do。HUB 是 AxonHub 的定制部署，资源市场、API Key 生命周期和渠道配置只对已登录的浏览器会话开放；HUB 的 `/admin/graphql` 与 `/admin/marketplace/channels` 只接受用户 JWT，不提供服务端可用的长期凭据。把这段能力放进 token-ne 控制面，就必须保存 HUB 密码、长期会话或依赖未公开的 service-account 扩展，安全与稳定性都不可接受。

因此，HUB 互操作作为一个**可选的浏览器伴生客户端**交付，而不是核心网关功能。它默认以 userscript 交付，在用户浏览器内复用已登录的 HUB 会话，把用户选中的市场渠道转换为 token-ne 上游；token-ne 只接收脚本创建或导入的 HUB LLM Key，不接收 HUB 账号凭据。

## 产品定位

HUB Companion 是 token-ne 的浏览器伴生客户端，默认以 Tampermonkey/Violentmonkey userscript 交付，面向已安装脚本管理器的 Chrome/Edge/Firefox；MV3 扩展作为可选打包，后期再决定是否进入商店。它解决三件事：检索 HUB 资源市场、管理 HUB API Key、把选中的 HUB 渠道快速创建为 token-ne 上游。它不是 token-ne 的第二管理面，不替代现有的手动上游配置，也不承担 HUB 的购买、结算或账号管理。

## 目标用户

- 已经使用 token-ne 作为自建 LLM 网关，并在 hub.linux.do 上购买或出售 AI 配额的管理员。
- 需要在多个 HUB 渠道之间比较模型、价格、成功率和客户端限制，再决定接入哪个渠道的用户。
- 不希望把 HUB 邮箱、密码或浏览器会话交给 token-ne 服务端的用户。

## 目标

- 在 HUB 市场页面内直接搜索、筛选和比较渠道，不离开当前会话。
- 从选中的市场渠道一键创建 HUB LLM Key，并把 Key 的 profile 固定到该渠道或模型。
- 先拉取 `/v1/models` 并让用户选择模型绑定，再通过 token-ne 的受控 API 创建上游。
- 在 HUB Companion 面板内查看由它创建或关联的 HUB LLM Key，执行禁用、归档和与上游的对照。
- 把 HUB 的 JWT 与 token-ne 的管理员会话隔离；任何一方的凭据都不进入另一方。

## 非目标

- 不把 HUB 账号密码、Cookie 或长期 JWT 保存到 token-ne 服务端。
- 不替代 token-ne 的核心上游管理、模型绑定、路由和价格功能。
- 不实现 HUB 的充值、购买、挂单、结算或卖家管理。
- 不提供无浏览器、无人值守的 HUB 自动化；服务端批量和多用户 provisioning 不在范围内。
- 不要求浏览器商店分发；MV3 扩展不是首发形态，只有未来需要商店、side panel 或更强隔离时才打包。
- 不在第一期支持移动端、Safari 原生扩展、多账号 HUB 切换或企业统一分发。
- 不保证 HUB 私有接口的稳定性；HUB 变更时脚本必须显式失败并要求升级。

## 核心场景

1. **从市场到上游**：用户在 HUB 市场筛选“支持某模型、免费或低价、成功率高”的渠道，选中一个渠道，点击“创建 token-ne 上游”。脚本创建并固定 HUB LLM Key，拉取模型候选，用户确认绑定后再调用 token-ne 创建带 `source.type=hub_companion` 的上游。
2. **继续使用已有 Key**：用户已经在 HUB 创建了 Key，只想快速接入 token-ne。脚本提供“导入已有 Key”流程，不重新创建 Key，不改名，也不改 profile：先从 HUB Key 列表选定目标 Key 的 id/name/project，再粘贴 Key 明文并校验 `/v1/models`，选择绑定模型后创建带 `source.type=hub_companion` 的上游。
3. **Key 生命周期**：用户在脚本面板中按 `token-ne/` 前缀筛出自己创建的 Key，查看它对应的上游，禁用或归档不再使用的 Key；删除上游时提示吊销对应 Key。
4. **手动兜底**：脚本不可用或 HUB 接口变更时，用户仍可在 HUB 控制台复制 Key，并在 token-ne 上游表单中手动粘贴；该路径不依赖脚本。

## 产品原则

- **凭据不跨边界**：HUB session token 由 HUB 页面自身持久化；脚本只在闭包内存持有副本。token-ne 只接收脚本创建或导入的 LLM Key，并在服务端加密保存。
- **最小权限**：userscript 只 `@match https://hub.linux.do/*`，`@connect` 只指向构建时注入的 token-ne origin；Settings 里的运行时 origin 只用于请求目标，修改后需重新构建/安装。不申请 `GM_cookie`、`GM_download` 或浏览历史。MV3 打包另按 host permissions 约束。
- **显式失败**：HUB 接口不可用、JWT 过期、profile 固定失败或 token-ne 创建失败时，脚本必须显示具体阶段和恢复动作，不做静默降级。
- **可撤销**：脚本使用的 `System API Key` 可在 token-ne 系统模块撤销、可审计；创建的 HUB LLM Key 有明确归属和清理路径。
- **开源可审**：脚本源代码、构建脚本和依赖锁定公开；不加载远程代码，不依赖隐藏的遥测。
- **手动路径常驻**：脚本是增强，不是唯一入口；所有自动化能力都必须有等价的人工操作。

## 范围

### MVP

- Tampermonkey/Violentmonkey userscript，HUB 市场注入式面板。
- 市场分页、搜索、按模型/免费/价格/成功率筛选。
- 选中渠道后创建 HUB LLM Key，并立即 `updateAPIKeyProfiles` 固定 `channelIDs` 或 `modelIDs`。
- 先拉取模型候选，选择绑定后调用 token-ne 创建上游，使用 `base_url=https://hub.linux.do`、`auth_style=bearer`。
- 脚本管理的 Key 列表（包含由 `token-ne/` 前缀创建的 Key，以及关联到 `source.type=hub_companion` 上游的导入 Key）、禁用、归档、上游对照。
- 导入已有 HUB LLM Key：不重新创建、不改名、不改 profile，校验 Key 后先拉取模型候选并选择绑定，再创建 Managed upstream。
- token-ne 系统模块创建的 `System API Key`；不读取管理员 Cookie。
- 失败时的归档/重试/手动复制路径。

### 后续

- 可选 MV3 扩展打包、Chrome Web Store/Edge Add-ons/Firefox AMO 分发。
- 多 HUB 账号/多项目切换。
- 市场渠道的收藏、比较和价格提醒。
- 上游删除时自动吊销 HUB LLM Key（依赖 HUB 提供稳定接口）。
- 本地化与可访问性完善。

## 成功指标

- 从选中市场渠道到 token-ne 上游可用，人工步骤不超过 3 次确认。
- 成功创建的 Key 100% 带有可归属的 `token-ne/` 名称和 profile；无未归档的孤儿 Key。
- 每个 Managed upstream 都能通过上游 `source` 找到对应的 HUB LLM Key 名称。
- HUB session token、token-ne 管理员会话和 HUB LLM Key 不出现在日志、URL、错误消息或第三方请求中。
- HUB 接口变更时，脚本在 1 个版本内给出可执行的错误提示，而不是静默写错数据。

## 依赖与风险

- HUB 是 AxonHub v0.9.32 的定制部署；市场接口是私有扩展，可能随版本变化。
- HUB 的 `createAPIKey` 返回 Key 明文一次，之后不可读取；脚本必须处理“Key 已创建但上游未落库”的窗口。
- 市场 listing 与项目 channel ID 的映射尚未验证；首版优先使用 `modelIDs` 固定，`channelIDs` 作为增强。
- 脚本管理器权限模型弱于 MV3 扩展：`System API Key` 存 `GM_setValue`，脚本只在内存持有 HUB session token 副本；按“可信自托管用户”威胁模型接受。
- 浏览器商店审核、权限说明和签名分发是独立成本；企业内部分发需要未列出扩展或策略安装。
- HUB 的服务条款、速率限制和自动化容忍度需要在使用前确认。

## 与主项目的关系

HUB Companion 不改变 token-ne 的核心数据面、控制面协议或上游模型语义。它只通过 token-ne 已有的管理 API 创建上游、拉取模型和写入审计；服务端新增的 `System API Key` 与上游 `source` 字段是可选的集成支撑，不对未安装脚本的部署产生行为变化。
