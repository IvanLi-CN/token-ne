# Cores 管理页

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: Cores 页当前把部署历史、数据面设置、核心实例和核心版本四张卡连续堆在一页。部署历史占满首屏，数据面设置没有子导航入口，实例与版本分成两张表后难以看清“某个版本下有哪些实例、是否正在接流量”。
- In scope: Cores 页的信息架构、子导航锚点、部署进度摘要、版本与实例合并列表、分页行为、部署记录详情页、数据面设置入口，以及这些界面的稳定标签。
- Out of scope: 修改核心部署状态机、新增核心操作、扩展 `/api/cores` 的历史保留上限、后端分页、数据面设置项的语义变更，以及产品版本发布流程。

## Terms and Interfaces

- `Core version`（核心版本）：已登记、可用于部署的 Core 制品身份；由版本号、镜像引用、控制协议版本与配置 Schema 范围标识。
- `Core instance`（核心实例）：由控制面创建并运行的一个 Core 容器；持有独立状态目录、权重、配置 revision 与 Usage spool。
- `Core deployment`（核心部署）：把某个 `Core version` 的实例从零权重引入、验证并逐步切换流量的编排记录。
- `Active version`（活跃版本）：当前至少有一个 `Core instance` 持有正权重的 `Core version`；滚动升级期间可以同时存在多个。
- `Inactive version`（不活跃版本）：曾经参与部署、当前没有任何正权重实例、且没有进行中部署指向的 `Core version`；部署摘要展示其中最近的一个。
- `Version inventory`（版本清单）：Cores 页中按版本组织的单一列表；版本为主行，实例为展开子行。
- `Deployment summary`（部署进度摘要）：Cores 页以多轨道时间轴展示实际请求数或配置权重，标出上一版本、当前接流版本和尚未接流的新版本；进行中的部署标注在对应版本上。
- `Deployment record`（部署记录）：部署详情页中的完整历史行。
- `Core status`（核心状态）：由部署状态、实例状态与正权重聚合出的唯一展示状态；每个版本或轨道只允许一个状态 chip，不新增后端状态字段。

Interfaces:

- `/system/cores`：单页 Cores 入口，子导航锚点为 `#core-deployments`、`#core-inventory`、`#data-plane-settings`。
- `/system/cores/deployments`：部署记录详情页；只从部署进度摘要链接进入，不进入 Cores 子导航。
- `/api/cores`：返回 `versions`、`instances`、`deployments`；部署记录由服务端按创建时间倒序最多返回 100 条，并在 `deployments[].weight_history` 暴露每个部署阶段实际应用的实例权重。
- `/api/cores/traffic?minutes=15&interval=5`：按 `usage_events.occurred_at` 与 `core_version` 返回完成请求数时间桶，单位为每桶的请求数量；长请求在完成时才落桶，因此切流后旧版本仍有尾流量；不新增持久化采样表。
- `/api/data-plane-settings`：读取与保存全局数据面设置。

## Requirements

### REQ-CM-001

- `/system/cores` MUST 保持单页结构，Cores 子导航 MUST 依次提供“部署进度”“核心实例与版本”“数据面设置”三个锚点。
- 三个锚点 MUST 分别指向 `#core-deployments`、`#core-inventory`、`#data-plane-settings`；哈希导航 MUST 滚动到对应卡片并保留现有锚点高亮反馈。
- 旧的 `#core-instances` 与 `#core-versions` MUST NOT 继续作为子导航目标；页面 MUST NOT 同时保留独立的实例卡与版本卡。
- Inputs: 子导航条目、当前路径与 hash。
- Outputs: 对应的 active 子导航状态与滚动目标。

### REQ-CM-002

