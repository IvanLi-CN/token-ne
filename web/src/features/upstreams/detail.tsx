import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { type Column, DataTable } from "../../components/data-table";
import { Alert, Button, PageHeader, StatusBadge } from "../../components/primitives";
import { SegmentedSwitch } from "../../components/segmented";
import { Tooltip } from "../../components/tooltip";
import { queryKeys } from "../../lib/query-client";
import { useFeature } from "../features/feature-switch";
import { BackToUpstreams, upstreamBackTarget } from "../live/back-link";
import { LiveProvider, useLiveTopic } from "../live/context";
import type {
  LiveRecord,
  LiveTopicSpec,
  LiveUpstreamDetailPayload,
  UpstreamDetailConversation,
  UpstreamDetailLatency,
  UpstreamDetailMetrics,
  UpstreamDetailModel,
  UpstreamDetailSection,
} from "../live/contract";
import { routeIdIsValid } from "../live/conversation-detail";
import { conversationDetailPath } from "../live/detail-paths";
import { ScopedRecords } from "../live/scoped-records";
import { LiveSection, TopicGate } from "../live/ui";
import {
  type LiveWindow,
  liveWindowLabel,
  readLiveWindow,
  WindowSelector,
} from "../live/window-selector";
import { displayMoney, displayMs, displayNumber, displayTime } from "../overview/usage";
import { requestsApi } from "../requests/api";
import { requestDetailPath } from "../requests/detail-path";
import { routeTraceApi, routeTraceDisabled, routeTraceErrorMessage } from "../route-trace/api";
import { RouteTraceList } from "../route-trace/route-trace";
import { type Capability, type Upstream, upstreamsApi } from "./api";
import type { ModelFetchState } from "./binding-editor";
import { isUpstreamDetailTab, type UpstreamDetailTab, upstreamDetailPath } from "./paths";
import { UpstreamEditor } from "./upstream-editor";

const sections: Array<{ id: UpstreamDetailTab; label: string; summary: string }> = [
  {
    id: "conversations",
    label: "对话",
    summary: "所选窗口内落到该上游的会话，以及工作集中以该上游为有效目标的会话",
  },
  {
    id: "models",
    label: "模型",
    summary: "所选窗口内落到该上游的模型，以及工作集绑定涉及的模型",
  },
  { id: "records", label: "记录", summary: "该上游的作用域历史与实时尾部" },
  { id: "route", label: "路由", summary: "终态在此或经过此上游的请求尝试链" },
  { id: "settings", label: "设置", summary: "连接、模型绑定与请求策略；保存后下一轮配置快照生效" },
];

function UnavailableUpstream({ message }: { message: string }) {
  const { state } = useLocation();
  const target = upstreamBackTarget(state);
  return (
    <>
      <PageHeader
        title="上游详情"
        description="该地址无法定位到一个上游。"
        back={<BackToUpstreams />}
      />
      <Alert title="上游不可用" tone="warning">
        <p>{message}</p>
        <p>
          <Link to={target.to}>{target.label}</Link>
        </p>
      </Alert>
    </>
  );
}

interface CollectedPage<Row> {
  cursor: string | null;
  limit: number;
  rows: Row[];
  metrics: UpstreamDetailMetrics[];
  next: string | null;
}

interface Collection {
  conversations: Array<CollectedPage<UpstreamDetailConversation>>;
  models: Array<CollectedPage<UpstreamDetailModel>>;
}

const emptyCollection: Collection = { conversations: [], models: [] };

/** Row key of a batched metrics entry: one metrics row per scope + key. */
function metricsKey(scope: UpstreamDetailMetrics["scope"], key: string) {
  return `${scope}|${key}`;
}

function metricsIndex(pages: UpstreamDetailMetrics[][]): Map<string, UpstreamDetailMetrics> {
  const index = new Map<string, UpstreamDetailMetrics>();
  for (const page of pages) {
    for (const row of page) {
      const key = metricsKey(row.scope, row.key);
      if (!index.has(key)) index.set(key, row);
    }
  }
  return index;
}

/**
 * Ingest one answered page into the pages already read. The same
 * `(cursor, limit)` is re-emitted every few seconds answering the same request,
 * so a page that is already present is replaced in place — rows, metrics and
 * `next` — instead of being discarded as a duplicate; every other page keeps
 * the order and the values it was read with.
 */
