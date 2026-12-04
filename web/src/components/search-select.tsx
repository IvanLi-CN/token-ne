import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronDown, Search } from "lucide-react";
import { useId, useRef, useState } from "react";

export interface SearchSelectOption {
  value: string;
  label?: string;
  note?: string;
}

/**
 * Single-select combobox with the same popover and search affordances as
 * MultiSelect. Used where the list is long enough that scanning is impractical
 * (for example IANA timezones).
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
  options: SearchSelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  id?: string;
}) {
  const generatedId = useId();
  const listId = `${generatedId}-list`;
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const normalized = query.trim().toLowerCase();
  const matches = normalized
    ? options.filter(
        (option) =>
          option.value.toLowerCase().includes(normalized) ||
          (option.label ?? "").toLowerCase().includes(normalized),
      )
    : options;
  const selected = options.find((option) => option.value === value);
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <Popover.Trigger asChild>
        <button
          id={id}
          type="button"
          role="combobox"
          aria-label={label}
          aria-expanded={open}
          aria-controls={open && matches.length > 0 ? listId : undefined}
          className="multi-select-trigger"
          disabled={disabled}
        >
          {value ? (
            <span className="multi-select-chips">
              <span className="multi-select-chip">
                <span className="multi-select-chip-label">{selected?.label ?? value}</span>
              </span>
            </span>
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
          className="multi-select-content"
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
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          {matches.length === 0 ? (
            <p className="multi-select-empty">{emptyText}</p>
          ) : (
            <div id={listId} role="listbox" className="multi-select-list">
              {matches.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role="option"
                  aria-selected={option.value === value}
                  className="multi-select-option"
                  onClick={() => {
                    onChange(option.value);
                    setQuery("");
                    setOpen(false);
                  }}
                >
                  <span className="multi-select-option-label">{option.label ?? option.value}</span>
                  {option.note && <small className="muted">{option.note}</small>}
                  {option.value === value && (
                    <Check size={14} className="multi-select-option-check" aria-hidden="true" />
                  )}
                </button>
              ))}
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
