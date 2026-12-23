import { useWindowVirtualizer } from "@tanstack/react-virtual";
import { useLayoutEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { type Column, DataTable } from "../../components/data-table";
import { Button, EmptyState } from "../../components/primitives";
import { SegmentedSwitch } from "../../components/segmented";
import { Select } from "../../components/select";
import { displayMs, displayNumber } from "../overview/usage";
import { ConversationCard, UpstreamCard } from "./cards";
import { useLive, useLiveTopic } from "./context";
import type { LiveModelMetric, LiveUpstreamCard } from "./contract";
import { ConversationList } from "./conversation-list";
import { conversationSessionLimit } from "./params";
import { CachedSnapshotNote, LiveSection, TopicGate } from "./ui";

export type SortKey = "last_invocation" | "cost" | "tokens" | "created_at";
const sortKeys: readonly SortKey[] = ["last_invocation", "cost", "tokens", "created_at"];
const sortOptions: Array<{ value: SortKey; label: string }> = [
  { value: "last_invocation", label: "最近调用" },
  { value: "cost", label: "费用" },
  { value: "tokens", label: "Token" },
  { value: "created_at", label: "创建时间" },
];

function parseSort(value: string | null): SortKey | null {
  return value !== null && sortKeys.includes(value as SortKey) ? (value as SortKey) : null;
}

/** Keep both session sorts when a card opens the shared detail page. */
function detailSearchFor(workingSetSort: SortKey, persistentSort: SortKey | null): string {
  const params = new URLSearchParams();
  if (workingSetSort !== "last_invocation") params.set("sort", workingSetSort);
  if (persistentSort && persistentSort !== "last_invocation") {
    params.set("sessions_sort", persistentSort);
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}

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
          header: header("avg_response_ms", "平均总耗时"),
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
          header: header("avg_response_ms", "平均总耗时"),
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
          <SegmentedSwitch label="模型性能模式" className="segmented-switch">
            <button type="button" aria-pressed={!detailed} onClick={() => setDetailed(false)}>
              简单
            </button>
            <button type="button" aria-pressed={detailed} onClick={() => setDetailed(true)}>
              详细
            </button>
          </SegmentedSwitch>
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

const MODEL_ROW_HEIGHT = 38;
/** A stable row estimate for the upstream grid; each mounted row is measured. */
const UPSTREAM_ROW_HEIGHT = 560;
/** Single-column cards until the 1660px desktop breakpoint, then two. */
const UPSTREAM_GRID_TWO_COLUMN_WIDTH = 1540;

/** The 1/2-card responsive contract, in columns. */
function upstreamColumnCount(width: number) {
  return width >= UPSTREAM_GRID_TWO_COLUMN_WIDTH ? 2 : 1;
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
  const [searchParams] = useSearchParams();
  const allConversations = conversations.payload?.conversations ?? [];
  // The shell leaves at most three 460px columns; a fourth preview card would
  // orphan on its own row.
  const shownConversations = preview ? allConversations.slice(0, 3) : allConversations;
  const conversationCount = allConversations.length;
  const detailSearch = detailSearchFor(sort, parseSort(searchParams.get("sessions_sort")));
  return (
    <LiveSection
      id="live-working-set"
      title="工作集"
      framed={false}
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
            <span className="muted text-xs">排序</span>
            <Select
              label="会话排序"
              value={sort}
              options={sortOptions}
              onValueChange={(value) => onSort(value as SortKey)}
            />
            <CachedSnapshotNote view={conversations} state={state} />
          </div>
        )
      }
    >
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
                    detailSearch={detailSearch}
                  />
                ))}
              </div>
            ) : (
              <ConversationList
                conversations={shownConversations}
                hasMore={conversations.payload?.has_more ?? false}
                limit={limit}
                onLoadMore={() => onLimit(Math.min(100, limit + 20))}
                detailSearch={detailSearch}
              />
            )}
          </div>
        )}
      </TopicGate>
    </LiveSection>
  );
}

