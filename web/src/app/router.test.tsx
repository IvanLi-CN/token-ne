// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, type RouteObject, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "../components/confirm-dialog";
import { Button } from "../components/primitives";
import { resetLiveTransport, setLiveTransport } from "../features/live/transport";
import { apiRequest, onUnauthorized } from "../lib/api";
import { safeReturnPath } from "../lib/guards";
import { createQueryClient } from "../lib/query-client";
import { AppProviders } from "./providers";
import { deployedRoutePaths } from "./route-paths";
import { routes } from "./router";
import { mainSectionForPath, pageTitleFor } from "./system-nav";

const admin = { id: "9b39c7da-619b-4108-b7fa-8f9c5fc1b9e8", username: "operator" };
const authConfig = { local_login_enabled: true, oidc_enabled: false, oidc_login_available: false };
const authSettings = {
  revision: 0,
  oidc_enabled: false,
  issuer_url: null,
  client_id: null,
  client_secret_configured: false,
  scopes: ["openid", "profile", "email"],
  binding: null,
  local_login_enabled: true,
  session_ttl_hours: 720,
  effective_source: { local_login_enabled: "default", session_ttl_hours: "default" },
  updated_at: null,
  updated_by: null,
};
function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
function mount(path: string) {
  // The live workspace opens its channel once the shell mounts; the default
  // transport would read the stubbed `fetch` body twice.
  setLiveTransport(() => ({ close() {} }));
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <AppProviders client={createQueryClient()}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return router;
}
afterEach(() => {
  cleanup();
  localStorage.clear();
  resetLiveTransport();
  vi.unstubAllGlobals();
});

