# token-ne

token-ne 是自部署的 OpenAI 兼容网关，负责统一承接模型流量、改写模型与上游、记录用量，并在 Caddy 后面运行可并行升级的转发核心。

## Language

**Core**:
负责认证、模型改写、上游选择、提交前重试、SSE 透传和用量采集的数据面进程。
_Avoid_: Proxy, agent, worker

**Control plane**:
负责管理 API、Web、用量摄入、Caddy 协调、核心编排和配置分发的服务端。
_Avoid_: Backend, admin server

**Core-control protocol** (核心控制协议):
**Control plane** 与 **Core** 之间的内部 HTTP/JSON 协议；与 **Upstream wire protocol** 是不同层面的协议。
_Avoid_: Control plane protocol, control API, internal API

**Local login**:
使用控制面保存的管理员用户名与密码进入控制面的登录方式，不依赖外部身份提供方。
_Avoid_: Password login, fallback login

**OIDC admin login**:
管理员通过外部 OIDC Provider 完成认证后进入控制面的登录方式；只用于管理面，不用于下游 API 或上游账号池。
_Avoid_: OAuth login, SSO account pool

**OIDC identity binding**:
将一个 OIDC Provider 的发行方与主体标识固定关联到唯一管理员的持久关系；未绑定的身份不能登录。
_Avoid_: Account mapping, user sync

**System settings**:
由管理员在控制面 Web 中修改、持久化并立即生效的运行时配置；与环境变量提供的部署默认值相区分。
_Avoid_: Environment config, config file

**Business timezone** (业务时区):
部署级唯一、决定 **KPI day boundary** 与计划任务挂钟时间的 IANA 地区；与 `TZ` 提供的进程时区相区分。
_Avoid_: User timezone, server timezone, local time

**KPI day boundary** (KPI 日界):
业务时区的本地 00:00；**Live view** 的今日与昨日窗口按该边界切分，滚动 24 小时不使用该边界。
_Avoid_: UTC day, 浏览器午夜

**Feature** (功能):
一个产品能力，有代码实现、稳定 key 和生命周期（`standard` 或 `experimental`）；不是开发阶段、部署阶段、API 兼容模式或流量比例。
_Avoid_: Phase switch, release gate, migration flag

**Feature lifecycle** (功能生命周期):
`standard` 或 `experimental`。普通功能长期保留；实验性功能是临时验证能力，必须带 owner、退出条件与到期时间，结束后转为普通功能或删除。
_Avoid_: Rollout phase, release stage, gray stage

**Feature control** (功能控件):
持久化的类型化值，类型为 `toggle`、`select` 或 `number`；服务端按代码注册的 schema 校验。一个功能只有一个控件。
_Avoid_: Feature switch, flag value, config blob

**Feature switch** (功能开关):
`toggle` 类型的功能控件；只表达启用或停用，不改变该功能的导航入口、路由、设置卡片或控件本身是否存在。
_Avoid_: Phase-two switch, deployment-stage switch, global toggle, percentage switch

**Experimental feature** (实验性功能):
生命周期为 `experimental` 的功能；全量生效，没有百分比或按调用方差异，带实验标记与退出条件。
_Avoid_: Gray release, canary feature, beta percentage

**Standard feature** (普通功能):
生命周期为 `standard` 的功能；长期保留，可长期启停。
_Avoid_: Permanent flag, finished experiment

**Feature configuration center** (功能配置中心):
系统 → 功能页面，分为普通功能与实验性功能两区，列出所有已注册功能、控件及其有效状态；与各模块内的本地控件共享同一状态。
_Avoid_: Settings page, general config center, feature marketplace

**Feature key**:
小写、用 `.` 分隔的稳定名称，形如 `module.capability`；例如价格同步为 `prices.sync`。
_Avoid_: Feature ID, route path, underscored key

**Model configuration page** (系统 → 模型):
承载**System model** 清单、全局模型路由与价格的单一页面；三者是页内连续锚点区域，不是独立页面。
_Avoid_: Models page, Prices page, model catalog page

**Price sync** (价格同步):
受控价格源目录、价格快照更新、手动批准与应用流程；由 `prices.sync` 控制，定时抓取和提醒由 `prices.auto_refresh` 控制。
_Avoid_: Price import, automatic price update

**Core image repository**:
存放全部核心版本镜像的单一仓库；每个版本的镜像由该仓库加版本标签或 digest 组成，控制面不按版本使用不同仓库，也不构建镜像。
_Avoid_: Registry mirror, per-version image prefix

**Core state directory**:
每个核心实例在宿主机上独占的持久目录，保存该实例的加密配置缓存与用量 spool；只有该实例挂载它。
_Avoid_: Data volume, shared state directory

**Core version** (核心版本):
已登记、可用于部署的 **Core** 制品身份；由版本号、镜像引用、控制协议版本与配置 Schema 范围标识。
_Avoid_: Release, product version, core build

**Core instance** (核心实例):
由控制面创建并运行的一个 **Core** 容器；持有独立状态目录、权重、配置 revision 与 **Usage spool**。
_Avoid_: Replica, node, process, worker

**Downstream**:
调用 token-ne 的客户端或下游 API Key 身份。
_Avoid_: Client, tenant, user

**Downstream protocol** (下游协议):
token-ne 对外端点要求的请求与响应线格式，例如 `/v1/responses` 与 `/v1/chat/completions`。
_Avoid_: Client protocol, inbound format

**Upstream**:
token-ne 转发到的上游服务及其 API Key 凭据；它的请求/响应线格式由可选的 **Upstream wire protocol** 决定，未声明时沿用 **Downstream protocol** 与下游路径。
_Avoid_: Provider, backend, target

**Upstream tier** (上游档位):
**Upstream** 自身的档位，作为其所有未显式覆盖的 **Binding tier** 的缺省值：`primary`（主力）、`standard`（普通）、`last_resort`（兜底）、`blocked`（禁入）、`disabled`（关闭）。`blocked` 保留目录同步，继承它的绑定不产生候选；`disabled` 作为缺省时停止批量目录同步，继承它的绑定同样不产生候选。
_Avoid_: Priority, weight, health score

**Binding tier** (绑定档位):
一条 **Upstream model binding** 的有效路由档位：绑定显式档位优先，否则继承所属 **Upstream** 的 **Upstream tier**。`primary`、`standard`、`last_resort` 产生候选；`blocked`、`disabled` 不产生候选。
_Avoid_: Priority, weight, per-model tier

**Tier override** (档位覆盖):
**Upstream model binding** 上显式保存的档位；存在时取代 **Upstream tier** 的缺省值，清除后回到继承。
_Avoid_: Custom tier, override flag

**Usage spool**:
由一个 core 实例独占的追加式本地日志，保存尚未被控制面持久确认的用量事件；控制面只通过状态接口观察它，从不读取其文件。
_Avoid_: WAL, queue, shared spool

**Replay**:
core 重新发送自己 spool 中未确认事件的过程；既发生在控制面恢复后运行中的 core，也发生在 core 重启后。控制面不解析或搬运 spool 文件。
_Avoid_: Control-plane replay, file replay

**Spool attachment** (挂载):
core 进程在可接受数据面流量前已打开自己的 **Usage spool**，因而具备记录每个请求终态用量的状态；未挂载的实例不得接流量。
_Avoid_: Spool ready, WAL attach

**Upstream base URL**:
上游的 scheme、host 和可选路径前缀，不含隐式版本段；未声明 **Upstream wire protocol** 时，core 将下游请求路径原样追加到它后面。
_Avoid_: API root with /v1, endpoint template

**Strict upstream egress** (严格上游出站策略):
只允许 `https` 与公网目标的上游连接策略；默认生效。
_Avoid_: Dev mode, allowlist

