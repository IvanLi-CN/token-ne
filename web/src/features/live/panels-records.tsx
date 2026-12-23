import { useQuery } from "@tanstack/react-query";
import { Pause, Play } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ColumnSettings } from "../../components/column-settings";
import { type Column, DataTable } from "../../components/data-table";
import { Button, StatusBadge } from "../../components/primitives";
import { SegmentedSwitch } from "../../components/segmented";
import { StepTrend } from "../../components/time-series-chart";
import { queryKeys } from "../../lib/query-client";
import { keysApi } from "../keys/api";
import { displayMoney, displayMs, displayNumber, displayTime } from "../overview/usage";
import { outcomeLabels, type RecordFilterState, recordFiltersKey } from "../records/filters";
import { RecordFilterBar } from "../records/record-filter-bar";
import { outcomeTone, type RequestDetail } from "../requests/api";
import { useColumnPreference } from "../requests/column-preference";
import { RequestDrawer } from "../requests/detail-drawer";
import { egressLabel } from "../requests/presentation";
import {
  fixedRecordColumns,
  recordColumnSettingsItems,
  resolveRecordColumns,
} from "../requests/record-columns";
import { upstreamsApi } from "../upstreams/api";
import { type LiveTopicView, useLive, useLiveTopic } from "./context";
import type { ActiveRecord, LiveRecord } from "./contract";
import { recordsTrend, type TrendPoint } from "./derive";
import { displayBytes } from "./format";
import { InflightRecordDrawer } from "./inflight-drawer";
import { useInsertionMotion, useRecordInsertion } from "./records-insertion";
import {
  activeElapsedMs,
  activeRow,
  type FrozenStream,
  freezeStream,
  mergeStreamRows,
  recordReceivedAtIso,
  type StreamRow,
  terminalRow,
  updateFrozenStream,
} from "./records-stream";
import { CachedSnapshotNote, LiveSection, TopicGate, TopicSkeleton, TopicUnavailable } from "./ui";
import { UpstreamLabel } from "./upstream-label";
import { inflightStatus, type UnknownTracker, useUnknownSince } from "./use-unknown-since";

type TrendMetric = "requests" | "tokens" | "cost";
/** Measured single-line row height of the records table (REQ-LIVE-030). */
const RECORD_ROW_HEIGHT = 52;
const recordTrendHues: Record<TrendMetric, string> = {
  requests: "var(--series-1, var(--primary))",
  tokens: "var(--series-2, var(--primary))",
  cost: "var(--series-3, var(--accent))",
};

/**
 * Row definition of a call record, shared by the live records table and every
 * scoped history list (conversation and upstream details), so a record looks
 * the same wherever it is listed. The caller supplies the detail action
 * because focus restoration stays with whichever list owns the drawer.
 */
export function liveRecordColumns(
  onOpen: (record: LiveRecord, trigger: HTMLButtonElement | null) => void,
): Column<LiveRecord>[] {
  return [
    {
      key: "time",
      header: "时间",
      cell: (row) => (
        <time dateTime={row.occurred_at} className="tabular-nums">
          {displayTime(row.occurred_at)}
        </time>
      ),
    },
    { key: "model", header: "模型", cell: (row) => row.requested_model ?? "—" },
    { key: "resolved", header: "解析后", cell: (row) => row.resolved_model ?? "—" },
    {
      key: "upstream",
      header: "上游",
      cell: (row) => <UpstreamLabel id={row.upstream_id} name={row.upstream_name} />,
    },
    {
      key: "status",
      header: "状态",
      cell: (row) => (
        <StatusBadge tone={outcomeTone(row.outcome)}>
          {row.http_status != null ? `${row.http_status} · ` : ""}
          {outcomeLabels[row.outcome] ?? "未知状态"}
        </StatusBadge>
      ),
    },
    {
      key: "key",
      header: "下游 Key",
      cell: (row) => row.downstream_key_name ?? row.downstream_key_id ?? "—",
    },
    { key: "source", header: "来源", cell: (row) => row.source ?? "—" },
    { key: "attempts", header: "尝试", cell: (row) => displayNumber(row.attempt_count) },
    { key: "ttft", header: "TTFT", cell: (row) => displayMs(row.ttft_ms) },
    { key: "duration", header: "总耗时", cell: (row) => displayMs(row.duration_ms) },
    { key: "tokens", header: "Token", cell: (row) => displayNumber(row.total_tokens) },
    { key: "cost", header: "费用", cell: (row) => displayMoney(row.cost_usd) },
    {
      key: "detail",
      header: "详情",
      cell: (row) => (
        <Button
          variant="secondary"
          aria-label={`查看实时记录 ${row.event_id}`}
          onClick={(event) => onOpen(row, event.currentTarget)}
        >
          查看
        </Button>
      ),
    },
  ];
}

