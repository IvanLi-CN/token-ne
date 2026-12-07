import type { CompressionFacts } from "../../features/requests/api";
import {
  defaultRequestCompressionAlgorithm,
  defaultRequestCompressionLevel,
  type RequestCompressionAlgorithm,
} from "../../lib/compression";
import type { DemoState } from "./state-types";

/**
 * Every fixture identifier carries this prefix so the production bundle can be
 * grepped for demo data (REQ-DEMO-009). The `?demo=` value stays unprefixed.
 */
export const fixturePrefix = "demo-scene";

export function fixtureId(kind: string, index?: number): string {
  return `${fixturePrefix}-${kind}${index === undefined ? "" : `-${index + 1}`}`;
}

export function iso(at: number): string {
  return new Date(at).toISOString();
}

export function nextFixtureId(state: DemoState, kind: string): string {
  state.nextFixtureSequence += 1;
  return `${fixturePrefix}-${kind}-${state.nextFixtureSequence}`;
}

/**
 * The upstream catalogue the fixtures quote. Request rows and live records carry
 * the display name beside the id, so the record tables never render a raw
 * upstream UUID (REQ-RTC-007); the archived row keeps its name and is flagged.
 * `algorithm` is the request compression the upstream enables, which is also
 * what its transport facts are derived from.
 */
export const upstreamCatalogue = [
  { id: fixtureId("upstream", 0), name: "Atlas 演示上游", archived: false, algorithm: "gzip" },
  { id: fixtureId("upstream", 1), name: "Orion 备用上游", archived: false, algorithm: null },
  { id: fixtureId("upstream", 2), name: "Lyra 演示上游", archived: false, algorithm: null },
  { id: fixtureId("upstream", 90), name: "Aurora 归档上游", archived: true, algorithm: null },
] as const satisfies ReadonlyArray<{
  id: string;
  name: string;
  archived: boolean;
  algorithm: RequestCompressionAlgorithm | null;
}>;

export const [atlasUpstream, orionUpstream, lyraUpstream, auroraUpstream] = upstreamCatalogue;

/**
 * Token dimensions for a row whose total is known. `input_tokens` is inclusive
 * (ADR 0019): cached and written tokens are its details and reasoning sits
 * inside output. Input and output complement the total from the same shape the
 * window aggregate derives, so a window equals the sum of its rows.
 */
export function tokenDimensions(total: number, index: number) {
  const input = Math.round(total * 0.6);
  const output = total - input;
  return {
    input,
    cached: Math.round(input * 0.5),
    cacheWrite: index % 5 === 0 ? Math.round(input * 0.3) : 0,
    output,
    reasoning: index % 3 === 0 ? Math.round(output * 0.25) : 0,
  };
}

/** A row's transport facts with every key present; null means the core never observed it. */
export type TransportFacts = Required<CompressionFacts>;

/** 导入历史与一期 core 没有传输观察：整组是 null，记录表与抽屉都渲染 `—`。 */
export const noTransport: TransportFacts = {
  request_bytes_downstream: null,
  request_bytes_decoded: null,
  request_bytes_upstream: null,
  request_content_encoding_downstream: null,
  request_content_encoding_upstream: null,
  request_compression_algorithm: null,
  request_compression_mode: null,
  request_compression_level: null,
  request_body_rewritten: null,
  response_bytes_upstream: null,
  response_bytes_decoded: null,
  response_bytes_downstream: null,
  response_content_encoding_upstream: null,
  response_content_encoding_downstream: null,
  response_compression_mode: null,
};

/** 只有真正的编码算法才是 content-encoding；`follow` 跟随下游，明文时无编码。 */
const requestEncodings: Partial<Record<RequestCompressionAlgorithm, string>> = {
  gzip: "gzip",
  deflate: "deflate",
  zstd: "zstd",
};

/**
 * 终态尝试的传输事实。上游不压缩（或跟随下游的明文请求）时线上字节与解码后字节
 * 相等，压缩比是 100%；gzip 一族则线上字节小于解码后的字节，两侧编码一致。
 */
export function transportFacts(
  request: number,
  response: number,
  algorithm: RequestCompressionAlgorithm | null,
): TransportFacts {
  const encoding = algorithm ? requestEncodings[algorithm] : undefined;
  const effective = algorithm ?? defaultRequestCompressionAlgorithm;
  if (!encoding) {
    return {
      request_bytes_downstream: request,
      request_bytes_decoded: request,
      request_bytes_upstream: request,
      request_content_encoding_downstream: null,
      request_content_encoding_upstream: null,
      request_compression_algorithm: effective,
      request_compression_mode: "identity",
      request_compression_level: null,
      request_body_rewritten: false,
      response_bytes_upstream: response,
      response_bytes_decoded: response,
      response_bytes_downstream: response,
      response_content_encoding_upstream: null,
      response_content_encoding_downstream: null,
      response_compression_mode: "identity",
    };
  }
  return {
    // 客户端与上游用同一个编码：线上是压过的字节，解码后是原始体积。
    request_bytes_downstream: request,
    request_bytes_decoded: request * 3,
    request_bytes_upstream: request,
    request_content_encoding_downstream: encoding,
    request_content_encoding_upstream: encoding,
    request_compression_algorithm: effective,
    request_compression_mode: "passthrough",
    request_compression_level: defaultRequestCompressionLevel,
    request_body_rewritten: false,
    response_bytes_upstream: response,
    response_bytes_decoded: Math.round(response * 2.4),
    response_bytes_downstream: response,
    response_content_encoding_upstream: encoding,
    response_content_encoding_downstream: encoding,
    response_compression_mode: "passthrough",
  };
}

/** 从一行（列表行、实时行、详情行同形）读出传输事实，未上报的字段归为 null。 */
export function transportOf(row: CompressionFacts): TransportFacts {
  return {
    request_bytes_downstream: row.request_bytes_downstream ?? null,
    request_bytes_decoded: row.request_bytes_decoded ?? null,
    request_bytes_upstream: row.request_bytes_upstream ?? null,
    request_content_encoding_downstream: row.request_content_encoding_downstream ?? null,
    request_content_encoding_upstream: row.request_content_encoding_upstream ?? null,
    request_compression_algorithm: row.request_compression_algorithm ?? null,
    request_compression_mode: row.request_compression_mode ?? null,
    request_compression_level: row.request_compression_level ?? null,
    request_body_rewritten: row.request_body_rewritten ?? null,
    response_bytes_upstream: row.response_bytes_upstream ?? null,
    response_bytes_decoded: row.response_bytes_decoded ?? null,
    response_bytes_downstream: row.response_bytes_downstream ?? null,
    response_content_encoding_upstream: row.response_content_encoding_upstream ?? null,
    response_content_encoding_downstream: row.response_content_encoding_downstream ?? null,
    response_compression_mode: row.response_compression_mode ?? null,
  };
}
