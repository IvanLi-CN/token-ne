import { describe, expect, it } from "vitest";
import { Companion, PINNED_PROFILE_NAME } from "../src/core/companion";
import { FlowStore } from "../src/core/flow";
import { HubClient } from "../src/core/hub-client";
import type { HttpRequest, HttpResponse } from "../src/core/ports";
import type { HubListing } from "../src/core/market";
import { upstreamName } from "../src/core/names";
import { TokenNeClient } from "../src/core/tokenne-client";
import { bodyRecord, graphqlRequest, jsonResponse } from "./support";

const NOW = 1_700_000_000_000;
const listing: HubListing = {
  id: "listing-1",
  name: "Fast Relay",
  models: ["gpt-4o"],
  free: true,
  priceSummary: "免费",
  priceValue: 0,
  successRate: 99,
  clientRestrictions: ["Codex"],
  channelIds: ["gid://axonhub/Channel/42"],
};

type HubOp = "listKeys" | "createKey" | "pinProfile" | "archiveKeys" | "listProjects" | "other";
type HubHandler = (variables: Record<string, unknown>, request: HttpRequest) => HttpResponse;

function hubOp(query: string): HubOp {
  if (query.includes("HubCompanionListKeys")) return "listKeys";
  if (query.includes("createAPIKey")) return "createKey";
  if (query.includes("updateAPIKeyProfiles")) return "pinProfile";
  if (query.includes("bulkArchiveAPIKeys")) return "archiveKeys";
  if (query.includes("projects")) return "listProjects";
  return "other";
}

function inputRecord(variables: Record<string, unknown>): Record<string, unknown> {
  const input = variables.input;
  return typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
}

const DEFAULT_HUB: Record<HubOp, HubHandler> = {
  listKeys: () =>
    jsonResponse(200, {
      data: { apiKeys: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } },
    }),
  createKey: (variables) =>
    jsonResponse(200, {
      data: {
        createAPIKey: {
          id: "key-1",
          key: "hub-llm-secret",
          name: String(inputRecord(variables).name ?? "token-ne/created"),
        },
      },
    }),
  pinProfile: () =>
    jsonResponse(200, {
      data: {
        updateAPIKeyProfiles: {
          id: "key-1",
          profiles: {
            activeProfile: PINNED_PROFILE_NAME,
            profiles: [{ name: PINNED_PROFILE_NAME, modelIDs: ["gpt-4o"], channelIDs: [42], channelBindingMode: "manual" }],
          },
        },
      },
    }),
  archiveKeys: () => jsonResponse(200, { data: { bulkArchiveAPIKeys: true } }),
  listProjects: () =>
    jsonResponse(200, { data: { projects: { edges: [{ node: { id: "p1", name: "Project" } }] } } }),
  other: () => jsonResponse(404, { error: "unexpected graphql operation" }),
};

function defaultTokenNe(request: HttpRequest): HttpResponse {
  if (request.url.endsWith("/api/upstreams/models/fetch")) {
    return jsonResponse(200, { data: ["gpt-4o", "claude-3"] });
  }
  if (request.method === "GET" && request.url.includes("/api/upstreams")) {
    return jsonResponse(200, { data: [] });
  }
  if (request.method === "POST" && request.url.endsWith("/api/upstreams")) {
    const body = bodyRecord(request);
    return jsonResponse(201, {
      id: "upstream-1",
      name: body.name,
      base_url: body.base_url,
      auth_style: "bearer",
      enabled: true,
      models: [],
      source: body.source,
    });
  }
  return jsonResponse(404, { error: { message: "unexpected token-ne request" } });
}

