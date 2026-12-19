import type { ReactNode } from "react";
import type { ColumnSettingsItem } from "../../components/column-settings";
import type { Column } from "../../components/data-table";
import { StatusBadge } from "../../components/primitives";
import { Tooltip } from "../../components/tooltip";
import { UpstreamLabel } from "../live/upstream-label";
import { displayMoney, displayMs, displayNumber, displayTime } from "../overview/usage";
import { OutputSpeed } from "../records/output-speed";
import { formatRate } from "../stats/derive";
import type { RequestSummary } from "./api";
import { egressLabel, RequestStatus, requestCountLabel } from "./presentation";

/**
 * 记录表的唯一列来源：请求记录页与实时记录视图都从这里构造列数组，
 * 同一列 key 只有一个标题和一个渲染器。每列声明自己的可用表，
 * 因为两张表的载荷不同（例如导入用量桶只出现在请求记录）。
 *
 * 声明顺序就是两张表的默认顺序：过滤掉该表不可用与默认隐藏的列之后，
 * 必须逐列等于引入列偏好之前的表头顺序。
 */
export type RecordTableId = "requests" | "live.records";

export type RecordColumnGroup = "identity" | "usage" | "performance" | "transfer" | "diagnostics";

export const recordColumnGroupLabels: Record<RecordColumnGroup, string> = {
  identity: "身份",
  usage: "用量与费用",
  performance: "性能",
  transfer: "传输与压缩",
  diagnostics: "排查",
};

export interface RecordColumnSpec {
  key: string;
  header: string;
  group: RecordColumnGroup;
  /** 载荷携带这一列的表。 */
  tables: readonly RecordTableId[];
  /** 首次访问时可见的表。 */
  defaultVisible: readonly RecordTableId[];
  /** 固定位置、不可隐藏也不可移动的列（当前只有动作列「详情」）。 */
  pinned?: boolean;
  /** 不允许隐藏的列；它仍可移动（时间）。 */
  alwaysVisible?: boolean;
  /** 动作列：单元格由宿主提供，载荷里没有对应字段。 */
  action?: boolean;
  /** 渲染器；少数列的渲染与表有关（实时记录与请求记录的「模型」已分叉）。 */
  cell?: (row: RequestSummary, table: RecordTableId) => ReactNode;
}

const both: readonly RecordTableId[] = ["requests", "live.records"];

const idCell = (value: string | null | undefined) =>
  value ? (
    <Tooltip content={value}>
      <code className="block max-w-40 truncate">{value}</code>
    </Tooltip>
  ) : (
    "—"
  );

