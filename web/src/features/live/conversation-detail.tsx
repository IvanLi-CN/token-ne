import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { Alert, PageHeader, Spinner, StatusBadge } from "../../components/primitives";
import { Tooltip } from "../../components/tooltip";
import {
  ApiError,
  apiRequest,
  type ConversationAffinityDetail,
  type ConversationAffinityKey,
  type ConversationAffinityUsage,
  conversationAffinityApi,
} from "../../lib/api";
import { useFeature } from "../features/feature-switch";
import { displayMoney, displayNumber, displayTime } from "../overview/usage";
import { requestDetailPath } from "../requests/detail-path";
import {
  type RouteTraceRequest,
  routeTraceApi,
  routeTraceDisabled,
  routeTraceErrorMessage,
} from "../route-trace/api";
import { RouteTraceList } from "../route-trace/route-trace";
import { BackToConversations } from "./back-link";
import { statusText } from "./cards";
import { LiveProvider, type LiveTopicView, useLiveTopic } from "./context";
import type {
  LiveConversation,
  LiveConversationsPayload,
  LiveRecord,
  LiveTopicSpec,
} from "./contract";
import { useConversationAffinity } from "./conversation-affinity-data";
import { ConversationAffinityBody } from "./conversation-affinity-parts";
import {
  AFFINITY_NO_INFO,
  AFFINITY_UNASSIGNED,
  affinityPanel,
  ConversationAffinitySummary,
} from "./conversation-affinity-summary";
import { decodePromptCacheKeySegment } from "./detail-paths";
import { ScopedRecords } from "./scoped-records";
import { LiveSection } from "./ui";
import { UpstreamChip } from "./upstream-label";
import { type LiveWindow, readLiveWindow, WindowSelector } from "./window-selector";

const MAX_PROMPT_CACHE_KEY = 256;
/** Conversation detail owns its selector, separate from the workspace window. */
const CONVERSATION_WINDOW_KEY = "conv_window";
/** Both queries must use the same window so an unseen history row is truly unrecorded. */
const CONVERSATION_TRACE_LIMIT = 50;
/**
 * Structural check for a path id. Ids are opaque (the demo uses readable
 * fixture ids), so this rejects separators and whitespace rather than assuming
 * a UUID shape the server never promised.
 */
const ROUTE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** Shared with the upstream detail page: a path id is either usable or not. */
export function routeIdIsValid(value: string | null | undefined): value is string {
  return typeof value === "string" && ROUTE_ID.test(value);
}

/** The server's normalization of a prompt cache key (REQ-LIVE-006). */
export function normalizePromptCacheKey(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.includes("\u0000")) return null;
  // Runes, not UTF-16 units: the server truncates the same way.
  const truncated = Array.from(trimmed).slice(0, MAX_PROMPT_CACHE_KEY).join("").trim();
  return truncated === "" ? null : truncated;
}

/** Visible sections of the conversation page, mirrored by the URL. */
type ConversationSection = "affinity" | "route" | "records";

const sections: Array<{ id: ConversationSection; label: string; summary: string }> = [
  { id: "affinity", label: "亲和", summary: "该会话的有效目标、绑定与人工操作" },
  { id: "route", label: "路由", summary: "该会话最近请求的尝试链与重试原因" },
  { id: "records", label: "记录", summary: "该会话的作用域历史与实时尾部" },
];

function sectionFromParam(value: string | null): ConversationSection {
  if (value === "records") return "records";
  if (value === "route") return "route";
  return "affinity";
}

export type ConversationRoute =
  | { key: ConversationAffinityKey; unavailable: null }
  | { key: null; unavailable: string };

/**
 * The conversation URL carries the normalized raw key (REQ-LIVE-027), so a
 * value the server would normalize differently names no conversation: it is
 * reported as unavailable instead of resolving to a neighbour.
 */
