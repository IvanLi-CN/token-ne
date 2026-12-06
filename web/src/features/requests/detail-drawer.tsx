import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { CloseButton, ErrorState, Spinner, StatusBadge } from "../../components/primitives";
import { queryKeys } from "../../lib/query-client";
import { displayMoney, displayMs, displayNumber, displayTime } from "../overview/usage";
import { type RequestDetail, requestsApi } from "./api";
import { compressionRows, hasCompressionFacts } from "./compression";
import { egressLabel, isRollupBucket, RequestStatus, requestCountLabel } from "./presentation";

// Local text for gateway error classes. Upstream messages are displayed
// separately as untrusted provider text and never drive local copy.
const errorSummaries: Record<string, string> = {
  connect_error: "无法连接上游。",
  dns_error: "上游 DNS 查询失败。",
  tls_error: "上游 TLS 握手失败。",
  first_byte_timeout: "等待上游首字节超时。",
  idle_timeout: "等待上游数据超时。",
  upstream_http_error: "上游返回 HTTP 错误。",
  upstream_stream_error: "上游流传输失败。",
  upstream_soft_error: "上游以 2xx 结束，但未返回请求的 usage。",
  local_validation_error: "控制面无法处理此请求。",
  client_disconnected: "客户端已断开。",
  aborted: "请求已中止。",
  unknown: "转发失败，原因未分类。",
};
function errorSummary(code?: string | null) {
  return code && Object.hasOwn(errorSummaries, code) ? errorSummaries[code] : "—";
}
function Details({
  title,
  rows,
  children,
}: {
  title: string;
  rows: [string, ReactNode][];
  children?: ReactNode;
}) {
  return (
    <section className="border-t border-[var(--border-quiet)] pt-4 first:border-t-0 first:pt-0">
      <h3 className="mb-3 font-semibold">{title}</h3>
      <dl className="grid grid-cols-2 gap-4">
        {rows.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="muted text-xs">{label}</dt>
            <dd className="mt-1 break-all tabular-nums">{value ?? "—"}</dd>
          </div>
        ))}
      </dl>
      {children}
    </section>
  );
}

function hasUpstreamError(row: RequestDetail) {
  return Boolean(
    row.upstream_error_code ||
      row.upstream_error_type ||
      row.upstream_error_message ||
      row.status_rewritten_from != null,
  );
}

function requestRows(row: RequestDetail, rollup: boolean): [string, ReactNode][] {
  const entry = (label: string, value: ReactNode): [string, ReactNode] => [label, value];
  const rows: [string, ReactNode][] = [
    entry("时间", displayTime(row.occurred_at)),
    entry("状态", <RequestStatus key="status" row={row} />),
  ];
  if (!rollup) {
    rows.push(entry("端点", row.endpoint), entry("尝试次数", row.attempt_count));
  }
  rows.push(
    entry("请求数", requestCountLabel(row)),
    entry("请求模型", row.requested_model),
    entry("解析后模型", row.resolved_model),
    entry("上游模型", row.upstream_model),
    entry(
      "上游",
      row.upstream_archived ? (
        <span className="inline-flex items-center gap-2">
          {row.upstream_name ?? row.upstream_id ?? "—"}
          <StatusBadge tone="neutral">已归档</StatusBadge>
        </span>
      ) : (
        (row.upstream_name ?? row.upstream_id)
      ),
    ),
    entry(
      "下游 Key",
      row.downstream_key_archived ? (
        <span className="inline-flex items-center gap-2">
          {row.downstream_key_name ?? row.downstream_key_id ?? "—"}
          <StatusBadge tone="neutral">已归档</StatusBadge>
        </span>
      ) : (
        (row.downstream_key_name ?? row.downstream_key_id)
      ),
    ),
  );
  if (!rollup) {
    rows.push(
      entry("出站方式", egressLabel(row)),
      entry("请求模式", row.stream == null ? "—" : row.stream ? "流式" : "非流式"),
    );
  }
  return rows;
}