interface InflightCellContext {
  now: number;
  tracker: UnknownTracker;
  keyNames: Map<string, string>;
  upstreamNames: Map<string, string>;
  onOpen: (row: ActiveRecord, element: HTMLButtonElement) => void;
}

function inflightCell(key: string, row: ActiveRecord, context: InflightCellContext): ReactNode {
  switch (key) {
    case "time":
      return row.started_at ? (
        <time dateTime={row.started_at} className="tabular-nums" title="收到时间">
          {displayTime(row.started_at)}
        </time>
      ) : (
        "—"
      );
    case "model":
      return row.requested_model ?? "—";
    case "resolved":
      return row.resolved_model ?? "—";
    case "upstream":
      return (
        <UpstreamLabel
          id={row.upstream_id}
          name={context.upstreamNames.get(row.upstream_id ?? "")}
        />
      );
    case "upstream_model":
      return row.upstream_model ?? "—";
    case "status":
      return (
        <StatusBadge tone={row.unknown ? "warning" : "neutral"}>
          {inflightStatus(row, context.tracker).label}
        </StatusBadge>
      );
    case "key":
      return context.keyNames.get(row.downstream_key_id ?? "") ?? row.downstream_key_id ?? "—";
    case "source":
      return "gateway";
    case "requests":
      return "1";
    case "attempts":
      return displayNumber(row.attempt_count);
    case "ttft":
      return displayMs(row.ttft_ms);
    case "duration":
      return row.unknown ? "—" : displayMs(activeElapsedMs(row, context.now));
    case "egress":
      return egressLabel(row);
    case "req_bytes_downstream":
      return displayBytes(row.request_bytes);
    case "resp_bytes_downstream":
      return displayBytes(row.response_bytes);
    case "error_class":
      return row.error_class ?? "—";
    case "request_id":
      return (
        <code className="block max-w-40 truncate" title={row.request_id}>
          {row.request_id}
        </code>
      );
    case "prompt_cache_key":
      return row.prompt_cache_key ? (
        <code className="block max-w-40 truncate" title={row.prompt_cache_key}>
          {row.prompt_cache_key}
        </code>
      ) : (
        "—"
      );
    case "tokens":
    case "cost":
      return "—";
    case "detail":
      return (
        <Button
          variant="secondary"
          aria-label={`查看在途请求 ${row.request_id}`}
          onClick={(event) => context.onOpen(row, event.currentTarget)}
        >
          查看
        </Button>
      );
    default:
      return "—";
  }
}

function RecordsControls({
  topic,
  state,
  limit,
  onLimit,
  paused,
  onTogglePause,
  terminalFiltered,
  inflightTotal,
  terminalCount,
  inflightHidden,
  newCount,
}: {
  topic: LiveTopicView<unknown>;
  state: { status: string; now: number };
  limit: number;
  onLimit: (next: 20 | 50 | 100) => void;
  paused: boolean;
  onTogglePause: () => void;
  /** Outcome or HTTP status filters only match terminal rows, so they imply the terminal count. */
  terminalFiltered: boolean;
  inflightTotal: number;
  terminalCount: number;
  inflightHidden: number;
  newCount: number;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {/* 说明性文字在左，操作控件（条数、暂停）在右端。 */}
      <CachedSnapshotNote view={topic} state={state} />
      <SegmentedSwitch label="终态条数" className="segmented-switch">
        {([20, 50, 100] as const).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={limit === value}
            onClick={() => onLimit(value)}
          >
            {value}
          </button>
        ))}
      </SegmentedSwitch>
      <Button variant="secondary" aria-pressed={paused} onClick={onTogglePause}>
        {paused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
        {paused ? "继续" : "暂停"}
      </Button>
      <StatusBadge tone={paused ? "warning" : "neutral"}>
        {paused
          ? `已暂停 · 新增 ${newCount}`
          : terminalFiltered
            ? `${terminalCount} 终态`
            : `${inflightTotal} 在途 · ${terminalCount} 终态`}
      </StatusBadge>
      {!paused && !terminalFiltered && inflightHidden > 0 ? (
        <span className="muted text-xs">另有 {inflightHidden} 条未显示</span>
      ) : null}
    </div>
  );
}

