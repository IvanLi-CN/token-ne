import * as Dialog from "@radix-ui/react-dialog";
import { RotateCcw, Unlink } from "lucide-react";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { Alert, Button, Spinner, StatusBadge } from "../../components/primitives";
import { Select } from "../../components/select";
import type { ConversationAffinityDetail } from "../../lib/api";
import { displayTime } from "../overview/usage";
import { type AffinityController, affinityErrorMessage } from "./conversation-affinity-data";
import { UpstreamChip } from "./upstream-label";

export function ConversationAffinityHeader({ promptCacheKey }: { promptCacheKey?: string | null }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <Dialog.Title className="text-xl">会话亲和</Dialog.Title>
        <Dialog.Description className="muted mt-1 break-all font-mono text-xs">
          {promptCacheKey}
        </Dialog.Description>
      </div>
      <Dialog.Close asChild>
        <Button variant="secondary">关闭</Button>
      </Dialog.Close>
    </div>
  );
}

export function ConversationAffinityBody({ affinity }: { affinity: AffinityController }) {
  return (
    <>
      {affinity.affinityEnabled === false && (
        <div className="mt-5">
          <Alert title="会话亲和已关闭" tone="warning">
            详情仍可只读查看；绑定、清除与 reset 已禁用。
          </Alert>
        </div>
      )}
      {affinity.loading ? (
        <div className="mt-6">
          <Spinner label="正在读取亲和状态" />
        </div>
      ) : affinity.isNotFound ? (
        <AffinityNotFound affinity={affinity} />
      ) : affinity.isUnavailable ? (
        <div className="mt-6">
          <Alert title="无法读取亲和状态">{affinity.errorMessage}</Alert>
        </div>
      ) : affinity.data ? (
        <AffinityDetail affinity={affinity} data={affinity.data} />
      ) : null}
    </>
  );
}

function AffinityUpstreamSelect({ affinity }: { affinity: AffinityController }) {
  return (
    <Select
      label="目标上游"
      value={affinity.selected}
      onValueChange={affinity.setSelected}
      options={affinity.options}
      placeholder="选择启用的上游"
      disabled={affinity.pending || !affinity.affinityEnabled || affinity.options.length === 0}
    />
  );
}

function BindConfirm({
  affinity,
  confirmDisabled,
}: {
  affinity: AffinityController;
  confirmDisabled?: boolean;
}) {
  return (
    <ConfirmDialog
      open={affinity.bind.open}
      onOpenChange={affinity.bind.onOpenChange}
      title="绑定对话到上游"
      description="绑定会覆盖该对话所有模型的精确桶，并把 fallback 固定到所选上游。"
      confirmLabel="绑定"
      pending={affinity.bind.isPending}
      confirmDisabled={confirmDisabled}
      onConfirm={affinity.bind.mutate}
      error={affinityErrorMessage(affinity.bind.error) ?? undefined}
      trigger={
        <Button disabled={affinity.pending || !affinity.affinityEnabled || !affinity.validSelected}>
          绑定到上游
        </Button>
      }
    />
  );
}

function AffinityNotFound({ affinity }: { affinity: AffinityController }) {
  return (
    <div className="mt-6 space-y-4">
      <p className="muted">
        该对话还没有亲和绑定。下一次成功调用会建立模型级自动绑定；也可以手动指定归属。
      </p>
      {affinity.mutationErrorMessage && (
        <Alert title="亲和操作失败">{affinity.mutationErrorMessage}</Alert>
      )}
      <AffinityUpstreamSelect affinity={affinity} />
      <BindConfirm affinity={affinity} confirmDisabled={!affinity.affinityEnabled} />
    </div>
  );
}

