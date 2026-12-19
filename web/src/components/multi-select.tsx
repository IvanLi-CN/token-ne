import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { useId, useRef, useState } from "react";

export interface MultiSelectOption {
  value: string;
  label?: string;
  note?: string;
  /** Hidden text that still participates in search (for example a record ID). */
  keywords?: string;
}

/**
 * Multi-select combobox shared by console forms.
 *
 * The trigger owns the selection as removable chips; the search field lives at
 * the top of the popover and is focused whenever the list opens. Selection is
 * staged in the caller, so the popover stays open for consecutive choices.
 */
export function MultiSelect({
  label,
  options,
  selected,
  onToggle,
  query,
  onQueryChange,
  placeholder = "选择…",
  searchPlaceholder = "搜索…",
  emptyText = "没有匹配的选项",
  className = "",
  contentClassName = "",
}: {
  label: string;
  options: MultiSelectOption[];
  selected: string[];
  onToggle: (value: string) => void;
  query: string;
  onQueryChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  className?: string;
  contentClassName?: string;
}) {
  const id = useId();
  const listId = `${id}-list`;
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const normalized = query.trim().toLowerCase();
  const matches = normalized
    ? options.filter((option) =>
        `${option.label ?? option.value} ${option.note ?? ""} ${option.keywords ?? ""}`
          .toLowerCase()
          .includes(normalized),
      )
    : options;
  const labelFor = (value: string) =>
    options.find((option) => option.value === value)?.label ?? value;

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <div
          role="combobox"
          tabIndex={0}
          aria-label={label}
          aria-expanded={open}
          aria-controls={open && matches.length > 0 ? listId : undefined}
          className={`multi-select-trigger ${className}`.trim()}
          onKeyDown={(event) => {
            // Chip remove buttons live inside this trigger; let their own
            // Enter/Space activate removal instead of opening the popover.
            if (event.target !== event.currentTarget) return;
            if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
              event.preventDefault();
              setOpen(true);
            }
          }}
        >
          {selected.length === 0 ? (
            <span className="multi-select-placeholder">{placeholder}</span>
          ) : (
            <span className="multi-select-chips">
              {selected.map((value) => (
                <span key={value} className="multi-select-chip">
                  <span className="multi-select-chip-label">{labelFor(value)}</span>
                  <button
                    type="button"
                    className="multi-select-chip-remove"
                    aria-label={`移除 ${labelFor(value)}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onToggle(value);
                    }}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </span>
              ))}
            </span>
          )}
          <ChevronDown className="multi-select-chevron" size={16} aria-hidden="true" />
        </div>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          className={`multi-select-content multi-select-popover ${contentClassName}`.trim()}
          aria-label={label}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            searchRef.current?.focus();
          }}
        >
          <div className="multi-select-search-wrap">
            <Search size={15} className="multi-select-search-icon" aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              aria-label={searchPlaceholder}
              className="multi-select-search"
              placeholder={searchPlaceholder}
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
            />
          </div>
          {matches.length === 0 ? (
            <p className="multi-select-empty">{emptyText}</p>
          ) : (
            <div
              id={listId}
              role="listbox"
              aria-multiselectable="true"
              className="multi-select-list"
            >
              {matches.map((option) => {
                const active = selected.includes(option.value);
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className="multi-select-option"
                    // Keep the search focused so consecutive choices stay keyboard-friendly.
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onToggle(option.value)}
                  >
                    <code className="multi-select-option-label">
                      {option.label ?? option.value}
                    </code>
                    {option.note && <small className="muted">{option.note}</small>}
                    {active && (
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
