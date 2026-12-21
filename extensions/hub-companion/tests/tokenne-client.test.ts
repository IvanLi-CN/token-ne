import { describe, expect, it } from "vitest";
import { TokenNeClient } from "../src/core/tokenne-client";
import { bodyRecord, jsonResponse, recordingTransport, textResponse } from "./support";

function makeClient(
  handler: Parameters<typeof recordingTransport>[0],
  overrides: { origin?: string; systemKey?: string | null } = {},
) {
  const recording = recordingTransport(handler);
  const client = new TokenNeClient({
    transport: recording.transport,
    origin: () => overrides.origin ?? "https://token.example.com",
    systemApiKey: () => (overrides.systemKey === undefined ? "tn-system-key" : overrides.systemKey),
    delay: async () => {},
  });
  return { client, ...recording };
}

describe("TokenNeClient", () => {
  it("fetches models through the scoped Bearer endpoint with the HUB key only in the body", async () => {
    const { client, requests } = makeClient(() => jsonResponse(200, { data: ["gpt-4o", "claude-3"] }));
    const models = await client.fetchModels({
      baseUrl: "https://hub.linux.do",
      apiKey: "hub-llm-secret",
    });
    expect(models).toEqual(["gpt-4o", "claude-3"]);
    const request = requests[0]!;
    expect(request.url).toBe("https://token.example.com/api/upstreams/models/fetch");
    expect(request.headers.Authorization).toBe("Bearer tn-system-key");
    expect(request.headers["Content-Type"]).toBe("application/json");
    expect(request.url).not.toContain("hub-llm-secret");
    expect(bodyRecord(request)).toEqual({
      base_url: "https://hub.linux.do",
      auth_style: "bearer",
      api_key: "hub-llm-secret",
    });
  });

  it("retries a 502 once and then surfaces the upstream failure", async () => {
    const retried = makeClient((_request, index) =>
      index === 0
        ? jsonResponse(502, { error: { code: "upstream_unreachable", message: "dial failed" } })
        : jsonResponse(200, { data: ["m1"] }),
    );
    await expect(
      retried.client.fetchModels({ baseUrl: "https://hub.linux.do", apiKey: "secret" }),
    ).resolves.toEqual(["m1"]);
    expect(retried.requests).toHaveLength(2);

    const failed = makeClient(() =>
      jsonResponse(502, { error: { code: "upstream_unreachable", message: "dial failed" } }),
    );
    await expect(
      failed.client.fetchModels({ baseUrl: "https://hub.linux.do", apiKey: "secret" }),
    ).rejects.toMatchObject({ kind: "server", status: 502 });
  });

  it("maps 401 and 403 to credential/scope failures without echoing the key", async () => {
    const unauthorized = makeClient(() =>
      jsonResponse(401, { error: { code: "unauthorized", message: "token revoked" } }),
    );
    const failure = await unauthorized.client.fetchModels({
      baseUrl: "https://hub.linux.do",
      apiKey: "hub-llm-secret",
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ source: "tokenne", kind: "auth", status: 401 });
    expect(String((failure as Error).message)).not.toContain("hub-llm-secret");

    const forbidden = makeClient(() => jsonResponse(403, { error: { message: "scope" } }));
    await expect(forbidden.client.listUpstreams()).rejects.toMatchObject({ kind: "forbidden" });
  });

  it("creates an upstream with HUB source metadata and encrypted credential body", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse(201, {
        id: "up-1",
        name: "Fast Relay [HUB abcd1234]",
        base_url: "https://hub.linux.do",
        auth_style: "bearer",
        enabled: true,
        models: [],
      }),
    );
    const created = await client.createUpstream({
      name: "Fast Relay [HUB abcd1234]",
      api_key: "hub-llm-secret",
      models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
      wire_protocol: "openai_responses",
      request_compression_algorithm: "gzip",
      egress_proxy_ids: ["eg-1", "eg-2"],
      egress_selection: "lru",
      image_max_attempts: 3,
      source: {
        type: "hub_companion",
        hub_key_id: "k1",
        hub_key_name: "token-ne/fast-relay-abcd",
        hub_project_id: "p1",
        hub_listing_id: "l1",
        hub_channel_ids: [],
        hub_model_ids: ["gpt-4o"],
        imported: false,
      },
    });
    expect(created.id).toBe("up-1");
    const body = bodyRecord(requests[0]!);
    expect(body).toEqual({
      name: "Fast Relay [HUB abcd1234]",
      kind: "api_key",
      base_url: "https://hub.linux.do",
      auth_style: "bearer",
      api_key: "hub-llm-secret",
      enabled: true,
      models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
      wire_protocol: "openai_responses",
      request_compression_algorithm: "gzip",
      egress_proxy_ids: ["eg-1", "eg-2"],
      egress_selection: "lru",
      image_max_attempts: 3,
      source: {
        type: "hub_companion",
        hub_key_id: "k1",
        hub_key_name: "token-ne/fast-relay-abcd",
        hub_project_id: "p1",
        hub_listing_id: "l1",
        hub_channel_ids: [],
        hub_model_ids: ["gpt-4o"],
        imported: false,
      },
    });
    expect(requests[0]!.url).not.toContain("hub-llm-secret");
  });

  it("sends the upstream tier when the draft provides one", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse(201, {
        id: "up-1",
        name: "relay",
        base_url: "https://hub.linux.do",
        auth_style: "bearer",
        enabled: true,
      }),
    );
    await client.createUpstream({
      name: "relay",
      api_key: "hub-secret",
      enabled: true,
      tier: "blocked",
      models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
      source: {
        type: "hub_companion",
        hub_key_id: "k1",
        hub_key_name: "token-ne/demo",
        hub_project_id: null,
        hub_listing_id: null,
        hub_channel_ids: [],
        hub_model_ids: ["gpt-4o"],
        imported: false,
      },
    });
    expect(bodyRecord(requests[0]!)).toMatchObject({ enabled: true, tier: "blocked" });
  });

  it("maps core_feature_unavailable 409 to a wire-protocol recovery", async () => {
    const { client } = makeClient(() =>
      jsonResponse(409, {
        error: { code: "core_feature_unavailable", message: "a serving core lacks the feature" },
      }),
    );
    const failure = await client
      .createUpstream({
        name: "relay",
        api_key: "hub-secret",
        models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
        wire_protocol: "openai_responses",
        source: {
          type: "hub_companion",
          hub_key_id: "k1",
          hub_key_name: "token-ne/demo",
          hub_project_id: "p1",
          hub_listing_id: null,
          hub_channel_ids: [],
          hub_model_ids: ["gpt-4o"],
          imported: false,
        },
      })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: "validation", status: 409 });
    expect(String((failure as Error).message)).toContain("wire_protocol");
    expect((failure as { recovery: string }).recovery).toContain("protocol_conversion");
  });

  it("queries the upstream list without a source filter for prechecks", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse(200, {
        data: [
          {
            id: "up-1",
            name: "Managed",
            base_url: "https://hub.linux.do",
            auth_style: "bearer",
            enabled: true,
            models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: "standard" }],
            source: { type: "hub_companion", hub_key_id: "k1" },
          },
        ],
      }),
    );
    const upstreams = await client.listUpstreams();
    expect(upstreams[0]?.source?.hub_key_id).toBe("k1");
    expect(upstreams[0]?.models?.[0]?.tier).toBe("standard");
    expect(requests[0]!.url).toBe("https://token.example.com/api/upstreams");
  });

  it("validates a candidate System API Key without using the stored credential", async () => {
    const { client, requests } = makeClient(() => jsonResponse(200, { data: [] }));
    await client.validateSystemKey("candidate-key");
    expect(requests[0]!.url).toBe("https://token.example.com/api/upstreams");
    expect(requests[0]!.headers.Authorization).toBe("Bearer candidate-key");

    const invalid = makeClient(() =>
      jsonResponse(401, { error: { code: "unauthorized", message: "token revoked" } }),
    );
    await expect(invalid.client.validateSystemKey("candidate-key")).rejects.toMatchObject({
      source: "tokenne",
      kind: "auth",
      status: 401,
    });
  });

  it("fails closed on contract violations and missing configuration", async () => {
    const badModels = makeClient(() => jsonResponse(200, { data: [{ id: "wrong" }] }));
    await expect(
      badModels.client.fetchModels({ baseUrl: "https://hub.linux.do", apiKey: "secret" }),
    ).rejects.toMatchObject({ kind: "schema" });

    // A field-level break must name the failing path, not imply a missing envelope.
    const badList = makeClient(() =>
      jsonResponse(200, {
        data: [
          {
            id: "up-1",
            name: "",
            base_url: "https://hub.linux.do",
            auth_style: "bearer",
            enabled: true,
          },
        ],
      }),
    );
    const listFailure = await badList.client.listUpstreams().catch((error: unknown) => error);
    expect(listFailure).toMatchObject({ kind: "schema" });
    expect(String((listFailure as Error).message)).toContain("data.0.name");

    // A 1.x binding shape must fail closed instead of inheriting the upstream tier.
    const badBindings = makeClient(() =>
      jsonResponse(200, {
        data: [
          {
            id: "up-1",
            name: "Managed",
            base_url: "https://hub.linux.do",
            auth_style: "bearer",
            enabled: true,
            models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", enabled: true }],
          },
        ],
      }),
    );
    const bindingFailure = await badBindings.client.listUpstreams().catch((error: unknown) => error);
    expect(bindingFailure).toMatchObject({ kind: "schema" });
    expect(String((bindingFailure as Error).message)).toContain("models.0.tier");

    const badUpstream = makeClient(() =>
      jsonResponse(201, { id: "up-1", base_url: "https://hub.linux.do", auth_style: "bearer", enabled: true }),
    );
    await expect(
      badUpstream.client.createUpstream({
        name: "n",
        api_key: "secret",
        models: [],
        source: {
          type: "hub_companion",
          hub_key_id: "k1",
          hub_key_name: "n",
          hub_project_id: null,
          hub_listing_id: null,
          hub_channel_ids: [],
          hub_model_ids: [],
          imported: true,
        },
      }),
    ).rejects.toMatchObject({ kind: "schema" });

    const noKey = makeClient(() => jsonResponse(200, { data: [] }), { systemKey: null });
    await expect(noKey.client.listUpstreams()).rejects.toMatchObject({ kind: "config" });

    const badOrigin = makeClient(() => jsonResponse(200, { data: [] }), {
      origin: "https://token.example.com/with/path",
    });
    await expect(badOrigin.client.listUpstreams()).rejects.toMatchObject({ kind: "config" });
  });

  it("maps validation errors to their HTTP status", async () => {
    const { client } = makeClient(() =>
      jsonResponse(422, {
        error: {
          code: "validation_failed",
          message: "name already exists",
          details: [{ path: "name", reason: "duplicate" }],
        },
      }),
    );
    await expect(client.listUpstreams()).rejects.toMatchObject({
      kind: "validation",
      status: 422,
    });
  });

  it("archives the linked upstream through the scoped Bearer endpoint", async () => {
    const { client, requests } = makeClient(() => textResponse(204, ""));
    await client.archiveUpstream("up-1");
    const request = requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.url).toBe("https://token.example.com/api/upstreams/up-1/archive");
    expect(request.headers.Authorization).toBe("Bearer tn-system-key");
    // Archive is the reversible counterpart of the key archive; it carries a reason
    // so the token-ne audit trail says who archived the upstream and why.
    expect(bodyRecord(request).reason).toContain("已归档");
  });

  it("reports a missing upstreams:write scope instead of silently leaving the upstream live", async () => {
    const { client } = makeClient(() =>
      jsonResponse(403, {
        error: { code: "forbidden", message: "system API key lacks required scope" },
      }),
    );
    // 403 means the key lacks `upstreams:write`; surfacing it is what lets the panel
    // tell the user the upstream is still live instead of reporting a silent success.
    await expect(client.archiveUpstream("up-1")).rejects.toMatchObject({
      kind: "forbidden",
      status: 403,
    });
  });
});
