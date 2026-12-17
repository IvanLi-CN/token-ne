# Upstream binds a pool of egress proxies with a selection policy

上游与**Egress proxy** 的基数是列的形状决定的：`upstreams.egress_proxy_id` 是一个可空外键（`server/migrations/00012_egress_proxies.sql:27`），没有连接表，因此「一个上游一个代理」不是校验结果，而是无法表达更多。代理订阅会带来大量节点，运维希望单个上游把流量摊到多条代理上，并且在某一条死掉时不至于整个上游失去候选；同时不允许因此引入上游健康评分。`docs/prd.md:598` 与 `docs/specs/egress-proxy/SPEC.md:11` 现在把负载均衡、故障转移与按请求切换代理明确列为 out of scope，本 ADR 反转这三处声明。

## Decision

- 新增连接表 `upstream_egress_proxies(upstream_id, proxy_id)`，迁移后删除 `upstreams.egress_proxy_id`。**出站代理池**为空表示直连；直连不是池成员；池非空的上游永不回退直连。
- 上游新增 `egress_selection`，取值 `sticky`（默认）、`lru`、`load_balance`：
  - `sticky`：上游全局作用域，选定后一直使用，代理侧连续失败 2 次才换。
  - `lru`：上游全局作用域，每条请求取最久未用的可用且不在冷却的成员（按 core 本地的最近使用时间，并列按稳定 id）。
  - `load_balance`：**会话作用域**——`(上游, 亲和键)`，新键取最久未用的可用且不在冷却的成员后为该键粘住，本键连续失败 2 次才换。
- 三者都以 LRU 时间戳挑起点。不引入手工顺序、权重或健康评分；「优先 A 再 B」是档位语义，不属于这一层。
- 只有**代理侧失败**计入连续计数：SOCKS5 握手失败、`407`、建连超时、隧道重置，即发出任何上游请求字节之前可归因于代理的失败；上游返回的 `4xx`/`5xx` 不计。成功一次清零，阈值连续 2 次。
- 命中后该成员进入 **Proxy cooldown**：60 秒起步，重复命中指数退避至 300 秒封顶，到点直接回池，不探测、不评分。
- 选择状态在 core 本地：最近使用时间按成员记录，`sticky` 的粘住绑定按 `upstream_id`，`load_balance` 的粘住绑定按 `(upstream_id, 亲和键)`；连续失败计数按 `(作用域键, proxy_id)`，冷却按成员全局生效。不落库、不跨 core 共享、重启丢失，与 **Candidate fault** 同构。
- 请求内：仅在未发出任何字节前的失败允许同一候选的下一次尝试改用池内另一个成员，**Attempt budget** 不变；提交后一律不换代理、不换出口 IP。
- 门控：任一成员可用且不在冷却即仍产生候选；成员全部不可用才不再产生候选并沿用 `503 no_upstream_available`。成员全部在冷却时上游仍可见，但请求在转发前以 `proxy_cooling` 排除，没有其他候选时同样返回 503。退役或删除的成员从池中摘除，上游继续运行。
- 快照新增能力 `egress_proxy_pool`。声明该能力的 core 收到 `upstreams[].egress_proxy_ids` 与 `egress_selection`；未声明的 core 仅当池大小为 1 时降级为单值 `egress_proxy_id`，多成员上游整体摘除。两种形状互斥，不升快照 schema 主版本。
- 控制面自己的出站（目录同步、上游连通性测试、代理自测）固定使用池内第一个可用成员，不复制数据面的选路状态，并在响应与日志中带上实际使用的成员。
- 观测沿用现有的 per-attempt `egress_proxy_id`；不新增 usage 维度、不新增指标。live 视图与上游卡片改为展示池成员及各自状态（可用 / 冷却中 / 已退役）。

## Alternatives rejected

- 用户手工顺序：三个预设都不需要人工优先级，而且会让 LRU 名不副实。
- 「会话作用域 + 固定优先」当负载均衡：所有新会话都挑同一个首成员，摊不开，退化成没有意义的粘性。
- 控制面持久化选择状态：能得到跨 core 一致，但需要新表、热路径调用与快照广播，与「连续失败才换」的惰性口径不成比例。
- 全局上游健康熔断：越过 `docs/prd.md:258` 的「第一期不做上游健康评分」边界，且单次失败会误伤其他会话。
- 权重：与 **Binding tier** 的排序语义冲突，且引入需要持续校准的参数。
- 把直连作为池成员：「绑了代理就永不回退直连」是现有不变量，混合模式会让「有没有代理」无法再从池是否为空推断。

## Consequences

- `upstreams.egress_proxy_id` 迁移进连接表并删除；`PurgeEgressProxy`、`ReleaseEgressPort`、端口预留、`needsUpstreamPort`、live 候选查询、`upstreamTransport`、快照校验全部改成集合语义。
- 池大小为 1 的上游行为不变，默认 `sticky` 与今天等价；这是迁移的兼容面。
- 多成员上游在未声明 `egress_proxy_pool` 的 core 上没有候选，而不是被降级成单代理。
- 多 core 部署下「当前成员」不共享：不同 core 可能同时选中不同成员，同一会话可能在重启后换一次出口 IP。这是接受的残余风险，与 Candidate fault 的既有口径一致。
- `lru` 下同一会话的相邻请求可能来自不同出口 IP；这是该预设的定义行为，不是缺陷。
- 控制面选路与数据面策略解耦：目录同步与连通性测试保持确定性、可测。