function RecordsTrend({
  trend,
  metric,
  onMetric,
}: {
  trend: TrendPoint[];
  metric: TrendMetric;
  onMetric: (next: TrendMetric) => void;
}) {
  return (
    <div className="live-record-trend">
      <span className="muted text-xs">最近 10 分钟终态记录序列</span>
      <div className="flex items-center gap-1">
        {(["requests", "tokens", "cost"] as const).map((entry) => (
          <Button
            key={entry}
            variant="secondary"
            aria-pressed={metric === entry}
            onClick={() => onMetric(entry)}
          >
            {entry === "requests" ? "请求量" : entry === "tokens" ? "Token" : "费用"}
          </Button>
        ))}
      </div>
      <StepTrend
        points={trend}
        color={recordTrendHues[metric]}
        valueFormatter={(value) => (metric === "cost" ? displayMoney(value) : displayNumber(value))}
        labelFormatter={(at) => displayTime(new Date(at).toISOString())}
      />
      <p className="muted text-xs">迷你趋势与活动图使用同一终态请求/Token/费用口径。</p>
    </div>
  );
}

function RecordsTable({
  bothLoading,
  hasAnyPayload,
  recordsTopic,
  activeTopic,
  table,
}: {
  bothLoading: boolean;
  hasAnyPayload: boolean;
  recordsTopic: LiveTopicView<unknown>;
  activeTopic: LiveTopicView<unknown>;
  table: ReactNode;
}) {
  if (bothLoading) return <TopicSkeleton label="正在等待实时记录" />;
  if (hasAnyPayload) {
    return (
      <div className="space-y-3">
        {recordsTopic.unavailable ? (
          <TopicUnavailable view={recordsTopic} title="终态记录暂不可用" />
        ) : null}
        {activeTopic.unavailable ? (
          <TopicUnavailable view={activeTopic} title="在途请求暂不可用" />
        ) : null}
        {table}
      </div>
    );
  }
  return (
    <TopicGate view={recordsTopic} label="正在等待实时记录">
      {table}
    </TopicGate>
  );
}

