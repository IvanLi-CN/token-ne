import { describe, expect, it } from "vitest";
import { HubClient, localChannelId } from "../src/core/hub-client";
import { graphqlRequest, jsonResponse, recordingTransport, textResponse } from "./support";

const NOW = 1_700_000_000_000;

function makeHub(
  handler: Parameters<typeof recordingTransport>[0],
  overrides: {
    session?: { token: string; expiresAt: number | null } | null;
    projectId?: string | null;
    now?: () => number;
  } = {},
) {
  const recording = recordingTransport(handler);
  const hub = new HubClient({
    transport: recording.transport,
    readSession: () =>
      overrides.session === undefined
        ? { token: "page-jwt-token", expiresAt: NOW + 3_600_000 }
        : overrides.session,
    readProjectId: () => overrides.projectId ?? null,
    now: overrides.now ?? (() => NOW),
    delay: async () => {},
  });
  return { hub, ...recording };
}

describe("HubClient marketplace", () => {
  it("sends the session token as a Bearer header and never in the URL", async () => {
    const { hub, requests } = makeHub(() =>
      jsonResponse(200, { data: [{ id: "l1", name: "One" }] }),
    );
    const page = await hub.market({ search: "relay", page: 2 });
    expect(page.listings[0]?.id).toBe("l1");
    const request = requests[0]!;
    expect(request.url).toBe(
      "https://hub.linux.do/admin/marketplace/channels?search=relay&page=2",
    );
    expect(request.url).not.toContain("page-jwt-token");
    expect(request.headers.Authorization).toBe("Bearer page-jwt-token");
  });

  it("sends the selected HUB project header", async () => {
    const { hub, requests } = makeHub(
      () => jsonResponse(200, { data: [{ id: "l1", name: "One" }] }),
      { projectId: "project-1" },
    );
    await hub.market({ search: "", page: 1 });
    expect(requests[0]!.headers["X-Project-ID"]).toBe("project-1");
  });

  it("does not reuse a cached market page across HUB projects", async () => {
    let project = "project-a";
    const recording = recordingTransport(() =>
      jsonResponse(200, [{ id: "l1", name: "One" }]),
    );
    const hub = new HubClient({
      transport: recording.transport,
      readSession: () => ({ token: "page-jwt-token", expiresAt: NOW + 3_600_000 }),
      readProjectId: () => project,
      now: () => NOW,
      delay: async () => {},
    });
    await hub.market({ search: "", page: 1 });
    project = "project-b";
    await hub.market({ search: "", page: 1 });
    expect(recording.requests).toHaveLength(2);
    expect(recording.requests[1]?.headers["X-Project-ID"]).toBe("project-b");
  });

  it("caches pages briefly and bypasses the cache on force refresh", async () => {
    let now = NOW;
    const { hub, requests } = makeHub(() => jsonResponse(200, [{ id: "l1", name: "One" }]), {
      now: () => now,
    });
    await hub.market({ search: "", page: 1 });
    await hub.market({ search: "", page: 1 });
    expect(requests).toHaveLength(1);
    now += 60_000;
    await hub.market({ search: "", page: 1 });
    expect(requests).toHaveLength(2);
    await hub.market({ search: "", page: 1 }, { force: true });
    expect(requests).toHaveLength(3);
  });

  it("fails closed when the session is missing or expired", async () => {
    const missing = makeHub(() => jsonResponse(200, []), { session: null });
    await expect(missing.hub.market({ search: "", page: 1 })).rejects.toMatchObject({
      kind: "auth",
    });
    expect(missing.requests).toHaveLength(0);

    const expired = makeHub(() => jsonResponse(200, []), {
      session: { token: "expired", expiresAt: NOW - 1 },
    });
    await expect(expired.hub.market({ search: "", page: 1 })).rejects.toMatchObject({
      kind: "auth",
    });
  });

  it("maps 401 to an auth error and retries transient network failures once", async () => {
    const unauthorized = makeHub(() => jsonResponse(401, { error: "nope" }));
    await expect(unauthorized.hub.market({ search: "", page: 1 })).rejects.toMatchObject({
      kind: "auth",
      status: 401,
    });

    const transient = makeHub((_request, index) => {
      if (index === 0) throw new Error("socket closed");
      return jsonResponse(200, [{ id: "l1", name: "One" }]);
    });
    const page = await transient.hub.market({ search: "", page: 1 });
    expect(page.listings).toHaveLength(1);
    expect(transient.requests).toHaveLength(2);
  });
});