export function conversationRoute(
  downstreamKeyId: string | null | undefined,
  encodedPromptCacheKey: string | null | undefined,
): ConversationRoute {
  if (!routeIdIsValid(downstreamKeyId))
    return { key: null, unavailable: "地址里的下游 Key 标识无效或缺失。" };
  const prompt = decodePromptCacheKeySegment(encodedPromptCacheKey);
  if (prompt === null)
    return { key: null, unavailable: "地址里的 prompt 缓存 Key 缺少合法的百分号编码。" };
  const normalized = normalizePromptCacheKey(prompt);
  if (normalized === null) return { key: null, unavailable: "地址里没有可用的 prompt 缓存 Key。" };
  if (normalized !== prompt)
    return {
      key: null,
      unavailable: "地址必须携带归一化后的 prompt 缓存 Key（去首尾空白，最长 256 字符）。",
    };
  if (prompt === "." || prompt === "..")
    return { key: null, unavailable: "该 prompt 缓存 Key 不能作为路径地址。" };
  return {
    key: { downstream_key_id: downstreamKeyId, prompt_cache_key: prompt },
    unavailable: null,
  };
}

function UnavailableConversation({ message, children }: { message: string; children?: ReactNode }) {
  return (
    <>
      <PageHeader
        title="会话详情"
        description="该地址无法定位到一个会话。"
        back={<BackToConversations />}
      />
      <Alert title="会话不可用" tone="warning">
        <p>{message}</p>
        {children ?? (
          <p>
            <Link to="/live/sessions">返回实时会话列表</Link>
          </p>
        )}
      </Alert>
    </>
  );
}

function conversationTopics(
  key: ConversationAffinityKey,
  tailLimit: 20 | 50 | 100,
): LiveTopicSpec[] {
  return [
    { name: "live.active" },
    {
      name: "live.records",
      params: { limit: tailLimit, filters: { downstream_key: key.downstream_key_id } },
    },
    // The working set is the only live source for this conversation: the
    // resolution of "still in the working set" must be the same snapshot as
    // the list this URL was opened from (REQ-LIVE-026).
    { name: "live.conversations", params: { limit: 100, sort: "last_invocation" } },
    { name: "live.upstreams" },
  ];
}

/**
 * `/live/conversations/:downstream_key_id/:prompt_cache_key` (REQ-LIVE-027).
 *
 * The page is directly addressable: affinity, scoped records and the live tail
 * all come from the URL, never from drawer or list state.
 */
export default function ConversationDetailPage() {
  const params = useParams<{ downstream_key_id: string; prompt_cache_key: string }>();
  const route = conversationRoute(params.downstream_key_id, params.prompt_cache_key);
  const [tailLimit, setTailLimit] = useState<20 | 50 | 100>(50);

  if (!route.key) return <UnavailableConversation message={route.unavailable} />;
  const key = route.key;
  return (
    <LiveProvider topics={conversationTopics(key, tailLimit)}>
      <ConversationDetail affinityKey={key} tailLimit={tailLimit} onTailLimit={setTailLimit} />
    </LiveProvider>
  );
}

/**
 * The 404 of the affinity detail is the page's existence check. The key list
 * excludes archived rows, so a pre-check against it would reject a key the
 * affinity endpoints still serve; the detail endpoint answers for an archived
 * key and only 404s a key that no longer exists.
 */
const MISSING_KEY_MESSAGE = "该下游 Key 不存在或已删除，无法定位这个会话。";

async function listConversationRequests(
  key: ConversationAffinityKey,
  cursor: string | null,
  signal: AbortSignal,
  limit: number,
): Promise<{ records: LiveRecord[]; next_cursor: string | null }> {
  const result = await apiRequest<{ records?: LiveRecord[]; next_cursor?: string | null }>(
    conversationAffinityApi.requestsPath(key, cursor, limit),
    { signal },
  );
  if (!Array.isArray(result?.records))
    throw new ApiError(502, "invalid_response", "会话调用记录接口返回的数据格式无效。");
  return { records: result.records, next_cursor: result.next_cursor ?? null };
}

/**
 * Merge recorded traces with recent request rows. Callers must pass the same
 * bounded window to both sources; the shared limit keeps the trace page
 * covering the history page, so an unseen row is genuinely unrecorded.
 */