**Relaxed upstream egress** (放宽上游出站策略):
允许 `http` 与 RFC1918、loopback、IPv6 ULA 目标，但仍拒绝 link-local、云元数据、CGNAT 等地址类别的上游连接策略；由管理员显式开启。
_Avoid_: Private mode, insecure upstream

**Upstream egress policy** (上游出站策略):
部署当前采用 **Strict upstream egress** 或 **Relaxed upstream egress** 的系统设置；只作用于模型上游，不改变代理订阅抓取。
_Avoid_: Network policy, SSRF switch

**Upstream wire protocol** (上游线协议):
上游期望的请求与响应线格式；未声明时沿用 **Downstream protocol** 与下游路径，`openai_chat_completions` 与 `openai_responses` 表示固定的 OpenAI 线格式。
_Avoid_: Capability, format, adapter, API style

**Upstream provider preset** (上游厂商预设):
控制面维护的具名、可版本化的上游连接与兼容性模板；只在上游编辑器中应用，保存后上游持有具体字段，不保持对预设的实时引用。
_Avoid_: Provider, channel, adapter

**Preset catalog** (预设目录):
控制面拥有的 **Upstream provider preset** 集合及其单调版本；是预设字段的权威来源，不是 Web 内置常量。
_Avoid_: Provider list, static config

**Preset application** (预设应用):
把选中 **Upstream provider preset** 写入上游编辑器中空值（trim 后）或未编辑字段的动作；不覆盖已编辑且非空的字段，不写 API Key、名称和档位。
_Avoid_: Sync, import

**Edited state** (已编辑状态):
每个编辑器预设字段在编辑器会话内的状态（`compatibility` 整体视为一个字段），表示用户对该字段发生过值变更或初始值非空；聚焦、失焦本身不设置，预设填充和地址替换会清除。
_Avoid_: Touched, dirty flag

**Base URL auto-fill** (地址自动填充):
厂商切换时，在 **Upstream base URL** 为空（trim 后）或未编辑的情况下写入预设地址的行为；只在厂商切换时发生，不在输入过程中覆盖。
_Avoid_: Default URL, overwrite

**Base URL replace action** (地址替换动作):
选中预设且当前 **Upstream base URL** 规范化后（trim、去掉末尾 `/` 与末尾完整 `/v1` 段）与预设不同时，由管理员显式用预设值替换并清除已编辑状态的动作。
_Avoid_: Reset form, force apply

**Compatibility override** (兼容覆盖):
预设写入上游、由 core 在出站请求上执行的通用字段集合，包括端点路径、请求头、请求体默认值、重写操作、变换选项和会话头；不是 per-provider 代码。
_Avoid_: Transformer, middleware

**Endpoint path override** (端点路径覆盖):
按端点种类替换默认版本路径追加的预设字段；只改变路径，不改变 host、TLS、出站代理或 SSRF 校验。
_Avoid_: Base URL rewrite, route

**Session header** (会话头):
由 core 按预设的 `source` 派生并写入上游请求的 header：`affinity` 使用现有会话亲和键，`uuid` 始终使用请求级 UUID；`hash=true`、`source=affinity` 且存在亲和键时改为哈希值，`source=uuid` 或亲和键缺失时使用请求级 UUID。不要求下游客户端发送或改变行为。
_Avoid_: Client session header, downstream header

**Protocol conversion** (协议转换):
在 **Downstream protocol** 与 **Upstream wire protocol** 之间转换请求、响应和流式事件的过程；下游看到的协议不变。
_Avoid_: Translation, adaptation, bridging

**Converter**:
执行 **Protocol conversion** 的组件；按一对下游协议与 **Upstream wire protocol** 选择。
_Avoid_: Adapter, transformer, bridge

**Conversion loss** (转换损失):
目标 **Upstream wire protocol** 无法表达的请求语义；必须显式失败，而不是静默丢弃。
_Avoid_: Data loss, degradation

**Tool-result media** (工具结果媒体):
工具结果中携带的媒体部分，例如 Responses `function_call_output.output[]` 里的 `input_image`。
_Avoid_: Attachment, image part

**Hoisted tool media**:
从工具结果移到其后续 user 消息中的 **Tool-result media**；工具消息本身的文本保持不变。
_Avoid_: Inline image, relocated attachment

**Candidate** (候选):
某个 **System model** 在一次请求中可以尝试的一条上游与 **Upstream model binding** 组合；候选的 **Binding tier** 决定自动路由顺序。
_Avoid_: Option, route target, capability

**Protocol-matched candidate**:
无需 **Protocol conversion** 的 **Candidate**：未声明 **Upstream wire protocol**，或声明的线协议与 **Downstream protocol** 一致。
_Avoid_: Native candidate, passthrough candidate

**Conversion-required candidate**:
需要 **Protocol conversion** 的 **Candidate**：声明了与 **Downstream protocol** 不同的 **Upstream wire protocol**。
_Avoid_: Converting candidate, bridged candidate

**Uncharged failure** (未计费失败):
系统按失败类别判定「几乎不可能已经产生上游计费」的失败，也是生图端点唯一允许在同一 **Candidate** 内自动重试的类别；该判定是假设，上游是否已经扣费不可观测。
_Avoid_: 可重试失败, 免费失败, 安全失败

**Billing-uncertain failure** (计费不确定失败):
上游可能已经开始生成、因而可能已经计费的一切失败；生图端点不得自动重试它，因为上游是否已经扣费无法观测。
_Avoid_: 可疑失败, 超时失败, 已计费失败

**Attempt budget** (尝试预算):
一次请求允许发起的上游尝试次数，含第一次。文本端点默认 3 次，存在 **Binding tier** 为 `last_resort` 的候选时 4 次；生图端点由 **Upstream** 的 `image_max_attempts` 配置，`1` 表示不重试。
_Avoid_: 重试次数, max retries, retry count

**In-place retry** (原地重试):
在切换到其他候选之前，对当前亲和目标再次发起同一请求的尝试；只用于文本端点与生图的未计费失败，不改变绑定。
_Avoid_: Same-upstream retry, local retry, sticky retry

**Rate-limit cooldown** (限流冷却):
**Core** 收到上游 `429` 后按 `(upstream, upstream model)` 记录的本地冷却窗口；窗口内该候选不参与选路，成功后清除。它只表达限流信号，不是通用健康熔断。
_Avoid_: Circuit breaker, health score, ban

**System model**:
系统全局模型列表项，由用户手工配置（「系统模型预设」）；它的 `model_id` 是下游请求与 `/v1/models` 使用的名字，并携带接受状态（`enabled`）和计费信息；不按上游拆分。计费、权限和用量归因都以系统模型为准。
_Avoid_: Global model, model preset, upstream model

**Upstream model**:
某上游自己上报的模型 ID，即该上游真实认得的名字；上游按它原样收到请求。只用于定位该上游的模型，不是对下游公开的名字。
_Avoid_: Upstream model name, catalog entry, route

**Upstream model binding**:
一条上下游模型之间的转换关系：把系统模型转换为该上游实际认得的模型 ID，含可空的 **Tier override**（未设置时继承所属 **Upstream** 的 **Upstream tier**）。它解决上游命名不统一的问题，是候选与发往上游名称的唯一依据；同一上游内，一条系统模型至多出现一次，一条上游模型可以服务多条系统模型绑定。
_Avoid_: Capability, capability relation, model mapping

**Binding conflict**:
同一上游内两条绑定复用同一个系统模型的状态；它违反绑定的唯一性，不能保存，只能改绑或删除其中一条。
_Avoid_: Duplicate row, duplicate model

**Upstream model catalog**:
某个上游最近一次成功同步得到的模型发现结果；同步和刷新目录不会创建系统模型或绑定，只有显式保存才会。
_Avoid_: Upstream model binding, model route, public model list