- Cores 页 MUST 用一张 `Version inventory` 取代原有的独立实例表和版本表；每个 `Core version` MUST 只占一个主行，实例 MUST 只出现在该版本的展开子行中。
- 版本 MUST 按语义版本数值降序排列；版本字符串相同时 MUST 按 `created_at` 降序，再按 ID 稳定排序。不得按字符串字典序排列。
- `Version inventory` MUST 每页显示 10 个版本，并提供页码与总数；分页 MUST 在已获取的数据上完成，不得要求新增服务端分页参数。
- 首次渲染时 MUST 自动展开所有 `Active version` 的主行，其余版本 MUST 默认折叠；操作者可以逐行展开或折叠。
- 轮询刷新 MUST 保留当前页码；仅当版本总数缩小导致当前页越界时，MUST 钳制到最后一个有效页。排序集合变化时 MUST 回到第 1 页。
- Inputs: `/api/cores` 的 `versions`、`instances`、`deployments`。
- Outputs: 分页后的版本行、展开状态和页码控件。

### REQ-CM-003

- 版本主行 MUST 显示版本号、镜像引用与 digest、控制协议版本、配置 Schema 范围、活跃实例数与实例总数、最近一次部署的时间，以及“开始部署”“拉取镜像”操作。
- 版本主行 MUST 只显示一个 `Core status` chip；该 chip MUST 按本文复合状态模型生成。主行 MUST NOT 同时显示“当前接流版本”“部署进行中”“部署中的新版本”“上一版本”或原始后端状态等多个 chip。
- 展开子行 MUST 显示该版本的实例容器名、权重、在途请求、配置已应用/目标 revision、Spool 未确认事件、最近心跳，以及“排水”“强制排水”“清理”操作；实例生命周期只作为普通文本，MUST NOT 再渲染第二个状态 chip。
- 实例操作 MUST 沿用现有可执行条件与阻塞说明；存在进行中部署时，“开始部署”MUST 保持禁用并说明原因。
- 没有版本时 MUST 显示登记版本的入口；某个版本没有实例时 MUST 在该版本的展开区域显示明确的空态。
- Inputs: 版本、实例、部署与 Spool 数据。
- Outputs: 版本主行、展开子行、可执行或禁用的操作。

### REQ-CM-004

- 部署进度区域 MUST 只显示 `Deployment summary` 与进入部署记录详情页的链接；MUST NOT 在该区域渲染完整部署历史表。
- 摘要 MUST 使用多轨道堆叠面积时间轴呈现：默认显示实际请求数，并可按部署阶段切换查看配置权重；不同版本 MUST 使用不同颜色区分，并提供可读的流量/权重数据表。堆叠顶部是总流量。
- 实际流量 MUST 使用既有 `usage_events` 按 `occurred_at` 固定时间桶和 `core_version` 聚合完成请求数，默认 5 秒桶、最近 15 分钟。该口径必须保留长请求的完成尾流量，不得用准入计数把切流画成瞬时完成。MUST NOT 新增长期保存的高频采样表。
- 实际流量的悬浮详情与数据表 MUST 显示桶内完成请求数量及其桶间隔；悬浮详情与图例 MUST 同时显示当前实例按权重归一化后的设定流量比例。
- 配置权重时间轴 MUST 使用部署记录的 `weight_history`；默认窗口为最近 24 小时，最新部署仍未终态时 MAY 扩展到该部署开始时间，但上限 MUST NOT 超过 7 天。窗口内没有阶段样本时 MUST 显示明确提示。
- 实际流量与配置权重是不同口径：前者是完成请求数量，后者是路由权重；UI MUST 明确区分并允许切换。UI MUST NOT 假设最多只能有两个活跃版本；轨道数量必须随数据增长。
- 摘要的每个版本轨道和图例项 MUST 只显示一个 `Core status` chip；版本号、活跃实例数、权重合计、进行中部署的额外说明 MUST 使用普通文本，不得再增加第二个 chip。
- 摘要 MUST 列出所有 `Active version`，并显示版本号、活跃实例数、权重合计与唯一复合状态；没有活跃版本时 MUST 显示明确空态。
- 摘要 MUST 显示最后一个 `Inactive version`：优先取最近一次 `completed` 部署的 `from_version`，且该版本当前没有正权重实例、也没有进行中部署指向它；否则取最近一个终态部署的 `to_version`，且该版本当前没有正权重实例、也没有进行中部署指向它；都不存在时 MUST 显示“—”。它 MUST 与活跃版本一样只显示一个复合状态 chip。
- 摘要 MUST 显示所有非终态部署的阶段、目标版本、目标权重到下一阶段权重的摘要，以及阻塞或错误原因；没有进行中部署时 MUST 显示明确空态。部署阶段名称可以作为普通文本，不得为同一版本再加一个部署状态 chip。
- Inputs: `/api/cores` 的 `deployments`、`instances`、`versions`。
- Outputs: 活跃版本、最后一个不活跃版本、进行中部署摘要与详情页链接。

