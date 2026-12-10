import { type QueryClient, queryOptions, useQueries, useQueryClient } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import { queryKeys } from "../../lib/query-client";
import { type Upstream, upstreamsApi } from "../upstreams/api";
import type { RouteTraceRequest } from "./api";

const batchDelayMs = 40;
const batchLimit = 100; // GET /api/upstreams/names
const unusedNameMs = 5 * 60_000;

type PendingName = {
  id: string;
  signal: AbortSignal;
  resolve: (name: string | null) => void;
  reject: (error: unknown) => void;
};

type NameBatcher = (id: string, signal: AbortSignal) => Promise<string | null>;

// The queue only coalesces in-flight work. React Query owns each ID's result
// (including a successful miss) independently of which IDs shared its batch.
function createNameBatcher(): NameBatcher {
  const pending: PendingName[] = [];
  let scheduled = false;

  const schedule = () => {
    if (scheduled || !pending.length) return;
    scheduled = true;
    setTimeout(flush, batchDelayMs);
  };

  async function flush() {
    const batch = pending.splice(0, batchLimit).filter((entry) => {
      if (!entry.signal.aborted) return true;
      entry.reject(entry.signal.reason);
      return false;
    });
    const abort = new AbortController();
    const abortIfUnused = () => {
      if (batch.every(({ signal }) => signal.aborted)) abort.abort();
    };
    try {
      if (!batch.length) return;
      for (const { signal } of batch) signal.addEventListener("abort", abortIfUnused);
      const names = await upstreamsApi.names(
        [...new Set(batch.map(({ id }) => id))],
        AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]),
      );
      const byId = new Map(names.map(({ id, name }) => [id, name]));
      for (const entry of batch) entry.resolve(byId.get(entry.id) ?? null);
    } catch (error) {
      for (const entry of batch) entry.reject(error);
    } finally {
      for (const { signal } of batch) signal.removeEventListener("abort", abortIfUnused);
      scheduled = false;
      schedule();
    }
  }

  return (id: string, signal: AbortSignal) =>
    new Promise<string | null>((resolve, reject) => {
      pending.push({ id, signal, resolve, reject });
      schedule();
    });
}

const batchers = new WeakMap<QueryClient, NameBatcher>();

function loadName(client: QueryClient, id: string, signal: AbortSignal) {
  let batch = batchers.get(client);
  if (!batch) {
    batch = createNameBatcher();
    batchers.set(client, batch);
  }
  return batch(id, signal);
}

export function attemptUpstreamName(trace: RouteTraceRequest, id: string) {
  return trace.attempts.find((attempt) => attempt.upstream_id === id && attempt.upstream_name)
    ?.upstream_name;
}

export function useTraceUpstreamNames(traces: RouteTraceRequest[]) {
  const client = useQueryClient();
  // Listen to the cache, not the directory query: a query observer would stop
  // the directory from being collected even if that observer never fetches it.
  const { subscribe, getSnapshot } = useMemo(
    () => ({
      subscribe: (notify: () => void) =>
        client.getQueryCache().subscribe(({ query: { queryKey } }) => {
          if (queryKey.length === 1 && queryKey[0] === queryKeys.upstreams[0]) notify();
        }),
      getSnapshot: () => client.getQueryState<Upstream[]>(queryKeys.upstreams),
    }),
    [client],
  );
  const { data: directory, fetchStatus = "idle" } =
    useSyncExternalStore(subscribe, getSnapshot, getSnapshot) ?? {};
  const directoryNames = useMemo(
    () => directory && new Map(directory.map(({ id, name }) => [id, name])),
    [directory],
  );
  const useLookup = !directory && fetchStatus === "idle";
  const missing = useMemo(() => {
    const ids = new Set<string>();
    if (useLookup) {
      for (const trace of traces) {
        const snapshot = trace.route_trace;
        if (!snapshot) continue;
        const add = (id?: string | null) => {
          if (id && !ids.has(id) && !attemptUpstreamName(trace, id)) ids.add(id);
        };
        for (const candidate of snapshot.candidates) add(candidate.upstream_id);
        for (const excluded of snapshot.excluded ?? []) add(excluded.upstream_id);
        add(snapshot.resolution?.decision?.selected_upstream_id);
        add(snapshot.affinity?.target_upstream_id);
      }
    }
    return [...ids];
  }, [traces, useLookup]);

  const lookups = useQueries({
    queries: missing.map((id) =>
      queryOptions({
        queryKey: queryKeys.upstreamName(id),
        queryFn: ({ signal }) => loadName(client, id, signal),
        staleTime: (query) => (query.state.data === null ? 30_000 : 60_000),
        gcTime: unusedNameMs,
      }),
    ),
  });
  if (directoryNames || !missing.length) return directoryNames;

  const names = new Map<string, string>();
  for (const [index, lookup] of lookups.entries()) {
    if (lookup.data) names.set(missing[index], lookup.data);
  }
  return names;
}
