# API 契约说明

机器可读契约是根目录 [`openapi.yaml`](../openapi.yaml)。模型目录、承接策略、名称路由、上游价格覆盖、报价同步、出站代理和代理订阅属于当前管理 API 契约。管理 API 不再按开发阶段切换响应形状；新增字段的必填条件见字段说明与下文。

## 下游接口

- `POST /v1/chat/completions`
- `POST /v1/responses`
- `POST /v1/embeddings`
- `GET /v1/models`
- `GET /v1/models/{model}`
- `POST /v1/images/generations`
- `POST /v1/images/edits`

`/v1/models` 严格使用 OpenAI `ListModelsResponse`：`object="list"` + `Model` 数组；`Model` 必填 `id`、`object="model"`、`created`、`owned_by`，可选 `shutdown_date`。`created` 取模型 `created_at` 的 Unix 秒，`owned_by` 固定为 `token-ne`。

只返回 Key 允许、全局启用且至少有一个候选的全局 Model。候选要求上游和绑定均启用，第二期还需通过承接策略。空结果返回 `200` 和空 `data`。`shutdown_date` 第一期仅作公告元数据。

`/v1/models/{model}` 返回同一个 `Model` 字段集合；不可见模型返回 `404`。两个模型接口都不访问上游。

Chat、Responses 和 Embeddings 只解释 `model`、`stream`、`stream_options`；其他字段按原语义透传。错误形状和状态码见 [`errors.md`](./errors.md)。