### REQ-CM-005

- `/system/cores/deployments` MUST 作为独立部署记录页存在，标题为“部署记录”，并提供返回 Cores 的入口。
- 该页 MUST 不在 Cores 子导航中增加常驻条目；只能从部署进度摘要的“查看全部部署记录”进入。
- 部署记录 MUST 按创建时间倒序排列，每页 10 条，并提供页码与总数；MUST 保留现有的部署阶段、目标版本、权重、阻塞/错误、最近更新、切换权重与回滚操作。
- 页面 MUST 明确说明服务端只保留最近 100 条部署记录，不得暗示可浏览无限历史。
- Inputs: `/api/cores` 的 `deployments`。
- Outputs: 分页后的完整部署记录与现有操作。

### REQ-CM-006

- 数据面设置 MUST 继续位于 `/system/cores` 单页内，并在 `Version inventory` 之后渲染；MUST NOT 新增独立的数据面设置路由或第二份设置卡。
- 数据面设置区域 MUST 使用 `#data-plane-settings` 作为锚点，并遵循现有锚点卡片的滚动与高亮行为。
- 现有流式 usage 注入、请求压缩默认值、关闭确认与保存回执行为 MUST 保持不变。
- Inputs: `/api/data-plane-settings` 与现有设置交互。
- Outputs: 单一设置区域、锚点入口与保存结果。

### REQ-CM-007

- 合并后的区域标签 MUST 统一为“核心实例与版本”；页面标题仍为“Cores”，数据面设置标签保持“数据面设置”。
- UI 中的“活跃版本”“不活跃版本”“核心版本”“核心实例” MUST 与本文术语一致；MUST NOT 用“核心版本”指代整个合并区域，也不得把数据面设置描述为单个实例的属性。
- Inputs: 子导航、区域标题、表头与空态文案。
- Outputs: 一致的界面术语。

### REQ-CM-008

- Cores 页的版本主行、部署摘要图例与每个版本轨道 MUST 使用唯一的 `Core status` chip；同一个版本或轨道 MUST NOT 出现第二个状态 chip。
- `Core status` MUST 由部署状态、实例状态和权重派生，不新增数据库状态或 API 字段。
- 派生 MUST 使用 `## Composite Status Model` 的优先级与状态表；未知后端值 MUST NOT 作为原始英文 chip 直接露出，MUST 降级为 `历史` 或明确错误文本。
- Inputs: 版本的实例集合、相关部署（进行中或最近终态）及其角色。
- Outputs: 每个版本一个复合状态 chip；实例行、摘要说明与图例只保留文本信息。

## Composite Status Model

复合状态解决两个现有状态机在界面上并列显示的问题：部署状态机描述编排阶段，实例状态机描述容器生命周期；同一个版本只能有一个用户可见状态。

### 输入

- `relevant deployment`：若存在涉及该版本的非终态部署，取最新一条；否则取最近一条涉及该版本的终态部署。
- `role`：该版本在 `relevant deployment` 中是 `target`、`source` 或 `none`。
- `active`：该版本至少一个实例 `weight > 0`。
- `instance states`：该版本全部实例的生命周期状态集合。

### 复合状态列表（按优先级从上到下）

