// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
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
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "opener");
});

describe("HUB handoff window lifecycle", () => {
  it("keeps the window open and reports completion after a save", () => {
    const { hook, closeSpy } = setup();
    act(() => send("hub-companion:created", { id: "u1", name: "HUB upstream" }));
    expect(hook.result.current.done).toEqual({ name: "HUB upstream" });
    // The save succeeded, so nothing may close the window behind the user's back;
    // that is what produced the browser's "离开此网站？" prompt.
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it("does not cancel a finished handoff when the editor closes", () => {
    const { hook, closeSpy, opener } = setup();
    act(() => send("hub-companion:created", { id: "u1", name: "HUB upstream" }));
    act(() => hook.result.current.close());
    expect(opener.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "token-ne:hub-cancel" }),
      HUB,
    );
    expect(closeSpy).not.toHaveBeenCalled();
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

  it("closes the window only when the user asks to", () => {
    const { hook, closeSpy } = setup();
    act(() => send("hub-companion:created", { id: "u1", name: "HUB upstream" }));
    act(() => hook.result.current.dismiss());
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