export const recordColumns: readonly RecordColumnSpec[] = [
  {
    key: "time",
    header: "时间",
    group: "identity",
    tables: both,
    defaultVisible: both,
    alwaysVisible: true,
    cell: (row) => (
      <time className="tabular-nums" dateTime={row.occurred_at}>
        {displayTime(row.occurred_at)}
      </time>
    ),
  },
  {
    key: "model",
    header: "模型",
    group: "identity",
    tables: both,
    defaultVisible: both,
    // 实时记录同一行还显示「解析后」，所以「模型」保持请求模型的口径；
    // 请求记录默认不显示「解析后」那一列，仍以解析后模型为主、请求模型放在 tooltip 里。
    cell: (row, table) =>
      table === "requests" ? (
        row.requested_model ? (
          <Tooltip content={row.requested_model}>
            <span>{row.resolved_model ?? row.requested_model}</span>
          </Tooltip>
        ) : (
          <span>{row.resolved_model ?? "—"}</span>
        )
      ) : (
        (row.requested_model ?? "—")
      ),
  },
  {
    key: "resolved",
    header: "解析后",
    group: "identity",
    tables: both,
    defaultVisible: ["live.records"],
    cell: (row) => row.resolved_model ?? "—",
  },
  {
    key: "upstream",
    header: "上游",
    group: "identity",
    tables: both,
    defaultVisible: both,
    cell: (row) => (
      <span className="inline-flex min-w-0 items-center gap-2">
        {/* 名称与回退的 ID 都要被截断：UUID 比名称长得多。 */}
        <span className="block max-w-40 truncate">
          <UpstreamLabel id={row.upstream_id} name={row.upstream_name} />
        </span>
        {row.upstream_archived && <StatusBadge tone="neutral">已归档</StatusBadge>}
      </span>
    ),
  },
  {
    key: "upstream_model",
    header: "上游模型",
    group: "identity",
    tables: both,
    defaultVisible: [],
    cell: (row) => row.upstream_model ?? "—",
  },
  {
    key: "status",
    header: "状态",
    group: "identity",
    tables: both,
    defaultVisible: both,
    cell: (row) => <RequestStatus row={row} />,
  },
  {
    key: "key",
    header: "下游 Key",
    group: "identity",
    tables: both,
    defaultVisible: ["live.records"],
    cell: (row) => {
      const keyLabel = row.downstream_key_name ?? row.downstream_key_id;
      return (
        <span className="inline-flex min-w-0 items-center gap-2">
          {keyLabel ? (
            <Tooltip content={keyLabel}>
              <span className="block max-w-40 truncate">{keyLabel}</span>
            </Tooltip>
          ) : (
            <span className="block max-w-40 truncate">—</span>
          )}
          {row.downstream_key_archived && <StatusBadge tone="neutral">已归档</StatusBadge>}
        </span>
      );
    },
  },
  {
    key: "source",
    header: "来源",
    group: "diagnostics",
    tables: both,
    defaultVisible: ["live.records"],
    cell: (row) => row.source ?? "—",
  },
  {
    key: "egress",
    header: "出站",
    group: "diagnostics",
    tables: both,
    defaultVisible: ["requests"],
    cell: (row) => egressLabel(row),
  },
  {
    key: "requests",
    header: "请求数",
    group: "usage",
    tables: ["requests"],
    defaultVisible: ["requests"],
    cell: (row) => requestCountLabel(row),
  },
  {
    key: "attempts",
    header: "尝试",
    group: "performance",
    tables: both,
    defaultVisible: both,
    cell: (row) => displayNumber(row.attempt_count),
  },
  {
    key: "ttft",
    header: "TTFT",
    group: "performance",
    tables: both,
    defaultVisible: both,
    cell: (row) => displayMs(row.ttft_ms),
  },
  {
    key: "duration",
    header: "总耗时",
    group: "performance",
    tables: both,
    defaultVisible: both,
    cell: (row) => displayMs(row.duration_ms),
  },
  {
    key: "output_speed",
    header: "输出速度",
    group: "performance",
    tables: both,
    defaultVisible: [],
    cell: (row) => (
      <OutputSpeed
        outputTokens={row.output_tokens}
        durationMs={row.duration_ms}
        ttftMs={row.ttft_ms}
      />
    ),
  },
  {
    key: "tokens",
    header: "Token",
    group: "usage",
    tables: both,
    defaultVisible: both,
    cell: (row) => displayNumber(row.total_tokens),
  },
  {
    key: "cache_rate",
    header: "缓存命中率",
    group: "usage",
    tables: both,
    defaultVisible: [],
    cell: (row) => cacheRateLabel(row),
  },
  {
    key: "input_tokens",
    header: "输入 Token",
    group: "usage",
    tables: both,
    defaultVisible: [],
    cell: (row) => displayNumber(row.input_tokens),
  },
  {
    key: "cached_input_tokens",
    header: "缓存输入 Token",
    group: "usage",
    tables: both,
    defaultVisible: [],
    cell: (row) => displayNumber(row.cached_input_tokens),
  },
  {
    key: "cache_write_tokens",
    header: "缓存写入 Token",
    group: "usage",
    tables: both,
    defaultVisible: [],
    cell: (row) => displayNumber(row.cache_write_tokens),
  },
  {
    key: "output_tokens",
    header: "输出 Token",
    group: "usage",
    tables: both,
    defaultVisible: [],
    cell: (row) => displayNumber(row.output_tokens),
  },
  {
    key: "reasoning_tokens",
    header: "推理 Token",
    group: "usage",
    tables: both,
    defaultVisible: [],
    cell: (row) => displayNumber(row.reasoning_tokens),
  },
  {
    key: "cost",
    header: "费用",
    group: "usage",
    tables: both,
    defaultVisible: both,
    cell: (row) => displayMoney(row.cost_usd),
  },
  {
    key: "req_bytes_downstream",
    header: "下游请求体积",
    group: "transfer",
    tables: both,
    defaultVisible: [],
    cell: (row) => displayNumber(row.request_bytes_downstream),
  },
  {
    key: "req_bytes_upstream",
    header: "上游请求体积",
    group: "transfer",
    tables: both,
    defaultVisible: [],
    cell: (row) => displayNumber(row.request_bytes_upstream),
  },
  {
    key: "resp_bytes_downstream",
    header: "下游响应体积",
    group: "transfer",
    tables: both,
    defaultVisible: [],
    cell: (row) => displayNumber(row.response_bytes_downstream),
  },
  {
    key: "resp_bytes_upstream",
    header: "上游响应体积",
    group: "transfer",
    tables: both,
    defaultVisible: [],
    cell: (row) => displayNumber(row.response_bytes_upstream),
  },
  {
    key: "req_compression_ratio",
    header: "请求压缩比",
    group: "transfer",
    tables: both,
    defaultVisible: [],
    cell: (row) => compressionRatioText(row.request_bytes_upstream, row.request_bytes_decoded),
  },
  {
    key: "resp_compression_ratio",
    header: "响应压缩比",
    group: "transfer",
    tables: both,
    defaultVisible: [],
    cell: (row) => compressionRatioText(row.response_bytes_upstream, row.response_bytes_decoded),
  },
  {
    key: "error_class",
    header: "错误分类",
    group: "diagnostics",
    tables: both,
    defaultVisible: [],
    cell: (row) => row.error_class ?? "—",
  },
  {
    key: "error_code",
    header: "错误码",
    group: "diagnostics",
    tables: both,
    defaultVisible: [],
    cell: (row) => row.error_code ?? "—",
  },
  {
    key: "endpoint",
    header: "Endpoint",
    group: "diagnostics",
    tables: both,
    defaultVisible: [],
    cell: (row) => row.endpoint ?? "—",
  },
  {
    key: "stream",
    header: "流式",
    group: "diagnostics",
    tables: both,
    defaultVisible: [],
    cell: (row) => (row.stream == null ? "—" : row.stream ? "流式" : "非流式"),
  },
  {
    key: "affinity_source",
    header: "亲和来源",
    group: "diagnostics",
    tables: both,
    defaultVisible: [],
    cell: (row) => row.affinity_source ?? "—",
  },
  {
    key: "affinity_bound_upstream",
    header: "亲和首绑目标",
    group: "diagnostics",
    tables: both,
    defaultVisible: [],
    cell: (row) => idCell(row.affinity_upstream_id),
  },
  {
    key: "affinity_epoch",
    header: "亲和代际",
    group: "diagnostics",
    tables: both,
    defaultVisible: [],
    cell: (row) => displayNumber(row.affinity_epoch),
  },
  {
    key: "request_id",
    header: "请求 ID",
    group: "diagnostics",
    tables: both,
    defaultVisible: [],
    cell: (row) => idCell(row.request_id),
  },
  {
    key: "prompt_cache_key",
    header: "缓存键",
    group: "diagnostics",
    tables: both,
    defaultVisible: [],
    cell: (row) => idCell(row.prompt_cache_key),
  },
  {
    key: "detail",
    header: "详情",
    group: "identity",
    tables: both,
    defaultVisible: both,
    pinned: true,
    action: true,
  },
];

