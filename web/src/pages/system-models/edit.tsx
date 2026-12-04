import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { Link, useBlocker, useParams } from "react-router";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { FieldFailure } from "../../components/field-errors";
import { Button, PageHeader, Switch } from "../../components/primitives";
import { modelsApi } from "../../features/models/api";
import { Field, FormError } from "../../features/models/management";
import { PriceTimelineDrawer } from "../../features/prices/timeline";

export default function SystemModelEditPage() {
  const { model_id } = useParams();
  const modelId = model_id ?? "";
  const client = useQueryClient();
  const model = useQuery({
    queryKey: ["model", modelId],
    queryFn: ({ signal }) => modelsApi.get(modelId, signal),
    enabled: modelId.length > 0,
  });
  const [enabled, setEnabled] = useState<boolean>();
  const [dirty, setDirty] = useState(false);
  const [timelineDirty, setTimelineDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();

  const blocker = useBlocker(dirty || pending || timelineDirty);
  const enabledValue = enabled ?? model.data?.enabled ?? false;

  useEffect(() => {
    if (!model.data || dirty) return;
    setEnabled(model.data.enabled);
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
      client.invalidateQueries({ queryKey: ["prices"] }),
      client.invalidateQueries({ queryKey: ["pricing-recalc-batches"] }),
      client.invalidateQueries({ queryKey: ["price-timeline"] }),
    ]);
  };

  async function saveMetadata(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      const updated = await modelsApi.update(modelId, {
        enabled: enabled ?? model.data?.enabled ?? false,
      });
      client.setQueryData(["model", modelId], updated);
      setEnabled(updated.enabled);
      await refresh();
      setDirty(false);
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="模型"
        title="编辑模型"
        description="模型元数据与全局价格时间轴分开保存。价格在下方时间轴中按开始位置维护。"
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
          <section className="surface-card p-5">
            <div className="panel-heading">
              <div>
                <h2>模型元数据</h2>
                <p className="muted">价格不在这里修改；价格历史在下方时间轴中维护。</p>
              </div>
            </div>
            <form
              onSubmit={saveMetadata}
              onChange={() => setDirty(true)}
              className="flex flex-col gap-5"
            >
              <div className="grid gap-5 sm:grid-cols-2">
                <Field label="模型 ID">
                  <input className="input rounded-xl" value={modelId} readOnly />
                </Field>
                <Field label="启用模型">
                  <Switch
                    checked={enabledValue}
                    label="启用模型"
                    disabled={pending}
                    onChange={(next) => {
                      setEnabled(next);
                      setDirty(true);
                    }}
                  />
                </Field>
              </div>
              <FormError error={error} />
              <div className="dialog-actions">
                <Button className="rounded-xl" type="submit" disabled={pending || !dirty}>
                  {pending ? "保存中…" : "保存模型元数据"}
                </Button>
              </div>
            </form>
          </section>
          <PriceTimelineDrawer
            inline
            modelId={modelId}
            title={`${modelId} · 全局价格时间轴`}
            onSaved={refresh}
            onDirtyChange={setTimelineDirty}
          />
        </div>
      )}
      <ConfirmDialog
        open={blocker.state === "blocked"}
        title="放弃未保存的模型修改？"
        description="离开后模型元数据或价格时间轴的未发布修改将丢失。"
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
