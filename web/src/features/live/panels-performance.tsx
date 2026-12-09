import * as Popover from "@radix-ui/react-popover";
import { useWindowVirtualizer } from "@tanstack/react-virtual";
import { ChevronDown, ChevronRight, Copy, MoreVertical, Network } from "lucide-react";
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { type Column, DataTable } from "../../components/data-table";
import { PanelPopover } from "../../components/panel-popover";
import { Button, EmptyState, StatusBadge } from "../../components/primitives";
import { Select } from "../../components/select";
import { Tooltip } from "../../components/tooltip";
import { displayMoney, displayMs, displayNumber, displayTime } from "../overview/usage";
import { outcomeLabel, outcomeTone } from "../requests/api";
import { AdaptiveValue } from "./adaptive-value";
import { WORK_SET_PARAM, WORK_SET_UPSTREAMS } from "./back-link";
import { useLive, useLiveTopic } from "./context";
import type { LiveConversation, LiveModelMetric, LiveUpstreamCard } from "./contract";

import { ConversationAffinitySummary, targetLabel } from "./conversation-affinity-summary";
import { ConversationList } from "./conversation-list";
import { conversationDetailPath, upstreamDetailPath } from "./detail-paths";
import { egressStateMeta } from "./format";
import { CachedSnapshotNote, LiveSection, TopicGate } from "./ui";

export type SortKey = "last_invocation" | "cost" | "tokens" | "created_at";
const sortOptions: Array<{ value: SortKey; label: string }> = [
  { value: "last_invocation", label: "最近调用" },
  { value: "cost", label: "费用" },
  { value: "tokens", label: "Token" },
  { value: "created_at", label: "创建时间" },
];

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
            virtualization={{ rowHeight: MODEL_ROW_HEIGHT }}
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
          <Tooltip
            key={point.bucket}
            content={`${displayTime(point.bucket)} · ${point.requests} 次`}
            delayDuration={0}
          >
            <span style={{ height: `${Math.max(6, (point.requests / max) * 100)}%` }} />
          </Tooltip>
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

