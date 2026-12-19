# Web Demo

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: token-ne 的正式管理 Web 只能对着真实控制面运行，必须登录、必须存在数据库、Docker 与 Caddy。审阅者、潜在用户和 Agent 无法在不启动整套后端、不产生真实写操作的前提下看到真实页面行为。
- In scope: 正式 App 树与正式路由的 mock-only 运行时、独立 demo 构建目标、场景与状态注册、URL 可分享状态、Inspector 控制面板、写操作内存回显、demo 静态产物与深链恢复。
- Out of scope: 真实后端、真实 Docker/Caddy/Xray 调用、真实下游 `/v1/*` 流量、生产镜像内嵌 demo、Storybook 组件画廊、多租户与权限模型、演示数据持久化。

## Terms and Interfaces

- `Demo runtime`：在 React 首次渲染之前安装 mock transport、提供演示身份（`session-expired` 场景在演示登录前返回未认证），并以正式 `routes` 启动的运行时。
- `Demo build`：`web` 的独立 Vite 构建目标，由 `--mode demo` 选中的入口替换 `web/index.html` 中的唯一入口脚本，产物 `web/dist-demo` 的入口文档仍为 `index.html`，不进入 API 镜像；`base` 由构建参数决定，仓库不固定取值。
- `Demo base`：该次构建的站点路径前缀，经 `vite build --base=<prefix>` 传入；未传时取配置默认值。`base` 是部署参数，不是源码常量。
- `Demo site`：由自己的静态站点提供的 demo 部署，站点前缀即 `Demo base`；不与生产 SPA 共用路径空间。
- `Scene`：可由正式路由定位的最终子页面或其页内锚点；`path` 是它在生产 `routes` 中的路径，可带 `#fragment`。现有场景为 `overview`、`requests`、`models`（`/system/models`）、`upstreams`、`live-upstream`（`/upstreams/<upstream_id>/conversations` 的演示实例）、`upstreams-new`（`/upstreams/new`）、`upstreams-edit`（`/upstreams/<upstream_id>/settings` 的演示实例）、`keys`、`cores`、`features`、`prices`（`/system/models#prices`）、`settings`，以及登录跳转演练 `session-expired`。
- `Preset`：属于一个场景的数据与 mock 预设（默认填充值、mock 劫持行为等），以 `presets[scene]` 定义；不占用独立路由，是场景的子项。场景切换时预设回到该场景的默认项。
- `Persona`：演示用的管理员身份；只影响 UI 可见文案与权限提示，不产生真实会话。
- `Share state`：写入 URL query 的可分享状态（persona、network、data 开关），前缀 `d_`；scene 使用 `demo=<scene-id>`，preset 使用 `demo_preset=<preset-id>`，二者不进入 `d_` 组。
- `Panel layout`：Inspector 的展示形态（pinned rail / floating / drawer / collapsed bubble），**只**存 `localStorage`（沿用 `token-ne.` 前缀，例如 `token-ne.demo.panel`），不进入分享 URL。
- `Simulated mutation`：只修改内存模型的写操作，必须在 Inspector 中标注并保留近期记录。
- Interfaces: 正式 `web/src/lib/api.ts` 的 `apiRequest`（唯一 fetch 边界）、正式 `web/src/app/router.tsx` 的 `routes`、demo 入口 `web/src/demo/`、`web/src/demo/base-path.ts` 的前缀派生、`Demo base` 与站点内任意子路径。
- `Demo router`：以构建的 `BASE_URL` 派生出的 basename 启动的正式 `routes`，读写 `window.location` 与 history；不能用只存在于内存的 router，否则 `demo`/`demo_preset`/`d_*` 无法跨刷新保持。

## Requirements

### REQ-DEMO-001

- The demo MUST reuse the production `App` tree, production `routes`, and production components; it MUST NOT define demo-only pages, demo-only routes, or a duplicated component tree.
- Inputs: `web/src/App.tsx`, `web/src/app/router.tsx`, `web/src/app/providers.tsx`.
- Outputs: a demo entry module that mounts the same `App`/`RouterProvider` with a demo-seeded `QueryClient`.
- covers: `../../prd.md#fr-26-纯前端-web-demo`

### REQ-DEMO-002

