import type { ReactNode } from "react";
import { Link } from "react-router";
import { Button, StatusBadge } from "../../components/primitives";
import { displayNumber, displayTime } from "../overview/usage";
import { useLive, useLiveEngine, useLiveTopic } from "./context";
import {
  countdown,
  displayAge,
  displayBytes,
  instanceInflightKnown,
  liveStatusMeta,
} from "./format";
import { CachedSnapshotNote, ConnectionBadge, LiveSection, TopicGate } from "./ui";

/**
 * The connection strip sits above every panel. Offline and stale detail stays
 * here rather than in a page-wide toast so the readable data stays visible.
 */
export function ConnectionBanner() {
  const state = useLive();
  const engine = useLiveEngine();
  const meta = liveStatusMeta[state.status];
  const subscriptionCount = Object.keys(state.topics).length;
  const showDetail = state.status !== "live";
  return (
    <section
      className={`live-connection live-connection-${state.status}`}
      aria-labelledby="live-conn-title"
    >
      <h2 id="live-conn-title" className="visually-hidden">
        实时连接状态
      </h2>
      <p className="visually-hidden" aria-live="polite" aria-atomic="true">
        {state.announcement}
      </p>
      <div className="live-connection-row">
        <ConnectionBadge status={state.status} />
        <span className="muted text-xs">
          {state.lastMessageAt === null
            ? "尚无消息"
            : `最后消息 ${displayAge(state.now - state.lastMessageAt)}`}
          {state.attempts > 0 ? ` · 已尝试 ${state.attempts} 次` : ""}
        </span>
        {state.status !== "live" && state.status !== "unauthorized" && (
          <Button variant="secondary" onClick={() => engine.reconnect()}>
            手动重连
          </Button>
        )}
        {state.nextRetryAt !== null && (
          <span className="muted text-xs">自动重连：{countdown(state.nextRetryAt, state.now)}</span>
        )}
      </div>
      {showDetail && (
        <div className="live-connection-detail" role="status">
          {state.status === "unauthorized" ? (
            <p>管理员会话已失效；实时通道不再自动重试，请重新登录后返回本页。</p>
          ) : (
            <p>
              {state.status === "stopped"
                ? "连续断线已超过 10 分钟，自动重连已停止。"
                : state.status === "offline"
                  ? "实时数据离线，页面显示的是最后一次快照。"
                  : state.status === "stale"
                    ? "超过 10 秒没有收到实时帧，读数可能已过期。"
                    : "实时连接中断，正在按 2 秒至 30 秒的退避重连。"}
            </p>
          )}
          <dl className="live-connection-facts">
            <div>
              <dt>断线原因</dt>
              <dd>{state.disconnectReason ?? "—"}</dd>
            </div>
            <div>
              <dt>订阅 topic</dt>
              <dd>
                {Object.keys(state.topics).join("、")}（{subscriptionCount} 个）
              </dd>
            </div>
            <div>
              <dt>resume 游标</dt>
              <dd className="live-mono">{state.resume ?? "—"}</dd>
            </div>
            <div>
              <dt>最后消息年龄</dt>
              <dd>{displayAge(state.now - (state.lastMessageAt ?? state.now))}</dd>
            </div>
            <div>
              <dt>当前结果</dt>
              <dd>{meta.label}</dd>
            </div>
          </dl>
        </div>
      )}
    </section>
  );
}

/** Compact trust strip for the primary live view; full diagnostics live on 运行态. */
export function LiveStatusStrip({ onOpenOperations }: { onOpenOperations: () => void }) {
  const state = useLive();
  const system = useLiveTopic("live.system");
  const payload = system.payload;
  return (
    <section className="surface-card live-status-strip" aria-label="实时状态">
      <div className="live-status-main">
        <ConnectionBadge status={state.status} />
        <span className="muted text-xs">
          {state.lastMessageAt === null
            ? "尚无消息"
            : `最后消息 ${displayAge(state.now - state.lastMessageAt)}`}
        </span>
        {payload ? (
          <dl className="live-status-facts">
            <div>
              <dt>最后事件</dt>
              <dd>{payload.last_event_at ? displayTime(payload.last_event_at) : "未知"}</dd>
            </div>
            <div>
              <dt>摄入</dt>
              <dd>{payload.ingest_lag_ms == null ? "未知" : displayAge(payload.ingest_lag_ms)}</dd>
            </div>
            <div>
              <dt>spool</dt>
              <dd>
                {payload.spool
                  ? payload.spool.attached === false
                    ? "未挂载"
                    : `${displayNumber(payload.spool.unacked_events)} 条 · ${displayBytes(payload.spool.bytes)}`
                  : "未知"}
              </dd>
            </div>
            <div>
              <dt>溢出</dt>
              <dd>{displayNumber(payload.active_overflow)}</dd>
            </div>
          </dl>
        ) : (
          <span className="muted text-xs">正在加载新鲜度…</span>
        )}
      </div>
      <Button variant="secondary" onClick={onOpenOperations}>
        运行态详情
      </Button>
    </section>
  );
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className={typeof value === "string" ? "tabular-nums" : undefined}>{value ?? "—"}</dd>
    </div>
  );
}