export function ConversationCard({ conversation }: { conversation: LiveConversation }) {
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const moreRef = useRef<HTMLButtonElement>(null);
  const recent = conversation.recent ?? [];
  const detailPath = conversationDetailPath(conversation);
  const promptCacheKey = conversation.prompt_cache_key ?? null;

  const openDetail = () => {
    if (detailPath) navigate(detailPath);
  };
  // The card is one link plus its controls: the link is the whole-card hit
  // target and the chips row, the menu and the expander live outside it, so no
  // link contains an interactive descendant (REQ-LIVE-010, REQ-LIVE-018). The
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
      {detailPath && (
        <Link
          to={detailPath}
          className="absolute inset-0 rounded-[14px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--accent)]"
          aria-label={`打开会话 ${promptCacheKey} 详情`}
          onKeyDown={openFromKey}
        />
      )}
      {/* Only the interactive clusters sit above the stretched link; the title
          and the badge stay under it, so clicking the conversation name opens
          the detail page like the rest of the card (REQ-LIVE-010). */}
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="live-mono truncate">
            {conversation.prompt_cache_key ?? conversation.key}
          </h3>
          <div className="relative z-10">
            <ConversationAffinitySummary affinity={conversation.affinity} />
          </div>
        </div>
        <div className="relative z-10 flex shrink-0 items-center gap-2">
          <StatusBadge tone={conversation.failure_requests > 0 ? "warning" : "success"}>
            {conversation.failure_requests > 0 ? "含失败" : "全部成功"}
          </StatusBadge>
          <Popover.Root open={moreOpen} onOpenChange={setMoreOpen}>
            <Tooltip content="更多会话操作" side="bottom">
              <Popover.Trigger asChild>
                <Button
                  ref={moreRef}
                  variant="secondary"
                  ghost
                  icon
                  className="button-compact"
                  aria-label="更多会话操作"
                >
                  <MoreVertical size={14} aria-hidden="true" />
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
      </div>
      {copyState === "idle" ? null : (
        <p className="muted text-xs" role="status">
          {copyState === "copied" ? "已复制会话键。" : "复制失败，请手动选择会话键。"}
        </p>
      )}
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
          <dd className="relative z-10">
            <Tooltip content={<TokenBreakdown conversation={conversation} />}>
              <span>
                <AdaptiveValue value={conversation.total_tokens} tooltip={false} />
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
        className="relative z-10"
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

const UPSTREAM_CARD_MIN_WIDTH = 300;
const GRID_GAP = 14;
const MODEL_ROW_HEIGHT = 38;
/** A stable row estimate for the upstream grid; each mounted row is measured. */
const UPSTREAM_ROW_HEIGHT = 236;

/** The 1/2/3/4-card responsive contract, in columns. */
function upstreamColumnCount(width: number) {
  if (width <= 0) return 1;
  return Math.max(1, Math.floor((width + GRID_GAP) / (UPSTREAM_CARD_MIN_WIDTH + GRID_GAP)));
}

/**
 * Page-scroll windowing for the upstream grid: the same host measurement and
 * row estimate the conversation list uses, so offscreen cards stay unmounted
 * (REQ-LIVE-030).
 */
function useUpstreamGrid(upstreams: LiveUpstreamCard[]) {
  const hostRef = useRef<HTMLUListElement | null>(null);
  const [width, setWidth] = useState(0);
  const [scrollMargin, setScrollMargin] = useState(0);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const update = () => {
      const element = hostRef.current;
      if (!element) return;
      setWidth(element.clientWidth);
      setScrollMargin(Math.round(element.getBoundingClientRect().top + window.scrollY));
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(host);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, []);
  const columns = upstreamColumnCount(width);
  const rowCount = Math.ceil(upstreams.length / columns);
  const virtualizer = useWindowVirtualizer({
    count: rowCount,
    estimateSize: () => UPSTREAM_ROW_HEIGHT,
    overscan: 2,
    scrollMargin,
  });
  return { hostRef, columns, rowCount, scrollMargin, virtualizer };
}

export function WorkingSetSection({
  sort,
  onSort,
  limit,
  onLimit,
  preview = false,
  onOpenFull,
}: {
  sort: SortKey;
  onSort: (next: SortKey) => void;
  limit: number;
  onLimit: (next: number) => void;
  preview?: boolean;
  onOpenFull?: () => void;
}) {
  const state = useLive();
  const conversations = useLiveTopic("live.conversations");
  const liveUpstreams = useLiveTopic("live.upstreams");
  // The 会话/上游 grid is part of the address, so 上游详情 can return to the grid
  // its card came from and a shared `/live` URL restores it (REQ-LIVE-029).
  const [searchParams, setSearchParams] = useSearchParams();
  const view =
    searchParams.get(WORK_SET_PARAM) === WORK_SET_UPSTREAMS ? "upstreams" : "conversations";
  const setView = (next: "conversations" | "upstreams") => {
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        if (next === "conversations") params.delete(WORK_SET_PARAM);
        else params.set(WORK_SET_PARAM, next);
        return params;
      },
      { replace: true },
    );
  };
  const activeView = preview ? "conversations" : view;

  // REQ-LIVE-026: both topics publish the same hub tick. A number from one tick
  // must not be shown beside a number from another, and a tick missing on
  // either side is 未知 too.
  const conversationsTick = conversations.payload?.captured_at ?? null;
  const upstreamsTick = liveUpstreams.payload?.captured_at ?? null;
  const affinityAligned = conversationsTick !== null && conversationsTick === upstreamsTick;
  // A cut working set makes the counters describe part of the window: they are
  // unknown, not a smaller true number (REQ-LIVE-025, REQ-LIVE-026).
  const countsSettled = affinityAligned && liveUpstreams.payload?.working_set_truncated !== true;
  // REQ-LIVE-030: the upstream grid mounts only the rows in view. The host is
  // measured like the conversation list, so the 1/2/3/4-card contract holds.
  const upstreams = liveUpstreams.payload?.upstreams ?? [];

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
                    <ConversationCard key={conversation.key} conversation={conversation} />
                  ))}
                </div>
              ) : (
                <ConversationList
                  conversations={shownConversations}
                  hasMore={conversations.payload?.has_more ?? false}
                  limit={limit}
                  onLoadMore={() => onLimit(Math.min(100, limit + 20))}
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
            <UpstreamGrid upstreams={upstreams} countsSettled={countsSettled} />
          )}
        </TopicGate>
      )}
    </LiveSection>
  );
}

/**
 * The upstream grid, windowed: only the rows in view are mounted, and the
 * host is measured so the 1/2/3/4-card contract still holds (REQ-LIVE-030).
 */
