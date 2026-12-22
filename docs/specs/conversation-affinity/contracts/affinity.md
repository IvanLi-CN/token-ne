# 会话亲和内部接口与存储

本文件是 `../SPEC.md` 的接口契约。字段名、枚举与约束以本文件为准；实现不得新增未在此登记的取值。

## 1. 存储

### 1.1 `conversation_affinity_epochs`

每个 **Affinity key** 一行；缺失按 epoch `0` 解释。

```sql
create table conversation_affinity_epochs (
  downstream_key_id uuid not null references downstream_api_keys(id) on delete cascade,
  prompt_cache_key text not null check (char_length(prompt_cache_key) between 1 and 256),
  epoch bigint not null default 0 check (epoch >= 0),
  updated_at timestamptz not null default now(),
  primary key (downstream_key_id, prompt_cache_key)
);
```

亲和键本身就是管理 URL 的寻址键：详情页与 scoped 记录直接使用 `(downstream_key_id, prompt_cache_key)`，不引入指纹、注册表或额外映射表。任何持有归一化亲和键的会话都可解析，包括不在工作集、从未 observe 或没有绑定的会话；工作集与绑定只影响展示数据，不构成解析门槛。无 epoch 行按 `epoch=0` 返回空绑定快照；只有 `downstream_key_id` 本身不存在时返回 `404`。

### 1.2 `conversation_affinity_fallbacks`

会话级人工回退绑定；自动路由不得写入。

```sql
create table conversation_affinity_fallbacks (
  downstream_key_id uuid not null,
  prompt_cache_key text not null check (char_length(prompt_cache_key) between 1 and 256),
  upstream_id uuid not null references upstreams(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (downstream_key_id, prompt_cache_key),
  foreign key (downstream_key_id, prompt_cache_key)
    references conversation_affinity_epochs(downstream_key_id, prompt_cache_key) on delete cascade
);
```

### 1.3 `conversation_affinity_bindings`

对话模型精确桶。

```sql
create table conversation_affinity_bindings (
  downstream_key_id uuid not null,
  prompt_cache_key text not null check (char_length(prompt_cache_key) between 1 and 256),
  resolved_model_id text not null references models(model_id) on delete cascade,
  requested_model text not null,
  upstream_id uuid not null references upstreams(id) on delete restrict,
  source text not null check (source in ('automatic', 'manual_seed')),
  generation bigint not null default 1 check (generation > 0),
  last_input_tokens bigint check (last_input_tokens is null or last_input_tokens >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  primary key (downstream_key_id, prompt_cache_key, resolved_model_id),
  foreign key (downstream_key_id, prompt_cache_key)
    references conversation_affinity_epochs(downstream_key_id, prompt_cache_key) on delete cascade
);

create index conversation_affinity_bindings_upstream
  on conversation_affinity_bindings (upstream_id);
create index conversation_affinity_bindings_last_used
  on conversation_affinity_bindings (last_used_at desc);
create index conversation_affinity_epochs_updated
  on conversation_affinity_epochs (updated_at);
```

### 1.4 `conversation_affinity_observations`

observe 幂等账本，每个 `(instance_id, observation_id)` 一行；`observation_id` 由输入 `(instance_id, request_id)` 派生；不是历史记录。

```sql
create table conversation_affinity_observations (
  instance_id uuid not null,
  observation_id uuid not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (instance_id, observation_id)
);

create index conversation_affinity_observations_created
  on conversation_affinity_observations (created_at);
```

控制面 MUST 定期删除早于 7 天的 observation；该窗口足以覆盖异步 observe 的重试与重复上报。无 fallback 且无精确桶的 epoch 行 MUST 在 37 天后清理，保留窗口覆盖 observation 重试。

输入的 `request_id` 是 1–128 字符的不透明幂等标识；存储层用 `(instance_id, request_id)` 派生 `observation_id` UUID 主键，因此客户端关联 ID 的形状不影响去重。

