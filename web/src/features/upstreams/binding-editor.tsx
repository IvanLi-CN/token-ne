import { Boxes, CheckCircle2, CircleMinus, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { MultiSelect } from "../../components/multi-select";
import { Alert, Button, EmptyState, StatusBadge } from "../../components/primitives";
import { Select } from "../../components/select";
import { Tooltip } from "../../components/tooltip";
import type { Model } from "../models/api";
import type { Capability, UpstreamTier } from "./api";
import { tierLabels, tierOptions, tierRoutable } from "./tier";

/**
 * Combobox over a list of IDs with free text input.
 *
 * Typing an ID the list does not hold stays possible and is reported verbatim,
 * which is how an upstream-reported ID that nobody fetched gets entered.
 */
/**
 * A note on one combobox option. `info` marks what saving will create;
 * `warning` marks a real constraint that applies right now. The two tones must
 * stay visually distinct: accent orange and warning yellow read almost the same.
 */
type OptionNote = { text: string; tone: "info" | "warning" };

function Combo({
  label,
  value,
  options,
  placeholder,
  onChange,
  hideLabel = false,
  invalid = false,
}: {
  label: string;
  value: string;
  options: { value: string; notes?: readonly OptionNote[] }[];
  placeholder: string;
  onChange: (next: string) => void;
  hideLabel?: boolean;
  /** The server rejected this row, or two rows claim the same model. */
  invalid?: boolean;
}) {
  const id = useId();
  const listId = `${id}-list`;
  const [open, setOpen] = useState(false);
  const shown = value.trim().toLowerCase();
  // A binding row can carry an empty upstream ID while the owner is still typing
  // it, so filtering must tolerate a blank value instead of throwing on the whole
  // drawer.
  const matches = shown
    ? options.filter((option) => (option.value ?? "").toLowerCase().includes(shown))
    : options;
  return (
    <div className="field relative min-w-0 flex-1">
      <label htmlFor={id} className={hideLabel ? "visually-hidden" : undefined}>
        {label}
      </label>
      <input
        id={id}
        aria-label={label}
        className="input rounded-xl"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-invalid={invalid || undefined}
        aria-controls={open ? listId : undefined}
        autoComplete="off"
        value={value}
        placeholder={placeholder}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onChange={(event) => {
          setOpen(true);
          onChange(event.target.value);
        }}
        onBlur={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setOpen(false);
          if (event.key === "ArrowDown" && open && matches[0]) {
            event.preventDefault();
            onChange(matches[0].value);
            setOpen(false);
          }
        }}
      />
      {open && matches.length > 0 && (
        <div
          id={listId}
          role="listbox"
          className="absolute inset-x-0 top-full z-10 mt-1 max-h-56 overflow-auto rounded-xl border border-border bg-[var(--surface)] p-1 shadow"
        >
          {matches.map((option) => (
            <button
              key={option.value}
              type="button"
              role="option"
              aria-selected={option.value === value}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left"
              // Pick on mousedown so the input never blurs first.
              onMouseDown={(event) => {
                event.preventDefault();
                onChange(option.value);
                setOpen(false);
              }}
            >
              <code className="break-all">{option.value}</code>
              {option.notes?.map((note) => (
                <small
                  key={note.text}
                  className={
                    note.tone === "info" ? "text-[var(--primary)]" : "text-[var(--warning)]"
                  }
                >
                  {note.text}
                </small>
              ))}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * State of the editor's one-shot `/v1/models` probe. `success` carries the names
 * and the moment they arrived; an empty success is a normal outcome, not an error.
 */
export type ModelFetchState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; models: string[]; at: number }
  | { status: "error"; message: string };

/**
 * One row involved in a duplicate the store rejects: inside one upstream, a
 * system model may appear at most once. Both rows of a pair carry an entry so
 * neither side looks innocent. Reusing an upstream model ID is valid.
 */
export interface BindingConflict {
  index: number;
  otherIndex: number;
  /** One-line label; never repeats the ID, so five duplicates stay one line. */
  short: string;
  /** Why the duplicate is rejected, without naming the shared model. */
  detail: string;
}

/** Every duplicate binding, one entry per involved row. */
export function bindingConflicts(value: Capability[]): BindingConflict[] {
  const conflicts: BindingConflict[] = [];
  const mark = (index: number, otherIndex: number, short: string, detail: string) => {
    conflicts.push({ index, otherIndex, short, detail });
  };
  const seenModel = new Map<string, number>();
  value.forEach((row, index) => {
    const modelId = row.model_id.trim();
    if (modelId) {
      const other = seenModel.get(modelId);
      if (other === undefined) seenModel.set(modelId, index);
      else {
        mark(index, other, "系统模型重复", "同一上游内只能有一个绑定使用该系统模型");
        mark(other, index, "系统模型重复", "同一上游内只能有一个绑定使用该系统模型");
      }
    }
  });
  return conflicts;
}

/**
 * Bring a row into view and pulse it, so a clicked conflict always lands on a
 * record the owner can see rather than an off-screen one.
 */
export function flashBindingRow(index: number) {
  const row = document.getElementById(`binding-row-${index}`);
  if (!row) return;
  row.scrollIntoView({ block: "center", behavior: "smooth" });
  // Re-trigger the animation when the same row is clicked twice.
  row.removeAttribute("data-flash");
  requestAnimationFrame(() => {
    row.setAttribute("data-flash", "true");
    window.setTimeout(() => row.removeAttribute("data-flash"), 1200);
  });
}

/** Why one upstream model cannot take traffic; empty means it can. */
function problems(row: Capability, models: Model[], upstreamTier: UpstreamTier): string[] {
  if (row.model_id === "") return ["还没有选定系统模型 ID"];
  const target = models.find((model) => model.model_id === row.model_id);
  if (!target) return ["不在全局模型预设中，系统会拒绝这个模型的请求"];
  if (!target.enabled) return ["系统模型已停用"];
  if (!tierRoutable(row.tier ?? upstreamTier)) return ["本项档位不可路由"];
  return [];
}

function tierSelectOptions(upstreamTier: UpstreamTier) {
  return [{ value: "inherit", label: `继承（${tierLabels[upstreamTier]}）` }, ...tierOptions];
}

export function BindingEditor({
  models,
  upstreamTier,
  fetchState,
  onFetch,
  value,
  onChange,
  rowErrors,
}: {
  models: Model[];
  /** The upstream's default tier, used when a binding inherits. */
  upstreamTier: UpstreamTier;
  fetchState: ModelFetchState;
  onFetch: () => void;
  value: Capability[];
  onChange: (next: Capability[]) => void;
  /** Field errors the save returned, keyed by binding row index. */
  rowErrors?: ReadonlyMap<number, { short: string; detail: string }>;
}) {
  const [draft, setDraft] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const fetching = fetchState.status === "loading";
  const success = fetchState.status === "success" ? fetchState : null;
  // Keep the last result visible while a refetch runs or fails: dropping it
  // would mix system-model presets back into a list the owner already fetched.
  // Only an idle state (changed Base URL or credential) invalidates it.
  const [retained, setRetained] = useState<Extract<ModelFetchState, { status: "success" }> | null>(
    null,
  );
  const shown = success ?? retained;
  const fetchedCount = shown?.models.length ?? 0;
  const boundFetched = shown
    ? shown.models.filter((name) => value.some((row) => row.upstream_model_id === name)).length
    : 0;
  // "上游缺少" is a local binding the upstream no longer reports, not an
  // unbound fetched model; the three segments answer different questions.
  const missingUpstream = shown
    ? new Set(
        value
          .map((row) => row.upstream_model_id)
          .filter((id) => id !== "" && !shown.models.includes(id)),
      ).size
    : 0;

  useEffect(() => {
    if (fetchState.status === "success") {
      setRetained(fetchState);
      // A new fetch result replaces the staged choices; removing a binding does
      // not touch a staged selection.
      setSelected([]);
    } else if (fetchState.status === "idle") {
      // A changed Base URL or credential invalidates both the result and any
      // staged choices taken from the old one.
      setRetained(null);
      setSelected([]);
    }
  }, [fetchState]);

  function change(index: number, patch: Partial<Capability>) {
    onChange(value.map((row, position) => (position === index ? { ...row, ...patch } : row)));
  }
  function remove(index: number) {
    onChange(value.filter((_, position) => position !== index));
  }

  function focusBindingRow(index: number) {
    requestAnimationFrame(() => {
      document
        .getElementById(`binding-row-${index}`)
        ?.querySelector<HTMLInputElement>("input")
        ?.focus();
    });
  }

  /** Add every staged/manual ID once as a group with one system-model row. */
  function addUpstreamModels(rawNames: string[]) {
    const existing = new Set(value.map((row) => row.upstream_model_id));
    const usedModels = new Set(value.map((row) => row.model_id));
    const additions: Capability[] = [];
    for (const raw of rawNames) {
      const upstreamId = raw.trim();
      if (!upstreamId || existing.has(upstreamId)) continue;
      existing.add(upstreamId);
      // The same-name system model leads only when it is not already bound in
      // this upstream; otherwise the row starts empty and waits for a choice.
      additions.push({
        upstream_model_id: upstreamId,
        model_id: usedModels.has(upstreamId) ? "" : upstreamId,
        tier: "disabled" as const,
      });
    }
    if (additions.length > 0) {
      onChange([...value, ...additions]);
      focusBindingRow(value.length);
    }
    setSelected([]);
    setDraft("");
  }

  /** Append one system-model row inside an existing upstream-model group. */
  function appendSystemModel(upstreamId: string) {
    const usedModels = new Set(value.map((row) => row.model_id));
    const next = [
      ...value,
      {
        upstream_model_id: upstreamId,
        model_id: usedModels.has(upstreamId) ? "" : upstreamId,
        tier: "disabled" as const,
      },
    ];
    onChange(next);
    focusBindingRow(next.length - 1);
  }

  function toggleSelected(name: string) {
    setSelected((current) =>
      current.includes(name) ? current.filter((item) => item !== name) : [...current, name],
    );
  }

  // Before a fetch, system presets are the only known IDs and may be typed or
  // picked. After a fetch, the list must match the "上游总数" segment: only the
  // upstream-reported IDs, never unrelated system presets. A missing ID can
  // still be entered manually.
  const candidates = shown
    ? shown.models
        .filter((name) => !value.some((row) => row.upstream_model_id === name))
        .map((name) => ({ value: name }))
    : models
        .filter((model) => !value.some((row) => row.upstream_model_id === model.model_id))
        .map((model) => ({ value: model.model_id }));
  const manual = draft.trim();
  const allFetchedUnbound =
    shown?.models.filter((name) => !value.some((row) => row.upstream_model_id === name)) ?? [];
  const addCount = selected.length > 0 ? selected.length : manual ? 1 : 0;
  const addLabel = addCount === 0 ? "添加全部" : addCount > 9 ? "添加多个" : `添加 ${addCount} 个`;
  const addTargets = selected.length > 0 ? selected : manual ? [manual] : allFetchedUnbound;
  const conflictsByRow = new Map<number, BindingConflict[]>();
  for (const conflict of bindingConflicts(value)) {
    const list = conflictsByRow.get(conflict.index) ?? [];
    list.push(conflict);
    conflictsByRow.set(conflict.index, list);
  }
  const groups: { upstreamModelID: string; rows: { row: Capability; index: number }[] }[] = [];
  const groupIndex = new Map<string, number>();
  value.forEach((row, index) => {
    const key = row.upstream_model_id;
    const existing = groupIndex.get(key);
    if (existing === undefined) {
      groupIndex.set(key, groups.length);
      groups.push({ upstreamModelID: key, rows: [{ row, index }] });
    } else {
      groups[existing].rows.push({ row, index });
    }
  });
  return (
    <div className="flex flex-col gap-6">
      <section
        className="binding-section flex flex-col gap-3"
        aria-label="上游模型绑定"
        aria-busy={fetching}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h3>上游模型绑定</h3>
            {shown && (
              <div
                className="binding-summary"
                role="status"
                aria-live="polite"
                aria-label={`已绑定 ${boundFetched}，上游缺少 ${missingUpstream}，上游总数 ${fetchedCount}`}
              >
                <span className="binding-stat binding-stat-bound">
                  <CheckCircle2 size={13} aria-hidden="true" />
                  <span className="binding-stat-label">已绑定</span>
                  <strong>{boundFetched}</strong>
                </span>
                <span
                  className="binding-stat binding-stat-missing"
                  data-active={missingUpstream > 0}
                >
                  <CircleMinus size={13} aria-hidden="true" />
                  <span className="binding-stat-label">上游缺少</span>
                  <strong>{missingUpstream}</strong>
                </span>
                <span className="binding-stat binding-stat-total">
                  <Boxes size={13} aria-hidden="true" />
                  <span className="binding-stat-label">上游总数</span>
                  <strong>{fetchedCount}</strong>
                </span>
              </div>
            )}
          </div>
          <Button variant="secondary" disabled={fetching} aria-busy={fetching} onClick={onFetch}>
            <RefreshCw
              size={16}
              className={fetching ? "animate-spin" : undefined}
              aria-hidden="true"
            />
            {fetching ? "获取中…" : fetchState.status === "success" ? "重新获取" : "获取模型列表"}
          </Button>
        </div>
        <div className="flex items-end gap-3">
          <MultiSelect
            label="上游模型 ID"
            placeholder="搜索或输入上游模型 ID"
            searchPlaceholder="搜索上游模型 ID"
            options={candidates}
            selected={selected}
            onToggle={toggleSelected}
            query={draft}
            onQueryChange={setDraft}
            className="min-w-0 flex-1"
          />
          <Button
            className="w-[6.5rem] justify-center rounded-xl whitespace-nowrap"
            disabled={fetching || addTargets.length === 0}
            onClick={() => addUpstreamModels(addTargets)}
          >
            {addLabel}
          </Button>
        </div>
        {fetchState.status === "loading" && (
          <p role="status" className="muted text-sm">
            正在请求上游 /v1/models…
          </p>
        )}
        {fetchState.status === "error" && (
          <Alert title="获取模型列表失败">{fetchState.message}</Alert>
        )}
        {fetchState.status === "idle" && (
          <p role="status" className="muted text-sm">
            还没有获取模型列表。点击「获取模型列表」查看上游返回的模型。
          </p>
        )}
        {success && success.models.length === 0 && (
          <Alert title="未获取到模型" tone="warning">
            上游返回了 0 个模型。请检查 Base URL、密钥或上游的 /v1/models。
          </Alert>
        )}
        {value.length === 0 ? (
          <EmptyState compact title="还没有绑定上游模型">
            从上方下拉选择模型并添加；没有绑定的上游不会收到任何请求。
          </EmptyState>
        ) : (
          <ul aria-label="已绑定的上游模型" className="flex flex-col gap-3">
            {groups.map((group) => {
              const groupKey = group.upstreamModelID || `pending-${group.rows[0].index}`;
              const addLabel = group.upstreamModelID
                ? `添加系统模型到 ${group.upstreamModelID}`
                : "添加系统模型";
              const upstreamMissing =
                group.upstreamModelID !== "" &&
                shown !== null &&
                !shown.models.includes(group.upstreamModelID);
              return (
                <li key={groupKey} className="binding-group">
                  <ul
                    className="binding-group-rows"
                    aria-label={`上游模型 ${group.upstreamModelID || "未填"} 的绑定`}
                  >
                    {group.rows.map(({ row, index }, position) => {
                      const isFirst = position === 0;
                      const reasons = problems(row, models, upstreamTier);
                      const rowConflicts = conflictsByRow.get(index) ?? [];
                      const serverError = rowErrors?.get(index);
                      const shorts = [
                        ...new Set([
                          ...rowConflicts.map((item) => item.short),
                          ...(serverError ? [serverError.short] : []),
                        ]),
                      ];
                      const details = [
                        ...new Set([
                          ...rowConflicts.map((item) => item.detail),
                          ...(serverError ? [serverError.detail] : []),
                        ]),
                      ];
                      const invalid = shorts.length > 0;
                      return (
                        <li
                          key={`${row.upstream_model_id}:${index}`}
                          id={`binding-row-${index}`}
                          className="binding-row"
                          data-conflict={invalid || undefined}
                        >
                          <div className="binding-upstream">
                            {isFirst && (
                              <code className="break-all">
                                {group.upstreamModelID || "未填上游模型 ID"}
                              </code>
                            )}
                            {rowConflicts.length > 0 && (
                              <Tooltip content={`${rowConflicts[0].detail}；点击定位另一行`}>
                                <button
                                  type="button"
                                  className="binding-conflict-jump"
                                  aria-label={`绑定冲突：${rowConflicts[0].detail}；点击定位另一行`}
                                  onClick={() => flashBindingRow(rowConflicts[0].otherIndex)}
                                >
                                  <StatusBadge tone="error">绑定冲突</StatusBadge>
                                </button>
                              </Tooltip>
                            )}
                            {isFirst && upstreamMissing && (
                              <Tooltip content="本次 /v1/models 未返回该模型；保存后该分组不出现在上游返回集合中">
                                <span>
                                  <StatusBadge tone="warning">上游缺少</StatusBadge>
                                </span>
                              </Tooltip>
                            )}
                            {reasons.length > 0 && (
                              <Tooltip content={reasons.join("；")}>
                                <span>
                                  <StatusBadge tone="warning">不可用</StatusBadge>
                                </span>
                              </Tooltip>
                            )}
                            {invalid &&
                              (rowConflicts.length > 0 ? (
                                <Tooltip content={`${details.join("；")}；点击定位到冲突行`}>
                                  <button
                                    type="button"
                                    className="binding-error-text"
                                    aria-label={`${details.join("；")}；点击定位到冲突行`}
                                    onClick={() => flashBindingRow(rowConflicts[0].otherIndex)}
                                  >
                                    {shorts.join("；")}
                                  </button>
                                </Tooltip>
                              ) : (
                                <Tooltip content={details.join("；")}>
                                  <small className="binding-error-text">{shorts.join("；")}</small>
                                </Tooltip>
                              ))}
                            {isFirst && (
                              <Tooltip content={addLabel}>
                                <Button
                                  variant="secondary"
                                  ghost
                                  className="binding-add-model"
                                  aria-label={addLabel}
                                  disabled={!group.upstreamModelID}
                                  onClick={() => appendSystemModel(group.upstreamModelID)}
                                >
                                  <Plus size={16} aria-hidden="true" />
                                </Button>
                              </Tooltip>
                            )}
                          </div>
                          <div className="binding-system">
                            <Combo
                              label="系统模型 ID"
                              hideLabel
                              value={row.model_id}
                              placeholder="选择系统模型 ID"
                              invalid={invalid}
                              options={[
                                ...(models.some((model) => model.model_id === row.upstream_model_id)
                                  ? [
                                      {
                                        value: row.upstream_model_id,
                                        notes: (() => {
                                          const same = models.find(
                                            (model) => model.model_id === row.upstream_model_id,
                                          );
                                          if (!same) return [];
                                          const notes: OptionNote[] = [];
                                          if (!same.enabled)
                                            notes.push({ text: "已停用", tone: "warning" });
                                          const occupier = value.find(
                                            (other, position) =>
                                              position !== index &&
                                              other.model_id === same.model_id,
                                          );
                                          if (occupier)
                                            notes.push({
                                              text: `已被「${occupier.upstream_model_id || "另一项"}」使用`,
                                              tone: "warning",
                                            });
                                          return notes;
                                        })(),
                                      },
                                    ]
                                  : row.upstream_model_id
                                    ? [
                                        {
                                          value: row.upstream_model_id,
                                          notes: [{ text: "将新建", tone: "info" } as const],
                                        },
                                      ]
                                    : []),
                                ...models
                                  .filter((model) => model.model_id !== row.upstream_model_id)
                                  .map((model) => {
                                    const notes: OptionNote[] = [];
                                    if (!model.enabled)
                                      notes.push({ text: "已停用", tone: "warning" });
                                    const occupier = value.find(
                                      (other, position) =>
                                        position !== index && other.model_id === model.model_id,
                                    );
                                    if (occupier)
                                      notes.push({
                                        text: `已被「${occupier.upstream_model_id || "另一项"}」使用`,
                                        tone: "warning",
                                      });
                                    return { value: model.model_id, notes };
                                  }),
                              ]}
                              onChange={(next) => change(index, { model_id: next })}
                            />
                          </div>
                          <div className="binding-actions">
                            <Select
                              label={`${row.upstream_model_id} / ${row.model_id} 档位`}
                              value={row.tier ?? "inherit"}
                              onValueChange={(next) =>
                                change(index, {
                                  tier: next === "inherit" ? null : (next as UpstreamTier),
                                })
                              }
                              options={tierSelectOptions(upstreamTier)}
                              className="w-[8.5rem]"
                            />
                            <Button
                              variant="secondary"
                              ghost
                              aria-label={`移除 ${row.upstream_model_id || `第 ${index + 1} 项`} / ${row.model_id || "未选系统模型"}`}
                              onClick={() => remove(index)}
                            >
                              <Trash2 size={16} aria-hidden="true" />
                            </Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
