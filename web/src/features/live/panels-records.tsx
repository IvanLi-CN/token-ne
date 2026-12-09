import { useQuery } from "@tanstack/react-query";
import { Pause, Play } from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ColumnSettings } from "../../components/column-settings";
import { type Column, DataTable } from "../../components/data-table";
import { Button, Input, StatusBadge } from "../../components/primitives";
import { SearchSelect } from "../../components/search-select";
import { Select } from "../../components/select";
import { StepTrend } from "../../components/time-series-chart";
import { queryKeys } from "../../lib/query-client";
import { keysApi } from "../keys/api";
import { modelsApi } from "../models/api";
import { displayMoney, displayMs, displayNumber, displayTime } from "../overview/usage";
import { outcomeTone, type RequestDetail } from "../requests/api";
import { type ColumnPreferenceControls, useColumnPreference } from "../requests/column-preference";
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
import { displayBytes, outcomeLabels, phaseMeta } from "./format";
import { InflightRecordDrawer } from "./inflight-drawer";
import { useInsertionMotion, useRecordInsertion } from "./records-insertion";
import {
  activeElapsedMs,
  activeRow,
  emptyRecordFilters,
  type FrozenStream,
  freezeStream,
  mergeStreamRows,
  type RecordsFilterState,
  recordReceivedAtIso,
  type StreamRow,
  terminalRow,
  updateFrozenStream,
} from "./records-stream";
import { CachedSnapshotNote, LiveSection, TopicGate, TopicSkeleton, TopicUnavailable } from "./ui";
import { UpstreamLabel } from "./upstream-label";

type TrendMetric = "requests" | "tokens" | "cost";
/** Measured single-line row height of the records table (REQ-LIVE-030). */
const RECORD_ROW_HEIGHT = 52;
const recordTrendHues: Record<TrendMetric, string> = {
  requests: "var(--series-1, var(--primary))",
  tokens: "var(--series-2, var(--primary))",
  cost: "var(--series-3, var(--accent))",
};

const statusOptions = [
  { value: "", label: "全部状态" },
  ...Object.entries(outcomeLabels).map(([value, label]) => ({ value, label })),
];

export { emptyRecordFilters, type RecordsFilterState } from "./records-stream";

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

type FilterOption = { value: string; label: string; keywords?: string; note?: string };

interface InflightCellContext {
  now: number;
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
      return row.unknown ? (
        <StatusBadge tone="warning">状态未知</StatusBadge>
      ) : (
        <StatusBadge tone="neutral">{phaseMeta[row.phase ?? ""]?.label ?? "未知"}</StatusBadge>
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
  terminalOnly,
  statusFiltered,
  onTerminalOnly,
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
  terminalOnly: boolean;
  statusFiltered: boolean;
  onTerminalOnly: (next: boolean) => void;
  inflightTotal: number;
  terminalCount: number;
  inflightHidden: number;
  newCount: number;
}) {
  const effectiveTerminalOnly = terminalOnly || statusFiltered;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {/* 说明性文字在左，操作控件（条数、暂停、仅终态）在右端。 */}
      <CachedSnapshotNote view={topic} state={state} />
      <fieldset className="segmented-control range-control">
        <legend className="visually-hidden">终态条数</legend>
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
      </fieldset>
      <Button variant="secondary" aria-pressed={paused} onClick={onTogglePause}>
        {paused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
        {paused ? "继续" : "暂停"}
      </Button>
      <Button
        variant="secondary"
        aria-pressed={effectiveTerminalOnly}
        aria-disabled={statusFiltered || undefined}
        title={statusFiltered ? "状态筛选仅匹配终态记录" : undefined}
        onClick={() => {
          if (!statusFiltered) onTerminalOnly(!terminalOnly);
        }}
      >
        仅终态
      </Button>
      <StatusBadge tone={paused ? "warning" : "neutral"}>
        {paused
          ? `已暂停 · 新增 ${newCount}`
          : effectiveTerminalOnly
            ? `${terminalCount} 终态`
            : `${inflightTotal} 在途 · ${terminalCount} 终态`}
      </StatusBadge>
      {!paused && !effectiveTerminalOnly && inflightHidden > 0 ? (
        <span className="muted text-xs">另有 {inflightHidden} 条未显示</span>
      ) : null}
    </div>
  );
}

