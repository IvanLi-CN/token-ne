# ADR 0021: HUB 互操作采用 HUB Companion 浏览器伴生客户端边界

## Status

Accepted.

## Context

HUB 的资源市场和完整的 API Key 生命周期只对已登录的浏览器 JWT 开放；service-account 只能创建 LLM Key，不能检索市场或管理生命周期。token-ne 控制面若直连 HUB，必须保存 HUB 邮箱/密码或长期会话，或者接受这种能力不完整的 service-account 方案；前者把第三方账号风险带入核心网关，后者无法满足完整目标。两种方案都不是可接受的默认路径。

## Decision

HUB 互操作由可选的 **HUB Companion** 浏览器伴生客户端承担，默认以 userscript 交付，MV3 扩展为可选打包；边界如下：

- **HUB session token** 由 HUB 页面自身持久化；脚本只在闭包内存持有副本，不进入 token-ne、日志、GM 存储或页面 DOM。
- token-ne 只接收脚本创建或用户导入的 **HUB LLM Key** 和必要的非敏感元数据；LLM Key 继续用既有主密钥体系加密保存为上游凭据。
- 脚本与 token-ne 之间使用管理员在系统模块创建的独立、可撤销的 **System API Key**，不复用管理员 Cookie。
- token-ne 持久化 **HUB link**，记录 **Managed upstream** 与 **HUB LLM Key** / **HUB listing** 的关联；不保存 HUB 密码、session token、Cookie 或 LLM Key 明文。
- 未安装脚本时部署行为不变；手动粘贴 HUB LLM Key 的路径继续可用。
- HUB Companion 不是核心功能，不改变核心数据面、控制面协议、上游模型语义或价格语义。

## Consequences

正面：

- HUB 账号凭据（邮箱/密码、session token、Cookie）不进入 token-ne 服务端；HUB LLM Key 只在创建或导入流程中以明文随请求进入 token-ne（模型发现与上游创建），只在保存上游时以主密钥加密落库，不保存明文。
- 可以完成 service-account 方案做不到的市场检索、profile 固定和 Key 生命周期。
- 脚本通过 token-ne 既有管理 API 创建上游，复用现有校验、加密、审计和模型发现。
- 未安装脚本时零行为变化，不增加核心部署复杂度。

负面：

- 多一个客户端需要维护；userscript 无商店审核，MV3 打包、签名和商店审核是可选成本。
- 依赖 HUB 私有接口；HUB 升级可能导致脚本失效，需要兼容矩阵和显式失败。
- 只能覆盖桌面浏览器，无法提供无头、多用户或服务端批量 provisioning。
- 需要新增 System API Key 与 HUB link 数据模型；这是可选集成支撑，但仍需迁移、审计和撤销测试。
- HUB 的服务条款、速率限制和自动化容忍度仍需使用者确认。

## Rejected alternatives

- **服务端保存 HUB 邮箱/密码或长期 JWT**：第三方账号完全交给 token-ne，泄露与合规成本不可接受。
- **只用 service-account Key**：当前只能创建 Key，不能检索市场、固定 profile 或管理生命周期。
- **服务端 headless 浏览器**：需要保存 HUB 凭据，并处理 Cloudflare、邮箱验证和 ToS；故障面与运维成本高于脚本。
- **只做 MV3 扩展**：没有 Chrome Web Store 开发者账号时分发困难，未打包侧载对非技术用户不可用；商店审核与签名成本不适合首发。
- **等待 HUB 官方 API**：当前没有公开 API；脚本保留 adapter seam，官方 API 出现后可替换传输层。

## Related

- [`../specs/hub-companion/PRD.md`](../specs/hub-companion/PRD.md)
- [`../specs/hub-companion/SPEC.md`](../specs/hub-companion/SPEC.md)
- [`../specs/hub-companion/DESIGN.md`](../specs/hub-companion/DESIGN.md)