export function RecordsSection({
  limit,
  onLimit,
  filters,
  onFilters,
}: {
  limit: number;
  onLimit: (next: 20 | 50 | 100) => void;
  filters: RecordFilterState;
  onFilters: (next: RecordFilterState) => void;
}) {
  const state = useLive();
  const topic = useLiveTopic("live.records");
  const activeTopic = useLiveTopic("live.active");
  const [paused, setPaused] = useState(false);
  const frozenRef = useRef<FrozenStream | null>(null);
  const [selected, setSelected] = useState<StreamRow | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [trendMetric, setTrendMetric] = useState<TrendMetric>("requests");
  const knownIds = useRef<Set<string> | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const upstreams = useQuery({
    queryKey: queryKeys.upstreams,
    queryFn: ({ signal }) => upstreamsApi.list(signal),
  });
  const keys = useQuery({
    queryKey: queryKeys.keys,
    queryFn: ({ signal }) => keysApi.list(signal),
  });
  const keyNames = useMemo(
    () => new Map((keys.data ?? []).map((key) => [key.id, key.name])),
    [keys.data],
  );
  const upstreamNames = useMemo(
    () => new Map((upstreams.data ?? []).map((upstream) => [upstream.id, upstream.name])),
    [upstreams.data],
  );
  const scrollHostRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<string | null>(null);
  const terminalRecords = useMemo(() => topic.payload?.records ?? [], [topic.payload?.records]);
  const activeRecords = useMemo(
    () => activeTopic.payload?.records ?? [],
    [activeTopic.payload?.records],
  );
  const overflow = activeTopic.payload?.overflow ?? 0;
  const activeIds = useMemo(
    () => new Set(activeRecords.map((record) => record.request_id)),
    [activeRecords],
  );
  const allIdentities = useMemo(() => {
    const identities = new Set<string>();
    for (const record of activeRecords) identities.add(record.request_id);
    for (const record of terminalRecords) identities.add(record.request_id || record.event_id);
    return identities;
  }, [activeRecords, terminalRecords]);
  // Outcome and HTTP status only describe terminal rows, so either filter
  // hides in-flight rows exactly the way the removed "terminal only" switch
  // did (REQ-LIVE-031).
  const terminalFiltered = filters.outcome.length > 0 || filters.http_status.length > 0;
  const merged = useMemo(
    () =>
      mergeStreamRows(activeRecords, terminalRecords, filters, {
        terminalOnly: terminalFiltered,
        overflow,
      }),
    [activeRecords, terminalRecords, filters, terminalFiltered, overflow],
  );
  const streamRows = merged.rows;
  // Wait for both topics before the first adoption: the records and active
  // snapshots arrive as separate frames, and adopting the first one would
  // release the other topic's initial rows through the insertion queue.
  const topicsLoading = topic.loading || activeTopic.loading;
  const hasAnyPayload = topic.payload !== undefined || activeTopic.payload !== undefined;
  const resetKey = [
    terminalFiltered ? "terminal" : "all",
    limit,
    recordFiltersKey(filters),
    // A reconnect snapshot adopts immediately. `attempts` only changes on a
    // retry, so the initial open keeps the insertion damping for new rows.
    state.attempts,
  ].join("|");
  const insertion = useRecordInsertion(streamRows, {
    enabled: !topicsLoading,
    paused,
    resetKey,
  });
  const pausedView = useMemo(
    () =>
      paused && frozenRef.current
        ? updateFrozenStream(frozenRef.current, streamRows, {
            dropInflight: terminalFiltered,
            liveActiveIds: activeIds,
            allIdentities,
          })
        : null,
    [paused, streamRows, terminalFiltered, activeIds, allIdentities],
  );
  const visible = pausedView ? pausedView.rows : insertion.rows;
  const newCount = pausedView?.newCount ?? 0;
  const frozenInflight = pausedView
    ? pausedView.rows.flatMap((row) => (row.kind === "inflight" ? [row.record] : []))
    : [];
  const selectedFallback = useMemo(
    () => (selected?.kind === "inflight" ? [{ ...selected.record, unknown: true }] : []),
    [selected],
  );
  const tracker = useUnknownSince(activeRecords, [...frozenInflight, ...selectedFallback]);
  const trend = recordsTrend(terminalRecords, trendMetric, state.now, 10);
  useLayoutEffect(() => {
    const head = visible[0]?.key ?? null;
    const previous = headRef.current;
    headRef.current = head;
    if (previous === null || previous === head) return;
    const index = visible.findIndex((row) => row.key === previous);
    if (index <= 0) return;
    const host = scrollHostRef.current;
    if (!host || host.getBoundingClientRect().top >= 0) return;
    // The records table grows with the page; compensate a head insert on the
    // page scroll instead of an inner scroll container (REQ-LIVE-030).
    window.scrollBy(0, index * RECORD_ROW_HEIGHT);
  }, [visible]);
  useInsertionMotion(scrollHostRef, visible, insertion.releaseVersion);
  useEffect(() => {
    if (knownIds.current === null) {
      if (topic.payload !== undefined && activeTopic.payload !== undefined) {
        knownIds.current = new Set(allIdentities);
      }
      return;
    }
    let added = 0;
    for (const identity of allIdentities) {
      if (!knownIds.current.has(identity)) added += 1;
    }
    knownIds.current = new Set(allIdentities);
    if (added > 0 && !paused) setAnnouncement(`新增 ${added} 条实时请求`);
  }, [allIdentities, paused, topic.payload, activeTopic.payload]);

  const columnPreference = useColumnPreference("live.records");
  const restoreFocus = () => {
    const target = trigger.current;
    if (target?.isConnected) {
      target.focus();
      return;
    }
    scrollHostRef.current?.querySelector<HTMLElement>("section.table-scroll")?.focus();
  };
  const openTerminal = (row: LiveRecord, element?: HTMLButtonElement | null) => {
    if (element) {
      trigger.current = element;
    } else {
      const tableHost = scrollHostRef.current;
      const terminalTrigger = tableHost
        ? Array.from(tableHost.querySelectorAll<HTMLButtonElement>("button")).find(
            (button) => button.getAttribute("aria-label") === `查看实时记录 ${row.event_id}`,
          )
        : undefined;
      if (terminalTrigger) trigger.current = terminalTrigger;
    }
    setSelected(terminalRow(row));
  };
  const openInflight = (row: ActiveRecord, element: HTMLButtonElement) => {
    trigger.current = element;
    setSelected(activeRow(row));
  };
  const inflightContext: InflightCellContext = {
    now: tracker.now,
    tracker,
    keyNames,
    upstreamNames,
    onOpen: openInflight,
  };
  const terminalColumns = resolveRecordColumns(
    "live.records",
    columnPreference.preference,
    (row) => (
      <Button
        variant="secondary"
        aria-label={`查看实时记录 ${row.event_id}`}
        onClick={(event) => openTerminal(row, event.currentTarget)}
      >
        查看
      </Button>
    ),
  );
  // These columns render “—” or a short phase for in-flight rows and a longer
  // terminal value for completed rows. Keep the visible width from collapsing
  // while the window is mostly in-flight rows.
  const stableMinWidths: Record<string, string> = {
    status: "132px",
    source: "156px",
    ttft: "90px",
    tokens: "80px",
    cost: "120px",
  };
  const columns: Column<StreamRow>[] = terminalColumns.map((column) => ({
    ...column,
    minWidth: column.minWidth ?? stableMinWidths[column.key],
    cell: (row) => {
      if (row.kind === "inflight") return inflightCell(column.key, row.record, inflightContext);
      if (column.key === "time") {
        const received = recordReceivedAtIso(row.record);
        return (
          <time dateTime={received} className="tabular-nums" title="收到时间">
            {displayTime(received)}
          </time>
        );
      }
      return column.cell(row.record);
    },
  }));
  const table = (
    <div ref={scrollHostRef}>
      <DataTable
        caption="实时记录"
        captionHidden
        columns={columns}
        rows={visible}
        rowKey={(row) => row.key}
        emptyTitle="当前筛选没有实时记录"
        emptyDescription="调整筛选条件，或等待新的在途或终态请求。实时记录不显示请求正文或请求头。"
        stableColumns
        windowVirtualization={{ rowHeight: RECORD_ROW_HEIGHT }}
        rowAttrs={(row) => ({
          onClick: () => setSelected(row),
          style: { cursor: "pointer" },
        })}
      />
    </div>
  );
  return (
    <>
      <LiveSection
        id="live-records"
        title="实时记录"
        description="默认展示在途请求与最近 5 分钟终态记录，按收到请求时间倒序。暂停冻结行集合，已有行继续更新。"
        controls={
          <RecordsControls
            topic={topic}
            state={state}
            limit={limit}
            onLimit={onLimit}
            paused={paused}
            onTogglePause={() => {
              if (paused) {
                setPaused(false);
                frozenRef.current = null;
              } else {
                frozenRef.current = freezeStream(visible);
                setPaused(true);
              }
            }}
            terminalFiltered={terminalFiltered}
            inflightTotal={merged.inflightTotal}
            terminalCount={merged.terminalCount}
            inflightHidden={merged.inflightHidden}
            newCount={newCount}
          />
        }
      >
        <div className="space-y-4">
          <p className="visually-hidden" aria-live="polite" aria-atomic="true">
            {announcement}
          </p>
          <RecordFilterBar
            filters={filters}
            onFilters={onFilters}
            columnSettings={
              <ColumnSettings
                label="实时记录 列设置"
                items={recordColumnSettingsItems("live.records", columnPreference.preference)}
                hidden={columnPreference.preference.hidden}
                onToggle={columnPreference.toggle}
                onReorder={columnPreference.reorder}
                onReset={columnPreference.reset}
              />
            }
          />
          {terminalFiltered ? (
            <p className="muted text-xs">
              结果分类或 HTTP 状态筛选只匹配终态记录，在途行暂时隐藏。
            </p>
          ) : null}
          <RecordsTrend trend={trend} metric={trendMetric} onMetric={setTrendMetric} />
          {paused && (
            <p className="live-cached-note" role="status" aria-live="polite">
              列表已暂停；期间新增 {newCount} 条，已有行继续更新，继续后不会丢失。
            </p>
          )}
          <RecordsTable
            bothLoading={topicsLoading}
            hasAnyPayload={hasAnyPayload}
            recordsTopic={topic}
            activeTopic={activeTopic}
            table={table}
          />
        </div>
      </LiveSection>
      {selected?.kind === "terminal" ? (
        <LiveRecordDrawer
          record={selected.record}
          onClose={() => setSelected(null)}
          onRestoreFocus={restoreFocus}
        />
      ) : selected?.kind === "inflight" ? (
        <InflightRecordDrawer
          requestId={selected.record.request_id}
          fallback={selected.record}
          keyName={keyNames.get(selected.record.downstream_key_id ?? "")}
          tracker={tracker}
          onClose={() => setSelected(null)}
          onRestoreFocus={restoreFocus}
          onOpenTerminal={(record) => openTerminal(record)}
        />
      ) : null}
    </>
  );
}