function mergePage<Row>(
  pages: Array<CollectedPage<Row>>,
  page: CollectedPage<Row>,
): Array<CollectedPage<Row>> {
  const index = pages.findIndex(
    (existing) => existing.cursor === page.cursor && existing.limit === page.limit,
  );
  if (index === -1) return [...pages, page];
  const next = pages.slice();
  next[index] = page;
  return next;
}

/**
 * Latency block of one 对话/模型 row. Total duration leads, TTFT follows, and
 * upstream TTFB is auxiliary, matching REQ-LIVE-028's hierarchy.
 */
function MetricCell({ latency }: { latency: UpstreamDetailLatency | undefined }) {
  if (!latency) return <span className="muted">—</span>;
  return (
    <dl className="grid gap-1 text-xs">
      <div className="flex items-baseline gap-2">
        <dt className="muted w-16 shrink-0">总耗时</dt>
        <dd className="font-medium tabular-nums text-sm">
          {displayMs(latency.duration_avg_ms)}
          <span className="muted font-normal text-xs">
            {" "}
            平均 · p95 {displayMs(latency.duration_p95_ms)}
          </span>
        </dd>
      </div>
      <div className="flex items-baseline gap-2">
        <dt className="muted w-16 shrink-0">TTFT</dt>
        <dd className="tabular-nums">
          {displayMs(latency.ttft_avg_ms)}
          <span className="muted text-xs"> 平均 · p95 {displayMs(latency.ttft_p95_ms)}</span>
        </dd>
      </div>
      <div className="flex items-baseline gap-2">
        <dt className="muted w-16 shrink-0">上游 TTFB</dt>
        <dd className="muted tabular-nums">
          {displayMs(latency.ttfb_avg_ms)}
          <span className="text-xs"> 平均 · p95 {displayMs(latency.ttfb_p95_ms)}</span>
        </dd>
      </div>
    </dl>
  );
}

