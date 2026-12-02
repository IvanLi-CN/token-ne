import {
  compressionAlgorithmText,
  compressionLevelText,
  compressionModeText,
  encodingText,
  requestBodyRewrittenText,
} from "../../lib/compression";
import { displayNumber } from "../overview/usage";

/**
 * 终态尝试的 HTTP 压缩事实。字段在导入历史或未声明 `http_compression` 的
 * core 上缺失并以 null 存储，界面不得补零。
 */
export interface CompressionFacts {
  request_bytes_downstream?: number | null;
  request_bytes_decoded?: number | null;
  request_bytes_upstream?: number | null;
  request_content_encoding_downstream?: string | null;
  request_content_encoding_upstream?: string | null;
  request_compression_algorithm?: string | null;
  request_compression_mode?: string | null;
  request_compression_level?: string | null;
  request_body_rewritten?: boolean | null;
  response_bytes_upstream?: number | null;
  response_bytes_decoded?: number | null;
  response_bytes_downstream?: number | null;
  response_content_encoding_upstream?: string | null;
  response_content_encoding_downstream?: string | null;
  response_compression_mode?: string | null;
}

const factKeys = [
  "request_bytes_downstream",
  "request_bytes_decoded",
  "request_bytes_upstream",
  "request_content_encoding_downstream",
  "request_content_encoding_upstream",
  "request_compression_algorithm",
  "request_compression_mode",
  "request_compression_level",
  "request_body_rewritten",
  "response_bytes_upstream",
  "response_bytes_decoded",
  "response_bytes_downstream",
  "response_content_encoding_upstream",
  "response_content_encoding_downstream",
  "response_compression_mode",
] as const satisfies readonly (keyof CompressionFacts)[];

/** 全字段为 null 表示这次记录没有压缩事实（历史导入或旧 core）。 */
export function hasCompressionFacts(row: CompressionFacts): boolean {
  return factKeys.some((key) => row[key] != null);
}

/** 压缩后字节 / 解码后字节；同时给出节省或增大的比例。 */
export function compressionRatioText(
  compressed: number | null | undefined,
  original: number | null | undefined,
): string {
  if (compressed == null || original == null || original <= 0) return "—";
  const ratio = compressed / original;
  const percent = (ratio * 100).toFixed(1);
  if (ratio < 0.9995) {
    return `${percent}% · 节省 ${((1 - ratio) * 100).toFixed(1)}%`;
  }
  if (ratio > 1.0005) {
    return `${percent}% · 增大 ${((ratio - 1) * 100).toFixed(1)}%`;
  }
  return "100.0%";
}

/** 供记录抽屉与实时记录抽屉共用的展示行；顺序为请求侧、响应侧。 */
export function compressionRows(row: CompressionFacts): Array<[string, string]> {
  return [
    ["请求压缩策略", compressionAlgorithmText(row.request_compression_algorithm)],
    ["请求压缩模式", compressionModeText(row.request_compression_mode)],
    ["请求压缩级别", compressionLevelText(row.request_compression_level)],
    ["请求体改写", requestBodyRewrittenText(row.request_body_rewritten)],
    ["下游请求编码", encodingText(row.request_content_encoding_downstream)],
    ["上游请求编码", encodingText(row.request_content_encoding_upstream)],
    ["下游请求字节", displayNumber(row.request_bytes_downstream)],
    ["解码后请求字节", displayNumber(row.request_bytes_decoded)],
    ["上游请求字节", displayNumber(row.request_bytes_upstream)],
    ["请求压缩比", compressionRatioText(row.request_bytes_upstream, row.request_bytes_decoded)],
    ["上游响应编码", encodingText(row.response_content_encoding_upstream)],
    ["下游响应编码", encodingText(row.response_content_encoding_downstream)],
    ["上游响应字节", displayNumber(row.response_bytes_upstream)],
    ["解码后响应字节", displayNumber(row.response_bytes_decoded)],
    ["下游响应字节", displayNumber(row.response_bytes_downstream)],
    ["响应压缩比", compressionRatioText(row.response_bytes_upstream, row.response_bytes_decoded)],
    ["响应压缩模式", compressionModeText(row.response_compression_mode)],
  ];
}
