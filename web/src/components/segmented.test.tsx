// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SegmentedSwitch } from "./segmented";

afterEach(cleanup);

describe("SegmentedSwitch", () => {
  it("carries the switch contract class and keeps its options as the accessible group", () => {
    render(
      <SegmentedSwitch label="上游展示形式" className="segmented-switch">
        <button type="button" aria-pressed="false">
          实时
        </button>
        <button type="button" aria-pressed="true">
          列表
        </button>
      </SegmentedSwitch>,
    );
    const group = screen.getByRole("group", { name: "上游展示形式" });
    // The geometry lock lives in this class; a plain `range-control` fieldset is
    // what mobile `.panel-controls` and narrow `.range-control` stretch.
    expect(group.className).toContain("segmented-switch");
    expect(group.className).toContain("segmented-control");
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "实时",
      "列表",
    ]);
    expect(screen.getByRole("button", { name: "列表" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("merges extra classes without dropping the lock", () => {
    render(
      <SegmentedSwitch label="主题" className="theme-control">
        <button type="button">浅色</button>
      </SegmentedSwitch>,
    );
    const group = screen.getByRole("group", { name: "主题" });
    expect(group.className).toContain("theme-control");
    expect(group.className).toContain("segmented-switch");
  });
});