describe("HubClient health", () => {
  it("reads the HUB version from JSON, nested data, or a plain-text body", async () => {
    const json = makeHub(() => jsonResponse(200, { version: "v0.9.32" }));
    await expect(json.hub.health()).resolves.toBe("v0.9.32");
    expect(json.requests[0]?.url).toBe("https://hub.linux.do/health");
    expect(json.requests[0]?.headers.Authorization).toBeUndefined();
    expect(json.requests[0]?.credentials).toBe("same-origin");

    const nested = makeHub(() => jsonResponse(200, { data: { version: "0.9.32" } }));
    await expect(nested.hub.health()).resolves.toBe("0.9.32");

    const plain = makeHub(() => textResponse(200, "v0.9.32"));
    await expect(plain.hub.health()).resolves.toBe("v0.9.32");

    const garbage = makeHub(() => textResponse(200, "<html>ok</html>"));
    await expect(garbage.hub.health()).rejects.toMatchObject({ kind: "schema" });
  });
});

describe("HubClient GraphQL writes", () => {
  it("creates a key with the pinned input and validates id/key/name", async () => {
    const { hub, requests } = makeHub((request) => {
      const { query } = graphqlRequest(request);
      if (query.includes("createAPIKey")) {
        return jsonResponse(200, {
          data: { createAPIKey: { id: "k1", key: "hub-plaintext", name: "token-ne/one-abcd" } },
        });
      }
      return jsonResponse(200, {});
    });
    const created = await hub.createKey({ name: "token-ne/one-abcd", projectId: "p1" });
    expect(created).toEqual({
      id: "k1",
      name: "token-ne/one-abcd",
      plaintext: "hub-plaintext",
      status: null,
    });
    const variables = graphqlRequest(requests[0]!).variables;
    expect(variables.input).toEqual({ name: "token-ne/one-abcd", projectID: "p1" });
  });

  it("rejects a create response without the plaintext key", async () => {
    const { hub } = makeHub(() =>
      jsonResponse(200, { data: { createAPIKey: { id: "k1", name: "token-ne/one", key: "" } } }),
    );
    await expect(
      hub.createKey({ name: "token-ne/one", projectId: "p1" }),
    ).rejects.toMatchObject({ kind: "schema" });
  });

  it("verifies that the pinned profile was activated with the requested models", async () => {
    const { hub } = makeHub(() =>
      jsonResponse(200, {
        data: {
          updateAPIKeyProfiles: {
            id: "k1",
            profiles: {
              activeProfile: "hub-companion",
              profiles: [{ name: "hub-companion", modelIDs: ["gpt-4o"] }],
            },
          },
        },
      }),
    );
    const profile = await hub.pinProfile({
      keyId: "k1",
      profileName: "hub-companion",
      modelIds: ["gpt-4o"],
    });
    expect(profile.activeProfile).toBe("hub-companion");

    const mismatched = makeHub(() =>
      jsonResponse(200, {
        data: {
          updateAPIKeyProfiles: {
            id: "k1",
            profiles: { activeProfile: "hub-companion", profiles: [{ name: "hub-companion", modelIDs: [] }] },
          },
        },
      }),
    );
    await expect(
      mismatched.hub.pinProfile({ keyId: "k1", profileName: "hub-companion", modelIds: ["gpt-4o"] }),
    ).rejects.toMatchObject({ kind: "schema" });
  });

  it("maps HUB global channel IDs onto the [Int!] channelIDs input", () => {
    // HUB hands out `gid://axonhub/Channel/N`; APIKeyProfileInput.channelIDs is [Int!].
    expect(localChannelId("gid://axonhub/Channel/25999")).toBe(25999);
    expect(localChannelId("  42 ")).toBe(42);
    expect(localChannelId("gid://axonhub/User/7")).toBeNull();
    expect(localChannelId("Channel/7")).toBeNull();
    expect(localChannelId("")).toBeNull();
  });

  it("sends local channel IDs with manual binding mode", async () => {
    const { hub, requests } = makeHub(() =>
      jsonResponse(200, {
        data: {
          updateAPIKeyProfiles: {
            id: "k1",
            profiles: {
              activeProfile: "hub-companion",
              profiles: [
                { name: "hub-companion", modelIDs: ["gpt-4o"], channelIDs: [25999], channelBindingMode: "manual" },
              ],
            },
          },
        },
      }),
    );
    await hub.pinProfile({
      keyId: "k1",
      profileName: "hub-companion",
      modelIds: ["gpt-4o"],
      channelIds: ["gid://axonhub/Channel/25999"],
    });
    const variables = graphqlRequest(requests[0]!).variables as {
      input: { profiles: Array<Record<string, unknown>> };
    };
    expect(variables.input.profiles[0]).toMatchObject({
      channelIDs: [25999],
      channelBindingMode: "manual",
    });
  });

  it("refuses to pin a listing whose channel ID is not numeric", async () => {
    const { hub, requests } = makeHub(() =>
      jsonResponse(200, {
        data: {
          updateAPIKeyProfiles: {
            id: "k1",
            profiles: { activeProfile: "hub-companion", profiles: [{ name: "hub-companion", modelIDs: ["gpt-4o"] }] },
          },
        },
      }),
    );
    await expect(
      hub.pinProfile({ keyId: "k1", profileName: "hub-companion", modelIds: ["gpt-4o"], channelIds: ["c-9"] }),
    ).rejects.toMatchObject({ kind: "schema" });
    // Pinning only the models would silently widen the Key to every channel.
    expect(requests).toHaveLength(0);
  });

  it("disables a key through updateAPIKeyStatus", async () => {
    const { hub, requests } = makeHub(() =>
      jsonResponse(200, { data: { updateAPIKeyStatus: { id: "k1", status: "disabled" } } }),
    );
    const result = await hub.updateStatus("k1", "disabled");
    expect(result).toEqual({ id: "k1", status: "disabled" });
    expect(graphqlRequest(requests[0]!).variables).toEqual({ id: "k1", status: "disabled" });
  });

  it("rejects an archive array containing false results", async () => {
    const { hub } = makeHub(() =>
      jsonResponse(200, { data: { bulkArchiveAPIKeys: [false] } }),
    );
    await expect(hub.archiveKeys(["k1"])).rejects.toMatchObject({ kind: "schema" });
  });

  it("treats an unconfirmed archive as failure", async () => {
    const { hub } = makeHub(() => jsonResponse(200, { data: { bulkArchiveAPIKeys: false } }));
    await expect(hub.archiveKeys(["k1"])).rejects.toMatchObject({ kind: "schema" });
  });

  it("maps unknown GraphQL fields to a version error", async () => {
    const { hub } = makeHub(() =>
      jsonResponse(200, {
        errors: [{ message: 'Cannot query field "createdAt" on type "APIKey".' }],
      }),
    );
    await expect(hub.listKeys()).rejects.toMatchObject({ kind: "version" });
  });

  it("paginates the Key list and accepts both edges and nodes shapes", async () => {
    const { hub, requests } = makeHub((request) => {
      const variables = graphqlRequest(request).variables;
      if (variables.after === null) {
        return jsonResponse(200, {
          data: {
            apiKeys: {
              edges: [{ node: { id: "k1", name: "token-ne/a", projectID: "p1", status: "enabled" } }],
              pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
            },
          },
        });
      }
      return jsonResponse(200, {
        data: {
          apiKeys: {
            nodes: [{ id: "k2", name: "imported" }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      });
    });
    const keys = await hub.listKeys();
    expect(keys.map((key) => key.id)).toEqual(["k1", "k2"]);
    expect(keys[0]?.projectId).toBe("p1");
    expect(requests).toHaveLength(2);
  });
});
