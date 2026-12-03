import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RotateCcw, Unlink } from "lucide-react";
import { type RefObject, useEffect, useMemo, useState } from "react";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { Alert, Button, Spinner, StatusBadge } from "../../components/primitives";
import { Select } from "../../components/select";
import {
  ApiError,
  type ConversationAffinityDetail,
  conversationAffinityApi,
  featuresApi,
} from "../../lib/api";
import { queryKeys } from "../../lib/query-client";
import { displayTime } from "../overview/usage";
import { useLiveTopic } from "./context";
import { UpstreamChip } from "./upstream-label";

/** Conversation affinity is metadata-only: this drawer never renders bodies. */
export function ConversationAffinityDialog({
  downstreamKeyId,
  promptCacheKey,
  open,
  onOpenChange,
  restoreFocusTo,
}: {
  downstreamKeyId?: string | null;
  promptCacheKey?: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  restoreFocusTo?: RefObject<HTMLElement | null>;
}) {
  const [resetOpen, setResetOpen] = useState(false);
  const [bindOpen, setBindOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const queryClient = useQueryClient();
  const upstreams = useLiveTopic("live.upstreams");
  const features = useQuery({
    queryKey: queryKeys.features,
    queryFn: ({ signal }) => featuresApi.list(signal),
    staleTime: 30_000,
  });
  const affinityEnabled =
    features.data?.find((feature) => feature.key === "routing.conversation_affinity")?.enabled ??
    true;
  const key =
    downstreamKeyId && promptCacheKey
      ? { downstream_key_id: downstreamKeyId, prompt_cache_key: promptCacheKey }
      : null;
  const queryKey = key
    ? queryKeys.conversationAffinity(key.downstream_key_id, key.prompt_cache_key)
    : null;
  const options = useMemo(
    () =>
      (upstreams.payload?.upstreams ?? [])
        .filter((upstream) => upstream.enabled)
        .map((upstream) => ({ value: upstream.id, label: upstream.name })),
    [upstreams.payload],
  );
  const detail = useQuery({
    queryKey: queryKey ?? ["live", "affinity", "missing"],
    queryFn: ({ signal }) => {
      if (!key) throw new Error("affinity key is unavailable");
      return conversationAffinityApi.get(key, signal);
    },
    enabled: open && key !== null,
    retry: false,
    staleTime: 5_000,
  });
  useEffect(() => {
    if (!detail.data) return;
    const enabled = new Set(options.map((option) => option.value));
    setSelected((current) => {
      if (current && enabled.has(current)) {
        return current;
      }
      const preferred =
        detail.data.fallback?.upstream_id ?? detail.data.bindings[0]?.upstream_id ?? "";
      return enabled.has(preferred) ? preferred : "";
    });
  }, [detail.data, options]);

  const cache = (next: ConversationAffinityDetail) => {
    if (queryKey) queryClient.setQueryData(queryKey, next);
  };
  const bind = useMutation({
    mutationFn: () => {
      if (!key) throw new Error("affinity key is unavailable");
      return conversationAffinityApi.bind(key, selected);
    },
    onSuccess: (next) => {
      cache(next);
      setBindOpen(false);
    },
  });
  const clear = useMutation({
    mutationFn: () => {
      if (!key) throw new Error("affinity key is unavailable");
      return conversationAffinityApi.clear(key);
    },
    onSuccess: (next) => {
      cache(next);
      setClearOpen(false);
    },
  });
  const reset = useMutation({
    mutationFn: () => {
      if (!key) throw new Error("affinity key is unavailable");
      return conversationAffinityApi.reset(key);
    },
    onSuccess: (next) => {
      cache(next);
      setResetOpen(false);
    },
  });

  if (!key) return null;
  const validSelected = selected !== "" && options.some((option) => option.value === selected);
  const activeError = bindOpen
    ? bind.error
    : clearOpen
      ? clear.error
      : resetOpen
        ? reset.error
        : null;
  const messageOf = (error: unknown) =>
    error instanceof ApiError
      ? error.message
      : error instanceof Error
        ? error.message
        : error
          ? "亲和操作失败。"
          : null;
  const errorMessage = messageOf(activeError ?? detail.error);
  const mutationErrorMessage = messageOf(activeError);
  const data = detail.data;
  const pending = bind.isPending || clear.isPending || reset.isPending;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className="fixed inset-y-0 right-0 z-[90] w-full max-w-[620px] overflow-y-auto border-l border-border bg-surface px-5 py-6 text-fg shadow-xl sm:px-6"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            restoreFocusTo?.current?.focus();
          }}
        >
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

          {affinityEnabled === false && (
            <div className="mt-5">
              <Alert title="会话亲和已关闭" tone="warning">
                详情仍可只读查看；绑定、清除与 reset 已禁用。
              </Alert>
            </div>
          )}
          {detail.isLoading ? (
            <div className="mt-6">
              <Spinner label="正在读取亲和状态" />
            </div>
          ) : detail.error instanceof ApiError && detail.error.status === 404 && !data ? (
            <div className="mt-6 space-y-4">
              <p className="muted">
                该对话还没有亲和绑定。下一次成功调用会建立模型级自动绑定；也可以手动指定归属。
              </p>
              {mutationErrorMessage && <Alert title="亲和操作失败">{mutationErrorMessage}</Alert>}
              <Select
                label="目标上游"
                value={selected}
                onValueChange={setSelected}
                options={options}
                placeholder="选择启用的上游"
                disabled={pending || !affinityEnabled || options.length === 0}
              />
              <ConfirmDialog
                open={bindOpen}
                onOpenChange={(next) => {
                  if (next) bind.reset();
                  setBindOpen(next);
                }}
                title="绑定对话到上游"
                description="绑定会覆盖该对话所有模型的精确桶，并把 fallback 固定到所选上游。"
                confirmLabel="绑定"
                pending={bind.isPending}
                confirmDisabled={!affinityEnabled}
                onConfirm={() => bind.mutate()}
                error={messageOf(bind.error) ?? undefined}
                trigger={
                  <Button disabled={pending || !affinityEnabled || !validSelected}>
                    绑定到上游
                  </Button>
                }
              />
            </div>
          ) : detail.error && !data ? (
            <div className="mt-6">
              <Alert title="无法读取亲和状态">{errorMessage}</Alert>
            </div>
          ) : data ? (
            <div className="mt-5 space-y-5">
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
                        <UpstreamChip
                          id={data.fallback.upstream_id}
                          name={data.fallback.upstream_name}
                        />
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
                        <StatusBadge
                          tone={binding.source === "manual_seed" ? "warning" : "neutral"}
                        >
                          {binding.source === "manual_seed" ? "手动" : "自动"}
                        </StatusBadge>
                        <span className="muted">gen {binding.generation}</span>
                        <time dateTime={binding.last_used_at}>
                          {displayTime(binding.last_used_at)}
                        </time>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {mutationErrorMessage && <Alert title="亲和操作失败">{mutationErrorMessage}</Alert>}

              <section className="space-y-3">
                <h3 className="text-base">手动修复</h3>
                <p className="muted text-xs">
                  手动归属会提升会话纪元，并把该对话所有模型的精确桶改绑到所选上游，旧核心缓存随后失效。
                </p>
                <Select
                  label="目标上游"
                  value={selected}
                  onValueChange={setSelected}
                  options={options}
                  placeholder="选择启用的上游"
                  disabled={pending || !affinityEnabled || options.length === 0}
                />
                <div className="flex flex-wrap gap-2">
                  <ConfirmDialog
                    open={bindOpen}
                    onOpenChange={(next) => {
                      if (next) bind.reset();
                      setBindOpen(next);
                    }}
                    title="绑定对话到上游"
                    description="绑定会覆盖该对话所有模型的精确桶，并把 fallback 固定到所选上游。"
                    confirmLabel="绑定"
                    pending={bind.isPending}
                    onConfirm={() => bind.mutate()}
                    error={messageOf(bind.error) ?? undefined}
                    trigger={
                      <Button disabled={pending || !affinityEnabled || !validSelected}>
                        绑定到上游
                      </Button>
                    }
                  />
                  <ConfirmDialog
                    open={clearOpen}
                    onOpenChange={(next) => {
                      if (next) clear.reset();
                      setClearOpen(next);
                    }}
                    title="清除会话 fallback"
                    description="清除 fallback 会保留现有精确桶；这些绑定会转为自动来源并继续参与保留期。"
                    confirmLabel="清除 fallback"
                    pending={clear.isPending}
                    confirmDisabled={!affinityEnabled}
                    onConfirm={() => clear.mutate()}
                    error={messageOf(clear.error) ?? undefined}
                    trigger={
                      <Button
                        variant="secondary"
                        disabled={pending || !affinityEnabled || !data.fallback}
                      >
                        <Unlink size={14} aria-hidden="true" />
                        清除 fallback
                      </Button>
                    }
                  />
                  <ConfirmDialog
                    open={resetOpen}
                    onOpenChange={(next) => {
                      if (next) reset.reset();
                      setResetOpen(next);
                    }}
                    title="重置会话亲和"
                    description="删除 fallback 与全部模型级绑定，下一次调用从零开始。"
                    confirmLabel="重置"
                    pending={reset.isPending}
                    confirmDisabled={!affinityEnabled}
                    onConfirm={() => reset.mutate()}
                    error={messageOf(reset.error) ?? undefined}
                    trigger={
                      <Button variant="danger" disabled={pending || !affinityEnabled}>
                        <RotateCcw size={14} aria-hidden="true" />
                        重置会话
                      </Button>
                    }
                  />
                </div>
              </section>
            </div>
          ) : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
