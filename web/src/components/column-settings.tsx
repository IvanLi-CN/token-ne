import * as Popover from "@radix-ui/react-popover";
import { ArrowDown, ArrowUp, GripVertical, ListFilter } from "lucide-react";
import type { DragEvent } from "react";
import { useState } from "react";
import { Button } from "./primitives";

export interface ColumnSettingsItem {
  key: string;
  header: string;
  /** 可选的视觉分组标签；不参与排序语义。 */
  group?: string;
  /** 该列固定显示，不允许取消勾选（仍可移动）。 */
  lockVisible?: boolean;
}

export interface ColumnSettingsProps {
  /** 面板可访问名称，例如「请求记录 列设置」。 */
  label: string;
  /** 可隐藏、可排序的列，按当前顺序。 */
  items: ColumnSettingsItem[];
  hidden: readonly string[];
  onToggle: (key: string, visible: boolean) => void;
  /** 把 key 移动到 target 的位置；拖拽与键盘移动共用。 */
  onReorder: (key: string, target: string) => void;
  onReset: () => void;
}

/**
 * 表格列设置：勾选可见性、调整顺序、恢复默认。
 * 顺序是唯一一条线性序列，分组只是每一行的视觉标签。
 */
export function ColumnSettings({
  label,
  items,
  hidden,
  onToggle,
  onReorder,
  onReset,
}: ColumnSettingsProps) {
  const [open, setOpen] = useState(false);
  const visibleCount = items.filter((item) => !hidden.includes(item.key)).length;
  const lockedKeys = new Set(
    visibleCount <= 1 ? items.filter((item) => !hidden.includes(item.key)).map((i) => i.key) : [],
  );
  const dropOn = (event: DragEvent<HTMLLIElement>, target: string) => {
    event.preventDefault();
    const key = event.dataTransfer.getData("text/plain");
    if (key && key !== target) onReorder(key, target);
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button variant="secondary">
          <ListFilter size={14} aria-hidden="true" />列
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={6}
          aria-label={label}
          className="z-50 w-80 rounded-md border border-[var(--border)] bg-[var(--surface-raised)] p-3 text-sm shadow-lg"
        >
          <p className="mb-2 font-medium">{label}</p>
          <ul className="max-h-80 space-y-1 overflow-auto">
            {items.map((item, index) => {
              const visible = !hidden.includes(item.key);
              const locked = item.lockVisible === true || lockedKeys.has(item.key);
              return (
                <li
                  key={item.key}
                  draggable
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => dropOn(event, item.key)}
                  onDragStart={(event) => event.dataTransfer.setData("text/plain", item.key)}
                  className="flex items-center gap-2 rounded px-1 py-0.5 hover:bg-[var(--surface)]"
                >
                  <span className="drag-handle muted" aria-hidden="true">
                    <GripVertical size={14} />
                  </span>
                  <label className="flex min-w-0 flex-1 items-center gap-2">
                    <input
                      type="checkbox"
                      aria-label={item.header}
                      checked={visible}
                      disabled={visible && locked}
                      // 「固定」行有可见标记；「至少保留一个」是组件对任意入参的兜底，
                      // 当前注册表里由「时间」的锁定列承担，因此留在 title 里。
                      title={
                        !item.lockVisible && visible && locked ? "至少保留一个数据列" : undefined
                      }
                      onChange={(event) => onToggle(item.key, event.currentTarget.checked)}
                    />
                    <span className="truncate">{item.header}</span>
                  </label>
                  {item.lockVisible ? <span className="muted text-xs">固定</span> : null}
                  {item.group ? <span className="muted text-xs">{item.group}</span> : null}
                  {/* 排序是行内小图标动作：无边框小按钮成对紧贴，不是圆形常规控件。 */}
                  <span className="flex flex-none items-center gap-0.5">
                    <button
                      type="button"
                      className="inline-icon-action"
                      aria-label={`上移 ${item.header}`}
                      disabled={index === 0}
                      onClick={() => onReorder(item.key, items[index - 1].key)}
                    >
                      <ArrowUp size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="inline-icon-action"
                      aria-label={`下移 ${item.header}`}
                      disabled={index === items.length - 1}
                      onClick={() => onReorder(item.key, items[index + 1].key)}
                    >
                      <ArrowDown size={14} aria-hidden="true" />
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
          <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--border-quiet)] pt-3">
            <span className="muted text-xs">列偏好只保存在本机浏览器。</span>
            <Button
              variant="secondary"
              onClick={() => {
                onReset();
              }}
            >
              恢复默认
            </Button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
