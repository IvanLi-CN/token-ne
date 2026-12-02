import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { FieldFailure } from "../../components/field-errors";
import { Button, PageHeader, Switch } from "../../components/primitives";
import { modelsApi } from "../../features/models/api";
import { errorMessage, Field, FormError } from "../../features/models/management";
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
  const [enabled, setEnabled] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();

  useEffect(() => {
    if (!model.data) return;
    setEnabled(model.data.enabled);
    setDirty(false);
  }, [model.data]);

  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ["models"] }),
      client.invalidateQueries({ queryKey: ["model", modelId] }),
      client.invalidateQueries({ queryKey: ["prices"] }),
    ]);
  };

  async function saveMetadata(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      await modelsApi.update(modelId, { enabled });
      setDirty(false);
      await refresh();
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
      {!modelId && <FieldFailure error="缺少模型 ID" />}
      {model.isError && (
        <div className="flex flex-col gap-2">
          <FieldFailure error={errorMessage(model.error)} />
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
                    checked={enabled}
                    label="启用模型"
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
          />
        </div>
      )}
    </>
  );
}