function RecordsFilters({
  draft,
  onDraft,
  onSubmit,
  onReset,
  modelOptions,
  upstreamOptions,
  keyOptions,
  columnPreference,
}: {
  draft: RecordsFilterState;
  onDraft: (next: RecordsFilterState) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onReset: () => void;
  modelOptions: FilterOption[];
  upstreamOptions: FilterOption[];
  keyOptions: FilterOption[];
  columnPreference: ColumnPreferenceControls;
}) {
  return (
    <form className="live-filter-bar" onSubmit={onSubmit} onReset={onReset}>
      <label className="grid gap-1 text-xs" htmlFor="live-filter-model">
        模型
        <SearchSelect
          id="live-filter-model"
          label="模型"
          value={draft.model}
          options={modelOptions}
          onChange={(value) => onDraft({ ...draft, model: value })}
          placeholder="全部模型"
          searchPlaceholder="搜索模型"
          emptyText="没有匹配的模型"
        />
      </label>
      <label className="grid gap-1 text-xs" htmlFor="live-filter-resolved">
        解析后模型
        <SearchSelect
          id="live-filter-resolved"
          label="解析后模型"
          value={draft.resolved_model}
          options={modelOptions}
          onChange={(value) => onDraft({ ...draft, resolved_model: value })}
          placeholder="全部模型"
          searchPlaceholder="搜索模型"
          emptyText="没有匹配的模型"
        />
      </label>
      <label className="grid gap-1 text-xs" htmlFor="live-filter-upstream">
        上游
        <SearchSelect
          id="live-filter-upstream"
          label="上游"
          value={draft.upstream}
          options={upstreamOptions}
          onChange={(value) => onDraft({ ...draft, upstream: value })}
          placeholder="全部上游"
          searchPlaceholder="搜索名称或 ID"
          emptyText="没有匹配的上游"
        />
      </label>
      <div className="grid gap-1 text-xs">
        <span>状态</span>
        <Select
          name="status"
          label="状态筛选"
          value={draft.status}
          options={statusOptions}
          onValueChange={(value) => onDraft({ ...draft, status: value })}
        />
      </div>
      <label className="grid gap-1 text-xs" htmlFor="live-filter-key">
        下游 Key
        <SearchSelect
          id="live-filter-key"
          label="下游 Key"
          value={draft.downstream_key}
          options={keyOptions}
          onChange={(value) => onDraft({ ...draft, downstream_key: value })}
          placeholder="全部 Key"
          searchPlaceholder="搜索名称、ID 或 key 值"
          emptyText="没有匹配的 Key"
        />
      </label>
      <label className="grid gap-1 text-xs" htmlFor="live-filter-source">
        来源
        <Input
          id="live-filter-source"
          name="source"
          defaultValue={draft.source}
          placeholder="实例或来源"
        />
      </label>
      <Button type="submit">应用筛选</Button>
      <Button type="reset" variant="secondary">
        清空
      </Button>
      <div className="ml-auto">
        <ColumnSettings
          label="实时记录 列设置"
          items={recordColumnSettingsItems("live.records", columnPreference.preference)}
          hidden={columnPreference.preference.hidden}
          onToggle={columnPreference.toggle}
          onReorder={columnPreference.reorder}
          onReset={columnPreference.reset}
        />
      </div>
    </form>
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
  terminalOnly,
  onTerminalOnly,
}: {
  limit: number;
  onLimit: (next: 20 | 50 | 100) => void;
  filters: RecordsFilterState;
  onFilters: (next: RecordsFilterState) => void;
  terminalOnly: boolean;
  onTerminalOnly: (next: boolean) => void;
}) {
  const state = useLive();
  const topic = useLiveTopic("live.records");
  const activeTopic = useLiveTopic("live.active");
  const [draft, setDraft] = useState(filters);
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
  const models = useQuery({
    queryKey: queryKeys.models,
    queryFn: ({ signal }) => modelsApi.list(signal),
  });
  const keyNames = useMemo(
    () => new Map((keys.data ?? []).map((key) => [key.id, key.name])),
    [keys.data],
  );
  const upstreamNames = useMemo(
    () => new Map((upstreams.data ?? []).map((upstream) => [upstream.id, upstream.name])),
    [upstreams.data],
  );
  // 名称是展示值；记录 ID 只参与搜索，key_prefix 作为可读的 key 值展示。
  // 每个列表都以空值项开头，单项筛选才可以单独清掉（与「全部状态」同一形态）。
  const upstreamOptions = [
    { value: "", label: "全部上游" },
    ...(upstreams.data ?? []).map((upstream) => ({
      value: upstream.id,
      label: upstream.name,
      keywords: upstream.id,
    })),
  ];
  const keyOptions = [
    { value: "", label: "全部 Key" },
    ...(keys.data ?? []).map((key) => ({
      value: key.id,
      label: key.name,
      note: key.key_prefix,
      keywords: key.id,
    })),
  ];
  // 请求模型与解析后模型都从系统模型列表里选。
  const modelOptions = [
    { value: "", label: "全部模型" },
    ...(models.data ?? []).map((model) => ({
      value: model.model_id,
      label: model.model_id,
    })),
  ];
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
  const statusFiltered = filters.status !== "";
  const effectiveTerminalOnly = terminalOnly || statusFiltered;
  const merged = useMemo(
    () =>
      mergeStreamRows(activeRecords, terminalRecords, filters, {
        terminalOnly: effectiveTerminalOnly,
        overflow,
      }),
    [activeRecords, terminalRecords, filters, effectiveTerminalOnly, overflow],
  );
  const streamRows = merged.rows;
  // Wait for both topics before the first adoption: the records and active
  // snapshots arrive as separate frames, and adopting the first one would
  // release the other topic's initial rows through the insertion queue.
  const topicsLoading = topic.loading || activeTopic.loading;
  const hasAnyPayload = topic.payload !== undefined || activeTopic.payload !== undefined;
  const resetKey = [
    effectiveTerminalOnly ? "terminal" : "all",
    limit,
    filters.model,
    filters.resolved_model,
    filters.upstream,
    filters.status,
    filters.downstream_key,
    filters.source,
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
            dropInflight: effectiveTerminalOnly,
            liveActiveIds: activeIds,
            allIdentities,
          })
        : null,
    [paused, streamRows, effectiveTerminalOnly, activeIds, allIdentities],
  );
  const visible = pausedView ? pausedView.rows : insertion.rows;
  const newCount = pausedView?.newCount ?? 0;
  const trend = recordsTrend(terminalRecords, trendMetric, state.now, 10);
  useLayoutEffect(() => {
    const head = visible[0]?.key ?? null;
    const previous = headRef.current;
    headRef.current = head;
    if (previous === null || previous === head) return;
    const host = scrollHostRef.current?.querySelector<HTMLElement>(".table-virtual-scroll");
    if (!host || host.scrollTop <= 0) return;
    // Compensate the head insert so a live record never yanks a reading user
    // back to the top of the windowed table (REQ-LIVE-030).
    const index = visible.findIndex((row) => row.key === previous);
    if (index > 0) host.scrollTop += index * RECORD_ROW_HEIGHT;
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

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const next: RecordsFilterState = {
      // 模型、解析后模型、上游与下游 Key 都是可搜索下拉：提交选中的值，
      // 上游与下游 Key 提交的是记录 ID，不是输入框文本。
      model: draft.model,
      resolved_model: draft.resolved_model,
      upstream: draft.upstream,
      status: String(form.get("status") ?? ""),
      downstream_key: draft.downstream_key,
      source: String(form.get("source") ?? "").trim(),
    };
    setDraft(next);
    onFilters(next);
  };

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
    now: state.now,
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
        virtualization={{ rowHeight: RECORD_ROW_HEIGHT }}
        stableColumns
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
            terminalOnly={terminalOnly}
            statusFiltered={statusFiltered}
            onTerminalOnly={onTerminalOnly}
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
          <RecordsFilters
            draft={draft}
            onDraft={setDraft}
            onSubmit={submit}
            onReset={() => {
              setDraft(emptyRecordFilters);
              onFilters(emptyRecordFilters);
            }}
            modelOptions={modelOptions}
            upstreamOptions={upstreamOptions}
            keyOptions={keyOptions}
            columnPreference={columnPreference}
          />
          {statusFiltered ? (
            <p className="muted text-xs">
              状态筛选仅匹配终态记录；清空状态筛选后恢复“仅终态”选择。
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