`requested_model` 只供展示与审计，不参与匹配。删除上游受 `on delete restrict` 约束：管理端 MUST 在同一事务内先删除该上游的 `automatic` 精确桶；存在 fallback 或 `manual_seed` 精确桶时 MUST 返回 `409`，要求操作者先清除或改绑，不产生悬空引用。

### 1.5 人工事务

- 绑定：`upsert epochs`（`epoch = coalesce(epoch, 0) + 1`）→ `upsert fallback` → `update conversation_affinity_bindings set upstream_id = $target, source = 'manual_seed', generation = generation + 1, updated_at = now()` 覆盖该亲和键全部精确桶。
- 清除 fallback：先锁定并推进 epoch → `delete fallback` → `update ... set source = 'automatic'` 覆盖该亲和键全部 `manual_seed` 行。
- 完整 reset：先锁定并推进 epoch → `delete fallback` → `delete bindings`。保留 epoch 行，旧观察不得重新创建已清除的绑定。
- 三个操作均在一个事务内完成，并写一条管理审计。

### 1.6 自动写入

首次自动/`manual_seed` 精确桶写入前，若 epochs 行不存在，必须在同一事务内插入 `epoch = 0` 的 epochs 行；该写入不得推进 epoch。`fault_failover` 替换必须同时匹配当前 epoch 与观察 generation，并在同一事务内递增 generation。

## 2. 配置字段

```json
{
  "features": { "conversation_affinity": true },
  "affinity_manual_epoch": 7,
  "affinity_preferences": {
    "last_resort_max_context_tokens": 100000,
    "standard_max_context_tokens": 50000
  }
}
```

- `features.conversation_affinity`：功能注册默认启用；配置快照字段缺失按 `false`（旧 core 兼容）。只有 `/internal/v1/meta` 声明 `conversation_affinity` 的实例才允许为 `true`。
- `affinity_manual_epoch`：可选非负整数，缺失按 `0`；人工绑定、清除 fallback 与完整 reset 必须推进它；自动绑定不得推进。
- `affinity_preferences`：可选对象，两个字段均为 10000–10000000 的整数；缺失时核心保持功能引入前的行为（兜底总是让位、普通不升级）。只在 `features.conversation_affinity=true` 时携带。
- 这些字段都不改变 `config_schema_version`；旧核心忽略未知字段。

## 3. 内部 API

所有端点使用现有控制面 Token、`X-Token-Ne-Protocol-Version: 1` 与 `X-Token-Ne-Request-Id` 认证，错误使用协议统一错误信封。

### 3.1 `POST /internal/v1/affinity/resolve`

请求：

```json
{
  "instance_id": "uuid",
  "downstream_key_id": "uuid",
  "prompt_cache_key": "string",
  "resolved_model_id": "string",
  "requested_model": "string|null"
}
```

响应 `200`：

```json
{
  "epoch": 3,
  "fallback": {
    "upstream_id": "uuid",
    "updated_at": "date-time"
  },
  "exact": {
    "upstream_id": "uuid",
    "generation": 2,
    "source": "automatic|manual_seed",
    "last_input_tokens": 12345,
    "last_used_at": "date-time"
  }
}
```

`fallback` 与 `exact` 可为 `null`。只读：不创建行、不推进 generation、不更新 `last_used_at`。

### 3.2 `POST /internal/v1/affinity/observe`

请求：

```json
{
  "instance_id": "uuid",
  "request_id": "opaque 1-128 character idempotency token",
  "downstream_key_id": "uuid",
  "prompt_cache_key": "string",
  "resolved_model_id": "string",
  "requested_model": "string",
  "upstream_id": "uuid",
  "observed_epoch": 3,
  "observed_generation": 2,
  "affinity_source": "fresh|exact|manual|fault_failover|temporary_failover|tier_preference",
  "complete_success": true,
  "input_tokens": 12345
}
```

