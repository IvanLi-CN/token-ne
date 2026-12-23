import * as Popover from "@radix-ui/react-popover";
import {
  ChartColumn,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDollarSign,
  CircleX,
  Clock,
  Copy,
  Database,
  Gauge,
  MoreVertical,
  Network,
  Timer,
  Zap,
} from "lucide-react";
import { type KeyboardEvent, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { Button } from "../../components/primitives";
import { Tooltip } from "../../components/tooltip";
import { displayMoney, displayNumber } from "../overview/usage";
import { outcomeLabel, outcomeTone } from "../requests/api";
import { upstreamDetailPath, upstreamDetailSourceState } from "../upstreams/paths";
import { AdaptiveValue } from "./adaptive-value";
import { useLiveTopic } from "./context";
import type {
  ActiveRecord,
  LiveConversation,
  LiveRecord,
  LiveUpstreamCard,
  LiveUpstreamRecentInvocation,
} from "./contract";
import { ConversationAffinitySummary } from "./conversation-affinity-summary";
import { conversationDetailPath } from "./detail-paths";
import { egressPoolLabel, egressPoolTone } from "./format";
import { activeElapsedMs } from "./records-stream";
import { inflightStatus, type UnknownTracker, useUnknownSince } from "./use-unknown-since";

/* */
/* Shared readouts: the compact time, latency and token shapes the      */
/* reference cards use.                                                */
/* */

/** `HH:MM:SS`, the slot row's leading stamp. */
function timeOfDay(at: string): string {
  return new Date(at).toLocaleTimeString("zh-CN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** `MM/DD HH:MM:SS`, the card header's stamp. */
function dateTimeShort(at: string): string {
  const date = new Date(at);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}/${day} ${timeOfDay(at)}`;
}

/** A call's duration reads in seconds once it leaves the millisecond scale: `0.9s`. */
function durationLabel(ms: number | null | undefined): string {
  if (ms == null) return "—";
  if (ms < 100) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${(ms / 60_000).toFixed(1)}m`;
}

/** Latency tiles stay in milliseconds until a second: `720ms`, `1.2s`. */
function ttftLabel(ms: number | null | undefined): string {
  if (ms == null) return "—";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  return `${(ms / 1_000).toFixed(1)}s`;
}

/** Big totals read short (`180M`); the tooltip keeps the exact number. */
function compactNumber(value: number | null | undefined): string {
  if (value == null) return "—";
  if (Math.abs(value) >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 100_000) return `${(value / 1_000).toFixed(1)}K`;
  return displayNumber(value);
}

/** Compact dollar form for the card's inline readings: `$0.0157`. */
function dollarLabel(amount: number | null | undefined, digits: number): string {
  const money = displayMoney(amount, digits);
  return money.startsWith("US$") ? `$${money.slice(3)}` : money;
}

/** Card-level cost readings keep cents readable without hiding sub-cent spend. */
function cardCostLabel(amount: number | null | undefined): string {
  if (amount == null) return "—";
  const magnitude = Math.abs(amount);
  if (magnitude === 0) return dollarLabel(0, 2);
  if (magnitude < 0.0001) return `${amount < 0 ? "-" : ""}<$0.0001`;
  if (magnitude < 0.01) return dollarLabel(amount, 4);
  return dollarLabel(amount, 2);
}

/** The endpoint badge reads the protocol, not the route's full path. */
function endpointLabel(endpoint: string | null | undefined): string | null {
  if (!endpoint) return null;
  const value = endpoint.toLowerCase();
  if (value.includes("responses")) return "Responses";
  if (value.includes("messages")) return "Messages";
  if (value.includes("chat")) return "Chat";
  if (value.includes("completions")) return "Completions";
  return endpoint;
}

/** Cache hit rate needs both sides of the division, never one known side. */
function hitRatio(
  input: number | null | undefined,
  cached: number | null | undefined,
): number | null {
  if (input == null || cached == null || input <= 0) return null;
  return cached / input;
}

function hitRateLabel(
  input: number | null | undefined,
  cached: number | null | undefined,
): string | null {
  const ratio = hitRatio(input, cached);
  if (ratio == null) return null;
  return `${(ratio * 100).toFixed(1)}%`;
}

/** A low hit rate is a warning in itself: under 50% reads as error, under 90% as warning. */
function hitTone(ratio: number | null): "neutral" | "warning" | "error" {
  if (ratio == null) return "neutral";
  if (ratio < 0.5) return "error";
  if (ratio < 0.9) return "warning";
  return "neutral";
}

/** Cost reads loud only when a single call is expensive: over 10¢ warns, over 50¢ errors. */
function costTone(cost: number | null | undefined): "neutral" | "warning" | "error" {
  if (cost == null) return "neutral";
  if (cost > 0.5) return "error";
  if (cost > 0.1) return "warning";
  return "neutral";
}

function OutcomeIcon({ outcome }: { outcome: string }) {
  if (outcome === "success") return <CircleCheck size={15} aria-hidden="true" />;
  if (outcome === "aborted" || outcome === "client_disconnected") {
    return <CircleAlert size={15} aria-hidden="true" />;
  }
  return <CircleX size={15} aria-hidden="true" />;
}

function OutcomeStatus({ outcome }: { outcome: string }) {
  return (
    <span className={`live-status-icon is-${outcomeTone(outcome)}`}>
      <OutcomeIcon outcome={outcome} />
      <span className="sr-only">{outcomeLabel(outcome)}</span>
    </span>
  );
}

/** `Hit X% · Token N · $cost`, the one summary line every call row ends with. */
function UsageSummary({
  input,
  cached,
  totalTokens,
  cost,
}: {
  input: number | null | undefined;
  cached: number | null | undefined;
  totalTokens: number | null | undefined;
  cost: number | null | undefined;
}) {
  const ratio = hitRatio(input, cached);
  const hit = ratio == null ? null : `${(ratio * 100).toFixed(1)}%`;
  return (
    <span className="live-usage-summary">
      {hit ? (
        <>
          <span className={`live-tone-${hitTone(ratio)}`}>Hit {hit}</span>
          <span className="live-sep" aria-hidden="true">
            ·
          </span>
        </>
      ) : null}
      <span>Token {displayNumber(totalTokens)}</span>
      <span className="live-sep" aria-hidden="true">
        ·
      </span>
      <span className={`live-tone-${costTone(cost)}`}>{dollarLabel(cost, 4)}</span>
    </span>
  );
}

/* */
/* Conversation card                                                   */
/* */

function TokenBreakdown({ conversation }: { conversation: LiveConversation }) {
  const rows: Array<[string, number | null | undefined]> = [
    ["总 Token", conversation.total_tokens],
    ["输入", conversation.input_tokens],
    ["缓存读", conversation.cached_input_tokens],
    ["缓存写", conversation.cache_write_tokens],
    ["输出", conversation.output_tokens],
    ["推理", conversation.reasoning_tokens],
  ];
  return (
    <div className="live-composition">
      <p className="font-medium">Token 构成</p>
      <dl>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{displayNumber(value)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

type CallRow<T> =
  | { kind: "inflight"; key: string; identity: string; record: ActiveRecord }
  | { kind: "terminal"; key: string; identity: string; record: T };

function activeStartMs(record: ActiveRecord): number {
  if (!record.started_at) return 0;
  const at = Date.parse(record.started_at);
  return Number.isNaN(at) ? 0 : at;
}

function terminalStartMs(record: { occurred_at: string; duration_ms?: number | null }): number {
  const at = Date.parse(record.occurred_at);
  if (Number.isNaN(at)) return 0;
  const duration = record.duration_ms;
  return typeof duration === "number" && Number.isFinite(duration) && duration > 0
    ? at - duration
    : at;
}

function terminalStartedAt(record: { occurred_at: string; duration_ms?: number | null }): string {
  const at = terminalStartMs(record);
  return at > 0 ? new Date(at).toISOString() : record.occurred_at;
}

function mergeCallRows<
  T extends {
    event_id: string;
    request_id: string;
    occurred_at: string;
    duration_ms?: number | null;
  },
>(
  active: readonly ActiveRecord[],
  terminal: readonly T[],
  matchActive: (record: ActiveRecord) => boolean,
  matchTerminal: (record: T) => boolean,
  terminalLimit: number,
): CallRow<T>[] {
  const terminalRows: CallRow<T>[] = [];
  const seenTerminal = new Set<string>();
  for (const record of terminal) {
    if (!matchTerminal(record)) continue;
    const identity = record.request_id || record.event_id;
    if (seenTerminal.has(identity)) continue;
    seenTerminal.add(identity);
    if (terminalRows.length < terminalLimit) {
      terminalRows.push({
        kind: "terminal",
        key: `terminal:${record.event_id}`,
        identity,
        record,
      });
    }
  }
  const inflightRows: CallRow<T>[] = active
    .filter((record) => matchActive(record) && !seenTerminal.has(record.request_id))
    .map((record) => ({
      kind: "inflight" as const,
      key: `inflight:${record.request_id}`,
      identity: record.request_id,
      record,
    }));
  return [...inflightRows, ...terminalRows].sort((left, right) => {
    const leftAt =
      left.kind === "inflight" ? activeStartMs(left.record) : terminalStartMs(left.record);
    const rightAt =
      right.kind === "inflight" ? activeStartMs(right.record) : terminalStartMs(right.record);
    const byTime = rightAt - leftAt;
    return byTime !== 0 ? byTime : left.identity.localeCompare(right.identity);
  });
}

function ConversationSlot({ row, tracker }: { row: CallRow<LiveRecord>; tracker: UnknownTracker }) {
  if (row.kind === "inflight") {
    const record = row.record;
    const status = inflightStatus(record, tracker);
    const model = record.resolved_model ?? record.requested_model ?? "—";
    const elapsed = record.unknown ? null : activeElapsedMs(record, tracker.now);
    return (
      <div className="live-conv-slot is-inflight">
        <div className="live-slot-top">
          <time className="live-slot-time live-mono" dateTime={record.started_at ?? undefined}>
            {record.started_at ? timeOfDay(record.started_at) : "—"}
          </time>
          <span className="live-slot-model" title={model}>
            {model}
          </span>
          <span className="live-slot-readings">
            <span className="live-chip">{status.label}</span>
            <span className="live-latency">
              <Timer size={13} aria-hidden="true" />
              <span className="sr-only">已耗时 </span>
              {durationLabel(elapsed)}
            </span>
          </span>
        </div>
        <div className="live-slot-bottom">
          <span className="live-slot-upstream" title={record.upstream_id ?? "待分配"}>
            {record.upstream_id ?? "待分配"}
          </span>
          <span className="live-usage-summary">
            <span className="live-mono">{record.request_id}</span>
            <span className="live-sep" aria-hidden="true">
              ·
            </span>
            <span>TTFT {ttftLabel(record.ttft_ms)}</span>
            <span className="live-sep" aria-hidden="true">
              ·
            </span>
            <span>尝试 {displayNumber(record.attempt_count)}</span>
            <span className="live-sep" aria-hidden="true">
              ·
            </span>
            <span>Token —</span>
            <span className="live-sep" aria-hidden="true">
              ·
            </span>
            <span>费用 —</span>
          </span>
        </div>
      </div>
    );
  }
  const record = row.record;
  const model = record.resolved_model ?? record.requested_model ?? "—";
  const endpoint = endpointLabel(record.endpoint);
  const upstream = record.upstream_name ?? record.upstream_id ?? "未知上游";
  const latency = record.duration_ms ?? record.ttft_ms ?? null;
  const startedAt = terminalStartedAt(record);
  return (
    <div className="live-conv-slot">
      <div className="live-slot-top">
        <time className="live-slot-time live-mono" dateTime={startedAt}>
          {timeOfDay(startedAt)}
        </time>
        <span className="live-slot-model" title={model}>
          {model}
        </span>
        <span className="live-slot-readings">
          <OutcomeStatus outcome={record.outcome} />
          {endpoint ? <span className="live-chip live-chip-endpoint">{endpoint}</span> : null}
          <span className="live-latency">
            <Timer size={13} aria-hidden="true" />
            <span className="sr-only">耗时 </span>
            {durationLabel(latency)}
          </span>
        </span>
      </div>
      <div className="live-slot-bottom">
        <span className="live-slot-upstream" title={upstream}>
          {upstream}
        </span>
        <UsageSummary
          input={record.input_tokens}
          cached={record.cached_input_tokens}
          totalTokens={record.total_tokens}
          cost={record.cost_usd}
        />
      </div>
      {record.error_code || record.error_class ? (
        <p className="live-slot-error">{record.error_code ?? record.error_class}</p>
      ) : null}
    </div>
  );
}

export function ConversationCard({
  conversation,
  detailSearch = "",
}: {
  conversation: LiveConversation;
  detailSearch?: string;
}) {
  const navigate = useNavigate();
  const [moreOpen, setMoreOpen] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const moreRef = useRef<HTMLButtonElement>(null);
  const recent = conversation.recent ?? [];
  const hasRecent = conversation.recent !== undefined;
  const activeTopic = useLiveTopic("live.active");
  const activeRecords = activeTopic.payload?.records ?? [];
  const tracker = useUnknownSince(activeRecords);
  const conversationPrompt = conversation.prompt_cache_key;
  const hasConversationPrompt =
    typeof conversationPrompt === "string" && conversationPrompt.length > 0;
  const matchesActive = (record: ActiveRecord) =>
    hasConversationPrompt &&
    record.prompt_cache_key === conversationPrompt &&
    (record.downstream_key_id ?? null) === (conversation.downstream_key_id ?? null);
  const matchesTerminal = (record: LiveRecord) =>
    hasConversationPrompt &&
    record.prompt_cache_key === conversationPrompt &&
    (record.downstream_key_id ?? null) === (conversation.downstream_key_id ?? null);
  const matchingActive = activeRecords.filter(matchesActive);
  const callRows = mergeCallRows(matchingActive, recent, matchesActive, matchesTerminal, 3);
  const inflightRecords: ActiveRecord[] = [];
  for (const row of callRows) {
    if (row.kind === "inflight") inflightRecords.push(row.record);
  }
  const inflightCount = inflightRecords.filter((record) => !record.unknown).length;
  const inflightPhases = inflightRecords.reduce(
    (counts, record) => {
      if (record.unknown) return counts;
      const phase = record.phase ?? "requesting";
      counts[phase] = (counts[phase] ?? 0) + 1;
      return counts;
    },
    {} as Record<string, number>,
  );
  const lastActivityMs = Math.max(
    ...inflightRecords.map((record) => activeStartMs(record)),
    ...recent.map((record) => {
      const at = Date.parse(record.occurred_at);
      return Number.isNaN(at) ? 0 : at;
    }),
    conversation.last_at ? Date.parse(conversation.last_at) || 0 : 0,
  );
  const lastActivityAt =
    Number.isFinite(lastActivityMs) && lastActivityMs > 0
      ? new Date(lastActivityMs).toISOString()
      : null;
  const detailPath = conversationDetailPath(conversation);
  const detailHref = detailPath ? `${detailPath}${detailSearch}` : null;
  const promptCacheKey = conversation.prompt_cache_key ?? null;
  const failed = conversation.failure_requests > 0;

  const openDetail = () => {
    if (detailHref) navigate(detailHref);
  };
  // The card is one link plus its controls: the link is the whole-card hit
  // target and the chips row and the menu live outside it, so no link contains
  // an interactive descendant (REQ-LIVE-010, REQ-LIVE-018). The
  // anchor carries the pointer path; this handler covers the keyboard.
  const openFromKey = (event: KeyboardEvent<HTMLAnchorElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    openDetail();
  };
  const copyPromptCacheKey = () => {
    setMoreOpen(false);
    if (!promptCacheKey) return;
    const written = navigator.clipboard?.writeText(promptCacheKey);
    if (!written) {
      setCopyState("failed");
      return;
    }
    void written.then(
      () => setCopyState("copied"),
      () => setCopyState("failed"),
    );
  };

  return (
    // `relative` is the containing block of the stretched link below: without
    // it the link would cover whatever ancestor happens to be positioned.
    <article className={`live-conversation${detailPath ? " is-navigable" : ""} relative`}>
      {detailHref && (
        <Link
          to={detailHref}
          className="absolute inset-0 rounded-[18px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--accent)]"
          aria-label={`打开会话 ${promptCacheKey} 详情`}
          onKeyDown={openFromKey}
        />
      )}
      {/* Only the interactive clusters sit above the stretched link; the title
          and the badge stay under it, so clicking the conversation name opens
          the detail page like the rest of the card (REQ-LIVE-010). */}
      <header className="live-conv-head">
        <div className="live-conv-identity">
          <h3 className="live-conv-title live-mono">
            {conversation.prompt_cache_key ?? conversation.key}
          </h3>
          {conversation.title ? <p className="muted text-xs">{conversation.title}</p> : null}
          {conversation.source === "omp" || conversation.status ? (
            <div className="flex flex-wrap items-center gap-1">
              {conversation.source === "omp" ? <span className="live-badge">OMP</span> : null}
              {conversation.status ? (
                <span className="live-badge">
                  {statusText(conversation.status, conversation.status_inferred === true)}
                </span>
              ) : null}
            </div>
          ) : null}
          <div className="relative z-10 live-conv-affinity">
            <ConversationAffinitySummary affinity={conversation.affinity} />
          </div>
        </div>
        <div className="relative z-10 live-conv-head-right">
          {inflightCount > 0 ? (
            <Tooltip
              content={`排队中 ${inflightPhases.queued ?? 0} · 请求上游 ${inflightPhases.requesting ?? 0} · 响应中 ${inflightPhases.responding ?? 0}`}
            >
              <span className="live-metric-inline is-secondary">
                <strong className="live-mono">{inflightCount}</strong>
                <span className="live-metric-unit">在途</span>
              </span>
            </Tooltip>
          ) : null}
          <time className="live-conv-stamp live-mono" dateTime={lastActivityAt ?? undefined}>
            {lastActivityAt ? dateTimeShort(lastActivityAt) : "—"}
          </time>
          <span
            className={`live-status-icon is-${failed ? "warning" : "success"}`}
            title={`成功 ${conversation.success_requests} · 失败 ${conversation.failure_requests}`}
          >
            <OutcomeIcon outcome={failed ? "local_error" : "success"} />
            <span className="sr-only">{failed ? "含失败" : "全部成功"}</span>
          </span>
          <Popover.Root open={moreOpen} onOpenChange={setMoreOpen}>
            <Tooltip content="更多会话操作" side="bottom">
              <Popover.Trigger asChild>
                <Button
                  ref={moreRef}
                  variant="secondary"
                  ghost
                  icon
                  className="live-icon-button button-compact"
                  aria-label="更多会话操作"
                >
                  <MoreVertical size={15} aria-hidden="true" />
                </Button>
              </Popover.Trigger>
            </Tooltip>
            <Popover.Portal>
              <Popover.Content
                className="conversation-actions-content"
                align="end"
                sideOffset={6}
                aria-label="会话操作"
              >
                {/* The affinity panel is the detail page: one address, no
                      component-local dialog to lose on refresh (REQ-LIVE-029). */}
                <button
                  type="button"
                  className="conversation-action"
                  disabled={detailPath === null}
                  onClick={() => {
                    setMoreOpen(false);
                    openDetail();
                  }}
                >
                  <Network size={14} aria-hidden="true" />
                  亲和
                </button>
                <button
                  type="button"
                  className="conversation-action"
                  disabled={promptCacheKey === null}
                  onClick={copyPromptCacheKey}
                >
                  <Copy size={14} aria-hidden="true" />
                  复制会话键
                </button>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
        </div>
      </header>
      {copyState === "idle" ? null : (
        <p className="muted text-xs" role="status">
          {copyState === "copied" ? "已复制会话键。" : "复制失败，请手动选择会话键。"}
        </p>
      )}
      <dl className="live-conv-figures">
        <div className="live-summary-cell">
          <dt>请求</dt>
          <dd>
            <span className="live-summary-value live-mono">{conversation.requests}</span>
            <span
              className={conversation.failure_requests > 0 ? "live-summary-fail" : "muted text-xs"}
            >
              成功 {conversation.success_requests} · 失败 {conversation.failure_requests}
            </span>
          </dd>
        </div>
        <div className="live-summary-cell">
          <dt>Token</dt>
          <dd className="relative z-10">
            <Tooltip content={<TokenBreakdown conversation={conversation} />}>
              <span className="live-summary-value live-mono">
                <AdaptiveValue value={conversation.total_tokens} tooltip={false} />
              </span>
            </Tooltip>
            <span className="muted text-xs">
              缓存率{" "}
              {hitRateLabel(
                conversation.input_tokens_paired,
                conversation.cached_input_tokens_paired,
              ) ?? "—"}
            </span>
          </dd>
        </div>
        <div className="live-summary-cell">
          <dt>成本</dt>
          <dd>
            <span className="live-summary-value live-mono">
              {displayMoney(conversation.cost_usd, 4)}
            </span>
            {(conversation.cost_known_requests ?? 0) > 0 ? (
              <span className="muted text-xs">已知成本 {conversation.cost_known_requests} 条</span>
            ) : null}
          </dd>
        </div>
      </dl>
      {hasRecent || callRows.length > 0 ? (
        <section className="live-conv-slots" aria-label="调用记录">
          {callRows.length === 0 ? (
            <div className="live-conv-slot is-empty">
              <span className="live-conv-slot-empty">
                <Clock size={14} aria-hidden="true" />
                当前没有调用
              </span>
            </div>
          ) : (
            callRows.map((row) => <ConversationSlot key={row.key} row={row} tracker={tracker} />)
          )}
        </section>
      ) : null}
    </article>
  );
}

export function statusText(status: string, inferred: boolean): string {
  const label =
    status === "active"
      ? "活跃"
      : status === "idle"
        ? "空闲"
        : status === "ended"
          ? "已结束"
          : "状态未知";
  return inferred ? `推断：${label}` : label;
}

/* */
/* Upstream live card                                                  */
/* */

function UpstreamRecentRow({ row }: { row: LiveUpstreamRecentInvocation }) {
  const model = row.resolved_model ?? row.requested_model ?? row.upstream_model ?? "—";
  const endpoint = endpointLabel(row.endpoint);
  const latency = row.duration_ms ?? row.ttft_ms ?? null;
  const startedAt = terminalStartedAt(row);
  return (
    <div className="live-upstream-call">
      <div className="live-upstream-call-top">
        {row.prompt_cache_key ? (
          <>
            <span className="live-identity-chip" title={row.prompt_cache_key}>
              <span className="live-chip-text">{row.prompt_cache_key}</span>
            </span>
            <ChevronRight size={12} className="live-chevron" aria-hidden="true" />
          </>
        ) : null}
        <span className="live-upstream-call-id live-mono" title={row.request_id}>
          {row.request_id}
        </span>
        <OutcomeStatus outcome={row.outcome} />
        {endpoint ? <span className="live-chip live-chip-endpoint">{endpoint}</span> : null}
        <span className="live-latency">
          <Timer size={13} aria-hidden="true" />
          <span className="sr-only">耗时 </span>
          {durationLabel(latency)}
        </span>
      </div>
      <div className="live-upstream-call-bottom">
        <span className="live-upstream-call-meta">
          <time dateTime={startedAt}>{dateTimeShort(startedAt)}</time>
          <span className="live-sep" aria-hidden="true">
            ·
          </span>
          <span className="live-mono">{model}</span>
        </span>
        <UsageSummary
          input={row.input_tokens}
          cached={row.cached_input_tokens}
          totalTokens={row.total_tokens}
          cost={row.cost_usd}
        />
      </div>
      {row.error_code || row.error_class ? (
        <p className="live-upstream-call-error">{row.error_code ?? row.error_class}</p>
      ) : null}
    </div>
  );
}

function UpstreamInflightRow({
  record,
  tracker,
}: {
  record: ActiveRecord;
  tracker: UnknownTracker;
}) {
  const status = inflightStatus(record, tracker);
  const model = record.resolved_model ?? record.requested_model ?? "—";
  const elapsed = record.unknown ? null : activeElapsedMs(record, tracker.now);
  return (
    <div className="live-upstream-call is-inflight">
      <div className="live-upstream-call-top">
        <span className="live-upstream-call-id live-mono" title={record.request_id}>
          {record.request_id}
        </span>
        <span className="live-chip">{status.label}</span>
        <span className="live-latency">
          <Timer size={13} aria-hidden="true" />
          <span className="sr-only">已耗时 </span>
          {durationLabel(elapsed)}
        </span>
      </div>
      <div className="live-upstream-call-bottom">
        <span className="live-upstream-call-meta">
          <time dateTime={record.started_at ?? undefined}>
            {record.started_at ? dateTimeShort(record.started_at) : "—"}
          </time>
          <span className="live-sep" aria-hidden="true">
            ·
          </span>
          <span className="live-mono">{model}</span>
          <span className="live-sep" aria-hidden="true">
            ·
          </span>
          <span className="live-mono">{record.downstream_key_id ?? "—"}</span>
        </span>
        <span className="live-usage-summary">
          <span>TTFT {ttftLabel(record.ttft_ms)}</span>
          <span className="live-sep" aria-hidden="true">
            ·
          </span>
          <span>尝试 {displayNumber(record.attempt_count)}</span>
          <span className="live-sep" aria-hidden="true">
            ·
          </span>
          <span>Token —</span>
          <span className="live-sep" aria-hidden="true">
            ·
          </span>
          <span>费用 —</span>
        </span>
      </div>
    </div>
  );
}

export function UpstreamCard({
  upstream,
  inflightOverflow = 0,
}: {
  upstream: LiveUpstreamCard;
  inflightOverflow?: number;
}) {
  const navigate = useNavigate();
  const egressLabel =
    upstream.egress_proxies.length === 0 ? "直连" : egressPoolLabel(upstream.egress_proxies);
  const egressTone =
    upstream.egress_proxies.length === 0 ? "neutral" : egressPoolTone(upstream.egress_proxies);
  const usage = upstream.usage ?? null;
  const inflight = upstream.inflight ?? null;
  const recent = upstream.recent ?? null;
  const activeTopic = useLiveTopic("live.active");
  const activeRecords = activeTopic.payload?.records ?? [];
  const tracker = useUnknownSince(activeRecords);
  const matchingActive = activeRecords.filter((record) => record.upstream_id === upstream.id);
  const callRows = mergeCallRows(
    matchingActive,
    recent ?? [],
    (record) => record.upstream_id === upstream.id,
    () => true,
    4,
  );
  const tokenRate = usage == null ? null : Math.round(usage.m5_total_tokens / 5);
  const spendRate = usage?.m5_cost_usd == null ? null : usage.m5_cost_usd / 5;
  const hit =
    usage == null
      ? null
      : hitRateLabel(usage.input_tokens_paired, usage.cached_input_tokens_paired);
  const failureCostShare =
    usage?.failure_cost_usd != null && usage.cost_usd != null && usage.cost_usd > 0
      ? usage.failure_cost_usd / usage.cost_usd
      : null;
  const inflightPartial = inflight != null && inflightOverflow > 0;

  return (
    <article className="live-upstream-card relative cursor-pointer">
      {/* The card's own hit target is this control: no interactive content is
          nested inside a control (REQ-LIVE-018, REQ-LIVE-025). */}
      <button
        type="button"
        className="absolute inset-0 rounded-[16px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--primary)]"
        aria-label={`打开上游 ${upstream.name} 详情`}
        onClick={() =>
          navigate(upstreamDetailPath(upstream.id), { state: upstreamDetailSourceState("live") })
        }
      />
      <header className="live-upstream-head">
        <div className="live-upstream-identity">
          <div className="live-upstream-title">
            <h3 className="truncate">{upstream.name}</h3>
            <span
              className={`live-upstream-chip ${upstream.enabled ? "is-success" : "is-neutral"}`}
            >
              {upstream.enabled ? "已启用" : "已停用"}
            </span>
            {upstream.egress_proxies.length > 0 ? (
              <span
                className={`live-upstream-chip is-${
                  egressTone === "success" ? "primary" : egressTone
                }`}
              >
                {egressLabel}
              </span>
            ) : (
              <span className="live-upstream-chip is-neutral">直连</span>
            )}
          </div>
        </div>
        <div className="live-upstream-head-figures">
          <Tooltip
            content={
              inflight
                ? `排队中 ${inflight.queued} · 请求中 ${inflight.requesting} · 响应中 ${inflight.responding}${
                    inflightPartial ? ` · 快照溢出 ${inflightOverflow} 条，计数可能偏低` : ""
                  }`
                : "在途记录未知"
            }
          >
            <span className="live-metric-inline is-secondary relative z-10">
              <Gauge size={17} aria-hidden="true" />
              <strong className="live-mono">
                {inflight ? inflight.total : "—"}
                {inflightPartial ? "+" : ""}
              </strong>
              <span className="live-metric-unit">在途</span>
            </span>
          </Tooltip>
          <span className="live-metric-inline is-primary">
            <Zap size={17} aria-hidden="true" />
            <strong className="live-mono">{compactNumber(tokenRate)}</strong>
            <span className="live-metric-unit">tpm</span>
          </span>
          <span className="live-metric-inline is-warning">
            <CircleDollarSign size={17} aria-hidden="true" />
            <strong className="live-mono">{cardCostLabel(spendRate)}</strong>
            <span className="live-metric-unit">/分</span>
          </span>
        </div>
      </header>
      <div className="live-upstream-tiles">
        <div className="live-upstream-tile">
          <span className="live-upstream-tile-label">TTFT</span>
          <span className="live-upstream-tile-value is-secondary">
            <Timer size={20} aria-hidden="true" />
            <strong className="live-mono">{ttftLabel(usage?.ttft_avg_ms)}</strong>
          </span>
          <span className="live-upstream-tile-sub">
            <span className="live-tile-meta">5m 平均 · TTFB {ttftLabel(usage?.ttfb_avg_ms)}</span>
          </span>
        </div>
        <div className="live-upstream-tile">
          <span className="live-upstream-tile-label">请求数</span>
          <span className="live-upstream-tile-value is-neutral">
            <ChartColumn size={20} aria-hidden="true" />
            <strong className="live-mono">{displayNumber(usage?.requests)}</strong>
          </span>
          <span className="live-upstream-tile-sub">
            {usage ? (
              <>
                <span className="live-segment">
                  <span className="live-dot is-success" aria-hidden="true" />
                  <span className="live-segment-value is-success">
                    {displayNumber(usage.success)}
                  </span>
                </span>
                <span className="live-segment">
                  <span className="live-dot is-error" aria-hidden="true" />
                  <span className="live-segment-value is-error">
                    {displayNumber(usage.failure)}
                  </span>
                </span>
              </>
            ) : (
              "所选窗口用量未知"
            )}
          </span>
        </div>
        <div className="live-upstream-tile">
          <span className="live-upstream-tile-label">成本</span>
          <span className="live-upstream-tile-value is-warning">
            <CircleDollarSign size={20} aria-hidden="true" />
            <strong className="live-mono">{cardCostLabel(usage?.cost_usd)}</strong>
          </span>
          <span className="live-upstream-tile-sub">
            {usage?.failure_cost_usd != null ? (
              <>
                <span className="live-segment">
                  <span className="live-dot is-error" aria-hidden="true" />
                  <span className="live-segment-value is-error">
                    {cardCostLabel(usage.failure_cost_usd)}
                  </span>
                </span>
                {failureCostShare == null ? null : (
                  <span className="live-segment">
                    <span className="live-dot is-warning" aria-hidden="true" />
                    <span className="live-segment-value is-warning">
                      {(failureCostShare * 100).toFixed(1)}%
                    </span>
                  </span>
                )}
              </>
            ) : (
              "失败成本未知"
            )}
          </span>
        </div>
        <div className="live-upstream-tile">
          <span className="live-upstream-tile-label">TOKEN</span>
          <span className="live-upstream-tile-value is-success">
            <Database size={20} aria-hidden="true" />
            <strong className="live-mono">{usage ? compactNumber(usage.total_tokens) : "—"}</strong>
          </span>
          <span className="live-upstream-tile-sub">
            {hit ? (
              <span className="live-segment" title="缓存命中率">
                <span className="live-dot is-success" aria-hidden="true" />
                <span className="live-segment-value is-success">
                  <span className="sr-only">命中 </span>
                  {hit}
                </span>
              </span>
            ) : (
              "命中率未知"
            )}
            {usage ? (
              <span className="live-segment" title="输入 Token">
                <span className="live-segment-value">
                  <span className="sr-only">输入 </span>
                  {compactNumber(usage.input_tokens)}
                </span>
              </span>
            ) : null}
          </span>
        </div>
      </div>
      <section className="live-upstream-recent">
        <div className="live-upstream-recent-head">
          <span className="live-upstream-recent-title">调用记录</span>
        </div>
        {callRows.length === 0 ? (
          <p className="live-upstream-recent-empty">
            {recent == null ? "调用记录不可用" : "暂无调用"}
          </p>
        ) : (
          <>
            {recent == null ? <p className="live-upstream-recent-empty">调用记录不可用</p> : null}
            <div className="live-upstream-calls">
              {callRows.map((row) =>
                row.kind === "inflight" ? (
                  <UpstreamInflightRow key={row.key} record={row.record} tracker={tracker} />
                ) : (
                  <UpstreamRecentRow key={row.key} row={row.record} />
                ),
              )}
            </div>
          </>
        )}
      </section>
    </article>
  );
}