- The demo MUST install its mock transport before the first React render, and it MUST intercept every `/api/*` request issued through `window.fetch`. No reachable production code path may issue a `/api/*` document navigation (`href`/`target`, `download`, `window.location`), because such a request cannot be intercepted.
- Inputs: mock scene data; the production `apiRequest` boundary.
- Outputs: a `window.fetch` replacement active before `createRoot().render()`. Any `/api/*` path the demo does not implement MUST return a structured error response and MUST NOT fall through to the real network. Non-`/api` requests MAY fall through.
- Compatibility: the interception surface is `window.fetch` because `apiRequest` performs exactly one `fetch(`/api${path}`)` call; changing that boundary requires updating this requirement.

### REQ-DEMO-003

- The demo MUST satisfy the production session boundary instead of bypassing it.
- Inputs: production `sessionLoader` calling `authApi.me()`; the production login page calling `authApi.config()` and `authApi.login()`.
- Outputs: mock `GET /api/auth/me` returning a demo `AdminUser`, so the production shell, guards and error boundaries run unmodified. The `session-expired` scene MUST make that endpoint answer `401` until a successful `POST /api/auth/login` in the current page lifetime; after that login it MUST answer the demo `AdminUser`, so the production redirect path is exercised once and the shell is reachable again. A reload of the scene re-arms the `401`. No other scene returns `401`. Because the production login page renders its local form only when `GET /api/auth/config` reports `local_login_enabled: true`, and authenticates through `POST /api/auth/login`, both endpoints MUST be mocked (login returns the same demo `AdminUser` and never echoes the password). `oidc_login_available` MUST be `false` so the page never emits the `/api/auth/oidc/start` document navigation that `window.fetch` cannot intercept.
- covers: `../../prd.md#fr-26-纯前端-web-demo`

### REQ-DEMO-004

- Every demo write MUST be simulated: it MUST update only the in-memory model, take effect in the real UI immediately, and MUST NOT reach a real service.
- Inputs: form submits and mutation calls issued by production pages.
- Outputs: an updated in-memory model plus a visible `simulated` marker and a recent-mutation list in the Inspector. Secrets typed into demo forms MUST NOT be echoed back in mock responses.
- Compatibility: a page that performs a write the demo does not model MUST fail loudly with a structured error rather than silently succeeding with stale state.

### REQ-DEMO-005

- The demo MUST build as a site of its own with a configurable `Demo base`: entry document `index.html`, router `basename` derived from the build's `BASE_URL`, and it MUST NOT be embedded into the release image.
- The demo and production front ends MUST NOT share one build: `build:demo` (`--mode demo`) and the production `build` stay separate builds with separate outputs, both entered through `web/index.html` but assigned different entry modules, and neither module may be reachable from the other build.
- Inputs: `bun run build:demo` inside `web/`, optionally with `-- --base=<prefix>`.
- Outputs: `web/dist-demo` containing a self-contained static bundle one entry document per build: `web/index.html` is the only entry document, it carries the placeholder `__entry__` script, and the mode decides which module replaces it. A single `BASE_URL`-derived basename MUST drive both the router and asset URLs so no second hard-coded prefix can drift. Production `bun run build` continues to emit `web/dist`, which is the only front-end artifact copied into the API image.
- Compatibility: `base` is not part of the demo/production boundary and the repository does not fix it; a deployment that needs a path prefix passes it to that build, and the build's own `BASE_URL` stays the only prefix source. Hosting the demo below any prefix does not make it part of another site's build. A deployment whose host cannot recover deep links from a single entry document supplies its own fallback document at build or deploy time.
- covers: `../../prd.md#fr-26-纯前端-web-demo`

### REQ-DEMO-006

