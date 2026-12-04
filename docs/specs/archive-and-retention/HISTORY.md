# 归档、退役与保留主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。

## 2026-12-04 需求锁定

- 删除审计确认：`models`、`upstreams`、`downstream_api_keys`、`egress_proxies`、`proxy_subscriptions`、`model_route_rules`、`upstream_models` 都是物理删除；`price_revisions`/`price_timelines` 无生产删除路径但缺少数据库保护。
- 采用 **Archive**（可恢复）、**Retire**（不可恢复）、**Purge**（物理删除）三层语义；`Disable` 仍只表示 `enabled=false`。
- 回收站第一版只覆盖 `upstreams`；代理实体退役后不提供 restore，恢复路径是新建并重新绑定。
- 价格历史改为不可删；`model_prices` 保留为当前覆盖缓存，可硬删。
- OpenAPI 计划从 `3.0.0` 升到 `4.0.0`，因为 `DELETE` 行为变化属于不兼容契约变更。
