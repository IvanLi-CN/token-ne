import * as Dialog from "@radix-ui/react-dialog";
import * as Popover from "@radix-ui/react-popover";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, MoreVertical, Network, Pause, Play } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { type Column, DataTable } from "../../components/data-table";
import { Button, EmptyState, Input, StatusBadge } from "../../components/primitives";
import { Select } from "../../components/select";
import { StepTrend } from "../../components/time-series-chart";
import { Tooltip } from "../../components/tooltip";
import { conversationAffinityApi } from "../../lib/api";
import { queryKeys } from "../../lib/query-client";
import { displayMoney, displayMs, displayNumber, displayTime } from "../overview/usage";
import { outcomeLabel, outcomeTone, requestsApi } from "../requests/api";
import { compressionRows, hasCompressionFacts } from "../requests/compression";
import { AdaptiveValue } from "./adaptive-value";
import { useLive, useLiveTopic } from "./context";
import type { LiveConversation, LiveModelMetric, LiveRecord } from "./contract";
import { ConversationAffinityDialog } from "./conversation-affinity";
import { ConversationList } from "./conversation-list";
import { recordsTrend } from "./derive";
import { egressStateMeta, outcomeLabels } from "./format";
import { CachedSnapshotNote, LiveSection, TopicGate } from "./ui";
import { UpstreamChip, UpstreamLabel } from "./upstream-label";

export type SortKey = "last_invocation" | "cost" | "tokens" | "created_at";
const sortOptions: Array<{ value: SortKey; label: string }> = [
  { value: "last_invocation", label: "最近调用" },
  { value: "cost", label: "费用" },
  { value: "tokens", label: "Token" },
  { value: "created_at", label: "创建时间" },
];

type TrendMetric = "requests" | "tokens" | "cost";
const recordTrendHues: Record<TrendMetric, string> = {
  requests: "var(--series-1, var(--primary))",
  tokens: "var(--series-2, var(--primary))",
  cost: "var(--series-3, var(--accent))",
};

function SortHeader({
  label,
  active,
  descending,
  onClick,
}: {
  label: string;
  active: boolean;
  descending: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" aria-pressed={active} onClick={onClick} className="live-sort-button">
      {label}
      {active ? <span aria-hidden="true">{descending ? "↓" : "↑"}</span> : null}
    </button>
  );
}

export function ModelsSection() {
  const state = useLive();
  const topic = useLiveTopic("live.models");
  const [detailed, setDetailed] = useState(false);
  const [sort, setSort] = useState<{ key: keyof LiveModelMetric; descending: boolean }>({
    key: "tpm",
    descending: true,
  });
  const models = topic.payload?.models ?? [];
  const sorted = [...models].sort((left, right) => {
    const a = left[sort.key];
    const b = right[sort.key];
    if (a == null && b == null) return 0;
    if (a == null) return 1;
    if (b == null) return -1;
    if (typeof a === "number" && typeof b === "number") return sort.descending ? b - a : a - b;
    return sort.descending
      ? String(b).localeCompare(String(a))
      : String(a).localeCompare(String(b));
  });
  const header = (key: keyof LiveModelMetric, label: string) => (
    <SortHeader
      label={label}
      active={sort.key === key}
      descending={sort.descending}
      onClick={() =>
        setSort((current) =>
          current.key === key
            ? { ...current, descending: !current.descending }
            : { key, descending: true },
        )
      }
    />
  );
  const columns: Column<LiveModelMetric>[] = detailed
    ? [
        {
          key: "model",
          header: header("model", "模型"),
          cell: (row) => <span className="live-mono">{row.model}</span>,
        },
        { key: "tpm", header: header("tpm", "TPM"), cell: (row) => displayNumber(row.tpm) },
        {
          key: "streaming",
          header: "流式占比",
          cell: (row) =>
            row.requests === 0 || row.streaming_requests == null
              ? "—"
              : `${((row.streaming_requests / row.requests) * 100).toFixed(1)}%`,
        },
        {
          key: "response",
          header: header("avg_response_ms", "平均响应"),
          cell: (row) => displayMs(row.avg_response_ms),
        },
        {
          key: "ttft",
          header: header("avg_ttft_ms", "平均 TTFT"),
          cell: (row) => displayMs(row.avg_ttft_ms),
        },
        {
          key: "wall",
          header: header("wall_clock_ms", "墙钟"),
          cell: (row) => displayMs(row.wall_clock_ms),
        },
        {
          key: "cumulative",
          header: header("cumulative_ms", "累计时长"),
          cell: (row) => displayMs(row.cumulative_ms),
        },
        {
          key: "parallelism",
          header: header("parallelism", "并行度"),
          cell: (row) => displayNumber(row.parallelism),
        },
      ]
    : [
        {
          key: "model",
          header: header("model", "模型"),
          cell: (row) => <span className="live-mono">{row.model}</span>,
        },
        { key: "tpm", header: header("tpm", "TPM"), cell: (row) => displayNumber(row.tpm) },
        {
          key: "response",
          header: header("avg_response_ms", "平均响应"),
          cell: (row) => displayMs(row.avg_response_ms),
        },
        {
          key: "ttft",
          header: header("avg_ttft_ms", "平均 TTFT"),
          cell: (row) => displayMs(row.avg_ttft_ms),
        },
        {
          key: "parallelism",
          header: header("parallelism", "并行度"),
          cell: (row) => displayNumber(row.parallelism),
        },
      ];
  return (
    <LiveSection
      id="live-models"
      title="模型性能"
      description={`按解析后模型分组，只统计成功且 Token 用量可用的请求。墙钟是全局活跃时间并集；跨模型重叠时各行之和可能超过全局值。`}
      controls={
        <div className="flex flex-wrap items-center gap-2">
          <fieldset className="segmented-control range-control">
            <legend className="visually-hidden">模型性能模式</legend>
            <button type="button" aria-pressed={!detailed} onClick={() => setDetailed(false)}>
              简单
            </button>
            <button type="button" aria-pressed={detailed} onClick={() => setDetailed(true)}>
              详细
            </button>
          </fieldset>
          <CachedSnapshotNote view={topic} state={state} />
        </div>
      }
    >
      <TopicGate view={topic} label="正在等待模型性能数据">
        {models.length === 0 ? (
          <EmptyState title="暂无模型性能样本" compact>
            只有成功且带 Token 用量的请求会进入此表；出现样本后自动更新。
          </EmptyState>
        ) : (
          <DataTable
            caption="模型性能"
            captionHidden
            columns={columns}
            rows={sorted}
            rowKey={(row) => row.model}
            emptyTitle="当前范围没有模型样本"
          />
        )}
      </TopicGate>
    </LiveSection>
  );
}

