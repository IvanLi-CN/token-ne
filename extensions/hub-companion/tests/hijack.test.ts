import { afterEach, describe, expect, it, vi } from "vitest";
import { HijackStore, type CompanionRuntime } from "../src/userscript/app";
import {
  hijackConfigProblem,
  installHubCreateKeyHijack,
  listingFromCreateButton,
  listingFromProvider,
} from "../src/userscript/hub-hijack";

const channel = {
  id: "gid://axonhub/Channel/21930",
  name: "grok-4.6 pt",
  supportedModels: ["grok-4.6", "grok-4.7"],
  channelModelPrices: [
    {
      modelID: "grok-4.6",
      price: { items: [{ itemCode: "prompt_tokens", multiplier: 0.05 }] },
    },
  ],
};

function buttonWithFiber(fiber: unknown): Element {
  const button = {};
  Object.defineProperty(button, "__reactFiber$test", { value: fiber });
  return button as Element;
}

describe("HUB create-key click hijack", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("routes a single-model card click into the companion flow", () => {
    const captured: { listener: ((event: MouseEvent) => void) | null } = { listener: null };
    vi.stubGlobal("document", {
      addEventListener: (_type: string, handler: (event: MouseEvent) => void) => {
        captured.listener = handler;
      },
      removeEventListener: vi.fn(),
    });
    const hijack = new HijackStore();
    const selectListing = vi.fn();
    const runtime = {
      session: () => ({ status: "valid", expiresAt: null }),
      settings: {
        getOrigin: () => "https://token.example.com",
        getSystemApiKey: () => "tn-system-key",
      },
      status: {
        get: () => ({ version: "0.9.32", compatibility: { writeAllowed: true, reason: null }, error: null }),
      },
      projectId: () => "project-1",
      companion: { selectListing },
      hijack,
    } as unknown as CompanionRuntime;
    const cleanup = installHubCreateKeyHijack(runtime);
    const button = {
      closest: () => button,
    } as unknown as Element;
    Object.defineProperty(button, "__reactFiber$test", {
      value: {
        memoizedProps: {},
        return: {
          memoizedProps: { provider: { modelID: "grok-4.6", channel } },
          return: null,
        },
      },
    });
    if (!captured.listener) throw new Error("missing click listener");
    const preventDefault = vi.fn();
    const stopImmediatePropagation = vi.fn();
    captured.listener({
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target: button,
      preventDefault,
      stopImmediatePropagation,
    } as unknown as MouseEvent);
    expect(preventDefault).toHaveBeenCalled();
    expect(stopImmediatePropagation).toHaveBeenCalled();
    expect(selectListing).toHaveBeenCalledWith(
      expect.objectContaining({ id: channel.id, models: ["grok-4.6"] }),
      "project-1",
      ["grok-4.6"],
    );
    expect(hijack.get()).toMatchObject({ open: true, tab: "flow" });
    cleanup();
  });

  it("blocks modified clicks before HUB can create an unassociated key", () => {
    const captured: { listener: ((event: MouseEvent) => void) | null } = { listener: null };
    const fakeDocument = {
      addEventListener: vi.fn((type: string, handler: (event: MouseEvent) => void) => {
        if (type === "click") captured.listener = handler;
      }),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("document", fakeDocument);
    const hijack = new HijackStore();
    const runtime = { hijack } as unknown as CompanionRuntime;
    const cleanup = installHubCreateKeyHijack(runtime);
    const preventDefault = vi.fn();
    const stopImmediatePropagation = vi.fn();
    const button = { closest: () => button };
    if (!captured.listener) throw new Error("missing click listener");
    captured.listener({
      button: 0,
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target: button,
      preventDefault,
      stopImmediatePropagation,
    } as unknown as MouseEvent);
    expect(preventDefault).toHaveBeenCalled();
    expect(stopImmediatePropagation).toHaveBeenCalled();
    expect(hijack.get().message).toContain("组合键");
    cleanup();
  });

  it("reads the model-scoped provider card from the nearest React fiber", () => {
    const button = buttonWithFiber({
      memoizedProps: {},
      return: {
        memoizedProps: {
          provider: {
            modelID: "grok-4.6",
            channel,
            healthStats: { successRate: 0.9 },
          },
        },
        return: null,
      },
    });

    expect(listingFromCreateButton(button)).toEqual({
      id: channel.id,
      name: channel.name,
      models: ["grok-4.6"],
      free: false,
      priceSummary: null,
      priceValue: null,
      successRate: 90,
      clientRestrictions: null,
      channelIds: [channel.id],
    });
  });

  it("keeps every supported model for a channel-level card", () => {
    const listing = listingFromProvider({
      channel: { ...channel, channelModelPrices: [] },
    });
    expect(listing?.models).toEqual(["grok-4.6", "grok-4.7"]);

    const empty = listingFromProvider({
      channel: { id: "c1", name: "empty", supportedModels: [] },
    });
    expect(empty?.models).toBeNull();
  });

  it("prefers the model provider fiber over a nearer channel-only component", () => {
    const button = buttonWithFiber({
      memoizedProps: {},
      return: {
        memoizedProps: { channel, onCreateApiKey: () => undefined },
        return: {
          memoizedProps: {
            provider: {
              modelID: "grok-4.6",
              channel,
              healthStats: { successRate: 0.9 },
            },
          },
          return: null,
        },
      },
    });

    expect(listingFromCreateButton(button)?.models).toEqual(["grok-4.6"]);
  });

  it("reads React fiber through Firefox's Xray waiver", () => {
    const providerFiber = {
      memoizedProps: { provider: { modelID: "grok-4.6", channel } },
      return: null,
    };
    const button = {
      wrappedJSObject: { __reactFiber$test: providerFiber },
    } as unknown as Element;

    expect(listingFromCreateButton(button)?.models).toEqual(["grok-4.6"]);
  });

  it("does not guess when the card lacks a channel identity", () => {
    expect(listingFromProvider({ provider: { modelID: "grok-4.6" } })).toBeNull();
    expect(
      listingFromProvider({
        provider: { modelID: "grok-4.6", channel: { name: "missing id" } },
      }),
    ).toBeNull();
  });

  it("fails preflight when token-ne has no System API Key", () => {
    const runtime = {
      session: () => ({ status: "valid", expiresAt: null }),
      settings: {
        getOrigin: () => "http://127.0.0.1:8080",
        getSystemApiKey: () => null,
      },
      status: {
        get: () => ({
          version: "0.9.32",
          compatibility: { writeAllowed: true, reason: null },
          error: null,
        }),
      },
    } as unknown as CompanionRuntime;

    expect(hijackConfigProblem(runtime)?.message).toContain("System API Key");
  });

  it("passes preflight when session, origin and System API Key are present", () => {
    const runtime = {
      session: () => ({ status: "valid", expiresAt: null }),
      settings: {
        getOrigin: () => "http://127.0.0.1:8080",
        getSystemApiKey: () => "tn-system-key",
      },
      status: {
        get: () => ({
          version: "0.9.32",
          compatibility: { writeAllowed: true, reason: null },
          error: null,
        }),
      },
    } as unknown as CompanionRuntime;

    expect(hijackConfigProblem(runtime)).toBeNull();
  });

  it("carries a channel-level setup intent into the panel", () => {
    const store = new HijackStore();
    const listing = listingFromProvider({ provider: { modelID: "grok-4.6", channel } })!;
    store.openSetup(listing, "project-1");
    expect(store.get()).toMatchObject({
      open: true,
      tab: "market",
      listing,
      projectId: "project-1",
    });
    store.clearSetup();
    expect(store.get()).toMatchObject({ open: true, listing: null, projectId: null });
  });
});
