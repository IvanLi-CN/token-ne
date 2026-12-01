export const metrics = {
  requests: "请求量",
  total_tokens: "Token 用量",
  cost_usd: "费用",
} as const;
export type Metric = keyof typeof metrics;
export const metricKeys = Object.keys(metrics) as Metric[];
/** Fixed data hue per metric; the same role is used on every page. */
export const metricColor: Record<Metric, string> = {
  requests: "var(--series-1, var(--primary))",
  total_tokens: "var(--series-2, var(--primary))",
  cost_usd: "var(--series-3, var(--accent))",
};