**Catalog binding**:
某个目录项与其上游模型绑定之间的显式关联；一个目录项可以关联多条绑定，目录项的绑定集合与各绑定的上游模型 ID 互相独立。
_Avoid_: Upstream model name override, capability flag

**Catalog sync mark**:
所有者对某个目录项的意图：该源模型应保持为全局模型；它独立于目录存在性、全局模型是否存在以及模型是否被接受；价格更新候选匹配使用其来源模型 ID。
_Avoid_: Binding, installed flag, enabled state

**Resolved model**:
请求模型名经过启用的名称路由规则解析后的系统模型 ID：先按上游作用域顺序、再按全局作用域顺序试着匹配，都未命中才按系统模型 ID 兜底。下游 Key 权限、计费和候选选择都使用该名称。
_Avoid_: Requested model, effective model name

**Model route rule**:
把下游请求模型名解析到一个系统模型的规则，分全局与上游两个作用域；上游作用域的规则覆盖全局作用域，未命中时回落到全局。规则按作用域内的顺序逐条尝试，第一条命中即生效；规则不指向裸上游模型名。
_Avoid_: Model mapping, upstream model capability, alias table

**Route scope**:
一条模型路由规则归属的作用域：全局，或某个上游。解析请求名时先试上游作用域，未命中再试全局作用域。
_Avoid_: Priority group, override table

**Route order**:
同一作用域内规则被逐条尝试的次序，由所有者拖拽调整；顺序就是语义，同一条请求名命中第一条匹配规则后不再继续。
_Avoid_: Priority, weight

**Upstream model policy**:
作用于系统模型 ID 的上游白名单/黑名单策略；黑名单命中优先于白名单，策略不创建绑定。
_Avoid_: Upstream capability, downstream model permission

**Conversation affinity** (会话亲和):
对共享同一 **Affinity key** 的请求优先复用其 **Sticky binding** 的路由行为；它只改变候选尝试顺序与绑定写入，不改变候选资格、权限、计费或用量归因。
_Avoid_: Session affinity, account affinity, sticky route

**Affinity key** (亲和键):
由 `(downstream_key_id, prompt_cache_key)` 组成的路由身份；**Conversation-model binding** 再附加解析后的系统模型。它只表达亲和作用域，不是聊天历史或持久化会话实体。
_Avoid_: Conversation ID, session ID, cache key

**Sticky binding** (粘性绑定):
控制面持久化的“亲和键到上游”映射，是会话亲和路由的权威事实；分为 **Conversation fallback binding** 与 **Conversation-model binding**。
_Avoid_: Sticky route, pin, cache entry

**Conversation fallback binding** (会话级回退绑定):
由人工绑定创建的 conversation-wide **Sticky binding**；精确模型桶缺失时使用，目标不可用时按硬约束失败。
_Avoid_: All-model sticky route, default route, group binding

**Conversation-model binding** (对话模型绑定):
由 **Affinity key** 与解析后的系统模型组成的精确 **Sticky binding**；优先于 **Conversation fallback binding**。
_Avoid_: Model route, capability, account-model binding

**Observed context tokens** (已观测上下文 token):
某个 **Affinity key** 与解析模型最近一次完整成功请求的 `usage.input` token 数，按模型分别保存；用于档位移交判定，不是本次请求的实时 token 数。
_Avoid_: Context length, prompt size, estimated tokens

**Tier handover threshold** (档位移交阈值):
自动 **Conversation-model binding** 允许让位给更高 **Binding tier** 的最大 **Observed context tokens**；兜底与普通各有一个独立阈值，分别控制 `last_resort → primary/standard` 与 `standard → primary`。
_Avoid_: Context limit, tier limit, upgrade threshold

**Last-resort binding** (兜底绑定):
自动精确绑定指向 **Binding tier** 为 `last_resort` 的绑定时产生的临时绑定；存在未故障的主力/普通候选且该绑定的 **Observed context tokens** 不超过 **Tier handover threshold** 时被忽略；观测缺失时按旧行为让位；目标处于 **Candidate fault** 窗口时按 **Fault failover** 处理；否则用于选路。
_Avoid_: Fallback binding, conversation fallback, manual fallback

**Effective affinity target** (有效亲和目标):
某个会话模型绑定优先的展示目标：**Conversation-model binding** 优先，否则 **Conversation fallback binding**，否则“待分配”；它是展示与亲和统计口径，不是本次尝试的实际上游，也不改变路由规则。
_Avoid_: Current route, selected upstream, binding target

**Affinity switch** (亲和切换):
自动精确桶目标与最近一次实际尝试的上游不一致，且来源为 **Temporary binding failure**、**Fault failover** 或 **Tier preference switch** 的瞬态；`temporary_failover` 在下一次终态尝试回到精确桶目标时结束，若切换后的上游完整成功并按 **Failover rebinding** 改写绑定，则按新绑定解释；`fault_failover` 在绑定替换完成或下一次终态尝试回到新绑定目标时结束；`tier_preference` 在绑定替换完成或下一次终态尝试回到新绑定目标时结束；fallback 与 **Manual seed** 不产生切换。
_Avoid_: Failover, migration, rebind

**Binding epoch** (绑定代际):
每个 **Affinity key** 的单调版本，由人工绑定、清除 fallback 或完整 reset 推进；用于拒绝旧请求复活过期绑定。
_Avoid_: Revision, generation, config version

**Binding generation** (绑定代次):
单个 **Conversation-model binding**（精确桶）行的单调版本，用于同一模型桶的 first-success-wins 与迟到写入栅栏；与 **Binding epoch** 一起构成观察令牌。
_Avoid_: Binding version, row version, epoch

**Manual seed** (人工种子):
人工 fallback 存在期间由使用 fallback 的成功请求，或由 fresh 成功且目标等于 fallback 目标物化出的 **Conversation-model binding**；不同目标不得物化。fallback 存在时按硬约束处理，清除 fallback 后转为自动绑定。
_Avoid_: Manual sticky, manual model binding, copied binding

**Affinity rank** (亲和排序):
按 **Affinity key** 对候选计算出的稳定、确定性全序；在兜底分组、**Recent upstream** 与主力/普通档位之后决定 **Fresh assignment** 的首选与剩余候选顺序。
_Avoid_: Priority, weight, random order

**Recent upstream (MRU)** (最近上游):
某个 **Affinity key** 与解析模型最近完整成功过的上游的有界列表，用于失败切换时优先选择缓存可能命中的上游；它不改变候选资格、权限或计费。
_Avoid_: History, sticky list, cache hint

**Fresh assignment** (新分配):
没有可用 **Sticky binding** 时的确定性候选排序结果；在完整成功前不持久化为绑定。
_Avoid_: Random assignment, fallback, first match

**Fault failover** (故障接管):
自动 **Conversation-model binding** 的目标不在当前候选集合，或目标为 `last_resort`、存在未故障的主力/普通候选且 **Observed context tokens** 不超过 **Tier handover threshold** 时（观测缺失时按旧行为），或该目标处于 **Candidate fault** 窗口时，本次按 **Fresh assignment** 选路，并在完整成功后替换该精确桶的路由结果。
_Avoid_: Retry, sticky escape

**Candidate fault** (候选故障):
某亲和键下的某个候选上游在本次请求的尝试中发生上游故障后，core 本地按亲和键记录的短窗口事实；客户端错误（`400`/`404`/`409`/`422`）不写入。窗口内该候选被排到其余候选之后，故障的自动精确桶目标按 **Fault failover** 选路，**Tier preference switch** 不得提升故障候选；该候选完整成功或窗口过期后清除。它不是上游健康评分，不改变候选资格、其他会话或人工硬约束。
_Avoid_: Upstream health, circuit breaker, cooldown