`observed_generation` 是 resolve 返回的精确桶 generation；只要 resolve 时存在精确桶就必须携带，包括 fault failover；仅当 resolve 时没有精确桶才为 `null`。Core 只发送 `complete_success=true` 的 observe；`false` 调用返回 `not_complete_success`，不写绑定，仅保留幂等账本。

响应：

```json
{
  "applied": true,
  "reason": "created|confirmed|replaced|not_complete_success|temporary_failover|stale_epoch|generation_conflict|unknown_binding|fallback_mismatch",
  "epoch": 3,
  "fallback": { "upstream_id": "uuid", "updated_at": "date-time" },
  "exact": {
    "upstream_id": "uuid",
    "generation": 2,
    "source": "automatic|manual_seed",
    "last_input_tokens": 12345,
    "last_used_at": "date-time"
  }
}
```

判定顺序：

| 条件 | 结果 |
| --- | --- |
| `complete_success != true` | `applied=false, reason=not_complete_success` |
| `affinity_source == temporary_failover` | `applied=false, reason=temporary_failover` |
| `observed_epoch != current_epoch` | `applied=false, reason=stale_epoch` |
| 精确桶存在、`observed_generation == generation`、`affinity_source == fault_failover`、来源为 `automatic` | 替换 `upstream_id`，`generation += 1`；`applied=true, reason=replaced` |
| 精确桶存在、`observed_generation == generation`、`affinity_source == tier_preference`、来源为 `automatic`、目标与当前精确桶不同 | 替换 `upstream_id`，`generation += 1`；`applied=true, reason=replaced` |
| 精确桶存在、`observed_generation == generation`、`affinity_source == fault_failover`、来源为 `manual_seed` | `applied=false, reason=generation_conflict` |
| 精确桶存在、`observed_generation == generation`、`affinity_source == tier_preference`、来源为 `manual_seed` | `applied=false, reason=generation_conflict` |
| 精确桶存在、`observed_generation == null`、目标与当前精确桶相同 | 节流更新 `last_used_at`；`applied=true, reason=confirmed` |
| 精确桶存在且 `observed_generation == generation` | 节流更新 `last_used_at`；`applied=true, reason=confirmed` |
| 精确桶存在但 generation 不匹配 | `applied=false, reason=generation_conflict` |
| 精确桶不存在且 `observed_generation != null` | `applied=false, reason=unknown_binding` |
| 精确桶不存在且 `affinity_source == tier_preference` | `applied=false, reason=generation_conflict` |
| 精确桶不存在、fallback 存在且 `upstream_id == fallback.upstream_id` | 插入 `source='manual_seed'`，generation `1`；`applied=true, reason=created` |
| 精确桶不存在、fallback 存在但 `upstream_id != fallback.upstream_id` | `applied=false, reason=fallback_mismatch`，返回 fallback correction；不得用本次目标覆盖人工绑定 |
| 精确桶不存在且 fallback 不存在 | 插入 `source='automatic'`，generation `1`；`applied=true, reason=created` |

拒绝响应必须附带当前 `epoch`、`fallback` 与 `exact` 快照，供 core 覆盖缓存。`last_used_at` 仅在该值早于当前时间 1 小时时更新；节流不得跳过创建、确认或替换。

observe 必须按 `(instance_id, request_id)` 幂等：重复上报返回第一次处理结果，不重复推进 generation 或 `last_used_at`。精确桶来源为 `manual_seed` 时必须拒绝 `fault_failover` 或 `tier_preference` 替换（`reason=generation_conflict`），人工硬约束只允许人工改绑或 reset 解除。

### 3.3 `GET /internal/v1/affinity/snapshot`

查询参数：`cursor`（可选，opaque base64url）、`limit`（默认 1000，最大 1000，按亲和键计数）。

排序：有 fallback 的键优先；其余按该键下 `max(last_used_at)` 降序；同值按 `downstream_key_id`、`prompt_cache_key` 升序。

