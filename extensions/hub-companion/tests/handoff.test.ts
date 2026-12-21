import { describe, expect, it, vi } from "vitest";
import type { Companion } from "../src/core/companion";
import type { FlowState } from "../src/core/flow";
import { upstreamName } from "../src/core/names";
import { HubHandoff } from "../src/userscript/hub-handoff";

const listing = {
  id: "listing-1",
  name: "Fast Relay",
  models: ["gpt-4o"],
  free: true,
  priceSummary: "免费",
  priceValue: 0,
  successRate: 99,
  clientRestrictions: null,
  channelIds: null,
};

function fakeWindow() {
  let listener: ((event: MessageEvent) => void) | null = null;
  const popup = {
    closed: false,
    focus: vi.fn(),
    close: vi.fn(),
    postMessage: vi.fn(),
  };
  const pageWindow = {
    open: vi.fn(() => popup),
    addEventListener: vi.fn((type: string, handler: (event: MessageEvent) => void) => {
      if (type === "message") listener = handler;
    }),
    removeEventListener: vi.fn(),
  };
  return {
    popup,
    pageWindow: pageWindow as unknown as Window,
    emit: (
      data: unknown,
      origin = "https://token.example.com",
      source: MessageEventSource = popup as unknown as MessageEventSource,
    ) => {
      listener?.({ origin, source, data } as unknown as MessageEvent);
    },
  };
}

function fakeCompanion() {
  let state: FlowState = {
    stage: "profile_pinned",
    listing,
    projectId: "p1",
    modelIds: ["gpt-4o"],
    key: {
      id: "key-1",
      name: "token-ne/fast-relay-abcd",
      projectId: "p1",
      plaintext: "hub-llm-secret",
      imported: false,
    },
    candidates: ["gpt-4o"],
  };
  const create = vi.fn(async () => {
    state = {
      stage: "upstream_created",
      upstreamId: "up-1",
      upstreamName: "Edited relay",
      adopted: false,
      keyId: "key-1",
      keyName: "token-ne/fast-relay-abcd",
      imported: false,
      bindings: [{ upstreamModelId: "gpt-4o", modelId: "gpt-4o" }],
    };
  });
  const abandon = vi.fn(async () => {
    state = {
      stage: "archived",
      keyId: "key-1",
      keyName: "token-ne/fast-relay-abcd",
      reason: "archive",
    };
  });
  return {
    companion: {
      getState: () => state,
      createUpstreamFromDraft: create,
      abandon,
    } as unknown as Companion,
    create,
    abandon,
  };
}