describe("application router", () => {
  it("redirects an expired session and preserves the requested path", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({}, 401)));
    const router = mount("/live/records?model=example");
    await screen.findByRole("heading", { name: "管理员登录" }, { timeout: 5000 });
    expect(router.state.location.pathname).toBe("/login");
    expect(new URLSearchParams(router.state.location.search).get("returnTo")).toBe(
      "/live/records?model=example",
    );
  });
  it("redirects legacy live views to the page that owns the view", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    const router = mount("/live?view=operations");
    await waitFor(() => expect(router.state.location.pathname).toBe("/live/operations"));
  });
  it("maps the legacy upstream working set to the live upstream presentation", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    const router = mount("/live?view=conversations&work_set=upstreams");
    await waitFor(() => expect(router.state.location.pathname).toBe("/upstreams"));
    const params = new URLSearchParams(router.state.location.search);
    expect(params.get("presentation")).toBe("live");
    expect(params.get("view")).toBeNull();
  });
  it("maps the legacy live root to the live overview", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    const router = mount("/live");
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(new URLSearchParams(router.state.location.search).get("scope")).toBe("live");
  });
  it("maps the legacy overview view to the live overview", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    const router = mount("/live?view=overview");
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(new URLSearchParams(router.state.location.search).get("scope")).toBe("live");
  });
  it("maps the legacy conversations view to sessions", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    const router = mount("/live?view=conversations");
    await waitFor(() => expect(router.state.location.pathname).toBe("/live/sessions"));
  });
  it("maps the legacy records view to live records", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    const router = mount("/live?view=records");
    await waitFor(() => expect(router.state.location.pathname).toBe("/live/records"));
    expect(new URLSearchParams(router.state.location.search).get("mode")).toBe("live");
  });
  it("maps the legacy insights view to live analytics", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    const router = mount("/live?view=insights");
    await waitFor(() => expect(router.state.location.pathname).toBe("/live/analytics"));
    expect(new URLSearchParams(router.state.location.search).get("scope")).toBe("live");
  });
  it("preserves a request deep link through the legacy requests redirect", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.startsWith("/api/requests?")) return Promise.resolve(response({ data: [] }));
        if (url === "/api/requests/demo-request")
          return Promise.resolve(
            response({ error: { code: "not_found", message: "request not found" } }, 404),
          );
        if (url.startsWith("/api/upstreams") || url.startsWith("/api/models"))
          return Promise.resolve(response({ data: [] }));
        return Promise.resolve(response(admin));
      }),
    );
    const router = mount("/requests?request=demo-request");
    await waitFor(() => expect(router.state.location.pathname).toBe("/live/records"));
    const params = new URLSearchParams(router.state.location.search);
    expect(params.get("mode")).toBe("history");
    expect(params.get("request")).toBe("demo-request");
    expect(await screen.findByRole("dialog", { name: "请求详情" })).toBeTruthy();
  });
  it("preserves the historical range through the legacy stats redirect", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    const router = mount("/stats?range=7d");
    await waitFor(() => expect(router.state.location.pathname).toBe("/live/analytics"));
    const params = new URLSearchParams(router.state.location.search);
    expect(params.get("scope")).toBe("history");
    expect(params.get("range")).toBe("7d");
  });
  it("keeps failed credentials, reports a generic error and never navigates", async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === "/api/auth/config") return Promise.resolve(response(authConfig));
      return Promise.resolve(response({ error: { message: "private failure" } }, 401));
    });
    vi.stubGlobal("fetch", fetchMock);
    const router = mount("/login?returnTo=/models");
    fireEvent.change(await screen.findByLabelText("用户名"), { target: { value: "operator" } });
    fireEvent.change(await screen.findByLabelText("密码"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "用户名或密码错误");
    expect((screen.getByLabelText("密码") as HTMLInputElement).value).toBe("wrong");
    expect(router.state.location.pathname).toBe("/login");
    const loginCall = fetchMock.mock.calls.find(([url]) => url === "/api/auth/login");
    expect(loginCall?.[0]).toBe("/api/auth/login");
    expect(loginCall?.[1].credentials).toBe("same-origin");
  });
  it("shows only OIDC when local login is disabled and OIDC is bound", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) =>
        url === "/api/auth/config"
          ? Promise.resolve(
              response({
                local_login_enabled: false,
                oidc_enabled: true,
                oidc_login_available: true,
              }),
            )
          : Promise.resolve(response({}, 401)),
      ),
    );
    mount("/login?returnTo=/system/settings");
    const link = await screen.findByRole("link", { name: "使用 OIDC 登录" });
    expect(link.getAttribute("href")).toBe("/api/auth/oidc/start?returnTo=%2Fsystem%2Fsettings");
    expect(screen.queryByLabelText("用户名")).toBeNull();
  });
  it("shows a break-glass message when no login method is available", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          response({ local_login_enabled: false, oidc_enabled: true, oidc_login_available: false }),
        ),
    );
    mount("/login");
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "当前没有可用的登录方式，请使用 break-glass 恢复本地登录。",
    );
  });
  it("does not guess a login method when auth config fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({}, 503)));
    mount("/login");
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "无法加载登录配置，请重试。重试",
    );
    expect(screen.queryByLabelText("用户名")).toBeNull();
  });
  it("disables duplicate submissions until real login succeeds then opens the target", async () => {
    let finish: (value: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/auth/config") return Promise.resolve(response(authConfig));
        if (url === "/api/auth/login")
          return new Promise<Response>((resolve) => {
            finish = resolve;
          });
        if (url === "/api/auth/me") return Promise.resolve(response(admin));
        if (url === "/api/cores" || url === "/api/cores/spool")
          return Promise.resolve(
            response({ versions: [], instances: [], deployments: [], data: [] }),
          );
        return Promise.resolve(response(admin));
      }),
    );
    const router = mount("/login?returnTo=/system/cores");
    fireEvent.change(await screen.findByLabelText("用户名"), { target: { value: "operator" } });
    fireEvent.change(await screen.findByLabelText("密码"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "登录中" }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    );
    finish(response(admin));
    await screen.findByRole("heading", { name: "系统" });
    expect(router.state.location.pathname).toBe("/system/cores");
    expect(screen.getByRole("link", { name: "Cores" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "账户菜单" }));
    expect(screen.getByRole("menuitem", { name: "退出登录" })).toBeTruthy();
    expect(screen.getByText("operator")).toBeTruthy();
  });
  it("navigates all stable route targets and switches theme", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.startsWith("/api/upstreams") || url.startsWith("/api/egress-proxies")
            ? response({ data: [] })
            : response(admin),
        ),
      ),
    );
    const router = mount("/");
    await screen.findByRole("heading", { name: "总览" });
    for (const [path, title] of [
      ["/live/sessions", "会话"],
      ["/live/records", "记录"],
      ["/live/analytics", "分析"],
      ["/live/operations", "运行态"],
      ["/upstreams", "上游"],
    ] as const) {
      fireEvent.click(
        within(screen.getByRole("navigation", { name: "主导航" })).getByRole("link", {
          name: title,
        }),
      );
      await screen.findByRole("heading", { name: title });
      expect(router.state.location.pathname).toBe(path);
    }
    fireEvent.click(screen.getByRole("button", { name: "深色" }));
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
    fireEvent.click(screen.getByRole("button", { name: "浅色" }));
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("light"));
    fireEvent.click(screen.getByRole("button", { name: "跟随系统" }));
    expect(localStorage.getItem("token-ne.theme")).toBe("system");
  });
  it("follows the system theme until an explicit choice is made", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("prefers-color-scheme: dark"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    mount("/");
    await screen.findByRole("heading", { name: "总览" });
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
    expect(screen.getByRole("button", { name: "跟随系统" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(localStorage.getItem("token-ne.theme")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "浅色" }));
    expect(localStorage.getItem("token-ne.theme")).toBe("light");
  });
  it("opens the create-upstream page from its route and names the section", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url === "/api/upstreams" || url === "/api/models" || url === "/api/egress-proxies"
            ? response({ data: [] })
            : response(admin),
        ),
      ),
    );
    const router = mount("/upstreams/new");
    expect(await screen.findByRole("heading", { name: "创建上游" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector(".upstream-editor-layout")).toBeTruthy();
    expect(screen.getByRole("link", { name: "返回上游列表" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/upstreams/new");
    expect(document.title).toBe("上游 · Token ne");
  });
  it("moves the retired upstream edit route to the detail settings tab", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url === "/api/auth/me"
            ? response(admin)
            : url.startsWith("/api/upstreams")
              ? response({ data: [] })
              : response(admin),
        ),
      ),
    );
    const router = mount("/upstreams/demo-upstream-1/edit?scope=touched#bindings");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/upstreams/demo-upstream-1/settings"),
    );
    expect(router.state.location.search).toBe("?scope=touched");
    expect(router.state.location.hash).toBe("#bindings");
  });
  it("redirects legacy live upstream detail sections to detail tab paths", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url === "/api/auth/me"
            ? response(admin)
            : url.startsWith("/api/upstreams")
              ? response({ data: [] })
              : response(admin),
        ),
      ),
    );
    const router = mount("/live/upstreams/demo-upstream-1?section=models&scope=touched");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/upstreams/demo-upstream-1/models"),
    );
    const params = new URLSearchParams(router.state.location.search);
    expect(params.get("scope")).toBe("touched");
    expect(params.get("section")).toBeNull();

    cleanup();
    const fallback = mount("/live/upstreams/demo-upstream-1");
    await waitFor(() =>
      expect(fallback.state.location.pathname).toBe("/upstreams/demo-upstream-1/conversations"),
    );
  });
  it("opens the 访问密钥 page and anchors both key sections under it", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation((url: string) =>
          Promise.resolve(
            url === "/api/downstream-keys" || url === "/api/system-api-keys"
              ? response({ data: [] })
              : response(admin),
          ),
        ),
    );
    const router = mount("/system/downstream-keys");
    await screen.findByRole("heading", { name: "访问密钥" });
    expect(router.state.location.pathname).toBe("/system/access-keys");
    expect(router.state.location.hash).toBe("#downstream-keys");
    expect(document.title).toBe("访问密钥 · Token ne");
    expect(await screen.findByRole("heading", { name: "管理 API 凭据" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "访问凭据" })).toBeTruthy();
    const tree = screen.getByRole("navigation", { name: "系统子导航" });
    const parent = within(tree).getByRole("link", { name: "访问密钥" });
    const apiKeys = within(tree).getByRole("link", { name: "系统 API Key" });
    const downstream = within(tree).getByRole("link", { name: "下游密钥" });
    // The parent is a page link exactly like Cores, 代理 and 模型; both key
    // sections are anchors inside that page.
    expect(parent.tagName).toBe("A");
    expect(parent.getAttribute("href")).toBe("/system/access-keys");
    expect(apiKeys.getAttribute("href")).toBe("/system/access-keys#system-api-keys");
    expect(downstream.getAttribute("href")).toBe("/system/access-keys#downstream-keys");
    const shared = [...tree.querySelectorAll("li")].find(
      (li) => li.contains(apiKeys) && li.contains(downstream),
    );
    expect(shared).toBeTruthy();
    expect(downstream.getAttribute("aria-current")).toBe("location");
    expect(apiKeys.getAttribute("aria-current")).toBeNull();
  });
  it("serves the upstream recycle bin at its deployed route", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url === "/api/upstreams?state=archived"
            ? response({ data: [] })
            : url === "/api/version"
              ? response({
                  version: "9.9.9",
                  commit: "abcdef1234567",
                  built_at: "2026-11-22T00:00:00Z",
                })
              : response(admin),
        ),
      ),
    );
    const router = mount("/upstreams/trash");
    expect(await screen.findByText("回收站为空")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/upstreams/trash");
    expect(document.title).toBe("上游回收站 · Token ne");
  });
  it("redirects a bare upstream URL to the list presentation and keeps the live URL explicit", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (
          url.startsWith("/api/upstreams") ||
          url.startsWith("/api/egress-proxies") ||
          url.startsWith("/api/models")
        )
          return Promise.resolve(response({ data: [] }));
        return Promise.resolve(response(admin));
      }),
    );
    const router = mount("/upstreams?demo=overview&demo_preset=default");
    await waitFor(() =>
      expect(new URLSearchParams(router.state.location.search).get("presentation")).toBe("list"),
    );
    let params = new URLSearchParams(router.state.location.search);
    expect(params.get("demo")).toBe("overview");
    expect(params.get("demo_preset")).toBe("default");
    fireEvent.click(await screen.findByRole("button", { name: "实时" }));
    await waitFor(() =>
      expect(new URLSearchParams(router.state.location.search).get("presentation")).toBe("live"),
    );
    params = new URLSearchParams(router.state.location.search);
    expect(params.get("demo")).toBe("overview");
    expect(params.get("demo_preset")).toBe("default");
  });
  it("renders the system settings subpage inside the system layout", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation((url: string) =>
          Promise.resolve(url === "/api/settings/auth" ? response(authSettings) : response(admin)),
        ),
    );
    const router = mount("/system/settings");
    await screen.findByRole("heading", { name: "系统" });
    expect(router.state.location.pathname).toBe("/system/settings");
    expect(document.title).toBe("设置 · Token ne");
    expect(screen.getByRole("link", { name: "系统" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "设置" }).getAttribute("aria-current")).toBe("page");
    const tree = screen.getByRole("navigation", { name: "系统子导航" });
    expect(within(tree).queryByText("系统")).toBeNull();
    expect(within(tree).getByRole("link", { name: "Cores" })).toBeTruthy();
    expect(within(tree).getByRole("link", { name: "模型" })).toBeTruthy();
    expect(within(tree).getByRole("link", { name: "设置" })).toBeTruthy();
    expect(within(tree).getByRole("link", { name: "清单" }).getAttribute("href")).toBe(
      "/system/models#models",
    );
    expect(within(tree).getByRole("link", { name: "核心实例与版本" }).getAttribute("href")).toBe(
      "/system/cores#core-inventory",
    );
  });
  it("redirects the system root to Cores", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/auth/me") return Promise.resolve(response(admin));
        if (url === "/api/cores")
          return Promise.resolve(response({ versions: [], instances: [], deployments: [] }));
        if (url === "/api/cores/spool") return Promise.resolve(response({ data: [] }));
        return Promise.resolve(response({}));
      }),
    );
    const router = mount("/system");
    await screen.findByRole("heading", { name: "部署进度" });
    expect(router.state.location.pathname).toBe("/system/cores");
  });
  it("only leaves the shell when logout succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation((url: string) =>
        Promise.resolve(url.endsWith("logout") ? response({}, 503) : response(admin)),
      );
    vi.stubGlobal("fetch", fetchMock);
    const router = mount("/");
    await screen.findByRole("heading", { name: "总览" });
    fireEvent.click(screen.getByRole("button", { name: "账户菜单" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "退出登录" }));
    await screen.findByRole("alert");
    expect(router.state.location.pathname).toBe("/");
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith("logout") ? new Response(null, { status: 204 }) : response(admin),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "账户菜单" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "退出登录" }));
    await screen.findByRole("heading", { name: "管理员登录" });
    expect(router.state.location.pathname).toBe("/login");
  });
  it("does not treat malformed successful responses as an authenticated session", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation((url: string) =>
          url === "/api/auth/config"
            ? Promise.resolve(response(authConfig))
            : Promise.resolve(response({})),
        ),
    );
    mount("/login");
    fireEvent.change(await screen.findByLabelText("用户名"), { target: { value: "operator" } });
    fireEvent.change(await screen.findByLabelText("密码"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("heading", { name: "管理员登录" })).toBeTruthy();
  });
  it("renders retryable session errors instead of protected placeholder data", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({}, 503)));
    mount("/models");
    await screen.findByRole("heading", { name: "暂时无法打开页面" });
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "模型" })).toBeNull();
  });
});

