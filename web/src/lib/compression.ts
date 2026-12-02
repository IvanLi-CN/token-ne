// HTTP 压缩契约的共享枚举与展示文案。控制面用同一份字段名承载全局默认、
// 上游覆盖与用量事实，界面不应各自复制一份字符串集合。

export const requestCompressionAlgorithms = [
  "follow",
  "identity",
  "gzip",
  "deflate",
  "zstd",
] as const;
export type RequestCompressionAlgorithm = (typeof requestCompressionAlgorithms)[number];

export const requestCompressionLevels = ["fast", "balanced", "best"] as const;
export type RequestCompressionLevel = (typeof requestCompressionLevels)[number];

/** 数据面全局默认值；上游未覆盖时继承这两个值。 */
export const defaultRequestCompressionAlgorithm: RequestCompressionAlgorithm = "identity";
export const defaultRequestCompressionLevel: RequestCompressionLevel = "balanced";

export const requestCompressionAlgorithmLabels: Record<RequestCompressionAlgorithm, string> = {
  follow: "follow · 跟随下游",
  identity: "identity · 不压缩",
  gzip: "gzip",
  deflate: "deflate",
  zstd: "zstd",
};

export const requestCompressionLevelLabels: Record<RequestCompressionLevel, string> = {
  fast: "fast · 快",
  balanced: "balanced · 均衡",
  best: "best · 最优",
};

const compressionModeLabels: Record<string, string> = {
  identity: "identity · 未压缩",
  passthrough: "passthrough · 原样透传",
  recompressed: "recompressed · 重压缩",
  decoded: "decoded · 已解码",
};

function isAlgorithm(value: unknown): value is RequestCompressionAlgorithm {
  return (
    typeof value === "string" && (requestCompressionAlgorithms as readonly string[]).includes(value)
  );
}

function isLevel(value: unknown): value is RequestCompressionLevel {
  return (
    typeof value === "string" && (requestCompressionLevels as readonly string[]).includes(value)
  );
}

/** JSON 里的可空覆盖值；未知值视作缺失，由服务端校验兜底。 */
export function requestCompressionAlgorithmOf(value: unknown): RequestCompressionAlgorithm | null {
  return isAlgorithm(value) ? value : null;
}

export function requestCompressionLevelOf(value: unknown): RequestCompressionLevel | null {
  return isLevel(value) ? value : null;
}

export interface RequestCompressionDefaults {
  default_request_compression_algorithm?: RequestCompressionAlgorithm | null;
  default_request_compression_level?: RequestCompressionLevel | null;
}

export interface RequestCompressionOverride {
  request_compression_algorithm?: RequestCompressionAlgorithm | null;
  request_compression_level?: RequestCompressionLevel | null;
}

export interface EffectiveRequestCompression {
  algorithm: RequestCompressionAlgorithm;
  level: RequestCompressionLevel;
  algorithmInherited: boolean;
  levelInherited: boolean;
}

/**
 * 上游覆盖优先、否则全局默认。与 core 快照的解析规则一致；core 只消费
 * 解析结果，因此这里是界面上展示“有效策略”的唯一来源。
 */
export function effectiveRequestCompression(
  override: RequestCompressionOverride | null | undefined,
  defaults: RequestCompressionDefaults | null | undefined,
): EffectiveRequestCompression {
  const algorithm = requestCompressionAlgorithmOf(override?.request_compression_algorithm);
  const level = requestCompressionLevelOf(override?.request_compression_level);
  return {
    algorithm:
      algorithm ??
      requestCompressionAlgorithmOf(defaults?.default_request_compression_algorithm) ??
      defaultRequestCompressionAlgorithm,
    level:
      level ??
      requestCompressionLevelOf(defaults?.default_request_compression_level) ??
      defaultRequestCompressionLevel,
    algorithmInherited: algorithm === null,
    levelInherited: level === null,
  };
}

export function compressionAlgorithmText(value: string | null | undefined): string {
  if (!value) return "—";
  return requestCompressionAlgorithmLabels[value as RequestCompressionAlgorithm] ?? value;
}

export function compressionLevelText(value: string | null | undefined): string {
  if (!value) return "—";
  return requestCompressionLevelLabels[value as RequestCompressionLevel] ?? value;
}

export function compressionModeText(value: string | null | undefined): string {
  if (!value) return "—";
  return compressionModeLabels[value] ?? value;
}

export function requestBodyRewrittenText(value: boolean | null | undefined): string {
  if (value == null) return "—";
  return value ? "已改写" : "未改写";
}

export function encodingText(value: string | null | undefined): string {
  return value || "—";
}