**Temporary binding failure** (临时绑定失败):
自动 **Conversation-model binding** 的目标仍在候选集合内，但本次请求失败并切换到其他候选；本次失败本身不立即改写绑定，若切换后的上游完整成功则按 **Failover rebinding** 改写。人工 fallback 或 **Manual seed** 的同类失败按硬约束返回失败，不切换其他候选。
_Avoid_: Fault failover, rebind, sticky failure

**Tier preference switch** (档位偏好切换):
自动 **Conversation-model binding** 在 **Observed context tokens** 不超过 **Tier handover threshold**、且目标档位候选不在 **Candidate fault** 窗口时主动让位给更高 **Binding tier** 的行为；`standard → primary` 使用 `tier_preference` 来源，成功后按自动绑定路径改写。
_Avoid_: Tier upgrade, preference failover, manual promotion

**Failover rebinding** (故障接管换绑):
自动绑定目标失败并切换到其他上游后，该次请求完整成功时把精确绑定改写为成功上游的行为；人工绑定与 **Manual seed** 不参与。
_Avoid_: Temporary failover rewrite, sticky migration, auto pin

**Affinity cache** (亲和缓存):
**Core** 本地有界 LRU，保存从控制面读取的 **Sticky binding** 与短时缺失标记；不是权威源。
_Avoid_: Sticky store, local database, cache of truth

**Affinity prewarm** (亲和预热):
**Core** 启动后分页读取有界绑定快照并填充 **Affinity cache** 的过程；不阻塞 readiness。
_Avoid_: Warm start, eager load, sync

**Affinity source** (亲和来源):
一次请求终态使用的路由来源；仅 chat/responses 参与亲和，功能关闭且请求为 chat/responses 时为 `disabled`；不参与亲和的端点、功能开启但无亲和键或旧事件为空（`null`），其余取值为 `fresh`、`exact`、`manual`、`fault_failover`、`temporary_failover` 或 `tier_preference`。它随用量事件持久化，用于解释请求为什么落到该上游。
_Avoid_: Routing reason, sticky kind, cache status

**Price ledger** (价格台账):
一个可被多个系统模型共享的价格身份，拥有一个全局价格时间轴与零到多个上游覆盖时间轴；包含全部计费 token 维度与上下文阶梯，单位为 USD / 一百万 tokens；`null` 表示未知，`0` 表示免费。模型通过 **Price ledger binding** 引用它，计价按 **Price ledger scope** 进行；锁与 **Pricing version** 是台账级元数据。
_Avoid_: 价格档案, Price profile, cost history, tariff

**Price ledger binding** (价格台账绑定):
系统模型到价格台账的多对一绑定；每个系统模型恰好绑定一个台账，一个台账可被多个模型引用。改绑记录 binding effective instant，自该时刻起（含）影响事件计价，不改写历史费用。
_Avoid_: Price mapping, model price

**Price ledger scope** (价格台账作用域):
一个价格台账在全局或某个上游覆盖下的计价范围，键为 `(ledger_id, upstream_id|null)`；每个作用域拥有独立的价格时间轴、报价基线与至多一个价格源映射。
_Avoid_: Price profile scope, timeline scope

**Price profile** (价格档案, legacy):
旧实现中按 `(model_id, upstream_id|null)` 持有的价格集合；由 **Price ledger** 取代，仅用于历史文档与兼容读取。
_Avoid_: 用“价格档案”指代新的共享实体

**Price source** (价格源):
提供模型价格数据的来源；内置价目表是随发布内嵌的只读快照，远程价格快照是运行时从固定源抓取的只读副本。
_Avoid_: Data source, price feed, tariff API

**Price source snapshot** (价格源快照):
一个**Price source**在特定版本下的只读模型价格集合，带版本与获取时间；内置价目表和远程价格快照都是价格源快照。
_Avoid_: Live price, upstream catalog, price cache

**Built-in price list** (内置价目表):
随服务版本内嵌的只读价格源快照，用于目录浏览和安装模型；不从远程价格快照构建，也不被远程价格快照替代。
_Avoid_: Remote snapshot, price feed

**Remote price snapshot** (远程价格快照):
运行时从固定远程价格源抓取、最多保留 3 个不同版本的只读价格快照；只用于快速设置模型价格，不参与计费、路由或其他系统功能。
_Avoid_: Built-in price list, live price, price cache

**Price source mapping** (价格源映射):
价格台账作用域到受控价格源行 `(source_id, source_model_id)` 的多对一映射；一个作用域至多一个映射，一个源行可被多个作用域引用。映射只用于报价生成与源价填入，不是运行时计价外键。
_Avoid_: Price binding, quote target

**Price quote**:
由受控价格源标准化得到、带来源和匹配方式的候选价格；目标是价格台账作用域的时间轴，必须经过审核或明确的安全批量规则才能应用。价格更新流程也用它确定无歧义的批准候选。
_Avoid_: Effective price, Price ledger

**Price revision**:
一条不可变的计价快照；由有效时间轴编辑创建，可被 **Price segment** 引用并由后续报价应用复用；用量事件记录当时使用的它；改价本身不直接改写历史费用，费用重算由独立任务执行。
_Avoid_: Product version, price source

**Price sync run**:
一次受控价格源获取及其规范化报价的审核批次；状态为 `running`、`ready`、`applied` 或 `failed`，首次成功应用后为 `applied` 且仍可继续应用剩余报价。批次记录本批全部修订 ID，不从报价直接改写价格。
_Avoid_: Price import, price update, quote cache

**Auto price refresh** (自动更新价格源):
由 `prices.auto_refresh` 控制、依赖 `prices.sync` 的定时抓取能力；只激活远程价格快照的定时任务和价格更新提醒，不自动修改模型价格。
_Avoid_: Automatic price update, auto-apply

**Price update reminder** (价格更新提醒):
最新远程价格快照存在未应用且未忽略的**Price update candidate**、且 `prices.auto_refresh` 开启时，由定时抓取产生的站内提醒；手动刷新不新增被动提醒，但不会抹掉已有提醒；应用或显式忽略后清除。
_Avoid_: Notification, alert

**Price update candidate** (价格更新候选):
开启**Catalog sync mark**、有显式价格源映射、绑定的全局模型存在且未归档、台账未锁定、作用域不是上游覆盖且当前全局作用域价格与远程快照不同的**Price ledger scope**；共享台账只出现一次并带绑定模型数，快照价格缺失或歧义时不构成候选。
_Avoid_: Quote, changed model

**Price update approval** (价格更新批准):
用户从**Remote price snapshot**选择**Price update candidate**并确认写入该台账作用域时间轴的动作；批准后复用**Price revision**与**Price timeline**。
_Avoid_: Auto apply, bulk update

**Price revision baseline**:
报价生成时记下的目标价格台账作用域的当前区段修订、时间轴版本与价格源映射身份 `(source_id, source_model_id)`；应用前必须与同一作用域的当前修订、当前版本和当前映射一致（时间轴尚无发布版本时版本为 `null`，应用前仍须无发布版本；作用域存在但当前段为未定价空洞时，修订为 `null` 而版本非空，应用前仍须为空洞），否则整批以 `stale_price_quote` 拒绝。映射建立、替换或删除同样使未应用报价过期。
_Avoid_: Current price, expected price, version

**Price timeline** (价格时间轴):
一个价格台账作用域的有序价格区段集合；每个区段把一段半开时间映射到一条价格修订。同一台账的全局默认与每个上游覆盖各自维护时间轴。
_Avoid_: Price history, schedule, tariff list

