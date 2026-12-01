# ADR 0020: HUB 互操作采用 HUB Companion 浏览器插件边界

## Status

Proposed.

## Context

HUB 的资源市场和完整的 API Key 生命周期只对已登录的浏览器 JWT 开放；service-account 只能创建 LLM Key，不能检索市场或管理生命周期。token-ne 控制面若直连 HUB，必须保存 HUB 邮箱/密码或长期会话，或者接受这种能力不完整的 service-account 方案；前者把第三方账号风险带入核心网关，后者无法满足完整目标。两种方案都不是可接受的默认路径。

## Decision

HUB 互操作由可选的 **HUB Companion** 浏览器插件承担，边界如下：

- **HUB session token** 只存在于插件内存，不进入 token-ne、日志或页面 DOM。
- token-ne 只接收新建的 **HUB LLM Key** 和必要的非敏感元数据；LLM Key 继续用既有主密钥体系加密保存为上游凭据。
- 插件与 token-ne 之间使用独立、可撤销的 **Extension token**，不复用管理员 Cookie。
- token-ne 持久化 **HUB link**，记录 **Managed upstream** 与 **HUB LLM Key** / **HUB listing** 的关联；不保存 HUB 密码、session token、Cookie 或 LLM Key 明文。
- 未安装插件时部署行为不变；手动粘贴 HUB LLM Key 的路径继续可用。
- 插件不是核心功能，不改变核心数据面、控制面协议、上游模型语义或价格语义。

## Consequences

正面：

- HUB 凭据不进入 token-ne 服务端，泄露影响面被限制在用户浏览器会话。
- 可以完成 service-account 方案做不到的市场检索、profile 固定和 Key 生命周期。
- 插件通过 token-ne 既有管理 API 创建上游，复用现有校验、加密、审计和模型发现。
- 未安装插件时零行为变化，不增加核心部署复杂度。

负面：

- 多一个客户端需要维护、打包、签名和审核；浏览器商店权限说明是独立成本。
- 依赖 HUB 私有接口；HUB 升级可能导致插件失效，需要兼容矩阵和显式失败。
- 只能覆盖桌面浏览器，无法提供无头、多用户或服务端批量 provisioning。
- 需要新增配对凭据与 HUB link 数据模型；这是可选集成支撑，但仍需迁移、审计和撤销测试。
- HUB 的服务条款、速率限制和自动化容忍度仍需使用者确认。

## Rejected alternatives

- **服务端保存 HUB 邮箱/密码或长期 JWT**：第三方账号完全交给 token-ne，泄露与合规成本不可接受。
- **只用 service-account Key**：当前只能创建 Key，不能检索市场、固定 profile 或管理生命周期。
- **服务端 headless 浏览器**：需要保存 HUB 凭据，并处理 Cloudflare、邮箱验证和 ToS；故障面与运维成本高于插件。
- **用户脚本（userscript）作为正式产品**：适合 Spike，但缺少权限模型、side panel、可撤销配对和商店分发。
- **等待 HUB 官方 API**：当前没有公开 API；插件保留 adapter seam，官方 API 出现后可替换传输层。

## Related

- [`../specs/hub-companion/PRD.md`](../specs/hub-companion/PRD.md)
- [`../specs/hub-companion/SPEC.md`](../specs/hub-companion/SPEC.md)
- [`../specs/hub-companion/DESIGN.md`](../specs/hub-companion/DESIGN.md)
