import { Check, ChevronDown } from "lucide-react";
import { type RefObject, useContext, useEffect, useRef, useState } from "react";
import {
  Button as AriaButton,
  ComboBox,
  ComboBoxStateContext,
  Input,
  ListBox,
  ListBoxItem,
  ListLayout,
  Popover,
  Virtualizer,
} from "react-aria-components";

export interface SearchSelectOption {
  value: string;
  label?: string;
  note?: string;
}

/** Row metrics for the virtualized list; keep in sync with `.multi-select-option`. */
const ROW_SIZE = 34;
const ROW_GAP = 1;
const ROW_STRIDE = ROW_SIZE + ROW_GAP;

/**
 * Single-select combobox for option lists too long to scan, built on React
 * Aria's ComboBox: the trigger is the search field, arrow keys move a virtual
 * focus through the popover list, Enter selects and Escape closes. A single
 * value stays plain text — chips belong to MultiSelect.
 */
export function SearchSelect({
  label,
  value,
  options,
  onChange,
  placeholder = "选择…",
  emptyText = "没有匹配的选项",
  disabled = false,
  id,
}: {
  label: string;
  value: string;
  options: SearchSelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  emptyText?: string;
  disabled?: boolean;
  id?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <ComboBox
      className="search-select"
      aria-label={label}
      isDisabled={disabled}
      selectedKey={value || null}
      onSelectionChange={(key) => {
        if (key !== null) onChange(String(key));
      }}
      allowsEmptyCollection
      // Opening keeps the current value selected so typing replaces it.
      onOpenChange={(open, trigger) => {
        if (open && trigger !== "input") inputRef.current?.select();
      }}
    >
      <ComboBoxField
        inputRef={inputRef}
        id={id}
        value={value}
        options={options}
        placeholder={placeholder}
        emptyText={emptyText}
      />
    </ComboBox>
  );
}

/** RAC exposes the combobox state only to descendants, so the field lives here. */
function ComboBoxField({
  inputRef,
  id,
  value,
  options,
  placeholder,
  emptyText,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  id?: string;
  value: string;
  options: SearchSelectOption[];
  placeholder: string;
  emptyText: string;
}) {
  const state = useContext(ComboBoxStateContext);
  const [listEl, setListEl] = useState<HTMLDivElement | null>(null);
  const open = state?.isOpen ?? false;
  const selectedIndex = options.findIndex((option) => option.value === value);
  const selectedIndexRef = useRef(selectedIndex);
  useEffect(() => {
    selectedIndexRef.current = selectedIndex;
  });
  useEffect(() => {
    if (!open || !listEl) return;
    // RAC focuses the selected key on open but can skip bringing it into view,
    // so scroll the current value into the list once the popover has laid out.
    const frame = requestAnimationFrame(() => {
      listEl.scrollTop = Math.max(0, selectedIndexRef.current) * ROW_STRIDE;
    });
    return () => cancelAnimationFrame(frame);
  }, [open, listEl]);
  const wasOpen = useRef(false);
  useEffect(() => {
    // Only a close transition reverts: a chevron press closes without
    // committing, while a focused field that is still closed must keep typing.
    if (!state) return;
    if (state.isOpen) {
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    state.revert();
  }, [state]);
  return (
    <>
      <Input
        ref={inputRef}
        id={id}
        className="search-select-input"
        placeholder={placeholder}
        onClick={() => {
          // Reopening after a selection keeps the field focused, so a click on
          // the field must open the list explicitly.
          if (!state?.isOpen) state?.open(null, "manual");
        }}
      />
      <AriaButton className="search-select-chevron" aria-label="展开选项">
        <ChevronDown size={16} aria-hidden="true" />
      </AriaButton>
      <Popover className="multi-select-content search-select-popover" offset={4}>
        <Virtualizer layout={ListLayout} layoutOptions={{ rowSize: ROW_SIZE, gap: ROW_GAP }}>
          <ListBox
            ref={setListEl}
            className="multi-select-list"
            renderEmptyState={() => <p className="multi-select-empty">{emptyText}</p>}
          >
            {options.map((option) => (
              <ListBoxItem
                key={option.value}
                id={option.value}
                textValue={option.label ?? option.value}
                className="multi-select-option search-select-option"
              >
                <span className="multi-select-option-label">{option.label ?? option.value}</span>
                {option.note && <small className="muted">{option.note}</small>}
                <Check size={14} className="multi-select-option-check" aria-hidden="true" />
              </ListBoxItem>
            ))}
          </ListBox>
        </Virtualizer>
      </Popover>
    </>
  );
}