**Price segment** (价格区段):
价格时间轴上左闭右开 `[valid_from, valid_to)` 的生效区间，引用恰好一条价格修订；同一时间轴内区段不得重叠，区段之间可以存在未定价空洞。最后一段的 `valid_to` 可为空，表示持续生效。
_Avoid_: Price period, validity row, tier

**Unpriced gap** (未定价空洞):
有效价格台账作用域在某个时点没有可用区段的时间范围；上游覆盖空洞回落到全局时间轴，只有全局也无覆盖（或覆盖区段缺少必需费率）时用量费用未知（`null`），不是 `0`。首段之前不自动外推。
_Avoid_: Free period, zero price, missing tier

**Price timeline version** (价格时间轴版本):
一个价格时间轴在某一时刻的不可变区段集合快照；每次有效编辑创建新版本，旧版本保留用于审计和并发冲突判断。
_Avoid_: Price revision, edit counter, schedule version

**Pricing version** (计价版本):
台账级单调递增计数器；该台账任一作用域时间轴发布时在同一事务递增，并在同一事务为全部绑定模型排队重算。它只取代其捕获绑定区间被新 job 覆盖的排队或运行中任务，MUST NOT 仅凭更大的版本取代未覆盖的旧 job；不写入用量行。
_Avoid_: Price revision, product version, per-row version

**Cost recalculation** (费用重算):
按价格时间轴重新计算指定模型与时间范围内 `usage_events.cost_usd` 和 `price_revision_id` 的异步过程；默认仅处理 `source='gateway'`，导入历史不参与；预期区段为空且未显式 `force` 时保留旧成本；不改写 token、模型、上游和发生时间事实。
_Avoid_: Repricing, price rewrite, reimport

**Recalculation batch** (重算批次):
一次手动或自动重算请求的分组；一个批次包含一个或多个按模型拆分的重算子任务。手动批次可选择单模型、多模型或全部模型。
_Avoid_: Job group, queue batch, price sync run

**Recalculation job** (重算子任务):
批次内一个模型、时间范围和目标计价版本的执行单元；全局同一时刻只运行一个子任务，其余排队。
_Avoid_: Task, worker, thread

**Recalculation segment result** (重算区段结果):
重算子任务内一个有效计价区间的状态、扫描/更新/跳过计数和错误；用于排查与结果展示。
_Avoid_: Chunk log, batch status, price segment

**Billing model** (计费归属模型):
用于选择价格时间轴的模型：`resolved_model` 非空时只认它，否则使用 `requested_model`；非空解析模型不再回退到请求模型。
_Avoid_: Priced model, effective model, requested model

**Model attribution** (模型归属):
一条用量事件当前计入计费与统计的 **System model**；通常等于路由解析得到的 **Resolved model**，没有解析模型时回退到请求名；经 **Model attribution correction** 后为更正后的系统模型。
_Avoid_: Usage attribution, billing model

**Model attribution correction** (模型归属更正):
管理员对历史用量记录发起的一次有审计、可整批撤销的 **Model attribution** 更正；只改事件当前归属与费用，不改模型配置、绑定、路由规则或原始请求名。
_Avoid_: Usage attribution correction, model correction, model binding correction, rebinding

**Imported usage bucket** (导入用量桶):
由外部小时汇总导入的一条 `usage_events` 行，代表一个 `(小时, 来源)` 桶的多次请求；桶级计数在 `request_count`、`success_count`、`failure_count`，不提供单请求明细。Web 在请求列表中标注为“小时汇总桶”。
_Avoid_: Usage bucket, rollup table, per-call record, Rollup bucket

**Capabilities revision**:
每个上游绑定集合的单调递增版本；目录导入、绑定和全量绑定替换都递增它，更新请求必须携带读到的版本，过期返回 `409`。
_Avoid_: ETag, config revision, capability version

**Core deployment** (核心部署):
把某个 **Core version** 的实例从零权重引入、验证并逐步切换流量的编排记录；不是产品发布，也不是实例本身。
_Avoid_: Release, rollout job, upgrade

**Active version** (活跃版本):
当前至少有一个 **Core instance** 持有正权重的 **Core version**；滚动升级期间可以同时存在多个。
_Avoid_: Current version, live version, primary version

**Inactive version** (不活跃版本):
曾经参与部署、当前没有任何正权重实例、且没有进行中部署指向的 **Core version**；部署摘要展示其中最近的一个。
_Avoid_: Previous version, old version, retired version

**Applied weights**:
已经应用并正在决定流量分配的实例权重集合。
_Avoid_: Current weights, live weights

**Next-stage weights**:
部署下一次推进将要应用的实例权重集合。
_Avoid_: Target weights, planned weights

**Usage bucket**:
用量时间序列中按固定时间窗口聚合的请求数、token 数与费用。
_Avoid_: Sample, data point, rollup row

**Usage rollup** (用量汇总):
按小时聚合的用量事实，用于在原始用量超过保留期后继续回答长期统计；不是逐请求记录，也不保存瞬时在途状态。
_Avoid_: History table, rollup bucket, hourly row

**Input tokens**:
一次请求的输入总量，**包含**缓存命中与缓存写入的部分；它不等于未被缓存处理的输入。
_Avoid_: Prompt tokens, uncached input

**Text input tokens**:
一次请求中没有命中缓存、也没有写入缓存的文本输入；它与**Input tokens**的关系是部分与总量，不是同义词。
_Avoid_: Input tokens, non-cached input, fresh input

**Cached input tokens**:
一次请求中由上游缓存直接提供、不计入**Text input tokens**的输入部分。
_Avoid_: Cache hit, cached prompt

**Cache write tokens**:
一次请求中写入上游缓存、不计入**Text input tokens**的输入部分。
_Avoid_: Cache creation, cache store

**Output tokens**:
一次请求的输出总量，**包含**推理与音频输出；它不是纯文本输出的长度。
_Avoid_: Completion tokens, text output

**Text output tokens**:
一次请求中不属于推理、也不属于音频的文本输出；它与**Output tokens**的关系是部分与总量。
_Avoid_: Output tokens, plain output

**Token dimension**:
参与计费的一个独立 token 计数；每个**Token dimension**都独立持久化，不用总量减其他维度得到。
_Avoid_: Token breakdown, token split

**TTFT**:
从请求进入网关到下游收到首个语义增量的耗时；它是请求级口径，包含排队、选路、建连与重试，只在流式请求上存在。
_Avoid_: First byte, upstream latency, TTFB

**Response time** (响应时间):
请求产生终态的那次尝试中，从下游收到首个语义增量（**TTFT** 的终点）到请求终态的时长，等于 `duration_ms - ttft_ms`；重试、排队、选路与建连都发生在首个语义增量之前，不落入该窗口，因此它只度量最后那个尝试的响应阶段。仅当 **TTFT** 与 `duration_ms` 都存在且后者大于前者时可计算；未观测到 **TTFT** 的记录（非流式或流式未出现语义增量）不可计算，不补零。
_Avoid_: Total duration, generation time, upstream latency

**Upstream TTFB**:
从产生终态的那次上游尝试开始到收到该尝试上游首字节的耗时；它是尝试级口径，与 **TTFT** 的差别是起点和终点，不是方向。
_Avoid_: TTFT, downstream latency, request TTFB

**Force drain**:
常规排水等待超限后强制停止实例的操作；会中断在途流，只作为例外使用并留下审计记录。
_Avoid_: Kill, hard stop

**Release target**:
owner 在手动发布入口提供的单一版本意图，取值为 `patch`、`minor`、`major` 或完整 `X.Y.Z`；它不是具体版本号，也不是兼容性分类结果。
_Avoid_: Version bump, impact label, VERSION value

**Canonical version**:
执行端根据 release target 与 trusted final tag baseline 解析出的完整产品版本。
_Avoid_: Target version, next version