function AffinityFacts({ data }: { data: ConversationAffinityDetail }) {
  return (
    <dl className="live-conversation-facts">
      <div>
        <dt>会话纪元</dt>
        <dd className="live-mono">{data.epoch}</dd>
      </div>
      <div>
        <dt>Fallback 归属</dt>
        <dd>
          {data.fallback ? (
            <span className="flex flex-wrap items-center gap-2">
              <UpstreamChip id={data.fallback.upstream_id} name={data.fallback.upstream_name} />
              <StatusBadge tone="warning">人工</StatusBadge>
              <time className="muted text-xs" dateTime={data.fallback.updated_at}>
                {displayTime(data.fallback.updated_at)}
              </time>
            </span>
          ) : (
            "—"
          )}
        </dd>
      </div>
      <div>
        <dt>亲和指纹</dt>
        <dd className="live-mono break-all">{data.prompt_cache_key_fingerprint}</dd>
      </div>
      <div>
        <dt>下游 Key</dt>
        <dd className="live-mono break-all">{data.downstream_key_id}</dd>
      </div>
    </dl>
  );
}

function AffinityBindings({ data }: { data: ConversationAffinityDetail }) {
  return (
    <section>
      <h3 className="text-base">模型级绑定</h3>
      {(data.bindings ?? []).length === 0 ? (
        <p className="muted mt-2 text-sm">
          {data.fallback
            ? "还没有 exact 绑定；fallback 仍可承接请求。"
            : "还没有会话亲和；下一次成功调用可建立自动绑定。"}
        </p>
      ) : (
        <ul className="live-recent-list mt-2">
          {(data.bindings ?? []).map((binding) => (
            <li key={binding.resolved_model_id}>
              <span className="live-mono">{binding.resolved_model_id}</span>
              <UpstreamChip id={binding.upstream_id} name={binding.upstream_name} />
              <StatusBadge tone={binding.source === "manual_seed" ? "warning" : "neutral"}>
                {binding.source === "manual_seed" ? "手动" : "自动"}
              </StatusBadge>
              <span className="muted">gen {binding.generation}</span>
              <time dateTime={binding.last_used_at}>{displayTime(binding.last_used_at)}</time>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AffinityActions({ affinity }: { affinity: AffinityController }) {
  return (
    <section className="space-y-3">
      <h3 className="text-base">手动修复</h3>
      <p className="muted text-xs">
        手动归属会提升会话纪元，并把该对话所有模型的精确桶改绑到所选上游，旧核心缓存随后失效。
      </p>
      <AffinityUpstreamSelect affinity={affinity} />
      <div className="flex flex-wrap gap-2">
        <BindConfirm affinity={affinity} />
        <ConfirmDialog
          open={affinity.clear.open}
          onOpenChange={affinity.clear.onOpenChange}
          title="清除会话 fallback"
          description="清除 fallback 会保留现有精确桶；这些绑定会转为自动来源并继续参与保留期。"
          confirmLabel="清除 fallback"
          pending={affinity.clear.isPending}
          confirmDisabled={!affinity.affinityEnabled}
          onConfirm={affinity.clear.mutate}
          error={affinityErrorMessage(affinity.clear.error) ?? undefined}
          trigger={
            <Button
              variant="secondary"
              disabled={affinity.pending || !affinity.affinityEnabled || !affinity.hasFallback}
            >
              <Unlink size={14} aria-hidden="true" />
              清除 fallback
            </Button>
          }
        />
        <ConfirmDialog
          open={affinity.reset.open}
          onOpenChange={affinity.reset.onOpenChange}
          title="重置会话亲和"
          description="删除 fallback 与全部模型级绑定，下一次调用从零开始。"
          confirmLabel="重置"
          pending={affinity.reset.isPending}
          confirmDisabled={!affinity.affinityEnabled}
          onConfirm={affinity.reset.mutate}
          error={affinityErrorMessage(affinity.reset.error) ?? undefined}
          trigger={
            <Button variant="danger" disabled={affinity.pending || !affinity.affinityEnabled}>
              <RotateCcw size={14} aria-hidden="true" />
              重置会话
            </Button>
          }
        />
      </div>
    </section>
  );
}

function AffinityDetail({
  affinity,
  data,
}: {
  affinity: AffinityController;
  data: ConversationAffinityDetail;
}) {
  return (
    <div className="mt-5 space-y-5">
      <AffinityFacts data={data} />
      <AffinityBindings data={data} />
      {affinity.mutationErrorMessage && (
        <Alert title="亲和操作失败">{affinity.mutationErrorMessage}</Alert>
      )}
      <AffinityActions affinity={affinity} />
    </div>
  );
}
