# Upstream egress policy is a runtime system setting

上游接入需要支持 LAN 网关和自建 OpenAI 兼容服务，这些目标通常只提供 `http://`，或解析到 RFC1918、loopback、IPv6 ULA 地址。原来的 `ALLOW_PRIVATE_UPSTREAMS` 是部署级环境变量：修改后必须重建所有 core 才生效，和代理订阅抓取共用一个开关，而且无法在管理面审计单次放宽。管理员需要的是可持久化、可审计、立即生效的 **Upstream egress policy**。

## Decision

- 新增系统设置 `allow_insecure_upstreams`，优先级为数据库 > 环境变量 `ALLOW_PRIVATE_UPSTREAMS` > 默认 `false`；Web 显示生效来源。
- 设置只作用于模型上游（保存、目录同步、连通性测试、core 转发），代理订阅抓取继续由部署环境变量控制。
- **Relaxed upstream egress** 允许 `http`、RFC1918、loopback 与 IPv6 ULA，但仍拒绝 link-local、云元数据主机名、CGNAT、unspecified、multicast 与广播地址。
- 策略作为可选的 `upstream_egress` 对象随签名快照下发。只有管理员保存了覆盖值时才携带该字段；没有覆盖值的部署保持原有快照形状，core 继续使用部署环境变量。
- core 新增能力 `upstream_insecure_egress`。保存覆盖值要求所有 serving core 声明该能力，否则返回 `409 core_feature_unavailable`；带策略字段的快照不会发布给未声明的 core。
- 关闭放宽策略时，如果仍有未归档上游使用 `http` 或非公网地址，返回 `409 insecure_upstreams_present` 并列出冲突上游。管理员必须先修改地址或归档。
- `DELETE /api/settings/upstream-egress` 删除数据库覆盖值并回退到部署默认值；它不要求 core 声明新能力，因为字段缺失对所有 core 都可表达。
- HTTP 明文传输 API Key 是显式接受的残余风险：Web 编辑器显示告警，文档说明链路观察者可读取凭据与请求内容。

## Alternatives rejected

- 继续只使用部署环境变量：修改需要重建 core，无法即时生效，也不能把代理订阅抓取与模型上游分开。
- 每个上游单独勾选“允许非安全地址”：状态组合更多，和现有全局开关语义不一致，也没有对应的产品需求。
- 放宽时完全跳过地址检查：会把 link-local 云元数据和 CGNAT 元数据地址一起暴露，SSRF 提权面没有理由扩大。
- 只在控制面校验、core 继续按环境变量判断：core 会拒绝携带 `http` 上游的快照，而且逐请求 DNS 复核会失去一致策略。

## Consequences

- `ALLOW_PRIVATE_UPSTREAMS=true` 现在映射到 **Relaxed upstream egress**，仍拒绝 link-local、云元数据与 CGNAT；使用这些目标的现有部署必须在升级前改地址，否则快照会以 `upstreams.base_url` 被拒绝。这是有意的安全收窄，不是行为保持。
- 管理员首次保存系统设置后，整个 serving fleet 必须具备新能力。保存过覆盖值的部署在回滚到未声明该能力的 core 前，必须先 `DELETE /api/settings/upstream-egress` 删除覆盖值；否则控制面会拒绝为旧 core 发布快照。若回退为严格策略且仍有 `http` 或非公网上游，`DELETE` 本身返回 `409 insecure_upstreams_present`，必须先把这些上游改为 HTTPS 公网地址或归档（或把 `ALLOW_PRIVATE_UPSTREAMS` 设为 `true`）才能完成回滚。
- 快照形状只在存在覆盖值时变化；旧 core 不会被发布带策略字段的快照，仍按部署环境变量运行，直到管理员保存覆盖值。
- 关闭放宽策略的冲突检查覆盖所有未归档上游（包括 `disabled` 和 `blocked`），因为它们仍进入快照；绑定出站代理的上游只能检查 scheme 与字面地址，远端解析不可见。
- 新增设置写入写审计 `settings.upstream_egress.update`，reset 写 `settings.upstream_egress.reset`；上游目录同步与连通性测试读取同一生效策略。