export function mergeConversationTraces(
  traced: RouteTraceRequest[],
  records: LiveRecord[],
): RouteTraceRequest[] {
  const seen = new Set(traced.map((trace) => trace.request_id));
  const missing: RouteTraceRequest[] = [];
  for (const record of records) {
    if (seen.has(record.request_id)) continue;
    seen.add(record.request_id);
    missing.push({
      request_id: record.request_id,
      event_id: record.event_id,
      occurred_at: record.occurred_at,
      requested_model: record.requested_model,
      resolved_model: record.resolved_model,
      outcome: record.outcome,
      upstream_id: record.upstream_id,
      upstream_name: record.upstream_name,
      trace_source: "missing",
      attempts: [],
      route_trace: null,
    });
  }
  return [...traced, ...missing].sort((left, right) => {
    const at = Date.parse(right.occurred_at) - Date.parse(left.occurred_at);
    return Number.isFinite(at) && at !== 0 ? at : right.occurred_at.localeCompare(left.occurred_at);
  });
}

function WorkingSetSection({
  conversation,
  conversations,
  capped,
  usage,
  window,
  onWindow,
  usageLoading,
}: {
  conversation: LiveConversation | null;
  conversations: LiveTopicView<LiveConversationsPayload>;
  capped: boolean;
  usage: ConversationAffinityUsage | undefined;
  window: LiveWindow;
  onWindow: (next: LiveWindow) => void;
  usageLoading: boolean;
}) {
  const capturedAt = conversations.payload?.captured_at ?? null;
  const badge = conversation ? (
    <StatusBadge tone="success">在工作集中</StatusBadge>
  ) : conversations.payload && !capped ? (
    <StatusBadge tone="neutral">已离开工作集</StatusBadge>
  ) : (
    <StatusBadge tone="warning">未知</StatusBadge>
  );
  return (
    <LiveSection
      id="conversation-working-set"
      title="工作集状态"
      description="工作集只覆盖在途请求与最近 5 分钟完成事件；离开窗口后仍可查看所选窗口统计与历史调用。"
      controls={
        <div className="flex flex-wrap items-center gap-2">
          <WindowSelector label="会话统计窗口" value={window} onChange={onWindow} />
          {badge}
          {conversations.unavailable ? (
            <span className="muted text-xs">{conversations.unavailable.message}</span>
          ) : null}
        </div>
      }
    >
      {usage ? (
        <dl className="live-conversation-facts">
          <div>
            <dt>请求</dt>
            <dd>
              {displayNumber(usage.requests)}{" "}
              <span className="muted">
                / 成功 {displayNumber(usage.success_requests)} · 失败{" "}
                {displayNumber(usage.failure_requests)}
              </span>
            </dd>
          </div>
          <div>
            <dt>Token</dt>
            <dd>
              {displayNumber(usage.total_tokens)}{" "}
              <span className="muted">
                缓存率{" "}
                {usage.input_tokens_paired > 0
                  ? `${((usage.cached_input_tokens_paired / usage.input_tokens_paired) * 100).toFixed(1)}%`
                  : "—"}
              </span>
            </dd>
          </div>
          <div>
            <dt>费用</dt>
            <dd>{displayMoney(usage.cost_usd)}</dd>
          </div>
          <div>
            <dt>模型</dt>
            <dd className="live-mono">{(usage.models ?? []).join("、") || "—"}</dd>
          </div>
          <div>
            <dt>首末调用</dt>
            <dd className="text-xs">
              {usage.first_at ? displayTime(usage.first_at) : "—"} ～{" "}
              {usage.last_at ? displayTime(usage.last_at) : "—"}
            </dd>
          </div>
        </dl>
      ) : usageLoading ? (
        <Spinner label="正在读取所选窗口统计" />
      ) : (
        <p className="muted">所选窗口统计暂不可用。</p>
      )}
      <p className="muted text-xs">
        {conversation
          ? "该会话仍在工作集中。"
          : conversations.payload
            ? capped
              ? "工作集快照未能完整覆盖该会话（超出列表上限或读取被截断），无法确认它是否仍在工作集中。"
              : "该会话已离开工作集；所选窗口统计仍可读取。"
            : "工作集快照尚未到达，无法判断该会话是否仍在工作集中。"}
      </p>
      {capturedAt ? (
        <p className="muted text-xs">工作集快照时间 {displayTime(capturedAt)}</p>
      ) : null}
    </LiveSection>
  );
}

