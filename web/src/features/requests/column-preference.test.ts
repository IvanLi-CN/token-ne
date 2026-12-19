// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  COLUMN_PREFERENCE_KEY,
  clearColumnPreference,
  defaultColumnPreference,
  normalizeColumnPreference,
  readColumnPreference,
  useColumnPreference,
  visibleKeys,
  writeColumnPreference,
} from "./column-preference";
import {
  cacheRateLabel,
  fixedRecordColumns,
  recordColumns,
  recordColumnsForTable,
  resolveRecordColumns,
} from "./record-columns";

const noAction = () => null;
const headersOf = (
  table: "requests" | "live.records",
  preference = defaultColumnPreference(table),
) => resolveRecordColumns(table, preference, noAction).map((column) => column.header);

afterEach(() => {
  localStorage.clear();
});

describe("列注册表", () => {
  it("两张表的默认表头与引入列偏好之前逐列一致", () => {
    expect(headersOf("requests")).toEqual([
      "时间",
      "模型",
      "上游",
      "状态",
      "出站",
      "请求数",
      "尝试",
      "TTFT",
      "总耗时",
      "Token",
      "费用",
      "详情",
    ]);
    expect(headersOf("live.records")).toEqual([
      "时间",
      "模型",
      "解析后",
      "上游",
      "状态",
      "下游 Key",
      "来源",
      "尝试",
      "TTFT",
      "总耗时",
      "Token",
      "费用",
      "详情",
    ]);
  });

  it("每个 key 唯一，且只有动作列没有渲染器", () => {
    const keys = recordColumns.map((spec) => spec.key);
    expect(new Set(keys).size).toBe(keys.length);
    const withoutCell = recordColumns.filter((spec) => !spec.cell).map((spec) => spec.key);
    expect(withoutCell).toEqual(["detail"]);
  });

  it("注册表按契约声明全部列", () => {
    expect(recordColumns.map((spec) => spec.key)).toEqual([
      "time",
      "model",
      "resolved",
      "upstream",
      "upstream_model",
      "status",
      "key",
      "source",
      "egress",
      "requests",
      "attempts",
      "ttft",
      "duration",
      "output_speed",
      "tokens",
      "cache_rate",
      "input_tokens",
      "cached_input_tokens",
      "cache_write_tokens",
      "output_tokens",
      "reasoning_tokens",
      "cost",
      "req_bytes_downstream",
      "req_bytes_upstream",
      "resp_bytes_downstream",
      "resp_bytes_upstream",
      "req_compression_ratio",
      "resp_compression_ratio",
      "error_class",
      "error_code",
      "endpoint",
      "stream",
      "affinity_source",
      "affinity_bound_upstream",
      "affinity_epoch",
      "request_id",
      "prompt_cache_key",
      "detail",
    ]);
  });

  it("请求数只出现在请求记录，详情永远固定在最后", () => {
    expect(headersOf("live.records")).not.toContain("请求数");
    expect(recordColumnsForTable("live.records").map((spec) => spec.key)).not.toContain("requests");
    const columns = resolveRecordColumns(
      "live.records",
      defaultColumnPreference("live.records"),
      noAction,
    );
    expect(columns[columns.length - 1].key).toBe("detail");
  });

  it("隐藏列既不渲染表头也不渲染单元格", () => {
    const preference = {
      order: defaultColumnPreference("requests").order,
      hidden: ["attempts", "cost"],
    };
    const columns = resolveRecordColumns("requests", preference, noAction);
    expect(columns.map((column) => column.key)).not.toContain("attempts");
    expect(columns.map((column) => column.key)).not.toContain("cost");
    expect(columns.map((column) => column.header)).toContain("TTFT");
  });

  it("顺序按偏好生效，固定列与不可隐藏列不受偏好影响", () => {
    const base = defaultColumnPreference("requests");
    const preference = normalizeColumnPreference("requests", {
      order: ["cost", ...base.order],
      hidden: ["detail", "time"],
    });
    const columns = resolveRecordColumns("requests", preference, noAction);
    expect(columns[0].key).toBe("cost");
    expect(columns.map((column) => column.key)).toContain("time");
    expect(columns[columns.length - 1].key).toBe("detail");
    expect(preference.hidden).not.toContain("time");
    expect(preference.hidden).not.toContain("detail");
  });

  it("固定列集不读取偏好", () => {
    const defaults = defaultColumnPreference("requests");
    writeColumnPreference("requests", { order: defaults.order, hidden: ["model"] });
    const columns = fixedRecordColumns("requests", ["time", "model", "upstream", "status"]);
    expect(columns.map((column) => column.key)).toEqual(["time", "model", "upstream", "status"]);
  });

  it("行内缓存命中率在任一侧未知或输入为 0 时显示 —", () => {
    expect(cacheRateLabel({ input_tokens: null, cached_input_tokens: 10 })).toBe("—");
    expect(cacheRateLabel({ input_tokens: 100, cached_input_tokens: null })).toBe("—");
    expect(cacheRateLabel({ input_tokens: 0, cached_input_tokens: 0 })).toBe("—");
    expect(cacheRateLabel({ input_tokens: 100, cached_input_tokens: 25 })).toBe("25.0%");
  });
});

