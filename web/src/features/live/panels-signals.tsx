import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { Column } from "../../components/data-table";
import { DataTable } from "../../components/data-table";
import { Alert, Button, EmptyState, StatusBadge } from "../../components/primitives";
import { Tooltip } from "../../components/tooltip";
import { useFeature } from "../features/feature-switch";
import { displayNumber, displayTime } from "../overview/usage";
import { routeTraceApi, routeTraceDisabled, routeTraceErrorMessage } from "../route-trace/api";
import { useLive, useLiveTopic } from "./context";
import type { EgressProfileRuntime, RoutingDecision, RoutingLane } from "./contract";
import {
  displayAge,
  displayBytes,
  displayPercent,
  egressStateMeta,
  errorScopeLabels,
  instanceInflightKnown,
  outcomeLabels,
} from "./format";
import { CachedSnapshotNote, LiveSection, TopicGate } from "./ui";
import { UpstreamLabel, upstreamLabel } from "./upstream-label";

export type ErrorScope = "service" | "client" | "abort" | "all";

export function ErrorsSection({
  scope,
  onScope,
}: {
  scope: ErrorScope;
  onScope: (next: ErrorScope) => void;
}) {
  const state = useLive();
  const topic = useLiveTopic("live.errors");
  const payload = topic.payload;
  const top = payload?.top ?? [];
  const listed = top.reduce((sum, entry) => sum + entry.count, 0);
  const others = Math.max(0, (payload?.total_failures ?? 0) - listed);
  return (
    <LiveSection
      id="live-errors"
      title="错误原因"
      description="范围由 outcome、error_class 与是否在提交前失败推导；客户端断开不计为服务错误。"
      controls={
        <div className="flex flex-wrap items-center gap-2">
          <fieldset className="segmented-control range-control">
            <legend className="visually-hidden">错误范围</legend>
            {(Object.keys(errorScopeLabels) as ErrorScope[]).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={scope === value}
                onClick={() => onScope(value)}
              >
                {errorScopeLabels[value]}
              </button>
            ))}
          </fieldset>
          <CachedSnapshotNote view={topic} state={state} />
        </div>
      }
    >
      <TopicGate view={topic} label="正在等待错误分布">
        {!payload || payload.total_failures === 0 ? (
          <EmptyState title="当前范围没有失败请求" compact>
            切换范围或等待新的失败事件；成功请求不会出现在这里。
          </EmptyState>
        ) : (
          <div className="space-y-4">
            <dl className="readout-grid readout-grid-compact">
              <div className="readout">
                <dt>失败总数</dt>
                <dd className="tabular-nums">{displayNumber(payload.total_failures)}</dd>
              </div>
              <div className="readout">
                <dt>可操作失败率</dt>
                <dd className="tabular-nums">{displayPercent(payload.actionable_failure_rate)}</dd>
              </div>
              <div className="readout">
                <dt>尝试次数</dt>
                <dd className="tabular-nums">{displayNumber(payload.attempt_count)}</dd>
              </div>
              <div className="readout">
                <dt>状态码改写</dt>
                <dd className="tabular-nums">{displayNumber(payload.rewritten_count)}</dd>
              </div>
            </dl>
            <ul className="live-bar-list">
              {top.map((entry) => (
                <li key={entry.reason}>
                  <Tooltip content={entry.reason}>
                    <span className="live-bar-label">
                      {entry.reason.length > 64 ? `${entry.reason.slice(0, 64)}…` : entry.reason}
                    </span>
                  </Tooltip>
                  <span
                    className="live-bar"
                    style={{
                      width: `${payload.total_failures ? Math.max(2, (entry.count / payload.total_failures) * 100) : 2}%`,
                    }}
                    aria-hidden="true"
                  />
                  <span className="tabular-nums">{entry.count}</span>
                </li>
              ))}
              {others > 0 && (
                <li>
                  <span className="live-bar-label">其他</span>
                  <span
                    className="live-bar is-muted"
                    style={{ width: `${Math.max(2, (others / payload.total_failures) * 100)}%` }}
                    aria-hidden="true"
                  />
                  <span className="tabular-nums">{others}</span>
                </li>
              )}
            </ul>
            <details className="text-xs">
              <summary className="muted cursor-pointer">查看错误分布数据表</summary>
              <table className="mt-2">
                <caption>错误原因 Top 8 与其他</caption>
                <thead>
                  <tr>
                    <th scope="col">原因</th>
                    <th scope="col">次数</th>
                  </tr>
                </thead>
                <tbody>
                  {top.map((entry) => (
                    <tr key={entry.reason}>
                      <td>
                        {entry.reason.length > 120
                          ? `${entry.reason.slice(0, 120)}…`
                          : entry.reason}
                      </td>
                      <td>{entry.count}</td>
                    </tr>
                  ))}
                  <tr>
                    <td>其他</td>
                    <td>{others}</td>
                  </tr>
                </tbody>
              </table>
            </details>
          </div>
        )}
      </TopicGate>
    </LiveSection>
  );
}