export function FreshnessSection() {
  const state = useLive();
  const system = useLiveTopic("live.system");
  const payload = system.payload;
  return (
    <LiveSection
      id="live-freshness"
      title="数据新鲜度"
      description="读数来自实时通道；缺失或不可达的实例显示未知，不沿用旧值冒充当前值。"
      controls={
        <div className="flex flex-wrap items-center gap-2">
          <CachedSnapshotNote view={system} state={state} />
          <Button variant="secondary" onClick={system.reconnect}>
            重试该区域
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <ConnectionBanner />
      </div>
      <TopicGate view={system} label="正在等待新鲜度数据">
        {payload ? (
          <div className="space-y-4">
            <dl className="live-facts">
              <Fact
                label="最后事件时间"
                value={payload.last_event_at ? displayTime(payload.last_event_at) : "未知"}
              />
              <Fact
                label="控制面摄入延迟"
                value={payload.ingest_lag_ms == null ? "未知" : displayAge(payload.ingest_lag_ms)}
              />
              <Fact
                label="spool 未确认"
                value={
                  payload.spool
                    ? payload.spool.attached === false
                      ? "未挂载"
                      : `${displayNumber(payload.spool.unacked_events)} 条 · ${displayBytes(payload.spool.bytes)}`
                    : "未知"
                }
              />
              <Fact
                label="最早未确认"
                value={
                  payload.spool?.oldest_unacked_at
                    ? `${displayTime(payload.spool.oldest_unacked_at)}（${displayAge(state.now - Date.parse(payload.spool.oldest_unacked_at))}）`
                    : "未知"
                }
              />
              <Fact
                label="SSE 最后消息"
                value={
                  payload.connection?.last_message_at
                    ? displayTime(payload.connection.last_message_at)
                    : "未知"
                }
              />
              <Fact label="跳过帧" value={displayNumber(payload.connection?.skipped)} />
              <Fact label="活跃快照溢出" value={displayNumber(payload.active_overflow)} />
              <Fact
                label="订阅 topic"
                value={`${Object.keys(state.topics).length} 个 · ${state.resume ?? "无游标"}`}
              />
            </dl>
            <div className="live-instance-list">
              {(payload.instances ?? []).length === 0 ? (
                <p className="muted">尚未收到实例心跳。</p>
              ) : (
                (payload.instances ?? []).map((instance) => (
                  <div key={instance.instance_id} className="live-instance">
                    <div className="min-w-0">
                      <p className="live-mono truncate">{instance.instance_id}</p>
                      <p className="muted text-xs">
                        {instance.state ?? "状态未知"} · 权重 {displayNumber(instance.weight)} ·
                        在途{" "}
                        {instanceInflightKnown(instance)
                          ? displayNumber(instance.inflight)
                          : "未知"}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <StatusBadge tone={instance.live_supported === false ? "warning" : "neutral"}>
                        {instance.live_supported === false ? "不支持在途快照" : "支持在途快照"}
                      </StatusBadge>
                      <span className="muted">
                        revision {displayNumber(instance.config_revision)} · 心跳{" "}
                        {instance.heartbeat_age_ms == null
                          ? "未知"
                          : displayAge(instance.heartbeat_age_ms)}
                      </span>
                    </div>
                  </div>
                ))
              )}
            </div>
            <p className="muted text-xs">
              继续排障：<Link to="/system/cores">Cores 与心跳</Link> ·{" "}
              <Link to="/live/records?mode=history">请求记录</Link>
            </p>
          </div>
        ) : (
          <p className="muted">尚未收到实时系统事件。</p>
        )}
      </TopicGate>
    </LiveSection>
  );
}
