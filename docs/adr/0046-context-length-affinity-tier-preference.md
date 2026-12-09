# Context-length affinity tier preference

自动亲和绑定在 `last_resort` 上会无条件让位，而 `standard` 永远不会主动升到 `primary`；这忽略了 prompt cache 的收益随上下文增长而增加的事实。我们决定用 **Observed context tokens**（最近一次完整成功请求的 `usage.input`，按 **Conversation-model binding** 持久化）作为门槛：存在更高档候选时，`last_resort` 在不超过兜底阈值（默认 100k）时让位，`standard` 在不超过普通阈值（默认 50k）时升级到 `primary`；两个阈值独立、包含边界、全局配置，缺失观测值时退回旧行为。`standard → primary` 使用新的 `tier_preference` 来源；人工绑定、`blocked`、`disabled`、Fresh assignment 与失败换绑不受影响。快照以增量可选 `affinity_preferences` 字段下发，不升 schema，旧 core 忽略并保持旧行为。

## Considered options

- 请求体估算：无需持久化，但误差大且与真实 token 口径不一致；只在未来需要覆盖观测滞后时作为补充。
- 内置 tokenizer：精确，但引入模型相关依赖和热路径成本。
- 升 schema 4：门禁更严格，但旧 core 在升级前无法应用偏好；增量可选字段已足够。
- 复用 `fault_failover`：改动更小，但 Live 会把正常档位升级显示成故障接管。

## Consequences

- 阈值比较的是上一次完整成功的输入 token；当前请求增长跨过阈值时仍可能按旧值移交。
- 观测异步落库，跨 core 在写入完成前可能读到上一个值；接受一次观测的最终一致。
- 旧绑定没有观测值时保持旧行为，下一次完整成功后进入新规则。
- 禁入与关闭不进入候选，因此不受阈值影响；手动绑定仍是硬约束。