响应：

```json
{
  "manual_epoch": 7,
  "keys": [
    {
      "downstream_key_id": "uuid",
      "prompt_cache_key": "string",
      "epoch": 3,
      "fallback": { "upstream_id": "uuid", "updated_at": "date-time" },
      "exacts": [
        {
          "resolved_model_id": "string",
          "requested_model": "string",
          "upstream_id": "uuid",
          "source": "automatic|manual_seed",
          "generation": 2,
          "last_input_tokens": 12345,
          "last_used_at": "date-time"
        }
      ]
    }
  ],
  "next_cursor": ""
}
```

`next_cursor` 始终是字符串，空串表示没有下一页。只读；不写库。单页响应必须受 16 MiB 上限约束；超出时服务端必须缩小页并返回 `next_cursor`。分页不是事务一致快照；预热期间的变更由后续失效推送、配置 epoch 或下一次 resolve/observe 收敛。

### 3.4 `PUT /internal/v1/affinity/invalidate`

请求：

```json
{
  "manual_epoch": 7,
  "keys": [
    { "downstream_key_id": "uuid", "prompt_cache_key": "string" }
  ],
  "clear_all": false
}
```

响应 `204`。`clear_all=true` 时 core 清空整个缓存；否则只删除列出的亲和键。core 在配置 `affinity_manual_epoch` 变化时也必须清空缓存，此端点只是快速路径。

## 4. 管理 API

### 4.1 `GET /api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}`

`encodedPromptCacheKey` 为 URL 编码的原始值。可选查询参数 `window=5m|1h|24h|48h|1w|all`（缺省 `all`）控制响应中的 `usage` 统计窗口。响应：

```json
{
  "downstream_key_id": "uuid",
  "epoch": 3,
  "fallback": {
    "upstream_id": "uuid",
    "upstream_name": "string",
    "updated_at": "date-time"
  },
  "bindings": [
    {
      "resolved_model_id": "string",
      "requested_model": "string",
      "upstream_id": "uuid",
      "upstream_name": "string",
      "source": "automatic|manual_seed",
      "generation": 2,
      "last_input_tokens": 12345,
      "created_at": "date-time",
      "updated_at": "date-time",
      "last_used_at": "date-time"
    }
  ],
  "usage": {
    "window": "all",
    "requests": 12,
    "success_requests": 11,
    "failure_requests": 1,
    "total_tokens": 12345,
    "input_tokens": 8000,
    "cached_input_tokens": 4000,
    "cached_input_tokens_paired": 4000,
    "input_tokens_paired": 8000,
    "cache_write_tokens": 200,
    "output_tokens": 4145,
    "reasoning_tokens": 0,
    "cost_usd": 0.12,
    "cost_known_requests": 12,
    "first_at": "date-time",
    "last_at": "date-time",
    "models": ["model-a"]
  }
}
```

`fallback` 可为 `null`；`bindings` 为空数组时不得省略。`usage` 是所选窗口的会话统计（早于保留分界的小时读 rollup，保留分界及之后的小时读原始事件），可省略；其中 `cost_usd` 在无已知成本时可为 `null`，`first_at`/`last_at` 在无终态且无在途回退时间时可为 `null`，`models` 为空数组时不得省略。响应不回显原始 `prompt_cache_key`；页面已从自己的 URL 持有该值，不需要服务端重复返回。

功能关闭时该 GET 仍可返回既有绑定用于只读查看；4.2–4.4 的写操作必须返回 `403 feature_disabled`。

### 4.2 `PUT /api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}/fallback`

请求：`{ "upstream_id": "uuid" }`。目标不存在、禁用或不属于可路由上游时返回 `422 upstream_unavailable`。成功返回 4.1 的快照。

### 4.3 `DELETE /api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}/fallback`

清除 fallback，保留精确桶。成功返回 4.1 的快照。

