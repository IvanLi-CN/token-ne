# 上游出站代理

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

> 代理订阅、批量导入、延迟端口分配和 `系统 -> 代理` 入口由 [`../proxy-subscription/SPEC.md`](../proxy-subscription/SPEC.md) 修订；本文其余出站代理/Xray 运行态条款仍为权威。

> 上游绑定多条出站代理、池成员选择策略与代理冷却由 [`../egress-proxy-pool/SPEC.md`](../egress-proxy-pool/SPEC.md) 定义；本文的单代理绑定字段、候选门控与界面绑定条款已随之改为池语义。

## Context and Scope

- Context: token-ne 的第三方上游可能需要经代理访问。若把代理协议、服务器地址与凭据下发给每个 core，凭据会散布到全部实例，且每个 core 都要实现多种代理协议；若代理不可用时静默回退直连，会造成真实流量从预期之外的出口离开。
- In scope: 单例 Xray 出站转换器、出站代理的持久化与管理 API、内部 SOCKS5 入站端口分配、控制面到 Xray 的 gRPC 对账与出站代理交换、核心配置中的出站能力协商、core 的 `socks5h` 出站与候选门控、用量归属、`系统 -> 代理` 管理界面区域。
- Out of scope: 自动测速与按测速结果排序、权重、手工优先级、上游健康评分、代理链、UDP 中继、把 Xray 用作下游入口或通用协议网关、多租户代理授权。上游出站代理池与池内成员选择见 [`../egress-proxy-pool/SPEC.md`](../egress-proxy-pool/SPEC.md)；代理订阅、批量导入与计划刷新见 [`../proxy-subscription/SPEC.md`](../proxy-subscription/SPEC.md)。

## Terms and Interfaces

- `Egress profile`（出站代理）：管理员创建或订阅导入的一条出站定义，包含名称、来源、协议、服务器、端口、传输/TLS 选项、加密凭据和管理员期望的启用状态。
- `Effective enablement`（有效启用）：计算后的路由资格，等于「管理员启用」「来源状态为 active」且运行态为 `ready`，或运行态为 `swapping` 且路由指向已存在的出站。其余情况一律为不可用。
- `Runtime state`：`pending`、`swapping`、`ready`、`degraded`、`disabled`，由对账结果写入，不从 Xray 配置文件推断。
- `Swap phase`：`staged_added` → `route_staged` → `old_removed` → `stable_added` → `route_stable`，记录交换已完成的最后一步。
- `Inbound port`：控制面从配置范围分配并持久化的内部 SOCKS5 入站端口；出站代理首次被启用或被上游绑定时分配，此后启用/停用不重新分配；只在删除或绑定写入失败的补偿释放时回收。从未分配过端口的出站代理没有端口；端口一旦分配，停用或解绑后仍保留，只有删除或绑定失败补偿释放才释放。
- `Tag`：Xray 对象身份。入站 `egress:<profile_id>:in`、出站 `egress:<profile_id>:out`、交换期临时出站 `egress:<profile_id>:out:staged`、路由规则 `egress:<profile_id>:route`。
- Interfaces: `GET/POST /api/egress-proxies`、`GET/PUT/DELETE /api/egress-proxies/{id}`、`POST /api/egress-proxies/{id}/test`、上游写入的 `egress_proxy_ids` 与 `egress_selection`、core 快照的 `features.egress_proxy`/`features.egress_proxy_pool`/`egress_proxies[]`/`upstreams[].egress_proxy_ids`/`upstreams[].egress_selection`（未声明 `egress_proxy_pool` 的单成员池为 `upstreams[].egress_proxy_id`）、用量事实的 `egress_mode`/`egress_proxy_id`、`/system/proxy` 页面、`proxy_subscriptions` 与 `scheduled_tasks` 表。

## Requirements

### REQ-EGR-001