function setup(options: {
  hub?: Partial<Record<HubOp, HubHandler>>;
  tokenne?: (request: HttpRequest) => HttpResponse;
  writeAllowed?: boolean;
  systemKey?: string | null;
}) {
  const hubRequests: HttpRequest[] = [];
  const tokenNeRequests: HttpRequest[] = [];
  const order: string[] = [];
  const hub = new HubClient({
    transport: async (request) => {
      hubRequests.push(request);
      const { query, variables } = graphqlRequest(request);
      const op = hubOp(query);
      order.push(`hub:${op}`);
      const handler = options.hub?.[op] ?? DEFAULT_HUB[op];
      return handler(variables, request);
    },
    readSession: () => ({ token: "page-jwt", expiresAt: NOW + 3_600_000 }),
    now: () => NOW,
    delay: async () => {},
  });
  const tokenne = new TokenNeClient({
    transport: async (request) => {
      tokenNeRequests.push(request);
      order.push(`tn:${request.method} ${new URL(request.url).pathname}`);
      return (options.tokenne ?? defaultTokenNe)(request);
    },
    origin: () => "https://token.example.com",
    systemApiKey: () => (options.systemKey === undefined ? "tn-system-key" : options.systemKey),
    delay: async () => {},
  });
  const store = new FlowStore();
  const companion = new Companion({
    hub,
    tokenne,
    store,
    writeAllowed: () => options.writeAllowed ?? true,
  });
  return { companion, store, hub, tokenne, hubRequests, tokenNeRequests, order };
}

async function runCreateToModels(companion: Companion): Promise<void> {
  companion.selectListing(listing, "p1", ["gpt-4o"]);
  await companion.createKeyAndPin();
}