| # | 状态 | chip | 适用角色 | 判定 |
|---|---|---|---|---|
| 1 | `failed` | 失败 | target / 无部署 | 相关部署为 `failed` 且版本是 target；或没有相关部署且该版本所有实例均为 `failed` |
| 2 | `rolling_back` | 回滚中 | target / source | 相关部署为 `rolling_back` |
| 3 | `rolled_back` | 已回滚 | target | 最近相关部署为 `rolled_back`，且该版本没有正权重实例 |
| 4 | `draining` | 排水中 | source / 无部署 | 相关部署为 `draining_old` 且版本是 source；或没有正权重实例且存在 `draining` 实例 |
| 5 | `warming` | 预热中 | target / 无部署 | 相关部署为 `pending` / `warming` 且版本是 target；或没有正权重实例且存在 `pending` 实例 |
| 6 | `ready` | 待切换 | target | 相关部署为 `ready`，版本是 target，且没有正权重实例 |
| 7 | `shifting` | 切换中 | target / source | 相关部署为 `shifting`，且版本是 target 或 source |
| 8 | `serving` | 接流中 | any | 存在正权重实例，且没有涉及该版本的非终态部署 |
| 9 | `stopping` | 停止中 | any | 没有正权重实例，且存在 `stopping` 实例 |
| 10 | `pruning` | 清理中 | any | 没有正权重实例，且存在 `pruning` 实例 |
| 11 | `stopped` | 已停止 | any | 没有正权重实例，且全部实例均为 `stopped` |
| 12 | `pruned` | 已清理 | any | 全部实例均为 `pruned` |
| 13 | `unused` | 未部署 | any | 该版本没有任何实例 |
| 14 | `historical` | 历史 | any | 没有正权重实例、没有相关部署、且没有命中以上状态 |

### 组合规则

- `draining_old` MUST 映射为 `draining`；`completed` 不作为 chip：target 接流后显示 `serving`，source 排水后显示 `draining` / `stopped`。
- `blocked` 当前后端没有写入点，MUST NOT 作为复合状态；`ready` / `blocked` 实例值当前也没有后端写入点，MUST NOT 参与判定。
- 三个活跃版本这种异常态不会产生多个 chip：每个版本仍是自己的 `serving` 或 `shifting`，但版级信息用文本显示“3 个活跃实例”；不得为“多版本”再加一个全局 chip。
- 未知部署/实例值 MUST 归入 `historical` 并在开发诊断中记录，不得直接把原始英文值渲染成 chip。

### 复合状态机

```mermaid
stateDiagram-v2
    [*] --> unused
    unused --> warming: 创建目标版本部署
    warming --> ready: 实例就绪且权重为 0
    warming --> failed: 启动/健康检查失败
    ready --> shifting: target 首次获得正权重
    ready --> failed: 就绪超时
    shifting --> serving: target 达到 100% 且部署 completed
    shifting --> draining: source 权重归零
    shifting --> rolling_back: 触发回滚
    shifting --> failed: 无法应用权重/健康检查失败
    draining --> stopping: 在途与 spool 清零
    draining --> failed: 排水失败或超时
    stopping --> stopped: 容器停止
    stopped --> pruning: 开始清理
    pruning --> pruned: 清理完成
    rolling_back --> rolled_back: target 回滚完成
    rolling_back --> serving: source 恢复权重
    rolling_back --> failed: 回滚失败
    serving --> warming: 新部署指向该版本
    failed --> warming: 重新部署
    rolled_back --> warming: 重新部署
    stopped --> warming: 新部署指向
    pruned --> warming: 新部署指向
    historical --> warming: 新部署指向
    serving --> historical: 版本退出接流且无相关部署
    stopped --> historical: 版本仅保留历史记录
    pruned --> historical: 版本仅保留历史记录
```

图中的 `target` / `source` 指版本在相关部署中的角色；同一个复合状态在不同版本上只显示一个 chip。`failed` 是目标版本失败时的可见状态，旧版本仍有正权重时保持 `serving`。

## Verification

### VER-CM-001

