import * as Dialog from "@radix-ui/react-dialog";
import type { ReactNode } from "react";
import { Button, CloseButton, StatusBadge } from "../../components/primitives";
import { displayMs, displayNumber, displayTime } from "../overview/usage";
import { outcomeLabels } from "../records/filters";
import { outcomeTone } from "../requests/api";
import { egressLabel } from "../requests/presentation";
import { useLive, useLiveTopic } from "./context";
import type { ActiveRecord, LiveRecord } from "./contract";
import { displayBytes, phaseMeta } from "./format";
import { activeElapsedMs } from "./records-stream";
import { inflightStatus, useUnknownSince } from "./use-unknown-since";

function Fact({ label, children }: { label: string; children: ReactNode }) {
  const empty = children == null || children === "";
  return (
    <div className="request-detail-fact">
      <dt>{label}</dt>
      <dd>{empty ? "—" : children}</dd>
    </div>
  );
}

/**
 * Lightweight drawer for a row that has not produced a terminal usage record
 * yet. It reads the same `live.active` topic as the table, so the phase,
 * elapsed time and TTFT keep moving while the drawer is open. Once the terminal
 * record arrives it offers the shared request detail instead.
 */
export function InflightRecordDrawer({
  requestId,
  fallback,
  keyName,
  onClose,
  onRestoreFocus,
  onOpenTerminal,
}: {
  requestId: string;
  fallback: ActiveRecord;
  keyName?: string | null;
  onClose: () => void;
  onRestoreFocus: () => void;
  onOpenTerminal: (record: LiveRecord) => void;
}) {
  const state = useLive();
  const active = useLiveTopic("live.active");
  const records = useLiveTopic("live.records");
  const activeRecords = active.payload?.records ?? [];
  const activeRecord = activeRecords.find((record) => record.request_id === requestId);
  const terminal =
    records.payload?.records.find((record) => record.request_id === requestId) ?? null;
  const missing = !terminal && active.payload !== undefined && !activeRecord;
  const tracker = useUnknownSince(activeRecords, missing ? [{ ...fallback, unknown: true }] : []);
  const current = activeRecord ?? fallback;
  const unknown =
    !terminal && active.payload !== undefined && (!activeRecord || activeRecord.unknown === true);
  const elapsed = terminal
    ? (terminal.duration_ms ?? null)
    : unknown
      ? null
      : activeElapsedMs(current, state.now);
  const phase = phaseMeta[current.phase ?? ""]?.label ?? "未知";
  const status = terminal ? (
    <StatusBadge tone={outcomeTone(terminal.outcome)}>
      {terminal.http_status != null ? `${terminal.http_status} · ` : ""}
      {outcomeLabels[terminal.outcome] ?? "未知状态"}
    </StatusBadge>
  ) : unknown ? (
    <StatusBadge tone="warning">
      {inflightStatus(missing ? { ...fallback, unknown: true } : current, tracker).label}
    </StatusBadge>
  ) : (
    <StatusBadge tone="neutral">{phase}</StatusBadge>
  );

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
          className="request-detail-drawer"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onRestoreFocus();
          }}
        >
          <div className="request-detail-head">
            <div className="request-detail-heading">
              <Dialog.Title className="request-detail-title">在途请求</Dialog.Title>
              <Dialog.Description className="request-detail-id">{requestId}</Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <CloseButton />
            </Dialog.Close>
          </div>
          <div className="request-detail-content">
            <section className="request-detail-section">
              <h3>实时状态</h3>
              <dl className="request-detail-facts">
                <Fact label="状态">{status}</Fact>
                <Fact label="实例">{current.instance_id}</Fact>
                <Fact label="下游 Key">{keyName ?? current.downstream_key_id ?? "—"}</Fact>
                <Fact label="请求模型">{current.requested_model ?? "—"}</Fact>
                <Fact label="解析后模型">{current.resolved_model ?? "—"}</Fact>
                <Fact label="上游">{current.upstream_id ?? "—"}</Fact>
                <Fact label="上游模型">{current.upstream_model ?? "—"}</Fact>
                <Fact label="开始时间">{displayTime(current.started_at)}</Fact>
                <Fact label="已耗时">{unknown ? "—" : displayMs(elapsed)}</Fact>
                <Fact label="TTFT">{displayMs(current.ttft_ms)}</Fact>
                <Fact label="尝试次数">{displayNumber(current.attempt_count)}</Fact>
                <Fact label="请求字节">{displayBytes(current.request_bytes)}</Fact>
                <Fact label="响应字节">{displayBytes(current.response_bytes)}</Fact>
                <Fact label="出站方式">{egressLabel(current)}</Fact>
                <Fact label="错误分类">{current.error_class ?? "—"}</Fact>
                <Fact label="缓存键">{current.prompt_cache_key ?? "—"}</Fact>
              </dl>
            </section>
            {terminal ? (
              <p className="muted request-detail-link">
                <Button variant="secondary" onClick={() => onOpenTerminal(terminal)}>
                  请求已结束，查看请求详情
                </Button>
              </p>
            ) : unknown ? (
              <p className="muted">请求已从活跃快照中消失，尚未收到终态记录；状态未知。</p>
            ) : (
              <p className="muted">请求仍在进行中；结束后可查看完整请求详情。</p>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
