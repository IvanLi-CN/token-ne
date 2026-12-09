import { useCallback, useState } from "react";
import { type RecordTableId, recordColumnsForTable } from "./record-columns";

/**
 * 列偏好：可见性与顺序，保存在浏览器 localStorage 的固定键下，按表分区。
 * 顺序是唯一一条线性序列，包含当前隐藏的列，因此再次勾选时回到原位置。
 */
export interface ColumnPreference {
  order: string[];
  hidden: string[];
}

export interface ColumnPreferenceControls {
  preference: ColumnPreference;
  toggle: (key: string, visible: boolean) => boolean;
  reorder: (key: string, target: string) => void;
  reset: () => void;
}

export const COLUMN_PREFERENCE_KEY = "token-ne.table-columns.v1";

/** 移动列（即可隐藏、可排序的列），固定列不参与偏好。 */
function movableKeys(table: RecordTableId): string[] {
  return recordColumnsForTable(table)
    .filter((spec) => !spec.pinned)
    .map((spec) => spec.key);
}

export function defaultColumnPreference(table: RecordTableId): ColumnPreference {
  const specs = recordColumnsForTable(table).filter((spec) => !spec.pinned);
  return {
    order: specs.map((spec) => spec.key),
    hidden: specs
      .filter((spec) => !spec.alwaysVisible && !spec.defaultVisible.includes(table))
      .map((spec) => spec.key),
  };
}

/** 不允许隐藏的列；它们仍可移动。 */
function alwaysVisibleKeys(table: RecordTableId): string[] {
  return recordColumnsForTable(table)
    .filter((spec) => spec.alwaysVisible)
    .map((spec) => spec.key);
}

/**
 * 把任意存储内容修剪成当前注册表可用的偏好：丢弃未知与重复 key、
 * 补齐缺失的新列、并保证至少一个数据列可见。
 */
export function normalizeColumnPreference(table: RecordTableId, stored: unknown): ColumnPreference {
  const fallback = defaultColumnPreference(table);
  const known = movableKeys(table);
  const locked = alwaysVisibleKeys(table);
  const record = (stored ?? {}) as { order?: unknown; hidden?: unknown };
  const order: string[] = [];
  const storedOrder = Array.isArray(record.order) ? record.order : null;
  if (storedOrder) {
    for (const key of storedOrder) {
      if (typeof key === "string" && known.includes(key) && !order.includes(key)) order.push(key);
    }
  }
  const hidden: string[] = [];
  const pushHidden = (key: unknown) => {
    if (
      typeof key === "string" &&
      known.includes(key) &&
      !locked.includes(key) &&
      !hidden.includes(key)
    ) {
      hidden.push(key);
    }
  };
  if (Array.isArray(record.hidden)) {
    for (const key of record.hidden) pushHidden(key);
  } else {
    for (const key of fallback.hidden) pushHidden(key);
  }
  // 注册表里新增的列补在末尾，并沿用它们的默认可见性：旧偏好没有它们的痕迹，
  // 因此读一次旧偏好不会凭空让新列冒出来。锁定列永远不会进入 hidden，
  // 「始终有列可见」由它保证。
  for (const key of fallback.order) {
    if (order.includes(key)) continue;
    order.push(key);
    if (fallback.hidden.includes(key)) pushHidden(key);
  }
  return { order, hidden };
}

function readStored(): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(COLUMN_PREFERENCE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function readColumnPreference(table: RecordTableId): ColumnPreference {
  return normalizeColumnPreference(table, readStored()[table]);
}

function writeStored(stored: Record<string, unknown>) {
  try {
    localStorage.setItem(COLUMN_PREFERENCE_KEY, JSON.stringify(stored));
  } catch {
    // 存储不可用或已满：偏好本次会话仍然生效，表格继续可用。
  }
}

export function writeColumnPreference(table: RecordTableId, preference: ColumnPreference) {
  const stored = readStored();
  stored[table] = { order: preference.order, hidden: preference.hidden };
  writeStored(stored);
}

/** 恢复默认 = 清空该表的分区，其他表的偏好保持不变。 */
export function clearColumnPreference(table: RecordTableId) {
  const stored = readStored();
  delete stored[table];
  writeStored(stored);
}

export function visibleKeys(preference: ColumnPreference): string[] {
  return preference.order.filter((key) => !preference.hidden.includes(key));
}

export function useColumnPreference(table: RecordTableId): ColumnPreferenceControls {
  const [preference, setPreference] = useState<ColumnPreference>(() => readColumnPreference(table));

  const commit = useCallback(
    (next: ColumnPreference) => {
      setPreference(next);
      writeColumnPreference(table, next);
    },
    [table],
  );

  /** 隐藏或显示一列；拒绝隐藏最后一个可见数据列。 */
  const toggle = useCallback(
    (key: string, visible: boolean): boolean => {
      if (!visible && alwaysVisibleKeys(table).includes(key)) return false;
      if (!visible && visibleKeys(preference).length <= 1 && !preference.hidden.includes(key)) {
        return false;
      }
      const hidden = visible
        ? preference.hidden.filter((item) => item !== key)
        : [...preference.hidden, key];
      commit({ order: preference.order, hidden });
      return true;
    },
    [commit, preference, table],
  );

  /** 把一列移动到另一列的位置（拖拽与键盘移动共用）。 */
  const reorder = useCallback(
    (key: string, target: string) => {
      const from = preference.order.indexOf(key);
      const to = preference.order.indexOf(target);
      if (from < 0 || to < 0 || from === to) return;
      const order = [...preference.order];
      order.splice(from, 1);
      order.splice(to, 0, key);
      commit({ order, hidden: preference.hidden });
    },
    [commit, preference],
  );

  const reset = useCallback(() => {
    clearColumnPreference(table);
    setPreference(defaultColumnPreference(table));
  }, [table]);

  return { preference, toggle, reorder, reset };
}