- 启用出站代理的部署 MUST 通过 Compose 声明唯一的 `xray` 服务；控制面 MUST NOT 创建、删除或重启它，只通过 gRPC 管理运行态。
- Xray MUST NOT 发布宿主端口，MUST NOT 加入 `edge` 或 `data`，MUST NOT 挂载 Docker socket、数据库凭据或 Caddy 管理卷。
- 启动配置 MUST 只包含 `api.listen` 直接提供的 gRPC API（`HandlerService`、`RoutingService`、`StatsService`）、`stats` app、`policy.system` 统计开关、日志/路由骨架与默认 `blackhole` 出站；MUST NOT 再声明占用同一端口的 dokodemo 入站或转发到 API 的路由规则。MUST NOT 存在默认直连出站。
- `xray` 服务、`egress` 网络与 `XRAY_*` 变量 MUST 与其它服务写在同一个 Compose 文件中，MUST NOT 依赖额外覆盖层文件。不需要出站代理的部署 MAY 删除这些条目，此时 `CORE_NETWORKS` MUST NOT 包含 `token_ne_egress`，启用请求因门禁返回 `409`。Xray API 无认证并监听 `0.0.0.0:10085`，与 core 同在 `egress`；该网络内任何容器都可调用，这是显式接受的边界。
- Inputs: `ops/compose.yaml`、`ops/xray/bootstrap.json`、固定版本镜像。
- Outputs: 单例、无宿主暴露、未匹配流量进入 blackhole 的运行环境。
- covers: `../../prd.md#fr-25-上游出站代理xray-单例`

### REQ-EGR-002

- 支持的第三方协议 MUST 限于 HTTP CONNECT、SOCKS5、Shadowsocks（AEAD 与 `2022-blake3-*`）、VMess、VLESS、Trojan；到代理服务器的 TLS 由出站代理的 TLS 选项表达，不作为独立协议值。
- 传输网络 MUST 限于 `tcp`、`ws`、`grpc`、`httpupgrade`、`xhttp`；TLS 模式 MUST 限于 `none`、`tls`、`reality`。`xhttp` 的 `mode`/`extra`/XMUX 契约见 [`../proxy-subscription/SPEC.md`](../proxy-subscription/SPEC.md) 的 `REQ-PRX-007`；`mode`/`extra` 出现在非 `xhttp` 传输上 MUST 被拒绝。
- 未知协议、未知传输、未知 TLS 模式、或 `transport`/`tls` 对象中的未知字段 MUST 返回 `422` 并带字段路径；MUST NOT 做降级猜测。
- 出站代理凭据 MUST 用 `MASTER_KEY` 做 AES-256-GCM 加密，创建/更新时接收一次明文，之后只写不读；API 响应、日志、审计和 core 快照 MUST NOT 出现明文或密文。
- Inputs: 出站代理创建/更新载荷。
- Outputs: 通过封闭字段集校验的出站代理，响应只含 `has_credentials`。
- covers: `../../prd.md#fr-25-上游出站代理xray-单例`

### REQ-EGR-003

- 每个出站代理 MUST 在首次被启用或被上游绑定时分配一个来自 `XRAY_PROXY_PORT_MIN`–`XRAY_PROXY_PORT_MAX` 的稳定入站端口，持久化并在删除或绑定失败补偿释放后回收；从未被启用或绑定、因而从未分配端口的出站代理 MUST NOT 占用端口；端口一旦分配，停用或解绑后仍保留，只有删除或绑定失败补偿释放才释放；范围耗尽时请求失败并返回 `409 egress_port_exhausted`，且不得留下半启用出站代理。
- 分配 MUST 串行化，两个并发请求 MUST NOT 取得同一端口。
- 首次分配后，启用、停用、重新启用和订阅刷新 MUST NOT 重新分配端口；只有删除出站代理或绑定失败补偿释放才释放。
- 启用出站代理前 MUST 同时确认 `CORE_NETWORKS` 包含 `token_ne_egress` 且运行中的 core 容器实际已加入该网络；仅网络对象存在不构成通过。未满足时 MUST 返回 `409` 并拒绝启用。
- 出站代理被上游引用时删除 MUST 返回 `409`；禁用 MUST NOT 自动清空绑定。
- Inputs: 创建/启用/绑定/删除请求、`CORE_NETWORKS`、容器网络列表。
- Outputs: 稳定端口、可解释的 `409`。
- covers: `../../prd.md#fr-25-上游出站代理xray-单例`

