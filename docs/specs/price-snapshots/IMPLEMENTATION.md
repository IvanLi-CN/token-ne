# 远程价格快照与手动价格更新实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实。

## Current Status

- Implementation: 已实现；本地验证通过，视觉证据待补。
- Lifecycle: active
- Catalog note: 固定远程源价格快照、最近 3 个不同版本保留、定时抓取、站内提醒与手动批准。

## Implementation Coverage

- Requirement coverage: `REQ-PSN-001` 到 `REQ-PSN-008` 已实现。
- Snapshot storage: `server/internal/store/price_snapshots.go` 与 `server/migrations/00042_price_snapshots.sql`；快照与内置价目表分开存储，与最近一版比较，内容不同才新增版本；最多保留 3 版。
- Scheduler: `server/internal/pricesnapshot/pricesnapshot.go` 复用现有计划任务子系统，任务 key 为 `prices.snapshot.refresh`，默认每天 03:00（业务时区）；仅当 `prices.sync` 与 `prices.auto_refresh` 同时开启时运行。进程入口在 `server/cmd/api/main.go`。
- API: `server/internal/httpapi/price_snapshots.go` 提供 `POST /api/price-snapshots/refresh`、`GET /api/price-snapshots`、`GET /api/price-snapshots/{snapshot_id}/updates`、`POST /api/price-snapshots/{snapshot_id}/apply` 与 `POST /api/price-snapshots/{snapshot_id}/dismiss`；契约在 `openapi.yaml`。
- Web: `web/src/features/price-sync/catalog.tsx` 在同一张价格源卡片内渲染“更新数据源”、两个功能开关、站内提醒与目录；`web/src/features/price-sync/snapshot-drawer.tsx` 提供默认全选、可逐行取消的确认抽屉。
- Apply: 复用现有价格修订与价格时间轴写入；没有自动应用路径，应用后历史费用不改写。
- Tests: `server/internal/pricesnapshot/pricesnapshot_test.go`、`server/internal/httpapi/price_snapshots_test.go`、`web/src/features/prices/prices.test.tsx` 与 `web/src/features/price-sync/catalog.test.tsx` 覆盖解析、层级价与额外 token 维度、功能门禁、刷新/失败分类、提醒保留、忽略与应用。

## Remaining Gaps

- 价格源卡片的远程快照更新、自动更新价格源开关、站内提醒与确认抽屉的视觉证据待重新生成；现有 `prices-sync*.png` 是旧界面基线。
- 窄屏与键盘操作仍待专项浏览器验证。

## Related Changes

- 见 `./HISTORY.md` 的 Related Changes。