export function RequestDrawer({
  id,
  onClose,
  onRestoreFocus,
}: {
  id: string;
  onClose: () => void;
  onRestoreFocus: () => void;
}) {
  const detail = useQuery({
    queryKey: queryKeys.request(id),
    queryFn: ({ signal }) => requestsApi.detail(id, signal),
  });
  const row = detail.data;
  const rollup = row ? isRollupBucket(row) : false;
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
          className="fixed inset-y-0 right-0 z-[90] w-full max-w-[640px] overflow-y-auto border-l border-border bg-surface px-5 py-6 text-fg shadow-xl sm:px-6"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onRestoreFocus();
          }}
        >
          <div className="pr-12">
            <Dialog.Title className="text-xl">请求详情</Dialog.Title>
            <Dialog.Description className="muted mt-1 break-all font-mono text-xs">
              {id}
            </Dialog.Description>
            {row && rollup && (
              <p className="muted mt-2 flex items-center gap-2 text-xs">
                <StatusBadge tone="neutral">小时汇总桶</StatusBadge>
                代表 {displayNumber(row.request_count)} 个请求
              </p>
            )}
          </div>
          <Dialog.Close asChild>
            <CloseButton className="absolute top-4 right-4" />
          </Dialog.Close>
          <div className="mt-5 space-y-4">
            {detail.isPending ? (
              <Spinner label="正在加载请求详情" />
            ) : detail.isError ? (
              <ErrorState message={detail.error.message} onRetry={() => void detail.refetch()} />
            ) : (
              row && (
                <>
                  <Details title="请求与尝试" rows={requestRows(row, rollup)} />
                  {!rollup && (
                    <Details
                      title="延迟"
                      rows={[
                        ["TTFT（请求级）", displayMs(row.ttft_ms)],
                        ["总耗时", displayMs(row.duration_ms)],
                        [
                          "首字节（终态尝试）",
                          displayMs(row.attempt_ttfb_ms ?? row.upstream_ttfb_ms),
                        ],
                        [
                          "上游耗时（终态尝试）",
                          displayMs(row.attempt_duration_ms ?? row.upstream_duration_ms),
                        ],
                      ]}
                    />
                  )}
                  <Details
                    title="用量"
                    rows={[
                      ["输入 Token", displayNumber(row.input_tokens)],
                      ["缓存写入 Token", displayNumber(row.cache_write_tokens)],
                      ["音频输入 Token", displayNumber(row.audio_input_tokens)],
                      ["音频输出 Token", displayNumber(row.audio_output_tokens)],
                      ["缓存输入 Token", displayNumber(row.cached_input_tokens)],
                      ["输出 Token", displayNumber(row.output_tokens)],
                      ["推理 Token", displayNumber(row.reasoning_tokens)],
                      ["总 Token", displayNumber(row.total_tokens)],
                      ["费用", displayMoney(row.cost_usd)],
                      ["请求字节", displayNumber(row.request_bytes)],
                      ["响应字节", displayNumber(row.response_bytes)],
                    ]}
                  />
                  {hasCompressionFacts(row) && (
                    <Details title="传输压缩" rows={compressionRows(row)} />
                  )}
                  {!rollup && (
                    <Details
                      title="会话亲和"
                      rows={[
                        ["来源", row.affinity_source ?? "—"],
                        ["纪元", displayNumber(row.affinity_epoch)],
                        ["Generation", displayNumber(row.affinity_generation)],
                        ["首次绑定目标", row.affinity_upstream_id],
                      ]}
                    />
                  )}
                  <Details
                    title="网关错误"
                    rows={[
                      ["摘要", errorSummary(row.error_class)],
                      ["分类", row.error_class],
                      ["错误码", row.error_code],
                      ["记录消息", row.error_message],
                      ["返回状态", row.http_status],
                    ]}
                  />
                  {!rollup && hasUpstreamError(row) && (
                    <Details
                      title="上游错误"
                      rows={[
                        ["上游状态（改写前）", row.status_rewritten_from],
                        ["错误码", row.upstream_error_code],
                        ["类型", row.upstream_error_type],
                      ]}
                    >
                      {row.upstream_error_message && (
                        <div className="mt-3">
                          <p className="muted text-xs">消息（上游原文，可能包含敏感内容）</p>
                          <p className="mt-1 whitespace-pre-wrap break-all text-sm">
                            {row.upstream_error_message}
                          </p>
                        </div>
                      )}
                    </Details>
                  )}
                </>
              )
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