/** 线上字节与解码后字节之比；任一侧未知或解码后为 0 时没有可比的比例。 */
export function compressionRatioText(
  compressed: number | null | undefined,
  original: number | null | undefined,
): string {
  if (compressed == null || original == null || original <= 0) return "—";
  const ratio = compressed / original;
  const percent = (ratio * 100).toFixed(1);
  if (ratio < 0.9995) return `${percent}% · 节省 ${((1 - ratio) * 100).toFixed(1)}%`;
  if (ratio > 1.0005) return `${percent}% · 增大 ${((ratio - 1) * 100).toFixed(1)}%`;
  return "100.0%";
}

/** 行内缓存命中率；任一侧未知时不猜 0，与窗口口径同规则。 */
export function cacheRateLabel(row: {
  input_tokens?: number | null;
  cached_input_tokens?: number | null;
}): string {
  if (row.input_tokens == null || row.cached_input_tokens == null || row.input_tokens <= 0)
    return "—";
  return formatRate(row.cached_input_tokens / row.input_tokens);
}

/** 该表可用的列，按注册表声明顺序。 */
export function recordColumnsForTable(table: RecordTableId): RecordColumnSpec[] {
  return recordColumns.filter((spec) => spec.tables.includes(table));
}

/** 该表的可移动列，按偏好的当前顺序；不在偏好里的新列补在末尾。 */
export function orderedRecordColumns(
  table: RecordTableId,
  preference: { order: string[] },
): RecordColumnSpec[] {
  const movable = recordColumnsForTable(table).filter((spec) => !spec.pinned);
  const byKey = new Map(movable.map((spec) => [spec.key, spec]));
  const ordered: RecordColumnSpec[] = [];
  const seen = new Set<string>();
  for (const key of preference.order) {
    const spec = byKey.get(key);
    if (spec && !seen.has(key)) {
      ordered.push(spec);
      seen.add(key);
    }
  }
  for (const spec of movable) {
    if (!seen.has(spec.key)) ordered.push(spec);
  }
  return ordered;
}

