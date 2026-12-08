import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type KeyboardEvent, useEffect, useState } from "react";
import { Link, useBlocker, useParams } from "react-router";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { FieldFailure } from "../../components/field-errors";
import { Button, PageHeader, StatusBadge, Switch } from "../../components/primitives";
import { priceLedgersApi } from "../../lib/api";
import { formatTime } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { PriceTimelineDrawer } from "../prices/timeline";
import { type ModelUpdateInput, modelsApi } from "./api";
import { LedgerPicker } from "./ledger-picker";
import { FormError } from "./management";

/** Shared cache prefix: the picker and the price region read the same ledgers. */
const ledgerKeys = { all: ["price-ledgers"] as const, list: ["price-ledgers", "list"] as const };

export default function SystemModelEditPage() {
  const { model_id } = useParams();
  const modelId = model_id ?? "";
  const client = useQueryClient();
  const model = useQuery({
    queryKey: ["model", modelId],
    queryFn: ({ signal }) => modelsApi.get(modelId, signal),
    enabled: modelId.length > 0,
  });
  const ledgers = useQuery({
    queryKey: ledgerKeys.list,
    queryFn: ({ signal }) => priceLedgersApi.list(signal),
  });
  // A shared ledger prices every model bound to it; the editor lists them so a
  // publish is never mistaken for a single-model change.
  const models = useQuery({
    queryKey: queryKeys.models,
    queryFn: ({ signal }) => modelsApi.list(signal),
  });
  const [enabled, setEnabled] = useState<boolean>();
  const [ledgerId, setLedgerId] = useState<string>();
  const [boundAt, setBoundAt] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [createPending, setCreatePending] = useState(false);
  const [createError, setCreateError] = useState<unknown>();
  const [timelineDirty, setTimelineDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();

  const enabledValue = enabled ?? model.data?.enabled ?? false;
  const boundLedgerId = model.data?.price_ledger_id ?? undefined;
  // A selection is a draft until the metadata save submits it.
  const ledgerChanged = ledgerId !== undefined && ledgerId !== boundLedgerId;
  const dirty = enabledValue !== (model.data?.enabled ?? false) || ledgerChanged;

  const blocker = useBlocker(dirty || pending || timelineDirty);

  useEffect(() => {
    if (!model.data) return;
    setBoundAt(model.data.price_ledger_bound_at ?? undefined);
    if (dirty) return;
    setEnabled(model.data.enabled);
    setLedgerId(model.data.price_ledger_id ?? undefined);
  }, [model.data, dirty]);

  useEffect(() => {
    if (!dirty && !pending && !timelineDirty) return;
    const handler = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty, pending, timelineDirty]);

  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ["models"] }),
      client.invalidateQueries({ queryKey: ["model", modelId] }),
      client.invalidateQueries({ queryKey: ledgerKeys.all }),
      client.invalidateQueries({ queryKey: ["pricing-recalc-batches"] }),
      client.invalidateQueries({ queryKey: ["price-timeline"] }),
    ]);
  };

  const refreshLedger = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ledgerKeys.all }),
      client.invalidateQueries({ queryKey: ["price-timeline", modelId] }),
    ]);
  };

  async function saveMetadata(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || createPending) return;
    // A binding save remounts the drawer; an unpublished draft would be lost.
    if (ledgerChanged && timelineDirty) return;
    setPending(true);
    setError(undefined);
    try {
      const body: ModelUpdateInput = { enabled: enabledValue };
      if (ledgerChanged && ledgerId) body.price_ledger_id = ledgerId;
      const updated = await modelsApi.update(modelId, body);
      if (ledgerChanged) {
        // The timeline cache is model-keyed, not ledger-keyed. Drop the old
        // ledger's segments before the keyed drawer remounts.
        await client.resetQueries({ queryKey: ["price-timeline", modelId] });
      }
      client.setQueryData(["model", modelId], updated);
      setEnabled(updated.enabled);
      setLedgerId(updated.price_ledger_id ?? undefined);
      setBoundAt(updated.price_ledger_bound_at ?? undefined);
      if (ledgerChanged) {
        setNotice(
          updated.price_ledger_bound_at
            ? `已保存绑定，生效于 ${formatTime(updated.price_ledger_bound_at)}`
            : "已保存绑定",
        );
      }
      await refresh();
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  // Create and bind in one request: the page stays here and the timeline editor
  // below switches to the new ledger's global scope once the model is refetched.
  async function createLedger() {
    if (createPending || pending) return;
    if (timelineDirty) {
      setCreateError(new Error("先发布或放弃当前时间轴草稿再改绑"));
      return;
    }
    const name = newName.trim();
    if (!name) {
      setCreateError(new Error("请输入价格台账名称"));
      return;
    }
    setCreatePending(true);
    setCreateError(undefined);
    try {
      const created = await priceLedgersApi.create({ name, bind_model_id: modelId });
      // The binding already committed with this response; a follow-up read
      // failure must not be reported as a create failure.
      let fresh: Awaited<ReturnType<typeof modelsApi.get>> | undefined;
      try {
        fresh = await modelsApi.get(modelId);
      } catch {
        fresh = undefined;
      }
      if (fresh) {
        client.setQueryData(["model", modelId], fresh);
        setBoundAt(fresh.price_ledger_bound_at ?? undefined);
      } else {
        // The binding committed; keep the cached model consistent with it so a
        // failed follow-up read cannot surface as an unsaved draft.
        client.setQueryData(
          ["model", modelId],
          (prev: Awaited<ReturnType<typeof modelsApi.get>> | undefined) =>
            prev ? { ...prev, price_ledger_id: created.ledger_id } : prev,
        );
        setBoundAt(undefined);
      }
      setLedgerId(fresh?.price_ledger_id ?? created.ledger_id);
      await client.resetQueries({ queryKey: ["price-timeline", modelId] });
      setCreating(false);
      setNewName("");
      setNotice(`已创建并绑定价格台账「${created.name}」`);
      await Promise.all([
        client.invalidateQueries({ queryKey: ledgerKeys.all }),
        client.invalidateQueries({ queryKey: ["models"] }),
        client.invalidateQueries({ queryKey: ["model", modelId] }),
        client.invalidateQueries({ queryKey: ["price-timeline", modelId] }),
      ]);
    } catch (failure) {
      setCreateError(failure);
    } finally {
      setCreatePending(false);
    }
  }

  const boundName =
    ledgers.data?.find((ledger) => ledger.ledger_id === boundLedgerId)?.name ?? boundLedgerId;
  const boundLedger = ledgers.data?.find((ledger) => ledger.ledger_id === boundLedgerId);
  const draftName = ledgers.data?.find((ledger) => ledger.ledger_id === ledgerId)?.name;
  const affectedModels = (models.data ?? [])
    .filter((item) => item.price_ledger_id === boundLedgerId)
    .map((item) => item.model_id);

  return (
    <>
      <PageHeader
        eyebrow="模型"
        title="编辑模型"
        description="模型元数据、价格台账绑定与台账时间轴分开保存；时间轴发布不会提交绑定，保存绑定也不会改写价格。"
        actions={
          <Link className="button button-secondary" to="/system/models#models">
            返回模型清单
          </Link>
        }
      />
      {!modelId && <FieldFailure error={new Error("缺少模型 ID")} />}
      {model.isError && (
        <div className="flex flex-col gap-2">
          <FieldFailure error={model.error} />
          <Button variant="secondary" onClick={() => void model.refetch()}>
            重试
          </Button>
        </div>
      )}
      {model.isPending && <p className="muted">正在读取模型…</p>}
      {model.data && (
        <div className="flex flex-col gap-6">
          <section className="surface-card">
            <div className="panel-heading">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2>模型元数据</h2>
                  {modelId && (
                    <span className="inline-flex items-center gap-2">
                      <span className="visually-hidden">模型 ID</span>
                      <code className="rounded-md border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--muted)]">
                        {modelId}
                      </code>
                    </span>
                  )}
                </div>
                <p className="muted">
                  选择一个价格台账只改变草稿绑定；保存时提交绑定，服务器写入绑定生效时刻。
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                {ledgerChanged && <StatusBadge tone="warning">未保存绑定</StatusBadge>}
                <span className="text-sm">启用模型</span>
                <Switch
                  checked={enabledValue}
                  label="启用模型"
                  disabled={pending}
                  onChange={setEnabled}
                />
              </div>
            </div>
            <form onSubmit={saveMetadata} className="flex flex-col gap-5 px-5 pb-5">
              <div className="flex flex-col gap-5 lg:flex-row lg:items-start">
                <div className="flex w-full max-w-md flex-col gap-2">
                  <span className="text-sm">价格台账</span>
                  <LedgerPicker
                    ledgers={ledgers.data ?? []}
                    value={ledgerId}
                    boundLedgerId={boundLedgerId}
                    disabled={pending || createPending || ledgers.isPending}
                    onSelect={(next) => {
                      setLedgerId(next);
                      setNotice(undefined);
                    }}
                    onCreate={() => {
                      setCreating(true);
                      setCreateError(undefined);
                      setNotice(undefined);
                    }}
                  />
                  {ledgers.isError && (
                    <div className="flex flex-wrap items-center gap-2">
                      <FieldFailure error={ledgers.error} />
                      <Button variant="secondary" onClick={() => void ledgers.refetch()}>
                        重试加载台账
                      </Button>
                    </div>
                  )}
                  {ledgerChanged && (
                    <p className="text-xs text-[var(--warning)]">
                      {`已选择「${draftName ?? ledgerId}」：保存模型元数据后绑定才生效，下方时间轴在此之前只读。`}
                    </p>
                  )}
                  {notice && <p className="text-xs text-[var(--success)]">{notice}</p>}
                </div>
                <aside aria-label="绑定状态" className="flex min-w-0 flex-1 flex-col gap-3">
                  <span className="text-sm">绑定状态</span>
                  <dl className="grid gap-3 text-xs sm:grid-cols-3">
                    <div className="flex min-w-0 flex-col gap-1">
                      <dt className="muted">当前台账</dt>
                      <dd className="truncate">
                        {boundLedgerId ? (boundName ?? boundLedgerId) : "未绑定"}
                      </dd>
                    </div>
                    <div className="flex min-w-0 flex-col gap-1">
                      <dt className="muted">生效时刻</dt>
                      <dd className="truncate">{boundLedgerId ? formatTime(boundAt) : "—"}</dd>
                    </div>
                    <div className="flex min-w-0 flex-col gap-1">
                      <dt className="muted">共享模型</dt>
                      <dd>{models.isError ? "读取失败" : `${affectedModels.length} 个`}</dd>
                    </div>
                  </dl>
                  {models.isError && (
                    <div className="flex flex-wrap items-center gap-2">
                      <FieldFailure error={models.error} />
                      <Button variant="secondary" onClick={() => void models.refetch()}>
                        重试加载模型
                      </Button>
                    </div>
                  )}
                  {ledgerChanged && (
                    <p className="text-xs text-[var(--warning)]">{`草稿：${draftName ?? ledgerId}`}</p>
                  )}
                </aside>
              </div>
              {creating && (
                <div className="flex flex-col gap-2 rounded-xl border border-[var(--border)] p-3">
                  <label className="text-sm" htmlFor="new-ledger-name">
                    新价格台账名称
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      id="new-ledger-name"
                      className="input rounded-xl"
                      value={newName}
                      maxLength={256}
                      disabled={createPending || pending}
                      onChange={(event) => setNewName(event.target.value)}
                      onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        void createLedger();
                      }}
                    />
                    <Button
                      type="button"
                      className="rounded-xl"
                      disabled={createPending || pending || timelineDirty || newName.trim() === ""}
                      onClick={() => void createLedger()}
                    >
                      {createPending ? "创建中…" : "创建并绑定"}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={createPending || pending}
                      onClick={() => {
                        setCreating(false);
                        setNewName("");
                        setCreateError(undefined);
                      }}
                    >
                      取消
                    </Button>
                  </div>
                  <p className="muted text-xs">
                    创建台账与绑定当前模型在同一事务完成；创建后不跳转，直接显示新台账的全局时间轴编辑器。
                  </p>
                  <FieldFailure error={createError} />
                </div>
              )}
              <FormError error={error} />
              <div className="dialog-actions">
                <Button
                  className="rounded-xl"
                  type="submit"
                  disabled={pending || createPending || !dirty || (ledgerChanged && timelineDirty)}
                >
                  {pending ? "保存中…" : "保存模型元数据"}
                </Button>
              </div>
            </form>
          </section>
          <PriceTimelineDrawer
            // A saved binding replaces the local timeline view; an unsaved
            // selection only turns the current binding's timeline read-only.
            key={boundLedgerId ?? "unbound"}
            inline
            modelId={modelId}
            ledgerId={boundLedgerId}
            affectedModels={affectedModels}
            ledgerLocked={boundLedger?.locked}
            onLedgerLockChange={refreshLedger}
            readOnly={ledgerChanged}
            title={`${modelId} · 全局价格时间轴`}
            onSaved={refresh}
            onDirtyChange={setTimelineDirty}
          />
        </div>
      )}
      <ConfirmDialog
        open={blocker.state === "blocked"}
        title="放弃未保存的模型修改？"
        description="离开后模型元数据、台账绑定或价格时间轴的未发布修改将丢失。"
        pending={pending}
        confirmLabel="放弃修改"
        onOpenChange={(open) => {
          if (!open && blocker.state === "blocked") blocker.reset();
        }}
        onConfirm={() => {
          if (blocker.state === "blocked") blocker.proceed();
        }}
      />
    </>
  );
}