/** Short record preview for 概览; filters, pause and the full table live on 记录. */
export function RecordsPreview({ onOpenFull }: { onOpenFull: () => void }) {
  const topic = useLiveTopic("live.records");
  const state = useLive();
  const [selected, setSelected] = useState<LiveRecord | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const rows = (topic.payload?.records ?? []).slice(0, 5);
  const columns: Column<LiveRecord>[] = fixedRecordColumns(
    "live.records",
    ["time", "model", "upstream", "status", "tokens", "detail"],
    (row) => (
      <Button
        variant="secondary"
        aria-label={`查看实时记录 ${row.event_id}`}
        onClick={(event) => {
          trigger.current = event.currentTarget;
          setSelected(row);
        }}
      >
        查看
      </Button>
    ),
  );

  return (
    <>
      <LiveSection
        id="live-records-preview"
        title="实时记录"
        description="最新 5 条终态记录；完整列表、筛选与暂停在“记录”。"
        controls={
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone="neutral">{rows.length} 条</StatusBadge>
            <CachedSnapshotNote view={topic} state={state} />
            <Button variant="secondary" onClick={onOpenFull}>
              查看全部记录
            </Button>
          </div>
        }
      >
        <TopicGate view={topic} label="正在等待实时记录">
          <DataTable
            caption="最新实时记录"
            captionHidden
            columns={columns}
            rows={rows}
            rowKey={(row) => row.event_id}
            emptyTitle="当前筛选没有实时记录"
            emptyDescription="调整筛选条件，或等待新的终态事件。实时记录不显示请求正文或请求头。"
            stickyLastColumn
            rowAttrs={(row) => ({
              onClick: () => setSelected(row),
              style: { cursor: "pointer" },
            })}
          />
        </TopicGate>
      </LiveSection>
      {selected && (
        <LiveRecordDrawer
          record={selected}
          onClose={() => setSelected(null)}
          onRestoreFocus={() => trigger.current?.focus()}
        />
      )}
    </>
  );
}

export function LiveRecordDrawer({
  record,
  onClose,
  onRestoreFocus,
}: {
  record: LiveRecord;
  onClose: () => void;
  onRestoreFocus: () => void;
}) {
  // The live row already carries what the terminal event exposed; the shared
  // drawer fills token dimensions, bytes and error fields from the detail
  // endpoint and falls back to the row when that endpoint is unavailable.
  return (
    <RequestDrawer
      id={record.request_id}
      title="实时记录详情"
      onClose={onClose}
      onRestoreFocus={onRestoreFocus}
      fallback={record as unknown as RequestDetail}
      requestLink
    />
  );
}
