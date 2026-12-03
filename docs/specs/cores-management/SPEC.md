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
- `Deployment summary`（部署进度摘要）：Cores 页只展示活跃版本、最后一个不活跃版本和进行中部署的摘要区域。
- `Deployment record`（部署记录）：部署详情页中的完整历史行。

Interfaces:

- `/system/cores`：单页 Cores 入口，子导航锚点为 `#core-deployments`、`#core-inventory`、`#data-plane-settings`。
- `/system/cores/deployments`：部署记录详情页；只从部署进度摘要链接进入，不进入 Cores 子导航。
- `/api/cores`：返回 `versions`、`instances`、`deployments`；部署记录由服务端按创建时间倒序最多返回 100 条。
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

- 版本主行 MUST 显示版本号、镜像引用与 digest、控制协议版本、配置 Schema 范围、活跃实例数与实例总数、最近一次部署的状态与时间，以及“开始部署”“拉取镜像”操作。
- 版本主行 MUST NOT 显示合成的版本生命周期状态；实例数量与最近部署状态 MUST 直接使用接口事实表达。
- 展开子行 MUST 显示该版本的实例容器名、状态、权重、在途请求、配置已应用/目标 revision、Spool 未确认事件、最近心跳，以及“排水”“强制排水”“清理”操作。
- 实例操作 MUST 沿用现有可执行条件与阻塞说明；存在进行中部署时，“开始部署”MUST 保持禁用并说明原因。
- 没有版本时 MUST 显示登记版本的入口；某个版本没有实例时 MUST 在该版本的展开区域显示明确的空态。
- Inputs: 版本、实例、部署与 Spool 数据。
- Outputs: 版本主行、展开子行、可执行或禁用的操作。

### REQ-CM-004

- 部署进度区域 MUST 只显示 `Deployment summary` 与进入部署记录详情页的链接；MUST NOT 在该区域渲染完整部署历史表。
- 摘要 MUST 列出所有 `Active version`，并显示版本号、活跃实例数与权重合计；没有活跃版本时 MUST 显示明确空态。
- 摘要 MUST 显示最后一个 `Inactive version`：优先取最近一次 `completed` 部署的 `from_version`，且该版本当前没有正权重实例、也没有进行中部署指向它；否则取最近一个终态部署的 `to_version`，且该版本当前没有正权重实例、也没有进行中部署指向它；都不存在时 MUST 显示“—”。
- 摘要 MUST 显示所有非终态部署的阶段、目标版本、目标权重到下一阶段权重的摘要，以及阻塞或错误原因；没有进行中部署时 MUST 显示明确空态。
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
- Pass condition: 主行显示版本、镜像、协议/Schema、活跃/总实例数与最近部署；没有合成状态徽章；展开后显示实例字段与排水/清理操作；进行中部署时“开始部署”禁用并给出原因；空版本与空实例均有明确空态。

### VER-CM-004

- Method: 使用包含两个正权重版本、一次 `completed` 部署、一次 `failed` 部署和一次进行中部署的 fixture 渲染摘要。
- covers: `REQ-CM-004`
- Pass condition: 摘要列出两个活跃版本及权重；最后一个不活跃版本取最近一次 `completed` 部署的 `from_version`；有进行中部署指向的零权重版本不会被选为不活跃版本；没有可用旧版本时显示“—”；进行中部署显示阶段、目标→下一阶段权重与错误；“查看全部部署记录”链接到 `/system/cores/deployments`；摘要中不出现完整部署表。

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

## Related ADRs

None

## Visual Evidence

- None

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- `docs/specs/README.md`
- `GLOSSARY.md`
