// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createDemoState, fixturePrefix } from "../mock/state";
import { installMockTransport } from "../mock/transport";
import { createDemoRuntime } from "../runtime";

const install = (state = createDemoState("overview")) => {
  const restore = installMockTransport(state);
  return { state, restore };
};

afterEach(() => {
  document.body.innerHTML = "";
});

describe("demo mock transport", () => {
  it("is fail-closed for an unmapped /api path and never reaches the network", async () => {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      calls.push(String(input));
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as typeof fetch;
    const { restore } = install();
    const response = await fetch("/api/not-modelled-by-the-demo");
    const payload = await response.json();
    globalThis.fetch = realFetch;
    restore();
    expect(calls).toEqual([]);
    expect(response.ok).toBe(false);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(payload.error).toMatchObject({
      code: "demo_unmapped_endpoint",
      request_id: expect.any(String),
    });
    expect(payload.error.message).toContain("/api/not-modelled-by-the-demo");
    expect(Array.isArray(payload.error.details)).toBe(true);
  });

  it("lets non-/api requests fall through to the real fetch", async () => {
    const realFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = ((input: RequestInfo | URL) => {
      seen.push(String(input));
      return Promise.resolve(new Response("asset", { status: 200 }));
    }) as typeof fetch;
    const { restore } = install();
    const response = await fetch("/assets/index.js");
    globalThis.fetch = realFetch;
    restore();
    expect(seen).toEqual(["/assets/index.js"]);
    expect(await response.text()).toBe("asset");
  });

  it("serves every path the FR-26 pages need, with demo-scene- fixture ids", async () => {
    const { state, restore } = install(createDemoState("overview"));
    const get = (path: string) => fetch(`/api${path}`);
    const admin = await (await get("/auth/me")).json();
    const config = await (await get("/auth/config")).json();
    const version = await (await get("/version")).json();
    const features = await (await get("/features")).json();
    const from = state.requests.at(-1)?.occurred_at.slice(0, 13);
    const query = `from=${from}:00:00Z&to=${new Date().toISOString()}`;
    const models = await (await get("/models")).json();
    const upstreams = await (await get("/upstreams")).json();
    const egress = await (await get("/egress-proxies")).json();
    const keys = await (await get("/downstream-keys")).json();
    const cores = await (await get("/cores")).json();
    const spool = await (await get("/cores/spool")).json();
    const settings = await (await get("/settings/auth")).json();
    const general = await (await get("/settings/general")).json();
    const dataPlane = await (await get("/data-plane-settings")).json();
    const overview = await (await get(`/overview?${query}`)).json();
    const series = await (await get(`/usage/timeseries?${query}&interval=1h`)).json();
    const breakdown = await (await get(`/usage/breakdown?${query}&group_by=model`)).json();
    const requests = await (await get(`/requests?${query}&limit=5`)).json();
    const detail = await (await get(`/requests/${state.requests[0].request_id}`)).json();
    const policies = await Promise.all(
      state.upstreams.map(async (upstream) =>
        (await get(`/upstreams/${upstream.id}/model-policy`)).json(),
      ),
    );
    restore();
    expect(admin.username.startsWith(fixturePrefix)).toBe(true);
    expect(config).toEqual({
      local_login_enabled: true,
      oidc_enabled: false,
      oidc_login_available: false,
    });
    expect(version.features).toBeUndefined();
    expect(features.data[0]).toMatchObject({ key: "prices.sync", enabled: true });
    expect(models.data.length).toBeGreaterThan(0);
    expect(upstreams.data.length).toBeGreaterThan(0);
    expect(keys.data.length).toBeGreaterThan(0);
    expect(cores.instances.length).toBeGreaterThan(0);
    expect(cores.versions.length).toBeGreaterThan(0);
    expect(cores.deployments.length).toBeGreaterThan(0);
    expect(spool.data.length).toBe(cores.instances.length);
    expect(settings.local_login_enabled).toBe(true);
    expect(general).toEqual({
      timezone: "Asia/Shanghai",
      effective_source: { timezone: "environment" },
    });
    expect(dataPlane.stream_usage_injection).toBe(true);
    expect(overview.requests).toBeGreaterThan(0);
    expect(series.data.length).toBeGreaterThan(0);
    expect(breakdown.data.length).toBeGreaterThan(0);
    expect(requests.data.length).toBe(5);
    expect(detail.request_id).toBe(state.requests[0].request_id);
    expect(policies.every((policy) => policy.upstream_id)).toBe(true);
    for (const model of models.data) expect(model.model_id).toContain(fixturePrefix);
    for (const upstream of upstreams.data) expect(upstream.id).toContain(fixturePrefix);
    expect(egress.data.length).toBeGreaterThan(0);
    for (const proxy of egress.data) expect(proxy.id).toContain(fixturePrefix);
    expect(JSON.stringify(models.data)).not.toContain("sk-");
    // demo 是 fail-closed 的：新 egress 路径全部有映射，不落到 unmapped。
    expect(JSON.stringify(egress.data)).not.toContain("unmapped");
  });

  it("keeps OIDC start endpoints unavailable", async () => {
    const { restore } = install();
    const response = await fetch("/api/auth/oidc/start?returnTo=%2F");
    const payload = await response.json();
    restore();
    expect(response.status).toBe(422);
    expect(payload.error.code).toBe("oidc_unavailable");
  });

  it("simulates the business timezone save and rejects unknown zones", async () => {
    const { state, restore } = install(createDemoState("settings"));
    const put = (body: unknown) =>
      fetch("/api/settings/general", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const before = await (await fetch("/api/settings/general")).json();
    // A blank name normalizes to UTC, the same as the API.
    const blank = await put({ timezone: "" });
    const blankPayload = await blank.json();
    const whitespace = await put({ timezone: "   " });
    const whitespacePayload = await whitespace.json();
    const saved = await put({ timezone: "Asia/Tokyo" });
    const payload = await saved.json();
    const reloaded = await (await fetch("/api/settings/general")).json();
    const missing = await put({});
    const missingPayload = await missing.json();
    const wrongType = await put({ timezone: 123 });
    const notObject = await put([]);
    const invalid = await put({ timezone: "Mars/Olympus" });
    const offset = await put({ timezone: "+05:30" });
    const invalidPayload = await invalid.json();
    const afterFailures = await (await fetch("/api/settings/general")).json();
    restore();
    expect(before).toEqual({
      timezone: "Asia/Shanghai",
      effective_source: { timezone: "environment" },
    });
    expect(blank.status).toBe(200);
    expect(blankPayload).toEqual({
      timezone: "UTC",
      effective_source: { timezone: "database" },
    });
    expect(whitespace.status).toBe(200);
    expect(whitespacePayload).toEqual(blankPayload);
    expect(saved.status).toBe(200);
    expect(payload).toEqual({
      timezone: "Asia/Tokyo",
      effective_source: { timezone: "database" },
    });
    expect(reloaded).toEqual(payload);
    expect(missing.status).toBe(422);
    expect(missingPayload.error).toMatchObject({
      code: "validation_failed",
      message: "required field missing",
      details: [{ path: "timezone", reason: "is required and cannot be null" }],
    });
    // A JSON type error is a malformed request, not a validation rejection.
    expect(wrongType.status).toBe(400);
    expect((await wrongType.json()).error.code).toBe("malformed_request");
    expect(notObject.status).toBe(400);
    expect(invalid.status).toBe(422);
    // Intl accepts numeric offsets; the API does not.
    expect(offset.status).toBe(422);
    expect(invalidPayload.error.details).toEqual([
      { path: "timezone", reason: "must be an IANA timezone region name" },
    ]);
    // A rejected save must leave the stored zone untouched.
    expect(afterFailures).toEqual(payload);
    // Only the three successful saves are recorded, newest first.
    expect(state.mutations).toHaveLength(3);
    for (const mutation of state.mutations) {
      expect(mutation).toMatchObject({
        method: "PUT",
        path: "/api/settings/general",
        label: "保存业务时区",
      });
    }
  });

  it("rejects feature writes outside the registered control schema", async () => {
    const { state, restore } = install(createDemoState("overview"));
    state.features.push({
      key: "demo.number",
      name: "演示数值",
      description: "实验性数值控件",
      lifecycle: "experimental",
      control: { type: "number", min: 0, max: 10 },
      value: 5,
      default_value: 5,
      source: "database",
      revision: 1,
      owner: "platform",
      exit_criteria: "验证完成",
      remove_after: "2027-06-30",
    });
    const put = (body: unknown) =>
      fetch("/api/features/demo.number", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await put({ enabled: true, expected_revision: 1 })).status).toBe(422);
    expect((await put({ value: 11, expected_revision: 1 })).status).toBe(422);
    expect((await put({ value: "6", expected_revision: 1 })).status).toBe(422);
    expect((await put({ value: 6, expected_revision: -1 })).status).toBe(422);
    expect((await put({ value: 6, expected_revision: 1.5 })).status).toBe(422);
    expect((await put({ value: 6, expected_revision: 1 })).status).toBe(200);
    const saved = (await (await fetch("/api/features")).json()).data.find(
      (feature: { key: string }) => feature.key === "demo.number",
    );
    restore();
    expect(saved).toMatchObject({ value: 6, revision: 2 });
  });

  it("simulates a model write in the in-memory model without network I/O", async () => {
    const { state, restore } = install(createDemoState("models"));
    const before = state.models.find((model) => model.model_id === "demo-scene-atlas");
    const response = await fetch("/api/models/demo-scene-atlas", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    const updated = await response.json();
    const listed = await (await fetch("/api/models")).json();
    restore();
    expect(before?.enabled).toBe(true);
    expect(updated.enabled).toBe(false);
    expect(
      listed.data.find((model: { model_id: string }) => model.model_id === "demo-scene-atlas")
        .enabled,
    ).toBe(false);
    expect(state.mutations[0]).toMatchObject({
      method: "PUT",
      path: "/api/models/demo-scene-atlas",
      label: "更新模型 demo-scene-atlas",
    });
  });

  it("serves the upstream model fetch preset as a non-mutating read", async () => {
    const { state, restore } = install(createDemoState("upstreams-new", "model-fetch"));
    const response = await fetch("/api/upstreams/models/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        base_url: "https://fetch-demo-scene.invalid/v1",
        auth_style: "bearer",
        api_key: null,
      }),
    });
    const payload = await response.json();
    restore();
    // The scene is the create form, so there is no saved upstream to edit.
    expect(state.upstreams).toEqual([]);
    expect(payload.data).toEqual([
      "atlas-1",
      "atlas-mini-1",
      "atlas-embed-3",
      "atlas-vision-2",
      "demo-scene-atlas",
    ]);
    // The probe is a POST read: the Inspector's simulated-mutation list stays empty.
    expect(state.mutations).toEqual([]);
  });
  it("serves the fetch-error preset as a structured 502", async () => {
    const { state, restore } = install(createDemoState("upstreams-new", "fetch-error"));
    const response = await fetch("/api/upstreams/models/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        base_url: "https://fetch-demo-scene.invalid/v1",
        auth_style: "bearer",
        api_key: null,
      }),
    });
    const payload = await response.json();
    restore();
    expect(response.status).toBe(502);
    expect(payload.error.code).toBe("upstream_unavailable");
    expect(state.mutations).toEqual([]);
  });

  it("keeps the list-empty mock separate from the fetch-empty mock", async () => {
    const listEmpty = createDemoState("upstreams-new", "list-empty");
    expect(listEmpty.upstreams).toEqual([]);

    const { restore } = install(listEmpty);
    const listEmptyFetch = await (
      await fetch("/api/upstreams/models/fetch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          base_url: "https://fetch-demo-scene.invalid/v1",
          auth_style: "bearer",
          api_key: null,
        }),
      })
    ).json();
    restore();
    expect(listEmptyFetch.data).toHaveLength(5);

    const fetchEmpty = createDemoState("upstreams-edit", "fetch-empty");
    expect(fetchEmpty.upstreams.length).toBeGreaterThan(0);
    const fetchEmptyInstall = install(fetchEmpty);
    const fetchEmptyResponse = await (
      await fetch("/api/upstreams/models/fetch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          base_url: "https://fetch-demo-scene.invalid/v1",
          auth_style: "bearer",
          api_key: null,
        }),
      })
    ).json();
    fetchEmptyInstall.restore();
    expect(fetchEmptyResponse.data).toEqual([]);
  });

  it("persists affinity mutations across drawer reopens", async () => {
    const { state, restore } = install();
    const base = "/api/affinity-bindings/demo-key/demo-cache-0";
    const before = await (await fetch(base)).json();
    const target = state.upstreams.find(
      (upstream) => upstream.enabled && upstream.id !== before.fallback?.upstream_id,
    );
    const disabled = state.upstreams.find((upstream) => !upstream.enabled);
    if (!target || !disabled) throw new Error("demo fixture lacks affinity upstreams");
    const rejected = await fetch(`${base}/fallback`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ upstream_id: disabled.id }),
    });
    const fresh = await fetch("/api/affinity-bindings/demo-key/demo-cache-3");
    const bound = await (
      await fetch(`${base}/fallback`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ upstream_id: target.id }),
      })
    ).json();
    const afterBind = await (await fetch(base)).json();
    const cleared = await (await fetch(`${base}/fallback`, { method: "DELETE" })).json();
    const reset = await (await fetch(`${base}/reset`, { method: "POST" })).json();
    restore();

    expect(rejected.status).toBe(422);
    expect(fresh.status).toBe(200); // the key addresses it: epoch-0 snapshot, not a 404
    expect(await fresh.json()).toMatchObject({ epoch: 0, fallback: null, bindings: [] });
    expect(bound.epoch).toBe(before.epoch + 1);
    expect(bound.fallback.upstream_id).toBe(target.id);
    expect(bound.bindings[0].upstream_id).toBe(target.id);
    expect(afterBind).toEqual(bound);
    expect(cleared.fallback).toBeNull();
    expect(
      cleared.bindings.every((binding: { source: string }) => binding.source === "automatic"),
    ).toBe(true);
    expect(reset.epoch).toBe(cleared.epoch + 1);
    expect(reset.bindings).toEqual([]);
    expect(state.mutations.map((mutation) => mutation.label)).toEqual([
      "重置会话亲和",
      "清除会话亲和 fallback",
      "绑定会话亲和",
    ]);
  });

  it("keeps the demo signed out across fixture rebuilds", async () => {
    const runtime = createDemoRuntime("overview");
    const restore = installMockTransport(runtime.state);
    expect(runtime.state.authenticated).toBe(true);
    await fetch("/api/auth/logout", { method: "POST" });
    expect(runtime.state.authenticated).toBe(false);
    // Rebuilding happens on every Inspector change; it must not restore the gate.
    runtime.setShare({ persona: "reviewer" });
    expect(runtime.state.authenticated).toBe(false);
    runtime.setScene("upstreams");
    expect(runtime.state.authenticated).toBe(false);
    restore();
  });

  it("keeps a saved upstream when the route changes scene", async () => {
    const runtime = createDemoRuntime("upstreams");
    const restore = installMockTransport(runtime.state);
    const before = runtime.state.upstreams.length;
    await fetch("/api/upstreams", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "新上游",
        base_url: "https://new.invalid/v1",
        auth_style: "bearer",
        api_key: "sk-demo",
        enabled: true,
      }),
    });
    expect(runtime.state.upstreams).toHaveLength(before + 1);
    // Route-driven scene changes keep mutations…
    runtime.syncScene("upstreams-new");
    expect(runtime.state.upstreams.some((upstream) => upstream.name === "新上游")).toBe(true);
    // …while an explicit Inspector scene choice still reseeds the fixtures.
    runtime.setScene("upstreams");
    expect(runtime.state.upstreams.some((upstream) => upstream.name === "新上游")).toBe(false);
    restore();
  });

  it("separates archived upstreams from live reads and supports restore and purge", async () => {
    const { state, restore } = install(createDemoState("upstreams"));
    const get = (path: string) => fetch(`/api${path}`);
    const archived = await (await get("/upstreams?state=archived")).json();
    expect(archived.data).toHaveLength(1);
    expect(archived.data[0].archived_at).toBeTruthy();
    expect(archived.data[0].archived_by).toBeTruthy();
    expect(archived.data[0].binding_count).toBe(2);
    const live = await (await get("/upstreams")).json();
    expect(live.data.some((upstream: { id: string }) => upstream.id === archived.data[0].id)).toBe(
      false,
    );

    const seeded = archived.data[0].id;
    expect((await fetch(`/api/upstreams/${seeded}/restore`, { method: "POST" })).status).toBe(204);
    expect((await get(`/upstreams/${seeded}/model-policy`)).status).toBe(200);
    expect((await fetch(`/api/upstreams/${seeded}`, { method: "DELETE" })).status).toBe(204);

    const target = state.upstreams[0];
    expect((await fetch(`/api/upstreams/${target.id}`, { method: "DELETE" })).status).toBe(204);
    const afterArchive = await (await get("/upstreams?state=archived")).json();
    expect(afterArchive.data.some((upstream: { id: string }) => upstream.id === target.id)).toBe(
      true,
    );
    expect((await fetch(`/api/upstreams/${target.id}/restore`, { method: "POST" })).status).toBe(
      204,
    );
    const afterRestore = await (await get("/upstreams")).json();
    expect(afterRestore.data.some((upstream: { id: string }) => upstream.id === target.id)).toBe(
      true,
    );

    expect(
      (await fetch(`/api/upstreams/${archived.data[0].id}/purge`, { method: "POST" })).status,
    ).toBe(204);
    const afterPurge = await (await get("/upstreams?state=archived")).json();
    expect(
      afterPurge.data.some((upstream: { id: string }) => upstream.id === archived.data[0].id),
    ).toBe(false);
    restore();
  });

  it("never echoes a typed upstream secret", async () => {
    const { restore } = install(createDemoState("upstreams"));
    const secret = "sk-live-should-never-come-back";
    const created = await (
      await fetch("/api/upstreams", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "demo-scene-new-upstream",
          kind: "api_key",
          base_url: "https://demo-scene.invalid/v1",
          auth_style: "bearer",
          enabled: true,
          models: [],
          api_key: secret,
        }),
      })
    ).text();
    const rotated = await (
      await fetch("/api/downstream-keys/demo-scene-key-1/rotate", { method: "POST" })
    ).text();
    restore();
    expect(created).not.toContain(secret);
    expect(rotated).not.toContain(secret);
    expect(created).toContain("sk-demo-scene-");
  });

  it("simulates an egress create without echoing credentials", async () => {
    const { state, restore } = install(createDemoState("upstreams"));
    const secret = "demo-scene-proxy-password-should-never-return";
    const response = await fetch("/api/egress-proxies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "demo-scene-new-proxy",
        protocol: "socks5",
        server: "new.demo-scene.invalid",
        port: 1080,
        transport: { network: "tcp" },
        tls: { mode: "none" },
        credentials: { username: "demo-scene-user", password: secret },
        enabled: true,
      }),
    });
    const created = await response.text();
    const listed = await (await fetch("/api/egress-proxies")).json();
    restore();
    expect(response.status).toBe(201);
    expect(created).not.toContain(secret);
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(JSON.stringify(state.egressProxies)).not.toContain(secret);
    // 新建档案等待首次对账：管理员已启用，但有效路由资格仍为 false。
    expect(JSON.parse(created)).toMatchObject({
      has_credentials: true,
      enabled: true,
      effective_enabled: false,
      runtime_state: "pending",
    });
    expect(
      listed.data.some((proxy: { name: string }) => proxy.name === "demo-scene-new-proxy"),
    ).toBe(true);
    // Inspector 的模拟变更列表仍然记录这次写入。
    expect(state.mutations[0]).toMatchObject({
      method: "POST",
      path: "/api/egress-proxies",
      label: "创建出站代理 demo-scene-new-proxy",
    });
  });

  it("serves egress update, test and the referencing 409 without unmapped fallback", async () => {
    const { state, restore } = install(createDemoState("upstreams"));
    const proxy = state.egressProxies[0];
    const updated = await (
      await fetch(`/api/egress-proxies/${proxy.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: proxy.name,
          protocol: proxy.protocol,
          server: proxy.server,
          port: proxy.port,
          transport: proxy.transport,
          tls: proxy.tls,
          enabled: false,
        }),
      })
    ).json();
    const tested = await (
      await fetch(`/api/egress-proxies/${proxy.id}/test`, { method: "POST" })
    ).json();
    const removed = await fetch(`/api/egress-proxies/${proxy.id}`, { method: "DELETE" });
    const conflict = await removed.json();
    restore();
    expect(updated).toMatchObject({ enabled: false, runtime_state: "disabled" });
    expect(tested).toMatchObject({ ok: false, error_class: "proxy_handshake" });
    expect(removed.status).toBe(409);
    expect(conflict.error.code).toBe("conflict");
    expect(conflict.error.details[0].path).toBe("egress_proxy_ids");
  });

  it("keeps a degraded profile degraded across a demo edit", async () => {
    const { state, restore } = install(createDemoState("upstreams"));
    const degraded = state.egressProxies.find((proxy) => proxy.runtime_state === "degraded");
    if (!degraded) throw new Error("fixture missing a degraded profile");
    const updated = await (
      await fetch(`/api/egress-proxies/${degraded.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: `${degraded.name}-renamed`,
          protocol: degraded.protocol,
          server: degraded.server,
          port: degraded.port,
          transport: degraded.transport,
          tls: degraded.tls,
          enabled: degraded.enabled,
        }),
      })
    ).json();
    restore();
    // 运行态由对账决定，不是表单输入；绑定上游仍必须显示不可用。
    expect(updated).toMatchObject({
      name: `${degraded.name}-renamed`,
      runtime_state: "degraded",
      effective_enabled: false,
      last_error: degraded.last_error,
    });
  });
  it("serves subscriptions, task runs, import previews and read-only subscription nodes", async () => {
    const { state, restore } = install(createDemoState("proxy"));
    const managed = state.egressProxies.find((proxy) => proxy.source === "subscription");
    const missing = state.egressProxies.find((proxy) => proxy.source_state === "missing");
    if (!managed || !missing) throw new Error("fixture missing subscription nodes");
    const subscriptions = await (await fetch("/api/proxy-subscriptions")).json();
    const subscription = state.proxySubscriptions[0];
    const missingEnable = await fetch(`/api/egress-proxies/${missing.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: missing.name,
        protocol: missing.protocol,
        server: missing.server,
        port: missing.port,
        enabled: true,
      }),
    });
    const refreshed = await (
      await fetch(`/api/proxy-subscriptions/${subscription.id}/refresh`, { method: "POST" })
    ).json();
    const validated = await (
      await fetch("/api/proxy-subscriptions/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://subscription.demo-scene.invalid/sub" }),
      })
    ).json();
    const content = "vless://demo-scene@demo.invalid:443#demo-node\nnot a node";
    const preview = await (
      await fetch("/api/proxy-imports/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      })
    ).json();
    const committed = await (
      await fetch("/api/proxy-imports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      })
    ).json();
    const readOnly = await fetch(`/api/egress-proxies/${managed.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: managed.name,
        protocol: managed.protocol,
        server: managed.server,
        port: managed.port,
        transport: { network: "tcp" },
        enabled: false,
      }),
    });
    const managedDelete = await fetch(`/api/egress-proxies/${managed.id}`, { method: "DELETE" });
    const unboundMissing = {
      ...missing,
      id: "demo-scene-missing-unbound",
      name: "demo-scene-missing-unbound",
      source_state: "missing" as const,
      enabled: false,
    };
    state.egressProxies.push(unboundMissing);
    const missingDelete = await fetch(`/api/egress-proxies/${unboundMissing.id}`, {
      method: "DELETE",
    });
    const invalidSubscription = await fetch("/api/proxy-subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Bad", url: "http://example.com/sub", enabled: true }),
    });
    const invalidCron = await fetch("/api/scheduled-tasks/proxy.subscription.refresh", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cron_expression: "garbage" }),
    });
    const revealed = await (
      await fetch(`/api/proxy-subscriptions/${subscriptions.data[0].id}/url`)
    ).json();
    restore();
    expect(subscriptions.data.length).toBeGreaterThan(0);
    for (const row of subscriptions.data) {
      expect(row.id).toContain(fixturePrefix);
      expect(row.url).toContain("https://");
      expect(row.url).toContain("••••••");
      expect(row.url).not.toContain("/api/");
    }
    expect(revealed.url).toContain("/api/subscribe?token=demo-scene");
    expect(refreshed).toMatchObject({ run: { trigger: "manual", status: "succeeded" } });
    expect(validated.format).toBe("raw");
    expect(validated.entries[0]).toMatchObject({ status: "valid" });
    expect(preview.entries[0]).toMatchObject({ name: "demo-node", status: "valid" });
    expect(preview.entries[1]).toMatchObject({ status: "invalid" });
    expect(committed).toMatchObject({ imported: 1, rejected: 1 });
    expect(readOnly.status).toBe(422);
    expect((await readOnly.json()).error.code).toBe("egress_profile_read_only");
    expect(missingEnable.status).toBe(409);
    expect((await missingEnable.json()).error.code).toBe("egress_profile_missing");
    expect(managedDelete.status).toBe(409);
    expect((await managedDelete.json()).error.code).toBe("egress_profile_managed");
    expect(missingDelete.status).toBe(204);
    expect(invalidSubscription.status).toBe(422);
    expect((await invalidSubscription.json()).error.code).toBe("proxy_subscription_url_invalid");
    expect(invalidCron.status).toBe(422);
    expect((await invalidCron.json()).error.code).toBe("validation_failed");
  });

  it("rejects a changed subscription-node connection field with the real 422", async () => {
    const { state, restore } = install(createDemoState("proxy"));
    const managed = state.egressProxies.find(
      (proxy) => proxy.source === "subscription" && proxy.source_state === "active",
    );
    if (!managed) throw new Error("fixture missing an active subscription node");

    const changed = await fetch(`/api/egress-proxies/${managed.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: managed.name,
        protocol: managed.protocol,
        server: managed.server,
        port: managed.port + 1,
        enabled: managed.enabled,
      }),
    });
    const renamed = await fetch(`/api/egress-proxies/${managed.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: `${managed.name}-alias`,
        protocol: managed.protocol,
        server: managed.server,
        port: managed.port,
        enabled: managed.enabled,
      }),
    });
    const payload = await changed.json();
    const renamedProxy = await renamed.json();
    restore();

    expect(changed.status).toBe(422);
    expect(payload.error.code).toBe("egress_profile_read_only");
    expect(payload.error.details[0].path).toBe("protocol");
    expect(renamed.status).toBe(200);
    expect(renamedProxy.name).toBe(`${managed.name}-alias`);
  });

  it("allocates an inbound port when a disabled manual profile is first enabled", async () => {
    const { restore } = install(createDemoState("proxy", "manual-only"));
    const body = {
      name: "demo-scene-lazy-port",
      protocol: "http",
      server: "lazy.demo-scene.invalid",
      port: 8080,
      transport: { network: "tcp" },
      tls: { mode: "none" },
      enabled: false,
    };
    const created = await fetch("/api/egress-proxies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const createdProxy = await created.json();
    const enabled = await fetch(`/api/egress-proxies/${createdProxy.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, enabled: true }),
    });
    const enabledProxy = await enabled.json();
    const disabled = await fetch(`/api/egress-proxies/${createdProxy.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const disabledProxy = await disabled.json();
    restore();

    expect(createdProxy.inbound_port).toBeNull();
    expect(enabledProxy.inbound_port).toEqual(expect.any(Number));
    expect(disabledProxy.inbound_port).toBe(enabledProxy.inbound_port);
  });

  it("serves scheduled tasks, runs, a cron patch and a manual run", async () => {
    const { restore } = install(createDemoState("proxy"));
    const tasks = await (await fetch("/api/scheduled-tasks")).json();
    const key = tasks.data[0].key;
    const runs = await (await fetch("/api/scheduled-task-runs")).json();
    const taskRuns = await (
      await fetch(`/api/scheduled-tasks/${encodeURIComponent(key)}/runs`)
    ).json();
    const patchedResponse = await fetch(`/api/scheduled-tasks/${encodeURIComponent(key)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cron_expression: "*/5 * * * *" }),
    });
    const patched = await patchedResponse.json();
    const subscriptions = await (await fetch("/api/proxy-subscriptions")).json();
    const runResponse = await fetch(`/api/scheduled-tasks/${encodeURIComponent(key)}/run`, {
      method: "POST",
    });
    const result = await runResponse.json();
    const afterRun = await (await fetch("/api/scheduled-tasks")).json();
    const runsAfter = await (await fetch("/api/scheduled-task-runs")).json();
    restore();

    expect(tasks.data).toHaveLength(2);
    expect(tasks.data[0]).toMatchObject({
      key: "proxy.subscription.refresh",
      cron_expression: "0 * * * *",
      interval_seconds: 3600,
      last_status: "succeeded",
      last_error: null,
      consecutive_failures: 0,
    });
    expect(tasks.data[1]).toMatchObject({
      key: "retention.prune",
      kind: "retention.prune",
      cron_expression: "*/10 * * * *",
      interval_seconds: 600,
      enabled: true,
    });
    expect(runs.data.length).toBeGreaterThan(0);
    expect(taskRuns.data).toHaveLength(runs.data.length);
    expect(patchedResponse.status).toBe(200);
    expect(patched).toMatchObject({ cron_expression: "*/5 * * * *", interval_seconds: 300 });
    expect(
      subscriptions.data.every(
        (row: { cron_expression: string; interval_seconds: number }) =>
          row.cron_expression === "*/5 * * * *" && row.interval_seconds === 300,
      ),
    ).toBe(true);
    expect(runResponse.status).toBe(200);
    expect(result.run).toMatchObject({ trigger: "manual", status: "succeeded" });
    expect(result.task).toMatchObject({ cron_expression: "*/5 * * * *", last_status: "succeeded" });
    expect(afterRun.data[0].last_status).toBe("succeeded");
    expect(runsAfter.data[0].id).toBe(result.run.id);
  });

  it("runs the retention task manually without moving its schedule", async () => {
    const { restore } = install(createDemoState("proxy"));
    const before = await (await fetch("/api/scheduled-tasks")).json();
    const retentionBefore = before.data.find(
      (row: { key: string }) => row.key === "retention.prune",
    );
    const response = await fetch("/api/scheduled-tasks/retention.prune/run", {
      method: "POST",
    });
    const result = await response.json();
    const after = await (await fetch("/api/scheduled-tasks")).json();
    restore();

    expect(response.status).toBe(200);
    expect(result.run).toMatchObject({
      task_key: "retention.prune",
      trigger: "manual",
      status: "succeeded",
    });
    expect(result.task.next_run_at).toBe(retentionBefore.next_run_at);
    expect(after.data.find((row: { key: string }) => row.key === "retention.prune")).toMatchObject({
      last_status: "succeeded",
      last_error: null,
      consecutive_failures: 0,
    });
  });

  it("keeps disabled subscription failures out of the task projection", async () => {
    const { restore } = install(createDemoState("proxy", "all-disabled"));
    const tasks = await (await fetch("/api/scheduled-tasks")).json();
    const subscriptions = await (await fetch("/api/proxy-subscriptions")).json();
    restore();

    expect(
      subscriptions.data.some((row: { enabled: boolean; last_error?: string | null }) => {
        return !row.enabled && Boolean(row.last_error);
      }),
    ).toBe(true);
    expect(tasks.data[0]).toMatchObject({
      last_status: null,
      last_error: null,
      consecutive_failures: 0,
      next_run_at: expect.any(String),
    });
  });
});

describe("demo price timeline and recalculation", () => {
  it("rejects historical timeline rewrites without confirmation", async () => {
    const { state, restore } = install(createDemoState("models"));
    const model = state.models[0];
    const start = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const put = await fetch(`/api/models/${model.model_id}/price-timeline`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        expected_version: model.timeline_version,
        segments: [
          {
            valid_from: start,
            locked: false,
            input_usd_per_mtok: 1,
            cached_input_usd_per_mtok: 0,
            output_usd_per_mtok: 2,
          },
        ],
      }),
    });
    expect(put.status).toBe(409);
    expect((await put.json()).error.code).toBe("price_history_immutable");
    restore();
  });

  it("merges adjacent future segments with the same billing", async () => {
    const { state, restore } = install(createDemoState("models"));
    const model = state.models[0];
    const first = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const second = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
    const price = {
      locked: false,
      input_usd_per_mtok: 1,
      cached_input_usd_per_mtok: 0,
      output_usd_per_mtok: 2,
    };
    const put = await fetch(`/api/models/${model.model_id}/price-timeline`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        expected_version: model.timeline_version,
        confirm_history: true,
        segments: [
          { ...price, valid_from: first },
          { ...price, valid_from: second },
        ],
      }),
    });
    expect(put.status).toBe(200);
    const published = await put.json();
    expect(published.segments).toHaveLength(1);
    expect(published.segments[0]).toMatchObject({ valid_from: first, valid_to: null });
    restore();
  });

  it("persists timeline publishes and manual recalc batches", async () => {
    const { state, restore } = install(createDemoState("models"));
    const model = state.models[0];
    const initialVersion = model.timeline_version ?? 1;
    const start = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const put = await fetch(`/api/models/${model.model_id}/price-timeline`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        expected_version: model.timeline_version,
        confirm_history: true,
        reason: "demo test",
        segments: [
          {
            valid_from: start,
            locked: false,
            input_usd_per_mtok: 1,
            cached_input_usd_per_mtok: 0,
            output_usd_per_mtok: 2,
          },
        ],
      }),
    });
    expect(put.status).toBe(200);
    const published = await put.json();
    expect(published.version).toBe(initialVersion + 1);
    const read = await (await fetch(`/api/models/${model.model_id}/price-timeline`)).json();
    expect(read.version).toBe(published.version);
    expect(read.current?.valid_from).toBe(start);
    const listed = await (await fetch("/api/models")).json();
    const mirrored = listed.data.find(
      (row: { model_id: string }) => row.model_id === model.model_id,
    );
    expect(mirrored.billing.input_usd_per_mtok).toBe(1);
    expect(mirrored.billing_state.price_revision_id).toBe(published.current.price_revision_id);
    expect(mirrored.current_price?.valid_from).toBe(start);

    const recalc = await fetch("/api/pricing/recalc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ models: [model.model_id], force: true }),
    });
    expect(recalc.status).toBe(202);
    const batches = await (await fetch("/api/pricing/recalc/batches")).json();
    expect(batches.data).toHaveLength(2);
    expect(
      batches.data.some(
        (batch: { origin: string; requested_models: string[]; force: boolean }) =>
          batch.origin === "auto" &&
          batch.requested_models.includes(model.model_id) &&
          batch.force === false,
      ),
    ).toBe(true);
    expect(
      batches.data.find(
        (batch: { all_models: boolean; force: boolean }) =>
          batch.all_models === false && batch.force,
      ),
    ).toMatchObject({ status: "queued" });
    restore();
  });
});