function UpstreamGrid({
  upstreams,
  countsSettled,
}: {
  upstreams: LiveUpstreamCard[];
  countsSettled: boolean;
}) {
  const navigate = useNavigate();
  const upstreamGrid = useUpstreamGrid(upstreams);
  return (
    <ul
      ref={upstreamGrid.hostRef}
      aria-label="上游"
      className="live-upstream-virtual"
      style={{ height: upstreamGrid.virtualizer.getTotalSize() }}
    >
      {upstreamGrid.virtualizer.getVirtualItems().map((virtualRow) => (
        <li
          key={virtualRow.key}
          aria-setsize={upstreamGrid.rowCount}
          aria-posinset={virtualRow.index + 1}
          data-index={virtualRow.index}
          ref={upstreamGrid.virtualizer.measureElement}
          className="live-upstream-row"
          style={{
            transform: `translateY(${virtualRow.start - upstreamGrid.scrollMargin}px)`,
            gridTemplateColumns: `repeat(${upstreamGrid.columns}, minmax(0, 1fr))`,
          }}
        >
          {upstreams
            .slice(
              virtualRow.index * upstreamGrid.columns,
              (virtualRow.index + 1) * upstreamGrid.columns,
            )
            .map((upstream) => {
              const runtime = upstream.runtime_state
                ? egressStateMeta[upstream.runtime_state]
                : undefined;
              return (
                <article
                  key={upstream.id}
                  className="live-upstream-card relative cursor-pointer hover:border-[color:var(--primary)]"
                >
                  {/* The card's own hit target is this control and the
                          亲和对话 trigger below is its sibling: no interactive
                          content is nested inside a control (REQ-LIVE-018,
                          REQ-LIVE-025). */}
                  <button
                    type="button"
                    className="absolute inset-0 rounded-[14px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--primary)]"
                    aria-label={`打开上游 ${upstream.name} 详情`}
                    onClick={() => navigate(upstreamDetailPath(upstream.id))}
                  />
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
                      <dt>亲和对话</dt>
                      <dd>
                        {/* A null counter means the tick snapshot was
                                unavailable, and a counter from another hub tick
                                must not sit beside this page's cards: neither is
                                a real zero (REQ-LIVE-025, REQ-LIVE-026). */}
                        {upstream.affinity_conversations == null || !countsSettled ? (
                          "未知"
                        ) : (
                          <PanelPopover
                            label="各模型的有效目标"
                            content={
                              <div className="affinity-panel">
                                <p className="affinity-panel-title">各模型的有效目标</p>
                                <dl className="affinity-panel-rows">
                                  {(upstream.affinity_targets ?? []).map((row) => (
                                    <div
                                      key={`${row.model}|${row.effective_upstream_id ?? ""}`}
                                      className="affinity-panel-row"
                                    >
                                      <dt className="live-mono">{row.model}</dt>
                                      <dd>
                                        <span
                                          className={
                                            row.effective_upstream_name ? undefined : "muted"
                                          }
                                        >
                                          {targetLabel(
                                            row.effective_upstream_name,
                                            row.effective_upstream_id,
                                          )}
                                        </span>
                                        <span className="muted">
                                          {row.conversation_count} 个会话
                                        </span>
                                      </dd>
                                    </div>
                                  ))}
                                </dl>
                              </div>
                            }
                          >
                            {/* A real control: the per-model targets stay
                                    reachable by keyboard, not by hover alone
                                    (REQ-LIVE-018, REQ-LIVE-025). */}
                            <button
                              type="button"
                              className="relative z-10 cursor-pointer appearance-none border-0 bg-transparent p-0 text-left font-[family-name:inherit] text-[length:inherit] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--primary)]"
                              aria-label={`亲和对话 ${upstream.affinity_conversations} 个；查看各模型的有效目标`}
                            >
                              {upstream.affinity_conversations}
                              {upstream.affinity_models && upstream.affinity_models.length > 0 && (
                                <span className="muted">
                                  {" "}
                                  · {upstream.affinity_models.join("、")}
                                </span>
                              )}
                            </button>
                          </PanelPopover>
                        )}
                      </dd>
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
                </article>
              );
            })}
        </li>
      ))}
    </ul>
  );
}

export {
  emptyRecordFilters,
  LiveRecordDrawer,
  type RecordsFilterState,
  RecordsPreview,
  RecordsSection,
} from "./panels-records";