/** 列设置面板的行：标题与分组标签取自注册表，顺序与表格一致。 */
export function recordColumnSettingsItems(
  table: RecordTableId,
  preference: { order: string[] },
): ColumnSettingsItem[] {
  return orderedRecordColumns(table, preference).map((spec) => ({
    key: spec.key,
    header: spec.header,
    group: recordColumnGroupLabels[spec.group],
    lockVisible: spec.alwaysVisible,
  }));
}

/** 把注册表的渲染器绑定到具体表：调用方拿到的仍是单行参数的 Column。 */
const bindCell =
  (spec: RecordColumnSpec, table: RecordTableId) =>
  (row: RequestSummary): ReactNode =>
    spec.cell?.(row, table);

export function fixedRecordColumns(
  table: RecordTableId,
  keys: readonly string[],
  action?: (row: RequestSummary) => ReactNode,
): Column<RequestSummary>[] {
  // 固定列集（概览预览等）：不读取列偏好，只借用注册表的渲染器。
  const byKey = new Map(recordColumnsForTable(table).map((spec) => [spec.key, spec]));
  return keys.map((key) => {
    const spec = byKey.get(key);
    if (!spec) throw new Error(`record column ${key} is not available for ${table}`);
    return {
      key,
      header: spec.header,
      cell: (spec.action ? action : bindCell(spec, table)) as (row: RequestSummary) => ReactNode,
    };
  });
}

/**
 * 依据偏好构造列数组：移动列按顺序排列，隐藏列既不渲染也不占位，
 * 固定列（详情）永远排在最后。
 */
export function resolveRecordColumns(
  table: RecordTableId,
  preference: { order: string[]; hidden: string[] },
  action: (row: RequestSummary) => ReactNode,
): Column<RequestSummary>[] {
  const pinned = recordColumnsForTable(table).filter((spec) => spec.pinned);
  const cells: Column<RequestSummary>[] = orderedRecordColumns(table, preference)
    .filter((spec) => !preference.hidden.includes(spec.key))
    .map((spec) => ({
      key: spec.key,
      header: spec.header,
      cell: bindCell(spec, table),
    }));
  for (const spec of pinned) {
    cells.push({ key: spec.key, header: spec.header, cell: action });
  }
  return cells;
}