describe("shared boundaries", () => {
  function collectRoutePaths(entries: RouteObject[], parent = ""): string[] {
    return entries.flatMap((route) => {
      if (route.path === "*") return [];
      const absolute = route.path
        ? route.path.startsWith("/")
          ? route.path
          : `${parent.replace(/\/$/, "")}/${route.path}`
        : parent;
      const self = route.path ? [absolute.replace(/\/$/, "") || "/"] : [];
      return [...self, ...collectRoutePaths(route.children ?? [], absolute)];
    });
  }
  it("only inherits a section title for known routes", () => {
    expect(pageTitleFor("/upstreams/new")).toBe("上游");
    expect(pageTitleFor("/upstreams/trash")).toBe("上游回收站");
    expect(pageTitleFor("/upstreams/9b39c7da/edit")).toBe("上游");
    expect(pageTitleFor("/upstreams/9b39c7da")).toBe("上游");
    expect(pageTitleFor("/upstreams/9b39c7da/settings")).toBe("上游");
    expect(pageTitleFor("/live/conversations/demo-key/demo-cache")).toBe("会话");
    expect(pageTitleFor("/live/upstreams/demo-upstream")).toBe("上游");
    expect(mainSectionForPath("/live/conversations/demo-key/demo-cache")?.label).toBe("会话");
    expect(mainSectionForPath("/live/upstreams/demo-upstream")?.label).toBe("上游");
    expect(mainSectionForPath("/upstreams/9b39c7da")?.label).toBe("上游");
    expect(pageTitleFor("/system/cores/deployments")).toBe("部署记录");
    expect(pageTitleFor("/system/models")).toBe("模型");
    expect(pageTitleFor("/system/proxy")).toBe("代理");
    expect(pageTitleFor("/system/proxy/subscriptions/new")).toBe("代理");
    expect(pageTitleFor("/system/proxy/subscriptions/abc/edit")).toBe("代理");
    expect(pageTitleFor("/system/proxy/egress/new")).toBe("代理");
    expect(pageTitleFor("/system/proxy/egress/abc/edit")).toBe("代理");
    expect(pageTitleFor("/system/proxy/import")).toBe("代理");
    expect(pageTitleFor("/system/tasks")).toBe("计划任务");
  });
  it("keeps the deployed path list aligned with the route table", () => {
    expect([...deployedRoutePaths].sort()).toEqual(collectRoutePaths(routes).sort());
  });
  it("normalizes a trailing slash before accepting a return destination", () => {
    expect(safeReturnPath("/system/models/")).toBe("/system/models");
    expect(safeReturnPath("/requests/?model=abc")).toBe("/requests?model=abc");
    expect(safeReturnPath("/upstreams/9b39c7da/edit")).toBe("/upstreams/9b39c7da/edit");
    expect(safeReturnPath("/upstreams/9b39c7da/edit?tab=models")).toBe(
      "/upstreams/9b39c7da/edit?tab=models",
    );
    expect(safeReturnPath("/system/cores/deployments/")).toBe("/system/cores/deployments");
  });
  it("keeps return destinations aligned with the route table", () => {
    for (const path of collectRoutePaths(routes)) {
      if (path === "/login") continue;
      expect(safeReturnPath(path), path).toBe(path);
    }
  });
  it("rejects unsafe return destinations", () => {
    for (const value of [
      "https://evil.test",
      "//evil.test",
      "/login",
      "/\\evil.test",
      "/unknown",
      "/\n/evil.test",
    ])
      expect(safeReturnPath(value)).toBe("/");
    expect(safeReturnPath("/requests?model=abc#details")).toBe("/requests?model=abc#details");
    expect(safeReturnPath("/system/settings?oidc=bound")).toBe("/system/settings?oidc=bound");
    expect(safeReturnPath("/system/cores")).toBe("/system/cores");
    expect(safeReturnPath("/system/cores/deployments")).toBe("/system/cores/deployments");
  });
  it("rejects API paths that escape the same-origin API boundary", async () => {
    for (const path of ["//evil.test", "/../auth", "/%2e%2e/auth"] as const)
      await expect(apiRequest(path)).rejects.toThrow("API path");
  });
  it("preserves API field errors and handles unauthorized responses", async () => {
    const unauthorized = vi.fn();
    onUnauthorized(unauthorized);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response(
          {
            error: {
              code: "validation_failed",
              message: "invalid",
              request_id: "req-1",
              details: [{ path: "model_id", reason: "required" }],
            },
          },
          401,
        ),
      ),
    );
    await expect(apiRequest("/models")).rejects.toMatchObject({
      status: 401,
      requestId: "req-1",
      details: [{ path: "model_id", reason: "required" }],
    });
    expect(unauthorized).toHaveBeenCalledOnce();
  });
  it("opens a searchable command panel, records explicit pins and resets preferences", async () => {
    localStorage.clear();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    mount("/");
    await screen.findByRole("heading", { name: "总览" });
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    const search = await screen.findByRole("combobox", { name: "搜索页面" });
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "模型" } });
    const panel = screen.getByRole("region", { name: "命令面板" });
    expect(panel.querySelector('a[href="/system/models"]')).toBeTruthy();
    expect(panel.querySelector('a[href="/upstreams"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "固定 系统 / 模型" }));
    fireEvent.click(screen.getByRole("button", { name: "重置固定与最近" }));
    expect(localStorage.getItem("token-ne.navigation.v1")).toContain('"pinned":[]');
    fireEvent.click(screen.getByRole("button", { name: "关闭命令面板" }));
    expect(screen.getByRole("link", { name: "总览" })).toBeTruthy();
  });
  it("keeps the list presentation distinct in pinned command destinations", async () => {
    localStorage.setItem(
      "token-ne.navigation.v1",
      JSON.stringify({ pinned: ["/upstreams?presentation=list"], recent: [] }),
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    mount("/");
    await screen.findByRole("heading", { name: "总览" });
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    await screen.findByRole("combobox", { name: "搜索页面" });
    const links = screen.getAllByRole("link", { name: "上游 / 列表" });
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute("href")).toBe("/upstreams?presentation=list");
    }
  });
  it("restores the historical overview range from the URL", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    mount("/?scope=history&range=7d");
    const button = await screen.findByRole("button", { name: "近 7 天" });
    expect(button.getAttribute("aria-pressed")).toBe("true");
  });
  it("restores the historical analytics range from the URL", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    mount("/live/analytics?scope=history&range=7d");
    const button = await screen.findByRole("button", { name: "近 7 天" });
    expect(button.getAttribute("aria-pressed")).toBe("true");
  });
  it("writes the default overview range into the URL", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    const router = mount("/?scope=history");
    await waitFor(() =>
      expect(new URLSearchParams(router.state.location.search).get("range")).toBe("today"),
    );
  });
  it("writes the default analytics range into the URL", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    const router = mount("/live/analytics?scope=history");
    await waitFor(() =>
      expect(new URLSearchParams(router.state.location.search).get("range")).toBe("all"),
    );
  });
  it("navigates the first command result with Enter", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(admin)));
    const router = mount("/");
    await screen.findByRole("heading", { name: "总览" });
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    const search = await screen.findByRole("combobox", { name: "搜索页面" });
    fireEvent.change(search, { target: { value: "记录" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    await screen.findByRole("heading", { name: "记录" });
    expect(router.state.location.pathname).toBe("/live/records");
  });
  it("opens mobile navigation and closes it after choosing a route", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/auth/me") return Promise.resolve(response(admin));
        if (
          url === "/api/models" ||
          url === "/api/upstreams" ||
          url === "/api/model-routes" ||
          url === "/api/prices" ||
          url === "/api/features" ||
          url === "/api/price-sources"
        )
          return Promise.resolve(response({ data: [] }));
        if (url.startsWith("/api/price-sources/"))
          return Promise.resolve(
            response({
              source_id: "builtin",
              fetched_at: "2026-11-22T00:00:00Z",
              vendors: [],
              data: [],
            }),
          );
        return Promise.resolve(response({}));
      }),
    );
    const router = mount("/");
    await screen.findByRole("heading", { name: "总览" });
    const trigger = screen.getByRole("button", { name: "打开导航菜单" });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const drawer = screen.getByRole("dialog", { name: "导航" });
    expect(drawer.id).toBe(trigger.getAttribute("aria-controls"));
    fireEvent.click(within(drawer).getByRole("link", { name: "模型" }));
    await screen.findByRole("heading", { name: "模型" });
    expect(router.state.location.pathname).toBe("/system/models");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });
  it("shows the system subnavigation as a tree in mobile navigation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/auth/me") return Promise.resolve(response(admin));
        if (url === "/api/cores")
          return Promise.resolve(response({ versions: [], instances: [], deployments: [] }));
        if (url === "/api/cores/spool") return Promise.resolve(response({ data: [] }));
        return Promise.resolve(response({}));
      }),
    );
    const router = mount("/system/cores");
    await screen.findByRole("heading", { name: "系统" });
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    fireEvent.click(screen.getByRole("button", { name: "打开导航菜单" }));
    const drawer = screen.getByRole("dialog", { name: "导航" });
    expect(within(drawer).getByRole("link", { name: "系统" })).toBeTruthy();
    expect(within(drawer).getByRole("link", { name: "Cores" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(within(drawer).getByRole("link", { name: "模型" })).toBeTruthy();
    expect(within(drawer).getByRole("link", { name: "清单" }).getAttribute("href")).toBe(
      "/system/models#models",
    );
    expect(within(drawer).getByRole("link", { name: "核心实例与版本" }).getAttribute("href")).toBe(
      "/system/cores#core-inventory",
    );
    fireEvent.click(within(drawer).getByRole("link", { name: "核心实例与版本" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(router.state.location.hash).toBe("#core-inventory"));
    await waitFor(() =>
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "smooth" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "打开导航菜单" }));
    const settingsDrawer = screen.getByRole("dialog", { name: "导航" });
    fireEvent.click(within(settingsDrawer).getByRole("link", { name: "设置" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/system/settings"));
  });
  it("opens an accessible confirmation and requires explicit action", async () => {
    const confirm = vi.fn();
    render(
      <ConfirmDialog
        trigger={<Button>删除</Button>}
        title="删除上游"
        description="能力关系会被删除。"
        onConfirm={confirm}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(await screen.findByRole("dialog", { name: "删除上游" })).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    expect(confirm).toHaveBeenCalledOnce();
  });
});