function Sparkline({ points }: { points: Array<{ bucket: string; requests: number }> }) {
  const max = Math.max(1, ...points.map((point) => point.requests));
  return (
    <div className="live-sparkline" role="img" aria-label="最近请求迷你趋势">
      {points.length === 0 ? (
        <span className="muted text-xs">无活动</span>
      ) : (
        points.map((point) => (
          <span
            key={point.bucket}
            title={`${displayTime(point.bucket)} · ${point.requests} 次`}
            style={{ height: `${Math.max(6, (point.requests / max) * 100)}%` }}
          />
        ))
      )}
    </div>
  );
}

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

export function ConversationCard({
  conversation,
  onOpenAffinity,
}: {
  conversation: LiveConversation;
  onOpenAffinity: (conversation: LiveConversation) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const recent = conversation.recent ?? [];
  const affinityKey =
    conversation.downstream_key_id && conversation.prompt_cache_key
      ? {
          downstream_key_id: conversation.downstream_key_id,
          prompt_cache_key: conversation.prompt_cache_key,
        }
      : null;
  const affinity = useQuery({
    queryKey: affinityKey
      ? queryKeys.conversationAffinity(affinityKey.downstream_key_id, affinityKey.prompt_cache_key)
      : ["live", "affinity", "card", "missing"],
    queryFn: ({ signal }) => {
      if (!affinityKey) throw new Error("affinity key is unavailable");
      return conversationAffinityApi.get(affinityKey, signal);
    },
    // A card-level fetch for every visible conversation would turn a 100-row
    // page into 100 authenticated requests. Load it only after interaction.
    enabled: affinityKey !== null && moreOpen,
    retry: false,
    staleTime: 30_000,
  });
  const fallback = affinity.data?.fallback ?? null;
  return (
    <article className="live-conversation">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="live-mono truncate" title={conversation.key}>
            {conversation.prompt_cache_key ?? conversation.key}
          </h3>
          <p className="muted mt-1 text-xs">
            下游 Key {conversation.downstream_key_id ?? "未知"} · 模型{" "}
            {conversation.models.length > 0 ? conversation.models.join("、") : "—"}
          </p>
          {fallback && (
            <div className="mt-1">
              <UpstreamChip id={fallback.upstream_id} name={fallback.upstream_name} />
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <StatusBadge tone={conversation.failure_requests > 0 ? "warning" : "success"}>
            {conversation.failure_requests > 0 ? "含失败" : "全部成功"}
          </StatusBadge>
          {affinityKey && (
            <Popover.Root open={moreOpen} onOpenChange={setMoreOpen}>
              <Popover.Trigger asChild>
                <Button
                  ref={moreRef}
                  variant="secondary"
                  ghost
                  icon
                  className="conversation-more-button"
                  aria-label="更多会话操作"
                  title="更多会话操作"
                >
                  <MoreVertical size={14} aria-hidden="true" />
                </Button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  className="conversation-actions-content"
                  align="end"
                  sideOffset={6}
                  aria-label="会话操作"
                >
                  <button
                    type="button"
                    className="conversation-action"
                    onClick={() => {
                      setMoreOpen(false);
                      onOpenAffinity(conversation);
                    }}
                  >
                    <Network size={14} aria-hidden="true" />
                    亲和
                  </button>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          )}
        </div>
      </div>
      <dl className="live-conversation-facts">
        <div>
          <dt>请求</dt>
          <dd>
            {conversation.requests}{" "}
            <span className="muted">
              / 成功 {conversation.success_requests} · 失败 {conversation.failure_requests}
            </span>
          </dd>
        </div>
        <div>
          <dt>Token</dt>
          <dd>
            <Tooltip content={<TokenBreakdown conversation={conversation} />}>
              <span>
                <AdaptiveValue value={conversation.total_tokens} />
              </span>
            </Tooltip>
          </dd>
        </div>
        <div>
          <dt>费用</dt>
          <dd>{displayMoney(conversation.cost_usd)}</dd>
        </div>
        <div>
          <dt>首末调用</dt>
          <dd className="text-xs">
            {conversation.first_at ? displayTime(conversation.first_at) : "—"} ～{" "}
            {conversation.last_at ? displayTime(conversation.last_at) : "—"}
          </dd>
        </div>
      </dl>
      <Sparkline points={conversation.sparkline ?? []} />
      <Button
        variant="secondary"
        aria-expanded={expanded}
        aria-controls={`conversation-${conversation.key}`}
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? (
          <ChevronDown size={14} aria-hidden="true" />
        ) : (
          <ChevronRight size={14} aria-hidden="true" />
        )}
        {expanded ? "收起最近调用" : `展开最近调用（${recent.length}）`}
      </Button>
      {expanded && (
        <ul id={`conversation-${conversation.key}`} className="live-recent-list">
          {recent.length === 0 ? (
            <li className="muted">会话还没有完成调用。</li>
          ) : (
            recent.map((record) => (
              <li key={record.event_id}>
                <time dateTime={record.occurred_at}>{displayTime(record.occurred_at)}</time>
                <span>{record.resolved_model ?? record.requested_model ?? "—"}</span>
                <StatusBadge tone={outcomeTone(record.outcome)}>
                  {outcomeLabel(record.outcome)}
                </StatusBadge>
                <span className="muted">{displayNumber(record.total_tokens)} tok</span>
              </li>
            ))
          )}
        </ul>
      )}
    </article>
  );
}

export function WorkingSetSection({
  sort,
  onSort,
  limit,
  onLimit,
  onFilterUpstream,
  preview = false,
  onOpenFull,
}: {
  sort: SortKey;
  onSort: (next: SortKey) => void;
  limit: number;
  onLimit: (next: number) => void;
  onFilterUpstream: (upstreamId: string) => void;
  preview?: boolean;
  onOpenFull?: () => void;
}) {
  const state = useLive();
  const conversations = useLiveTopic("live.conversations");
  const liveUpstreams = useLiveTopic("live.upstreams");
  const [view, setView] = useState<"conversations" | "upstreams">("conversations");
  const [affinityTarget, setAffinityTarget] = useState<LiveConversation | null>(null);
  const activeView = preview ? "conversations" : view;

  const allConversations = conversations.payload?.conversations ?? [];
  const shownConversations = preview ? allConversations.slice(0, 4) : allConversations;
  const conversationCount = allConversations.length;
  return (
    <LiveSection
      id="live-working-set"
      title="工作集"
      description={
        preview
          ? "最近 5 分钟的在途与完成会话；完整列表在“会话”。"
          : "只覆盖在途请求与最近 5 分钟完成事件；离开窗口的会话会从这里移除，不作为历史列表保留。"
      }
      controls={
        preview ? (
          <div className="flex flex-wrap items-center gap-2">
            <CachedSnapshotNote view={conversations} state={state} />
            {onOpenFull && (
              <Button variant="secondary" onClick={onOpenFull}>
                查看全部会话
              </Button>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <fieldset className="segmented-control range-control">
              <legend className="visually-hidden">工作集视图</legend>
              <button
                type="button"
                aria-pressed={view === "conversations"}
                onClick={() => setView("conversations")}
              >
                会话
              </button>
              <button
                type="button"
                aria-pressed={view === "upstreams"}
                onClick={() => setView("upstreams")}
              >
                上游
              </button>
            </fieldset>
            {view === "conversations" && (
              <div className="flex items-center gap-2">
                <span className="muted text-xs">排序</span>
                <Select
                  label="会话排序"
                  value={sort}
                  options={sortOptions}
                  onValueChange={(value) => onSort(value as SortKey)}
                />
                <CachedSnapshotNote view={conversations} state={state} />
              </div>
            )}
          </div>
        )
      }
    >
      <>
        {activeView === "conversations" ? (
          <TopicGate view={conversations} label="正在等待会话数据">
            {conversationCount === 0 ? (
              <EmptyState title="当前没有实时会话" compact>
                会话来自在途请求与最近 5 分钟完成事件；等待新请求或调整实时记录筛选。
              </EmptyState>
            ) : (
              <div className="space-y-4">
                {preview ? (
                  <div className="live-conversation-grid">
                    {shownConversations.map((conversation) => (
                      <ConversationCard
                        key={conversation.key}
                        conversation={conversation}
                        onOpenAffinity={setAffinityTarget}
                      />
                    ))}
                  </div>
                ) : (
                  <ConversationList
                    conversations={shownConversations}
                    hasMore={conversations.payload?.has_more ?? false}
                    limit={limit}
                    onLoadMore={() => onLimit(Math.min(100, limit + 20))}
                    onOpenAffinity={setAffinityTarget}
                  />
                )}
              </div>
            )}
          </TopicGate>
        ) : (
          <TopicGate view={liveUpstreams} label="正在等待上游与代理状态">
            {(liveUpstreams.payload?.upstreams ?? []).length === 0 ? (
              <EmptyState title="还没有上游" compact>
                在 Upstreams 中创建上游后，这里会显示启用状态、代理运行态与最近流量。
              </EmptyState>
            ) : (
              <div className="live-upstream-grid">
                {(liveUpstreams.payload?.upstreams ?? []).map((upstream) => {
                  const runtime = upstream.runtime_state
                    ? egressStateMeta[upstream.runtime_state]
                    : undefined;
                  return (
                    <button
                      type="button"
                      key={upstream.id}
                      className="live-upstream-card"
                      onClick={() => onFilterUpstream(upstream.id)}
                      aria-label={`筛选上游 ${upstream.name} 的实时记录`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h3 className="truncate">{upstream.name}</h3>
                          <p className="muted text-xs live-mono">{upstream.id}</p>
                        </div>
                        <StatusBadge tone={upstream.enabled ? "success" : "neutral"}>
                          {upstream.enabled ? "已启用" : "已停用"}
                        </StatusBadge>
                      </div>
                      <dl className="live-upstream-facts">
                        <div>
                          <dt>出站</dt>
                          <dd>
                            {upstream.egress_proxy_id ? (
                              <StatusBadge tone={runtime?.tone ?? "neutral"}>
                                {runtime?.label ?? "未知"}
                              </StatusBadge>
                            ) : (
                              "直连"
                            )}
                          </dd>
                        </div>
                        <div>
                          <dt>绑定模型</dt>
                          <dd>{upstream.bound_models}</dd>
                        </div>
                        <div>
                          <dt>最近 5m</dt>
                          <dd>
                            {upstream.windows.m5.requests} 次 · 成功 {upstream.windows.m5.success} ·
                            失败 {upstream.windows.m5.failure}
                          </dd>
                        </div>
                        <div>
                          <dt>最近 1h</dt>
                          <dd>
                            {upstream.windows.h1.requests} 次 · 成功 {upstream.windows.h1.success} ·
                            失败 {upstream.windows.h1.failure}
                          </dd>
                        </div>
                        <div>
                          <dt>最后错误</dt>
                          <dd className="text-xs">{upstream.last_error ?? "—"}</dd>
                        </div>
                        <div>
                          <dt>最近测试</dt>
                          <dd className="text-xs">
                            {upstream.last_test
                              ? `${upstream.last_test.ok ? "通过" : "失败"} · ${
                                  upstream.last_test.at
                                    ? displayTime(upstream.last_test.at)
                                    : "时间未知"
                                }`
                              : "未知"}
                          </dd>
                        </div>
                      </dl>
                    </button>
                  );
                })}
              </div>
            )}
          </TopicGate>
        )}
        <ConversationAffinityDialog
          downstreamKeyId={affinityTarget?.downstream_key_id ?? ""}
          promptCacheKey={affinityTarget?.prompt_cache_key ?? ""}
          open={affinityTarget !== null}
          onOpenChange={(open) => {
            if (!open) setAffinityTarget(null);
          }}
        />
      </>
    </LiveSection>
  );
}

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
              <Link
                className="ml-2"
                to={`/requests?model=${encodeURIComponent(record.requested_model ?? "")}`}
              >
                在“请求”页查看
              </Link>
            </p>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
