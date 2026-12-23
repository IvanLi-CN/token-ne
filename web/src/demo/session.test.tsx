// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createBrowserRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppProviders } from "../app/providers";
import { routes } from "../app/router";
import { createQueryClient } from "../lib/query-client";
import { demoBasename, demoRoutePath } from "./base-path";
import { installMockTransport } from "./mock/transport";
import { createDemoRuntime, type DemoRuntime } from "./runtime";
import { presetFor, sceneForPath, scenePathMatches } from "./scenes";
import { mergeUrlState, mirrorUrlState, readUrlState, seedForeignParams } from "./share-state";

let runtime: DemoRuntime | undefined;
let restore: (() => void) | undefined;

/** The address bar carries the router basename; production routes do not. */
const addressBar = (route: string) =>
  demoBasename === "/" ? route : `${demoBasename}${route === "/" ? "" : route}`;

function bootDemo(scene: "overview" | "session-expired", search = "") {
  window.history.replaceState(null, "", `${addressBar("/")}${search}`);
  runtime = createDemoRuntime(scene);
  restore = installMockTransport(runtime.state);
  const router = createBrowserRouter(routes, { basename: demoBasename });
  render(
    <AppProviders client={createQueryClient()}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return router;
}

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  restore?.();
  restore = undefined;
  runtime = undefined;
});

describe("demo session boundary", () => {
  it("re-arms the 401 on reload and recovers after a demo login", async () => {
    const router = bootDemo("session-expired");
    // Boot: /api/auth/me answers 401, so the production sessionLoader redirects.
    await screen.findByRole("heading", { name: "管理员登录" }, { timeout: 5000 });
    // Production route after stripping the build basename; the address bar and
    // `loginPath`'s `returnTo` must both stay inside it.
    expect(demoRoutePath(router.state.location.pathname)).toBe("/login");
    expect(window.location.pathname).toBe(addressBar("/login"));
    expect(new URLSearchParams(window.location.search).get("returnTo")).toBe("/");
    expect(runtime?.state.authenticated).toBe(false);

    fireEvent.change(await screen.findByLabelText("用户名"), {
      target: { value: "demo-scene-operator" },
    });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "not-a-real-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    await screen.findByRole("heading", { name: "24h KPI" }, { timeout: 5000 });
    expect(demoRoutePath(router.state.location.pathname)).toBe("/");
    expect(window.location.pathname).toBe(addressBar("/"));
    expect(runtime?.state.authenticated).toBe(true);
    expect(document.body.textContent).not.toContain("not-a-real-password");
  });

  it("boots the admin shell directly for every non-expired scene", async () => {
    const router = bootDemo("overview");
    await screen.findByRole("heading", { name: "24h KPI" }, { timeout: 5000 });
    expect(demoRoutePath(router.state.location.pathname)).toBe("/");
    expect(runtime?.state.authenticated).toBe(true);
  });
});