describe("列偏好持久化", () => {
  it("只写在 token-ne 前缀的固定键下，并能读回", () => {
    expect(COLUMN_PREFERENCE_KEY).toBe("token-ne.table-columns.v1");
    const preference = { order: defaultColumnPreference("requests").order, hidden: ["ttft"] };
    writeColumnPreference("requests", preference);
    expect(localStorage.getItem("token-ne.table-columns.v1")).toContain('"ttft"');
    expect(readColumnPreference("requests")).toEqual(preference);
  });

  it("丢弃未知、重复与不可用的 key，并补齐缺失的列", () => {
    localStorage.setItem(
      COLUMN_PREFERENCE_KEY,
      JSON.stringify({
        requests: { order: ["cost", "cost", "ghost", "attempts"], hidden: ["ghost", "requests"] },
      }),
    );
    const preference = readColumnPreference("requests");
    const defaults = defaultColumnPreference("requests");
    expect(preference.order.slice(0, 2)).toEqual(["cost", "attempts"]);
    expect(preference.order).toHaveLength(defaults.order.length);
    expect(preference.order).not.toContain("ghost");
    expect(preference.hidden).not.toContain("ghost");
    // 旧偏好里缺的列沿用它们的默认可见性：默认隐藏的补进 hidden。
    expect(preference.hidden).toEqual(["requests", ...defaults.hidden]);

    // 只存了 hidden、没有 order 的分区同样按默认可见性补齐，而不是把隐藏列全放出来。
    localStorage.setItem(COLUMN_PREFERENCE_KEY, JSON.stringify({ requests: { hidden: ["cost"] } }));
    const hiddenOnly = readColumnPreference("requests");
    expect(hiddenOnly.order).toHaveLength(defaults.order.length);
    expect(hiddenOnly.hidden).toEqual(["cost", ...defaults.hidden]);
    expect(hiddenOnly.hidden).not.toContain("attempts");

    // 别的表才有的 key 在本表不可用:即使出现在偏好里也要丢掉。
    localStorage.setItem(
      COLUMN_PREFERENCE_KEY,
      JSON.stringify({ "live.records": { order: ["requests", "time"], hidden: ["requests"] } }),
    );
    const livePreference = readColumnPreference("live.records");
    expect(livePreference.order).not.toContain("requests");
    expect(livePreference.hidden).not.toContain("requests");
  });

  it("reorder 把列移到目标位置并写回存储", () => {
    const { result } = renderHook(() => useColumnPreference("requests"));

    act(() => result.current.reorder("time", "model"));
    expect(result.current.preference.order.slice(0, 2)).toEqual(["model", "time"]);

    act(() => result.current.reorder("attempts", "model"));
    expect(result.current.preference.order.slice(0, 2)).toEqual(["attempts", "model"]);

    expect(readColumnPreference("requests").order).toEqual(result.current.preference.order);
  });

  it("损坏或陌生的取值回落默认", () => {
    localStorage.setItem(COLUMN_PREFERENCE_KEY, "not json");
    expect(readColumnPreference("live.records")).toEqual(defaultColumnPreference("live.records"));
    localStorage.setItem(COLUMN_PREFERENCE_KEY, JSON.stringify({ "live.records": 42 }));
    expect(readColumnPreference("live.records")).toEqual(defaultColumnPreference("live.records"));
  });

  it("不会裁掉最后一个可见数据列", () => {
    const order = defaultColumnPreference("requests").order;
    const preference = normalizeColumnPreference("requests", { order, hidden: order });
    expect(visibleKeys(preference)).toHaveLength(1);
  });

  it("恢复默认只清空当前表，其他表的偏好保留", () => {
    writeColumnPreference("requests", {
      order: defaultColumnPreference("requests").order,
      hidden: ["ttft"],
    });
    writeColumnPreference("live.records", {
      order: defaultColumnPreference("live.records").order,
      hidden: ["source"],
    });
    clearColumnPreference("requests");
    expect(readColumnPreference("requests")).toEqual(defaultColumnPreference("requests"));
    expect(readColumnPreference("live.records").hidden).toEqual(["source"]);
  });

  it("存储不可用时表格仍然拿到默认列", () => {
    const original = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("storage disabled");
      },
    });
    try {
      expect(readColumnPreference("requests")).toEqual(defaultColumnPreference("requests"));
      expect(() =>
        writeColumnPreference("requests", defaultColumnPreference("requests")),
      ).not.toThrow();
    } finally {
      if (original) Object.defineProperty(window, "localStorage", original);
    }
  });
});