export function RejectionsSection({
  window,
  enabled,
}: {
  window: "15m" | "1h" | "6h" | "24h";
  enabled: boolean;
}) {
  const rejections = useQuery({
    queryKey: ["route-rejections", window],
    queryFn: ({ signal }) => routeTraceApi.rejections(window, signal),
    refetchInterval: 15_000,
    enabled,
  });
  const rows = rejections.data ?? [];
  if (!enabled || (rejections.isError && routeTraceDisabled(rejections.error))) {
    return (
      <LiveSection
        id="live-rejections"
        title="转发前拒绝"
        description="路由轨迹已关闭；已存事实保留，重新启用后恢复读取。"
      >
        <p className="muted">路由轨迹已关闭。</p>
      </LiveSection>
    );
  }
  return (
    <LiveSection
      id="live-rejections"
      title="转发前拒绝"
      description="在任何上游尝试之前被拒绝的请求；不进入用量、费用与请求 KPI。"
    >
      {rejections.isLoading ? (
        <p className="muted">正在读取拒绝记录…</p>
      ) : rejections.isError ? (
        <Alert title="无法读取拒绝记录" tone="error">
          <p>{routeTraceErrorMessage(rejections.error)}</p>
        </Alert>
      ) : rows.length === 0 ? (
        <EmptyState title="没有转发前拒绝" compact>
          <p>该窗口内没有在尝试前被拒绝的请求。</p>
        </EmptyState>
      ) : (
        <div className="table-scroll">
          <table className="data-table">
            <caption className="visually-hidden">转发前拒绝记录，按时间倒序</caption>
            <thead>
              <tr>
                <th scope="col">时间</th>
                <th scope="col">请求</th>
                <th scope="col">原因</th>
                <th scope="col">状态</th>
                <th scope="col">次数</th>
                <th scope="col">端点</th>
                <th scope="col">下游 Key</th>
                <th scope="col">采样</th>
                <th scope="col">实例</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td>{displayTime(row.occurred_at)}</td>
                  <td>
                    <code>{row.request_id}</code>
                    {row.requested_model ? (
                      <span className="muted text-xs"> · {row.requested_model}</span>
                    ) : null}
                  </td>
                  <td>
                    {row.reason}
                    {row.detail ? <span className="muted text-xs"> · {row.detail}</span> : null}
                  </td>
                  <td>{row.http_status}</td>
                  <td>{displayNumber(row.count)}</td>
                  <td>{row.endpoint ?? "—"}</td>
                  <td className="muted text-xs">{row.downstream_key_id?.slice(0, 8) ?? "—"}</td>
                  <td>{row.sampled ? "是" : "否"}</td>
                  <td className="muted text-xs">{row.core_instance}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </LiveSection>
  );
}

const candidateTone = {
  available: "success",
  disabled: "neutral",
  proxy_unavailable: "warning",
  protocol_demoted: "warning",
} as const;
const candidateLabel = {
  available: "可用",
  disabled: "禁用",
  proxy_unavailable: "代理不可用",
  protocol_demoted: "协议降级",
} as const;

function CandidateList({ decision }: { decision: RoutingDecision }) {
  if (decision.trace_source === "closed") return <span className="muted">已关闭</span>;
  if (decision.trace_source === "missing") return <span className="muted">未记录</span>;
  if (!decision.candidates || decision.candidates.length === 0)
    return <span className="muted">—</span>;
  return (
    <span className="live-candidates">
      {decision.trace_source === "recomputed" ? (
        <span className="badge badge-warning">重算</span>
      ) : null}
      {decision.candidates.map((candidate, index) => (
        <span
          key={`${candidate.upstream_id}-${candidate.upstream_model ?? ""}-${candidate.attempt ?? 1}`}
          className="badge"
        >
          #{candidate.order ?? index + 1} {candidate.selected ? "★ " : ""}
          {upstreamLabel(candidate.upstream_id, candidate.upstream_name)} ·{" "}
          {candidateLabel[candidate.state]}
          {candidate.tier ? ` · ${candidate.tier}` : ""}
          {candidate.reason_code ? ` · ${candidate.reason_code}` : ""}
        </span>
      ))}
    </span>
  );
}

const routingWindows = {
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "6h": 6 * 60 * 60_000,
  "24h": 24 * 60 * 60_000,
};

function RoutingLanes({
  lanes,
  decisions,
  window,
  now,
}: {
  lanes: RoutingLane[];
  decisions: RoutingDecision[];
  window: "15m" | "1h" | "6h" | "24h";
  now: number;
}) {
  if (lanes.length === 0) return null;
  const duration = routingWindows[window];
  const start = now - duration;
  return (
    <div className="live-timeline mb-4">
      <h3 className="text-sm font-semibold">模型 / 上游泳道</h3>
      <p className="muted text-xs">
        窗口 {displayTime(new Date(start).toISOString())} 至{" "}
        {displayTime(new Date(now).toISOString())}； 每个标记是一次决策。
      </p>
      <div className="live-timeline-lanes">
        {lanes.map((lane) => {
          const rows = decisions.filter(
            (row) => row.model === lane.model && row.upstream_id === lane.upstream_id,
          );
          return (
            <div key={`${lane.model}-${lane.upstream_id}`} className="live-lane">
              <Tooltip content={`${lane.model} · ${lane.upstream_id}`}>
                <span className="live-lane-label">
                  {lane.model} ·{" "}
                  {lane.upstream_name && lane.upstream_name !== ""
                    ? lane.upstream_name
                    : lane.upstream_id.slice(0, 8)}
                </span>
              </Tooltip>
              <div className="live-lane-track">
                {rows.map((row) => {
                  const at = Date.parse(row.at);
                  const left = Math.max(0, Math.min(100, ((at - start) / duration) * 100));
                  return (
                    <Tooltip
                      key={`${row.request_id}-${row.at}`}
                      content={`${displayTime(row.at)} · 尝试 ${row.attempt ?? 1} · ${outcomeLabels[row.result] ?? row.result}`}
                      delayDuration={0}
                    >
                      <span
                        className={`live-lane-bar ${row.result === "success" ? "is-responding" : "is-queued"}`}
                        style={{ left: `${left}%`, width: "2%" }}
                      />
                    </Tooltip>
                  );
                })}
              </div>
              <span className="muted text-xs">
                决策 {lane.decisions} · 成功 {lane.successes} · 失败 {lane.failures}
              </span>
            </div>
          );
        })}
      </div>
      <p className="visually-hidden">
        共 {lanes.length} 条模型/上游泳道，按模型名与上游 ID 稳定升序排列。
      </p>
    </div>
  );
}

export function RoutingSection({
  window,
  onWindow,
}: {
  window: "15m" | "1h" | "6h" | "24h";
  onWindow: (next: "15m" | "1h" | "6h" | "24h") => void;
}) {
  const state = useLive();
  const topic = useLiveTopic("live.routing");
  const routeTraceEnabled = useFeature("routing.route_trace")?.value !== false;
  const [selected, setSelected] = useState<RoutingDecision | null>(null);
  useEffect(() => {
    if (!routeTraceEnabled) setSelected(null);
  }, [routeTraceEnabled]);
  const decisions = topic.payload?.decisions ?? [];
  const columns: Column<RoutingDecision>[] = [
    { key: "at", header: "时间", cell: (row) => displayTime(row.at) },
    { key: "model", header: "解析后模型", cell: (row) => row.model ?? "—" },
    {
      key: "upstream",
      header: "选中上游",
      cell: (row) => <UpstreamLabel id={row.upstream_id} name={row.upstream_name} />,
    },
    { key: "candidates", header: "候选", cell: (row) => <CandidateList decision={row} /> },
    { key: "attempt", header: "尝试", cell: (row) => displayNumber(row.attempt) },
    {
      key: "retry",
      header: "重试原因",
      cell: (row) => row.first_retry_error ?? row.retry_reason ?? "—",
    },
    {
      key: "rewrite",
      header: "状态改写",
      cell: (row) => (row.status_rewritten_from == null ? "—" : String(row.status_rewritten_from)),
    },
    {
      key: "egress",
      header: "出站",
      cell: (row) =>
        row.egress_mode === "proxy" ? "代理" : row.egress_mode === "direct" ? "直连" : "—",
    },
    { key: "result", header: "结果", cell: (row) => outcomeLabels[row.result] ?? row.result },
    {
      key: "detail",
      header: "详情",
      cell: (row) => (
        <Button
          variant="secondary"
          aria-label={`查看路由决策 ${row.request_id}`}
          onClick={() => setSelected(row)}
        >
          查看
        </Button>
      ),
    },
  ];
  return (
    <>
      <LiveSection
        id="live-routing"
        title="路由与尝试"
        description="有记录快照时使用决策时候选顺序；重算时按上游 ID 与上游模型 ID 稳定升序；这里不包含账号池、权重或健康评分。"
        controls={
          <div className="flex flex-wrap items-center gap-2">
            <fieldset className="segmented-control range-control">
              <legend className="visually-hidden">路由窗口</legend>
              {(["15m", "1h", "6h", "24h"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={window === value}
                  onClick={() => onWindow(value)}
                >
                  {value}
                </button>
              ))}
            </fieldset>
            <CachedSnapshotNote view={topic} state={state} />
          </div>
        }
      >
        <TopicGate view={topic} label="正在等待路由决策">
          <div className="space-y-4">
            <RoutingLanes
              lanes={topic.payload?.lanes ?? []}
              decisions={decisions}
              window={window}
              now={state.now}
            />
            <DataTable
              caption="路由决策"
              captionHidden
              columns={columns}
              rows={decisions}
              rowKey={(row) => `${row.request_id}-${row.at}-${row.attempt ?? 1}`}
              emptyTitle="当前窗口没有路由决策"
              emptyDescription="扩大窗口或等待新的请求。"
              stickyLastColumn
            />
          </div>
        </TopicGate>
      </LiveSection>
      {selected && <RoutingDrawer decision={selected} onClose={() => setSelected(null)} />}
    </>
  );
}

const traceSourceLabels: Record<string, string> = {
  recorded: "记录",
  recomputed: "重算",
  missing: "未记录",
  closed: "已关闭",
};

function RoutingDrawer({ decision, onClose }: { decision: RoutingDecision; onClose: () => void }) {
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="fixed inset-y-0 right-0 z-[90] w-full max-w-[560px] overflow-y-auto border-l border-border bg-surface px-5 py-6 text-fg shadow-xl sm:px-6">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <Dialog.Title className="text-xl">路由决策</Dialog.Title>
              <Dialog.Description className="muted mt-1 break-all font-mono text-xs">
                {decision.request_id}
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <Button variant="secondary">关闭</Button>
            </Dialog.Close>
          </div>
          <dl className="live-facts mt-5">
            <div>
              <dt>时间</dt>
              <dd>{displayTime(decision.at)}</dd>
            </div>
            <div>
              <dt>模型</dt>
              <dd>{decision.model ?? "—"}</dd>
            </div>
            <div>
              <dt>上游模型</dt>
              <dd>{decision.upstream_model ?? "—"}</dd>
            </div>
            <div>
              <dt>选中上游</dt>
              <dd>
                <UpstreamLabel id={decision.upstream_id} name={decision.upstream_name} />
              </dd>
            </div>
            <div>
              <dt>尝试序号</dt>
              <dd>{displayNumber(decision.attempt)}</dd>
            </div>
            <div>
              <dt>轨迹来源</dt>
              <dd>
                {decision.trace_source
                  ? (traceSourceLabels[decision.trace_source] ?? decision.trace_source)
                  : "—"}
              </dd>
            </div>
            <div>
              <dt>重试原因</dt>
              <dd>{decision.first_retry_error ?? decision.retry_reason ?? "—"}</dd>
            </div>
            <div>
              <dt>状态码改写</dt>
              <dd>
                {decision.status_rewritten_from == null
                  ? "—"
                  : String(decision.status_rewritten_from)}
              </dd>
            </div>
            <div>
              <dt>出站方式</dt>
              <dd>
                {decision.egress_mode === "proxy"
                  ? "代理"
                  : decision.egress_mode === "direct"
                    ? "直连"
                    : "—"}
              </dd>
            </div>
            <div>
              <dt>结果</dt>
              <dd>{outcomeLabels[decision.result] ?? decision.result}</dd>
            </div>
          </dl>
          <section className="mt-5">
            <h3 className="mb-2 font-semibold">候选上游</h3>
            {(decision.candidates ?? []).length === 0 ? (
              <p className="muted text-sm">该决策未返回候选列表。</p>
            ) : (
              <ul className="live-candidate-list">
                {(decision.candidates ?? []).map((candidate) => (
                  <li key={`${candidate.upstream_id}-${candidate.attempt ?? 1}`}>
                    <UpstreamLabel id={candidate.upstream_id} name={candidate.upstream_name} />
                    <StatusBadge tone={candidateTone[candidate.state]}>
                      {candidateLabel[candidate.state]}
                    </StatusBadge>
                    {candidate.selected && <StatusBadge tone="success">已选中</StatusBadge>}
                    {candidate.reason_code ? <code>{candidate.reason_code}</code> : null}
                    {candidate.reason ? <code>{candidate.reason}</code> : null}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <p className="muted mt-5 text-xs">
            {decision.request_id ? (
              <Link to={`/requests?request=${encodeURIComponent(decision.request_id)}`}>
                在“请求”页继续查看
              </Link>
            ) : null}
          </p>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function EgressTrend({ profile }: { profile: EgressProfileRuntime }) {
  const trend = profile.trend ?? [];
  if (trend.length === 0) return <p className="muted text-xs">24 小时趋势暂无数据。</p>;
  const max = Math.max(1, ...trend.map((point) => (point.direct ?? 0) + (point.proxy ?? 0)));
  return (
    <div
      className="live-egress-trend"
      role="img"
      aria-label={`${profile.name} 7 天直连与代理请求趋势`}
    >
      {trend.map((point) => {
        const total = (point.direct ?? 0) + (point.proxy ?? 0);
        return (
          <Tooltip
            key={point.bucket}
            content={`${displayTime(point.bucket)} · 直连 ${point.direct ?? 0} · 代理 ${point.proxy ?? 0}`}
            delayDuration={0}
          >
            <span
              className="live-egress-bar"
              style={{ height: `${Math.max(4, (total / max) * 100)}%` }}
            />
          </Tooltip>
        );
      })}
      <p className="visually-hidden">
        7 天趋势共 {trend.length} 个时间桶，最高 {max} 次请求。
      </p>
    </div>
  );
}

export function EgressSection() {
  const state = useLive();
  const topic = useLiveTopic("live.egress");
  const profiles = topic.payload?.profiles ?? [];
  const truncated = topic.payload?.truncated ?? 0;
  return (
    <LiveSection
      id="live-egress"
      title="出站代理运行态"
      description="只展示运行态；节点管理、订阅导入与测速仍属于 Upstreams。"
      controls={<CachedSnapshotNote view={topic} state={state} />}
    >
      <TopicGate view={topic} label="正在等待出站代理状态">
        {profiles.length === 0 ? (
          <EmptyState title="尚无出站代理档案" compact>
            上游使用直连；在「系统 → 代理」创建并启用出站代理后，这里会显示运行态。
          </EmptyState>
        ) : (
          <>
            {truncated > 0 && (
              <p className="muted text-xs" role="status">
                另有 {truncated} 个出站代理未显示。
              </p>
            )}
            <div className="live-egress-grid">
              {profiles.map((profile) => {
                const meta = egressStateMeta[profile.runtime_state] ?? {
                  label: profile.runtime_state,
                  tone: "neutral" as const,
                };
                return (
                  <article key={profile.id} className="live-egress-card">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h3 className="truncate">{profile.name}</h3>
                        <p className="muted text-xs live-mono">{profile.id}</p>
                      </div>
                      <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
                    </div>
                    <dl className="live-conversation-facts">
                      <div>
                        <dt>有效启用</dt>
                        <dd>{profile.effective_enabled ? "是" : "否"}</dd>
                      </div>
                      <div>
                        <dt>绑定上游</dt>
                        <dd>{displayNumber(profile.bound_upstreams)}</dd>
                      </div>
                      <div>
                        <dt>最近测试</dt>
                        <dd className="text-xs">
                          {profile.last_test
                            ? `${profile.last_test.ok ? "通过" : "失败"} · ${
                                profile.last_test.at
                                  ? displayTime(profile.last_test.at)
                                  : "时间未知"
                              }`
                            : "未知"}
                        </dd>
                      </div>
                      <div>
                        <dt>最近错误</dt>
                        <dd className="text-xs">{profile.last_error ?? "—"}</dd>
                      </div>
                    </dl>
                    <table className="live-window-table">
                      <caption className="visually-hidden">{profile.name} 直连与代理请求数</caption>
                      <thead>
                        <tr>
                          <th scope="col">窗口</th>
                          <th scope="col">直连</th>
                          <th scope="col">代理</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(
                          [
                            ["5m", profile.windows?.m5],
                            ["1h", profile.windows?.h1],
                            ["24h", profile.windows?.h24],
                            ["7d", profile.windows?.d7],
                          ] as const
                        ).map(([label, windows]) => (
                          <tr key={label}>
                            <th scope="row">{label}</th>
                            <td>{displayNumber(windows?.direct)}</td>
                            <td>{displayNumber(windows?.proxy)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {(!profile.effective_enabled ||
                      (profile.runtime_state !== "ready" &&
                        profile.runtime_state !== "swapping")) && (
                      <p className="live-cached-note" role="status">
                        档案不可用：
                        {(profile.affected_upstreams ?? []).length > 0
                          ? `${profile.affected_upstreams?.map((upstream) => upstream.name).join("、")} 当前没有候选，不会回退为直连。`
                          : "绑定到它的上游当前没有候选，不会回退为直连。"}
                      </p>
                    )}
                    <EgressTrend profile={profile} />
                  </article>
                );
              })}
            </div>
          </>
        )}
      </TopicGate>
    </LiveSection>
  );
}

export function CoresSection() {
  const state = useLive();
  const topic = useLiveTopic("live.system");
  const payload = topic.payload;
  const instances = payload?.instances ?? [];
  return (
    <LiveSection
      id="live-cores"
      title="核心状态"
      description="多 core 的在途记录按 request_id 去重；不可达实例显示未知与最后心跳年龄，不计为活跃。"
      controls={
        <div className="flex flex-wrap items-center gap-2">
          <CachedSnapshotNote view={topic} state={state} />
          <Link to="/system/cores">Cores</Link>
        </div>
      }
    >
      <TopicGate view={topic} label="正在等待核心状态">
        {instances.length === 0 ? (
          <EmptyState title="尚未收到核心心跳" compact>
            启动 core 或检查控制面与实例连接后，这里会显示状态。
          </EmptyState>
        ) : (
          <div className="live-upstream-grid">
            {instances.map((instance) => (
              <article key={instance.instance_id} className="live-core-card">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="live-mono truncate">{instance.instance_id}</h3>
                    <p className="muted text-xs">{instance.state ?? "状态未知"}</p>
                  </div>
                  <StatusBadge
                    tone={
                      instance.state === "running" || instance.state === "ready"
                        ? "success"
                        : instance.state === "failed"
                          ? "error"
                          : "neutral"
                    }
                  >
                    {instance.state ?? "未知"}
                  </StatusBadge>
                </div>
                <dl className="live-conversation-facts">
                  <div>
                    <dt>权重</dt>
                    <dd>{displayNumber(instance.weight)}</dd>
                  </div>
                  <div>
                    <dt>在途</dt>
                    <dd>
                      {instanceInflightKnown(instance) ? displayNumber(instance.inflight) : "未知"}
                    </dd>
                  </div>
                  <div>
                    <dt>配置 revision</dt>
                    <dd>{displayNumber(instance.config_revision)}</dd>
                  </div>
                  <div>
                    <dt>心跳年龄</dt>
                    <dd>
                      {instance.heartbeat_age_ms == null
                        ? "未知"
                        : displayAge(instance.heartbeat_age_ms)}
                    </dd>
                  </div>
                  <div>
                    <dt>在途快照能力</dt>
                    <dd>{instance.live_supported === false ? "不支持" : "支持"}</dd>
                  </div>
                  <div>
                    <dt>spool 未确认</dt>
                    <dd>
                      {instance.spool_attached === false
                        ? "未挂载"
                        : `${displayNumber(payload?.spool?.unacked_events)} 条 · ${displayBytes(payload?.spool?.bytes)}`}
                    </dd>
                  </div>
                </dl>
              </article>
            ))}
          </div>
        )}
      </TopicGate>
    </LiveSection>
  );
}