/** The upstream live grid now belongs to the top-level 上游 surface. */
export function PersistentSessionsSection({
  sort,
  onSort,
  limit,
  onLimit,
}: {
  sort: SortKey;
  onSort: (next: SortKey) => void;
  limit: number;
  onLimit: (next: number) => void;
}) {
  const state = useLive();
  const sessions = useLiveTopic("live.sessions");
  const [searchParams] = useSearchParams();
  const conversations = sessions.payload?.conversations ?? [];
  const sessionLimit = conversationSessionLimit(limit);
  const detailSearch = detailSearchFor(
    parseSort(searchParams.get("sort")) ?? "last_invocation",
    sort,
  );
  return (
    <LiveSection
      id="live-persistent-sessions"
      title="持久会话"
      framed={false}
      description="跨时间窗口保留的会话；用量来自网关终态，标题、状态与模型等客户端元数据由可选 OMP 插件上报。"
      controls={
        <div className="flex flex-wrap items-center gap-2">
          <span className="muted text-xs">排序</span>
          <Select
            label="持久会话排序"
            value={sort}
            options={sortOptions}
            onValueChange={(value) => onSort(value as SortKey)}
          />
          <CachedSnapshotNote view={sessions} state={state} />
        </div>
      }
    >
      <TopicGate view={sessions} label="正在等待持久会话数据">
        {conversations.length === 0 ? (
          <EmptyState title="当前没有持久会话" compact>
            会话在首个请求终态写入后出现，并在保留期内持续可查；未安装 OMP 插件时只显示网关用量。
          </EmptyState>
        ) : (
          <ConversationList
            conversations={conversations}
            hasMore={(sessions.payload?.has_more ?? false) && sessionLimit < 100}
            capped={(sessions.payload?.has_more ?? false) && sessionLimit >= 100}
            limit={sessionLimit}
            onLoadMore={() => onLimit(sessionLimit < 50 ? 50 : 100)}
            detailSearch={detailSearch}
          />
        )}
      </TopicGate>
    </LiveSection>
  );
}

/** The upstream live grid now belongs to the top-level 上游 surface. */
export function UpstreamLiveSection() {
  const state = useLive();
  const liveUpstreams = useLiveTopic("live.upstreams");
  const navigate = useNavigate();
  const upstreams = liveUpstreams.payload?.upstreams ?? [];
  const inflightOverflow = liveUpstreams.payload?.inflight_overflow ?? 0;
  return (
    <LiveSection
      id="live-upstreams"
      title="上游运行态"
      framed={false}
      description="启用状态、代理运行态、所选窗口累计统计、右上角实时读数与调用记录；点击卡片打开上游详情。"
      controls={
        <div className="flex flex-wrap items-center gap-2">
          <CachedSnapshotNote view={liveUpstreams} state={state} />
          <Button variant="secondary" onClick={() => navigate("/upstreams?presentation=list")}>
            管理上游
          </Button>
        </div>
      }
    >
      <TopicGate view={liveUpstreams} label="正在等待上游与代理状态">
        {upstreams.length === 0 ? (
          <EmptyState title="还没有上游" compact>
            在上游列表中创建上游后，这里会显示启用状态、代理运行态与最近流量。
          </EmptyState>
        ) : (
          <UpstreamGrid upstreams={upstreams} inflightOverflow={inflightOverflow} />
        )}
      </TopicGate>
    </LiveSection>
  );
}

/**
 * The upstream grid, windowed: only the rows in view are mounted, and the
 * host is measured so the 1/2-card contract still holds (REQ-LIVE-030).
 */
function UpstreamGrid({
  upstreams,
  inflightOverflow,
}: {
  upstreams: LiveUpstreamCard[];
  inflightOverflow: number;
}) {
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
            .map((upstream) => (
              <UpstreamCard
                key={upstream.id}
                upstream={upstream}
                inflightOverflow={inflightOverflow}
              />
            ))}
        </li>
      ))}
    </ul>
  );
}

export {
  LiveRecordDrawer,
  RecordsPreview,
  RecordsSection,
} from "./panels-records";
export { ConversationCard };