**Effective version**:
某个构建产物实际携带并对外报告的版本；发布构建等于 canonical version，开发构建带有 dev 限定符。
_Avoid_: Package version, latest tag

**Release identity**:
绑定 source SHA、canonical version、tag、镜像 digest 和 GitHub Release 的发布身份。
_Avoid_: Build number, image tag only

**Mutable deployment channel**:
指向某个 release identity 的可移动镜像标签（当前为 `latest`），供部署系统发现并自动更新控制面；不参与 release identity、回滚目标或审计事实。
_Avoid_: Release version, immutable tag, core instance identity

**Egress proxy** (出站代理):
上游访问外网时使用的第三方正向代理配置，可由管理员手工创建或由**Proxy subscription** 导入；第三方协议、服务器地址和凭据只由控制面持有并下发给 Xray，core 只拿到内部 SOCKS5 端点、出站代理 ID 和计算后的有效启用状态。
_Avoid_: 代理档案, Egress proxy profile, Proxy node, subscription entry, upstream URL

**Egress endpoint**:
Xray 为单个出站代理提供的无认证 SOCKS5 入站；core 以 `socks5h` 语义使用它，域名解析发生在第三方代理侧。
_Avoid_: Proxy URL, direct upstream

**Egress proxy pool** (出站代理池):
一个 **Upstream** 可绑定的**Egress proxy** 集合；从未绑定成员的空集合表示直连，直连不是成员，池非空的上游永不回退直连；因成员全部退役而在快照中变空的池不是直连，必须整条省略。
_Avoid_: 代理列表, 代理组, 多代理绑定

**Egress selection** (出站代理选路):
从**Egress proxy pool** 中挑成员的固定三选一语义，缺省 `sticky`：`sticky` 以 **Upstream** 为作用域，选定后保持到该成员连续 **Proxy-side failure** 达到阈值或不再可用；`lru` 以 **Upstream** 为作用域，每条请求取最久未用的可用且不在 **Proxy cooldown** 的成员；`load_balance` 以 **Affinity key** 为作用域，首次取最久未用的可用且不在 **Proxy cooldown** 的成员后为该亲和键粘住，直到该成员连续 **Proxy-side failure** 达到阈值或不再可用。不含手工顺序、权重或评分。
_Avoid_: 负载均衡策略, 代理轮换, 权重, 优先级

**Proxy-side failure** (代理侧失败):
发出任何上游请求字节之前可归因于**Egress proxy** 的失败，例如 SOCKS5 握手失败、`407`、建连超时与隧道重置；上游返回的 `4xx`/`5xx` 不是代理侧失败。
_Avoid_: 连接失败, 代理故障, 上游失败

**Proxy cooldown** (代理冷却):
**Egress proxy pool** 成员因连续**Proxy-side failure** 而暂时退出选择窗口的实例本地状态；到期直接回池，不做探测，也不构成健康评分。
_Avoid_: Circuit breaker, health score, ban

**Effective routing eligibility**:
管理员启用状态、来源状态与 Xray 运行态计算出的快照字段 `egress_proxies[].enabled`；只在来源为 active、运行态为 `ready`，或 `swapping` 且路由指向已存在出站时为真。
_Avoid_: Runtime state, admin enabled flag

**Proxy subscription** (代理订阅):
管理员保存的一条订阅 URL，按 UTC cron 抓取并解析成**Subscription node**；URL 本身是凭据。
_Avoid_: Subscription file, proxy list

**Subscription node** (订阅节点):
订阅响应中的一个节点，以来源为 `subscription` 的**Egress proxy** 物化；连接字段只由刷新写入。
_Avoid_: Proxy node, remote node

**Node identity** (节点身份):
订阅节点由订阅与规范化显示名确定，手工节点由协议、服务器、端口、传输/TLS 与凭据的规范化形式确定（空凭据对象与缺失凭据规范化为同一形式）；刷新据此原地更新，而不是删除重建。
_Avoid_: Node name, URL hash

**Source state** (来源状态):
订阅节点在最近一次成功刷新中的 `active` 或 `missing` 状态；手工节点恒为 `active`。缺失节点保留出站代理行和绑定但不可用。
_Avoid_: Enabled flag, stale flag

**Lazy port allocation** (延迟端口分配):
出站代理首次被启用或被上游绑定时才分配**Egress endpoint** 端口；此后的启停不重新分配；只有删除或绑定失败补偿释放才归还。
_Avoid_: Port reservation, eager allocation

**Refresh run** (刷新批次):
一次代理订阅抓取、解析、差异计算和事务应用的记录，包含触发方式、结果、节点计数和错误。
_Avoid_: Sync job, import run

**Scheduled task** (计划任务):
唯一的全局订阅更新任务；按 UTC cron 重复执行，计划或全局手动运行覆盖全部启用订阅并记录一条聚合执行历史，订阅行立即刷新复用同一租约但只刷新该订阅。
_Avoid_: Cron job, background thread

**Swap phase**:
出站变更的固定阶段序列 `staged_added` → `route_staged` → `old_removed` → `stable_added` → `route_stable`；对账据此续跑，而不是重建整个出站代理。
_Avoid_: Rolling update step, migration state

**Usage source**:
写入一条用量事实的生产者。网关行固定为 `gateway`，导入行使用来源名；来源是筛选与聚合的独立维度，不由上游或 Key 推导。
_Avoid_: Tenant, origin, channel

**Imported usage**:
由 `import usage` 从外部历史写入的用量事实，与网关流量同表、同聚合口径，但缺少 `endpoint`、`stream` 与 core 身份这类网关专属属性。
_Avoid_: Foreign usage, external tenant data

**Usage import batch**:
一次导入运行的身份与台账，记录来源、格式、状态和读取/写入/重复/拒绝计数；只用于追溯一次运行，不参与用量聚合。
_Avoid_: Sync job, migration run

**Zero proof**:
排水完成后取得的最后一次在线 `status` 观测为 `spool.unacked_events == 0` 且实例正常停止；legacy Compose 核心以停止前的同一零观测作为退休证明。自动销毁与手工 prune 共用这一判据。
_Avoid_: Last heartbeat, assumed empty spool

**Live view** (实时视图):
**Live workspace** 中的一个实时页面或实时范围；不再是一个独立的 `/live` 单页或二级视图容器。
_Avoid_: Dashboard, real-time report

**Live channel** (实时通道):
已认证的单一 SSE 连接，按 topic 下发 snapshot、SSE replay 帧与 live 更新；SSE replay 复用有界内存环，不是**Replay**。
_Avoid_: WebSocket, polling stream, spool replay

**Live workspace** (实时工作区):
承载总览、会话、记录、分析、运行态与上游的共享外壳与单一 **Live channel**；不是导航项，也不是独立页面。
_Avoid_: Live page, realtime app

**Live scope** (实时范围):
同时具有实时与历史两侧的页面中的实时侧；用于总览与分析。
_Avoid_: Live mode, realtime tab

**In-flight request** (在途请求):
已进入**Core**、尚未到达终态的下游请求；注册发生在认证与路由之后，本地拒绝不属于在途请求。
_Avoid_: Active call, running request

**Active snapshot** (活跃快照):
某个**Core**当前在途请求的有界只读列表；属于瞬时观测，不持久化。
_Avoid_: Live table, dump

**Working set** (工作集):
会话页与总览实时范围展示的在途请求与最近 5 分钟完成事件集合；上游运行态网格不进入这两个页面的工作集展示；上游详情页的对话/模型列表成员由所选 **Live statistics window** 内有落地调用的会话/模型并合并工作集内仍绑定该上游的会话组成，不属于工作集。
_Avoid_: Cache, retention window

