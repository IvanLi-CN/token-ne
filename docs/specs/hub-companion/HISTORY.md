# HUB Companion 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 本主题新增一个可选的浏览器伴生客户端，默认 userscript、可选 MV3，不改变 token-ne 的核心数据面、控制面协议、上游模型语义或价格语义。
- 未安装脚本时，部署 MUST 保持现有行为；手动粘贴 HUB LLM Key 创建上游的路径继续可用。
- 脚本与 token-ne 之间使用管理员在系统模块创建的 scoped **System API Key**，不复用管理员 Cookie；HUB session token 不进入 token-ne。
- 新增的 `upstreams.source` 与 `system_api_keys` 是增量数据，不影响既有上游与下游 Key。

## Replacements / Background

- HUB 是 AxonHub v0.9.32 的定制部署；市场检索和完整 Key 生命周期只对用户 JWT 开放。
- HUB 的 `/openapi/v1/graphql` 只支持 service-account Key 创建 LLM Key，不能检索市场、固定 profile 或管理生命周期；因此不采用“服务端 service-account 直连”作为完整方案。
- 服务端保存 HUB 邮箱、密码或长期 JWT 会把第三方账号风险带入 token-ne，因此被否决。
- 选择浏览器伴生客户端，是为了让 HUB 会话留在浏览器、让 token-ne 只接收创建或导入的 LLM Key，并把市场与 Key 管理留在用户可见的会话中。
- 现有第三方用户脚本（userscript）显示 HUB 市场接口可以由页面会话调用，但分页、字段和权限仍待真实账号验证；HUB Companion 在其上增加 System API Key、状态机、可撤销凭据和注入式面板，并以 userscript 作为首发形态。
- 配对码 + 安装绑定的早期方案已废弃：它增加一次性 exchange、安装 ID 和额外状态，却不改善单管理员模型的安全边界；发布版改为管理员在系统模块直接创建 scoped System API Key。
- 独立 `hub_links` 映射已废弃：脚本直接调用 `/api/upstreams`，上游 `source` 记录 HUB Key/listing 元数据；删除上游不再维护 orphaned 映射，未关联 Key 由脚本比较列表得出。
- 部署者没有 Chrome Web Store 开发者账号，商店分发不作为首发前提；MV3 扩展保留为需要 side panel、商店或更强隔离时的可选打包。

## Related Changes

- None. Record PR, commit, review, and compatibility references here; do not add task history to `SPEC.md`.

## References

- `./PRD.md`
- `./SPEC.md`
- `./DESIGN.md`
- `./IMPLEMENTATION.md`
