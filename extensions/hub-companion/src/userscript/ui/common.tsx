import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { toCompanionError } from "../../core/errors";
import type { HubListing } from "../../core/market";
import type { FlowState } from "../../core/flow";
import type { CompanionRuntime, HijackState, HubStatusSnapshot, ManagedKeysLoad } from "../app";
import type { HandoffState } from "../hub-handoff";
import type { DiagnosticsEntry } from "../../core/ports";

export function useFlow(runtime: CompanionRuntime): FlowState | null {
  return useSyncExternalStore(runtime.companion.subscribe, runtime.companion.getState);
}

export function useHubStatus(runtime: CompanionRuntime): HubStatusSnapshot {
  return useSyncExternalStore(runtime.status.subscribe, runtime.status.get);
}

export function useHijack(runtime: CompanionRuntime): HijackState {
  return useSyncExternalStore(runtime.hijack.subscribe, runtime.hijack.get);
}

export function useHandoff(runtime: CompanionRuntime): HandoffState {
  return useSyncExternalStore(runtime.handoff.subscribe, runtime.handoff.get);
}

export function useDiagnostics(runtime: CompanionRuntime): DiagnosticsEntry[] {
  return useSyncExternalStore(runtime.diagnostics.subscribe, runtime.diagnostics.getEntries);
}

/** Re-render settings consumers after a GM_setValue write. */
export function useSettingsSnapshot(runtime: CompanionRuntime): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const unsubscribe = runtime.settings.subscribe(() => setVersion((value) => value + 1));
    return () => {
      unsubscribe();
    };
  }, [runtime]);
  return version;
}

export function formatRate(rate: number | null): string {
  return rate === null ? "未知" : `${rate.toFixed(1)}%`;
}

export function formatPrice(listing: HubListing): string {
  if (listing.free === true && !listing.priceSummary) return "免费";
  return listing.priceSummary ?? "未知";
}

export function formatDate(iso: string | null): string {
  if (!iso) return "未知";
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleString("zh-CN");
}

export function statusLabel(status: string | null): string {
  if (!status) return "未知";
  if (status.toLowerCase() === "disabled") return `已禁用（${status}）`;
  // HUB reports `archived` after the archive mutation; without this branch the row
  // showed the raw English enum while every other status was localized.
  if (status.toLowerCase() === "archived") return `已归档（${status}）`;
  if (status.toLowerCase() === "enabled" || status.toLowerCase() === "active") return status;
  return status;
}

export function ErrorNotice({ message, recovery }: { message: string; recovery?: string }) {
  return (
    <div className="tnx-notice tnx-error" role="alert">
      <div>{message}</div>
      {recovery ? <div className="tnx-meta">{recovery}</div> : null}
    </div>
  );
}

export function Loading({ label }: { label: string }) {
  return (
    <div className="tnx-empty" role="status">
      {label}
    </div>
  );
}

export interface AsyncFailure {
  message: string;
  recovery: string;
}

export interface AsyncAction {
  busy: boolean;
  error: AsyncFailure | null;
  run: (task: () => Promise<void>) => Promise<void>;
  clear: () => void;
}

export function useAsyncAction(): AsyncAction {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AsyncFailure | null>(null);
  const run = useCallback(async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (failure) {
      const mapped = toCompanionError(failure, "flow");
      setError({ message: mapped.message, recovery: mapped.recovery });
    } finally {
      setBusy(false);
    }
  }, []);
  const clear = useCallback(() => setError(null), []);
  return { busy, error, run, clear };
}

export function useManagedKeys(runtime: CompanionRuntime) {
  const [data, setData] = useState<ManagedKeysLoad | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    runtime
      .loadManagedKeys()
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch((failure: unknown) => {
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runtime, reloadToken]);

  return {
    data,
    loading,
    error,
    reload: useCallback(() => setReloadToken((value) => value + 1), []),
  };
}
