# 会话亲和 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；内部接口与存储以 `./contracts/affinity.md` 为准。这里记录实现覆盖、验证命令与 rollout 事实。

## Current Status

- Implementation: 未开始
- Lifecycle: active
- Catalog note: 需求契约已落；绑定表、内部协议、core 缓存、功能开关与 Live 人工控制待实现。

## Implementation Coverage

| 需求 | 状态 | 实现与证据 |
| --- | --- | --- |
| REQ-AFF-001 | 未开始 | 待新增 core 亲和键提取与端点范围限制。 |
| REQ-AFF-002 | 未开始 | 待新增两级绑定存储与解析顺序。 |
| REQ-AFF-003 | 未开始 | 待实现完整终态成功判定与首次成功写入。 |
| REQ-AFF-004 | 未开始 | 待实现人工绑定、清除 fallback 与 reset 事务。 |
| REQ-AFF-005 | 未开始 | 待实现亲和排序与绑定优先尝试序列。 |
| REQ-AFF-006 | 未开始 | 待实现故障接管与临时失败区分。 |
| REQ-AFF-007 | 未开始 | 待实现 core 有界 LRU 亲和缓存。 |
| REQ-AFF-008 | 未开始 | 待实现 resolve/observe 与 CAS。 |
| REQ-AFF-009 | 未开始 | 待实现异步预热与预算。 |
| REQ-AFF-010 | 未开始 | 待实现失效推送、配置 epoch 与 correction 收敛。 |
| REQ-AFF-011 | 未开始 | 待实现控制面降级与 observe 丢弃计数。 |
| REQ-AFF-012 | 未开始 | 待实现 30 天保留清理与上游删除约束。 |
| REQ-AFF-013 | 未开始 | 待注册 `routing.conversation_affinity`、能力声明与快照字段。 |
| REQ-AFF-014 | 未开始 | 待新增用量字段、界面展示与指标。 |
| REQ-AFF-015 | 未开始 | 待实现 Live 会话详情亲和区域与三个操作。 |
| REQ-AFF-016 | 未开始 | 待实现内部认证、审计与敏感字段约束。 |

- Requirement coverage: 0 / 16 已实现；16 未开始；0 阻塞。
- Verification commands: 尚未执行；实现落地后需覆盖 core 单元/集成测试、控制面 HTTP 与存储测试、Web 组件测试、`openapi.yaml` 校验与 demo 场景。
- Rollout facts:
  - 新增迁移：亲和三表与 `usage_events` 三个可空列；不改变既有行。
  - 配置快照新增可空字段，不改变 `config_schema_version`；旧 core 忽略。
  - core 新增 `conversation_affinity` 能力声明；未声明的实例不接收启用标志。
  - 内部协议新增四个端点，仅控制面网络可达。

## Coverage / rollout summary

- 待实现：绑定存储与事务、core 缓存、内部 resolve/observe/snapshot/invalidate、确定性排序、人工控制与观测。
- 发布顺序：先落存储与内部协议 → core 缓存与排序 → 控制面功能开关与人工 API → Live 界面 → 文档与 demo 证据。
- 回退：关闭 `routing.conversation_affinity` 即恢复原稳定候选顺序；绑定数据保留，不删除。

## Remaining Gaps

- `openapi.yaml`、`docs/api.md`、`docs/protocol.md` 的接口细节需在实现阶段与代码同步。
- Web demo 尚未提供亲和详情场景。
- 真实多 core 环境下的缓存收敛与预热指标需要部署验证。
- 核心在控制面不可达且尚未预热/解析到人工绑定时无法执行硬约束；请求按 fresh 继续并记录 `affinity_manual_unknown`，该离线窗口需要部署验证与告警阈值。

## Related Changes

- None

## References

- `./SPEC.md`
- `./contracts/affinity.md`
- `./HISTORY.md`
