import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown } from "lucide-react";
import { StatusBadge } from "../../components/primitives";
import type { Ledger } from "../../lib/api";
import { formatPrice } from "../../lib/format";

/** Sentinel item that expands the inline create form instead of a selection. */
const NEW_LEDGER_VALUE = "__new_ledger__";

/** The controlled source row mapped to the ledger's global scope. */
function ledgerSourceLabel(ledger: Ledger): string {
  const global = ledger.global_scope;
  if (!global?.source_model_id) return "全局未映射价格源";
  return global.source_id
    ? `${global.source_id} / ${global.source_model_id}`
    : global.source_model_id;
}

/** The price the ledger's global scope actually prices at; overrides are counts. */
function ledgerPriceLabel(ledger: Ledger): string {
  const current = ledger.global_scope?.current;
  if (!current) return "当前无生效价格";
  return `输入 ${formatPrice(current.input_usd_per_mtok)} · 输出 ${formatPrice(current.output_usd_per_mtok)}`;
}

function LockBadge({ locked }: { locked: boolean }) {
  return (
    <StatusBadge tone={locked ? "warning" : "neutral"}>{locked ? "已锁定" : "未锁定"}</StatusBadge>
  );
}

/**
 * The model edit page's one ledger control. It lists unarchived ledgers with
 * their global source row, current price, override/mapping/bound-model counts
 * and lock state, and ends with the inline create entry.
 */
export function LedgerPicker({
  ledgers,
  value,
  boundLedgerId,
  disabled,
  onSelect,
  onCreate,
}: {
  ledgers: Ledger[];
  value: string | undefined;
  /** The ledger the server currently has bound; marked, not preselected. */
  boundLedgerId: string | undefined;
  disabled?: boolean;
  onSelect: (ledgerId: string) => void;
  onCreate: () => void;
}) {
  const selected = ledgers.find((ledger) => ledger.ledger_id === value);
  return (
    <SelectPrimitive.Root
      value={value ?? ""}
      onValueChange={(next) => {
        if (next === NEW_LEDGER_VALUE) onCreate();
        else onSelect(next);
      }}
      disabled={disabled}
    >
      <SelectPrimitive.Trigger className="input select-trigger" aria-label="价格台账">
        <span className="flex min-w-0 flex-col items-start">
          <span className="truncate">
            {selected ? selected.name : value ? value : "未绑定价格台账"}
          </span>
          {selected && <span className="muted text-xs">{ledgerPriceLabel(selected)}</span>}
        </span>
        <SelectPrimitive.Icon className="select-icon">
          <ChevronDown size={16} aria-hidden="true" />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content position="popper" sideOffset={4} className="select-content">
          <SelectPrimitive.Viewport>
            {ledgers.map((ledger) => (
              <SelectPrimitive.Item
                key={ledger.ledger_id}
                value={ledger.ledger_id}
                className="select-item"
              >
                <div className="flex min-w-0 flex-col gap-0.5 text-left">
                  <span className="flex flex-wrap items-center gap-2">
                    <SelectPrimitive.ItemText>{ledger.name}</SelectPrimitive.ItemText>
                    <LockBadge locked={ledger.locked} />
                    {ledger.ledger_id === boundLedgerId && (
                      <StatusBadge tone="success">当前绑定</StatusBadge>
                    )}
                  </span>
                  <span className="muted text-xs">{ledgerSourceLabel(ledger)}</span>
                  <span className="muted text-xs">{ledgerPriceLabel(ledger)}</span>
                  <span className="muted text-xs">
                    上游覆盖 {Math.max(0, ledger.scope_count - 1)} · 价格源映射{" "}
                    {ledger.mapping_count} · 绑定模型 {ledger.bound_model_count}
                  </span>
                </div>
                <SelectPrimitive.ItemIndicator className="select-indicator">
                  <Check size={14} aria-hidden="true" />
                </SelectPrimitive.ItemIndicator>
              </SelectPrimitive.Item>
            ))}
            <SelectPrimitive.Item value={NEW_LEDGER_VALUE} className="select-item">
              <SelectPrimitive.ItemText>新建价格台账…</SelectPrimitive.ItemText>
            </SelectPrimitive.Item>
          </SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}