function ConversationCell({ row }: { row: UpstreamDetailConversation }) {
  const key = row.prompt_cache_key;
  const path = conversationDetailPath(row);
  // A conversation without an affinity key has no detail page to link to, so
  // it renders as plain text instead of a broken address (REQ-LIVE-027).
  // One line per row either way: the table virtualizes at a fixed row height
  // and never measures, so a wrapped 256-char key would drift the spacers and
  // clip; the full value stays in the tooltip (SPEC.md:335).
  if (path) {
    return (
      <Tooltip content={key ?? row.key}>
        <Link className="live-mono block max-w-40 truncate" to={path}>
          {key}
        </Link>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={key ?? row.key}>
      <span className="live-mono block max-w-40 truncate">{key ?? row.key}</span>
    </Tooltip>
  );
}

function conversationColumns(
  index: Map<string, UpstreamDetailMetrics>,
  window: LiveWindow,
): Column<UpstreamDetailConversation>[] {
  const windowLabel = liveWindowLabel(window);
  const metricColumns: Column<UpstreamDetailConversation>[] =
    window === "5m"
      ? [
          {
            key: "window",
            header: "最近 5 分钟",
            cell: (row) => (
              <MetricCell latency={index.get(metricsKey("conversation", row.key))?.m5} />
            ),
          },
        ]
      : [
          {
            key: "m5",
            header: "最近 5 分钟",
            cell: (row) => (
              <MetricCell latency={index.get(metricsKey("conversation", row.key))?.m5} />
            ),
          },
          {
            key: "window",
            header: `所选窗口（${windowLabel}）`,
            cell: (row) => (
              <MetricCell latency={index.get(metricsKey("conversation", row.key))?.window} />
            ),
          },
        ];
  return [
    { key: "conversation", header: "会话", cell: (row) => <ConversationCell row={row} /> },
    {
      key: "models",
      header: "模型",
      cell: (row) => {
        const models = (row.models ?? []).join("、");
        return models ? (
          <Tooltip content={models}>
            <span className="live-mono break-all line-clamp-1">{models}</span>
          </Tooltip>
        ) : (
          <span className="live-mono break-all line-clamp-1">—</span>
        );
      },
    },
    {
      key: "requests",
      header: "请求",
      cell: (row) => (
        <>
          {displayNumber(row.requests)}
          <span className="muted">
            {" "}
            / 成功 {displayNumber(row.success_requests)} · 失败{" "}
            {displayNumber(row.failure_requests)}
          </span>
        </>
      ),
    },
    {
      key: "tokens",
      header: "Token",
      cell: (row) => (
        <>
          {displayNumber(row.total_tokens)}
          <span className="muted">
            {" "}
            缓存率{" "}
            {(row.input_tokens_paired ?? 0) > 0
              ? `${(((row.cached_input_tokens_paired ?? 0) / (row.input_tokens_paired ?? 1)) * 100).toFixed(1)}%`
              : "—"}
          </span>
        </>
      ),
    },
    { key: "cost", header: "费用", cell: (row) => displayMoney(row.cost_usd) },
    {
      key: "last",
      header: "最近调用",
      cell: (row) => (row.last_at ? displayTime(row.last_at) : "—"),
    },
    ...metricColumns,
  ];
}

function modelColumns(
  index: Map<string, UpstreamDetailMetrics>,
  window: LiveWindow,
): Column<UpstreamDetailModel>[] {
  const windowLabel = liveWindowLabel(window);
  const metricColumns: Column<UpstreamDetailModel>[] =
    window === "5m"
      ? [
          {
            key: "window",
            header: "最近 5 分钟",
            cell: (row) => <MetricCell latency={index.get(metricsKey("model", row.model))?.m5} />,
          },
        ]
      : [
          {
            key: "m5",
            header: "最近 5 分钟",
            cell: (row) => <MetricCell latency={index.get(metricsKey("model", row.model))?.m5} />,
          },
          {
            key: "window",
            header: `所选窗口（${windowLabel}）`,
            cell: (row) => (
              <MetricCell latency={index.get(metricsKey("model", row.model))?.window} />
            ),
          },
        ];
  return [
    { key: "model", header: "模型", cell: (row) => <span className="live-mono">{row.model}</span> },
    { key: "requests", header: "请求", cell: (row) => displayNumber(row.requests) },
    {
      key: "tokens",
      header: "Token",
      cell: (row) => (
        <>
          {displayNumber(row.total_tokens)}
          <span className="muted">
            {" "}
            缓存率{" "}
            {(row.input_tokens_paired ?? 0) > 0
              ? `${(((row.cached_input_tokens_paired ?? 0) / (row.input_tokens_paired ?? 1)) * 100).toFixed(1)}%`
              : "—"}
          </span>
        </>
      ),
    },
    { key: "cost", header: "费用", cell: (row) => displayMoney(row.cost_usd) },
    {
      key: "last",
      header: "最近调用",
      cell: (row) => (row.last_at ? displayTime(row.last_at) : "—"),
    },
    ...metricColumns,
  ];
}

function rowsOf<Row>(pages: Array<CollectedPage<Row>>, rowKey: (row: Row) => string): Row[] {
  const seen = new Set<string>();
  const rows: Row[] = [];
  for (const page of pages) {
    for (const row of page.rows) {
      const key = rowKey(row);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
    }
  }
  return rows;
}

/**
 * `/upstreams/:upstream_id/:tab` (REQ-LIVE-028). 对话 and 模型 come from the
 * `live.upstream-detail` snapshot with their own cursor and limit; 记录 reuses
 * the scoped record list with the upstream filter; 设置 hosts the full editor.
 */
function UpstreamRouteSection({ upstreamId }: { upstreamId: string }) {
  const [searchParams] = useSearchParams();
  const scope = searchParams.get("scope") === "touched" ? "touched" : "terminal";
  const scopeHref = (next: "terminal" | "touched") => {
    const params = new URLSearchParams(searchParams);
    params.set("scope", next);
    return `?${params.toString()}`;
  };
  const navigate = useNavigate();
  const location = useLocation();
  const routeTraceEnabled = useFeature("routing.route_trace")?.value !== false;
  const traces = useQuery({
    queryKey: ["route-traces", "upstream", upstreamId, scope],
    queryFn: ({ signal }) =>
      routeTraceApi.tracesPage({ upstream_id: upstreamId, scope, limit: 20 }, signal),
    refetchInterval: 5_000,
    enabled: routeTraceEnabled,
  });
  if (!routeTraceEnabled || (traces.isError && routeTraceDisabled(traces.error))) {
    return (
      <LiveSection
        id="upstream-route"
        title="路由轨迹"
        description="路由轨迹已关闭；已存事实保留，重新启用后恢复读取。"
      >
        <p className="muted">路由轨迹已关闭。</p>
      </LiveSection>
    );
  }
  return (
    <LiveSection
      id="upstream-route"
      title="路由轨迹"
      description="按请求去重；终态在此只统计最终落到该上游的请求，经过此上游包含任一尝试。"
    >
      <nav className="live-view-tabs route-scope-tabs" aria-label="上游轨迹口径">
        <Link
          to={scopeHref("terminal")}
          state={location.state}
          className="live-view-tab"
          aria-current={scope === "terminal" ? "page" : undefined}
        >
          终态在此
        </Link>
        <Link
          to={scopeHref("touched")}
          state={location.state}
          className="live-view-tab"
          aria-current={scope === "touched" ? "page" : undefined}
        >
          经过此上游
        </Link>
      </nav>
      {traces.isLoading ? (
        <p className="muted">正在读取路由轨迹…</p>
      ) : traces.isError ? (
        <Alert title="无法读取路由轨迹" tone="error">
          <p>{routeTraceErrorMessage(traces.error)}</p>
        </Alert>
      ) : (
        <RouteTraceList
          traces={traces.data?.data ?? []}
          focusUpstreamId={upstreamId}
          onOpenRequest={(id) => navigate(requestDetailPath(id))}
        />
      )}
    </LiveSection>
  );
}

export default function UpstreamDetailPage() {
  const params = useParams<{ upstream_id: string; tab?: string }>();
  const location = useLocation();
  const queryClient = useQueryClient();
  const tabParam = params.tab;
  const section = isUpstreamDetailTab(tabParam) ? tabParam : null;
  const upstreamId = params.upstream_id ?? "";
  const [listLimit, setListLimit] = useState<20 | 50 | 100>(20);
  const [recordsLimit, setRecordsLimit] = useState<20 | 50 | 100>(50);
  const [searchParams, setSearchParams] = useSearchParams();
  const window = readLiveWindow(searchParams, "upstream_detail_window", "24h");
  const setWindow = (next: LiveWindow) => {
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        if (next === "24h") params.delete("upstream_detail_window");
        else params.set("upstream_detail_window", next);
        return params;
      },
      { replace: true },
    );
  };
  const upstreams = useQuery({
    queryKey: queryKeys.upstreams,
    queryFn: ({ signal }) => upstreamsApi.list(signal),
    staleTime: 30_000,
    enabled: routeIdIsValid(upstreamId),
  });

  // A bare detail URL names no tab; redirect to the canonical 对话 URL and
  // keep any compatible query (for example the route scope).
  if (section === null && tabParam === undefined && routeIdIsValid(upstreamId)) {
    return (
      <Navigate
        to={{
          pathname: upstreamDetailPath(upstreamId),
          search: location.search,
          hash: location.hash,
        }}
        state={location.state}
        replace
      />
    );
  }

  if (!routeIdIsValid(upstreamId))
    return <UnavailableUpstream message="地址里的上游标识无效或缺失。" />;
  if (section === null)
    return <UnavailableUpstream message="该上游详情分区不存在；请从上方分区重新选择。" />;
  if (upstreams.isPending)
    return (
      <>
        <PageHeader title="上游详情" />
        <p className="muted">正在读取上游目录…</p>
      </>
    );
  if (upstreams.isError)
    return (
      <UnavailableUpstream
        message={`无法读取上游目录：${
          upstreams.error instanceof Error ? upstreams.error.message : "未知错误"
        }`}
      />
    );
  const upstream = upstreams.data.find((entry) => entry.id === upstreamId);
  if (!upstream) return <UnavailableUpstream message="该上游不存在或已归档，无法定位这个页面。" />;
  const routeState = location.state as {
    initialCapabilities?: readonly Capability[];
    initialFetchState?: ModelFetchState;
  } | null;

  return (
    <>
      <PageHeader
        title={upstream.name}
        eyebrow="上游 · 详情"
        description={upstreamId}
        back={<BackToUpstreams />}
      />
      <div className="live-page space-y-4">
        <nav className="live-view-tabs" aria-label="上游详情分区">
          {sections.map((entry) => (
            <Tooltip key={entry.id} content={entry.summary} side="bottom">
              <Link
                to={{
                  pathname: upstreamDetailPath(upstreamId, entry.id),
                  search: location.search,
                  hash: location.hash,
                }}
                state={location.state}
                className="live-view-tab"
                aria-current={section === entry.id ? "page" : undefined}
              >
                {entry.label}
              </Link>
            </Tooltip>
          ))}
        </nav>
        <p className="muted text-xs">
          上游状态：{upstream.enabled ? "已启用" : "已停用"}
          {section === "records"
            ? " · 记录只统计实际落到该上游的调用"
            : section === "route"
              ? " · 轨迹按请求去重；经过口径包含未终态落到该上游的尝试"
              : section === "settings"
                ? " · 修改保存后下一轮配置快照生效；API Key 只写不读"
                : ` · 对话与模型成员由所选窗口（${liveWindowLabel(window)}）决定，指标只统计实际落到该上游的调用`}
        </p>
        {section === "settings" ? (
          <UpstreamSettingsSection
            key={`${upstream.id}|${location.key}`}
            upstream={upstream}
            initialCapabilities={routeState?.initialCapabilities}
            initialFetch={routeState?.initialFetchState}
            onSaved={async () => {
              await queryClient.invalidateQueries({ queryKey: queryKeys.upstreams });
              await queryClient.invalidateQueries({ queryKey: queryKeys.models });
            }}
          />
        ) : (
          <UpstreamDetailChannel
            key={`${upstreamId}|${listLimit}|${window}`}
            upstreamId={upstreamId}
            section={section}
            window={window}
            onWindow={setWindow}
            limit={listLimit}
            onLimit={setListLimit}
            recordsLimit={recordsLimit}
            onRecordsLimit={setRecordsLimit}
            hidden={section === "route"}
          />
        )}
        {section === "route" ? <UpstreamRouteSection upstreamId={upstreamId} /> : null}
      </div>
    </>
  );
}