/**
 * Effective affinity target of the live snapshot, or — once the conversation
 * left the working set — the binding table. An unbound conversation is 待分配,
 * which is a state, not a broken link (REQ-LIVE-027).
 */
function EffectiveAffinity({
  live,
  detail,
  loading,
}: {
  live: LiveConversation | null;
  detail: ConversationAffinityDetail | undefined;
  loading: boolean;
}) {
  if (live) {
    const summary = affinityPanel(live.affinity);
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="muted text-xs">当前有效亲和目标</span>
          <ConversationAffinitySummary affinity={live.affinity} />
        </div>
        {summary.rows.length > 0 ? (
          <dl className="live-facts">
            {summary.rows.map((row) => (
              <div key={row.model}>
                <dt className="live-mono">{row.model}</dt>
                <dd>
                  <span className={row.unavailable ? "muted" : undefined}>{row.target}</span>
                  {row.change ? <span className="muted"> · 切换 {row.change}</span> : null}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="muted text-sm">{summary.note ?? AFFINITY_NO_INFO}</p>
        )}
      </div>
    );
  }
  if (loading && !detail) return <Spinner label="正在读取亲和状态" />;
  // A failed read is not an empty epoch: the affinity body reports the error,
  // and this summary must not assert 待分配 for a state it never read.
  if (!detail) return null;
  const bindings = detail?.bindings ?? [];
  const fallback = detail?.fallback ?? null;
  if (bindings.length === 0 && !fallback)
    return (
      <p className="muted text-sm">
        当前有效亲和目标：{AFFINITY_UNASSIGNED}。该会话没有 epoch 行，也没有模型级精确桶或
        fallback；下一次成功调用会建立自动绑定。
      </p>
    );
  return (
    <div className="space-y-3">
      <p className="muted text-xs">当前有效亲和目标（按精确桶 → fallback 解析）</p>
      <dl className="live-facts">
        {bindings.map((binding) => (
          <div key={binding.resolved_model_id}>
            <dt className="live-mono">{binding.resolved_model_id}</dt>
            <dd>
              <UpstreamChip
                id={binding.upstream_id}
                name={binding.upstream_name}
                label="精确桶目标"
              />
            </dd>
          </div>
        ))}
        {bindings.length === 0 && fallback ? (
          <div>
            <dt>fallback</dt>
            <dd>
              <UpstreamChip
                id={fallback.upstream_id}
                name={fallback.upstream_name}
                label="Fallback 目标"
              />
            </dd>
          </div>
        ) : null}
      </dl>
    </div>
  );
}

function ConversationRouteSection({ affinityKey }: { affinityKey: ConversationAffinityKey }) {
  const navigate = useNavigate();
  const routeTraceEnabled = useFeature("routing.route_trace")?.value !== false;
  const traces = useQuery({
    queryKey: [
      "route-traces",
      "conversation",
      affinityKey.downstream_key_id,
      affinityKey.prompt_cache_key,
    ],
    queryFn: ({ signal }) =>
      routeTraceApi.traces(
        {
          downstream_key_id: affinityKey.downstream_key_id,
          prompt_cache_key: affinityKey.prompt_cache_key,
          limit: CONVERSATION_TRACE_LIMIT,
        },
        signal,
      ),
    refetchInterval: 5_000,
    enabled: routeTraceEnabled,
  });
  const history = useQuery({
    queryKey: [
      "conversation-route-records",
      affinityKey.downstream_key_id,
      affinityKey.prompt_cache_key,
    ],
    queryFn: ({ signal }) =>
      listConversationRequests(affinityKey, null, signal, CONVERSATION_TRACE_LIMIT),
    refetchInterval: 5_000,
    enabled: routeTraceEnabled,
  });
  const merged = useMemo(
    () => mergeConversationTraces(traces.data ?? [], history.data?.records ?? []),
    [history.data, traces.data],
  );
  const historyError =
    history.error instanceof ApiError ? history.error.message : "无法读取会话历史请求。";
  if (!routeTraceEnabled || (traces.isError && routeTraceDisabled(traces.error))) {
    return (
      <LiveSection
        id="conversation-route"
        title="路由轨迹"
        description="路由轨迹已关闭；已存事实保留，重新启用后恢复读取。"
      >
        <p className="muted">路由轨迹已关闭。</p>
      </LiveSection>
    );
  }
  return (
    <LiveSection
      id="conversation-route"
      title="路由轨迹"
      description="最近请求的逐尝试事实；有记录的显示轨迹，旧请求显示未记录。"
    >
      {traces.isLoading ? (
        <Spinner />
      ) : traces.isError ? (
        <Alert title="无法读取路由轨迹" tone="error">
          <p>{routeTraceErrorMessage(traces.error)}</p>
        </Alert>
      ) : (
        <>
          {history.isError ? (
            <Alert title="无法读取历史请求" tone="warning">
              <p>{historyError}</p>
            </Alert>
          ) : null}
          <RouteTraceList traces={merged} onOpenRequest={(id) => navigate(requestDetailPath(id))} />
        </>
      )}
    </LiveSection>
  );
}

function conversationDetailApiPath(key: ConversationAffinityKey) {
  return `/conversations/${encodePathSegment(key.downstream_key_id)}/${encodePathSegment(key.prompt_cache_key)}` as `/${string}`;
}

function encodePathSegment(value: string): string {
  const encoded = encodeURIComponent(value);
  return encoded === "." ? "%2E" : encoded === ".." ? "%2E%2E" : encoded;
}

function GatewayFacts({ conversation }: { conversation: LiveConversation }) {
  const models = conversation.models ?? [];
  return (
    <dl className="live-facts">
      <div>
        <dt>网关状态</dt>
        <dd>
          {conversation.status
            ? statusText(conversation.status, conversation.status_inferred === true)
            : "—"}
        </dd>
      </div>
      <div>
        <dt>模型</dt>
        <dd className="live-mono">{models.join("、") || conversation.model || "—"}</dd>
      </div>
      <div>
        <dt>网关累计</dt>
        <dd>
          {displayNumber(conversation.requests)} 次请求 · {displayNumber(conversation.total_tokens)}{" "}
          Token · {displayMoney(conversation.cost_usd)}
        </dd>
      </div>
      <div>
        <dt>首末调用</dt>
        <dd className="text-xs">
          {conversation.first_at ? displayTime(conversation.first_at) : "—"} ～{" "}
          {conversation.last_at ? displayTime(conversation.last_at) : "—"}
        </dd>
      </div>
    </dl>
  );
}

function ConversationOmpBody({
  isLoading,
  error,
  conversation,
}: {
  isLoading: boolean;
  error: unknown;
  conversation?: LiveConversation;
}) {
  if (isLoading) return <Spinner label="正在读取 OMP 会话元数据" />;
  if (error) {
    const notFound = error instanceof ApiError && error.status === 404;
    if (notFound) {
      return (
        <p className="muted">
          该会话记录不存在或已超过保留期（会话尚未写入网关、已被清理，或链接无效）。
        </p>
      );
    }
    return (
      <Alert title="无法读取 OMP 会话元数据" tone="warning">
        <p>{error instanceof Error ? error.message : "请求失败"}</p>
      </Alert>
    );
  }
  const omp = conversation?.omp ?? null;
  const unlinked = conversation?.metadata_linkage === "unlinked";
  const hasGatewayConversation = Boolean(conversation?.session_key || conversation?.key);
  if (!omp) {
    return (
      <>
        {unlinked ? (
          <Alert title="元数据未关联" tone="warning">
            <p>已收到该会话的 OMP 报告，但尚未匹配到网关用量行；请求可能尚未到达。</p>
          </Alert>
        ) : (
          <p className="muted">
            该会话没有 OMP 元数据（未安装插件、未收到报告，或显式 prompt_cache_key 与 X-Session-Id
            不同源）。
          </p>
        )}
        {hasGatewayConversation && conversation ? (
          <GatewayFacts conversation={conversation} />
        ) : null}
      </>
    );
  }
  const status = omp.status ?? conversation?.status;
  const reportedAt = omp.plugin_reported_at ?? conversation?.plugin_reported_at;
  return (
    <>
      {unlinked ? (
        <Alert title="元数据未关联" tone="warning">
          <p>已收到该会话的 OMP 报告，但尚未匹配到网关用量行；请求可能尚未到达。</p>
        </Alert>
      ) : null}
      <dl className="live-facts">
        <div>
          <dt>会话标题</dt>
          <dd>{omp.title ?? conversation?.title ?? "—"}</dd>
        </div>
        <div>
          <dt>会话 ID</dt>
          <dd className="live-mono">{omp.session_id}</dd>
        </div>
        <div>
          <dt>目录</dt>
          <dd className="live-mono">{omp.cwd ?? "—"}</dd>
        </div>
        <div>
          <dt>模型</dt>
          <dd className="live-mono">
            {omp.provider && omp.model
              ? `${omp.provider}/${omp.model}`
              : (omp.model ?? conversation?.model ?? "—")}
          </dd>
        </div>
        <div>
          <dt>状态</dt>
          <dd>{status ? statusText(status, conversation?.status_inferred === true) : "—"}</dd>
        </div>
        <div>
          <dt>思考等级</dt>
          <dd>{omp.thinking_level ?? "—"}</dd>
        </div>
        <div>
          <dt>会话谱系</dt>
          <dd>
            {omp.parent_session ? `父会话 ${omp.parent_session}` : "—"}
            {omp.fork_trigger ? ` · ${omp.fork_trigger}` : ""}
          </dd>
        </div>
        <div>
          <dt>Agent</dt>
          <dd>
            {omp.agent_kind ?? "—"}
            {omp.agent_name ? ` · ${omp.agent_name}` : ""}
          </dd>
        </div>
        <div>
          <dt>上报时间</dt>
          <dd>{reportedAt ? displayTime(reportedAt) : "—"}</dd>
        </div>
        <div>
          <dt>网关累计</dt>
          <dd>
            {displayNumber(conversation?.requests)} 次请求 ·{" "}
            {displayNumber(conversation?.total_tokens)} Token ·{" "}
            {displayMoney(conversation?.cost_usd)}
          </dd>
        </div>
      </dl>
    </>
  );
}

function ConversationOmpSection({ affinityKey }: { affinityKey: ConversationAffinityKey }) {
  const detail = useQuery({
    queryKey: ["conversation-detail", affinityKey.downstream_key_id, affinityKey.prompt_cache_key],
    queryFn: ({ signal }) =>
      apiRequest<LiveConversation>(conversationDetailApiPath(affinityKey), { signal }),
    retry: false,
  });
  return (
    <LiveSection
      id="conversation-omp"
      title="OMP 会话"
      description="由可选 OMP 插件上报的客户端元数据；网关用量始终以网关口径为准。"
    >
      <ConversationOmpBody
        isLoading={detail.isLoading}
        error={detail.error}
        conversation={detail.data}
      />
    </LiveSection>
  );
}

function ConversationDetail({
  affinityKey,
  tailLimit,
  onTailLimit,
}: {
  affinityKey: ConversationAffinityKey;
  tailLimit: 20 | 50 | 100;
  onTailLimit: (next: 20 | 50 | 100) => void;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const section = sectionFromParam(searchParams.get("section"));
  const window = readLiveWindow(searchParams, CONVERSATION_WINDOW_KEY, "all");
  const setWindow = (next: LiveWindow) => {
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        if (next === "all") params.delete(CONVERSATION_WINDOW_KEY);
        else params.set(CONVERSATION_WINDOW_KEY, next);
        return params;
      },
      { replace: true },
    );
  };
  const sectionHref = (next: ConversationSection) => {
    const params = new URLSearchParams(searchParams);
    params.set("section", next);
    if (window === "all") params.delete(CONVERSATION_WINDOW_KEY);
    else params.set(CONVERSATION_WINDOW_KEY, window);
    return `?${params.toString()}`;
  };
  const conversations = useLiveTopic("live.conversations");
  // `open` is always true here: on a deep link the panel *is* the page, so the
  // bind / clear / reset operations never depend on drawer state.
  const affinity = useConversationAffinity({
    downstreamKeyId: affinityKey.downstream_key_id,
    promptCacheKey: affinityKey.prompt_cache_key,
    open: true,
    window: window === "all" ? undefined : window,
    refetchInterval: 5_000,
  });
  const live =
    conversations.payload?.conversations.find(
      (entry) =>
        entry.downstream_key_id === affinityKey.downstream_key_id &&
        entry.prompt_cache_key === affinityKey.prompt_cache_key,
    ) ?? null;

  // The membership is unsettled when the subscription is capped or when the
  // tick's own read was cut: an absent conversation then means "not in the rows
  // we saw", not "it left the working set".
  const capped =
    conversations.payload?.has_more === true ||
    conversations.payload?.working_set_truncated === true;

  const loadHistory = useCallback(
    (cursor: string | null, signal: AbortSignal, limit: number) =>
      listConversationRequests(affinityKey, cursor, signal, limit),
    [affinityKey],
  );
  const matches = useCallback(
    (record: LiveRecord) =>
      record.downstream_key_id === affinityKey.downstream_key_id &&
      record.prompt_cache_key === affinityKey.prompt_cache_key,
    [affinityKey],
  );
  const matchesActive = useCallback(
    (record: { downstream_key_id?: string | null; prompt_cache_key?: string | null }) =>
      record.downstream_key_id === affinityKey.downstream_key_id &&
      record.prompt_cache_key === affinityKey.prompt_cache_key,
    [affinityKey],
  );

  // The affinity detail answers only for a key that exists, so its 404 is the
  // one state that says the addressed conversation cannot exist at all.
  if (affinity.isNotFound) return <UnavailableConversation message={MISSING_KEY_MESSAGE} />;

  return (
    <div className="live-page space-y-4">
      <PageHeader
        title="会话详情"
        eyebrow="实时"
        description={affinityKey.prompt_cache_key}
        back={<BackToConversations />}
      />
      <nav className="live-view-tabs" aria-label="会话详情分区">
        {sections.map((entry) => (
          <Tooltip key={entry.id} content={entry.summary} side="bottom">
            <Link
              to={sectionHref(entry.id)}
              className="live-view-tab"
              aria-current={section === entry.id ? "page" : undefined}
            >
              {entry.label}
            </Link>
          </Tooltip>
        ))}
      </nav>
      <WorkingSetSection
        conversation={live}
        conversations={conversations}
        capped={capped}
        usage={affinity.data?.usage}
        window={window}
        onWindow={setWindow}
        usageLoading={affinity.loading}
      />
      <ConversationOmpSection affinityKey={affinityKey} />
      {section === "affinity" ? (
        <LiveSection
          id="conversation-affinity"
          title="会话亲和"
          description="绑定优先：精确桶 → fallback → 待分配。绑定与 reset 直接作用于本地址的亲和键。"
        >
          <div className="space-y-4">
            <EffectiveAffinity live={live} detail={affinity.data} loading={affinity.loading} />
            <ConversationAffinityBody affinity={affinity} />
          </div>
        </LiveSection>
      ) : section === "route" ? (
        <ConversationRouteSection affinityKey={affinityKey} />
      ) : (
        <ScopedRecords
          key={`${affinityKey.downstream_key_id}|${affinityKey.prompt_cache_key}`}
          id="conversation-records"
          limit={tailLimit}
          onLimit={onTailLimit}
          matches={matches}
          matchesActive={matchesActive}
          loadHistory={loadHistory}
          title="调用记录"
          description="按该会话的 (下游 Key, prompt 缓存 Key) 直接过滤；首屏 50 条，游标加载更早。"
          emptyTitle="该会话还没有调用记录"
          emptyDescription="历史查询按本页地址的亲和键过滤；实时尾部只显示仍在 live.records 窗口内的调用。"
        />
      )}
    </div>
  );
}
