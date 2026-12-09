import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import type { CSSProperties, ReactNode } from "react";
import { Link } from "react-router";
import { CloseButton, ErrorState, Spinner, StatusBadge } from "../../components/primitives";
import { Tooltip } from "../../components/tooltip";
import {
  compressionAlgorithmText,
  compressionLevelText,
  compressionModeText,
  encodingText,
  requestBodyRewrittenText,
} from "../../lib/compression";
import { queryKeys } from "../../lib/query-client";
import { displayBytes } from "../live/format";
import { displayMoney, displayMs, displayNumber, displayTime } from "../overview/usage";
import { RouteTraceList, traceFromDetail } from "../route-trace/route-trace";
import { type CostPart, outcomeLabel, outcomeTone, type RequestDetail, requestsApi } from "./api";
import { egressLabel, isRollupBucket, requestCountLabel } from "./presentation";

/**
 * Local copy for gateway error classes. Upstream messages are shown separately
 * as untrusted provider text and never drive local copy.
 */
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

/**
 * Failures that never received an upstream HTTP response. Their downstream
 * status is synthesized locally, so showing it as the upstream status would
 * invent the first segment of the chain.
 */
const noUpstreamResponse: Record<string, true> = {
  connect_error: true,
  dns_error: true,
  tls_error: true,
  first_byte_timeout: true,
  idle_timeout: true,
  local_validation_error: true,
  aborted: true,
};

const NOT_RECORDED = "未记录";

function errorSummary(code?: string | null) {
  return code && Object.hasOwn(errorSummaries, code) ? errorSummaries[code] : "—";
}

function value(children: ReactNode) {
  return children == null || children === "" ? "—" : children;
}

/**
 * Token counts span four orders of magnitude across models, so a fixed integer
 * reads as a wall of digits. Scale to k/M and keep the exact value in the title
 * so the rounding is never the only thing a reader can see.
 */
