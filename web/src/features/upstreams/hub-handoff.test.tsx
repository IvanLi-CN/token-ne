// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHubHandoff } from "./hub-handoff";

vi.mock("react-router", () => ({
  useLocation: () => ({ search: "?hub_handoff=handoff-1" }),
}));

const HUB = "https://hub.linux.do";

function setup() {
  const closeSpy = vi.fn();
  const opener = { postMessage: vi.fn() };
  vi.stubGlobal("close", closeSpy);
  Object.defineProperty(window, "opener", { value: opener, configurable: true });
  const hook = renderHook(() => useHubHandoff(true));
  return { hook, closeSpy, opener };
}

function send(type: string, payload?: unknown) {
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: HUB,
      source: window.opener as unknown as MessageEventSource,
      data: { type, handoff: "handoff-1", payload },
    }),
  );
}

beforeEach(() => {
  vi.stubGlobal("close", vi.fn());
});

afterEach(() => {
  // RTL only self-registers cleanup when a global afterEach exists; without this
  // each test leaks a ready interval and the 15s timeout.
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "opener");
});

describe("HUB handoff window lifecycle", () => {
  it("closes the window once the save is confirmed", () => {
    const { hook, closeSpy } = setup();
    act(() => send("hub-companion:created", { id: "u1", name: "HUB upstream" }));
    expect(hook.result.current.done).toEqual({ name: "HUB upstream" });
    // The handoff form suppresses beforeunload after save confirmation, so
    // closing this window does not produce the "离开此网站？" prompt.
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("does not cancel a finished handoff when the editor closes", () => {
    const { hook, opener } = setup();
    act(() => send("hub-companion:created", { id: "u1", name: "HUB upstream" }));
    act(() => hook.result.current.close());
    // Closing the editor of a saved handoff must not archive the HUB Key.
    expect(opener.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "token-ne:hub-cancel" }),
      expect.anything(),
    );
  });

  it("still cancels and closes when the user abandons before saving", () => {
    const { hook, closeSpy, opener } = setup();
    act(() => hook.result.current.close());
    expect(opener.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "token-ne:hub-cancel" }),
      HUB,
    );
    expect(closeSpy).toHaveBeenCalled();
  });

  it("closes the window when HUB Companion cancels the flow", () => {
    const { hook, closeSpy } = setup();
    // Prefill must land first: that is when the editor replaces the waiting panel,
    // so the cancel notice is not visible and the window is the only feedback.
    act(() =>
      send("hub-companion:prefill", {
        name: "HUB upstream",
        base_url: "https://hub.linux.do",
        api_key: "hub-llm-secret",
        capabilities: [],
        candidates: [],
      }),
    );
    act(() => send("hub-companion:canceled"));
    // The parent has stopped listening; a window left open would hang a later save.
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(hook.result.current.done).toBeNull();
  });

  it("rejects the pending save and stays open when the parent reports a failure", async () => {
    const { hook, closeSpy } = setup();
    const failure = await act(async (): Promise<Error | null> => {
      const pending = hook.result.current.submit({
        name: "HUB upstream",
        kind: "api_key",
        auth_style: "bearer",
        base_url: "https://hub.linux.do",
        api_key: "hub-llm-secret",
        enabled: true,
        models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: "standard" }],
        wire_protocol: null,
        egress_proxy_ids: [],
      });
      send("hub-companion:error", { message: "上游创建失败" });
      return pending.then(
        () => null,
        (error: unknown) => error as Error,
      );
    });
    // A swallowed error would leave the editor spinning until the 60s ack timeout.
    expect(failure?.message).toContain("上游创建失败");
    // A retry stays possible only while the window is still open.
    expect(hook.result.current.done).toBeNull();
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it("rejects an empty model binding list before asking the Companion", async () => {
    const { hook, opener } = setup();
    const failure = await act(async (): Promise<Error | null> => {
      const pending = hook.result.current.submit({
        name: "HUB upstream",
        kind: "api_key",
        auth_style: "bearer",
        base_url: "https://hub.linux.do",
        api_key: "hub-llm-secret",
        enabled: true,
        models: [],
        wire_protocol: null,
        egress_proxy_ids: [],
      });
      return pending.then(
        () => null,
        (error: unknown) => error as Error,
      );
    });
    expect(failure?.message).toBe("至少选择一个模型绑定。");
    expect(opener.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "token-ne:hub-submit" }),
      expect.anything(),
    );
  });

  it("forwards the upstream tier in the submit payload", async () => {
    const { hook, opener } = setup();
    await act(async () => {
      const pending = hook.result.current.submit({
        name: "HUB upstream",
        kind: "api_key",
        auth_style: "bearer",
        base_url: "https://hub.linux.do",
        api_key: "hub-llm-secret",
        enabled: true,
        tier: "blocked",
        models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
        wire_protocol: null,
        egress_proxy_ids: [],
      });
      send("hub-companion:created", { id: "u1", name: "HUB upstream" });
      await pending;
    });
    // The settled payload is the one the companion acts on.
    expect(opener.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "token-ne:hub-submit",
        payload: expect.objectContaining({ enabled: true, tier: "blocked" }),
      }),
      HUB,
    );
  });

  it("forwards the egress pool and selection policy in the submit payload", async () => {
    const { hook, opener } = setup();
    await act(async () => {
      const pending = hook.result.current.submit({
        name: "HUB upstream",
        kind: "api_key",
        auth_style: "bearer",
        base_url: "https://hub.linux.do",
        api_key: "hub-llm-secret",
        enabled: true,
        models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
        wire_protocol: null,
        egress_proxy_ids: ["egress-a", "egress-b"],
        egress_selection: "lru",
      });
      send("hub-companion:created", { id: "u1", name: "HUB upstream" });
      await pending;
    });
    expect(opener.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "token-ne:hub-submit",
        payload: expect.objectContaining({
          egress_proxy_ids: ["egress-a", "egress-b"],
          egress_selection: "lru",
        }),
      }),
      HUB,
    );
  });

  it("leaves the tier to the companion when the body omits it", async () => {
    const { hook, opener } = setup();
    await act(async () => {
      const pending = hook.result.current.submit({
        name: "HUB upstream",
        kind: "api_key",
        auth_style: "bearer",
        base_url: "https://hub.linux.do",
        api_key: "hub-llm-secret",
        enabled: false,
        models: [{ upstream_model_id: "gpt-4o", model_id: "gpt-4o", tier: null }],
        wire_protocol: null,
        egress_proxy_ids: [],
      });
      send("hub-companion:created", { id: "u1", name: "HUB upstream" });
      await pending;
    });
    const submitted = opener.postMessage.mock.calls
      .map(([message]) => message as { type?: string; payload?: Record<string, unknown> })
      .find((message) => message.type === "token-ne:hub-submit");
    // Legacy companions only read `enabled`; inventing a tier here would pin a
    // mapping the companion and the server own.
    expect(submitted?.payload).toMatchObject({ enabled: false });
    expect(submitted?.payload).not.toHaveProperty("tier");
  });

  it("does not tell HUB Companion that a saved handoff was canceled", () => {
    const { hook, opener } = setup();
    act(() => send("hub-companion:created", { id: "u1", name: "HUB upstream" }));
    act(() => hook.result.current.dismiss());
    // Dismissing a finished handoff must not archive the Key on the HUB side.
    expect(opener.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "token-ne:hub-cancel" }),
      expect.anything(),
    );
  });

  it("lets the user close a window the browser refused to close", () => {
    const { hook, closeSpy } = setup();
    act(() => send("hub-companion:created", { id: "u1", name: "HUB upstream" }));
    act(() => hook.result.current.dismiss());
    // One close from the automatic attempt, one from the explicit action.
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });
});
