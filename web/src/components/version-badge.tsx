import { useQuery } from "@tanstack/react-query";
import { coresApi, coresPolling } from "../features/cores/api";
import { activeVersions } from "../features/cores/model";
import { versionApi } from "../lib/api";
import { queryKeys } from "../lib/query-client";

/**
 * Both version facts the operator needs from a screenshot of the footer: the
 * API actually answering, and every core version currently holding traffic.
 * Both refresh on their own because a restarted API or a rolling core
 * replacement otherwise leaves a page-open footer asserting a version that is
 * no longer running.
 */
export function VersionBadge() {
  const api = useQuery({
    queryKey: queryKeys.version,
    queryFn: ({ signal }) => versionApi.get(signal),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const cores = useQuery({
    queryKey: queryKeys.cores,
    queryFn: ({ signal }) => coresApi.list(signal),
    ...coresPolling,
    retry: false,
  });
  const apiVersion = api.isError
    ? "不可用"
    : api.data
      ? `${api.data.version} · ${api.data.commit.slice(0, 7)}`
      : "…";
  const versions = cores.isSuccess ? activeVersions(cores.data.instances) : [];
  const coreVersion = cores.isError
    ? "不可用"
    : !cores.isSuccess
      ? "…"
      : versions.length > 0
        ? versions.join("、")
        : "未接流";
  return (
    <span className="version-badge">
      <span>API: {apiVersion}</span>
      <span>Core: {coreVersion}</span>
    </span>
  );
}
