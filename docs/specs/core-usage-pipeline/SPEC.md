# Core 用量链路：挂载不变式与配置获取健壮性

> 本文件是主题的长期需求契约。实现覆盖与 rollout 事实写在 `IMPLEMENTATION.md`；生命周期与变更背景写在 `HISTORY.md`。

## Context and Scope

- Context: core 的用量记账链路（请求终态 → 私有 **Usage spool** → 控制面批量确认）此前只在“启动时已应用配置快照”成立时才挂载。2026-12-02 一次 core 部署中启动拉取未取得配置，spool 与用量观察者从未创建；随后由控制面推送到达的配置也不会补挂。实例因此以“能代理、不记账”的降级状态持续接流量约 3.3 小时、约 1 万次请求，且没有任何告警。
- In scope: 记账链路挂载不变式、启动与周期配置拉取的失败兜底、运行期追加失败的计数、状态/指标/控制面与实时视图的可观测性、控制面启动 core 容器时的实例行提交顺序、对应回归验证。
- Out of scope: 异步 writer/有界队列重构（当前观察者在请求终态同步 `fsync` 写 spool，与 ADR 0003 的异步描述不一致，另行登记）；丢失窗口的历史回补；obs 栈告警规则；spool 文件格式与用量摄入语义；配置快照 schema 版本变更。

## Terms and Interfaces

- **Spool attachment**（挂载）：core 进程在可接受数据面流量前已打开自己的 **Usage spool**，因而具备记录每个请求终态用量的状态；未挂载的实例不得接流量。见 `../../../GLOSSARY.md`。
- **Usage spool**、**Replay**：按 `../../../GLOSSARY.md` 的定义使用。
- Interfaces: `GET /internal/v1/config`、`PUT /internal/v1/config`、`GET /internal/v1/status`、`PUT /internal/v1/cores/{instance_id}/heartbeat`、`POST /internal/v1/usage/batch`、`GET /api/cores`、`live.system`、`token_ne_core_spool_*`。

## Requirements

### REQ-UPL-001

- core 进程 MUST 在开始监听并接受 `/v1*` 请求之前完成 spool 打开与用量观察者挂载；挂载 MUST NOT 以启动时存在配置快照为前置条件。
- 启动时 spool 限额 MUST 取文档默认值；首次成功应用配置后 MUST 收敛为配置中的 `usage.spool.*`。
- Inputs: `CORE_STATE_DIR`、启动参数、pull/push/override 任一路径到达的配置。
- Outputs: `CORE_STATE_DIR/spool/` 存在，且每个请求终态产生一条未确认事件。
- covers: `../../adr/0031-core-usage-attachment-invariant.md`

### REQ-UPL-002

- 启动阶段 spool 无法创建或打开时，进程 MUST 以非零状态退出；MUST NOT 在没有 spool 的情况下进入 ready 或监听数据面端点。
- Inputs: 状态目录权限、磁盘容量、路径错误。
- Outputs: 容器不 ready，失败原因进入日志。
- covers: `../../adr/0031-core-usage-attachment-invariant.md`

### REQ-UPL-003

- 请求终态的 spool 追加失败 MUST NOT 阻塞、拒绝或中断代理响应，MUST NOT 使实例退出。
- 每条未进入 spool 的事件 MUST 计入 `spool.dropped_total` 与 `token_ne_core_spool_dropped_total`，并产生含原因的 WARN 日志。
- 容量淘汰 MUST 沿用 `max_bytes`、`max_age_hours`、`min_free_bytes` 策略，并同样计入丢弃。
- Inputs: 磁盘满、单事件超限、写入错误。
- Outputs: 响应正常完成，丢弃计数与日志可观测。
- covers: `../../spool.md`

### REQ-UPL-004

- 启动拉取与周期条件拉取的任何失败（网络错误、非 200、响应读取失败、解析失败、签名或 ETag 不匹配）MUST 在内存无快照时尝试本地加密缓存。
- 每次失败 MUST 记录 WARN，并包含结果类别（HTTP 状态码或错误类别）；MUST NOT 静默丢弃失败结果。
- 冷启动且无有效缓存时实例 MUST NOT ready。
- Inputs: `GET /internal/v1/config`。
- Outputs: 缓存来源的配置，或明确的 not-ready 状态与日志。
- covers: `../../adr/0003-core-config-and-usage-boundary.md`