**Live conversation** (实时会话):
共享同一 `(downstream_key_id, prompt_cache_key)` 的请求聚合；列表成员来自 **Working set**，统计范围由 **Live statistics window** 决定；不是持久化会话实体，也不等于 **Affinity key** 或 **Sticky binding**。缺失或归一化为空 `prompt_cache_key` 的请求不进入 **Live conversation** 列表，只在在途与记录视图中出现。
_Avoid_: Session, chat history

**Live statistics window** (实时统计窗口):
**Live window selector** 选中的时间范围，取值为 `5m`、`1h`、`24h`、`48h`、`1w` 或 `All`；只决定统计读数、终态调用记录范围以及上游详情成员中的所选窗口部分，不改变在途、5m 准实时读数或 **Working set** 成员。
_Avoid_: KPI range, time filter, timeline window, history window

**Live window selector** (实时窗口选择器):
选择 **Live statistics window** 的控件；**Live workspace** 使用一个全局选择器，会话详情、上游 live 卡片与上游详情各有独立选择器。
_Avoid_: Time range picker, global filter

**Live call list** (调用记录):
会话或上游卡片及详情 scoped 尾部按调用开始时间倒序合并的 **In-flight request** 与 **Terminal record** 列表；在途行不占终态条数上限，不因优先显示而被置顶。
_Avoid_: Recent calls, call slots, activity list

**Pending terminal** (等待终态):
**In-flight request** 从 **Active snapshot** 消失、但 **Terminal record** 尚未到达时的短暂状态；保留最后已知阶段，随后才变为 **Unknown state**。
_Avoid_: Unknown, missing, stale

**Unknown state** (状态未知):
在途记录消失且宽限内没有终态记录时的状态；不是活跃请求，不计入在途数。
_Avoid_: Missing, lost, failed

**Prompt cache key**:
下游请求携带的缓存提示键；参与**Live conversation**聚合和**Affinity key**，不含正文。显式键缺失时，OMP 的 `X-Session-Id` 作为最后回退。两条路径都去除首尾空白、把空串归一化为缺失并截断到 256 字符，使用同一归一化值。
_Avoid_: Conversation ID, generic session ID

**Data freshness** (数据新鲜度):
事件发生到出现在**Live workspace**页面之间的时效；以最后事件时间、摄入延迟和连接状态表达。
_Avoid_: Latency, freshness score

**Web demo**:
用正式 App 树、正式路由与正式组件运行在 mock 运行时上的可体验管理面；不连接控制面、数据库、Docker、Caddy 或 Xray。
_Avoid_: Demo page, mock site, static preview

**Scene**:
Web demo 中可由正式路由定位的最终子页面；scene 决定路径与页面，不承载页面内的数据变体。
_Avoid_: Data variant, preset

**Preset**:
属于某个 scene 的数据与 mock 状态（默认填充值、mock 响应、初始获取态）；不占用独立路由，切换 scene 时回到该 scene 的默认 preset。
_Avoid_: Scene, sub-page

**Demo runtime**:
在首次渲染前安装 `/api/*` 拦截、提供演示身份并启动正式路由的运行时；`session-expired` 场景在演示登录前返回未认证，未覆盖的接口失败而不是回退真实网络。
_Avoid_: Demo mode flag, mock backend service

**Demo build**:
`web` 的独立构建目标，输出 `web/dist-demo` 且与生产前端不共用一次构建，靠 `--mode` 换掉唯一入口文档挂的模块；不进入 API 镜像，也不进入生产 `web/dist`。站点路径前缀是构建参数，不是源码常量。
_Avoid_: Production demo switch, embedded demo bundle

**Simulated mutation**:
demo 中只修改内存模型、立即在正式 UI 回显并在 Inspector 标记为模拟的写操作。
_Avoid_: Fake write, dry-run request

**Archive** (归档):
将实体从 live 读取中移除但保留实体、配置和引用的可恢复操作；在提供回收站的实体上由 **Recycle bin** 呈现，**Restore** 撤销，**Purge** 才是不可恢复删除。
_Avoid_: Soft delete, deleted, archived spec

**Recycle bin** (回收站):
控制面中已 **Archive** 实体的集合视图；第一版只覆盖 **Upstream**，其余可归档实体只提供 API/CLI **Restore**；不是独立持久实体，也不改变 **Archive** 的引用与唯一性语义。
_Avoid_: Trash can, deleted items, backup

**Restore** (恢复):
清除 **Archive** 状态，使实体及其保留配置重新参与 live 读取；不重建已 **Purge** 的实体，也不恢复已撤销的 **System API Key**。
_Avoid_: Undelete, recover, rollback

**Purge** (永久删除):
物理删除已 **Archive** 或已 **Retire** 实体的操作；不可恢复；外部引用会阻止 **Purge**（返回 409），实体自有子表由 **Purge** 显式删除。
_Avoid_: Hard delete, destroy, force delete

**Retire** (退役):
将实体从 live 读取中移除并保留其历史归因的不可恢复操作；不是 **Archive**，不进入 **Recycle bin**，只能由 **Purge** 删除，且仅指 `egress_proxies`/`proxy_subscriptions` 的不可恢复移除，核心实例的退役与自动销毁不适用本词。
_Avoid_: Archive, soft delete, deactivate

**Disable** (停用):
通过实体的启用状态停止其参与 live 行为；不是 **Archive**，不进入 **Recycle bin**，也不保留“已移除”语义。
_Avoid_: Archive, delete, soft delete

**Immutable price history** (不可变价格历史):
由 **Price revision**、**Price timeline**、**Price timeline version** 和 **Price segment** 组成的只追加、不可删除集合；**Price ledger scope** 的当前价格缓存（`models.billing` 与 `billing_revision_id`）不属于该历史。
_Avoid_: Price version history, price cache, editable history

### 导航与页面归属

**Top-level navigation** (一级导航):
应用外壳中顺序稳定的七个目标页；不包含页面内的范围、模式或展示形式。
_Avoid_: Main menu, top tabs

**Upstream surface** (上游界面):
一级导航“上游”承载的界面；同时提供运行态与管理，并以 **Presentation** 区分。
_Avoid_: Upstreams page, provider page

**Presentation** (展示形式):
**Upstream surface** 中可 URL 寻址的形态，当前为实时、列表与模型；不是 **Live view**。
_Avoid_: View, tab, mode

**Upstream detail** (上游详情):
单一上游的页面，路径 `/upstreams/:upstream_id/:tab`；分区依次为对话、模型、记录、路由与设置，不保留独立编辑页。
_Avoid_: Live upstream page, edit route

**Upstream settings tab** (上游设置分区):
**Upstream detail** 的最后分区 `/upstreams/:upstream_id/settings`，承载完整上游编辑器与上游作用域模型路由；保存后留在分区并提示下一轮配置快照生效。
_Avoid_: Edit page, drawer

**Access keys page** (访问密钥):
系统子导航中的一级页面，页内依次包含系统 API Key 与下游密钥两个区块；两个子项是页内锚点。
_Avoid_: Keys page, key group

**Downstream keys section** (下游密钥):
**Access keys page** 中的下游 Key 管理区块；不是独立页面，与系统 API Key 区分。
_Avoid_: Keys page, API keys

### 请求观测

**Request detail** (请求详情):
单次请求或 **Imported usage bucket** 的用量、延迟、错误与传输事实的只读视图；导入用量桶按聚合口径展示并明确标注，不展示请求或响应正文。
_Avoid_: Request page, trace view

**Request** (请求):
一次下游调用，对应一条终态用量记录。
_Avoid_: Call, invocation, API request

**Attempt** (尝试):
一个 **Request** 内对某个 **Candidate** 发起的一次上游 HTTP 发送；一个请求可以有多次尝试，只有 **Terminal attempt** 进入用量与计费。
_Avoid_: Try, retry, request

