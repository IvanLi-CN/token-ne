import { useQuery } from "@tanstack/react-query";
import { Pause, Play } from "lucide-react";
import { type FormEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { useColumnPreference } from "../requests/column-preference";
import { RequestDrawer } from "../requests/detail-drawer";
import {
  fixedRecordColumns,
  recordColumnSettingsItems,
  resolveRecordColumns,
} from "../requests/record-columns";
import { upstreamsApi } from "../upstreams/api";
import { useLive, useLiveTopic } from "./context";
import type { LiveRecord } from "./contract";
import { recordsTrend } from "./derive";
import { outcomeLabels } from "./format";
import { CachedSnapshotNote, LiveSection, TopicGate } from "./ui";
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

export interface RecordsFilterState {
  model: string;
  resolved_model: string;
  upstream: string;
  status: string;
  downstream_key: string;
  source: string;
}

export const emptyRecordFilters: RecordsFilterState = {
  model: "",
  resolved_model: "",
  upstream: "",
  status: "",
  downstream_key: "",
  source: "",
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

export function RecordsSection({
  limit,
  onLimit,
  filters,
  onFilters,
}: {
  limit: number;
  onLimit: (next: 20 | 50 | 100) => void;
  filters: RecordsFilterState;
  onFilters: (next: RecordsFilterState) => void;
}) {
  const state = useLive();
  const topic = useLiveTopic("live.records");
  const { cachedAt } = topic;
  const [draft, setDraft] = useState(filters);
  const [paused, setPaused] = useState(false);
  const [frozen, setFrozen] = useState<LiveRecord[] | null>(null);
  const [selected, setSelected] = useState<LiveRecord | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [trendMetric, setTrendMetric] = useState<TrendMetric>("requests");
  const announced = useRef<number | null>(null);
  const initialized = useRef(false);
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
  const records = topic.payload?.records;
  const allRows = useMemo(() => records ?? [], [records]);
  const visible = useMemo(() => (paused && frozen ? frozen : allRows), [paused, frozen, allRows]);
  useLayoutEffect(() => {
    const head = visible[0]?.event_id ?? null;
    const previous = headRef.current;
    headRef.current = head;
    if (previous === null || previous === head) return;
    const host = scrollHostRef.current?.querySelector<HTMLElement>(".table-virtual-scroll");
    if (!host || host.scrollTop <= 0) return;
    // Compensate the head insert so a live record never yanks a reading user
    // back to the top of the windowed table (REQ-LIVE-030).
    const index = visible.findIndex((record) => record.event_id === previous);
    if (index > 0) host.scrollTop += index * RECORD_ROW_HEIGHT;
  }, [visible]);
  const frozenIds = new Set((frozen ?? []).map((record) => record.event_id));
  const newCount =
    paused && frozen ? allRows.filter((record) => !frozenIds.has(record.event_id)).length : 0;
  const trend = recordsTrend(allRows, trendMetric, state.now, 10);
  useEffect(() => {
    if (!initialized.current) {
      if (cachedAt !== null) {
        initialized.current = true;
        announced.current = allRows.length;
      }
      return;
    }
    const added = allRows.length - (announced.current ?? allRows.length);
    announced.current = allRows.length;
    if (added > 0) setAnnouncement(`新增 ${added} 条实时记录`);
  }, [allRows.length, cachedAt]);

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
  const columns: Column<LiveRecord>[] = resolveRecordColumns(
    "live.records",
    columnPreference.preference,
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
        id="live-records"
        title="实时记录"
        description="记录来自终态用量事件；默认 50 条。暂停只冻结列表，新记录继续累计计数并保留。"
        controls={
          <div className="flex flex-wrap items-center gap-2">
            {/* 说明性文字在左，操作控件（条数、暂停）在右端。 */}
            <CachedSnapshotNote view={topic} state={state} />
            <fieldset className="segmented-control range-control">
              <legend className="visually-hidden">记录条数</legend>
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
            <Button
              variant="secondary"
              aria-pressed={paused}
              onClick={() => {
                if (paused) {
                  setPaused(false);
                  setFrozen(null);
                } else {
                  setFrozen(allRows);
                  setPaused(true);
                }
              }}
            >
              {paused ? (
                <Play size={14} aria-hidden="true" />
              ) : (
                <Pause size={14} aria-hidden="true" />
              )}
              {paused ? "继续" : "暂停"}
            </Button>
            <StatusBadge tone={paused ? "warning" : "neutral"}>
              {paused ? `已暂停 · 新增 ${newCount}` : `${allRows.length} 条`}
            </StatusBadge>
          </div>
        }
      >
        <div className="space-y-4">
          <p className="visually-hidden" aria-live="polite" aria-atomic="true">
            {announcement}
          </p>
          <form
            className="live-filter-bar"
            onSubmit={submit}
            onReset={() => {
              setDraft(emptyRecordFilters);
              onFilters(emptyRecordFilters);
            }}
          >
            <label className="grid gap-1 text-xs" htmlFor="live-filter-model">
              模型
              <SearchSelect
                id="live-filter-model"
                label="模型"
                value={draft.model}
                options={modelOptions}
                onChange={(value) => setDraft((current) => ({ ...current, model: value }))}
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
                onChange={(value) => setDraft((current) => ({ ...current, resolved_model: value }))}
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
                onChange={(value) => setDraft((current) => ({ ...current, upstream: value }))}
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
                onValueChange={(value) => setDraft((current) => ({ ...current, status: value }))}
              />
            </div>
            <label className="grid gap-1 text-xs" htmlFor="live-filter-key">
              下游 Key
              <SearchSelect
                id="live-filter-key"
                label="下游 Key"
                value={draft.downstream_key}
                options={keyOptions}
                onChange={(value) => setDraft((current) => ({ ...current, downstream_key: value }))}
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
          <div className="live-record-trend">
            <span className="muted text-xs">最近 10 分钟记录序列</span>
            <div className="flex items-center gap-1">
              {(["requests", "tokens", "cost"] as const).map((entry) => (
                <Button
                  key={entry}
                  variant="secondary"
                  aria-pressed={trendMetric === entry}
                  onClick={() => setTrendMetric(entry)}
                >
                  {entry === "requests" ? "请求量" : entry === "tokens" ? "Token" : "费用"}
                </Button>
              ))}
            </div>
            <StepTrend
              points={trend}
              color={recordTrendHues[trendMetric]}
              valueFormatter={(value) =>
                trendMetric === "cost" ? displayMoney(value) : displayNumber(value)
              }
              labelFormatter={(at) => displayTime(new Date(at).toISOString())}
            />
            <p className="muted text-xs">迷你趋势与活动图使用同一请求/Token/费用口径。</p>
          </div>
          {paused && (
            <p className="live-cached-note" role="status" aria-live="polite">
              列表已暂停；期间新增 {newCount} 条，继续后不会丢失。
            </p>
          )}
          <TopicGate view={topic} label="正在等待实时记录">
            <div ref={scrollHostRef}>
              <DataTable
                caption="实时记录"
                captionHidden
                columns={columns}
                rows={visible}
                rowKey={(row) => row.event_id}
                emptyTitle="当前筛选没有实时记录"
                emptyDescription="调整筛选条件，或等待新的终态事件。实时记录不显示请求正文或请求头。"
                stickyLastColumn
                virtualization={{ rowHeight: RECORD_ROW_HEIGHT }}
                rowAttrs={(row) => ({
                  onClick: () => setSelected(row),
                  style: { cursor: "pointer" },
                })}
              />
            </div>
          </TopicGate>
        </div>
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