/** The settings tab is the complete upstream editor; saving stays on the tab. */
function UpstreamSettingsSection({
  upstream,
  initialCapabilities,
  initialFetch,
  onSaved,
}: {
  upstream: Upstream;
  initialCapabilities?: readonly Capability[];
  initialFetch?: ModelFetchState;
  onSaved: () => Promise<void>;
}) {
  const [saveCount, setSaveCount] = useState(0);
  return (
    <section className="upstream-detail-settings" aria-label="上游设置">
      {saveCount > 0 ? (
        <p role="status" className="text-sm text-[var(--success)]">
          已保存；配置将在下一轮快照生效。
        </p>
      ) : null}
      <UpstreamEditor
        key={saveCount}
        upstream={upstream}
        initialCapabilities={initialCapabilities}
        initialFetch={initialFetch}
        stayOpenOnSave
        onClose={() => {}}
        onSaved={async () => {
          await onSaved();
          setSaveCount((count) => count + 1);
        }}
      />
    </section>
  );
}

type UpstreamLiveTab = Exclude<UpstreamDetailTab, "settings">;

/**
 * The live channel of one upstream at one page size. Remounting on either
 * identity gives a new upstream its own cursors and restarts paging when the
 * page size changes, so a cursor is never replayed against another section
 * (the control plane rejects a foreign cursor with `invalid_params`).
 */