### 4.4 `POST /api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}/reset`

删除 fallback 与全部精确桶。成功返回 4.1 的快照。

4.2–4.4 的写操作均要求管理员会话、二次确认由 Web 负责，并写审计：

管理与内部 HTTP 访问日志 MUST 对 `prompt_cache_key` 路径/查询参数做脱敏或省略；绑定快照响应不回显原始 key（记录接口除外，见 4.5）。

```json
{
  "action": "affinity.bind|affinity.clear_fallback|affinity.reset",
  "target": "affinity_binding",
  "target_id": "base64url(SHA-256(domain || len-prefixed ids)[0..16])",
  "detail": {
    "upstream_id": "uuid|null",
    "epoch_before": 3,
    "epoch_after": 4,
    "binding_count": 2
  }
}
```

审计不得包含原始 `prompt_cache_key`；审计 `target_id` 只是现有 audit 散列，不用于 URL、绑定主键或缓存键。

### 4.5 `GET /api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}/requests`

返回该会话的用量记录页，供 Live 会话详情页使用；查询参数 `cursor`（可选，opaque base64url）与 `limit`（默认 50，最大 100），排序为 `occurred_at DESC, event_id DESC`，游标必须同时编码两者，保证同一时间戳的记录不丢不重。只读，要求管理员会话。

响应 `{records:[RequestSummary], next_cursor}`；记录行与 `GET /api/requests` 同构。Live 实时尾部由页面订阅 `live.records`，用 `filters.downstream_key` 缩减后按自身 URL 里的 `prompt_cache_key` 本地匹配。

该查询 MUST 有 `(downstream_key_id, prompt_cache_key, occurred_at DESC, event_id DESC)` 索引支撑；索引随本契约的迁移引入。

## 5. 用量字段

```sql
alter table usage_events
  add column affinity_source text null
    check (affinity_source in ('fresh','exact','manual','fault_failover','temporary_failover','tier_preference','disabled')),
  add column affinity_epoch bigint null,
  add column affinity_generation bigint null,
  add column affinity_upstream_id uuid null,
  add column affinity_previous_upstream_id uuid null;

create index usage_events_affinity_time
  on usage_events (downstream_key_id, prompt_cache_key, occurred_at desc, event_id desc);
```

索引不设 `where prompt_cache_key is not null`：§4.5 的查询用参数化等值过滤该列，而部分索引能否被规划器采用取决于它能否证明参数非空（generic plan 下可能证不出），因此这里选择一定能支撑该查询的全量索引，代价是也为 `prompt_cache_key` 为空的行维护条目。

- 五个字段均可空；未启用、无亲和键或旧 core 事件保持 `null`。功能关闭优先记为 `disabled`；`disabled` 时 epoch/generation 也为空，`fresh` 时 generation 为空但 epoch 可携带观察令牌。`affinity_upstream_id` 是首次尝试的绑定目标（精确桶或 fallback），不是终态上游；fresh、fault_failover、tier_preference 与 disabled 时为空；故障接管与档位偏好切换的首次尝试不使用绑定目标。
- `affinity_previous_upstream_id` 只在 `affinity_source=fault_failover` 时记录故障接管前的旧绑定目标（无论接管请求是否完成替换），其他来源为 `null`；它使 Live 能重建 `old → new`，不依赖已被覆盖的绑定行。该字段与 `affinity_upstream_id` 都不参与路由、计费或权限。
- `affinity_previous_upstream_id` 由 **Core** 从本次请求解析到的绑定目标填入（resolve 响应、缓存或预热快照中的精确桶），即首次尝试前的绑定事实；故障接管时该目标已不在候选集合，因此不会作为本次尝试目标。持久化只由 usage 事件摄入；只读的在途活跃快照 MUST 携带 `affinity_source`、`affinity_upstream_id` 与 `affinity_previous_upstream_id`（无亲和时为 `null`），供切换态在终态前可见。
- `usage-batch` schema 接受缺失、`null` 与合法枚举；其他值按单条事件拒绝并定位字段，但不因为字段缺失拒绝整条事件。
- 字段不参与费用、权限、模型解析或聚合分母。

