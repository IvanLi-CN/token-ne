import { StatusBadge } from "../../components/primitives";
import { displayNumber } from "../overview/usage";
import { outcomeLabel, outcomeTone, type RequestSummary } from "./api";

// 出站方式来自产生终态的那一次尝试；缺失表示一期事件或未到达上游。
export function egressLabel(row: {
  egress_mode?: "direct" | "proxy" | null;
  egress_proxy_id?: string | null;
}) {
  if (row.egress_mode === "proxy")
    return row.egress_proxy_id ? `代理 ${row.egress_proxy_id}` : "代理";
  if (row.egress_mode === "direct") return "直连";
  return "—";
}

// Imported hourly rollups are buckets even when they represent one request.
export function isRollupBucket(row: { source?: string | null; request_id: string }) {
  return row.source != null && row.source !== "gateway" && row.request_id.startsWith("rollup:");
}

export function requestCountLabel(row: RequestSummary) {
  if (isRollupBucket(row)) {
    return `${row.request_count == null ? "—" : displayNumber(row.request_count)}（小时汇总桶）`;
  }
  return displayNumber(row.request_count ?? 1);
}

export function RequestStatus({ row }: { row: RequestSummary }) {
  return (
    <StatusBadge tone={outcomeTone(row.outcome)}>
      {row.http_status != null ? `${row.http_status} · ` : ""}
      {outcomeLabel(row.outcome)}
    </StatusBadge>
  );
}
