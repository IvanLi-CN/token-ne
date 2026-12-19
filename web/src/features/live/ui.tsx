import type { ReactNode } from "react";
import { Alert, Button, StatusBadge } from "../../components/primitives";
import type { LiveTopicView } from "./context";
import { cachedLabel, liveStatusMeta } from "./format";

export function LiveSection({
  id,
  title,
  description,
  controls,
  children,
  live = false,
  framed = true,
}: {
  id: string;
  title: string;
  description?: ReactNode;
  controls?: ReactNode;
  children: ReactNode;
  /** Marks a section whose content announces itself (records, connection). */
  live?: boolean;
  /** Cards inside can own the surface; `framed={false}` drops the outer card. */
  framed?: boolean;
}) {
  return (
    <section
      className={framed ? "surface-card live-section" : "live-section live-section-plain"}
      aria-labelledby={id}
      aria-live={live ? "polite" : undefined}
    >
      <div className="panel-heading">
        <div>
          <h2 id={id}>{title}</h2>
          {description ? <p className="muted">{description}</p> : null}
        </div>
        {controls ? <div className="panel-controls">{controls}</div> : null}
      </div>
      <div className="live-section-body">{children}</div>
    </section>
  );
}

export function TopicSkeleton({ label }: { label: string }) {
  return (
    <div className="live-skeleton" role="status" aria-busy="true">
      <span className="skeleton-bar" />
      <span className="skeleton-bar" />
      <span className="skeleton-bar" />
      <span className="visually-hidden">{label}</span>
    </div>
  );
}

export function TopicUnavailable({
  view,
  title = "该数据区域暂不可用",
}: {
  view: LiveTopicView<unknown>;
  title?: string;
}) {
  return (
    <Alert title={title}>
      <p>{view.unavailable?.message ?? "实时通道未返回该 topic。"}</p>
      <p className="muted text-xs">错误码：{view.unavailable?.code ?? "unavailable"}</p>
      <Button variant="secondary" onClick={view.reconnect}>
        重试该区域
      </Button>
    </Alert>
  );
}

/**
 * Renders exactly one topic state: skeleton while the first payload is
 * missing, an inline error for `unavailable`, otherwise the content. Regions
 * stay independent; a failing topic never blanks the page.
 */
export function TopicGate({
  view,
  label,
  children,
  unavailableTitle,
}: {
  view: LiveTopicView<unknown>;
  label: string;
  children: ReactNode;
  unavailableTitle?: string;
}) {
  if (view.loading) return <TopicSkeleton label={label} />;
  if (view.unavailable && view.payload === undefined)
    return <TopicUnavailable view={view} title={unavailableTitle} />;
  if (view.unavailable)
    return (
      <div className="space-y-3">
        <TopicUnavailable view={view} title={unavailableTitle} />
        {children}
      </div>
    );
  return <>{children}</>;
}

export function CachedSnapshotNote({
  view,
  state,
}: {
  view: LiveTopicView<unknown>;
  state: { status: string; now: number };
}) {
  if (view.cachedAt === null) return null;
  const stale = view.stale || state.status !== "live";
  if (!stale)
    return (
      <p className="muted text-xs">
        快照时间 {cachedLabel(view.cachedAt).replace("上次快照 · ", "")}
      </p>
    );
  return (
    <p className="live-cached-note" role="status">
      <StatusBadge tone="warning">离线缓存</StatusBadge>
      {cachedLabel(view.cachedAt)}，不代表当前实时数据。
    </p>
  );
}

export function ConnectionBadge({ status }: { status: keyof typeof liveStatusMeta }) {
  const meta = liveStatusMeta[status];
  return (
    <StatusBadge tone={meta.tone}>
      <span aria-hidden="true">●</span> {meta.label}
    </StatusBadge>
  );
}
