import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import App from "../App";
import { routes } from "../app/router";
import { setLiveTransport } from "../features/live/transport";
import type { ModelFetchState } from "../features/upstreams/binding-editor";
import { onUnauthorized } from "../lib/api";
import { loginPath } from "../lib/guards";
import { queryClient } from "../lib/query-client";
import "../index.css";
import "./inspector/demo.css";
import { demoBasename, demoRoutePath } from "./base-path";
import { InspectorPanel } from "./inspector/panel";
import { createDemoLiveTransport } from "./mock/live";
import { installMockTransport } from "./mock/transport";
import { createDemoRuntime, type DemoRuntime } from "./runtime";
import {
  demoFetchedModelIds,
  presetFor,
  type SceneId,
  sceneForPath,
  scenePathMatches,
  scenes,
} from "./scenes";
import { mergeUrlState, mirrorUrlState, readUrlState, seedForeignParams } from "./share-state";

/**
 * Boot the demo runtime (REQ-DEMO-001/002/006). Ordering matters: the mock
 * transport replaces `window.fetch` before the first render so the production
 * `sessionLoader` already answers from the demo identity.
 */
export function mountDemo(rootElement: HTMLElement): DemoRuntime {
  const bootState = readUrlState(window.location.href);
  // Seeded before the router starts so navigations keep the viewer's own query
  // keys while router parameters such as login `returnTo` stay behind.
  seedForeignParams(window.location.href);
  const runtime = createDemoRuntime(bootState.scene, bootState.preset, bootState.share);
  installMockTransport(runtime.state, () => runtime.notify());
  // The live channel cannot be mocked through `window.fetch`; install the
  // synthetic factory before the first render so `/live` never reaches the network.
  setLiveTransport(createDemoLiveTransport(runtime));
  queryClient.clear();

  // Production `routes` on a real browser router seeded from the build's base
  // keeps the address bar, so refresh, Back/Forward and copied links work.
  const router = createBrowserRouter(routes, { basename: demoBasename });
  // Presets are review states, not just future mock responses: seed the
  // editor's fetch view so switching a preset visibly changes the page.
  const fetchPreview = (scene: SceneId, preset: string): ModelFetchState | undefined => {
    const definition = presetFor(scene, preset);
    if (definition.fetchPreviewModels) {
      return { status: "success", models: [...definition.fetchPreviewModels], at: Date.now() };
    }
    switch (definition.fetchPreview) {
      case "models":
        return { status: "success", models: [...demoFetchedModelIds], at: Date.now() };
      case "empty":
        return { status: "success", models: [], at: Date.now() };
      case "error":
        return {
          status: "error",
          message: "上游返回 HTTP 401；请检查 Base URL、密钥或上游的 /v1/models。",
        };
      case "idle":
        return { status: "idle" };
      default:
        return undefined;
    }
  };
  // The scene owns the route; the preset only seeds page-local defaults. This
  // state is not a demo-only route: a production page reads generic values.
  const presetState = (scene: SceneId, preset: string) => {
    const definition = presetFor(scene, preset);
    const initialFetchState = fetchPreview(scene, preset);
    return {
      demoScene: scene,
      demoPreset: preset,
      ...(definition.upstreamDraft ? { upstreamDraft: definition.upstreamDraft } : {}),
      ...(definition.upstreamModels ? { initialCapabilities: definition.upstreamModels } : {}),
      ...(initialFetchState ? { initialFetchState } : {}),
    };
  };
  // Router pathnames carry the basename; a requested path inside the scene
  // family (e.g. editing the second upstream) outranks the scene default.
  const bootPath = router.state.location.pathname;
  const bootSearch = router.state.location.search;
  const bootHash = router.state.location.hash;
  const matchesScene = scenePathMatches(bootState.scene, bootPath, bootHash);
  // Keep the viewer's query string so page-level deep links such as
  // `/live/records?mode=history&request=<id>` reach the router, not just the address bar.
  const fallback = scenes[bootState.scene].path;
  const fallbackHashAt = fallback.indexOf("#");
  const fallbackQueryAt = fallback.indexOf("?");
  // A scene path may carry its own query (记录历史, 上游列表): keep it separate
  // from the viewer's search instead of splicing it into `pathname`.
  const fallbackPathname =
    fallbackHashAt === -1
      ? fallback.split("?")[0]
      : fallback.slice(
          0,
          Math.min(fallbackQueryAt === -1 ? Infinity : fallbackQueryAt, fallbackHashAt),
        );
  const fallbackSearch =
    fallbackQueryAt !== -1 && (fallbackHashAt === -1 || fallbackQueryAt < fallbackHashAt)
      ? fallback.slice(fallbackQueryAt)
      : "";
  const combinedSearch = fallbackSearch
    ? bootSearch
      ? `${fallbackSearch}&${bootSearch.replace(/^\?/, "")}`
      : fallbackSearch
    : bootSearch;
  const landing = {
    pathname: matchesScene ? demoRoutePath(bootPath) : fallbackPathname,
    search: matchesScene ? bootSearch : combinedSearch,
    hash: matchesScene ? bootHash : fallbackHashAt === -1 ? "" : fallback.slice(fallbackHashAt),
  };
  if (bootState.scene !== "session-expired")
    void router.navigate(landing, {
      replace: true,
      state: presetState(bootState.scene, bootState.preset),
    });

  // Production `Link`s carry only `to`; rewrite `demo`/`demo_preset`/`d_*` after
  // every navigation, preserving other query keys and the hash. The path is the
  // scene authority: a page-initiated navigation updates the runtime too.
  let lastScene: SceneId = runtime.state.scene;
  let lastPreset = runtime.state.preset;
  router.subscribe(({ location }) => {
    const pathScene = sceneForPath(
      demoRoutePath(location.pathname),
      location.hash,
      location.search,
    );
    if (pathScene && pathScene !== runtime.state.scene) {
      // Route-driven scene changes keep in-memory mutations; resetting here
      // would erase a save the viewer just made on the editor page.
      runtime.syncScene(pathScene);
      // `syncScene` emits, which navigates to the new scene path; mirror only
      // after that navigation lands so a blocked navigation cannot drift the URL.
      return;
    }
    lastScene = runtime.state.scene;
    lastPreset = runtime.state.preset;
    mirrorUrlState(
      {
        scene: runtime.state.scene,
        preset: runtime.state.preset,
        share: runtime.state.share,
      },
      `${location.pathname}${location.search}${location.hash}`,
    );
  });

  runtime.subscribe(() => {
    const { scene, preset, share } = runtime.state;
    if (scene !== lastScene || preset !== lastPreset) {
      // Keep a concrete route in the scene family (e.g. editing another
      // upstream); only fall back to the scene's default path from elsewhere.
      const currentPath = router.state.location.pathname;
      const currentHash = router.state.location.hash;
      const currentSearch = router.state.location.search;
      // Keep page-level query state (记录历史, 上游列表) on the current route;
      // the scene default may itself carry a query, so it is one string.
      const scenePath = scenes[scene].path;
      const keepCurrentPath = scenePathMatches(scene, currentPath, currentHash);
      const path = keepCurrentPath
        ? `${demoRoutePath(currentPath)}${currentSearch}${currentHash}`
        : scenePath;
      // A route may carry production-owned state such as the upstream detail
      // return source; switching scene/preset must not drop it when staying on
      // the same page family.
      const currentState = router.state.location.state;
      const currentDetailSource =
        keepCurrentPath &&
        currentState &&
        typeof currentState === "object" &&
        "upstreamDetailFrom" in currentState
          ? { upstreamDetailFrom: currentState.upstreamDetailFrom }
          : {};
      const state = { ...currentDetailSource, ...presetState(scene, preset) };
      // Replace even when the path is unchanged: a preset switch on the same
      // scene must still reseed page-local state.
      // The baseline advances in the router subscription, after the location
      // actually changes; a blocked navigation leaves both URL and baseline alone.
      void router.navigate(path, { replace: true, state });
    } else {
      mirrorUrlState({ scene, preset, share });
    }
    void queryClient.invalidateQueries();
  });

  onUnauthorized(() => {
    queryClient.clear();
    const { pathname, search, hash } = router.state.location;
    // `loginPath` only accepts production routes, so the basename comes off
    // before it reaches `returnTo`.
    const route = demoRoutePath(pathname);
    if (route !== "/login")
      void router.navigate(loginPath(`${route}${search}${hash}`), { replace: true });
  });

  window.history.replaceState(
    window.history.state,
    "",
    mergeUrlState(window.location.href, {
      scene: runtime.state.scene,
      preset: runtime.state.preset,
      share: runtime.state.share,
    }),
  );

  const root = createRoot(rootElement);
  root.render(
    <StrictMode>
      <App router={router} />
      <InspectorPanel runtime={runtime} />
    </StrictMode>,
  );
  // Exposed so a test can unmount instead of leaving React scheduling work
  // against a torn-down document, which surfaces as an unhandled
  // "window is not defined" after jsdom teardown.
  runtime.unmount = () => root.unmount();
  return runtime;
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("missing #root element");
// Exported so the boot test can unmount the tree it started; a module-scope
// mount has no other handle on the React root.
export const demoRuntime = mountDemo(rootElement);