生图端点复用同一套模型解析、Key 权限和上游绑定。`/v1/images/generations` 接收 `application/json`；`/v1/images/edits` 接收 `multipart/form-data` 或 `application/json`，只改写唯一的 `model`，图片、mask、markup 及其文件名按字节或原值透传。两者都支持 `stream=true` 的 SSE；`/v1/images/variations` 返回 `410`。生图端点在同一候选内只重试未计费失败（未收到上游响应头时的连接/DNS/TLS 失败，或上游以快照可重试状态集合 `retry.retry_statuses` 中的状态码拒绝，默认 `408`/`429`/`500`/`502`/`503`/`504`），次数由上游级 `image_max_attempts`（1–10，默认 1）限制，并使用独立配置的请求体上限、首字节超时、空闲超时、非流式检查上限和 SSE 事件上限。「未计费」是按失败类别作出的假设，上游是否已经扣费不可观测。详细语义见 [`prd.md#fr-29-生图能力`](./prd.md#fr-29-生图能力)。

### 浏览器跨域（CORS）

`/v1` 与 `/v1/*` 支持浏览器 BYOK 客户端跨域调用。下游认证只接受 `Authorization: Bearer`，不读取 Cookie，因此 CORS 固定使用 `Access-Control-Allow-Origin: *`，不启用 credentials：

- `OPTIONS` 预检在认证前返回 `204`；`Access-Control-Allow-Methods` 为 `GET, POST, OPTIONS`，`Access-Control-Allow-Headers` 回显浏览器请求的头（没有请求头时至少允许 `authorization, content-type`），预检结果缓存 600 秒。
- 普通响应，包括 `401`、`403`、`429` 等错误，同样带 `Access-Control-Allow-Origin: *`；`Access-Control-Expose-Headers` 暴露 `x-request-id`、`Retry-After` 和 `x-token-ne-*` 诊断头。
- 不校验 `Origin` 白名单：下游 Key 是唯一凭证，允许任意网页携带自己的 Key 调用；管理 API `/api/*` 与内部 `/internal/*` 不开放跨域，管理员会话和同源写校验保持不变。

## 公开项目指标

- `GET /api/public/metrics/v1/token-ne` 是唯一匿名指标端点,返回固定字段 allowlist,不返回请求级事实、错误、Key/账户/upstream 标识或凭据;成功结果由 CDN 按 `max-age=15, s-maxage=30` 短缓存,所有响应都带 `Vary: Origin`。浏览器 CORS 只允许 `PUBLIC_METRICS_CORS_ORIGINS`(逗号分隔,默认 `https://ivanli.cc`)列出的 origin 对该只读端点发起 GET,未列出的 origin 收到 `403`;预检只允许 `GET` 和 `Accept`、`Content-Type`、`X-Request-Id`;其他管理 API 仍保持同源与认证策略。
- `tokensPerMinute` 是 `usage_events` 中网关事件 `total_tokens` 在每个采样时间前 60 秒内的合计,按请求结束时刻 `occurred_at` 落桶,每 5 分钟采样一次,共 12 点且每点都有数值。终态事件每条只计一次,不按上游 attempts 重复计数;与用量总览一致,未记录 `total_tokens` 的事件不计入合计而不是按未知失败。
- `parallelCalls` 查询当前运行及排水 core 的有界实时快照,计数为已观察到在下游请求记录加 core 报告的 overflow(被截断的在途记录),不按终态行或上游重试推算。它是即时仪表而非采样序列:趋势的前 11 点为 `null`,仅最后一点携带当前值;任何服务中 core 缺少 30 秒内心跳或未声明实时快照能力、快照过期或 peer 调用失败时,整个端点返回无缓存 `503`。
- `todayTokens` 和 90 天活动按固定无夏令时的 `Etc/GMT-8` 日历统计,该公开日历独立于可配置的业务时区;今日序列从本地午夜至次日午夜共 25 点,每点为从午夜累计到该小时的合计,未来点为 `null`。今日序列只使用网关 `source='gateway'` 事件;未记录 `total_tokens` 的事件不计入合计。
- 日活动按来源统一分界取数:分界以下读 `usage_rollup_hourly`(覆盖全部来源,含导入历史),分界及以上读原始事件(全部来源);同一小时只从一侧计数。完整结束且至少有一个小时覆盖的日期返回合计;留存范围内没有计入 token 小时的完整日期为 `0`,留存范围外没有任何小时或尚未结束的日期为 `null`;状态按已知完整日期数量返回 `available`、`partial` 或 `unavailable`。

## 管理 API

管理 API 默认使用会话 Cookie，Cookie 写请求校验 `Origin` 与 `Sec-Fetch-Site`。系统模块提供 scoped `System API Key`：脚本或自动化以 Bearer 直接调用指定的管理端点，Bearer 请求跳过同源校验；系统 API Key 管理端点仍只接受管理员会话 Cookie。路径和操作：

- `/api/auth/*`：本地登录、OIDC 登录与绑定、退出、强制下线、当前管理员和公开登录能力。
- `/api/settings/auth`：管理员认证设置；`PUT` 使用 `revision` 前置条件，client secret 只写不读。OIDC 配置首次保存后以数据库为准，环境变量仅在该部署从未保存时生效。
- `/api/version`：公开的 API 运行时版本、commit 和构建时间；不承载产品功能状态。Web 页脚消费版本值。
- `/api/features`：认证后读取已注册产品功能及有效状态、来源与 revision；`PUT /api/features/{key}` 接收 `enabled` 和 `expected_revision`，冲突返回 `409`，未知 key 返回 `404`，写审计。`prices.sync` 关闭时，价格源目录、报价批次和应用端点返回 `403 feature_disabled`。
- `/api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}`：GET 读取单会话亲和绑定；`/requests` GET 返回该会话的请求记录；`/fallback` 的 PUT/DELETE 绑定或清除会话级 fallback；`/reset` POST 完整 reset。路径段按数据面同一规则归一化（去首尾空白、截断到 256 字符），空值或含 NUL 返回 `422`；`downstream_key_id` 不存在返回 `404`，无 epoch 行返回 `epoch=0` 的空快照，因此详情页可由亲和键直接深链。目标只能来自现有上游选择器。`routing.conversation_affinity` 关闭时 GET 仍可只读，写操作返回 `403 feature_disabled`。
- `GET /api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}/requests` 返回该会话的请求记录 `{records, next_cursor}`，按 `occurred_at`、`event_id` 双降序。`cursor` 是不透明游标并同时编码两者，因此同一 `occurred_at` 内的分页既不丢行也不重复行；`limit` 缺省 50、超过 100 按 100 返回，游标非法返回 `422`。只有 `downstream_key_id` 不存在返回 `404`；键存在但没有记录时返回 `200` 和空 `records`（`next_cursor` 为 `null`）。行形状与 `GET /api/requests` 一致，不含请求或响应正文。
- `/api/models`：系统模型；`model_id` 是公开名，实体包含启用、计费和 `shutdown_date`，不含任何上游命名或映射字段。
- `/api/model-routes`：模型名称路由规则；每条规则归属一个作用域（全局，或某个上游）并带作用域内顺序，规则解析到系统模型，支持精确和 Glob。另提供 `/api/model-routes/reorder` 一次性提交某作用域的新顺序。
- `/api/upstreams`：上游；`PUT` 原子替换该上游的 `models` 绑定集合。上游接受可选 `wire_protocol`（`openai_chat_completions` 或 `openai_responses`）；`null` 或缺失表示沿用下游端点协议。只要仍有未声明 `protocol_conversion` 的服务中 core，写入非空值返回 `409 core_feature_unavailable`。上游还接受 `image_max_attempts`（生图尝试预算，1–10，默认 1，只影响图像端点；`PUT` 不保留旧值，省略或为 `null` 返回 `422 validation_failed`）；只要仍有未声明 `image_attempt_budget` 的服务中 core，写入大于 1 的值返回 `409 core_feature_unavailable`。另有 `POST /api/upstreams/models/fetch`：按请求里的 `base_url`、`auth_style`、可选 `api_key` 与可选 `upstream_id` 读取上游 `GET /v1/models`，返回 `{"data": ["模型名"]}`，不写库、不写审计、不回显密钥；未保存的新上游也能先取到候选。密钥只写不读，编辑态表单因此拿不到已保存的密钥：`api_key` 为空时传 `upstream_id` 即复用该上游已保存的密钥、超时和出站代理绑定；传了 `api_key` 则以它为准。密钥只在保存时的 scheme/host/port 上复用，`base_url` 指向其他源且未重输密钥时返回 `422`，不把一家上游的密钥发给另一家。校验与保存上游相同（含私网限制），未知 `upstream_id` 返回 `404`，上游不可达或应答不合法返回 `502`，可重试。
- `/api/upstream-providers`：版本化的上游厂商预设目录；`GET` 返回 `{version,data}`。上游写入接受可空 `provider_preset` 与可选 `compatibility`（`endpoint_paths`、`request_headers`、`body_defaults`、`rewrite_ops`、`transform_options`、`session_header`）；`provider_preset` 仅管理面元数据，core 忽略。`compatibility` 在保存时按字段校验（`session_header.hash` 必填，非可空字段的显式 `null` 返回 422），并按使用到的字段要求所有服务中 core 分别声明 `upstream_endpoint_paths`、`upstream_request_headers`、`upstream_body_defaults`、`upstream_rewrite_ops`、`upstream_session_header`；缺少能力返回 `409 core_feature_unavailable`。`provider_preset` 新建或改绑时必须存在于目录，已有未知 id 在未改变时允许保留。
- `/api/upstreams/{id}/models/*` 提供目录查询、同步和绑定。
- `/api/upstreams/models/fetch` 与 `/api/upstreams/{id}/models/sync` 跳过上游 `GET /v1/models` 返回的空或重复模型 ID；传输错误、非 2xx、malformed JSON 或全部条目均不可用时仍整体失败，避免坏 provider 伪造 stale 目录。
- `/api/upstreams/{id}/model-policy`：该上游针对系统模型的默认动作、白名单和黑名单。
- 上游 `source`：创建来源字段，记录 `manual`、`hub_companion` 或 `system_api_key`，HUB 路径携带 Key/listing/project 元数据；创建后不可修改，`GET /api/upstreams` 支持按 `source` 过滤。
- `/api/prices`、`/api/price-sources` 和 `/api/price-sync-runs` 提供上游价格覆盖查询、受控价格源和报价批次管理。
- `/api/downstream-keys`：下游 Key；明文只在创建和轮换响应出现一次。
- `/api/cores`：核心版本、实例、部署、权重、排水、prune 和 spool 状态。部署记录在 `weight_history` 中返回每个阶段实际应用的实例权重（`[{at, weights}]`）；旧记录可能缺失该字段。`GET /api/cores/traffic?minutes=15&interval=5` 从既有 `usage_events` 按完成时间返回各 `core_version` 的完成请求数时间桶；长请求在完成时才落桶，不新增高频持久化采样。第二期在 `POST /api/cores/prune` 增加可选 `force`：只删除容器并保留状态目录。
- `/api/egress-proxies`：出站代理；创建、编辑、启用、停用、测试和退役；永久删除使用 `POST /api/egress-proxies/{id}/purge`。出站代理可以是手工创建或由订阅导入；手工出站代理按协议、服务器、端口、传输/TLS 与凭据的规范化身份去重，重复创建返回 `409 egress_profile_duplicate`；凭据创建和更新时接收一次明文，之后只写不读。
- `/api/proxy-subscriptions`：代理订阅；列表/详情返回保留域名与端口的脱敏 URL，完整 URL 通过显式回显端点读取，按业务时区 cron 抓取并刷新来源为 `subscription` 的出站代理；`DELETE` 表示退役，永久删除使用 `POST /api/proxy-subscriptions/{id}/purge`。
- `/api/proxy-imports`：手工粘贴的 Raw/Base64/Clash 批量导入；预览不写库，提交允许部分成功。
- `/api/overview`、`/api/usage/*`、`/api/requests/*`：用量与请求查询；`/api/usage/sources` 列出已上报用量的来源及时间覆盖。
- `/api/events`：认证 SSE 通道；按 topic 下发 snapshot、replay 与 live，见下文“实时接口”。
- `/api/audit`：审计查询。
- `/api/data-plane-settings`：数据面开关与默认值；包含 `stream_usage_injection`（默认 `true`）、请求压缩默认值与亲和档位移交阈值 `affinity_last_resort_max_context_tokens`（默认 100000）与 `affinity_standard_max_context_tokens`（默认 50000）。修改写入 `system_state` 并记录审计，下一轮配置快照生效；阈值仅作用于自动精确绑定。
- `/api/system-api-keys`：系统 API Key；管理员会话创建、列出和撤销，明文只在创建响应出现一次，服务端只保存 SHA-256 哈希。
- `GET /hub-companion.user.js`：公开的 HUB Companion userscript；按实例 `PUBLIC_ORIGIN`、运行版本和自身 URL 动态生成 `@connect`、`@version`、`@updateURL`，供脚本管理器在线安装。
- 不提供把目录项直接暴露为下游模型的隐式 API，也不提供任意 URL 价格源。模型是全局实体；上游绑定、目录、路由和价格档案分别拥有独立边界。

## 系统 API Key 与上游来源

- `GET/POST /api/system-api-keys`：管理员会话列出或创建 scoped System API Key；`DELETE /api/system-api-keys/{key_id}` 撤销。创建响应包含一次 `key` 明文，列表和后续响应不回显。
- scopes 最小集合：`upstreams:write`、`upstreams:read`、`models:fetch`；不得授予设置、认证、用户管理、核心控制或下游 Key 权限。
- 上游 `source` 是创建时确定的 JSON 对象，`type` 取 `manual`、`hub_companion` 或 `system_api_key`；服务端根据认证路径与 HUB 元数据派生并覆盖 `type`，客户端值仅作为 HUB 提示；非法值或 `hub_companion` 缺少 `hub_key_id`/`hub_key_name` 时返回 `422`。HUB 路径携带 `hub_key_id`、`hub_key_name`、`hub_project_id`、`hub_listing_id`、`hub_channel_ids`、`hub_model_ids`、`imported`；`hub_key_id` 在有效上游中唯一，一个 HUB LLM Key 最多对应一个 Managed upstream。
- `POST /api/upstreams`、`GET /api/upstreams` 和 `POST /api/upstreams/models/fetch` 接受管理员 Cookie 或具有相应 scope 的 System API Key；Bearer 请求跳过同源校验。Bearer 写请求仍要求 JSON 内容类型；`POST /api/upstreams` 写入审计（actor 为 `system_api_key:<key_id>`），模型发现不写审计；当前管理 API 未内置限流。
- Bearer 审计主体为 `system_api_key:<key_id>`，绑定管理员 ID 写入审计 payload；服务端用已认证 Key 覆盖 `source.system_api_key_id`/`source.system_api_key_name`，并合并 HUB Key/listing 元数据。
- 不提供配对码、token 兑换或 `/api/integrations/hub/*` 端点；System API Key 直接在 `系统 → 系统 API Key` 创建和撤销。HUB 市场、Key 创建/profile 固定和 HUB 账号凭据仍只在 userscript 中处理。

## 模型与上游绑定

- `Model.model_id` 全局唯一，不绑定上游。
- 上游绑定 `upstream_models` 决定候选。每条绑定是 `(upstream_id, upstream_model_id, model_id)`，`upstream_model_id` 原样发往上游；同一上游内 `model_id` 唯一，`upstream_model_id` 可被多条绑定复用。
- 上游模型目录只保存上游最近一次成功发现结果；同步失败保留旧快照，stale 项不自动删除或停用绑定。
- 目录项必须通过显式导入或绑定才会产生 Model 或能力关系；新建的 Model 和新建绑定默认不接流量，`bind_existing` 不改变已有绑定的上游模型 ID 与启用状态。
- 模型名称先按 `upstream_id` 升序逐个尝试上游作用域的规则顺序，全部未命中再按全局作用域顺序尝试，最后按系统模型 ID 兜底；第一条命中即生效，仍无则返回 `404`。系统模型 ID 不短路路由。Key 权限在请求名本身或解析后的系统 `model_id` 任一被允许时通过；`/v1/models` 只列出 Key 明确允许、自身 ID 能解析到已启用系统模型且该解析结果存在可路由候选的模型。
- 路由规则只能指向系统模型，不能直接指向裸上游模型名。
- 上游策略按全局 Model ID 使用完整字符串 Glob；deny 命中优先于 allow，未命中时使用 `default_action`，策略不创建绑定。
- 有效名称：绑定的 `upstream_model_id`（必填），这是唯一的命名转换层；系统模型上不存在第二层映射。
- 候选必须同时满足 `upstream.tier` 可路由（`primary`/`standard`/`last_resort`）、`upstream_models.enabled`、路由上游限制（如果有）和上游策略。候选先按兜底分组，再按 `Recent upstream`、主力/普通档位、`Affinity rank`、稳定 ID 排序；兜底候选只在没有未试主力/普通候选时进入。启用亲和且有亲和键时，有绑定先尝试绑定目标；自动精确桶失败后，401/403/1xx/3xx 原地重试一次再换，5xx/connect 在预算最后一次之前保持原地重试；人工 fallback/manual_seed 目标不可路由时返回 `503 no_upstream_available`，目标可路由但本次尝试失败时返回该次失败状态，不切换其他候选、不改写绑定。`blocked`/`disabled` 不产生候选。
- 模型启用但没有正权重候选时，配置仍可发布，但 `/v1/models` 隐藏，请求返回 `503 no_upstream_available` 并告警。

## 上游模型目录与策略 API

- `POST /api/upstreams/{upstream_id}/models/sync` 同步单个上游。`POST /api/upstreams/models/sync` 批量同步非 `disabled` 档位的上游，为每个上游返回 `started` 或 `skipped`；已有运行中同步的上游以 `skipped`、`reason=catalog_sync_running` 返回且不新建 run，个别上游忙碌不会让整批失败。各 run ID 可通过 `GET /api/upstreams/{upstream_id}/model-sync-runs/{run_id}` 查询。目录 GET 的 `latest_run` 是最近一次尝试，`data` 来自最近一次成功同步及其 stale 项。
- `POST /api/upstreams/{upstream_id}/models/import` 必须带目录项和目标 `model_id`。`create_model` 要求目标 ID 尚不存在，`bind_existing` 要求目标 Model 已存在。导入返回 `model_id`、是否新建绑定和更新后的 `capabilities_revision`。若导入会新增一条与同上游既有绑定重复 `upstream_model_id` 的绑定，而仍有未声明 `upstream_multi_binding` 的服务中 core，返回 `409 core_feature_unavailable`。
- `UpstreamUpdateInput` 强制要求 `capabilities_revision`：缺失返回 `422`、过期返回 `409`，不存在一期兼容分支。全量替换保留留存绑定的目录绑定，客户端重取后显示差异供管理员合并。`models` 出现重复 `upstream_model_id` 时，同样要求所有服务中 core 声明 `upstream_multi_binding`，否则返回 `409 core_feature_unavailable`。
- `GET/PUT /api/upstreams/{upstream_id}/model-policy` 读取或原子替换 `default_action`、`allow_patterns` 和 `deny_patterns`。保存前校验 Glob、重复规则和影响范围。没有策略行的上游返回 `default_action=allow` 和两个空列表，不是 `404`；该响应同时作为编辑表单的初始值。
- 目录的 `bound_model_ids` 列出所有关联的系统模型。同一目录项可关联多个系统模型；同一系统模型已绑定到不同目录项时返回 `409`。

## 归档、退役与永久删除

- 可归档实体为 `upstreams`、`models`、`downstream-keys`、`model-routes` 和 `price-ledgers`（价格台账只归档、无 purge，且归档后仍可被事件时点解析读取）。`DELETE /api/{entity}/{id}` 表示 Archive；显式动作使用 `POST /api/{entity}/{id}/archive|restore|purge`，`archive` 可带 `{reason?}` 并幂等，`restore` 活跃实体返回 `409`，`purge` 未归档实体返回 `409`，不存在实体返回 `404`。
- `upstreams`：`GET /api/upstreams?state=active|archived|all` 默认 `active`，`state=all` 仅管理员；`GET /api/upstreams/{id}?include_archived=true` 返回归档详情。Archive 保留 bindings、catalog、policies、sync runs 和 automatic affinity；Purge 删除这些自有子表，但价格历史、usage、audit 和 price-source sync marks 保留；route、price override、manual affinity 或 egress binding 存在时 Purge 返回 `409 conflict` 并列出 blocker。
- `models`：Archive 保留 price revisions/timelines、usage 和 affinity bindings；同 `model_id` 重建会 revive 原行，并按 `model_price_ledger_bindings` 中该 `model_id` 的 `effective_at` 最大行解析保留台账：若该台账未归档则重新绑定，不写入首段（创建时刻无覆盖时保持空洞）；若该台账已归档则新建并绑定一个未归档台账（带空洞）并写审计。`downstream-keys`：Archive 保留 affinity 与 `key_sha256` 占用；Purge 删除自有 affinity，usage 和 audit 保留。`model-routes`：Archive 使用 partial unique `(scope, position)`；restore 位置被占用或 target 非活跃返回 `409`；Purge 只删除已归档规则。
- 代理实体：`egress-proxies` 和 `proxy-subscriptions` 的 `DELETE` 表示 Retire，不可恢复；`POST /api/egress-proxies/{id}/purge` 与 `POST /api/proxy-subscriptions/{id}/purge` 永久删除。Retire 保留凭据与 `node_key`、释放 `inbound_port`，并从 live 路由和 Xray 期望状态移除；上游绑定存在时 Purge 返回 `409`。订阅 Retire 同时 Retire 其全部节点，不提供 restore。
- `admin_users` 生命周期只通过 `api auth admin archive|restore|purge <username> --confirm <username>` CLI，不暴露 HTTP 管理端点。

## 模型路由 API

- `GET/POST /api/model-routes` 列出或创建规则；`PUT /api/model-routes/{route_id}` 更新规则，`DELETE` 归档规则；`POST /api/model-routes/{route_id}/restore|purge` 恢复或永久删除。创建与更新的请求体不能包含 `position` 或 `priority`，否则返回 `400 malformed_request` 并在 `details[].path` 指出该字段：顺序只由重排接口写入。创建时服务端追加到该作用域末尾，更新时位置不变；更新时改变 `upstream_id` 返回 `422`，因为作用域是规则身份的一部分。
- `POST /api/model-routes/reorder` 用 `{upstream_id, route_ids}` 一次提交某作用域的新顺序，返回 `200 {"data": [...]}`，即该作用域重排后的完整列表。`route_ids` 必须恰好覆盖该作用域的全部规则各一次；空列表、重复 ID、非 UUID 或混入其他作用域的规则都返回 `422` 且 `details[].path` 指向 `route_ids`，整段回滚。
- 规则字段为 `pattern`、`match_type`、`target_model_id`、作用域 `upstream_id`（空表示全局）、`position`、`enabled` 和描述。`glob` 与承接策略使用同一受限 Glob：只允许 `*` 与 `?`，区分大小写，方括号、花括号、反斜线和控制字符非法。`pattern` 不设机器唯一性约束：同作用域内允许重复或重叠，由 `position` 决定生效顺序；`pattern` 等于既有系统模型 ID 也不再视为冲突。
- `POST /api/model-routes/preview` 接收一个请求模型名，返回解析后的系统模型、命中规则、候选上游和发往上游的模型 ID；解析顺序为上游作用域优先（按 `upstream_id` 升序逐个尝试）、再全局作用域、最后系统模型 ID 兜底；预览不产生配置变更。名称无法解析时仍返回 `200`，`resolved_model`、`matched_rule` 和 `rule_kind` 为 `null`，`candidates` 为空，不返回 `404`。
- 创建时服务端在事务内取该作用域的行锁，把新规则追加到 `max(position)+1`（空作用域为 `0`），因此并发创建不会抢到同一个槽位。
- 同名 `pattern` 与重叠 Glob 都不再是写失败原因：界面只提示重复，解释权归顺序。命名空间也不再与系统模型 ID 互斥，Model 创建与目录导入不再检查路由 `pattern`，目录安装的结果只有 `created` 或 `exists`。

## 价格 API

> 价格台账重构（见 [`specs/price-ledger-binding/SPEC.md`](specs/price-ledger-binding/SPEC.md)）后，价格读写的权威端点为 `/api/price-ledgers`、`/api/price-ledgers/{ledger_id}/timeline?upstream_id={id}`、`/api/price-ledgers/{ledger_id}/source-mapping`、`/api/price-ledgers/{ledger_id}/lock|unlock`，作用域键为 `(ledger_id, upstream_id|null)`，锁定错误码为 `price_ledger_locked`。本节描述的按模型档案端点（`GET /api/models/{model_id}/price-timeline`、`GET /api/prices`）仅为 **pre-ledger 兼容读取**；旧写入口（`PUT /api/models/{model_id}/price-timeline`、`PUT /api/upstreams/{upstream_id}/models/{model_id}/price`、`billing`/`billing_locked` 写入、`price_profile_locked`）MUST 被拒绝（不是仅弃用），因为时间轴已属于共享台账，旧写入会改写台账全部绑定模型的价格；这些旧写入口与 `price_profile_locked`、profile 级 `confirm_locked`/`force_locked` 一起作为 pre-ledger 契约，新实现 MUST NOT 提供。

- （pre-ledger 兼容读取）全局默认价格通过原有模型 API 读取。迁移会为既有 Model 回填一条 `scope=global`、`source=manual` 的初始修订，新建 Model 与目录导入也在同一事务内创建，因此迁移完成时 `billing_state.price_revision_id` 不为空。后续时间轴编辑可能让“现在”落在未定价空洞：此时 `billing` 为未知，响应带 `pricing_gap=true`，`billing_state` 增加 `pricing_version` 和 `segment_count`，`effective_from` 仅在存在覆盖 `now` 的区段时出现，`next_change_at` 仅在存在未来区段时出现；`billing_state.price_revision_id`（对应 `models.billing_revision_id`）与 `model_prices.price_revision_id` 在未定价空洞时可为 `null`，只作为最近一次写入的“全局作用域区段快照”兼容缓存，任何时刻都 MUST NOT 被当作“当前修订”；当前修订以时间轴读取为准，空洞时没有当前修订，客户端必须用 `pricing_gap`/`billing` 判断当前价；事件时点取覆盖 `occurred_at` 的区段（无则 `null`），报价基线取当前段（无则 `null`）。`PUT /api/models/{model_id}` 通过 `billing` 和 `billing_locked` 修改全局价格和锁定状态；已锁定价格的改动或解锁还需 `confirm_locked=true`，否则返回 `409 price_profile_locked`。
- 价格档案覆盖十个 token 维度：`input_usd_per_mtok`、`cached_input_usd_per_mtok`、`cache_write_usd_per_mtok`、`image_input_usd_per_mtok`、`cached_image_input_usd_per_mtok`、`image_output_usd_per_mtok`、`audio_input_usd_per_mtok`、`audio_output_usd_per_mtok`、`reasoning_usd_per_mtok`、`output_usd_per_mtok`，另有 `tiers` 数组表达上下文阶梯（prompt 达到 `threshold_tokens` 后整份替换基础价，未给出或为 `null` 的阶梯维度沿用基础价）。`null` 表示未知，`0` 表示免费。
- 图像 token 只能使用图像费率；非零图像维度缺少对应费率时费用为 `null`，不得用文本费率或 `0` 代替。`cached_input_tokens` 中的图像部分只按缓存图像费率计费一次，其余缓存输入按文本缓存费率计费。
- （pre-ledger 兼容读取）`GET /api/models/{model_id}/price-timeline` 及其上游对应端点；其 `PUT` 写入原本的时间轴契约（`expected_version`、`409 price_timeline_conflict`、档案级 `locked`）已由台账作用域时间轴端点取代，此处仅保留读取语义：`PUT` 必须携带 `expected_version`，且必须等于读取时的 `version`，否则返回 `409 price_timeline_conflict` 并要求重新读取；每个区段提交 `valid_from`、扁平价格字段与 `locked`；`locked` 是档案级状态，所有区段必须取同一值，只有整体切换才算锁定/解锁，不创建时间轴版本或重算任务。可选提交 `valid_to`；省略时由下一区段的 `valid_from` 推导，省略 `valid_to` 的最后一段保持开放。显式 `valid_to` 用于保留内部未定价空洞或保留已删除覆盖的尾部结束点，不能与相邻区段重叠。默认拒绝改写已结束的历史区段；改写覆盖 `now` 的当前区段时，默认只能在 `now` 切分并修改右半段，改动该区段在 `now` 之前的起始时间或价格同样必须显式传 `confirm_history=true`；显式确认时允许改写，并强制重算该模型来自网关的历史费用，导入历史不参与；拒绝改写已结束区段时返回 `409 price_history_immutable`，区段乱序、重叠或越界返回 `422 validation_failed`。档案处于锁定状态时，任何有效编辑还需 `confirm_locked=true`，否则返回 `409 price_profile_locked`。
- （pre-ledger 兼容读取）`GET /api/prices` 按模型返回上游级覆盖并逐行给出其绑定 `ledger_id`，包含覆盖的当前区段、下一次变更、计价版本、锁定状态和 `pricing_gap`；存在的覆盖但当前区段为空时返回该行且 `billing` 为未知、`pricing_gap=true`，没有覆盖时没有该 `(model_id, upstream_id)` 行；客户端必须结合行是否存在与 `pricing_gap` 判断。`PUT /api/upstreams/{upstream_id}/models/{model_id}/price` 设置覆盖与锁定状态。`DELETE` 在删除时刻截断覆盖时间轴，删除未来区段、保留历史区段供事件时点计价，并触发重算；已锁定档案必须在查询参数里传 `confirm_locked=true`，否则返回 `409 price_profile_locked`。修改或解锁已锁定的档案时 `PUT` 载荷需显式传入同一个字段。
- 时间轴的锁定/解锁状态切换（包括从 locked 变为 unlocked 的 lock-only 保存）同样需要 `confirm_locked=true`。每个有效的时间轴保存（no-op 与 lock-only 除外）都会递增 `pricing_version`，并在同一事务内自动排队重算批次；响应不返回该批次 ID。
- 只有价格编辑追加不可变修订；锁定/解锁只更新档案级锁定状态，不创建修订、时间轴版本或重算任务。用量摄入按 `occurred_at` 选择覆盖区段，否则全局区段，并引用该区段的修订 ID；没有区段覆盖该时刻时费用为 `null`。`null` 表示未知，`0` 表示免费。
- `GET /api/price-sources` 返回受控内置源（`builtin`，仓库内嵌数据集）；`POST /api/price-sources/{source_id}/sync` 生成报价批次并返回 `202`，不直接覆盖价格。两者都需要 `prices.sync` 已开启。运行时远程快照使用独立的 `/api/price-snapshots` 接口，见下文。

- `GET /api/price-sync-runs/{run_id}` 返回当前值、建议值、来源、价格源映射身份 `(source_id, source_model_id)`、冲突、`base_price_revision_id`、`base_timeline_version` 和基线更新时间。报价按台账作用域 `(ledger_id, upstream_id|null)` 标识，`upstream_id` 为 `null` 时指向全局作用域，否则指向该上游覆盖。
- （pre-ledger 兼容读取）报价保存生成时的目标当前价格修订、目标价格时间轴版本（`base_timeline_version`）和目标档案更新时间；`base_timeline_version` 为 `null` 表示生成时目标档案尚不存在，应用前必须仍不存在；非空时要求时间轴版本一致，且当前段修订必须仍等于生成时的值（生成时当前段为空洞则 `base_price_revision_id=null`，应用时仍须为空洞）。应用事务锁定批次行、目标档案与时间轴版本行后重检基线；当前段修订或时间轴版本任一变化，返回 `409 stale_price_quote` 并整批回滚，要求重新同步。
- （pre-ledger 兼容读取；新写入使用台账作用域端点）`POST /api/price-sync-runs/{run_id}/apply` 应用显式选择且目标已确定的报价：在应用时刻切分或追加区段，创建或复用修订，保留未来段；建议价与当前段相同的无操作只记录应用结果，不创建 revision 或区段，也不入队重算；其余成功应用把本批修订 ID 追加到批次、更新 `applied_at` 并入队重算批次；不覆盖此前的应用结果。批次同时记录 `applied_quote_ids`，刷新页面后这些行保持不可选。`reviewed_quote_ids` 必须是 `quote_ids` 的子集，并列出所有已选非安全报价。锁定档案仍需以 `force_locked=true` 单独确认；此确认不代替逐项审核。拒绝码：`409 stale_price_quote`、`409 quote_review_required`、`409 price_profile_locked`、`409 price_run_not_ready`、`422 quote_not_applicable`；任一拒绝都不修改价格。

## 远程价格快照 API

- `GET /api/price-snapshots` 返回最新远程价格快照的元数据、保留版本数、未应用候选数和站内提醒状态；快照行不返回。需要 `prices.sync` 已开启。快照被审核后未应用候选不再计入该投影，需要新的内容版本才会重新生成候选。
- `POST /api/price-snapshots/refresh` 立即抓取固定的 `https://models.dev/api.json`，返回同一投影并附带 `changed`：`true` 表示产生了新版本，`false` 表示内容与最近一版相同。只有新版本会抑制被动提醒；已有未处理候选的提醒保留。`reminder` 仅在 `prices.auto_refresh` 已开启且存在未应用候选时为真；`prices.auto_refresh` 关闭时恒为 `false`。远程源不可用返回 `502`，存储或任务记录失败返回 `503`。
- `GET /api/price-snapshots/{snapshot_id}/updates` 返回该快照对应的价格更新批次；没有候选批次返回 `422 quote_not_applicable`。
- `POST /api/price-snapshots/{snapshot_id}/apply` 应用选中的候选，复用 `price_sync_runs` 的基线校验、价格时间轴写入与重算入队语义；应用后把快照标记为已审核；未选中的候选随审核一起关闭，不会再次出现在该快照的投影中。请求体与 `/api/price-sync-runs/{run_id}/apply` 相同。
- `POST /api/price-snapshots/{snapshot_id}/dismiss` 只把快照标记为已审核并清除提醒，不修改价格；成功返回 `204`。
- 上述五个接口都要求 `prices.sync` 已开启；定时抓取还要求 `prices.auto_refresh` 已开启。`prices.sync` 关闭时返回 `403 feature_disabled`。

## 价格源模型目录

- `GET /api/price-sources/{source_id}/models` 返回受控价格源的模型清单、`installed` 状态和 `synced` 同步标记。查询参数：`q`（来源模型 ID 或目标模型名的子串）、`vendor`；结果保持内嵌数据集顺序。目录开关显示为开当且仅当 `synced` 为真且 `installed` 为真。
- `POST /api/price-sources/{source_id}/models/install` 接收 `source_model_ids`（1–200 个，去重），写入同步标记并在同一事务内为缺失的行创建 `enabled=false` 的系统模型和一条 `source=price_source` 的初始价格修订，逐条返回 `created` 或 `exists`。已存在的模型和未知的来源行都不会被覆盖；`exists` 行不写标记。
- `POST /api/price-sources/{source_id}/models/unsync` 接收 `source_model_ids`（1–200 个，去重），只清除同步标记并返回 `cleared` 数量：不删除全局模型，不修改价格修订，不改变 `enabled`。
- 系统模型的接受状态由 `PUT /api/models/{model_id}` 的 `enabled` 控制，与目录同步标记互相独立；`DELETE /api/models/{model_id}` 归档模型后，对应目录行不再计为已安装，目录刷新不会按标记重建；永久删除使用 `POST /api/models/{model_id}/purge`。
- 该接口只创建系统模型，不创建上游绑定、路由规则或承接策略；名称已被既有系统模型占用时返回 `exists`，未知来源返回 `404`。

## 出站代理 API

- `GET/POST /api/egress-proxies` 列出或创建出站代理；`GET/PUT /api/egress-proxies/{id}` 读取或更新；`DELETE` 退役；`POST /api/egress-proxies/{id}/purge` 永久删除；`POST /api/egress-proxies/{id}/test` 通过该出站代理访问受控探测目标，返回状态、耗时和错误分类，不返回凭据。
- 出站代理字段为名称、来源、协议、服务器、端口、凭据、传输/TLS 选项和管理员期望的启用状态；响应另含 `subscription_id`、`source_name`、`source_state`、`last_seen_at`、`runtime_state`、`swap_phase`、可空的 `inbound_port`、计算后的 `effective_enabled` 和 `has_credentials`。协议限定 HTTP CONNECT、SOCKS5、Shadowsocks（AEAD 与 `2022-blake3-*`）、VMess、VLESS 和 Trojan；传输限定 TCP、WebSocket、gRPC、HTTPUpgrade 和 XHTTP；未知协议、未知传输或未知字段返回 `422`，不做降级猜测。`mode` 和 `extra` 只在 `network=xhttp` 时接受；其他传输携带它们返回 `422`，`extra` 必须是只含闭集字段的 JSON object。
- 凭据创建和更新时接收一次明文，之后只写不读；API 响应、日志、审计和 core 配置都不出现代理凭据（明文或密文）。core 配置只包含 `socks5h` 端点、出站代理 ID 和有效启用状态。
- 来源为 `subscription` 的出站代理，`PUT` 必须回传未修改的 `protocol`、`server`、`port`（沿用当前值），仅本地显示名和 `enabled` 可改；提交不同的连接字段返回 `422 egress_profile_read_only`，单条退役活动订阅节点返回 `409 egress_profile_managed`。`source_state=missing` 且未被上游绑定的节点可单条退役并释放端口；`source_state=missing` 时启用返回 `409 egress_profile_missing`；连接字段由订阅刷新写入。
- 上游写入接受可选 `egress_proxy_ids` 与 `egress_selection`：空数组表示直连；非空时下游请求经按 `sticky`（缺省）/`lru`/`load_balance` 选出的一个成员发送，目录同步与测试固定使用池内第一个可用成员（按稳定成员 ID 升序确定，与数组顺序无关）。成员不可用只让它退出选择窗口，池内没有可用成员时上游没有候选，禁止回退直连或池外代理。写入携带已删除的 `egress_proxy_id` 或显式 `null` 的 `egress_proxy_ids` 返回 `422`，不会静默清空已有绑定。
- 退役不删除连接表行：读响应仍返回已绑定但已退役的成员 ID（便于展示与移除），新增退役成员写入返回 `422`，已绑定的退役成员可原样保留；快照生成时该成员从每个池中摘除，池内其余成员继续服务，全员退役时上游 fail-closed（连同其 `upstream_models`、`model_routes` 与 `upstream_policies` 整条省略），受影响上游写入退役审计；Purge 时仍被上游引用返回 `409`，`details[]` 列出 blocker。禁用出站代理不解除绑定，只让该成员不可用。Purge 不重写历史用量中的 `egress_proxy_id`。
- 创建或改名时名称重复返回 `409`；手工出站代理的规范化身份重复返回 `409 egress_profile_duplicate`。首次启用或绑定时分配端口；端口范围耗尽返回 `409 egress_port_exhausted`，且不得留下半启用出站代理。从未启用或绑定过、从未分配端口的出站代理 `inbound_port` 为 `null`；端口一旦分配，停用或解绑后仍保留，只有退役或绑定失败补偿释放才释放。这是 `inbound_port` 由必填整数变为可空、并新增必填来源/运行态字段的破坏性 API 变更；`openapi.yaml` 因此提升到 `3.0.0`，归档动作提升到 `4.0.0`，上游绑定改为代理池提升到 `5.0.0`。
- 启用出站代理前控制面必须确认目标实例已加入 `egress` 网络；未加入时返回 `409` 并拒绝启用。出站代理运行态由控制面对账 Xray 得到，控制面是 Xray 的唯一常规写入者；API 无认证，`egress` 内任何容器都可调用。

## 代理订阅与批量导入 API

- `GET/POST /api/proxy-subscriptions` 列出或创建订阅；`GET/PUT /api/proxy-subscriptions/{id}` 读取或更新；`DELETE` 退役；`POST /api/proxy-subscriptions/{id}/purge` 永久删除；`POST /api/proxy-subscriptions/{id}/refresh` 立即刷新；`GET /api/proxy-subscriptions/{id}/url` 显式回显完整 URL；`POST /api/proxy-subscriptions/validate` 抓取并解析候选 URL，返回脱敏预览，不写库。
- 订阅响应包含 `name`、脱敏 URL、`has_url`、`cron_expression`、兼容 `interval_seconds`、`enabled`、`last_refresh_at`、`last_success_at`、`last_error`、`consecutive_failures`、`next_run_at`、节点计数和最近运行。`cron_expression` 与计划任务共享同一行并按业务时区解释；`next_run_at` 是该订阅下一次参与计划刷新的时间，订阅停用、全局任务停用或没有下一次计划时为 `null`。停用单条订阅只让它跳过计划刷新，全局任务仍保留。脱敏 URL 保留 scheme、host 和端口；完整 URL 只在 `GET /api/proxy-subscriptions/{id}/url` 的显式回显请求中返回，列表/详情不返回。
- 手动刷新响应返回 `{run, subscription}`：`run` 含 `id`、`trigger=manual`、`status`、开始/结束时间、发现/新增/更新/消失/拒绝计数和安全错误消息；`subscription` 是更新后的脱敏订阅。订阅行刷新只刷新该订阅，handler 使用 60 秒执行预算；抓取仍受 10 秒超时约束。租约属于全局任务，任一订阅或全局运行在途时返回 `409 proxy_subscription_running`。手动刷新不会改变全局 cron 计划，包括已到期但尚未被批量任务领取的槽位。
- `GET /api/plan-tasks` 返回服务端计划任务类型目录（`task_type`、`label`、`group_key`、`group_label`、`lane`、`triggerable`、`trigger_params`），前端标签和分组不得写死；当前目录包含 `proxy.subscription.refresh`（「订阅更新」）、`pricing.recalc`（「费用重算」）与 `retention.prune`（「保留期清理」）；`pricing.recalc` 的 `trigger_params` 为 `all_models`、`models`、`from_at`、`to_at`、`force`，`retention.prune` 无 trigger params，前端标签和分组继续由该目录提供。
- `GET /api/scheduled-tasks` 返回持久化计划任务行（目前为 `proxy.subscription.refresh` 与 `retention.prune`，`subject_id=null`，含 `cron_expression`）；`GET /api/scheduled-task-runs?limit=100` 返回聚合执行记录（默认 100，最多 500）；`GET /api/scheduled-tasks/{key}/runs` 返回该任务记录；`PATCH /api/scheduled-tasks/{key}` 更新五段 cron 频率（按业务时区解释）；`POST /api/scheduled-tasks/{key}/run` 手动运行对应任务：订阅刷新一次刷新全部启用订阅，`retention.prune` 只按有界批量清理保留期数据且不移动 `next_run_at`；聚合运行失败仍返回 `200` 与 `run.status=failed`，订阅刷新并发冲突返回 `409 proxy_subscription_running`，retention 并发冲突返回 `409 retention_running`，未知任务类型返回 `422 unsupported_task_kind`。订阅行立即刷新是同一租约下的按订阅手动运行。
- 计划任务页是持久化任务 `cron_expression` 的唯一编辑入口；订阅页展示 `proxy.subscription.refresh` 的频率。PATCH 只改频率，不改启停或 URL；订阅刷新任务同步全部订阅兼容投影，`retention.prune` 只更新自身调度。订阅输入只接受名称、URL 和启停；`cron_expression` 与 `interval_seconds` 不在订阅请求中出现，订阅响应中的 `interval_seconds` 是只读兼容投影（相邻匹配最小间隔，clamp 到 300..604800 秒）。订阅行手动刷新和 `proxy.subscription.refresh` 任务手动运行记录为该全局任务的一次 `manual` 执行；`retention.prune` 手动运行记录为该任务自己的 `manual` 执行。订阅行刷新不改变下一次 cron 时间，任务页的全局手动运行只消费它自己覆盖的已到期槽位。
- `GET /api/proxy-subscriptions/{id}/url` 返回 `{url}` 完整 URL，仅用于管理员显式显示或复制；响应不可缓存并写审计，日志、审计、指标和错误仍不得包含 URL。
- 同一 URL 指纹重复创建返回 `409 proxy_subscription_url_exists`；任一点被上游绑定时 Purge 返回 `409 proxy_subscription_bound`；已有刷新在途时手动刷新返回 `409 proxy_subscription_running`。创建/更新校验 URL 语法、`http(s)` scheme 和默认 HTTPS 策略，非法时返回 `422 proxy_subscription_url_invalid` 并定位到 `url`；私网地址仍由 `validate` 或刷新抓取检查。
- `POST /api/proxy-imports/preview` 接收 `content`，自动识别 Raw、Base64 或 Clash YAML，返回逐行安全摘要；`POST /api/proxy-imports` 提交有效行并返回新增、跳过和拒绝计数。格式识别只在出现 Clash 顶层结构键（如 `proxies`、`proxy-groups`、`proxy-providers`、`rules`）时按 Clash；其他 YAML mapping 或显示名中的 `: ` 不得让 Raw 链接被误判。预览和错误不返回密码、UUID、完整分享链接或 URL。
- 预览和提交都限制解析条目总数为 500（有效节点加逐条问题）和 2 MiB；超过条目数返回 `422 proxy_import_too_many` 且不返回超大逐条结果，超过体积沿用 `413 payload_too_large`；不得截断。导入条目与手工创建使用同一字段上限：显示名 1–128 字符，服务器 1–255 字符且不含空白或控制字符，超限条目逐条拒绝。单订阅最多解析 1000 个节点；超过时整次刷新失败并保留上次快照，返回 `422 proxy_subscription_too_many_nodes`。无有效条目返回 `422 proxy_import_empty`。手工节点按协议、服务器、端口、传输/TLS 和凭据的规范化身份去重（空凭据对象与缺失凭据等价）；重复行标记 `duplicate` 并跳过，普通手工创建重复身份返回 `409 egress_profile_duplicate`；提交时名称与既有代理冲突的条目逐条标记 `conflict`，不得整体报成存储不可用。
- 刷新成功时新增节点为停用出站代理、已有节点原地更新、消失节点标记 `missing` 并停用；失败保留上一次成功快照。刷新结果不包含节点凭据。部分节点解析失败在运行摘要中报告；只要至少一个节点可用，刷新继续；零个可用节点返回 `422 proxy_subscription_empty`，格式完全无法识别返回 `422 proxy_subscription_parse_failed`。数据库应用失败返回 `500 proxy_subscription_apply_failed`。抓取/刷新失败的稳定错误在 `details[]` 中带 `path=url` 与不含 URL、token 或凭据的安全 `reason`；字段校验错误带字段路径。
- 订阅抓取默认只允许 `https`；仅 `ALLOW_PRIVATE_UPSTREAMS=true` 时允许 `http` 和私网/loopback。超时为 10 秒，最多 3 次重定向，响应体上限为 2 MiB。连接/TLS/非 2xx 或存储的订阅 URL 无法读取返回 `502 proxy_subscription_fetch_failed`，超时返回 `504 proxy_subscription_fetch_timeout`，重定向超限或跳到不允许目标返回 `502 proxy_subscription_redirect_limit`，响应体超限返回 `413 payload_too_large`。

## 实时接口

- `GET /api/events` 是唯一的管理面 SSE 通道，使用管理员会话 Cookie；查询参数为 base64url 编码的 `topics` JSON 数组和可选 `resume` 游标。订阅先发 `snapshot`，再发 `replay` 与 `live`；每帧至少含 `type`、`topic`、`cursor` 与 `payload`。单 topic 失败发 `unavailable`，不关闭连接；服务端每 15 秒发送注释心跳。
- 每个 topic 保留 60 秒、最多 512 条、最多 1MB 的 replay 环；游标缺口或解析失败回退完整 snapshot。客户端按 2s→30s 退避重连；10 秒无帧为 stale，2 分钟为 offline。
- `GET /internal/v1/live` 是 core 的活跃快照端点，使用控制面 Token 认证，不暴露公网。返回最多 200 条在途记录与溢出计数，字段含 `request_id`、`instance_id`、`downstream_key_id`、可选 `prompt_cache_key`、`requested_model`、`resolved_model`、`upstream_id`、`upstream_model`、`phase`、`started_at`、`ttft_ms`、`attempt_count`、`request_bytes`、`response_bytes`、`egress_mode`、`egress_proxy_id` 与 `error_class`；不写 spool、不持久化。
- 控制面每 500ms 拉取每个声明 `live_snapshot` 能力的实例并按 `request_id` 差量广播；旧 core 未声明能力时只失去在途视图。SSE 与快照不得包含正文、请求头、凭据或真实上游地址。
- 实时页的 token 与费用口径与 `/api/overview`、`/api/usage/*`、`/api/requests` 一致；TPM、每分钟花费、并行会话与在途计数由实时窗口计算，不是历史聚合的一部分。

## 模型与用量归因

- 第二期用量事实同时保留 `requested_model`、`resolved_model`、`upstream_model`、`upstream_id`、`price_revision_id`，以及产生终态那一次尝试的 `egress_mode` 和 `egress_proxy_id`。
- 用量事实同时保留可选 `prompt_cache_key`，用于实时会话聚合与会话亲和键；显式 `prompt_cache_key`/`sticky_key` 缺失时回退请求头 `x-session-id`，去除首尾空白、空串归一化为 `null`、超长截断到 256 字符。它不是正文，也不参与费用或权限计算，摄入不得仅因该字段拒绝事件。
- 用量事实保留可选 `affinity_source`、`affinity_epoch`、`affinity_generation` 与 `affinity_upstream_id`；`affinity_upstream_id` 是首次尝试的绑定目标，不是终态上游。字段全空表示功能开启时无亲和键、请求端点不参与亲和（images/embeddings）或旧核心事件；功能关闭时 chat/responses 为 `disabled`。
- `requested_model` 用于还原客户端请求，`resolved_model` 用于权限、统计和费用模型归属，`upstream_model` 用于还原实际发送名称。`resolved_model` 非空时费用模型归属只认它，只有缺失时才使用 `requested_model`；即使 `resolved_model` 已不在当前配置中，只要保留的价格时间轴覆盖该时刻就按它计价；没有覆盖该时刻的价格区段时费用为 `null` 并告警，不得因此丢弃事件。价格时间轴与重算见 [`specs/price-timeline/SPEC.md`](specs/price-timeline/SPEC.md)。
- `GET /api/requests` 的列表载荷同时返回每行的 token 维度 `input_tokens`、`cached_input_tokens`、`cache_write_tokens`、`output_tokens`、`reasoning_tokens` 与错误归因 `error_class`、`error_code`，记录表无需再取详情即可展示缓存命中率与错误分类；事件从未观察到这些维度时为 `null`，导入历史与旧 Core 不会被回填。
- `GET /api/requests` 用 `model` 筛选请求名，用 `resolved_model` 筛选解析后的全局 ID；`model`、`upstream`、`downstream_key`、`status`（HTTP 状态码）与 `outcome`（终态结果分类）可重复传递，同一字段内为 OR，不同字段为 AND；`source` 为单值匹配，须满足 `^[a-z0-9._-]{1,64}$`；空值等同未提供，非法 UUID、HTTP 状态码、`outcome` 或 `source` 返回 `400`。请求列表与详情返回 `request_count`：网关事件为 1，导入的小时 rollup 桶为其代表的请求数；Web 仅对 `rollup:` 小时桶标注“小时汇总桶”，逐条导入行显示普通计数。
- `GET /api/requests/{request_id}` 还返回 `error_message` 与上游结构化错误字段 `upstream_error_code`、`upstream_error_type`、`upstream_error_message`；后者分别截断到 128、128、1024 个字符，只保存上游 `error` 对象，不保存原始响应体。旧 Core、导入历史和非结构化失败为 `null`。
- `GET /api/requests/{request_id}` 返回的 `status_rewritten_from` 是真实上游 HTTP 状态，只在它与 `http_status` 不同时非空，覆盖改写规则命中以及 `401`/`403`、编码/协议错误、`1xx`/`3xx` 映射为 `502` 的本地合成状态；`error_class` 为传输类（连接、DNS、TLS、首字节/空闲超时）或本地错误/中止时为 `null`，即使已收到上游响应头。
- `GET /api/requests/{request_id}` 返回的 `rewritten_code` 是状态改写规则产出的下游错误码；透传响应、固定本地映射（如 `401`/`403` → `502 upstream_auth_failed`）与旧 Core 为 `null`。
- `GET /api/requests/{request_id}` 还返回 `reasoning_effort`：客户端请求的思考等级，最多 64 个字符；旧 Core、导入历史与未声明该字段的请求为 `null`。
- `GET /api/requests/{request_id}` 还返回逐尝试事实 `attempts`、决策快照 `route_trace` 与来源 `trace_source`（`recorded`/`missing`/`closed`）。`attempts` 按 `attempt_index` 升序，含上游、出站方式、状态、错误分类、TTFB、耗时与 `retry`/`terminal`；`route_trace` 含 `requested_model`、`resolved_model`、`resolution`、`affinity`、决策时候选、被排除绑定与 `truncated`。旧 Core、导入历史或功能关闭时分别为 `[]`、`null`，不得由当前配置伪造；功能关闭时 `trace_source=closed`，否则无事实时为 `missing`。
- `GET /api/route-traces` 按会话（`downstream_key_id` 与 `prompt_cache_key` 必须同时提供）或上游（`upstream_id` 与 `scope=terminal|touched`）读取已记录的请求尝试链；`limit` 1–100，`before`/`before_event_id` 必须成对出现，响应行为 `{data, counts}`，每行带 `event_id`。`GET /api/route-rejections` 读取转发前拒绝，`window=5m|15m|1h|6h|24h|48h|1w|all`，`reason` 可选，`limit` 1–100，响应行为 `{data}`。`routing.route_trace` 关闭时两个端点返回 `403 feature_disabled`。
- `GET /api/requests/{request_id}` 在存在可用价格事实时返回 `cost_parts`：按计费 Token 分量（输入文本、缓存输入、缓存写入、音频输入、图像输入、缓存图像输入、输出文本、推理、音频输出、图像输出）拆分的 `{tokens, usd}`。每个分项的 `usd` 按微美元四舍五入，而 `cost_usd` 是精确和的一次舍入，两者最多相差几个微美元，因此不得断言分项之和恒等于 `cost_usd`。导入历史与缺价行省略该字段；明细同时返回 `text_input_tokens` 与 `text_output_tokens`，供费用分项与 Token 总量比对。
- `/api/overview`、`/api/usage/timeseries`、`/api/usage/breakdown`、`/api/usage/rollups` 和 `/api/requests` 都接受可选 `source` 参数，只统计该来源的事件；取值须满足 `^[a-z0-9._-]{1,64}$`，否则返回 `400`。网关摄入记 `gateway`，历史导入写入 `<前缀>-<源 source>` 形式的标签。
- 价格按 `occurred_at` 的时间轴区段选择；保存价格不直接改写历史费用，历史费用由异步重算任务按修订与费用比对修正，仅处理 `source='gateway'`，导入历史默认不参与本地重算，接口与批次契约见 [`specs/price-timeline/SPEC.md`](specs/price-timeline/SPEC.md)。

### 模型归属更正

- `POST /api/usage/model-attribution-corrections/preview` 接收 `{event_ids, model_id}`，只读返回 `selected`、`updated`、`no_op`、`unknown_cost` 与目标模型状态；不写用量、批次或审计。
- `POST /api/usage/model-attribution-corrections` 接收 `{event_ids, model_id, reason}`，仅允许 1–1000 个 `source='gateway'` 事件；在同一事务中改写 `resolved_model`，写入一条 `usage_model_attribution_corrections` 批次（单表 JSONB `items`）和一条审计摘要，并创建 origin 为 `correction` 的异步价格重算批次；响应返回 `recalc_batch_id`。费用由重算任务最终写入，apply 事务不直接改写 `cost_usd`/`price_revision_id`。
- `GET /api/usage/model-attribution-corrections` 返回批次摘要（不含 `items`）；`GET /api/usage/model-attribution-corrections/{batch_id}` 返回含 `items` 的详情；`POST /api/usage/model-attribution-corrections/{batch_id}/undo` 整批撤销，恢复每条记录的旧模型并创建新的异步重算批次。当前模型已被后续更正改变时返回 `409 correction_conflict`，事件被 30 天保留策略清理时返回 `409 event_pruned`。
- 导入历史不参与更正；更正批次永久保留，不建到 `usage_events` 的外键，也不提供逐事件反查索引。统计、请求筛选和费用重算继续读 `usage_events.resolved_model`。
- 更正/撤销创建的异步费用重算批次通过 `GET /api/pricing/recalc/batches/{batch_id}` 查询，`origin=correction`；Web 在更正对话框显示进度，并在 `系统 -> 计划任务` 列出批次、链接到任务详情。

## 用量聚合

- `/api/overview`、`/api/usage/timeseries` 和 `/api/usage/breakdown` 共用同一份列清单，都返回全部 token 维度：`input_tokens`、`text_input_tokens`、`cached_input_tokens`、`cache_write_tokens`、`audio_input_tokens`、`output_tokens`、`text_output_tokens`、`reasoning_tokens`、`audio_output_tokens`，以及 `requests` 与 `total_tokens`。缓存占比按成对口径计算：`cached_input_tokens_paired / input_tokens_paired`，分子与分母只覆盖两个计数同时已知的记录，任一侧未知的行不计入分子也不计入分母；`cached_input_tokens` 与 `input_tokens` 仍是各自全量的合计。
- `cost_usd` 只累加成本已知的请求；成本覆盖率用 `cost_known_requests` 与 `cost_unknown_requests` 给出，二者之和为 `requests`。成功率同理：`success_requests` 与 `failure_requests` 覆盖全部请求，总览的 `success_rate` 由二者之比得出。
- `breakdown` 的 `group_by` 支持 `model`、`upstream`、`downstream_key`、`source` 和 `reasoning_effort`。`model` 按 `coalesce(resolved_model, requested_model)` 分组；`resolved_model` 为空的导入行回退请求名，不合并为单一 `unknown`。每组附带 `cost_per_million_tokens`：仅当成本已知、token 总数大于零且组内没有成本未知请求时给出，否则为 `null`。
- `GET /api/usage/rollups` 读取长期小时汇总，`group_by` 支持 `model`、`upstream`、`downstream_key`、`reasoning_effort` 和 `source`，`limit` 为 1–100，省略时为 50，`source` 可按来源筛选（取值规则同其它用量端点）。汇总保存 gateway 与导入来源的小时桶；导入来源的桶由离线构建生成，不在请求路径内更新，汇总不含逐请求延迟分位数。
- `/api/overview`、`/api/usage/timeseries` 与 `/api/usage/breakdown` 接受 `include_rollup=true`：保留期之前的**每个来源**从 `usage_rollup_hourly` 读取，保留期及之后读原始行，同一事实不会从两处各计一次。原始与汇总的分界对齐到整点：最近的那个保留期小时整体由汇总提供，因此汇总侧窗口在两端各可能比 `from`/`to` 多覆盖至多一个小时。1d 序列的汇总侧按桶起点所在的业务日期归日；业务时区偏移不是整小时（如 `Asia/Kolkata` 的 +05:30）时，跨本地午夜的小时桶整体归入起点那一天，日界附近最多偏移一个小时，而原始侧按事件时间精确归日。总览的 P50/P95 延迟由原始样本与汇总直方图合并后按桶上界估算，`latency_samples`/`ttft_samples` 给出样本数；两个读数与同一快照的合计一致。
- 延迟字段分两个作用域：`duration_ms` 与 `ttft_ms` 从请求进入网关起算，`attempt_ttfb_ms` 与 `attempt_duration_ms` 从产生终态的那次上游尝试起算。`ttft_ms` 只在流式请求上存在。请求详情同时返回 `upstream_ttfb_ms` 与 `upstream_duration_ms` 兼容别名，数值与 `attempt_*` 相同。
- `p50_ttft_ms`、`p95_ttft_ms` 只统计 `ttft_ms` 非空的事件（`ttft_samples`），其中包含已产生首增量但最终失败的流式请求；它不是全部请求的端到端分位数。
- 分位数的精度取决于窗口是否跨过保留期分界：窗口完全在保留期内时用原始样本的精确分位数；一旦 `from` 早于分界，整个窗口的 P50/P95（含仍在保留期内的近期部分）都改为直方图按桶上界的估算，以保证单一读数内部口径一致。因此同一个历史窗口随保留期滑动会从精确值切换为估算值，桶宽为 2 倍，上界最多高估 1 倍。
- 总览的分位数可空：`p50_latency_ms`、`p95_latency_ms`、`p50_ttft_ms`、`p95_ttft_ms` 在没有对应样本时为 `null`，不补 `0`；`latency_samples` 与 `ttft_samples` 给出各自的样本数。`avg_ttft_ms` 与 `avg_attempts` 同样在无样本时为 `null`，实时页与总览共用这两个读数。
- 空结果统一返回 `{"data": []}`。

## 历史用量导入

`api import usage --format codex-monitor --path <sqlite> [--source-prefix codex-monitor] [--batch 5000] [--dry-run]` 把外部 SQLite 历史写入 `usage_events`，只连 `DATABASE_URL` 指向的 PostgreSQL。

- 目标 `source` 为 `<source-prefix>-<源 source>`；`external_id` 为 `<invoke_id>|<occurred_at>`（`invoke_id` 为空时用源 `id`）；`request_id` 取 `invoke_id`（为空时 `import-<id>`）。
- `occurred_at` 无时区，按来源约定的时区解释后存为 `timestamptz`。
- `event_id` 由 `(source, external_id)` 确定性派生，写入使用 `on conflict (event_id) do nothing`，重跑不产生重复行。
- 每批一个事务，按源 `id` 升序游标推进。台账 `usage_import_batches` 从 `running` 开始，结束时写 `completed` 或 `failed`，满足 `read_count = inserted_count + duplicate_count + rejected_count`。
- 拒绝行（时间不可解析、token 为负、`source` 字符集非法）只计入 `rejected_count` 并按源 `id` 输出，不中断其余行。退出码：无拒绝 0，有拒绝 1，致命错误 2。
- `--dry-run` 只读取与转换，不连数据库、不写台账。

## 分页与幂等

- 请求列表、会话记录列表和审计列表使用游标：`cursor` + `limit`，返回 `next_cursor`。请求列表的 `limit` 最多 1000，会话记录列表最多 100，审计列表最多 200。
- 管理写操作没有通用 `Idempotency-Key`；部署/切换由状态机和互斥锁保证。
- 用量摄入以 `event_id` 幂等；同一 `request_id` 允许多条事件。
- 核心配置以 `revision` 幂等。

## 核心 spool

控制面只通过 `/api/cores/spool` 和实例状态读取 spool 摘要，不读取文件。`POST /api/cores/prune` 只对已停止实例生效，并使用与自动销毁相同的清零证明：spool 非零、观测缺失、观测早于排水完成、过期心跳、崩溃或强制停止时返回 `409 spool_not_drained`；恢复方式是重启兼容 core，不是控制面重放。显式 `force=true` 只删除容器并保留状态目录，直到清零确认。详见 [`spool.md`](./spool.md)。

## 契约测试

- 用 OpenAPI 校验所有管理 API 和下游模型接口的响应形状。
- 用 `docs/schemas/*.json` 校验配置、usage、heartbeat 和错误 fixtures。
- 管理 API 的字段错误必须带 `details[].path`。
- OIDC 登录与绑定必须覆盖成功、非法 state/nonce/PKCE、未绑定身份、IdP 不可达和通用错误重定向。
- 认证设置必须覆盖 revision 冲突、secret 省略/清除/替换、来源标记和本地登录锁死防护。
- 下游错误必须是完整 OpenAI `ErrorResponse`，包括 `param`/`code` 的 `null`。
- 目录同步、导入/绑定、策略、路由、报价同步、价格应用和出站代理必须有独立的契约测试；同步失败和报价缺失必须验证“保留旧状态”。
