// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ColumnSettings, type ColumnSettingsItem } from "./column-settings";

afterEach(cleanup);

const items: ColumnSettingsItem[] = [
  { key: "time", header: "时间", group: "身份", lockVisible: true },
  { key: "model", header: "模型", group: "身份" },
  { key: "cost", header: "费用", group: "用量与费用" },
];

function openSettings(hidden: string[] = []) {
  const onToggle = vi.fn();
  const onReorder = vi.fn();
  const onReset = vi.fn();
  render(
    <ColumnSettings
      label="请求记录 列设置"
      items={items}
      hidden={hidden}
      onToggle={onToggle}
      onReorder={onReorder}
      onReset={onReset}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "列" }));
  return { onToggle, onReorder, onReset };
}

describe("列设置面板", () => {
  it("按顺序列出列，勾选切换可见性", () => {
    const { onToggle } = openSettings();
    const checkboxes = screen.getAllByRole("checkbox");
    expect(
      checkboxes.map((box) => box.getAttribute("aria-label") ?? box.parentElement?.textContent),
    ).toEqual(["时间", "模型", "费用"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "模型" }));
    expect(onToggle).toHaveBeenCalledWith("model", false);
  });

  it("只剩一个可见列时禁止取消它", () => {
    openSettings(["time", "cost"]);
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "模型" }).disabled).toBe(true);
  });

  it("固定显示的列不能取消勾选", () => {
    openSettings();
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "时间" }).disabled).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "费用" }).disabled).toBe(false);
  });

  it("键盘可达的上移下移在端点禁用", () => {
    const { onReorder } = openSettings();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "上移 时间" }).disabled).toBe(
      true,
    );
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "下移 费用" }).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("button", { name: "下移 时间" }));
    expect(onReorder).toHaveBeenCalledWith("time", "model");
    fireEvent.click(screen.getByRole("button", { name: "上移 费用" }));
    expect(onReorder).toHaveBeenCalledWith("cost", "model");
  });

  it("拖拽把列放到目标位置", () => {
    const { onReorder } = openSettings();
    const rows = screen.getAllByRole("listitem");
    // 真走一次 dragStart → drop：setData 坏掉时这里会失败。
    const data = new Map<string, string>();
    const dataTransfer = {
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? "",
    };
    fireEvent.dragStart(rows[2], { dataTransfer });
    fireEvent.drop(rows[0], { dataTransfer });
    expect(onReorder).toHaveBeenCalledWith("cost", "time");
    fireEvent.drop(rows[0], { dataTransfer: { getData: () => "time" } });
    expect(onReorder).toHaveBeenCalledTimes(1);
  });

  it("恢复默认按钮调用 onReset", () => {
    const { onReset } = openSettings();
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});