- Scene, preset and shareable state MUST be URL-encoded and MUST survive reload.
- Inputs: `?demo=<scene-id>`, `?demo_preset=<preset-id>` and `d_*` query keys.
- Outputs: the demo starts in the named scene and preset with the named persona/network/data toggles; changing scene, preset or share state MUST use client-side navigation via the demo router's history API and MUST NOT trigger a full document reload. Reading `demo`/`demo_preset`/`d_*` at boot and writing them on change are both required: a memory-only router that never touches `window.location` does not satisfy this requirement. An unknown scene falls back to the default scene; a preset that does not belong to the current scene falls back to that scene's default preset.
- Outputs: because production `Link`/`NavLink` carry only `to`, the demo runtime MUST keep the current `demo`, `demo_preset` and `d_*` values in runtime state seeded from the boot URL, treat that state rather than the post-navigation URL as authoritative, and on each location change write them back with `history.replaceState` (or the router's `replace`), merging into the existing search string and preserving every non-demo query key and the hash. Refresh, Back/Forward and copied links must therefore keep the scene, preset and share state on every page rather than only on the entry page.
- Compatibility: demo query keys MUST NOT collide with production query keys; production code MUST NOT read `demo`, `demo_preset` or `d_*`.

### REQ-DEMO-007

- Panel layout state MUST be local-only and MUST NOT enter the share URL.
- Inputs: viewport width and user toggles.
- Outputs: pinned rail on wide viewports that can collapse to a bubble, floating overlay on ordinary desktop, drawer on narrow viewports; the chosen layout persists in `localStorage` only.

### REQ-DEMO-008

- The demo site MUST provide deep-link recovery for every route of the production router.
- Inputs: a request for `/` and for `/<any-known-route>`, including after reload.
- Outputs: the demo entry document, byte-identical at every known route, served with a `200`. The demo build MUST emit one document per static route the production router answers and per concrete scene path (`scenes[].path`), including `/upstreams/new`, the upstream detail conversations route and the upstream settings route, plus `404.html` for everything else. Dynamic route patterns such as `/upstreams/:upstream_id/:tab` are not enumerable and fall back to `404.html`; concrete scene paths must still get their own document. The static route list is generated from `web/src/app/route-paths.ts` and asserted against the router by `web/src/app/router.test.tsx`, so it cannot drift into a second source of truth. Rewriting is not required from the host and MUST NOT be assumed: a host that can rewrite may serve the same documents. Any request under the asset directory that does not match an emitted asset MUST return `404`.
- Compatibility: `server/internal/web/static.go` falls back to the production `index.html` for every path that is not an embedded file. That fallback MUST NOT be treated as demo hosting, and the demo requirement MUST NOT add a demo branch to it; the demo is reached only through its own static host.
- Compatibility: `safeReturnPath` normalizes a trailing slash, because a host without rewrite rules may answer a directory path by redirecting to the slash form; losing the destination there would break post-login return.

### REQ-DEMO-009

- The demo MUST NOT change production runtime behavior, production access rules, or production delivery.
- Inputs: demo entry, mock module, and build config.
- Outputs: the production entry `web/src/main.tsx` does not import anything under `web/src/demo/`; the production artifact contains no demo scene data. Scene fixture identifiers MUST carry a `demo-scene-` prefix so their absence is greppable, while the `?demo=` value stays the unprefixed scene id listed in Terms.
- Verification: the production build MUST fail if any module under `web/src/demo/` is reachable from `web/src/main.tsx` (a `generateBundle` guard rejecting any emitted module id matching `src/demo/`); `grep -r "demo-scene-" web/dist` returns nothing; and `web/index.html` references no demo entry chunk or demo script.

### REQ-DEMO-010

- Demo data MUST be synthetic.
- Inputs: scene definitions and presets.
- Outputs: fixtures MUST NOT contain real credentials, real upstream hostnames, real proxy endpoints, real admin identities, or production usage data.

### REQ-DEMO-011

- The Inspector MUST present scene and preset as two separate selectors; scenes are final sub-pages or their page anchors addressable by production route, and presets are their child data/mock states. Both selectors MUST use the console's shared `Select` component (Radix UI based); native `<select>` elements and ad-hoc dropdowns are forbidden.
- Inputs: `sceneIds`, `scenes[].path`, `presets[scene]`, the current router location, and the `demo`/`demo_preset` URL state.
- Outputs: the scene selector lists final sub-pages or page anchors together with their paths; the preset selector lists only the current scene's presets. Selecting a scene from the Inspector navigates to its path, resets the preset to that scene's default and reseeds the fixtures; a scene change caused by ordinary page navigation keeps the in-memory mutations so a save made in a route-driven form survives navigating away. A scene whose path carries a fragment owns that anchor; a scene without one owns the page, so a page carrying several anchor scenes resolves the most specific fragment first. Neither path may reset the demo session gate. Create-upstream (`/upstreams/new`), upstream detail `/upstreams/<upstream_id>/conversations` and upstream settings `/upstreams/<upstream_id>/settings` MUST be URL-addressable: a reload reopens the same route, while unsaved form content MAY be lost. A preset MUST NOT own a route, and a data variant MUST NOT be presented as a scene. Presets MUST distinguish an empty `/v1/models` fetch from an empty editor model list: the fetch-empty preset seeds a successful empty fetch and the binding editor shows an explicit `未获取到模型` state, while the list-empty preset seeds the editor's idle state and the binding editor shows `还没有获取模型列表`. Switching presets MUST immediately reseed the visible fetch area, not only the next mock response. The two MUST NOT share one “空结果” preset or message. While a production dialog or drawer is open, the Inspector MUST remain visible and interactive above the modal overlay; right-side layouts move left so they do not cover the dialog, the shared `Select` menu MUST open above that overlay and accept selection, and the collapsed bubble stays reachable.
- Compatibility: the upstream detail scene owns `/upstreams/:upstream_id/:tab` and the bare `/upstreams/:upstream_id` redirect URL (`live-upstream`), and the settings scene (`upstreams-edit`) owns `/upstreams/:upstream_id/settings` plus legacy `/upstreams/:upstream_id/edit`; opening a concrete detail path keeps that path and its upstream, while selecting the scene from elsewhere falls back to the demo default. Dynamic route patterns remain covered by `404.html`, while the concrete scene path is emitted as its own document.
- covers: `../../prd.md#fr-26-纯前端-web-demo`

## Verification

### VER-DEMO-001

- Method: `web/src/demo/mount.test.tsx` boots the real demo entry and asserts the production shell renders from production `routes`.
- covers: `REQ-DEMO-001`
- Pass condition: the entry mounts `App` with `web/src/app/router.tsx` routes and no demo-only route exists in the tree.

### VER-DEMO-002

- Method: `web/src/demo/mock/transport.test.ts`.
- covers: `REQ-DEMO-002`
- Pass condition: an unmapped `/api/*` returns a structured error and never reaches the real `fetch`; non-`/api` requests fall through.

### VER-DEMO-003

- Method: `web/src/demo/session.test.tsx` with the `session-expired` scene.
- covers: `REQ-DEMO-003`
- Pass condition: boot answers 401 and redirects to the login route; a demo login returns to the shell; a reload re-arms the 401; the typed password never appears in the document.

### VER-DEMO-004

- Method: `web/src/demo/mock/transport.test.ts` asserts the `MutationRecord` a simulated write appends to `state.mutations`; the Inspector entry list rendering that array is inspected manually on the demo page.
- covers: `REQ-DEMO-004`
- Pass condition: the write appends an identified `simulated` record, no request leaves the mock transport, and the demo page shows the record alongside the change in the real UI. No automated test renders the Inspector mutation list.

### VER-DEMO-005

- Method: `bun run build:demo` with and without `-- --base=<prefix>` for the emitted document and asset URLs, plus `web/src/demo/session.test.tsx` basename assertions for the default build.
- covers: `REQ-DEMO-005`
- Pass condition: `web/dist-demo` and `web/dist` each contain `index.html` carrying only their own entry module; a build fails instead of emitting a document with an unresolved `__entry__` or `__robots__` placeholder; emitted asset URLs are absolute from that build's `BASE_URL`; the two builds share no entry module, and `bun run build` still emits only `web/dist` with no `demo-scene-` identifier. The router basename follows the stripped `BASE_URL`, but `session.test.tsx` only observes it for the default build, because Vitest fixes `BASE_URL` at `/`; a prefixed basename stays hand-verified.

### VER-DEMO-006

- Method: `web/src/demo/session.test.tsx` boot, mirror and navigation cases.
- covers: `REQ-DEMO-006`
- Pass condition: `demo` and every `d_*` key survive client-side navigation, reload and copied links; foreign query keys and the hash are preserved; no full document reload occurs.

### VER-DEMO-007

- Method: `web/src/demo/inspector/layout.test.ts` for the layout selection and persistence rules; the collapse-to-bubble control is exercised manually.
- covers: `REQ-DEMO-007`
- Pass condition: wide viewports select the rail, ordinary desktop floats, narrow viewports select the drawer, a stored rail degrades when the viewport cannot hold it, and the choice persists in `localStorage` without entering the URL. The collapse interaction itself has no automated test.

### VER-DEMO-008

- Method: request `/`, every static route in `web/src/app/route-paths.ts`, every concrete scene path, with and without a trailing slash, an unknown sub-path and a missing asset against the demo static host; `web/src/app/router.test.tsx` asserts the route list matches the router and that a trailing slash keeps its return destination.
- covers: `REQ-DEMO-008`
- Pass condition: every emitted static route and concrete scene path answers `200` with a document byte-identical to the entry document, directly or after the host's trailing-slash redirect, and the pathname stays on that route; a dynamic route pattern such as `/upstreams/:upstream_id/:tab` is served through `404.html`; an unknown sub-path answer stays out of the spec, and a missing asset answers `404`; no demo route or asset is served by the API image.

### VER-DEMO-009

- Method: production `bun run build` with any `web/src/demo/` module reachable from `web/src/main.tsx`.
- covers: `REQ-DEMO-009`
- Pass condition: the build fails on the reachable module, `grep -r "demo-scene-" web/dist` returns nothing, and `web/index.html` references no demo entry.

### VER-DEMO-010

- Method: inspection of every scene fixture, preset and mock response.
- covers: `REQ-DEMO-010`
- Pass condition: no real credential, upstream hostname, proxy endpoint, admin identity or production usage value is present; identifiers carry the `demo-scene-` prefix.

### VER-DEMO-011

- Method: Inspector component tests; scene/preset URL round-trip tests; route-list assertions; deep-link refresh smoke on the demo.
- covers: `REQ-DEMO-011`
- Pass condition: the Inspector renders exactly two shared `Select` triggers (Radix UI) and no native `<select>` or ad-hoc dropdown, not a mixed scene/preset list; the scene selector lists `/upstreams/new`, the upstream detail route and the concrete settings route; selecting `upstreams-new` resets the preset to `model-fetch`; selecting `fetch-error` keeps the scene path and writes `demo_preset=fetch-error`; loading `/upstreams/new?demo=upstreams-new&demo_preset=model-fetch` after reload opens the prefilled create page; loading the settings route after reload opens the settings tab; a preset invalid for the scene falls back to its default; the `fetch-empty` preset shows the explicit `未获取到模型` state; the `list-empty` preset shows the explicit `还没有获取模型列表` state while the settings scene's saved upstreams remain populated; the `missing-upstream` preset exists on both create and settings scenes: it seeds `atlas-1` as a local binding while the fetched list omits it, so the summary shows `上游缺少 1` and the row carries a `上游缺少` badge; the `binding-conflict` preset on the create scene seeds two rows that reuse one system model, so both rows carry `绑定冲突` and a save is blocked before any request; switching between these presets changes the visible fetch area without clicking fetch; opening a dialog leaves the Inspector visible above the overlay, its floating/drawer layout moves to the left instead of being covered, and the shared `Select` menu opens above the overlay and accepts selection.

## Visual Evidence

![上游设置的“上游缺少已绑定模型”预设：已绑定 1、上游缺少 1、上游总数 2，atlas-1 行标记“上游缺少”](./assets/upstream-missing-preset.png)

![创建抽屉打开时 Inspector 仍可见：场景为创建上游 · /upstreams/new，预设为获取模型列表，菜单同时列出列表空结果、获取模型空结果与获取模型失败；场景与预设两个独立选择器均使用共享 Select，右侧抽屉显示获取结果](./assets/inspector-scene-preset.png)

![设置页“常规”卡片在 demo 中的默认状态：生效来源为环境变量，业务时区为 Asia/Shanghai](./assets/settings-general.png)

![保存业务时区后：生效来源变为数据库，卡片显示已保存业务时区 Asia/Tokyo（UTC+9），保存按钮回到禁用态](./assets/settings-general-saved.png)

![打开业务时区选择器：输入框保留当前值 Asia/Shanghai 并默认全选，列表滚到当前值；按 ↓ 后高亮移到下一项 Asia/Singapore（React Aria 的虚拟焦点），勾选仍在已保存值上](./assets/settings-general-open.png)

## Related ADRs

- [ADR 0016: Web demo 采用独立构建目标与 mock 运行时](../../adr/0016-web-demo-runtime.md)
