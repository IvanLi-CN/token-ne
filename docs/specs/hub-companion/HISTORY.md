# HUB Companion 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 本主题新增一个可选的浏览器伴生插件，不改变 token-ne 的核心数据面、控制面协议、上游模型语义或价格语义。
- 未安装插件时，部署 MUST 保持现有行为；手动粘贴 HUB Key 创建上游的路径继续可用。
- 插件与 token-ne 之间使用独立 scoped Bearer token，不复用管理员 Cookie；HUB JWT 不进入 token-ne。
- 新增的 `hub_links`、`extension_tokens` 与 `extension_pairing_codes` 是增量数据，不影响既有上游与下游 Key。

## Replacements / Background

- HUB 是 AxonHub v0.9.32 的定制部署；市场检索和完整 Key 生命周期只对用户 JWT 开放。
- HUB 的 `/openapi/v1/graphql` 只支持 service-account Key 创建 LLM Key，不能检索市场、固定 profile 或管理生命周期；因此不采用“服务端 service-account 直连”作为完整方案。
- 服务端保存 HUB 邮箱、密码或长期 JWT 会把第三方账号风险带入 token-ne，因此被否决。
- 选择浏览器插件，是为了让 HUB 会话留在浏览器、让 token-ne 只接收新建的 LLM Key，并把市场与 Key 管理留在用户可见的会话中。
- 现有第三方用户脚本（userscript）已经证明 HUB 市场接口可以被页面会话调用；插件在其上增加权限模型、配对、side panel、状态机和可撤销凭据，而不是把用户脚本当正式产品。

## Related Changes

- None. Record PR, commit, review, and compatibility references here; do not add task history to `SPEC.md`.

## References

- `./PRD.md`
- `./SPEC.md`
- `./DESIGN.md`
- `./IMPLEMENTATION.md`