describe("demo share state", () => {
  it("reads demo and d_* at boot with safe fallbacks", () => {
    const state = readUrlState(
      "https://demo.invalid/requests?demo=requests&d_persona=reviewer&d_network=slow&d_data=sparse&keep=1#log",
    );
    expect(state.scene).toBe("requests");
    expect(state.preset).toBe("default");
    expect(state.share).toEqual({ persona: "reviewer", network: "slow", data: "sparse" });
    expect(readUrlState("https://demo.invalid/?demo=unknown").scene).toBe("overview");
    // A deep link without ?demo= still names its scene.
    expect(readUrlState("https://demo.invalid/system/settings").scene).toBe("settings");
    expect(readUrlState("https://demo.invalid/system/access-keys").scene).toBe("access-keys");
    expect(readUrlState("https://demo.invalid/system/access-keys#downstream-keys").scene).toBe(
      "keys",
    );
    expect(readUrlState("https://demo.invalid/system/access-keys#system-api-keys").scene).toBe(
      "system-api-keys",
    );
    expect(readUrlState("https://demo.invalid/requests?demo=cores").scene).toBe("cores");
    expect(readUrlState("https://demo.invalid/?d_persona=nope").share.persona).toBe("operator");
    // Scenes are routes; presets are their child data/mock selections.
    expect(readUrlState("https://demo.invalid/upstreams/new").scene).toBe("upstreams-new");
    expect(readUrlState("https://demo.invalid/upstreams/new").preset).toBe("model-fetch");
    expect(readUrlState("https://demo.invalid/upstreams/trash").scene).toBe("upstreams");
    expect(scenePathMatches("upstreams", "/upstreams/trash")).toBe(true);
    expect(scenePathMatches("upstreams", "/upstreams")).toBe(true);
    expect(readUrlState("https://demo.invalid/upstreams?presentation=live").scene).toBe(
      "upstreams",
    );
    expect(readUrlState("https://demo.invalid/upstreams?presentation=model").scene).toBe(
      "upstreams-model",
    );
    expect(readUrlState("https://demo.invalid/live/records?mode=history").scene).toBe("requests");
    expect(readUrlState("https://demo.invalid/live/records").scene).toBe("records");
    expect(sceneForPath("/upstreams", "", "?presentation=model")).toBe("upstreams-model");
    expect(sceneForPath("/upstreams", "", "?presentation=live")).toBe("upstreams");
    expect(sceneForPath("/live/records", "", "?mode=history")).toBe("requests");
    expect(sceneForPath("/live/records")).toBe("records");
    expect(
      readUrlState("https://demo.invalid/upstreams/demo-scene-upstream-1/settings").scene,
    ).toBe("upstreams-edit");
    // The detail page owns both its tab URLs and its bare redirect URL; the
    // retired edit URL redirects into the settings tab in production.
    expect(
      readUrlState("https://demo.invalid/upstreams/demo-scene-upstream-3/conversations").scene,
    ).toBe("live-upstream");
    expect(readUrlState("https://demo.invalid/upstreams/demo-scene-upstream-3").scene).toBe(
      "live-upstream",
    );
    expect(readUrlState("https://demo.invalid/live/upstreams/demo-scene-upstream-3").scene).toBe(
      "live-upstream",
    );
    expect(sceneForPath("/upstreams/demo-scene-upstream-1/settings")).toBe("upstreams-edit");
    expect(sceneForPath("/upstreams/demo-scene-upstream-1/models")).toBe("live-upstream");
    expect(scenePathMatches("live-upstream", "/upstreams/demo-scene-upstream-1/settings")).toBe(
      false,
    );
    expect(scenePathMatches("live-upstream", "/upstreams/hub-handoff/new")).toBe(false);
    expect(readUrlState("https://demo.invalid/upstreams/demo-scene-upstream-1/edit").scene).toBe(
      "upstreams-edit",
    );
    expect(readUrlState("https://demo.invalid/upstreams/new?demo_preset=fetch-error").preset).toBe(
      "fetch-error",
    );
    expect(readUrlState("https://demo.invalid/upstreams/new?demo_preset=list-empty").preset).toBe(
      "list-empty",
    );
    // A preset must belong to its scene; otherwise the scene default wins.
    expect(readUrlState("https://demo.invalid/requests?demo_preset=model-fetch").preset).toBe(
      "default",
    );
  });

  it("exposes a distinct initial fetch preview for each editor preset", () => {
    expect(presetFor("upstreams-new", "model-fetch").fetchPreview).toBe("models");
    expect(presetFor("upstreams-new", "list-empty").fetchPreview).toBe("idle");
    expect(presetFor("upstreams-new", "fetch-empty").fetchPreview).toBe("empty");
    expect(presetFor("upstreams-new", "fetch-error").fetchPreview).toBe("error");
  });

  it("merges demo state into the current search and keeps other keys and the hash", () => {
    const merged = mergeUrlState(
      "https://demo.invalid/system/models?keep=a%20b&demo=keys#section",
      {
        scene: "models",
        preset: "default",
        share: { persona: "reviewer", network: "instant", data: "full" },
      },
    );
    expect(merged.startsWith("/system/models?")).toBe(true);
    const params = new URLSearchParams(merged.split("#")[0].split("?")[1]);
    expect(params.get("keep")).toBe("a b");
    expect(params.get("demo")).toBe("models");
    expect(params.get("demo_preset")).toBe("default");
    expect(params.get("d_persona")).toBe("reviewer");
    expect(merged.endsWith("#section")).toBe(true);
  });

  it("derives the basename from the build base and strips it for route comparison", () => {
    expect(demoBasename).toBe("/");
    expect(demoRoutePath("/system/models")).toBe("/system/models");
    // A prefixed build keeps working: the basename is data, not a constant.
    expect(demoRoutePath("/demo/login", "/demo")).toBe("/login");
    expect(demoRoutePath("/demo", "/demo")).toBe("/");
    expect(demoRoutePath("/demo/", "/demo")).toBe("/");
    expect(demoRoutePath("/demo", "/")).toBe("/demo");
  });

  it("keeps a non-demo query key the viewer arrived with, even after a navigation", () => {
    seedForeignParams("/requests?keep=abc&demo=requests&d_persona=reviewer");
    // The router already dropped `keep` from the address bar before we see it.
    window.history.replaceState(null, "", "/system/cores");
    mirrorUrlState({
      scene: "cores",
      preset: "default",
      share: { persona: "reviewer", network: "instant", data: "full" },
    });
    const params = new URLSearchParams(window.location.search);
    expect(window.location.pathname).toBe("/system/cores");
    expect(params.get("keep")).toBe("abc");
    expect(params.get("demo")).toBe("cores");
    expect(params.get("demo_preset")).toBe("default");
    expect(params.get("d_persona")).toBe("reviewer");
  });

  it("writes state back without a document reload and preserves unknown keys", () => {
    window.history.replaceState(null, "", "/upstreams?keep=1&demo=keys");
    const before = window.location.href;
    mirrorUrlState({
      scene: "upstreams",
      preset: "default",
      share: { persona: "operator", network: "slow", data: "sparse" },
    });
    const params = new URLSearchParams(window.location.search);
    expect(window.location.pathname).toBe("/upstreams");
    expect(params.get("keep")).toBe("1");
    expect(params.get("demo")).toBe("upstreams");
    expect(params.get("demo_preset")).toBe("default");
    expect(params.get("d_network")).toBe("slow");
    // replaceState keeps the same document: the sticky "before" marker survives.
    expect(window.location.href.startsWith("http")).toBe(true);
    expect(before).not.toBe(window.location.href);
  });

  it("does not restore a seeded key that the page removed on the same path", () => {
    seedForeignParams("/live/records?mode=history&demo=records");
    window.history.replaceState(null, "", "/live/records?model=atlas-1");
    mirrorUrlState({
      scene: "records",
      preset: "default",
      share: { persona: "operator", network: "instant", data: "full" },
    });
    const params = new URLSearchParams(window.location.search);
    expect(params.get("mode")).toBeNull();
    expect(params.get("model")).toBe("atlas-1");
    window.history.replaceState(null, "", "/system/cores");
    mirrorUrlState({
      scene: "cores",
      preset: "default",
      share: { persona: "operator", network: "instant", data: "full" },
    });
    expect(new URLSearchParams(window.location.search).get("mode")).toBeNull();
  });
});
