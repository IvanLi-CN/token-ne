# 规格（Spec）总览

本目录是 topic-level specification catalog：每个 spec 对应一个稳定主题、能力、接口或约束的长期契约，不是单次任务的进度卡片。

每个新 spec 目录默认包含：

- `SPEC.md`：当前有效规范 / 主题契约；`## Related ADRs` 列出当前关联 ADR，或写 `None`
- `IMPLEMENTATION.md`：实现覆盖、当前状态、剩余缺口与 rollout 事实
- `HISTORY.md`：主题局部生命周期、替换、兼容性与必要背景；不复制 ADR 的完整取舍理由

## 新建 Spec

1. 选择唯一、稳定的 kebab-case topic slug。
2. 新建 `docs/specs/<topic>/`。
3. 创建 `SPEC.md`、`IMPLEMENTATION.md` 与 `HISTORY.md`。
   - `SPEC.md` 的 `## Related ADRs` 按路径升序列出当前关联 ADR 的 Markdown 链接；无关联时写 `None`。
4. 在下方 Index 表尾追加一行，默认 `Lifecycle=active`、`Successor=-`。

新 spec 不使用 ID。历史 `docs/specs/<legacy-id>-<topic>/` 与 `docs/plan/**/PLAN.md` 仅保留读取兼容，规范化由 `$docs-migrate MODE=specs-hygiene` 在确认后完成。

## Lifecycle

- `active`：当前主题 spec 是有效真相源。
- `superseded`：已被 `Successor` 指向的 topic spec 取代。
- `archived`：仅保留历史参考，不再作为当前规范输入。

`Implementation` 只放轻量摘要；详细状态、rollout 与剩余缺口必须写入同目录 `IMPLEMENTATION.md`。

## Index

