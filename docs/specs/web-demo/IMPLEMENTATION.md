# Web Demo 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 事实。

## 当前状态

已实现 mock 运行时、独立站点构建目标、场景/预设两级注册与 Inspector。静态托管与 Playwright 配置仍是缺口。

已核实（`web/` 内）：

- `web/src/main.tsx` 只引用生产入口，不引用 `web/src/demo/`；生产 bundle 中不存在 `demo-scene-` 标识（`grep -r demo-scene- web/dist` 无输出）。
- `web/src/lib/api.ts` 的 `apiRequest` 是唯一 fetch 边界，固定请求 `fetch("/api" + path)`，因此 mock 只替换 `window.fetch` 即可覆盖全部页面。
- `web/src/demo/mock/transport.ts` 在首次渲染前安装，未映射的 `/api/*` 返回结构化 404 且不回落真实网络；非 `/api` 请求放行。
- `POST /api/upstreams/models/fetch` 在 mock 中按只读请求处理（不记入 Inspector 的模拟变更），响应由当前场景的预设决定：`upstreams-new` / `upstreams-edit`（`/upstreams/<id>/settings`）的 `model-fetch` 返回 5 个模型，`fetch-empty`（“获取模型空结果”）返回空数组，`fetch-error` 返回结构化 502。`list-empty`（“列表空结果”）预设让编辑器初始处于未获取状态，mock `/v1/models` 仍返回 5 个模型，与 `fetch-empty` 分开验证。`upstreams-new` / `upstreams-edit` 都有 `missing-upstream` 预设：`fetchPreviewModels` 只含 `atlas-mini-1`、`atlas-embed-3`，通过 `upstreamModels` 在创建页面里也预置 `atlas-1` 的本地绑定，用来展示“上游缺少”状态和行级 badge。`live-upstream` 场景以 `/upstreams/<id>/conversations` 为默认入口，匹配 `/upstreams/:upstream_id/:tab` 与裸 `/upstreams/:upstream_id` 重定向地址。
- `web/src/demo/mock/auth.ts` 覆盖 `GET /api/auth/me`、`GET /api/auth/config`、`POST /api/auth/login`；`session-expired` 场景在演示登录前返回 401，刷新后重新布防，登录后回到管理面。OIDC 启动端点保持不可用。
- `web/src/demo/mock/live.ts` 维护在途请求生命周期：`started_at` 稳定、阶段随已耗时推进、完成后以同一 `request_id` 发终态记录并移出活跃快照；`live` 场景新增 `fast`（约 1 秒一条在途、每 3 秒 2 条终态）与 `slow`（约 8 秒一条）预设，用于验证插入阻尼、列宽稳定与 500ms 渲染节拍。
- `web/src/demo/mock/transport-routes-auth.ts` 覆盖 `GET/PUT /api/settings/general`：设置页“常规”卡片在 demo 里可读取并保存业务时区，保存只改内存并记入 Inspector（来源从 `environment` 变为 `database`），缺失或非法 IANA 名称按服务端契约返回 422；`live.summary` 的 `timezone` 与日界窗口跟随该内存值。
- `web/src/demo/base-path.ts` 从 `import.meta.env.BASE_URL` 派生 `demoBasename`（当前构建为 `/`），并提供 `demoRoutePath()` 剥离 basename；`web/src/demo/entry.tsx` 以该 basename 启动正式 `App`，并在每次 location 变化后把 `demo`、`demo_preset` 与 `d_*` 合并写回 search，保留其他 query 与 hash。路由是场景权威：页面内导航到 `/upstreams/new`、详情分区或设置分区时，entry 会把 runtime 场景同步到该路由。
- Inspector 用两个控制台共享的 `Select`（Radix UI，`web/src/components/select.tsx`）分别选择场景（最终子页面 + 路径）和预设（当前场景的子项）；不手写原生 `<select>`。切换场景会重置为该场景默认预设。预设区分“获取模型空结果”和“列表空结果”：前者在绑定区渲染 `未获取到模型` 空态，后者渲染 `还没有获取模型列表` 空态；`web/src/demo/entry.tsx` 把预设的 `fetchPreview` 映射为 `initialFetchState` 放进路由 state，创建页与上游设置分区用它初始化编辑表单的获取结果区，因此切换预设会立即改变编辑表单内容。面板形态只存 `localStorage`；写操作标注 `simulated` 并记录在近期变更列表。页面存在 `[role="dialog"]` 时，Inspector 提升到模态遮罩之上，右侧浮层/抽屉布局移到左侧，避免被抽屉覆盖；Radix 模态会锁 `body` 的 `pointer-events`，Inspector 与 portaled 菜单恢复 `pointer-events:auto`，菜单经 `contentClassName` 提高到 z-index 110。
- `web/vite.config.ts` 只有一个入口文档 `web/index.html`：其中的 `__entry__` 脚本占位由 `token-ne-entry-swap` 按 mode 替换，demo 换成 `/src/demo/entry.tsx` 并把标题改为 `token-ne demo`、robots 改为 `noindex`；`dev:demo` 与 `build:demo` 都只传 `--mode demo`，没有任何第二个 HTML 文件。demo 模式使用 `outDir=dist-demo`，`base` 由构建参数覆盖。`generateBundle` 守卫拒绝生产构建中出现 `src/demo/` 模块。

## 实现覆盖