function UpstreamDetailChannel({
  upstreamId,
  section,
  window,
  onWindow,
  limit,
  onLimit,
  recordsLimit,
  onRecordsLimit,
  hidden,
}: {
  upstreamId: string;
  section: UpstreamLiveTab;
  window: LiveWindow;
  onWindow: (next: LiveWindow) => void;
  limit: 20 | 50 | 100;
  onLimit: (next: 20 | 50 | 100) => void;
  recordsLimit: 20 | 50 | 100;
  onRecordsLimit: (next: 20 | 50 | 100) => void;
  hidden?: boolean;
}) {
  const [cursors, setCursors] = useState<Record<UpstreamDetailSection, string | null>>({
    conversations: null,
    models: null,
  });
  const topicSection: UpstreamDetailSection = section === "models" ? "models" : "conversations";
  const cursor = cursors[topicSection];
  const topics: LiveTopicSpec[] = [
    { name: "live.active" },
    {
      name: "live.upstream-detail",
      params: {
        upstream_id: upstreamId,
        section: topicSection,
        limit,
        window,
        ...(cursor ? { cursor } : {}),
      },
    },
    {
      name: "live.records",
      params: { limit: recordsLimit, filters: { upstream: upstreamId } },
    },
  ];
  return (
    <div hidden={hidden}>
      <LiveProvider topics={topics}>
        <UpstreamDetailSections
          upstreamId={upstreamId}
          section={section}
          window={window}
          onWindow={onWindow}
          cursors={cursors}
          listLimit={limit}
          onListLimit={onLimit}
          onLoadOlder={(target, next) => setCursors((current) => ({ ...current, [target]: next }))}
          recordsLimit={recordsLimit}
          onRecordsLimit={onRecordsLimit}
        />
      </LiveProvider>
    </div>
  );
}