describe("Companion create flow", () => {
  it("creates, pins, discovers models and writes a Managed upstream in order", async () => {
    const { companion, store, tokenNeRequests, hubRequests, order } = setup({});
    await runCreateToModels(companion);
    expect(store.getState()?.stage).toBe("profile_pinned");
    companion.selectModels([{ upstreamModelId: "gpt-4o", modelId: "gpt-4o" }]);
    await companion.createUpstream();

    const state = store.getState();
    expect(state?.stage).toBe("upstream_created");
    expect(JSON.stringify(state)).not.toContain("hub-llm-secret");
    expect(order).toEqual([
      "hub:listKeys",
      "hub:createKey",
      "hub:pinProfile",
      "tn:POST /api/upstreams/models/fetch",
      "tn:GET /api/upstreams",
      "tn:POST /api/upstreams",
    ]);

    const pinRequest = hubRequests.find(
      (request) => graphqlRequest(request).query.includes("HubCompanionPinProfile"),
    );
    expect(graphqlRequest(pinRequest!).variables.input).toEqual({
      activeProfile: PINNED_PROFILE_NAME,
      profiles: [{ name: PINNED_PROFILE_NAME, modelIDs: ["gpt-4o"], channelIDs: [42], channelBindingMode: "manual" }],
    });

    const create = tokenNeRequests.find(
      (request) => request.method === "POST" && request.url.endsWith("/api/upstreams"),
    );
    const body = bodyRecord(create!);
    expect(body).toMatchObject({
      name: upstreamName("Fast Relay"),
      base_url: "https://hub.linux.do",
      auth_style: "bearer",
      api_key: "hub-llm-secret",
      models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
      source: {
        type: "hub_companion",
        hub_key_id: "key-1",
        hub_key_name: "token-ne/Fast Relay",
        hub_project_id: "p1",
        hub_listing_id: "listing-1",
        hub_channel_ids: ["gid://axonhub/Channel/42"],
        hub_model_ids: ["gpt-4o"],
        imported: false,
      },
    });
  });

  it("pins the listing channel IDs so the Key is not usable on other channels", async () => {
    const { companion, hubRequests } = setup({});
    companion.selectListing(
      { ...listing, channelIds: ["gid://axonhub/Channel/42", " gid://axonhub/Channel/42 ", ""] },
      "p1",
      ["gpt-4o"],
    );
    await companion.createKeyAndPin();
    const pin = hubRequests.find((request) =>
      graphqlRequest(request).query.includes("HubCompanionPinProfile"),
    );
    // Duplicates and blanks are dropped; the surviving channel is sent as a number.
    expect(graphqlRequest(pin!).variables.input).toMatchObject({
      profiles: [{ name: PINNED_PROFILE_NAME, channelIDs: [42] }],
    });
  });

  it("keeps a model-only pin when the listing exposes no channel ID", async () => {
    const { companion, hubRequests } = setup({});
    companion.selectListing({ ...listing, channelIds: null }, "p1", ["gpt-4o"]);
    await companion.createKeyAndPin();
    const pin = hubRequests.find((request) =>
      graphqlRequest(request).query.includes("HubCompanionPinProfile"),
    );
    expect(graphqlRequest(pin!).variables.input).toMatchObject({
      profiles: [{ name: PINNED_PROFILE_NAME, modelIDs: ["gpt-4o"] }],
    });
  });

  it("archives the Key when HUB does not echo back the pinned channel", async () => {
    const { companion, store, order } = setup({
      hub: {
        pinProfile: () =>
          jsonResponse(200, {
            data: {
              updateAPIKeyProfiles: {
                id: "key-1",
                profiles: {
                  activeProfile: PINNED_PROFILE_NAME,
                  profiles: [{ name: PINNED_PROFILE_NAME, modelIDs: ["gpt-4o"] }],
                },
              },
            },
          }),
      },
    });
    companion.selectListing(listing, "p1", ["gpt-4o"]);
    await expect(companion.createKeyAndPin()).rejects.toMatchObject({ kind: "schema" });
    expect(store.getState()?.stage).toBe("archived");
    expect(order).toEqual(["hub:listKeys", "hub:createKey", "hub:pinProfile", "hub:archiveKeys"]);
    expect(JSON.stringify(store.getState())).not.toContain("hub-llm-secret");
  });

  it("creates an upstream from the web handoff draft with edited fields", async () => {
    const { companion, store, tokenNeRequests } = setup({});
    await runCreateToModels(companion);
    await companion.createUpstreamFromDraft({
      name: "Edited relay",
      base_url: "https://hub.linux.do",
      enabled: false,
      models: [{ upstreamModelId: "gpt-4o", modelId: "gpt-4o" }],
      egress_proxy_ids: ["eg-1"],
      egress_selection: "lru",
      connect_timeout_ms: 1200,
      first_byte_timeout_ms: 3000,
      idle_timeout_ms: 4000,
      image_max_attempts: 3,
    });
    expect(store.getState()?.stage).toBe("upstream_created");
    const create = tokenNeRequests.find(
      (request) => request.method === "POST" && request.url.endsWith("/api/upstreams"),
    );
    expect(bodyRecord(create!)).toMatchObject({
      name: "Edited relay",
      base_url: "https://hub.linux.do",
      enabled: false,
      egress_proxy_ids: ["eg-1"],
      egress_selection: "lru",
      connect_timeout_ms: 1200,
      first_byte_timeout_ms: 3000,
      idle_timeout_ms: 4000,
      image_max_attempts: 3,
      source: { type: "hub_companion", hub_key_id: "key-1" },
    });
    expect(bodyRecord(create!)).not.toHaveProperty("egress_proxy_id");
    // No draft tier: the field is omitted so the server keeps deriving it from enabled.
    expect(bodyRecord(create!)).not.toHaveProperty("tier");
  });

  it("rejects an empty handoff binding list before calling token-ne", async () => {
    const { companion, tokenNeRequests } = setup({});
    await runCreateToModels(companion);
    await expect(
      companion.createUpstreamFromDraft({
        name: "Edited relay",
        base_url: "https://hub.linux.do",
        enabled: true,
        models: [],
      }),
    ).rejects.toMatchObject({ kind: "validation", message: "至少选择一个模型绑定。" });
    expect(
      tokenNeRequests.some(
        (request) => request.method === "POST" && request.url.endsWith("/api/upstreams"),
      ),
    ).toBe(false);
  });

  it("forwards the upstream tier from the handoff draft", async () => {
    const { companion, tokenNeRequests } = setup({});
    await runCreateToModels(companion);
    await companion.createUpstreamFromDraft({
      name: "Blocked relay",
      base_url: "https://hub.linux.do",
      enabled: true,
      tier: "blocked",
      models: [{ upstreamModelId: "gpt-4o", modelId: "gpt-4o", tier: null }],
    });
    const create = tokenNeRequests.find(
      (request) => request.method === "POST" && request.url.endsWith("/api/upstreams"),
    );
    expect(bodyRecord(create!)).toMatchObject({ enabled: true, tier: "blocked" });
  });

  it("rejects and archives a key whose returned name does not match the request", async () => {
    const { companion, store, order } = setup({
      hub: {
        createKey: () =>
          jsonResponse(200, {
            data: { createAPIKey: { id: "key-1", key: "hub-llm-secret", name: "renamed-by-hub" } },
          }),
      },
    });
    companion.selectListing(listing, "p1", ["gpt-4o"]);
    await expect(companion.createKeyAndPin()).rejects.toMatchObject({ kind: "schema" });
    expect(store.getState()?.stage).toBe("archived");
    expect(order).toEqual(["hub:listKeys", "hub:createKey", "hub:archiveKeys"]);
    expect(JSON.stringify(store.getState())).not.toContain("hub-llm-secret");
  });

  it("archives the new key when the profile pin is not confirmed", async () => {
    const { companion, store, order } = setup({
      hub: {
        pinProfile: () =>
          jsonResponse(200, {
            data: {
              updateAPIKeyProfiles: {
                id: "key-1",
                profiles: { activeProfile: PINNED_PROFILE_NAME, profiles: [{ name: PINNED_PROFILE_NAME, modelIDs: [] }] },
              },
            },
          }),
      },
    });
    companion.selectListing(listing, "p1", ["gpt-4o"]);
    await expect(companion.createKeyAndPin()).rejects.toMatchObject({ kind: "schema" });
    expect(store.getState()?.stage).toBe("archived");
    expect(order).toEqual(["hub:listKeys", "hub:createKey", "hub:pinProfile", "hub:archiveKeys"]);
    expect(JSON.stringify(store.getState())).not.toContain("hub-llm-secret");
  });

  it("reports needs_cleanup when archiving after a pin failure also fails", async () => {
    const { companion, store } = setup({
      hub: {
        pinProfile: () => jsonResponse(200, { data: { updateAPIKeyProfiles: null } }),
        archiveKeys: () => jsonResponse(200, { data: { bulkArchiveAPIKeys: false } }),
      },
    });
    companion.selectListing(listing, "p1", ["gpt-4o"]);
    await expect(companion.createKeyAndPin()).rejects.toBeInstanceOf(Error);
    const state = store.getState();
    expect(state?.stage).toBe("needs_cleanup");
    if (state?.stage !== "needs_cleanup") throw new Error("expected needs_cleanup");
    expect(state.keyId).toBe("key-1");
    expect(state.keyName).toBe("token-ne/Fast Relay");
  });

  it("retains plaintext and the key id across model discovery failure, then retries", async () => {
    let modelCalls = 0;
    const { companion, store } = setup({
      tokenne: (request) => {
        if (request.url.endsWith("/api/upstreams/models/fetch")) {
          modelCalls += 1;
          if (modelCalls <= 2) {
            return jsonResponse(502, { error: { code: "upstream_unreachable", message: "dial failed" } });
          }
          return jsonResponse(200, { data: ["gpt-4o", "claude-3"] });
        }
        return defaultTokenNe(request);
      },
    });
    companion.selectListing(listing, "p1", ["gpt-4o"]);
    await expect(companion.createKeyAndPin()).rejects.toMatchObject({ kind: "server" });
    const failed = store.getState();
    if (failed?.stage !== "failed") throw new Error("expected failed");
    expect(failed.canRetry).toBe("models");
    expect(failed.retained.key?.plaintext).toBe("hub-llm-secret");
    expect(failed.retained.key?.id).toBe("key-1");

    await companion.retryModels();
    expect(store.getState()?.stage).toBe("profile_pinned");
  });

  it("blocks writes when the HUB compatibility gate is closed", async () => {
    const { companion, store, hubRequests } = setup({ writeAllowed: false });
    companion.selectListing(listing, "p1", ["gpt-4o"]);
    await expect(companion.createKeyAndPin()).rejects.toMatchObject({ kind: "version" });
    expect(hubRequests).toHaveLength(0);
    expect(store.getState()?.stage).toBe("selected");
  });

  it("archives a script-created key on abandon", async () => {
    const { companion, store, order } = setup({
      tokenne: () => jsonResponse(200, { data: [] }),
    });
    companion.selectListing(listing, "p1", ["gpt-4o"]);
    await expect(companion.createKeyAndPin()).rejects.toMatchObject({ kind: "validation" });
    await companion.abandon();
    expect(store.getState()?.stage).toBe("archived");
    expect(order).toContain("hub:archiveKeys");
  });
});