|Topic|Lifecycle|Implementation|Spec|Successor|Notes|
|---|---|---|---|---|---|
|product-version-release|active|已实现；latest 通道已纳入|`product-version-release/SPEC.md`|-|target-only 手动发布、统一版本、不可变身份与可变部署通道|
|oidc-admin-login|active|已实现，待实机 Authelia 验证；视觉证据已落盘|`oidc-admin-login/SPEC.md`|-|Authelia 管理面 OIDC、本地登录 break-glass、30 天会话|
|model-upstream-management|active|已实现；一个上游模型可服务多个系统模型，分组绑定编辑器和 `upstream_multi_binding` 能力已落地|`model-upstream-management/SPEC.md`|-|上游模型发现、显式绑定、Glob 路由、白名单/黑名单和价格同步；其中按模型持有价格档案（含上游覆盖）的条款由 price-ledger-binding 取代（价格台账共享与绑定亦见该主题）|
|web-demo|active|已实现 mock 运行时、独立站点构建与 Inspector；静态托管与 Playwright 配置仍缺|`web-demo/SPEC.md`|-|正式 App/路由的 mock-only 运行时、独立站点构建与 Inspector|
|egress-proxy|active|已实现控制面、core、Xray 对账、用量归属、订阅扩展与代理池绑定；真实 XP/Xray/Compose 端到端验证待部署环境|`egress-proxy/SPEC.md`|-|Xray 单例出站转换、出站代理对账、核心能力门禁；订阅扩展见 proxy-subscription；池语义见 egress-proxy-pool|
|feature-switches|active|已实现类型化控件、实验性生命周期与生图门禁迁移；真实 PostgreSQL 迁移验证与实验性分区截图待补|`feature-switches/SPEC.md`|-|功能配置中心、功能生命周期、类型化控件、生图门禁与开发阶段开关删除|
|usage-analytics|active|已实现迁移、成本去减法、历史导入与分析页（现 `/stats`；目标 `/live/analytics` 历史范围待 navigation-ia）；真实数据库回填待验证|`usage-analytics/SPEC.md`|-|token 维度独立存储、成本去减法、参考项目历史迁移与分析页历史范围|
|proxy-subscription|active|已实现控制面、三种格式导入、订阅刷新、全局计划任务与 UI；真实 XP/Xray/Compose 端到端验证待部署环境|`proxy-subscription/SPEC.md`|-|XP 三种格式导入、订阅计划刷新、延迟端口分配、XHTTP/XMUX 与系统 → 代理|
|realtime-dashboard|active|既有实时通道/面板、亲和快照、会话/上游详情页与 scoped 记录已实现；2026-12-21 规范扩展（窗口选择器、会话/上游/模型 rollup、卡片调用记录、实时记录原地更新）待实现；响应头级 referrer 与原始 key 日志脱敏、在途亲和字段、`affinity_previous_upstream_id`、路由决策/出站代理/实例列表窗口化亦待补|`realtime-dashboard/SPEC.md`|-|单 SSE 通道、core 活跃快照、工作集、完整实时面板、时效与降级边界；统一统计窗口与调用记录|
|image-generation|active|核心、控制面与 Web 已实现；`00022` 迁移与 e2e 已通过 CI，`00031` 迁移待验证；`images.generate` 门禁已实现，真实上游生图待实机验证；生图未计费重试与上游级尝试预算已实现（`00045`）|`image-generation/SPEC.md`|-|OpenAI Images API 与 Responses image tool、图像 token 维度与价格列、生图功能门禁、上游级生图尝试预算|
|hub-companion|active|已实现控制面、Web 与 userscript；真实 HUB Spike 待验证|`hub-companion/SPEC.md`|-|可选 userscript 浏览器伴生客户端：HUB 市场检索、Key 生命周期、上游快捷创建；System API Key 与上游 source|
|http-compression|active|core、控制面与 Web 已实现；DB 集成测试待 CI|`http-compression/SPEC.md`|-|按上游请求压缩、上游响应解码、上下游字节与算法观测|
|protocol-conversion|active|核心、控制面与 Web 已实现；实机验证待办|`protocol-conversion/SPEC.md`|-|OpenAI Responses 与 Chat Completions 双向转换、候选分组、工具结果媒体外提与用量归因|
|conversation-affinity|active|亲和链路、Live 多 chip、详情页深链、scoped 记录与上游亲和统计已实现；响应头级 `Referrer-Policy` 与访问日志脱敏、部署后的多 core 收敛待补|`conversation-affinity/SPEC.md`|-|控制面持久化绑定、core 缓存、两级亲和、确定性排序与 Live 单会话人工控制|
|price-timeline|active|控制面与 Web 已实现，core 无需变更；重算按 job 级游标|`price-timeline/SPEC.md`|-|每个价格台账作用域（全局与上游覆盖）的价格区段时间轴、事件时点计价与异步历史费用重算；per-model 档案键、报价目标、锁粒度与价格编辑入口由 price-ledger-binding 取代；时间轴版本与重算执行机制沿用|
|core-usage-pipeline|active|未开始；需求契约已落|`core-usage-pipeline/SPEC.md`|-|记账挂载先于流量、配置拉取兜底、`spool.attached` 可观测性与启动时序|
|cores-management|active|已实现；本地验证通过，视觉证据待确认|`cores-management/SPEC.md`|-|Cores 管理页信息架构、版本/实例合并列表、部署摘要与详情页|
|archive-and-retention|active|已实现：价格历史 guard、upstream/models/keys 归档、egress/subscriptions/routes 退役归档、bindings/admin 生命周期与显式保留期|`archive-and-retention/SPEC.md`|-|Archive/Retire/Purge 语义、上游回收站、live 过滤、不可变价格历史与运维保留|
|model-attribution-correction|active|已实现；本地检查通过，PostgreSQL 集成测试待 CI|`model-attribution-correction/SPEC.md`|-|历史用量记录的系统模型归属更正、单表 JSONB 审计与整批撤销|
|request-detail|active|已实现；布局契约由 Playwright 验证，核心字节修复待部署|`request-detail/SPEC.md`|-|请求详情深链、上游错误 code/type/message 持久化与抽屉展示|
|price-ledger-binding|active|已实现核心范围；服务端真实 PostgreSQL 全量测试通过，待 CI 与实机验证|`price-ledger-binding/SPEC.md`|-|共享价格台账、模型多对一绑定、按作用域价格源映射与模型编辑页内联新建|
|price-snapshots|active|已实现；本地验证通过，视觉证据待补|`price-snapshots/SPEC.md`|-|固定远程源价格快照、最近 3 版保留、定时抓取、站内提醒与手动批准|
|record-table-columns|active|已实现；本地检查通过，视觉证据已确认|`record-table-columns/SPEC.md`|-|记录表共享列注册表、浏览器侧列偏好、列表载荷补齐 token 维度与错误字段|
|upstream-provider-presets|active|控制面、core 与 Web 已实现；本地测试通过，真实 PostgreSQL 与视觉证据待验证|`upstream-provider-presets/SPEC.md`|-|厂商预设目录、编辑器自动填充与替换、网关侧请求覆盖、端点路径、会话头派生与能力门禁|
|route-trace|active|主链路已实现；全量验证与真实 PostgreSQL 迁移验证待补|`route-trace/SPEC.md`|-|逐尝试事实、决策快照、转发前拒绝与请求/会话/上游轨迹；终态记账不变|
|navigation-ia|active|Web 已实现；本地测试与构建通过，视觉证据待补|`navigation-ia/SPEC.md`|-|一级导航收敛为 7 项、实时视图提升、总览/记录/分析合并、上游实时/列表/模型展示形式、系统 → 访问密钥|
|upstream-tier-board|active|已实现；CI 通过，视觉证据已确认|`upstream-tier-board/SPEC.md`|-|档位下移到绑定（上游 × 系统模型），上游档位为缺省；上游界面新增“模型”档位看板与窄写入接口|
|usage-rollup|active|既有小时汇总、延迟直方图、断点续跑、迟到小时重算、可配置汇总保留、汇总读面与思考等级统计区已实现；2026-12-21 新增会话/上游/模型小时汇总与直方图（REQ-ROLLUP-006）待实现；长区间保留期外自动切汇总已验证，PostgreSQL 19 全量通过|`usage-rollup/SPEC.md`|-|网关小时汇总、思考等级维度、幂等重算、清理前保护与长期查询；会话/上游/模型维度|
|egress-proxy-pool|active|已实现迁移、控制面、快照门禁、core 选路与冷却、Web 表单与 demo；真实 XP/Xray/Compose 端到端验证待部署环境|`egress-proxy-pool/SPEC.md`|-|上游绑定出站代理池、`sticky`/`lru`/`load_balance` 成员选择、代理侧失败计数与冷却|
|record-filters|active|已实现；Web 共享筛选栏与 URL 状态、服务端请求/话题参数扩展，本地检查通过|`record-filters/SPEC.md`|-|实时/历史共享筛选条件、结果分类与 HTTP 状态拆分、即时生效与在途过滤|
|conversation-persistence|active|已实现核心链路（迁移、摄入计数、报告/列表/详情 API、`live.sessions`、Web、OMP 插件）；真实 PostgreSQL 与实机 OMP 会话验证待完成|`conversation-persistence/SPEC.md`|-|会话持久化实体、网关增量计数、可选 OMP 插件元数据上报、`live.sessions` 持久列表与详情；取代 realtime-dashboard/navigation-ia 的「只在工作集」条款|
