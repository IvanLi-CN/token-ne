import { ArrowRight, Server } from "lucide-react";
import { useId } from "react";
import { PanelPopover } from "../../components/panel-popover";
import type { ConversationAffinity } from "./contract";

/**
 * Per-model affinity visibility on a working-set card (REQ-LIVE-010). The chip
 * carries only the effective target; the model name lives in the accessible
 * description and in the per-model panel, and the downstream key never appears.
 */

export const AFFINITY_UNKNOWN = "未知";
export const AFFINITY_NO_INFO = "无亲和信息";
export const AFFINITY_UNASSIGNED = "待分配";
export const AFFINITY_UNAVAILABLE = "不可用";
export const AFFINITY_BINDING_LOST = "绑定失效";

export type AffinityChipState =
  | "target"
  | "switch"
  | "switch-fault"
  | "unassigned"
  | "unavailable"
  | "unknown"
  | "no-info";

export interface AffinityChip {
  /** Empty for a conversation-wide state that belongs to no single model. */
  model: string;
  /** Visible chip text. Never the model name. */
  label: string;
  /** Left side of a switch, rendered as `old → new`. */
  from?: string;
  state: AffinityChipState;
  /** Accessible description; carries the model name. */
  description: string;
}

export interface AffinityPanelRow {
  model: string;
  target: string;
  unavailable: boolean;
  /** `old → new`, or `绑定失效 → new` for a fault takeover. */
  change?: string;
  tone: "plain" | "switch" | "fault";
}

export interface AffinityPanel {
  note?: string;
  rows: AffinityPanelRow[];
}

/** A target the server could not name is archived, deleted or unroutable. */

export function targetLabel(name?: string | null, id?: string | null) {
  if (name != null && name !== "") return name;
  return id != null && id !== "" ? AFFINITY_UNAVAILABLE : AFFINITY_UNASSIGNED;
}

function switchSides(affinity: ConversationAffinity) {
  const sw = affinity.switch;
  if (!sw) return null;
  const to = targetLabel(sw.to_upstream_name, sw.to_upstream_id);
  const from =
    sw.reason === "fault_failover"
      ? AFFINITY_BINDING_LOST
      : targetLabel(sw.from_upstream_name, sw.from_upstream_id);
  return { from, to, reason: sw.reason };
}

export function affinityChips(affinity: ConversationAffinity[] | null | undefined): AffinityChip[] {
  // A missing payload and a null snapshot are equally "we cannot say": an older
  // core, or a tick whose snapshot failed.
  if (!affinity) {
    return [
      { model: "", label: AFFINITY_UNKNOWN, state: "unknown", description: "亲和快照不可用" },
    ];
  }
  if (affinity.length === 0) {
    return [
      {
        model: "",
        label: AFFINITY_NO_INFO,
        state: "no-info",
        description: "该会话没有亲和信息",
      },
    ];
  }
  return [...affinity]
    .sort((left, right) => left.model.localeCompare(right.model))
    .map((entry) => {
      const change = switchSides(entry);
      if (change) {
        return {
          model: entry.model,
          label: change.to,
          from: change.from,
          state: change.reason === "fault_failover" ? "switch-fault" : "switch",
          description: `${entry.model} · ${change.from} → ${change.to}`,
        };
      }
      if (entry.source === "fresh") {
        return {
          model: entry.model,
          label: AFFINITY_UNASSIGNED,
          state: "unassigned",
          description: `${entry.model} · ${AFFINITY_UNASSIGNED}`,
        };
      }
      if (entry.effective_upstream_name == null || entry.effective_upstream_name === "") {
        return {
          model: entry.model,
          label: AFFINITY_UNAVAILABLE,
          state: "unavailable",
          description: `${entry.model} · 目标上游不可用`,
        };
      }
      return {
        model: entry.model,
        label: entry.effective_upstream_name,
        state: "target",
        description: `${entry.model} · ${entry.effective_upstream_name}`,
      };
    });
}

/** One panel line per model: model name, effective target, pending switch. */
export function affinityPanel(affinity: ConversationAffinity[] | null | undefined): AffinityPanel {
  if (!affinity) return { note: "亲和快照不可用", rows: [] };
  if (affinity.length === 0) return { note: "该会话没有亲和信息", rows: [] };
  return {
    rows: [...affinity]
      .sort((left, right) => left.model.localeCompare(right.model))
      .map((entry) => {
        const change = switchSides(entry);
        const named = entry.effective_upstream_name != null && entry.effective_upstream_name !== "";
        const target =
          entry.source === "fresh"
            ? AFFINITY_UNASSIGNED
            : targetLabel(entry.effective_upstream_name, entry.effective_upstream_id);
        return {
          model: entry.model,
          target,
          unavailable: !named && entry.source !== "fresh",
          change: change ? `${change.from} → ${change.to}` : undefined,
          tone: change?.reason === "fault_failover" ? "fault" : change ? "switch" : "plain",
        } satisfies AffinityPanelRow;
      }),
  };
}

function AffinityPanelBody({ affinity }: { affinity: AffinityPanel }) {
  return (
    <div className="affinity-panel">
      <p className="affinity-panel-title">亲和</p>
      {affinity.rows.length === 0 ? (
        <p className="muted">{affinity.note}</p>
      ) : (
        <dl className="affinity-panel-rows">
          {affinity.rows.map((row) => (
            <div key={row.model} className="affinity-panel-row">
              <dt className="live-mono">{row.model}</dt>
              <dd>
                <span className={row.unavailable ? "muted" : undefined}>{row.target}</span>
                {row.change && (
                  <span
                    className={row.tone === "fault" ? "affinity-change-fault" : "affinity-change"}
                  >
                    {row.change}
                  </span>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

export function ConversationAffinitySummary({
  affinity,
}: {
  affinity: ConversationAffinity[] | null | undefined;
}) {
  const chips = affinityChips(affinity);
  const body = affinityPanel(affinity);
  // A `<button>` renders its descendants as presentational, so the per-chip
  // text below can only reach assistive tech through the row's description:
  // point the control at those same nodes instead of restating them
  // (REQ-LIVE-010).
  const describedBy = useId();
  return (
    <PanelPopover
      side="bottom"
      align="start"
      label="各模型的有效亲和目标"
      content={<AffinityPanelBody affinity={body} />}
    >
      <button
        type="button"
        className="affinity-chips"
        aria-label="各模型的有效亲和目标"
        aria-describedby={chips.map((_, index) => `${describedBy}-${index}`).join(" ")}
      >
        {chips.map((chip, index) => (
          <span
            key={`${chip.model}-${chip.state}`}
            className={`upstream-chip affinity-chip affinity-chip-${chip.state}`}
          >
            <Server size={12} aria-hidden="true" />
            <span className="sr-only" id={`${describedBy}-${index}`}>
              {chip.description}
            </span>
            {chip.from && (
              <>
                <span className="upstream-chip-label">{chip.from}</span>
                <ArrowRight size={12} aria-hidden="true" />
              </>
            )}
            <span className="upstream-chip-label">{chip.label}</span>
          </span>
        ))}
      </button>
    </PanelPopover>
  );
}
