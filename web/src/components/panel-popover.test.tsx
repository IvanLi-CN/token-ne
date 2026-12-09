// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PanelPopover } from "./panel-popover";

function delay(ms: number): Promise<void> {
  // The configured lib target predates Promise.withResolvers.
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mount() {
  render(
    <PanelPopover label="测试面板" content={<div>面板内容</div>}>
      <button type="button">打开</button>
    </PanelPopover>,
  );
  return screen.getByRole("button", { name: "打开" });
}

afterEach(cleanup);

describe("PanelPopover", () => {
  it("opens on hover and closes after the pointer leaves", async () => {
    const trigger = mount();
    fireEvent.pointerOver(trigger, { pointerType: "mouse" });
    const panel = await screen.findByRole("dialog", { name: "测试面板" });
    expect(panel.contains(document.activeElement)).toBe(false);

    fireEvent.pointerOut(trigger, { pointerType: "mouse" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 1000 });
  });

  it("keeps a hover-opened panel open when the trigger is clicked", async () => {
    const trigger = mount();
    fireEvent.pointerOver(trigger, { pointerType: "mouse" });
    expect(await screen.findByRole("dialog", { name: "测试面板" })).toBeTruthy();

    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "测试面板" })).toBeTruthy();

    fireEvent.pointerOut(trigger, { pointerType: "mouse" });
    await delay(200);
    expect(screen.getByRole("dialog", { name: "测试面板" })).toBeTruthy();
  });

  it("keeps a click-opened panel open on pointer leave and closes it on Escape", async () => {
    const trigger = mount();
    fireEvent.click(trigger);
    expect(await screen.findByRole("dialog", { name: "测试面板" })).toBeTruthy();

    fireEvent.pointerOut(trigger, { pointerType: "mouse" });
    await delay(200);
    expect(screen.getByRole("dialog", { name: "测试面板" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
