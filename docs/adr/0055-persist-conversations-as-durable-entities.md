# 会话改为持久化实体，OMP 元数据由可选插件补入

Status: accepted

## Context

token-ne 的「会话」当前是实时工作集视图：`(downstream_key_id, prompt_cache_key)` 聚合只覆盖在途与最近 5 分钟终态事件，状态全在控制面内存，离开窗口即消失，且明确不提供历史会话页（`realtime-dashboard` REQ-LIVE-006/010/021、`navigation-ia` REQ-NAV-004）。这让「同一 OMP 会话现在在做什么、做过什么」在窗口外不可见。

OMP 19.4.1 只在请求头发送 `X-Session-Id`（值等于 OMP 会话文件 UUID），core 已在显式缓存/粘性键缺失时回退读取它（ADR 0032）。因此网关本就能把 OMP 请求归到一个稳定会话键，但不知道这个键是不是 OMP 会话，也没有标题、目录、模型、状态等客户端侧信息。OMP 支持进程内扩展模块，可作为可选插件分发（marketplace / npm），能读取会话头与生命周期事件并回调网关。

## Considered Options

- 维持工作集视图，仅在前端增加 OMP 标记：改动最小，但窗口外仍然丢失，且无法回答「历史会话」问题。
- 会话持久化到 `conversations` 表，网关增量维护用量计数，OMP 插件上报富元数据：需要新表、新 scope、新插件包，但会话实体与客户端元数据解耦，通用客户端也受益。
- 让插件直接写会话表（含用量）：把计费口径交给客户端，与「网关是记账权威」的边界冲突，且插件离线时丢数据。
- 从会话 JSONL 文件回灌：破坏「控制面不读客户端磁盘」「非 prompt 归档」边界，且多机部署无法覆盖。

## Decision

引入持久会话实体，键沿用 `(downstream_key_id, session_key)`，其中 `session_key` 是既有的归一化 `prompt_cache_key`，显式键缺失时回退 `X-Session-Id`。

- 网关终态事件在摄入事务内增量维护会话行的请求/成功/失败计数、token 分项、费用与首末请求时间；计费口径仍只由网关决定。
- 新增可选 OMP 插件，通过 `POST /api/conversation-reports` 以新的 `conversations:write` System API Key scope 上报会话元数据（标题、目录基名、模型、状态、agent 类型与名称、上下文占用）。插件报告先按 `omp_session_id` 暂存，命中 `session_key` 时合并；插件缺失时只退化为网关派生的持久会话。
- 会话页 `/live/sessions` 在既有工作集列表旁新增持久会话区块；工作集实时视图保留为实时范围，持久区块跨时间窗口。新增 SSE topic `live.sessions` 提供持久列表快照与增量，`live.conversations` 语义不变。

会话行不保存正文、标题默认只取用户显式设置的标题、目录默认只取基名；会话保留期默认 30 天并纳入既有归档/保留语义。

## Consequences

- `realtime-dashboard` 的 REQ-LIVE-006/010/021/027 与 `navigation-ia` 的 REQ-NAV-002/004/011 中「只在内存」「只来自工作集」「无历史会话」的条款由 `conversation-persistence` 取代；工作集视图与亲和行为本身不变。
- `X-Session-Id` 只是最后回退：客户端发显式 `prompt_cache_key` 时 `session_key ≠ OMP UUID`，插件报告无法关联到用量行，只能显示为「无 OMP 元数据」；依赖 OMP 保持默认发送 `X-Session-Id`。
- 同一 OMP 会话若切到不同下游 Key，会产生多行会话（按 Key 隔离的安全模型），不跨 Key 合并。
- 新增一个可选分发包与一个最小写 scope；不安装插件不影响既有网关行为。
- 会话表写入并入摄入路径，需要在摄入失败与重放时保持幂等；计数为增量 upsert，超出 `usage_events` 保留期后卡片仍可显示累计。