/**
 * Everything inside the live channel: it ingests the upstream-detail page the
 * topic currently holds and keeps the pages already read, so changing section
 * or cursor never loses an earlier page.
 */
function UpstreamDetailSections({
  upstreamId,
  section,
  window,
  onWindow,
  cursors,
  listLimit,
  onListLimit,
  onLoadOlder,
  recordsLimit,
  onRecordsLimit,
}: {
  upstreamId: string;
  section: UpstreamLiveTab;
  window: LiveWindow;
  onWindow: (next: LiveWindow) => void;
  cursors: Record<UpstreamDetailSection, string | null>;
  listLimit: 20 | 50 | 100;
  onListLimit: (next: 20 | 50 | 100) => void;
  onLoadOlder: (section: UpstreamDetailSection, cursor: string) => void;
  recordsLimit: 20 | 50 | 100;
  onRecordsLimit: (next: 20 | 50 | 100) => void;
}) {
  const location = useLocation();
  const detail = useLiveTopic("live.upstream-detail");
  const [collection, setCollection] = useState<Collection>(emptyCollection);
  const payloadRef = useRef<LiveUpstreamDetailPayload | undefined>(undefined);
  const requestRef = useRef({ upstreamId, cursors, listLimit });
  requestRef.current = { upstreamId, cursors, listLimit };

  useEffect(() => {
    const payload = detail.payload;
    if (!payload || payload === payloadRef.current) return;
    // A frame answers exactly the subscription that was open when it arrived;
    // an older page kept by the engine must not be re-ingested as the new one.
    payloadRef.current = payload;
    const request = requestRef.current;
    if (payload.upstream_id !== request.upstreamId) return;
    if (payload.limit !== request.listLimit) return;
    const cursor = request.cursors[payload.section];
    const metrics = payload.metrics ?? [];
    if (payload.section === "models") {
      const page: CollectedPage<UpstreamDetailModel> = {
        cursor,
        limit: payload.limit,
        rows: payload.models ?? [],
        metrics,
        next: payload.next_cursor ?? null,
      };
      setCollection((current) => ({ ...current, models: mergePage(current.models, page) }));
      return;
    }
    const page: CollectedPage<UpstreamDetailConversation> = {
      cursor,
      limit: payload.limit,
      rows: payload.conversations ?? [],
      metrics,
      next: payload.next_cursor ?? null,
    };
    setCollection((current) => ({
      ...current,
      conversations: mergePage(current.conversations, page),
    }));
  }, [detail.payload]);

  const conversationRows = useMemo(
    () => rowsOf(collection.conversations, (row) => row.key),
    [collection.conversations],
  );
  const modelRows = useMemo(
    () => rowsOf(collection.models, (row) => row.model),
    [collection.models],
  );
  const conversationMetrics = useMemo(
    () => metricsIndex(collection.conversations.map((page) => page.metrics)),
    [collection.conversations],
  );
  const modelMetrics = useMemo(
    () => metricsIndex(collection.models.map((page) => page.metrics)),
    [collection.models],
  );
  const conversationColumnList = useMemo(
    () => conversationColumns(conversationMetrics, window),
    [conversationMetrics, window],
  );
  const modelColumnList = useMemo(() => modelColumns(modelMetrics, window), [modelMetrics, window]);
  const loadHistory = useCallback(
    (cursor: string | null, signal: AbortSignal, limit: number) =>
      requestsApi.list({ upstream: [upstreamId] }, cursor, signal, limit).then((result) => ({
        records: result.data,
        next_cursor: result.next_cursor ?? null,
      })),
    [upstreamId],
  );
  const matchesUpstream = useCallback(
    (record: LiveRecord) => record.upstream_id === upstreamId,
    [upstreamId],
  );

  if (section === "records")
    return (
      <ScopedRecords
        id="upstream-records"
        limit={recordsLimit}
        onLimit={onRecordsLimit}
        matches={matchesUpstream}
        matchesActive={(record) => record.upstream_id === upstreamId}
        loadHistory={loadHistory}
        title="记录"
        description="该上游的 scoped 历史与实时尾部；首屏 50 条，游标加载更早。"
        emptyTitle="该上游最近没有调用记录"
        emptyDescription="历史查询按 upstream 过滤；实时尾部只显示仍在 live.records 窗口内、且实际落到该上游的调用。"
      />
    );

  const isModels = section === "models";
  const nextCursor = isModels
    ? (collection.models[collection.models.length - 1]?.next ?? null)
    : (collection.conversations[collection.conversations.length - 1]?.next ?? null);
  const rows = isModels ? modelRows.length : conversationRows.length;
  return (
    <LiveSection
      id="upstream-detail-list"
      title={isModels ? "模型" : "对话"}
      description={
        isModels
          ? "模型成员由所选统计窗口决定；聚合只统计实际落到该上游的调用。"
          : "对话一行一个会话；成员由所选统计窗口决定，聚合只统计实际落到该上游的调用。"
      }
      controls={
        <div className="flex flex-wrap items-center gap-2">
          <WindowSelector label="上游统计窗口" value={window} onChange={onWindow} />
          <SegmentedSwitch label="每页条数" className="segmented-switch">
            {([20, 50, 100] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={listLimit === value}
                onClick={() => onListLimit(value)}
              >
                {value}
              </button>
            ))}
          </SegmentedSwitch>
          <StatusBadge tone="neutral">{rows} 行</StatusBadge>
          {detail.payload?.window_truncated ? (
            <StatusBadge tone="warning">窗口成员不完整</StatusBadge>
          ) : null}
          {detail.payload?.truncated ? (
            <StatusBadge tone="warning">已截断 {detail.payload.truncated} 行</StatusBadge>
          ) : null}
          {detail.payload?.captured_at ? (
            <span className="muted text-xs">
              快照时间 {displayTime(detail.payload.captured_at)}
            </span>
          ) : null}
        </div>
      }
    >
      <div className="space-y-3">
        <TopicGate
          view={
            (isModels ? collection.models : collection.conversations).length === 0 &&
            !detail.unavailable
              ? { ...detail, loading: true }
              : detail
          }
          label="正在等待上游明细数据"
        >
          {isModels ? (
            <DataTable
              caption="上游模型"
              captionHidden
              columns={modelColumnList}
              rows={modelRows}
              rowKey={(row) => row.model}
              emptyTitle="该上游最近没有模型活动"
              emptyDescription="成员由所选统计窗口决定；绑定到该上游但没有实际调用的模型会显示 0 或 —。"
              virtualization={{ rowHeight: 81 }}
            />
          ) : (
            <DataTable
              caption="上游对话"
              captionHidden
              columns={conversationColumnList}
              rows={conversationRows}
              rowKey={(row) => row.key}
              emptyTitle="该上游最近没有目标会话"
              emptyDescription="成员由所选统计窗口决定；绑定到该上游但没有实际调用的会话会显示 0 或 —。"
              virtualization={{ rowHeight: 81 }}
            />
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              disabled={!nextCursor}
              onClick={() => {
                if (nextCursor) onLoadOlder(isModels ? "models" : "conversations", nextCursor);
              }}
            >
              加载更早
            </Button>
            <span className="muted text-xs">{nextCursor ? "游标加载更早的行" : "已到最早"}</span>
            <Link
              to={{
                pathname: upstreamDetailPath(upstreamId, "records"),
                search: location.search,
                hash: location.hash,
              }}
              state={location.state}
            >
              查看该上游的记录
            </Link>
          </div>
        </TopicGate>
      </div>
    </LiveSection>
  );
}
