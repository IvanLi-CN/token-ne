import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronDown, Search } from "lucide-react";
import { useId, useRef, useState } from "react";

export interface SearchSelectOption {
  value: string;
  label?: string;
  note?: string;
  /** 不展示、只参与搜索的文本（例如记录 ID）。 */
  keywords?: string;
}

/** 条目的可搜索文本：名称、备注与不可见关键词合成一份。 */
export function searchSelectText(option: SearchSelectOption): string {
  return [option.label ?? option.value, option.note, option.keywords]
    .filter((part): part is string => part != null && part !== "")
    .join(" ")
    .toLowerCase();
}

/**
 * 可搜索单选：触发器只显示当前值与箭头，搜索框在弹层里，选项沿用 MultiSelect
 * 的同一套行样式与虚拟列表观感（`.multi-select-*` 类）。
 *
 * 搜索匹配名称、备注与 keywords，因此「名称 / 记录 ID / key 值」都能命中，
 * 而触发器和选项行显示的一直是名称。
 *
 * 键盘：触发器用 Enter/空格/方向下打开并把焦点交给搜索框；搜索框里方向键移动
 * 高亮行、Enter 选中高亮行、Escape 关闭，`aria-activedescendant` 跟着高亮走。
 */
export function SearchSelect({
  label,
  value,
  options,
  onChange,
  placeholder = "选择…",
  searchPlaceholder = "搜索…",
  emptyText = "没有匹配的选项",
  disabled = false,
  id,
}: {
  label: string;
  value: string;
  options: readonly SearchSelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  id?: string;
}) {
  const generatedId = useId();
  const listId = `${generatedId}-list`;
  const optionId = (index: number) => `${generatedId}-option-${index}`;
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  // 键盘光标：焦点留在搜索框里，方向键只移动高亮行。
  const [cursor, setCursor] = useState(0);
  const selected = options.find((option) => option.value === value);
  const normalized = query.trim().toLowerCase();
  const matches = normalized
    ? options.filter((option) => searchSelectText(option).includes(normalized))
    : options;
  // 列表变短时把光标夹回最后一行，避免指向已经不存在的选项。
  const activeCursor = Math.min(cursor, Math.max(matches.length - 1, 0));
  const commit = (option: SearchSelectOption | undefined) => {
    if (!option) return;
    onChange(option.value);
    // 选中即结束本次搜索，下次打开回到完整列表。
    setQuery("");
    setCursor(0);
    setOpen(false);
  };
  // 打开时把光标放回当前值：否则按 Enter 会把选择改成列表第一项。
  const seedCursor = () => {
    const index = options.findIndex((option) => option.value === value);
    setCursor(Math.max(index, 0));
  };

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          // 关闭即放弃搜索：下次打开应该看到完整列表。
          setQuery("");
          return;
        }
        seedCursor();
      }}
    >
      <Popover.Trigger asChild>
        <button
          type="button"
          id={id}
          role="combobox"
          aria-label={label}
          aria-expanded={open}
          aria-controls={open && matches.length > 0 ? listId : undefined}
          className="multi-select-trigger search-select-trigger"
          disabled={disabled}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
              event.preventDefault();
              seedCursor();
              setOpen(true);
            }
          }}
        >
          {selected ? (
            <span className="search-select-value">{selected.label ?? selected.value}</span>
          ) : (
            <span className="multi-select-placeholder">{placeholder}</span>
          )}
          <ChevronDown className="multi-select-chevron" size={16} aria-hidden="true" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          className="multi-select-content multi-select-popover search-select-popover"
          aria-label={label}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            searchRef.current?.focus();
            // 选中项可能不在可视区：打开后把它带进视野。
            const selectedIndex = Math.max(
              options.findIndex((option) => option.value === value),
              0,
            );
            requestAnimationFrame(() => {
              document
                .getElementById(optionId(selectedIndex))
                ?.scrollIntoView?.({ block: "nearest" });
            });
          }}
        >
          <div className="multi-select-search-wrap">
            <Search size={15} className="multi-select-search-icon" aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              aria-label={searchPlaceholder}
              aria-controls={matches.length > 0 ? listId : undefined}
              aria-activedescendant={matches.length > 0 ? optionId(activeCursor) : undefined}
              className="multi-select-search"
              placeholder={searchPlaceholder}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setCursor(0);
                // 过滤后列表变短：滚动位置也回到顶部，否则高亮行可能在可视区外。
                const list = document.getElementById(listId);
                if (list) list.scrollTop = 0;
              }}
              onKeyDown={(event) => {
                // 输入法组字时的 Enter/方向键属于候选词选择，不能提交或移动光标。
                if (event.nativeEvent.isComposing) return;
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  const next = Math.min(activeCursor + 1, Math.max(matches.length - 1, 0));
                  setCursor(next);
                  // 列表可能比弹层高：键盘光标移出可视区时把它带进来。
                  document.getElementById(optionId(next))?.scrollIntoView?.({ block: "nearest" });
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  const next = Math.max(activeCursor - 1, 0);
                  setCursor(next);
                  document.getElementById(optionId(next))?.scrollIntoView?.({ block: "nearest" });
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  commit(matches[activeCursor]);
                }
              }}
            />
          </div>
          {matches.length === 0 ? (
            <p className="multi-select-empty">{emptyText}</p>
          ) : (
            <div id={listId} role="listbox" className="multi-select-list">
              {matches.map((option, index) => {
                const isSelected = option.value === value;
                return (
                  <button
                    key={option.value}
                    id={optionId(index)}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={isSelected}
                    data-focused={index === activeCursor ? true : undefined}
                    className="multi-select-option search-select-option"
                    // Keep the search focused so typing keeps filtering.
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseMove={() => setCursor(index)}
                    onClick={() => {
                      commit(option);
                    }}
                  >
                    <span className="multi-select-option-label">
                      {option.label ?? option.value}
                    </span>
                    {option.note && <small className="muted">{option.note}</small>}
                    {isSelected && (
                      <Check size={14} className="multi-select-option-check" aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
