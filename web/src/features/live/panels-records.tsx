import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import { Pause, Play } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { type Column, DataTable } from "../../components/data-table";
import { Button, Input, StatusBadge } from "../../components/primitives";
import { Select } from "../../components/select";
import { StepTrend } from "../../components/time-series-chart";
import { queryKeys } from "../../lib/query-client";
import { displayMoney, displayMs, displayNumber, displayTime } from "../overview/usage";
import { outcomeTone, requestsApi } from "../requests/api";
import { compressionRows, hasCompressionFacts } from "../requests/compression";
import { useLive, useLiveTopic } from "./context";
import type { LiveRecord } from "./contract";
import { recordsTrend } from "./derive";
import { outcomeLabels } from "./format";
import { CachedSnapshotNote, LiveSection, TopicGate } from "./ui";
import { UpstreamLabel } from "./upstream-label";

type TrendMetric = "requests" | "tokens" | "cost";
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
  const allRows = topic.payload?.records ?? [];
  const visible = paused && frozen ? frozen : allRows;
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
      model: String(form.get("model") ?? "").trim(),
      resolved_model: String(form.get("resolved_model") ?? "").trim(),
      upstream: String(form.get("upstream") ?? "").trim(),
      status: String(form.get("status") ?? ""),
      downstream_key: String(form.get("downstream_key") ?? "").trim(),
      source: String(form.get("source") ?? "").trim(),
    };
    setDraft(next);
    onFilters(next);
  };

  const columns: Column<LiveRecord>[] = [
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
          aria-label={`查看实时记录 ${row.request_id}`}
          onClick={(event) => {
            trigger.current = event.currentTarget;
            setSelected(row);
          }}
        >
          查看
        </Button>
      ),
    },
  ];

  return (
    <>
      <LiveSection
        id="live-records"
        title="实时记录"
        description="记录来自终态用量事件；默认 50 条。暂停只冻结列表，新记录继续累计计数并保留。"
        controls={
          <div className="flex flex-wrap items-center gap-2">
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
            <CachedSnapshotNote view={topic} state={state} />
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
              <Input
                id="live-filter-model"
                name="model"
                defaultValue={draft.model}
                placeholder="请求模型"
              />
            </label>
            <label className="grid gap-1 text-xs" htmlFor="live-filter-resolved">
              解析后模型
              <Input
                id="live-filter-resolved"
                name="resolved_model"
                defaultValue={draft.resolved_model}
                placeholder="全局模型"
              />
            </label>
            <label className="grid gap-1 text-xs" htmlFor="live-filter-upstream">
              上游
              <Input
                id="live-filter-upstream"
                name="upstream"
                defaultValue={draft.upstream}
                placeholder="上游 ID"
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
              <Input
                id="live-filter-key"
                name="downstream_key"
                defaultValue={draft.downstream_key}
                placeholder="Key ID"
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
            <DataTable
              caption="实时记录"
              captionHidden
              columns={columns}
              rows={visible}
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
  const columns: Column<LiveRecord>[] = [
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
    { key: "tokens", header: "Token", cell: (row) => displayNumber(row.total_tokens) },
    {
      key: "detail",
      header: "详情",
      cell: (row) => (
        <Button
          variant="secondary"
          aria-label={`查看实时记录 ${row.request_id}`}
          onClick={(event) => {
            trigger.current = event.currentTarget;
            setSelected(row);
          }}
        >
          查看
        </Button>
      ),
    },
  ];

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

function DetailGroup({ title, rows }: { title: string; rows: Array<[string, ReactNode]> }) {
  return (
    <section className="border-t border-[var(--border-quiet)] pt-4 first:border-t-0 first:pt-0">
      <h3 className="mb-3 font-semibold">{title}</h3>
      <dl className="grid grid-cols-2 gap-4">
        {rows.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="muted text-xs">{label}</dt>
            <dd className="mt-1 break-all tabular-nums">{value ?? "—"}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function LiveRecordDrawer({
  record: row,
  onClose,
  onRestoreFocus,
}: {
  record: LiveRecord;
  onClose: () => void;
  onRestoreFocus: () => void;
}) {
  // The live row carries the metadata the terminal event exposed; the
  // details endpoint fills token dimensions, bytes and error fields. When it
  // is unavailable (for example a demo-only synthetic record) the row still
  // renders without inventing values.
  const detail = useQuery({
    queryKey: queryKeys.request(row.request_id),
    queryFn: ({ signal }) => requestsApi.detail(row.request_id, signal),
    retry: false,
    staleTime: 5_000,
  });
  const record = detail.data ? { ...row, ...detail.data } : row;
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className="fixed inset-y-0 right-0 z-[90] w-full max-w-[640px] overflow-y-auto border-l border-border bg-surface px-5 py-6 text-fg shadow-xl sm:px-6"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onRestoreFocus();
          }}
        >
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <Dialog.Title className="text-xl">实时记录详情</Dialog.Title>
              <Dialog.Description className="muted mt-1 break-all font-mono text-xs">
                {record.request_id}
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <Button variant="secondary">关闭</Button>
            </Dialog.Close>
          </div>
          <div className="mt-5 space-y-4">
            <DetailGroup
              title="请求与尝试"
              rows={[
                ["时间", displayTime(record.occurred_at)],
                ["端点", record.endpoint ?? "—"],
                ["请求模型", record.requested_model ?? "—"],
                ["解析后模型", record.resolved_model ?? "—"],
                ["上游模型", record.upstream_model ?? "—"],
                [
                  "上游",
                  <UpstreamLabel
                    key="upstream"
                    id={record.upstream_id}
                    name={record.upstream_name}
                  />,
                ],
                ["尝试次数", displayNumber(record.attempt_count)],
                [
                  "状态",
                  <StatusBadge key="status" tone={outcomeTone(record.outcome)}>
                    {outcomeLabels[record.outcome] ?? "未知状态"}
                  </StatusBadge>,
                ],
                ["HTTP 状态", displayNumber(record.http_status)],
                [
                  "状态码改写",
                  record.status_rewritten_from == null
                    ? "—"
                    : `${record.status_rewritten_from} → ${record.http_status ?? "—"}`,
                ],
              ]}
            />
            <DetailGroup
              title="延迟"
              rows={[
                ["TTFT", displayMs(record.ttft_ms)],
                ["总耗时", displayMs(record.duration_ms)],
                ["上游 TTFB", displayMs(record.upstream_ttfb_ms)],
              ]}
            />
            <DetailGroup
              title="用量"
              rows={[
                ["总 Token", displayNumber(record.total_tokens)],
                ["输入 Token", displayNumber(record.input_tokens)],
                ["缓存读", displayNumber(record.cached_input_tokens)],
                ["缓存写", displayNumber(record.cache_write_tokens)],
                ["输出 Token", displayNumber(record.output_tokens)],
                ["推理 Token", displayNumber(record.reasoning_tokens)],
                ["费用", displayMoney(record.cost_usd)],
                ["请求字节", displayNumber(record.request_bytes)],
                ["响应字节", displayNumber(record.response_bytes)],
              ]}
            />
            {hasCompressionFacts(record) && (
              <DetailGroup title="传输压缩" rows={compressionRows(record)} />
            )}
            <DetailGroup
              title="错误与出站"
              rows={[
                ["结果分类", outcomeLabels[record.outcome] ?? record.outcome],
                ["错误分类", record.error_class ?? "—"],
                ["错误码", record.error_code ?? "—"],
                [
                  "出站方式",
                  record.egress_mode === "proxy"
                    ? "代理"
                    : record.egress_mode === "direct"
                      ? "直连"
                      : "—",
                ],
                ["代理档案", record.egress_proxy_id ?? "—"],
                ["下游 Key", record.downstream_key_name ?? record.downstream_key_id ?? "—"],
                ["Prompt 缓存 Key", record.prompt_cache_key ?? "—"],
                ["来源", record.source ?? "—"],
                ["亲和来源", record.affinity_source ?? "—"],
                ["亲和纪元", displayNumber(record.affinity_epoch)],
                ["亲和 Generation", displayNumber(record.affinity_generation)],
                ["亲和首次目标", record.affinity_upstream_id ?? "—"],
              ]}
            />
            <p className="muted text-xs">
              详情只展示元数据，不包含请求/响应正文或请求头。
              {record.request_id && (
                <Link
                  className="ml-2"
                  to={`/requests?request=${encodeURIComponent(record.request_id)}`}
                >
                  在“请求”页查看
                </Link>
              )}
            </p>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
