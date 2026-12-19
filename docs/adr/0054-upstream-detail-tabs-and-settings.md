# 上游详情采用路径分区并吸收设置页

上游运行态详情原在 `/live/upstreams/:id`，以 `?section=conversations|models|records|route` 分区；配置编辑另在 `/upstreams/:id/edit`。同一实体存在两个互不共享入口的页面，列表里的“编辑”与实时卡片打开的“详情”割裂，设置也无法从详情直接到达。owner 要求去掉独立编辑页，详情统一到 `/upstreams/:id`，分区写成路径。

## Decision

- 上游详情是单一页面，canonical 路径为 `/upstreams/:upstream_id/:tab`，tab 固定为 `conversations | models | records | route | settings`，顺序固定且 `settings` 在末尾。
- `settings` 承载完整上游编辑器（连接、请求策略、模型绑定与上游作用域模型路由），与既有编辑页字段和保存语义一致；保存后留在当前 tab，以已保存状态提示下一轮配置快照生效，并刷新上游与模型目录。
- 裸 `/upstreams/:upstream_id` 重定向到 `/upstreams/:upstream_id/conversations`，保留查询、hash 与 location state；未知 tab 显示明确的不可用状态，不回退到列表。
- 列表展示形式的名称链接与“详情”入口进入 `/upstreams/:upstream_id/conversations`，不再提供独立编辑入口；实时卡片同样进入该地址。原入口通过 location state 记录来源，详情返回按来源回到 `/upstreams?presentation=list` 或 `/upstreams?presentation=live`；直接深链默认返回列表。
- 旧路由保留兼容：`/live/upstreams/:upstream_id?section=<tab>` 重定向到 `/upstreams/:upstream_id/:tab`，保留其余查询（如 `scope`）；`/upstreams/:upstream_id/edit` 重定向到 `/upstreams/:upstream_id/settings`，保留查询、hash 与 state。
- 上游管理 API、SSE topic 与 `live.upstream-detail` 载荷不变；`live.upstream-detail` 仍以 `section=conversations|models` 区分列表 topic。
- Demo 场景与部署检查同步：`live-upstream` 使用 `/upstreams/<id>/conversations`，`upstreams-edit` 使用 `/upstreams/<id>/settings`，并保留旧路径到对应场景的匹配。

## Alternatives rejected

- 继续用 `?section=` 查询分区：路径与页内状态混在查询中，分享和标签标题不够直观，也与 owner 指定的 `/upstreams/:id/:tab` 不符。
- 保留 `/upstreams/:id/edit` 独立页：同一实体两个页面，列表与详情入口割裂，且设置 tab 的入口仍需额外跳转。
- 设置改为抽屉或模态：上游设置包含多段字段、绑定与路由，属于需要独立页面承载的复杂编辑；抽屉会把路径与深链又拆回两套。
- 把设置拆成多个 tab：连接、绑定与请求策略是一次原子保存的整体，拆分会产生多个保存入口和草稿边界。

## Consequences

- ADR 0050 中“上游运行态详情与配置编辑页保持分离”的结论由本决定取代；导航收敛、7 项一级导航与单一 SSE 工作区不变。
- 列表操作文案由“编辑”变为“详情”；原书签和外部脚本使用的 `/upstreams/:id/edit` 与 `/live/upstreams/:id` 仍可打开，只是落到新的路径分区。
- 详情页的返回目标由显式来源 state 决定；直接打开详情链接默认返回列表，实时卡片打开的详情返回运行态网格。
- Demo 静态路由文档的生成与部署校验改查详情/设置场景路径；动态模式仍由 `404.html` 兜底。