### REQ-UPL-005

- 任一路径成功应用配置 MUST NOT 解除或替换已挂载的 spool 与观察者；若实现选择延迟挂载，则 `apply` 成功 MUST 蕴含挂载成功，不允许出现“配置已应用但未挂载”的实例。
- Inputs: pull、push、manual override 的配置应用。
- Outputs: 挂载状态一旦成立即在进程生命周期内保持。
- covers: `../../adr/0031-core-usage-attachment-invariant.md`

### REQ-UPL-006

- `GET /internal/v1/status` 与 heartbeat payload MUST 暴露 `spool.attached`（布尔），两处字段集 MUST 完全一致；该加性字段 MUST NOT 提升 `config_schema_version`。
- core `/metrics` MUST 暴露 `token_ne_core_spool_attached`（0/1）。
- 控制面 `GET /api/cores` MUST 透传挂载状态；`live.system` 的 spool 摘要与 `/live` 运行态 MUST 能区分“未挂载”和“已挂载但为空”。
- Inputs: 心跳、status、core 指标、控制面实例视图。
- Outputs: 可查询、可告警的挂载状态。
- covers: `../../protocol.md`

### REQ-UPL-007

- 控制面任何启动 core 容器的路径（部署、reconcile、恢复）MUST 在容器启动前提交包含 `id`、`version`、`address`、`state` 的 `core_instances` 行，使 core 启动后的首次配置拉取可见该实例。
- 例外仅为读取运行中元数据（协议版本、能力）而启动的探测容器：该容器 MUST 权重为 0、不得接流量，实例行 MUST 在其接流量前提交。
- Inputs: `runtime.go` 的 reconcile 路径、`deployment.go` 的部署路径。
- Outputs: 启动拉取不再因未提交实例行返回 404。
- covers: `../../adr/0013-runtime-managed-core-lifecycle.md`

## Verification

### VER-UPL-001

- Method: core 集成测试：无配置启动，随后通过 `PUT /internal/v1/config` 推送配置，再发起一次代理请求。
- covers: `REQ-UPL-001`、`REQ-UPL-005`
- Pass condition: 监听前 spool 目录已存在；配置应用后 spool 未被重建；请求终态后 spool 出现一条未确认事件。

### VER-UPL-002

- Method: 以只读状态目录启动 core。
- covers: `REQ-UPL-002`
- Pass condition: 进程非零退出，未监听 `/v1*`，日志含打开失败原因。

### VER-UPL-003

- Method: 将 spool 写满或构造超过 `segment_bytes` 的单事件，再发起请求。
- covers: `REQ-UPL-003`
- Pass condition: 请求正常完成；`spool.dropped_total` 增长；WARN 含原因。

### VER-UPL-004

- Method: 让 `GET /internal/v1/config` 分别返回 404、409、500 与连接错误，在有缓存和无缓存两种条件下验证。
- covers: `REQ-UPL-004`
- Pass condition: 有缓存时使用缓存并 WARN 含类别；无缓存时 not ready；不存在静默失败路径。

### VER-UPL-005

- Method: 对同一实例连续应用相同与不同 revision 的配置。
- covers: `REQ-UPL-005`
- Pass condition: spool 与观察者保持挂载，已写事件不丢失。

### VER-UPL-006

- Method: 契约测试比对 status 与 heartbeat 字段集；断言 `/api/cores` 透传；`/live` 运行态组件测试。
- covers: `REQ-UPL-006`
- Pass condition: `spool.attached` 在两处一致；未挂载实例在 API 与 UI 上可区分。

### VER-UPL-007

- Method: 使用 fake Docker 驱动 reconcile，记录“实例行可查询”与“容器 Start”的先后。
- covers: `REQ-UPL-007`
- Pass condition: 部署与 reconcile 的服务启动前实例行已提交；元数据探测容器保持权重 0。

## Related ADRs

- [ADR 0003](../../adr/0003-core-config-and-usage-boundary.md)
- [ADR 0008](../../adr/0008-core-private-usage-spool.md)
- [ADR 0013](../../adr/0013-runtime-managed-core-lifecycle.md)
- [ADR 0031](../../adr/0031-core-usage-attachment-invariant.md)

## Visual Evidence

- None

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- `../../spool.md`
- `../../protocol.md`