- Method: 渲染 `/system/cores`，检查子导航顺序、href、锚点滚动与卡片数量。
- covers: `REQ-CM-001`, `REQ-CM-006`, `REQ-CM-007`
- Pass condition: 子导航依次为“部署进度”“核心实例与版本”“数据面设置”；三个 href 分别为 `#core-deployments`、`#core-inventory`、`#data-plane-settings`；数据面设置只出现一次且位于版本清单之后；旧锚点不再出现在导航中。

### VER-CM-002

- Method: 使用包含 `0.10.0`、`0.9.0`、`0.9.0` 同级版本、多实例和 11 个以上版本的 fixture 渲染 Cores 页。
- covers: `REQ-CM-002`
- Pass condition: 版本按 `0.10.0` 在 `0.9.0` 之前排列；同级版本按 `created_at` 降序；每页 10 个版本；页码与总数可见；活跃版本默认展开，其他版本默认折叠；轮询刷新不改变当前页。

### VER-CM-003

- Method: 对版本主行、展开实例行和操作禁用条件做组件交互测试。
- covers: `REQ-CM-003`
- Pass condition: 主行显示版本、镜像、协议/Schema、活跃/总实例数与最近部署时间；主行只有唯一一个复合状态 chip；展开后显示实例字段（不重复状态 chip）与排水/清理操作；进行中部署时“开始部署”禁用并给出原因；空版本与空实例均有明确空态。

### VER-CM-004

- Method: 使用包含三个正权重版本、带实际流量时间桶的 fixture 渲染摘要。
- covers: `REQ-CM-004`
- Pass condition: 多轨道堆叠面积图默认显示最近 15 分钟、5 秒桶的请求数量，三个活跃版本颜色不同；悬浮详情显示请求数量与当前实例设定占比，数据表显示请求数量；切换到“配置权重”后显示最近 24 小时的阶段权重；实际流量不新增持久化采样表；图例与每个版本轨道只显示一个复合状态 chip，版本角色与权重用普通文本；最后一个不活跃版本取最近一次 `completed` 部署的 `from_version`；没有可用旧版本时显示“—”；“查看全部部署记录”链接到 `/system/cores/deployments`；摘要中不出现完整部署表。

### VER-CM-005

- Method: 访问 `/system/cores/deployments`，检查路由、标题、返回入口、分页、100 条说明与部署操作。
- covers: `REQ-CM-005`
- Pass condition: 页面标题为“部署记录”；Cores 子导航不新增常驻条目；记录按创建时间倒序、每页 10 条；页码与总数可见；显示最近 100 条说明；切换权重与回滚操作仍可用。

### VER-CM-006

- Method: 在数据面设置区域执行开关关闭确认、压缩默认值保存与回执检查。
- covers: `REQ-CM-006`
- Pass condition: 设置区域仅出现一次；关闭流式 usage 注入仍需确认；保存后回执与现有行为一致；锚点入口滚动到该区域。

### VER-CM-007

- Method: 检查子导航、区域标题、表头、空态与文档术语。
- covers: `REQ-CM-007`
- Pass condition: 合并区域统一显示“核心实例与版本”；“活跃版本”“不活跃版本”“核心版本”“核心实例”的用法与术语定义一致；数据面设置不被描述为实例级配置。

### VER-CM-008

- Method: 用以下 fixture 检查复合状态映射，且每个版本/轨道只有一个 chip。
- covers: `REQ-CM-008`
- Pass condition: `completed` 的 target 显示 `接流中`、source 显示 `已停止`；`shifting` 的 target/source 都显示 `切换中`；`draining_old` 的 source 显示 `排水中`；`warming` 的 target 显示 `预热中`；`ready` 的 target 显示 `待切换`；`failed` 的 target 显示 `失败`；没有实例的版本显示 `未部署`；任何情况下同一版本都不出现第二个状态 chip。
- 三活跃版本 fixture MUST 显示三个版本的各自复合 chip，并在普通文本中显示“3 个活跃实例”，不得增加第四个全局状态 chip。

## Related ADRs

None

## Visual Evidence

- None

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- `docs/specs/README.md`
- `GLOSSARY.md`