### REQ-EGR-004

- 控制面 MUST 是 Xray 的唯一常规写入者，MUST 通过 `HandlerService`/`RoutingService` 增删 SOCKS5 入站、协议出站与 `inboundTag -> outboundTag` 路由规则；API 无认证，`egress` 内任何容器都可调用（见 `REQ-EGR-001`）。
- 路由规则 MUST 以完整规则集替换发布（单次调用、不追加），并在发布后用 `ListRule` 与 `TestRoute` 确认指向预期出站，才把出站代理标记为 `ready`。
- 控制面启动、Xray 重启与出站代理变更后 MUST 对账：补齐缺失项、移除不属于期望状态的 `egress:` 对象、验证路由。数据库是期望状态，Xray 配置文件不是事实来源。
- 处于 `swapping` 的出站代理其 `:staged` 出站属于期望状态，MUST NOT 被当作孤儿清理。
- 服务器、凭据、传输或 TLS 变更 MUST 按 `staged_added` → `route_staged` → `old_removed` → `stable_added` → `route_stable` → 删除 `:staged` 的顺序应用，路由 MUST 始终指向已存在的出站；失败时 MUST 记录所处阶段并在下一轮从该阶段继续。
- 交换序列之外的失败 MUST 让出站代理进入 `degraded` 并告警；MUST NOT 自动重启 Xray 作为常规配置手段，MUST NOT 回退直连或改用池外出站代理。
- Inputs: 数据库期望状态、Xray 运行态、Xray gRPC 响应。
- Outputs: 逐出站代理的 `ready`/`unchanged`/`swapping`/`degraded`/`disabled` 结果，以及「Xray 不可达」与「出站代理被拒绝」的区分。
- covers: `../../prd.md#fr-25-上游出站代理xray-单例`

### REQ-EGR-005

- core 快照 MUST 只携带 `egress_proxies[].id`、`endpoint`（`socks5h://<xray-host>:<inbound_port>`）与计算后的 `enabled`；MUST NOT 携带第三方协议、服务器地址或凭据。被上游绑定的出站代理 MUST 在绑定时已经取得端口，因此快照中的已绑定出站代理端点 MUST 非空。
- `egress_proxies` MUST 是快照的完整函数：仅包含至少被一个上游绑定的出站代理，仍被绑定的未退役不可用出站代理 MUST 保留但 `enabled=false`；MUST NOT 沿用上一份快照中的条目。
- `upstreams[].egress_proxy_ids` 非空时 MUST 逐项引用同一快照中的出站代理；池内仍被绑定但未退役的不可用成员 MUST 保留并置 `enabled=false`；已退役成员 MUST 在发布前从池中摘除，摘除后池为空的上游 MUST 被整条省略。发给未声明 `egress_proxy_pool` 的核心的单值形状 `upstreams[].egress_proxy_id` 非空时 MUST 引用同一快照中的出站代理，且该出站代理 MUST 出现在 `egress_proxies[]`。
- 快照的 `features.egress_proxy` 与上述字段 MUST 一致；不一致时 core 返回 `422` 并指向 `egress_proxies`、`upstreams[<index>].egress_proxy_ids`（数组形状）、`upstreams[<index>].egress_proxy_id`（单值形状）或 `upstreams[<index>].egress_selection`。
- 控制面 MUST NOT 向未在 `/meta` 声明 `egress_proxy` 的核心发送含代理绑定的快照：绑定代理的上游 MUST 连同其 `upstream_models`、`model_routes` 与 `upstream_policies` 关系被省略，而不是把绑定置空后保留。发布前违反该断言 MUST 以 `409 unsupported_feature` 拒绝。
- 只要部署中存在绑定代理的上游，未声明该能力的核心 MUST NOT 获得正权重，且 MUST 记录原因。多成员池的能力门禁、双形状互斥与单成员降级规则见 [`../egress-proxy-pool/SPEC.md`](../egress-proxy-pool/SPEC.md) 的快照与能力协商条款。
- 出站代理自身的运行态或配置变化只有改变了下发给该实例的 `egress_proxies[].enabled` 或 `endpoint` 时才推进配置 revision；`ready` ↔ `swapping` MUST NOT 推进；服务器、凭据、传输与 TLS 变更 MUST NOT 推进。上游池成员集合与 `egress_selection` 的变化不属本条，按 [`../egress-proxy-pool/SPEC.md`](../egress-proxy-pool/SPEC.md) REQ-EGP-007 递增。
- Inputs: 出站代理表、上游绑定、实例声明的能力、端口分配。
- Outputs: 逐实例快照与推送失败原因。
- covers: `../../prd.md#fr-25-上游出站代理xray-单例`