**Terminal attempt** (终态尝试):
产生下游响应的那次 **Attempt**；控制面的终态用量记录只描述它。
_Avoid_: Final try, last attempt

**Route trace** (路由轨迹):
一个 **Request** 的解析、候选、排序、**Attempt** 序列与终态的只读因果视图；每个字段必须标明是记录值、重算值还是未记录。
_Avoid_: Routing graph, decision tree, trace log

**Rejected request** (拒绝请求):
在任何 **Attempt** 之前被拒绝的下游调用；通常没有终态用量记录，不参与用量、费用与请求 KPI。空候选池是例外：它保留既有 `local_error` 终态记录，同时产生一条拒绝事实用于可见性。
_Avoid_: Failed request, blocked request

**Touched upstream** (经过上游):
至少收到一个 **Request** 的一次 **Attempt** 的上游；与 **Terminal attempt** 的上游区分。
_Avoid_: Attempted upstream, candidate upstream

**Trace provenance** (轨迹来源):
**Route trace** 字段的来源：记录值、按当前配置重算、或未记录；三者不得在展示上混淆。功能关闭时轨迹读面显示“已关闭”；这是功能状态，不是字段来源。
_Avoid_: Data quality, confidence

**Decision reason code** (决策理由代码):
路由轨迹中记录首个候选选择依据的封闭代码（如 `affinity_exact_binding`）；必须与规则、亲和、最近成功与档位字段一起展示，不得用自然语言段落替代。
_Avoid_: Explanation, rationale text

**Candidate reason code** (候选理由代码):
未被选中的候选相对首个候选的结构化比较代码（如 `no_affinity_binding`、`lower_tier`）；首个候选携带 **Decision reason code**。
_Avoid_: Alternative note, comparison prose

**Retry reason code** (重试理由代码):
由失败尝试的 `http_status` 与 `error_class` 推导的封闭代码；必须与这些字段及下一候选顺序一起展示。
_Avoid_: Retry explanation, retry narrative

**Records** (记录):
合并 **Live records** 与 **Request log** 的页面；用实时/历史模式切换，不是 **Request** 的同义词。
_Avoid_: Requests page, request log page

**Request log** (请求记录):
**Records** 页的历史模式；按时间区间检索历史用量记录，每行是一条可打开的 **Request detail**，记录既包含网关事件，也包含 **Imported usage bucket**。
_Avoid_: Usage list, request history page, request table

**Live records** (实时记录):
**Records** 页的实时模式；展示在途请求与最近 5 分钟的终态记录，默认两者都显示；设置状态筛选时只剩终态记录（**Terminal-only mode**），没有独立开关。与 **Request log** 共用列语义，但不做历史区间分析。
_Avoid_: realtime log, live table

**Terminal record** (终态记录):
已落库的终态用量行；在**Live records**中作为非在途行出现，既可能是网关事件，也可能是**Imported usage bucket**。
_Avoid_: Finished row, completed event

**Terminal-only mode** (仅终态模式):
**Live records** 只显示**Terminal record**并隐藏**In-flight request**的状态；由状态筛选隐式进入，没有独立开关，也不改变数据采集或其他视图。
_Avoid_: Filter, log mode

**Paused live records** (暂停实时记录):
**Live records** 的视图状态：行集合冻结，不出现新行；已有**In-flight request**仍更新阶段与耗时，终态后原地变成**Terminal record**；消失且无终态的行先显示**Pending terminal**，随后显示**Unknown state**并保留到恢复；仅因视图筛选不可见的行不标记“状态未知”。恢复后回到实时流。
_Avoid_: Frozen list, stopped stream

**Live render tick** (实时渲染节拍):
**Live workspace** 中统一推进计时字段的渲染节拍；已耗时、年龄、倒计时与窗口读数在同一节拍更新，SSE 帧到达本身不推进它。
_Avoid_: Frame, SSE frame, polling tick

**Insertion damping** (插入阻尼):
**Live records** 中新行进入列表的节流规则：新行按显示顺序逐条放行，积压时有界补齐；只影响视觉插入，不改变计数、筛选或暂停语义。
_Avoid_: Throttle, debounce, batch update

**Cache hit rate** (缓存命中率):
**Cached input tokens** 占 **Input tokens** 的比例；分子与分母必须来自同一批记录，任一计数缺失时该比例未知，不按 0 计入。
_Avoid_: Cache rate, 缓存率, hit ratio

**Gateway error classification** (网关错误分类):
**Core** 对转发失败的结构化归类，由 `error_class`、`error_code` 与固定安全消息组成；描述网关如何失败，不等同于 **Upstream error detail**。
_Avoid_: Upstream error, raw error

**Upstream error detail** (上游错误详情):
上游响应中结构化 `error` 对象的 `code`、`type` 与截断后的 `message`；用于解释网关错误分类背后的上游原因，不包含原始响应体。
_Avoid_: Upstream body, raw upstream error

**Failure chain** (失败因果链):
一次转发失败的三段因果序列：**Upstream error detail**、**Gateway error classification** 与 **Rewrite outcome**；三段合起来解释客户端最终收到该结果的原因。
_Avoid_: Error sections, error group

**Rewrite outcome** (改写结果):
客户端最终收到的下游状态与错误码，来源有三：命中状态改写规则时状态与错误码来自规则；本地固定映射（401/403、编码/协议、1xx/3xx 映射为 502）与无上游响应的传输/本地失败按固定映射合成状态；透传时沿用原始上游状态。三者中只有改写规则命中会带改写错误码；与上游状态、**Gateway error classification** 是不同层次的事实。
_Avoid_: Rewritten status, downstream error

**Request detail deep link** (请求详情深链):
`/live/records?mode=history&request=<request_id>` 形式的 URL 状态；打开时直接展示对应 **Request detail** 抽屉，不要求请求位于当前列表页或时间窗。旧 `/requests?request=` 重定向到该形式。
_Avoid_: Request permalink, share link

**Column preference** (列偏好):
**Records** 两种模式的列可见性与列顺序；保存在浏览器侧、按 `requests` 与 `live.records` 独立分区，不写入分享链接，也不随账号同步。
_Avoid_: Column config, table settings, 自定义列, user layout

### HUB Companion

**HUB Companion**:
可选的 userscript 浏览器伴生客户端。复用用户的 **HUB session token**，把 **HUB listing** 转换为 token-ne **Upstream**；不是核心网关组件。
_Avoid_: HUB plugin, HUB extension, marketplace extension

**HUB session token**:
HUB SPA 保存在浏览器存储中的用户 JWT；脚本只从 HUB 页面读取并在闭包内存中使用，不写入 GM 存储，也不进入 token-ne。
_Avoid_: HUB token, HUB JWT, HUB API key

**HUB LLM Key**:
HUB 项目内用于 `/v1/*` 的 API Key，作为 token-ne **Upstream** 的凭据；创建后只返回一次明文。
_Avoid_: HUB Key, upstream key

**HUB listing**:
HUB 资源市场中的渠道条目，包含模型、价格、成功率和客户端限制。
_Avoid_: marketplace channel, market item

**System API Key**:
管理员在 token-ne 系统模块创建的 scoped Bearer 凭据，用于脚本或自动化调用管理 API；与**下游 API Key**区分，可撤销、可查看最后使用时间。
_Avoid_: Companion token, pairing token, user API key, admin token, downstream key

**Upstream source**:
上游的创建来源元数据；`type` 为 `manual`、`hub_companion` 或 `system_api_key`，HUB 路径携带 **HUB LLM Key** 元数据（Key ID/名称）、listing 与项目元数据。
_Avoid_: upstream owner, upstream tag, hub link

**Managed upstream**:
`source.type=hub_companion` 的 token-ne **Upstream**。
_Avoid_: HUB upstream, auto upstream