function displayTokens(tokens: number | null | undefined) {
  if (tokens == null) return "—";
  if (Math.abs(tokens) < 1_000) return tokens.toLocaleString("zh-CN");
  if (Math.abs(tokens) < 1_000_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

/** Money spans $0.000001 to $10, so the precision follows the magnitude. */
function displayUSD(amount: number | null | undefined) {
  if (amount == null) return "—";
  return displayMoney(amount, amount < 0.01 ? 6 : 4);
}

/** A value whose subject may have been archived; the badge keeps that visible. */
function archivedValue(text: ReactNode, archived?: boolean | null) {
  return (
    <span className="request-detail-archived">
      {text}
      {archived ? <StatusBadge tone="neutral">已归档</StatusBadge> : null}
    </span>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="request-detail-fact">
      <dt>{label}</dt>
      <dd>{value(children)}</dd>
    </div>
  );
}

function Section({
  title,
  children,
  className,
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      className={className ? `request-detail-section ${className}` : "request-detail-section"}
    >
      <h3>{title}</h3>
      {children}
    </section>
  );
}

/**
 * Token composition as one stacked bar, the same device the stats page uses for
 * the same question. A list of eight label/value pairs made the reader do the
 * comparison; the bar answers "where did the 197k tokens go" in one look, and
 * the legend under it keeps every exact number.
 */
type Slice = { key: string; label: string; tokens: number; hue: string };

function tokenSlices(row: RequestDetail): Slice[] {
  const textInput =
    row.text_input_tokens ??
    (row.input_tokens == null || row.cached_input_tokens == null
      ? null
      : row.input_tokens - row.cached_input_tokens);
  return [
    { key: "cached", label: "缓存读取", tokens: row.cached_input_tokens ?? 0, hue: "--series-2" },
    { key: "text_in", label: "输入文本", tokens: textInput ?? 0, hue: "--series-5" },
    { key: "write", label: "缓存写入", tokens: row.cache_write_tokens ?? 0, hue: "--series-1" },
    { key: "audio_in", label: "音频输入", tokens: row.audio_input_tokens ?? 0, hue: "--series-4" },
    { key: "image_in", label: "图片输入", tokens: row.image_input_tokens ?? 0, hue: "--series-3" },
    { key: "output", label: "输出", tokens: row.output_tokens ?? 0, hue: "--accent" },
  ].filter((slice) => slice.tokens > 0);
}

function costSlices(row: RequestDetail): Slice[] {
  const parts = row.cost_parts;
  if (!parts) return [];
  const usd = (part: CostPart) => (part.usd == null ? 0 : Number(part.usd));
  return [
    { key: "cached", label: "缓存读取", tokens: usd(parts.cached_input), hue: "--series-2" },
    { key: "text_in", label: "输入文本", tokens: usd(parts.input_text), hue: "--series-5" },
    { key: "write", label: "缓存写入", tokens: usd(parts.cache_write), hue: "--series-1" },
    { key: "output", label: "输出文本", tokens: usd(parts.output_text), hue: "--accent" },
    { key: "reasoning", label: "推理", tokens: usd(parts.reasoning), hue: "--series-3" },
    {
      key: "audio",
      label: "音频",
      tokens: usd(parts.audio_input) + usd(parts.audio_output),
      hue: "--series-4",
    },
    {
      key: "image",
      label: "图片",
      tokens: usd(parts.image_input) + usd(parts.cached_image_input) + usd(parts.image_output),
      hue: "--warning",
    },
  ].filter((slice) => slice.tokens > 0);
}

/**
 * A proportional bar plus its legend. The bar carries the comparison the reader
 * came for; the legend keeps the exact figure and its share, so no precision is
 * traded for the picture. Segments below 0.4% keep a visible sliver instead of
 * vanishing, and the smallest one is listed in the segment tooltip.
 */
function Proportion({
  slices,
  total,
  format,
  ariaLabel,
}: {
  slices: Slice[];
  total: number;
  format: (tokens: number) => string;
  ariaLabel: string;
}) {
  if (slices.length === 0 || total <= 0) return null;
  return (
    <div className="request-detail-proportion">
      <div className="request-detail-proportion-bar" role="img" aria-label={ariaLabel}>
        {slices.map((slice) => {
          const share = slice.tokens / total;
          return (
            <Tooltip
              key={slice.key}
              content={`${slice.label} ${(share * 100).toFixed(1)}%`}
              delayDuration={0}
            >
              <span
                style={{
                  flexGrow: Math.max(share, 0.004),
                  background: `var(${slice.hue})`,
                }}
              />
            </Tooltip>
          );
        })}
      </div>
      <ul className="request-detail-proportion-legend">
        {slices.map((slice) => {
          const share = slice.tokens / total;
          return (
            <li key={slice.key} className={share < 0.001 ? "is-trace" : undefined}>
              <span
                className="request-detail-proportion-dot"
                style={{ background: `var(${slice.hue})` }}
              />
              <span className="request-detail-proportion-label">{slice.label}</span>
              <span className="request-detail-proportion-value tabular-nums">
                {format(slice.tokens)}
              </span>
              <span className="request-detail-proportion-share tabular-nums">
                {(share * 100).toFixed(1)}%
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * The saving is derived from the same two components the split shows, so it can
 * never claim more than the request actually saved.
 */
function cacheSavingLabel(row: RequestDetail) {
  const parts = row.cost_parts;
  if (!parts || parts.cached_input.tokens === 0 || parts.cached_input.usd == null) return "—";
  const cachedTokens = parts.cached_input.tokens;
  const textTokens = parts.input_text.tokens;
  const textUsd = Number(parts.input_text.usd);
  if (textTokens <= 0 || textUsd <= 0) return "—";
  const inputRate = textUsd / textTokens;
  const saved = inputRate * cachedTokens - Number(parts.cached_input.usd);
  if (saved <= 0) return "—";
  return displayUSD(saved);
}

/**
 * Generation rate, not total throughput. A cached prompt of 197k tokens that
 * yields 587 reads as 16k tok/s if the prompt is counted as produced work; the
 * only rate an operator can compare across requests is output per second.
 */
function throughputLabel(output?: number | null, durationMs?: number | null) {
  if (output == null || durationMs == null || durationMs <= 0) return "—";
  return `${(output / (durationMs / 1000)).toFixed(1)} tok/s`;
}

/** Cached input is part of input, so the rate is cached / input. */
function cacheHitLabel(input?: number | null, cached?: number | null) {
  if (input == null || cached == null || input <= 0) return "—";
  const pct = (cached / input) * 100;
  return `${pct.toFixed(1)}%`;
}

/**
 * One readout cell in the page's own stats-strip language: a tinted cell with a
 * 3px hue bar, where the hue is a data role (2 tokens, 3 cost, 4 latency), not
 * decoration. The rest of the app already speaks this; the drawer did not.
 */
function Metric({
  label,
  hue,
  primary = false,
  children,
}: {
  label: string;
  /** CSS variable for the metric family, e.g. "--series-2". */
  hue?: string;
  /** The few facts a request exists to answer stay at full size and hue. */
  primary?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={primary ? "request-detail-metric is-primary" : "request-detail-metric"}
      style={hue ? ({ "--stat-color": `var(${hue})` } as CSSProperties) : undefined}
    >
      <dt>{label}</dt>
      <dd className="request-detail-metric-value">{value(children)}</dd>
    </div>
  );
}

/**
 * The conclusion strip is the first thing the drawer shows: what happened, to
 * which model, through which upstream, and when. It restates facts that the
 * sections below own in full, so a reader can stop here when the answer is
 * "the upstream rejected it".
 */
function ConclusionStrip({ row }: { row: RequestDetail }) {
  // 上游 means the routed upstream, not the model name; fall back to its id
  // rather than passing upstream_model off as the account.
  const up = row.upstream_name ?? row.upstream_id;
  return (
    <section className="request-detail-conclusion" aria-label="结论">
      <div className="request-detail-conclusion-lead">
        <StatusBadge tone={outcomeTone(row.outcome)}>{outcomeLabel(row.outcome)}</StatusBadge>
        <span className="request-detail-conclusion-status">
          {row.http_status == null ? NOT_RECORDED : row.http_status}
          {row.rewritten_code ? <code>{row.rewritten_code}</code> : null}
        </span>
      </div>
      <dl className="request-detail-conclusion-facts">
        <div>
          <dt>模型</dt>
          <dd>
            <code>{value(row.requested_model)}</code>
            {row.resolved_model && row.resolved_model !== row.requested_model ? (
              <>
                <span aria-hidden="true"> → </span>
                <code>{row.resolved_model}</code>
              </>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>上游</dt>
          <dd>{value(up)}</dd>
        </div>
        <div>
          <dt>时间</dt>
          <dd>{value(displayTime(row.occurred_at))}</dd>
        </div>
      </dl>
    </section>
  );
}

/**
 * The failure chain renders one row per segment: what the upstream said, how
 * the gateway classified the failure, and what the client finally received.
 * A segment without data says 未记录 instead of inventing a value.
 */
function FailureChain({ row }: { row: RequestDetail }) {
  const silent = row.error_class ? noUpstreamResponse[row.error_class] === true : false;
  const upstreamStatus = row.status_rewritten_from ?? (silent ? null : (row.http_status ?? null));
  return (
    <section className="request-detail-chain" aria-label="失败因果链">
      <div className="request-detail-chain-row" data-chain="upstream">
        <span className="request-detail-chain-hop">上游</span>
        <b>{upstreamStatus == null ? NOT_RECORDED : upstreamStatus}</b>
        <span className="request-detail-chain-detail">
          {row.upstream_error_code || row.upstream_error_type ? (
            <>
              <code>{value(row.upstream_error_code)}</code>
              {row.upstream_error_type ? <code>{row.upstream_error_type}</code> : null}
            </>
          ) : (
            <span className="muted">{NOT_RECORDED}</span>
          )}
        </span>
      </div>
      <div className="request-detail-chain-row" data-chain="gateway">
        <span className="request-detail-chain-hop">网关</span>
        <b>{value(row.error_class)}</b>
        <span className="request-detail-chain-detail">
          <span>{errorSummary(row.error_class)}</span>
          {row.error_code ? <code>{row.error_code}</code> : null}
          {row.error_message ? <span className="muted">{row.error_message}</span> : null}
        </span>
      </div>
      <div className="request-detail-chain-row" data-chain="downstream">
        <span className="request-detail-chain-hop">下游</span>
        <b>{value(row.http_status)}</b>
        <span className="request-detail-chain-detail">
          {row.rewritten_code ? <code>{row.rewritten_code}</code> : null}
        </span>
      </div>
      {row.upstream_error_message ? (
        <p className="request-detail-upstream-message">
          <span className="muted">上游原文（可能包含敏感内容）</span>
          {row.upstream_error_message}
        </p>
      ) : null}
    </section>
  );
}

function compactRows(row: RequestDetail): [string, ReactNode][] {
  return [
    ["时间", displayTime(row.occurred_at)],
    ["来源", row.source ?? "—"],
    ["请求数", requestCountLabel(row)],
    ["模型", value(row.resolved_model ?? row.requested_model)],
    ["总 Token", displayTokens(row.total_tokens)],
    ["费用", displayUSD(row.cost_usd)],
  ];
}

/**
 * The request as one time axis: the gateway starts, the upstream answers with a
 * first byte, and the last byte ends it. Drawing the phases against the total
 * makes the only question worth asking — was the wait before or after the
 * upstream spoke — answerable without subtracting two numbers.
 *
 * The attempt window cannot be placed exactly, because attempt_ttfb_ms measures
 * from the attempt's own start. It is drawn to keep both measured points (the
 * upstream first byte and the upstream duration) true; when the attempt started
 * later than the gateway, that left offset is unknown and the bar starts at
 * zero rather than claiming a position.
 */
function TimePhases({ row }: { row: RequestDetail }) {
  const total = row.duration_ms ?? 0;
  const ttft = row.ttft_ms;
  const upstreamTtfb = row.attempt_ttfb_ms ?? row.upstream_ttfb_ms;
  const upstreamTotal = row.attempt_duration_ms ?? row.upstream_duration_ms;
  if (total <= 0 || upstreamTtfb == null || upstreamTotal == null) return null;

  const pct = (value: number) => `${Math.min(100, Math.max(0, (value / total) * 100))}%`;
  // The attempt ends before the response is fully relayed, so a non-zero tail is
  // real: serialization and delivery after the upstream closed.
  const tail = Math.max(0, total - upstreamTotal);
  return (
    <div className="request-detail-phases">
      <div
        className="request-detail-phases-bar"
        role="img"
        aria-label={`总耗时 ${displayMs(total)}：等待首字节 ${displayMs(upstreamTtfb)}，上游生成 ${displayMs(Math.max(0, upstreamTotal - upstreamTtfb))}`}
      >
        <Tooltip content={`等待首字节 ${displayMs(upstreamTtfb)}`} delayDuration={0}>
          <span
            className="request-detail-phases-seg is-wait"
            style={{ flex: `0 0 ${pct(upstreamTtfb)}` }}
          />
        </Tooltip>
        <Tooltip
          content={`上游生成 ${displayMs(Math.max(0, upstreamTotal - upstreamTtfb))}`}
          delayDuration={0}
        >
          <span
            className="request-detail-phases-seg is-stream"
            style={{ flex: `0 0 ${pct(Math.max(0, upstreamTotal - upstreamTtfb))}` }}
          />
        </Tooltip>
        {tail > 0 ? (
          <Tooltip content={`回传与收尾 ${displayMs(tail)}`} delayDuration={0}>
            <span
              className="request-detail-phases-seg is-tail"
              style={{ flex: `0 0 ${pct(tail)}` }}
            />
          </Tooltip>
        ) : null}
      </div>
      <ul className="request-detail-phases-legend">
        <li>
          <span className="request-detail-phases-dot is-wait" />
          等待首字节
          <b>{displayMs(upstreamTtfb)}</b>
        </li>
        <li>
          <span className="request-detail-phases-dot is-stream" />
          上游生成
          <b>{displayMs(Math.max(0, upstreamTotal - upstreamTtfb))}</b>
        </li>
        {ttft != null ? (
          <li>
            <span className="request-detail-phases-dot is-ghost" />
            下游首个增量
            <b>{displayMs(ttft)}</b>
          </li>
        ) : null}
        <li>
          <span className="request-detail-phases-dot is-ghost" />
          总计
          <b>{displayMs(total)}</b>
        </li>
      </ul>
    </div>
  );
}

/**
 * Bytes on the wire in both directions. A request and its response are one
 * exchange, so they share a card: what went up, what came back, and what the
 * compression did to each — the three numbers an operator needs to explain a
 * slow or expensive call.
 */
/** One leg of the exchange: the wire size, its encoding, and the size the
 * gateway actually handled when it decoded that leg. */
/**
 * One hop of the exchange. Four hops share the same five facts, so they are
 * drawn as a table rather than as cards: a card per hop spent two thirds of its
 * width on one line, and the row had to grow to its tallest member.
 */
type Leg = {
  label: string;
  bytes: number | null | undefined;
  encoding: string | null | undefined;
  /** Present only when the gateway decoded this leg; null means it never did. */
  decoded: number | null | undefined;
  algorithm?: string | null;
  mode?: string | null;
  level?: string | null;
  rewritten?: boolean | null;
  /** The hop whose size this one is compared against, when one applies. */
  rateFrom?: number | null;
  rateLabel?: string;
};

/**
 * A leg's decoded size is shown only when the gateway actually unpacked it: an
 * identity body is already its own decoded size, and printing both reads as two
 * facts rather than one.
 */
function legDecoded(leg: Leg): number | null {
  if (leg.decoded == null) return null;
  const encoded = leg.encoding != null && leg.encoding !== "identity";
  if (!encoded) return null;
  // A decoded size equal to the wire size means nothing was unpacked on this
  // hop; printing both would state a single fact twice.
  if (leg.bytes != null && leg.decoded === leg.bytes) return null;
  return leg.decoded;
}

/** What compression saved on this hop, to the whole percent, or why it cannot. */
function rateLabel(leg: Leg): { text: string; tone: string } | null {
  const from = leg.rateFrom;
  const to = leg.bytes;
  if (leg.rateLabel == null) return null;
  if (from == null || to == null || from <= 0) {
    return { text: "未记录", tone: "is-unknown" };
  }
  // Measured wire-to-wire on the same body. A rewritten body changes both ends,
  // and the gateway's own record is what an operator can act on, so the result
  // is reported as measured rather than adjusted.
  const saved = Math.round((1 - to / from) * 100);
  if (saved > 0) return { text: `省 ${saved}%`, tone: "is-saved" };
  if (saved < 0) return { text: `多 ${-saved}%`, tone: "is-grown" };
  return { text: "无变化", tone: "is-even" };
}

/** The facts a leg carries beyond its encoding, in one scannable phrase. */
function legDetail(leg: Leg): string {
  const parts: string[] = [];
  // A hop whose algorithm is its encoding says nothing twice.
  if (leg.algorithm && leg.algorithm !== leg.encoding) {
    parts.push(compressionAlgorithmText(leg.algorithm));
  }
  // A mode equal to the encoding says the same thing twice.
  if (leg.mode && leg.mode !== leg.encoding) parts.push(compressionModeText(leg.mode));
  if (leg.level) parts.push(compressionLevelText(leg.level));
  const decoded = legDecoded(leg);
  if (decoded != null) parts.push(`解码后 ${displayBytes(decoded)}`);
  if (leg.rewritten != null) parts.push(requestBodyRewrittenText(leg.rewritten));
  return parts.join(" · ");
}

/**
 * One hop of one direction: where it went, what it cost, how it was encoded.
 * The compression the gateway then applied rides at the right of the hop it
 * acted on, because that is the body it changed.
 */
function LegRow({
  leg,
  rate,
  rateLabel,
}: {
  leg: Leg;
  rate?: { text: string; tone: string } | null;
  /** Names the comparison, because the chip lives on the hop it acted on. */
  rateLabel?: string;
}) {
  const detail = legDetail(leg);
  // An unrecorded encoding contributes nothing here, so the cell below turns the
  // empty phrase into 未记录: `encodingText`'s em dash would read as "not
  // applicable" for a body that was simply never observed.
  const compression = [leg.encoding == null ? null : encodingText(leg.encoding), detail]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="request-detail-leg">
      <span className="request-detail-leg-name">{leg.label}</span>
      <span className="request-detail-leg-size tabular-nums">
        {leg.bytes == null ? <em className="muted">未记录</em> : displayBytes(leg.bytes)}
      </span>
      <span className="request-detail-leg-compression">
        {compression || <em className="muted">未记录</em>}
      </span>
      <span className="request-detail-leg-rate">
        {rate ? (
          <span className={`request-detail-ratio ${rate.tone}`}>
            {rateLabel} {rate.text}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/**
 * Four legs as two cards, one per direction. The compression a hop applied sits
 * on the step between its two legs, which is where it happens: the gateway
 * receives one body and sends another. Cards rather than a flat table because
 * the two directions are the pair being compared, and the tint is what makes
 * that pair readable at a glance.
 */
function TransferCard({ row }: { row: RequestDetail }) {
  const requestDown: Leg = {
    label: "客户端 → 网关",
    bytes: row.request_bytes_downstream ?? row.request_bytes,
    encoding: row.request_content_encoding_downstream,
    decoded: row.request_bytes_decoded,
  };
  const requestUp: Leg = {
    label: "网关 → 上游",
    bytes: row.request_bytes_upstream,
    encoding: row.request_content_encoding_upstream,
    decoded: null,
    algorithm: row.request_compression_algorithm,
    mode: row.request_compression_mode,
    level: row.request_compression_level,
    rewritten: row.request_body_rewritten,
    rateFrom: requestDown.bytes,
    rateLabel: "网关压缩",
  };
  const responseUp: Leg = {
    label: "上游 → 网关",
    bytes: row.response_bytes_upstream,
    encoding: row.response_content_encoding_upstream,
    decoded: row.response_bytes_decoded,
  };
  const responseDown: Leg = {
    label: "网关 → 客户端",
    bytes: row.response_bytes_downstream ?? row.response_bytes,
    encoding: row.response_content_encoding_downstream,
    decoded: null,
    mode: row.response_compression_mode,
    rateFrom: responseUp.bytes,
    rateLabel: "网关压缩",
  };
  const cards: { key: string; label: string; from: Leg; to: Leg }[] = [
    { key: "request", label: "请求", from: requestDown, to: requestUp },
    { key: "response", label: "响应", from: responseUp, to: responseDown },
  ];
  return (
    <div className="request-detail-transfer">
      {cards.map(({ key, label, from, to }) => (
        <section className="request-detail-transfer-dir" data-dir={key} key={key}>
          <h4 className="request-detail-transfer-title">{label}</h4>
          <LegRow leg={from} rate={rateLabel(to)} rateLabel={to.rateLabel} />
          <LegRow leg={to} />
        </section>
      ))}
    </div>
  );
}

function DetailBody({ row, rollup }: { row: RequestDetail; rollup: boolean }) {
  if (rollup) {
    return (
      <div className="request-detail-body">
        <Section title="小时汇总桶">
          <dl className="request-detail-facts">
            {compactRows(row).map(([label, content]) => (
              <Fact key={label} label={label}>
                {content}
              </Fact>
            ))}
          </dl>
        </Section>
      </div>
    );
  }
  const failed = row.outcome !== "success";
  const requestBytes = displayBytes(row.request_bytes_downstream ?? row.request_bytes);
  const responseBytes = displayBytes(row.response_bytes_downstream ?? row.response_bytes);
  // Each cost part is rounded to the microdollar on its own, so their sum can sit
  // a few microdollars away from the stored total. Scaling the bar by the parts'
  // own sum keeps the legend at 100% instead of letting it read 100.0% twice.
  const money = costSlices(row);
  const moneyTotal = money.reduce((sum, slice) => sum + slice.tokens, 0);
  return (
    <>
      <ConclusionStrip row={row} />
      {row.trace_source === "closed" ? (
        <section className="request-detail-trace" aria-label="路由轨迹">
          <p className="muted">路由轨迹已关闭；本请求只显示终态事实。</p>
          {failed ? <FailureChain row={row} /> : null}
        </section>
      ) : (row.attempts?.length ?? 0) > 0 || row.route_trace ? (
        <section className="request-detail-trace" aria-label="路由轨迹">
          <RouteTraceList
            traces={[traceFromDetail(row)]}
            compact
            terminalContent={failed ? <FailureChain row={row} /> : null}
          />
          {failed && !row.attempts?.length ? <FailureChain row={row} /> : null}
        </section>
      ) : row.trace_source === "missing" ? (
        <section className="request-detail-trace" aria-label="路由轨迹">
          <p className="muted">路由轨迹未记录。</p>
          {failed ? <FailureChain row={row} /> : null}
        </section>
      ) : failed ? (
        <FailureChain row={row} />
      ) : null}
      <dl className="request-detail-readout">
        <Metric label="总耗时" hue="--series-4" primary>
          {displayMs(row.duration_ms)}
        </Metric>
        <Metric label="总 Token" hue="--series-2" primary>
          {displayTokens(row.total_tokens)}
        </Metric>
        <Metric label="费用" hue="--series-3" primary>
          {displayUSD(row.cost_usd)}
        </Metric>
        <Metric label="请求体" hue="--series-1">
          {requestBytes}
        </Metric>
        <Metric label="响应体" hue="--series-1">
          {responseBytes}
        </Metric>
        <Metric label="尝试" hue="--series-5">
          {displayNumber(row.attempt_count)}
        </Metric>
        <Metric label="缓存命中率" hue="--series-2">
          {cacheHitLabel(row.input_tokens, row.cached_input_tokens)}
        </Metric>
        <Metric label="输出速率" hue="--series-4">
          {throughputLabel(row.output_tokens, row.duration_ms)}
        </Metric>
      </dl>
      <div className="request-detail-flow">
        <TimePhases row={row} />
        <Section title="请求与响应" className="request-detail-transfer-section">
          <TransferCard row={row} />
        </Section>
      </div>
      <div className="request-detail-body">
        <Section title="请求与路由">
          <dl className="request-detail-facts is-split">
            <Fact label="端点">
              <code>{value(row.endpoint)}</code>
            </Fact>
            <Fact label="事件">
              <code>{value(row.event_id)}</code>
            </Fact>
            <Fact label="请求模式">
              {row.stream == null ? "—" : row.stream ? "流式" : "非流式"}
            </Fact>
            <Fact label="出站方式">{egressLabel(row)}</Fact>
            <Fact label="下游 Key">
              {archivedValue(
                value(row.downstream_key_name ?? row.downstream_key_id),
                row.downstream_key_archived,
              )}
            </Fact>
            <Fact label="来源">{row.source}</Fact>
            <Fact label="请求数">{requestCountLabel(row)}</Fact>
            <Fact label="TTFT（请求级）">{displayMs(row.ttft_ms)}</Fact>
            {row.reasoning_effort ? <Fact label="思考等级">{row.reasoning_effort}</Fact> : null}
          </dl>
        </Section>
        <Section title="上游与会话亲和">
          <dl className="request-detail-facts is-split">
            <Fact label="请求模型">{row.requested_model}</Fact>
            <Fact label="解析后模型">{row.resolved_model}</Fact>
            <Fact label="上游模型">{row.upstream_model}</Fact>
            <Fact label="上游">
              {archivedValue(
                row.upstream_name ?? <code>{value(row.upstream_id)}</code>,
                row.upstream_archived,
              )}
            </Fact>
            {row.upstream_name ? (
              <Fact label="上游标识">
                <code>{value(row.upstream_id)}</code>
              </Fact>
            ) : null}
            {row.affinity_source == null &&
            row.affinity_epoch == null &&
            row.affinity_generation == null &&
            row.affinity_upstream_id == null ? (
              // REQ-RD-010: an empty group is one line, not a column of dashes.
              <Fact label="会话亲和">{NOT_RECORDED}</Fact>
            ) : (
              <>
                <Fact label="亲和来源">{row.affinity_source}</Fact>
                <Fact label="纪元">{displayNumber(row.affinity_epoch)}</Fact>
                <Fact label="Generation">{displayNumber(row.affinity_generation)}</Fact>
                <Fact label="绑定目标">
                  <code>{value(row.affinity_upstream_id)}</code>
                </Fact>
              </>
            )}
          </dl>
        </Section>
        <Section title="用量与费用" className="request-detail-usage">
          <div className="request-detail-proportion-pair">
            <div>
              <p className="request-detail-proportion-caption">Token 呢</p>
              <Proportion
                slices={tokenSlices(row)}
                total={row.total_tokens ?? 0}
                format={displayTokens}
                ariaLabel={`Token 构成：${tokenSlices(row)
                  .map((slice) => `${slice.label} ${displayTokens(slice.tokens)}`)
                  .join("，")}`}
              />
            </div>
            {money.length > 0 ? (
              <div>
                <p className="request-detail-proportion-caption">钱呢</p>
                <Proportion
                  slices={money}
                  total={moneyTotal}
                  format={displayUSD}
                  ariaLabel={`成本构成：${money
                    .map((slice) => `${slice.label} ${displayUSD(slice.tokens)}`)
                    .join("，")}`}
                />
              </div>
            ) : null}
          </div>
          <dl className="request-detail-facts request-detail-facts-inline">
            <Fact label="缓存节省">
              <b>{cacheSavingLabel(row)}</b>
            </Fact>
          </dl>
        </Section>
      </div>
    </>
  );
}

export function RequestDrawer({
  id,
  onClose,
  onRestoreFocus,
  title = "请求详情",
  fallback,
  requestLink = false,
}: {
  id: string;
  onClose: () => void;
  onRestoreFocus: () => void;
  title?: string;
  /** Live rows already carry the metadata they streamed; render those when the
   * detail endpoint is unavailable instead of showing a spinner forever. */
  fallback?: RequestDetail;
  /** Live entry: deep-link to the request page for the same request. */
  requestLink?: boolean;
}) {
  const detail = useQuery({
    queryKey: queryKeys.request(id),
    queryFn: ({ signal }) => requestsApi.detail(id, signal),
    retry: false,
    staleTime: 5_000,
  });
  const row = detail.data ?? fallback;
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
          className="request-detail-drawer"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onRestoreFocus();
          }}
        >
          <div className="request-detail-head">
            <div className="request-detail-heading">
              <Dialog.Title className="request-detail-title">{title}</Dialog.Title>
              <Dialog.Description className="request-detail-id">{id}</Dialog.Description>
              {row && rollup ? (
                <p className="request-detail-badge">
                  <StatusBadge tone="neutral">小时汇总桶</StatusBadge>
                  代表 {displayNumber(row.request_count)} 个请求
                </p>
              ) : null}
            </div>
            <Dialog.Close asChild>
              <CloseButton />
            </Dialog.Close>
          </div>
          <div className="request-detail-content">
            {!row && detail.isPending ? (
              <Spinner label="正在加载请求详情" />
            ) : !row && detail.isError ? (
              <ErrorState message={detail.error.message} onRetry={() => void detail.refetch()} />
            ) : row ? (
              <>
                {detail.isError ? (
                  <p className="muted request-detail-stale">
                    详情接口不可用，以下为实时行已有字段。
                  </p>
                ) : null}
                <DetailBody row={row} rollup={rollup} />
                {requestLink && row.request_id ? (
                  <p className="muted request-detail-link">
                    <Link to={`/requests?request=${encodeURIComponent(row.request_id)}`}>
                      在“请求”页查看
                    </Link>
                  </p>
                ) : null}
              </>
            ) : null}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