### REQ-EGR-006

- core MUST 以 `socks5h` 语义连接 Xray 入站：只把上游主机名交给 Xray，MUST NOT 本地解析该域名；上游 TLS 仍由 core 端到端校验。
- 绑定代理池的上游 MUST 只在池内至少一个成员 `enabled=true` 时成为候选，并只在可用且不在冷却的成员中选路。池内没有任何启用成员，或该实例未开启 `features.egress_proxy` 时 MUST NOT 成为候选；成员全部在冷却时该上游仍对 `/v1/models` 可见，但请求前门控 MUST 以 `proxy_cooling` 排除它，没有其他候选时请求返回 503。MUST NOT 回退直连或改用池外代理。
- 绑定代理时 `connect_timeout_ms` MUST 覆盖 SOCKS5 握手与经隧道完成的上游 TLS 握手。
- 提交前的代理连接或 SOCKS5 握手失败 MUST 按可重试连接错误处理（`connect_error`）；提交后的中断 MUST 记为 `aborted` 或 `upstream_stream_error` 终态，不重试、不回退。
- 用量事件 MUST 记录产生终态那一次尝试的 `egress_mode`（`direct`/`proxy`）与 `egress_proxy_id`；`attempt_count == 0` 的事件 MUST 同时省略两者。
- Inputs: 快照中的 `egress_proxies`、上游绑定、请求与重试结果。
- Outputs: 实际出口、候选集合、用量归属。
- covers: `../../prd.md#fr-25-上游出站代理xray-单例`

### REQ-EGR-007

- 控制面 MUST 校验并持久化用量事实中的 `egress_mode`/`egress_proxy_id` 对：`proxy` 要求非空出站代理 ID，`direct` 要求为空，出站代理 ID 非空时模式必须为 `proxy`，且 `attempt_count == 0` 的事件不得携带任一字段。
- `/api/requests` 的列表与详情 MUST 返回该对，供管理面展示出站方式。
- 历史用量 MUST 保留原 `egress_proxy_id`；删除出站代理、禁用或改绑 MUST NOT 重写历史归因与费用。
- Inputs: core 上报的事件、请求查询。
- Outputs: 与契约一致的用量事实和查询响应。
- covers: `../../prd.md#fr-25-上游出站代理xray-单例`

### REQ-EGR-008

- `系统 -> 代理` 页面 MUST 提供「添加的代理」与「全部代理」两个列表；添加列表只含手工创建/批量导入的出站代理，全部列表汇总所有来源并支持关键字、来源（手工添加 + 每个订阅）、协议和状态筛选。两表都必须显示运行态、交换阶段、入站端口和绑定上游；订阅节点可编辑别名、启停和测试，手工代理可编辑、启停、测试和删除。Upstreams 页 MUST 只保留池成员多选、`egress_selection` 选择器和跳转链接，不再承载完整代理列表。
- 出站代理编辑器 MUST 只接受枚举化的协议、传输与 TLS 选项，并按所选组合显示相关字段；密钥输入 MUST 只写不读，提交后立即清空且不进入客户端状态。
- 上游 MUST 可选绑定出站代理池，并选择 `sticky`/`lru`/`load_balance` 之一；池内成员全部不可用（禁用、`missing` 或 `degraded`）时 MUST 显示不可用并保持绑定，MUST NOT 呈现为直连。
- 停用仍被引用的出站代理前 MUST 显示受影响上游并确认；删除被引用出站代理 MUST 直接呈现 `409`，不弹确认框。
- 请求详情 MUST 展示出站方式。
- Inputs: 代理 API、上游 API、请求查询。
- Outputs: 可操作的管理界面。
- covers: `../../prd.md#fr-12-管理-web`

