// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createDemoState } from "../mock/state";
import { installMockTransport } from "../mock/transport";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("demo provider catalog", () => {
  it("serves the control-plane catalog shape with presets used by the editor", async () => {
    const restore = installMockTransport(createDemoState("upstreams-new"));
    const response = await fetch("/api/upstream-providers");
    const payload = await response.json();
    restore();

    expect(response.status).toBe(200);
    expect(payload.version).toBe(2);
    expect(payload.data.map((preset: { id: string }) => preset.id)).toContain("openrouter");
    expect(
      payload.data.find((preset: { id: string }) => preset.id === "commandcode")?.base_url,
    ).toBe("https://api.commandcode.ai/provider");
    for (const preset of payload.data as Array<{ id: string; base_url: string }>) {
      expect(preset.base_url, preset.id).not.toMatch(/\/v1\/?$/);
    }
    expect(
      payload.data.find((preset: { id: string }) => preset.id === "opencode-go")?.compatibility
        ?.session_header?.name,
    ).toBe("x-opencode-session");
    const minimax = payload.data.find((preset: { id: string }) => preset.id === "minimax");
    expect(minimax?.compatibility?.rewrite_ops?.[0]).toMatchObject({
      op: "set",
      path: "/response_format",
      value: "base64",
      when: { path: "/response_format", equals: "b64_json" },
    });
    const deepseek = payload.data.find((preset: { id: string }) => preset.id === "deepseek");
    expect(deepseek?.compatibility?.rewrite_ops).toHaveLength(5);
    expect(deepseek?.compatibility?.rewrite_ops?.[0]).toMatchObject({
      path: "/thinking/type",
      value: "enabled",
      when: { path: "/reasoning_effort", not_equals: "none" },
    });
    expect(deepseek?.required_capabilities).toEqual(["upstream_rewrite_ops"]);
  });
});
