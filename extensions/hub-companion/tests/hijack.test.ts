import { describe, expect, it } from "vitest";
import type { CompanionRuntime } from "../src/userscript/app";
import {
  hijackConfigProblem,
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

  it("falls back to a single supported model only when the card has no model", () => {
    const listing = listingFromProvider({
      channel: { ...channel, channelModelPrices: [] },
    });
    expect(listing?.models).toBeNull();

    const single = listingFromProvider({
      channel: { id: "c1", name: "single", supportedModels: ["only-model"] },
    });
    expect(single?.models).toEqual(["only-model"]);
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
});