### REQ-EGR-009

- 指标 MUST 覆盖每出站代理可用性、Xray API 应用/对账结果、代理请求数与连接错误；标签 MUST 有界且 MUST NOT 包含凭据、服务器地址或实例标识。
- Grafana 仪表盘 MUST 包含出站代理面板。
- 用量、错误消息、日志与审计 MUST NOT 记录代理凭据。
- Inputs: 对账结果、用量事件。
- Outputs: 可抓取的指标与可导入的仪表盘。
- covers: `../../prd.md#fr-13-prometheus-与-grafana`

## Verification

### VER-EGR-001

- Method: 静态检查与配置装载。
- covers: `REQ-EGR-001`
- Pass condition: `ops/xray/bootstrap.json` 通过 xray 自身的 `infra/conf/serial` 装载，且出站列表只有 `blackhole`；启用出站代理时，`ops/compose.yaml` 的 `xray` 服务无 `ports`、网络仅 `egress`，且不存在单独的覆盖层 compose 文件；`python3 ops/scripts/check.py` 通过（该脚本接受含/不含 Xray 的两种自洽形态，拒绝混搭）。

### VER-EGR-002

- Method: `server/internal/xray` 单元测试（`bufconn` 上的假 gRPC 服务）。
- covers: `REQ-EGR-004`
- Pass condition: 六步交换的调用顺序与契约一致；`old_removed` 失败时结果停在 `route_staged`、路由指向存在的 `:staged` 出站、出站代理仍有效；对账保留 `swapping` 出站代理的 `:staged` 并清除其他 `egress:` 孤儿；`AddRule` 被接受但未生效时验证失败并降级；规则重复发布不产生重复规则。

### VER-EGR-003

- Method: `core/tests/egress.rs` 与 `server/internal/usage` 测试。
- covers: `REQ-EGR-006`、`REQ-EGR-007`
- Pass condition: 进程内假 SOCKS5 监听器观察到未解析的上游主机名；禁用出站代理时请求返回 `503 no_upstream_available` 且直连上游零命中；混合重试只记录终态尝试的出口；`attempt_count = 0` 省略两字段；代理连接失败归类为 `connect_error`；服务端拒绝不成对的字段组合。

### VER-EGR-004

- Method: `server/internal/httpapi` 与 `server/internal/store` 测试，以及真库往返。
- covers: `REQ-EGR-002`、`REQ-EGR-003`
- Pass condition: 封闭字段集的 `422` 带字段路径；重复名称或手工身份 `409`；删除被引用出站代理 `409`；未加入 `egress` 网络时启用 `409`；端口在首次启用或绑定时分配一次并跨停用/启用复用；范围耗尽 `409`；响应不含凭据；`/test` 只返回状态、耗时与错误分类。

### VER-EGR-005

- Method: 真实控制面、核心与假代理的端到端脚本。
- covers: `REQ-EGR-006`
- Pass condition: mock 代理观察到绑定上游的连接且目标主机名未被本地解析；SOCKS5 端点停止时请求失败、上游零连接、终态为可重试连接错误；端点恢复后无需重启 core 即恢复。

## Related ADRs

- [ADR 0013：运行时管理的核心生命周期](../../adr/0013-runtime-managed-core-lifecycle.md)
- [ADR 0026：代理订阅库存复用出站代理并延迟分配端口](../../adr/0026-proxy-subscription-inventory-reuses-egress-profiles.md)

## Visual Evidence

- None

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- `../../prd.md`
- `../../architecture.md`
- `../../protocol.md`
- `../../api.md`
- `../../../openapi.yaml`
