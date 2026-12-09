# Upstream provider presets are data, not per-provider code

上游接入需要吸收各厂商的 Base URL、端点路径、认证、会话头和参数差异。参考项目里，sub2api 与 CLIProxyAPI 用平台 / Provider Group 配置，AxonHub 为每个厂商维护 outbound transformer。token-ne 决定把厂商预设放在控制面，作为带稳定 id 和版本的数据；上游编辑器用预设填充具体字段，保存后上游只持有具体值，`provider_preset` 只是可空元数据。core 只执行通用的兼容覆盖：端点路径、请求头、请求体默认值、声明式重写操作、变换选项和会话头派生。

约束：下游客户端只发标准 OpenAI 请求；不得要求客户端新增 header、UA、session ID 或参数。需要会话头的上游由 core 从现有亲和键派生，缺键时生成请求级 UUID。新的覆盖种类必须由 core capability 声明，控制面不得把旧 core 不支持的字段发布出去。

## Alternatives rejected

- 为每个厂商写一份 core transformer：表达力强，但每次接入都改 core，滚动升级和测试面不可控；AxonHub 的规模不适合 token-ne 当前的维护边界。
- 预设只放在 Web 静态常量：实现最快，但没有版本、审计和统一校验，修正预设必须发前端。
- 要求下游客户端发送厂商专用 header、UA 或 session ID：把兼容性推给客户端，违反“网关抹平兼容性”的产品约束。

## Consequences

- 新增或修正厂商只需要更新预设目录，不需要发布 core 或 Web；但新增覆盖种类仍需要 core 能力。
- 声明式重写有表达上限；无法表达且确实需要的厂商语义必须新增通用能力，不能退化成 per-provider 分支。
- 预设更新不回溯修改已保存上游；管理员必须显式重新应用或使用“替换为预设”。
- 审计记录预设 id、目录版本和变更的兼容键，不记录 header/body 值。
- 旧 core 继续服务不含新字段的上游；带新字段的保存返回 `409 core_feature_unavailable`，直到所有可能接收该上游流量的 core 都具备能力。