| Requirement | Implementation | Tests |
| --- | --- | --- |
| `REQ-DEMO-001` | `web/src/demo/entry.tsx`、复用 `App.tsx`/`app/router.tsx` | `web/src/demo/mount.test.tsx` |
| `REQ-DEMO-002` | `web/src/demo/mock/transport.ts` | `web/src/demo/mock/transport.test.ts`（未映射路径 fail-closed；模型获取为只读 POST；preset 决定成功/空/失败） |
| `REQ-DEMO-003` | `web/src/demo/mock/auth.ts`、`web/src/demo/scenes/` | `web/src/demo/session.test.tsx`（401 → 登录 → 回到管理面） |
| `REQ-DEMO-004` | `web/src/demo/mock/state.ts`、`web/src/demo/inspector/` | Inspector 的 `simulated` 标记与变更列表 |
| `REQ-DEMO-005` | `web/package.json`（`build:demo`）、`web/vite.config.ts`（`token-ne-entry-swap`）、`web/index.html`、`web/src/demo/base-path.ts` | `bun run build:demo` → `dist-demo/index.html` 只挂 demo 入口；`session.test.tsx` 只覆盖默认构建的 basename（`BASE_URL` 恒为 `/`） |
| `REQ-DEMO-006` | `web/src/demo/share-state.ts`、`web/src/demo/runtime.ts`、`web/src/demo/base-path.ts` | 刷新与客户端导航后保留 `demo`/`demo_preset`/`d_*`；`session.test.tsx` 覆盖 URL 往返与非法预设回退 |
| `REQ-DEMO-007` | `web/src/demo/inspector/` | 面板形态持久化在 `localStorage` |
| `REQ-DEMO-008` | `web/build/demo-route-documents.ts`、`web/src/app/route-paths.ts`、`web/src/demo/scenes/`、`web/src/lib/guards.ts` | `router.test.tsx` 断言路由清单与路由表一致、尾斜杠保留返回目标；demo 构建为静态路由和具体场景路径发文档，动态模式走 `404.html`；`.github/workflows/deploy-demo.yml` 逐条 `cmp` 目录文档 |
| `REQ-DEMO-009` | `web/vite.config.ts`（`generateBundle` 守卫）、`web/index.html` | `grep -r demo-scene- web/dist` 无输出 |
| `REQ-DEMO-010` | `web/src/demo/scenes/` | 场景与预设只含合成数据 |
| `REQ-DEMO-011` | `web/src/demo/scenes/`（scene/preset 注册与父子关系）、`web/src/demo/entry.tsx`（`fetchPreview` → `initialFetchState`）、`web/src/features/upstreams/page.tsx`（创建页 `initialFetch`）、`web/src/features/upstreams/detail.tsx`（详情/设置分区路由 state）、`web/src/demo/runtime.ts`（`setPreset`）、`web/src/components/select.tsx`、`web/src/demo/inspector/panel.tsx`（两个共享 Select）、`web/src/app/router.tsx`（创建路由、详情分区、设置分区与旧路由重定向） | `web/src/demo/inspector/panel.test.tsx`、`web/src/demo/session.test.tsx`、`web/src/app/router.test.tsx`、`web/src/features/models/management.test.tsx`、`web/src/demo/mock/transport.test.ts` |

## 与生产交付的边界

- `web/dist-demo` 不进入 `server/Dockerfile`；`COPY web/dist ./internal/web/dist` 保持不变。
- `web/src/main.tsx` 不引用 `demo/`；demo 与生产共用 `web/index.html`，由 `--mode` 换掉它唯一的入口脚本，不存在第二个 HTML 入口。
- 生产 bundle 不包含 scene 标识。

## 剩余缺口

- 无 `playwright.config.ts` 与 `web/e2e/`；页面级 demo 证据目前靠一次性浏览器脚本与手工快照。
- GitHub Pages 已由 `deploy-demo.yml` 覆盖；首次启用是一次人工步骤（见 `docs/runbooks/release.md`），在此之前该 workflow 会因没有 Pages 站点而失败。本地已验证：以 `dist-demo/404.html` 兜底、目录命中返回 `index.html`、无尾斜杠先 301 的等效静态服务下，全部已发文档与带尾斜杠形式均 200，未知路径 404，`/assets/` 未命中资源 404。
- 未做：demo 产物大小预算、CI 中的 `build:demo` 冒烟、Inspector 的 reduced-motion 分支测试。

## 本地运行

- 生产入口：`cd web && bun run dev`，打开 `http://127.0.0.1:60080/`，`/api`、`/v1` 代理到 `TOKEN_NE_API`（缺省 `http://127.0.0.1:8080`）。
- demo 入口：`bun run dev:demo`，打开 `http://127.0.0.1:60081/`，带热更新；mock 在渲染前接管 `/api`，不需要控制面。dev server 下 `BASE_URL` 为 `/`，走不到前缀分支。
- 上游模型获取场景 + 预设：`http://127.0.0.1:60081/upstreams/new?demo=upstreams-new&demo_preset=model-fetch`；创建页由 `/upstreams/new` 路由打开并预填名称、Base URL 与密钥，并通过 chip/下拉承载预设种子结果（5 个模型、列表空态、获取空态或错误态）。设置预设：`/upstreams/demo-scene-upstream-1/settings?demo=upstreams-edit`。切到 `list-empty` / `fetch-empty` / `fetch-error` 立即改变获取结果区，不需要额外点击。
- 产物核对：`bun run build:demo` 产出 `web/dist-demo`，其中每条已知路由各有一份与根文档字节相同的 `index.html`，另有 `404.html`；带前缀则 `bun run build:demo -- --base=/token-ne/`，两份文件都从该前缀解析资源。
- 部署：向 `deploy-demo.yml` 传 tag 即可重发或换前缀，例如 `gh workflow run deploy-demo.yml -f tag=v0.1.0 -f base=/`。

## 不做什么

- 不新增 MSW 或任何 mock 依赖（见 ADR 0016 的 rejected alternatives）。
- 不给生产路由加 demo 分支。
- 不把 demo 打进 API 镜像。