## 6. 亲和排序

```
rank_key(affinity_key, resolved_model_id, upstream_id) =
  SHA-256(
    "token-ne/affinity-rank/v1" ||
    length_prefixed(downstream_key_id) ||
    length_prefixed(prompt_cache_key) ||
    length_prefixed(resolved_model_id) ||
    length_prefixed(upstream_id)
  )[0..16]
```

- `length_prefixed` 为 4 字节大端长度加 UTF-8 字节，避免拼接歧义。
- 按 16 字节无符号大端升序排序；相同值按 `upstream_id` 字典序升序决胜。
- 输入只允许上述四个值；不得加入权重、配置顺序、实例 ID、随机数或时钟。

### 6.1 亲和键寻址

亲和键 `(downstream_key_id, prompt_cache_key)` 就是管理 URL 的寻址键：详情页用 `/live/conversations/:downstreamKeyId/:encodedPromptCacheKey`，管理 API 用 `/api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}`。

- `encodedPromptCacheKey` 是归一化原始值的 URL 编码；256 字符上限适用于归一化原始值，URL 编码后的路径段可以更长。服务端收到后先做同一归一化再查表。
- 亲和键不得参与候选资格、计费或权限判断；它用于绑定主键、内部 API、Affinity rank、管理寻址、用量筛选与 Live 会话键。
- 不引入指纹、哈希映射或额外注册表；不存在算法版本，也没有“旧链接失效”的升级问题。
- 管理 API 路径段按单层 URL 编码，Live 页面路径段按双层编码（路由先解一层、页面再解一层），两者指向同一归一化亲和键；页面刷新、后退与分享均直接可用。

## 7. 日志与审计脱敏

- 访问日志与审计 MUST 对 `prompt_cache_key` 路径段/查询参数脱敏（例如 `****last8` 或省略），MUST NOT 记录完整值。
- 审计 `target_id` 使用现有 audit 散列 `AffinityFingerprint(downstream_key_id, prompt_cache_key)`：域分隔、长度前缀的 SHA-256，取前 16 字节并 base64url 编码。该散列只用于审计关联与上游删除冲突的引用标识，MUST NOT 用于 URL、绑定主键或缓存键。
- 浏览器地址栏、浏览器历史与 Referer 会包含原始 key；这是本方案接受的取舍，因此详情页 MUST NOT 向第三方资源发送 Referer，MUST 设置 `Referrer-Policy: no-referrer` 或等价策略。

## 8. Core 缓存

- 缓存条目键：`(downstream_key_id, prompt_cache_key, resolved_model_id)`；每个条目保存 epoch、可选 fallback 与该模型的可选精确桶。一个会话可有多个模型条目。
- resolve 结果只替换 fallback、epoch 与本次 `resolved_model_id` 的条目；`stale_epoch` 或 `clear_all` 才清空该亲和键下所有模型条目。
- 容量：默认 10,000 个会话-模型条目或 16 MiB，按插入/访问顺序 LRU 淘汰；人工 fallback 与 `manual_seed` 精确桶标记为 pinned，LRU 先淘汰自动精确桶，pinned 超预算时计数并保留最近使用项，其他项由下一次 resolve 回源。
- 负缓存：按 `(downstream_key_id, prompt_cache_key, resolved_model_id)` 缓存“既无 fallback 也无精确桶”的结果 60 秒；带 fallback 的条目不设固定 TTL，只由 LRU、失效或 epoch 清理；`stale_epoch`、`generation_conflict` 与 correction 必须立即覆盖或删除缓存项。
- 不落盘、不写 spool、不进入配置快照。
- 功能关闭时保留内容但不读取、不更新、不预热。
