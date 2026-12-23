import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { SelectOption } from "../../components/select";
import {
  ApiError,
  type ConversationAffinityDetail,
  type ConversationAffinityKey,
  conversationAffinityApi,
  featuresApi,
} from "../../lib/api";
import { queryKeys } from "../../lib/query-client";
import { useLiveTopic } from "./context";
import type { LiveUpstreamsPayload } from "./contract";

export interface AffinityAction {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isPending: boolean;
  mutate: () => void;
  error: unknown;
}

export interface AffinityController {
  key: ConversationAffinityKey | null;
  affinityEnabled: boolean;
  options: SelectOption[];
  selected: string;
  setSelected: (value: string) => void;
  validSelected: boolean;
  pending: boolean;
  loading: boolean;
  data: ConversationAffinityDetail | undefined;
  isNotFound: boolean;
  isUnavailable: boolean;
  errorMessage: string | null;
  mutationErrorMessage: string | null;
  hasFallback: boolean;
  bind: AffinityAction;
  clear: AffinityAction;
  reset: AffinityAction;
}

export function affinityKeyOf(
  downstreamKeyId?: string | null,
  promptCacheKey?: string | null,
): ConversationAffinityKey | null {
  return downstreamKeyId && promptCacheKey
    ? { downstream_key_id: downstreamKeyId, prompt_cache_key: promptCacheKey }
    : null;
}

export function affinityErrorMessage(error: unknown): string | null {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return error ? "亲和操作失败。" : null;
}

function useAffinityOptions(upstreams: LiveUpstreamsPayload | undefined): SelectOption[] {
  return useMemo(
    () =>
      (upstreams?.upstreams ?? [])
        .filter((upstream) => upstream.enabled)
        .map((upstream) => ({ value: upstream.id, label: upstream.name })),
    [upstreams],
  );
}

function useAffinitySelection(
  detail: ConversationAffinityDetail | undefined,
  options: SelectOption[],
  setSelected: (update: (current: string) => string) => void,
): void {
  useEffect(() => {
    if (!detail) return;
    const enabled = new Set(options.map((option) => option.value));
    setSelected((current) => {
      if (current && enabled.has(current)) return current;
      const preferred = detail.fallback?.upstream_id ?? detail.bindings[0]?.upstream_id ?? "";
      return enabled.has(preferred) ? preferred : "";
    });
  }, [detail, options, setSelected]);
}

function affinityAction(
  open: boolean,
  setOpen: (next: boolean) => void,
  mutation: { isPending: boolean; error: Error | null; reset: () => void; mutate: () => void },
): AffinityAction {
  return {
    open,
    onOpenChange: (next) => {
      if (next) mutation.reset();
      setOpen(next);
    },
    isPending: mutation.isPending,
    mutate: () => mutation.mutate(),
    error: mutation.error,
  };
}

export function useConversationAffinity({
  downstreamKeyId,
  promptCacheKey,
  open,
  window,
  refetchInterval,
}: {
  downstreamKeyId?: string | null;
  promptCacheKey?: string | null;
  open: boolean;
  window?: string;
  refetchInterval?: number;
}): AffinityController {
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
  const key = affinityKeyOf(downstreamKeyId, promptCacheKey);
  const baseKey = key
    ? queryKeys.conversationAffinity(key.downstream_key_id, key.prompt_cache_key)
    : null;
  const queryKey = baseKey ? [...baseKey, window ?? "all"] : null;
  const options = useAffinityOptions(upstreams.payload);
  const detail = useQuery({
    queryKey: queryKey ?? ["live", "affinity", "missing"],
    queryFn: ({ signal }) => {
      if (!key) throw new Error("affinity key is unavailable");
      return conversationAffinityApi.get(key, window, signal);
    },
    enabled: open && key !== null,
    retry: false,
    staleTime: 5_000,
    refetchInterval: (query) =>
      query.state.error instanceof ApiError && query.state.error.status === 404
        ? false
        : refetchInterval,
  });
  useAffinitySelection(detail.data, options, setSelected);

  const cache = (next: ConversationAffinityDetail) => {
    if (baseKey) {
      queryClient.setQueriesData<ConversationAffinityDetail>({ queryKey: baseKey }, (current) =>
        current?.usage ? { ...next, usage: current.usage } : next,
      );
    }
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

  const actions = [
    affinityAction(bindOpen, setBindOpen, bind),
    affinityAction(clearOpen, setClearOpen, clear),
    affinityAction(resetOpen, setResetOpen, reset),
  ];
  const activeError = actions.find((action) => action.open)?.error ?? null;
  const data = detail.data;
  return {
    key,
    affinityEnabled,
    options,
    selected,
    setSelected,
    validSelected: selected !== "" && options.some((option) => option.value === selected),
    pending: bind.isPending || clear.isPending || reset.isPending,
    loading: detail.isLoading,
    data,
    isNotFound: detail.error instanceof ApiError && detail.error.status === 404 && !data,
    isUnavailable: Boolean(detail.error) && !data,
    errorMessage: affinityErrorMessage(activeError ?? detail.error),
    mutationErrorMessage: affinityErrorMessage(activeError),
    hasFallback: Boolean(data?.fallback),
    bind: actions[0],
    clear: actions[1],
    reset: actions[2],
  };
}