describe("Companion create retry safety", () => {
  function keyListHandler(keys: Array<{ id: string; name: string }>): HubHandler {
    return () =>
      jsonResponse(200, {
        data: {
          apiKeys: {
            edges: keys.map((key) => ({ node: key })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      });
  }

  it("reuses the planned name after a network failure instead of creating a second key", async () => {
    const keys: Array<{ id: string; name: string }> = [];
    let createCalls = 0;
    const { companion, store, hubRequests } = setup({
      hub: {
        listKeys: keyListHandler(keys),
        createKey: (variables) => {
          createCalls += 1;
          if (createCalls === 1) throw new Error("socket closed");
          return jsonResponse(200, {
            data: {
              createAPIKey: {
                id: "key-1",
                key: "hub-llm-secret",
                name: String(inputRecord(variables).name),
              },
            },
          });
        },
      },
    });
    companion.selectListing(listing, "p1", ["gpt-4o"]);
    await expect(companion.createKeyAndPin()).rejects.toMatchObject({ kind: "network" });
    expect(store.getState()?.stage).toBe("failed");

    await companion.retryCreate();
    await companion.createKeyAndPin();
    expect(store.getState()?.stage).toBe("profile_pinned");
    const createRequests = hubRequests.filter((request) =>
      graphqlRequest(request).query.includes("createAPIKey"),
    );
    expect(createRequests).toHaveLength(2);
    const names = createRequests.map((request) =>
      String(inputRecord(graphqlRequest(request).variables).name),
    );
    expect(names[0]).toBe(names[1]);
    expect(names[0]).toBe("token-ne/Fast Relay");
  });

  it("refuses to create again when the planned name already exists after an uncertain create", async () => {
    const keys: Array<{ id: string; name: string }> = [];
    let createCalls = 0;
    const { companion, store, hubRequests } = setup({
      hub: {
        listKeys: keyListHandler(keys),
        createKey: () => {
          createCalls += 1;
          throw new Error("socket closed");
        },
      },
    });
    companion.selectListing(listing, "p1", ["gpt-4o"]);
    await expect(companion.createKeyAndPin()).rejects.toMatchObject({ kind: "network" });
    keys.push({ id: "orphan-1", name: "token-ne/Fast Relay" });

    await companion.retryCreate();
    await expect(companion.createKeyAndPin()).rejects.toMatchObject({ kind: "conflict" });
    expect(createCalls).toBe(1);
    expect(store.getState()?.stage).toBe("failed");
    expect(
      hubRequests.filter((request) => graphqlRequest(request).query.includes("createAPIKey")),
    ).toHaveLength(1);
  });

  it("rejects a second create while the first is in flight", async () => {
    let createCalls = 0;
    const { companion } = setup({
      hub: {
        createKey: (variables) => {
          createCalls += 1;
          return jsonResponse(200, {
            data: {
              createAPIKey: {
                id: "key-1",
                key: "hub-llm-secret",
                name: String(inputRecord(variables).name ?? "token-ne/created"),
              },
            },
          });
        },
      },
    });
    companion.selectListing(listing, "p1", ["gpt-4o"]);
    const first = companion.createKeyAndPin();
    await expect(companion.createKeyAndPin()).rejects.toMatchObject({ kind: "conflict" });
    await first;
    expect(createCalls).toBe(1);
  });
});

describe("Companion import flow", () => {
  it("never creates or pins a HUB key and marks the upstream as imported", async () => {
    const { companion, store, hubRequests, tokenNeRequests } = setup({});
    await companion.importKey({
      keyId: "existing-1",
      keyName: "existing-key",
      projectId: "p1",
      plaintext: "imported-secret",
      listing: null,
    });
    expect(store.getState()?.stage).toBe("key_imported");
    expect(hubRequests).toHaveLength(0);

    companion.selectModels([{ upstreamModelId: "gpt-4o", modelId: "gpt-4o" }]);
    await companion.createUpstream();
    expect(store.getState()?.stage).toBe("upstream_created");
    const create = tokenNeRequests.find(
      (request) => request.method === "POST" && request.url.endsWith("/api/upstreams"),
    );
    const body = bodyRecord(create!);
    expect(body).toMatchObject({
      name: upstreamName("existing-key"),
      api_key: "imported-secret",
      source: {
        type: "hub_companion",
        hub_key_id: "existing-1",
        hub_key_name: "existing-key",
        hub_model_ids: ["gpt-4o"],
        imported: true,
      },
    });
    expect(JSON.stringify(store.getState())).not.toContain("imported-secret");
  });

  it("drops an imported key on abandon without archiving it", async () => {
    const { companion, store, hubRequests } = setup({
      tokenne: () => jsonResponse(401, { error: { message: "key rejected" } }),
    });
    await expect(
      companion.importKey({
        keyId: "existing-1",
        keyName: "existing-key",
        projectId: "p1",
        plaintext: "imported-secret",
        listing: null,
      }),
    ).rejects.toMatchObject({ kind: "auth" });
    expect(store.getState()?.stage).toBe("failed");
    await companion.abandon();
    expect(store.getState()).toBeNull();
    expect(hubRequests).toHaveLength(0);
  });

  it("refuses to import over a pending cleanup", async () => {
    const { companion, store } = setup({
      hub: {
        pinProfile: () => jsonResponse(500, { error: "pin failed" }),
        archiveKeys: () => jsonResponse(500, { error: "archive failed" }),
      },
    });
    companion.selectListing(listing, "p1", ["gpt-4o"]);
    await expect(companion.createKeyAndPin()).rejects.toBeInstanceOf(Error);
    expect(store.getState()?.stage).toBe("needs_cleanup");
    await expect(
      companion.importKey({
        keyId: "existing-1",
        keyName: "existing-key",
        projectId: "p1",
        plaintext: "imported-secret",
        listing: null,
      }),
    ).rejects.toMatchObject({ kind: "validation" });
    expect(store.getState()?.stage).toBe("needs_cleanup");
  });
});

describe("Companion upstream idempotency", () => {
  it("adopts only the same-name upstream for the same HUB LLM Key", async () => {
    const name = upstreamName("Fast Relay");
    const existing = {
      id: "upstream-existing",
      name,
      base_url: "https://hub.linux.do",
      auth_style: "bearer",
      enabled: true,
      source: { type: "hub_companion", hub_key_id: "key-1" },
    };
    const { companion, store, order } = setup({
      tokenne: (request) => {
        if (request.method === "GET" && request.url.includes("/api/upstreams")) {
          return jsonResponse(200, { data: [existing] });
        }
        return defaultTokenNe(request);
      },
    });
    await runCreateToModels(companion);
    companion.selectModels([{ upstreamModelId: "gpt-4o", modelId: "gpt-4o" }]);
    await companion.createUpstream();
    const state = store.getState();
    expect(state?.stage).toBe("upstream_created");
    if (state?.stage !== "upstream_created") throw new Error("expected upstream_created");
    expect(state.adopted).toBe(true);
    expect(state.upstreamId).toBe("upstream-existing");
    expect(order.filter((entry) => entry === "tn:POST /api/upstreams")).toHaveLength(0);
  });

  it("adopts an upstream linked by HUB Key ID even when the draft name changed", async () => {
    const existing = {
      id: "upstream-linked",
      name: "Renamed relay",
      base_url: "https://hub.linux.do",
      auth_style: "bearer",
      enabled: true,
      source: { type: "hub_companion", hub_key_id: "key-1" },
    };
    const { companion, store, tokenNeRequests } = setup({
      tokenne: (request) => {
        if (request.method === "GET" && request.url.includes("/api/upstreams")) {
          return jsonResponse(200, { data: [existing] });
        }
        return defaultTokenNe(request);
      },
    });
    await runCreateToModels(companion);
    companion.selectModels([{ upstreamModelId: "gpt-4o", modelId: "gpt-4o" }]);
    await companion.createUpstream();
    const state = store.getState();
    expect(state?.stage).toBe("upstream_created");
    if (state?.stage !== "upstream_created") throw new Error("expected upstream_created");
    expect(state.adopted).toBe(true);
    expect(state.upstreamId).toBe("upstream-linked");
    expect(tokenNeRequests.filter((request) => request.method === "POST" && request.url.endsWith("/api/upstreams"))).toHaveLength(0);
  });

  it("takes the next sequence when the name belongs to a different HUB LLM Key", async () => {
    const name = upstreamName("Fast Relay");
    const { companion, store, tokenNeRequests } = setup({
      tokenne: (request) => {
        if (request.method === "GET" && request.url.includes("/api/upstreams")) {
          return jsonResponse(200, {
            data: [
              {
                id: "other-upstream",
                name,
                base_url: "https://hub.linux.do",
                auth_style: "bearer",
                enabled: true,
                source: { type: "hub_companion", hub_key_id: "other-key" },
              },
            ],
          });
        }
        return defaultTokenNe(request);
      },
    });
    await runCreateToModels(companion);
    companion.selectModels([{ upstreamModelId: "gpt-4o", modelId: "gpt-4o" }]);
    await companion.createUpstream();
    const state = store.getState();
    expect(state?.stage).toBe("upstream_created");
    if (state?.stage !== "upstream_created") throw new Error("expected upstream_created");
    // The other key's upstream keeps its name; this create takes `_1` instead of
    // stopping, because the name alone is not proof of ownership.
    expect(state.upstreamName).toBe(`${name}_1`);
    const created = tokenNeRequests.find(
      (request) => request.method === "POST" && request.url.endsWith("/api/upstreams"),
    );
    expect(bodyRecord(created!).name).toBe(`${name}_1`);
  });

  it("advances the sequence when an archived upstream still reserves the name", async () => {
    let attempts = 0;
    const { companion, store, tokenNeRequests } = setup({
      tokenne: (request) => {
        if (request.method === "GET" && request.url.includes("/api/upstreams")) {
          return jsonResponse(200, { data: [] });
        }
        if (request.method === "POST" && request.url.endsWith("/api/upstreams")) {
          attempts += 1;
          if (attempts === 1) {
            // An archived row keeps its name reserved but is invisible to the live
            // list, so only the server can report the collision.
            return jsonResponse(422, {
              error: {
                code: "upstream_name_taken",
                message: "an upstream already uses that name",
                details: [{ path: "name", reason: "must be unique" }],
              },
            });
          }
        }
        return defaultTokenNe(request);
      },
    });
    await runCreateToModels(companion);
    companion.selectModels([{ upstreamModelId: "gpt-4o", modelId: "gpt-4o" }]);
    await companion.createUpstream();
    const names = tokenNeRequests
      .filter((request) => request.method === "POST" && request.url.endsWith("/api/upstreams"))
      .map((request) => bodyRecord(request).name);
    expect(names).toEqual(["Fast Relay", "Fast Relay_1"]);
    const state = store.getState();
    expect(state?.stage).toBe("upstream_created");
  });

  it("does not retry an unrelated validation failure", async () => {
    const { companion, store, tokenNeRequests } = setup({
      tokenne: (request) => {
        if (request.method === "GET" && request.url.includes("/api/upstreams")) {
          return jsonResponse(200, { data: [] });
        }
        if (request.method === "POST" && request.url.endsWith("/api/upstreams")) {
          // A model binding error must surface at once: only a name collision may
          // advance the sequence, or a broken draft would retry six times.
          return jsonResponse(422, {
            error: {
              code: "validation_failed",
              message: "invalid resource reference",
              details: [{ path: "models", reason: "unknown model" }],
            },
          });
        }
        return defaultTokenNe(request);
      },
    });
    await runCreateToModels(companion);
    companion.selectModels([{ upstreamModelId: "gpt-4o", modelId: "gpt-4o" }]);
    await expect(companion.createUpstream()).rejects.toMatchObject({ kind: "validation" });
    expect(
      tokenNeRequests.filter(
        (request) => request.method === "POST" && request.url.endsWith("/api/upstreams"),
      ),
    ).toHaveLength(1);
    expect(store.getState()?.stage).toBe("failed");
  });
});
