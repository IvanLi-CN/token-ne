// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createDemoRuntime } from "../runtime";
import { InspectorPanel } from "./panel";

afterEach(cleanup);

describe("demo inspector", () => {
  it("keeps scene and preset as two selectors with a parent-child relationship", async () => {
    const runtime = createDemoRuntime("overview");
    render(<InspectorPanel runtime={runtime} />);
    expect(document.querySelectorAll("select")).toHaveLength(0);

    const scene = screen.getByLabelText("最终子页面");
    fireEvent.pointerDown(scene, { button: 0, pointerType: "mouse" });
    expect(await screen.findByRole("option", { name: "创建上游 · /upstreams/new" })).toBeTruthy();
    expect(
      screen.getByRole("option", { name: "上游设置 · /upstreams/:upstream_id/settings" }),
    ).toBeTruthy();
    expect(runtime.state.preset).toBe("default");

    fireEvent.click(screen.getByRole("option", { name: "创建上游 · /upstreams/new" }));
    await waitFor(() => expect(runtime.state.scene).toBe("upstreams-new"));
    expect(runtime.state.preset).toBe("model-fetch");

    const preset = screen.getByLabelText(/数据与 mock 预设/);
    fireEvent.pointerDown(preset, { button: 0, pointerType: "mouse" });
    expect(await screen.findByRole("option", { name: "列表空结果" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "获取模型空结果" })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: "获取模型失败" }));
    await waitFor(() => expect(runtime.state.preset).toBe("fetch-error"));
  });

  it("offers the idle list preview without emptying the saved upstreams", async () => {
    const runtime = createDemoRuntime("upstreams-edit");
    render(<InspectorPanel runtime={runtime} />);

    const preset = screen.getByLabelText(/数据与 mock 预设/);
    fireEvent.pointerDown(preset, { button: 0, pointerType: "mouse" });
    fireEvent.click(await screen.findByRole("option", { name: "列表空结果" }));
    await waitFor(() => expect(runtime.state.preset).toBe("list-empty"));
    expect(runtime.state.upstreams.length).toBeGreaterThan(0);
  });
});