function openHandoff() {
  const fake = fakeWindow();
  const companion = fakeCompanion();
  const handoff = new HubHandoff({
    pageWindow: fake.pageWindow,
    companion: companion.companion,
    origin: () => "https://token.example.com",
  });
  handoff.open();
  const url = (fake.pageWindow.open as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
  const id = new URL(url).searchParams.get("hub_handoff");
  fake.emit({ type: "token-ne:hub-ready", handoff: id });
  return { fake, companion, handoff, id };
}

describe("HubHandoff", () => {
  it("opens the token-ne page and sends prefill to the validated origin", async () => {
    const fake = fakeWindow();
    const companion = fakeCompanion();
    const handoff = new HubHandoff({
      pageWindow: fake.pageWindow,
      companion: companion.companion,
      origin: () => "https://token.example.com",
    });
    handoff.open();
    const url = (fake.pageWindow.open as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    const id = new URL(url).searchParams.get("hub_handoff");
    expect(url).toContain("https://token.example.com/upstreams/hub-handoff/new?hub_handoff=");
    expect(id).toBeTruthy();

    fake.emit({ type: "token-ne:hub-ready", handoff: id });
    const prefill = fake.popup.postMessage.mock.calls.at(-1);
    expect(prefill?.[1]).toBe("https://token.example.com");
    expect(prefill?.[0]).toMatchObject({
      type: "hub-companion:prefill",
      handoff: id,
      payload: {
        name: upstreamName("Fast Relay"),
        base_url: "https://hub.linux.do",
        api_key: "hub-llm-secret",
        capabilities: [],
        candidates: ["gpt-4o"],
      },
    });
    await handoff.cancel();
  });

  it("submits configuration through the Companion and reports the created upstream", async () => {
    const fake = fakeWindow();
    const companion = fakeCompanion();
    const handoff = new HubHandoff({
      pageWindow: fake.pageWindow,
      companion: companion.companion,
      origin: () => "https://token.example.com",
    });
    handoff.open();
    const url = (fake.pageWindow.open as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    const id = new URL(url).searchParams.get("hub_handoff");
    fake.emit({ type: "token-ne:hub-ready", handoff: id });
    fake.emit({
      type: "token-ne:hub-submit",
      handoff: id,
      payload: {
        name: "Edited relay",
        base_url: "https://hub.linux.do",
        enabled: true,
        tier: "blocked",
        models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: "disabled" }],
        wire_protocol: "openai_responses",
        request_compression_algorithm: "gzip",
        egress_proxy_ids: ["eg-1", "eg-2"],
        egress_selection: "lru",
        connect_timeout_ms: 1200,
        first_byte_timeout_ms: 3000,
        idle_timeout_ms: 4000,
        image_max_attempts: 3,
      },
    });
    await vi.waitFor(() => expect(companion.create).toHaveBeenCalled());
    expect(companion.create).toHaveBeenCalledWith({
      name: "Edited relay",
      base_url: "https://hub.linux.do",
      enabled: true,
      tier: "blocked",
      models: [{ upstreamModelId: "gpt-4o", modelId: "gpt-4o", tier: "disabled" }],
      wire_protocol: "openai_responses",
      request_compression_algorithm: "gzip",
      egress_proxy_ids: ["eg-1", "eg-2"],
      egress_selection: "lru",
      connect_timeout_ms: 1200,
      first_byte_timeout_ms: 3000,
      idle_timeout_ms: 4000,
      image_max_attempts: 3,
    });
    expect(fake.popup.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "hub-companion:created",
        handoff: id,
        payload: { id: "up-1", name: "Edited relay" },
      }),
      "https://token.example.com",
    );
  });

  it("forwards an empty model list so the Companion can name the missing binding", async () => {
    const { fake, companion, id } = openHandoff();
    fake.emit({
      type: "token-ne:hub-submit",
      handoff: id,
      payload: {
        name: "Edited relay",
        base_url: "https://hub.linux.do",
        enabled: true,
        tier: "standard",
        models: [],
        wire_protocol: null,
        request_compression_algorithm: null,
        egress_proxy_ids: [],
      },
    });
    await vi.waitFor(() => expect(companion.create).toHaveBeenCalled());
    expect(companion.create).toHaveBeenCalledWith(expect.objectContaining({ models: [] }));
    expect(fake.popup.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: "hub-companion:error",
        payload: { message: "token-ne 返回的上游配置不完整。" },
      }),
      expect.anything(),
    );
  });

  it("maps a legacy single egress proxy into a one-member pool", async () => {
    const { fake, companion, id } = openHandoff();
    fake.emit({
      type: "token-ne:hub-submit",
      handoff: id,
      payload: {
        name: "Edited relay",
        base_url: "https://hub.linux.do",
        enabled: true,
        tier: "standard",
        models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
        wire_protocol: null,
        request_compression_algorithm: null,
        egress_proxy_id: "eg-1",
      },
    });
    await vi.waitFor(() => expect(companion.create).toHaveBeenCalled());
    expect(companion.create).toHaveBeenCalledWith(
      expect.objectContaining({ egress_proxy_ids: ["eg-1"] }),
    );
    expect(companion.create).not.toHaveBeenCalledWith(
      expect.objectContaining({ egress_proxy_id: expect.anything() }),
    );
  });

  it("rejects an invalid egress selection", async () => {
    const { fake, companion, handoff, id } = openHandoff();
    fake.emit({
      type: "token-ne:hub-submit",
      handoff: id,
      payload: {
        name: "Edited relay",
        base_url: "https://hub.linux.do",
        enabled: true,
        tier: "standard",
        models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
        wire_protocol: null,
        request_compression_algorithm: null,
        egress_proxy_ids: [],
        egress_selection: "random",
      },
    });
    expect(companion.create).not.toHaveBeenCalled();
    expect(fake.popup.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "hub-companion:error",
        handoff: id,
        payload: { message: "token-ne 返回的上游配置不完整。" },
      }),
      "https://token.example.com",
    );
    await handoff.cancel();
  });

  it("rejects a per-model tier that is missing or outside the enum", async () => {
    for (const models of [
      [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", enabled: false }],
      [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: "paused" }],
    ]) {
      const fake = fakeWindow();
      const companion = fakeCompanion();
      const handoff = new HubHandoff({
        pageWindow: fake.pageWindow,
        companion: companion.companion,
        origin: () => "https://token.example.com",
      });
      handoff.open();
      const url = (fake.pageWindow.open as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
      const id = new URL(url).searchParams.get("hub_handoff");
      fake.emit({ type: "token-ne:hub-ready", handoff: id });
      fake.emit({
        type: "token-ne:hub-submit",
        handoff: id,
        payload: {
          name: "Edited relay",
          base_url: "https://hub.linux.do",
          enabled: true,
          models,
        },
      });
      expect(companion.create).not.toHaveBeenCalled();
      expect(fake.popup.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "hub-companion:error",
          handoff: id,
          payload: { message: "token-ne 返回的上游配置不完整。" },
        }),
        "https://token.example.com",
      );
      await handoff.cancel();
    }
  });

  it("maps a missing upstream tier from enabled and keeps a null binding tier", async () => {
    const fake = fakeWindow();
    const companion = fakeCompanion();
    const handoff = new HubHandoff({
      pageWindow: fake.pageWindow,
      companion: companion.companion,
      origin: () => "https://token.example.com",
    });
    handoff.open();
    const url = (fake.pageWindow.open as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    const id = new URL(url).searchParams.get("hub_handoff");
    fake.emit({ type: "token-ne:hub-ready", handoff: id });
    fake.emit({
      type: "token-ne:hub-submit",
      handoff: id,
      payload: {
        name: "Edited relay",
        base_url: "https://hub.linux.do",
        enabled: true,
        models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
      },
    });
    await vi.waitFor(() => expect(companion.create).toHaveBeenCalled());
    expect(companion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        tier: "standard",
        models: [{ upstreamModelId: "gpt-4o", modelId: "gpt-4o", tier: null }],
      }),
    );
  });

  it("rejects an upstream tier outside the enum", async () => {
    const { fake, companion, handoff, id } = openHandoff();
    fake.emit({
      type: "token-ne:hub-submit",
      handoff: id,
      payload: {
        name: "Edited relay",
        base_url: "https://hub.linux.do",
        enabled: true,
        tier: "paused",
        models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
      },
    });
    expect(companion.create).not.toHaveBeenCalled();
    expect(fake.popup.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "hub-companion:error",
        handoff: id,
        payload: { message: "上游 tier 无效，请刷新创建页面后重试。" },
      }),
      "https://token.example.com",
    );
    await handoff.cancel();
  });

  it("forwards every upstream tier the enum allows", async () => {
    for (const tier of ["primary", "standard", "last_resort", "blocked", "disabled"] as const) {
      const { fake, companion, id } = openHandoff();
      fake.emit({
        type: "token-ne:hub-submit",
        handoff: id,
        payload: {
          name: "Edited relay",
          base_url: "https://hub.linux.do",
          enabled: tier !== "disabled",
          tier,
          models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
        },
      });
      expect(companion.create).toHaveBeenCalledWith(expect.objectContaining({ tier }));
    }
  });

  it("maps a missing upstream tier from enabled for pages older than the field", async () => {
    const { fake, companion, id } = openHandoff();
    fake.emit({
      type: "token-ne:hub-submit",
      handoff: id,
      payload: {
        name: "Edited relay",
        base_url: "https://hub.linux.do",
        enabled: false,
        models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
      },
    });
    await vi.waitFor(() => expect(companion.create).toHaveBeenCalled());
    expect(companion.create).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false, tier: "disabled" }),
    );
  });

  it("rejects a submit that carries neither an upstream tier nor enabled", async () => {
    const { fake, companion, handoff, id } = openHandoff();
    fake.emit({
      type: "token-ne:hub-submit",
      handoff: id,
      payload: {
        name: "Edited relay",
        base_url: "https://hub.linux.do",
        models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
      },
    });
    expect(companion.create).not.toHaveBeenCalled();
    expect(fake.popup.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "hub-companion:error",
        handoff: id,
        payload: { message: "上游 tier 无效，请刷新创建页面后重试。" },
      }),
      "https://token.example.com",
    );
    await handoff.cancel();
  });

  it("ignores submit and cancel messages from the wrong origin, source, or id", async () => {
    const fake = fakeWindow();
    const companion = fakeCompanion();
    const handoff = new HubHandoff({
      pageWindow: fake.pageWindow,
      companion: companion.companion,
      origin: () => "https://token.example.com",
    });
    handoff.open();
    const url = (fake.pageWindow.open as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    const id = new URL(url).searchParams.get("hub_handoff");
    fake.emit(
      {
        type: "token-ne:hub-submit",
        handoff: id,
        payload: {
          name: "x",
          base_url: "https://hub.linux.do",
          models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o" }],
        },
      },
      "https://evil.example.com",
    );
    fake.emit(
      {
        type: "token-ne:hub-submit",
        handoff: id,
        payload: {
          name: "x",
          base_url: "https://hub.linux.do",
          models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o" }],
        },
      },
      "https://token.example.com",
      {} as MessageEventSource,
    );
    fake.emit({ type: "token-ne:hub-cancel", handoff: "other-id" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(companion.create).not.toHaveBeenCalled();
    expect(companion.abandon).not.toHaveBeenCalled();
    await handoff.cancel();
  });

  it("archives the HUB key when the token-ne page cancels", async () => {
    const fake = fakeWindow();
    const companion = fakeCompanion();
    const handoff = new HubHandoff({
      pageWindow: fake.pageWindow,
      companion: companion.companion,
      origin: () => "https://token.example.com",
    });
    handoff.open();
    const url = (fake.pageWindow.open as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    const id = new URL(url).searchParams.get("hub_handoff");
    fake.emit({ type: "token-ne:hub-ready", handoff: id });
    fake.emit({ type: "token-ne:hub-cancel", handoff: id });
    await vi.waitFor(() => expect(companion.abandon).toHaveBeenCalled());
    expect(fake.popup.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "hub-companion:canceled", handoff: id }),
      "https://token.example.com",
    );
  });

  it("ignores ready messages from the wrong origin, source, or handoff id", async () => {
    const fake = fakeWindow();
    const companion = fakeCompanion();
    const handoff = new HubHandoff({
      pageWindow: fake.pageWindow,
      companion: companion.companion,
      origin: () => "https://token.example.com",
    });
    handoff.open();
    const url = (fake.pageWindow.open as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    const id = new URL(url).searchParams.get("hub_handoff");
    fake.emit({ type: "token-ne:hub-ready", handoff: id }, "https://evil.example.com");
    fake.emit({ type: "token-ne:hub-ready", handoff: id }, "https://token.example.com", {} as MessageEventSource);
    fake.emit({ type: "token-ne:hub-ready", handoff: "other-id" });
    expect(fake.popup.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "hub-companion:prefill" }),
      expect.anything(),
    );
    await handoff.cancel();
  });
});
