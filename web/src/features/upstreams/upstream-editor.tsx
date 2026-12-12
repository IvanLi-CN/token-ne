import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Loader2 } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, ErrorState, Spinner } from "../../components/primitives";
import { effectiveRequestCompression, requestCompressionAlgorithmOf } from "../../lib/compression";
import { queryKeys } from "../../lib/query-client";
import { coresApi } from "../cores/api";
import { modelsApi } from "../models/api";
import { Editor, errorMessage } from "../models/management";
import {
  type Capability,
  egressApi,
  type Upstream,
  type UpstreamDraft,
  type UpstreamInput,
  type UpstreamTier,
  upstreamsApi,
} from "./api";
import {
  BindingEditor,
  bindingConflicts,
  flashBindingRow,
  type ModelFetchState,
} from "./binding-editor";
import {
  UpstreamCompatibilitySection,
  UpstreamCompressionSection,
  UpstreamConnectionSection,
  UpstreamEgressSection,
  UpstreamProviderSection,
  UpstreamTimeoutsSection,
} from "./upstream-editor-fields";
import { useUpstreamModelFetch } from "./upstream-editor-model-fetch";
import { UpstreamSaveNotices } from "./upstream-editor-notices";
import { normalizeBaseUrl, useProviderPresetState } from "./upstream-editor-preset";
import {
  buildUpstreamBody,
  createMissingSystemModels,
  fetchLatestCapabilities,
  incompleteRow,
  newSystemModels,
  parseCompatibility,
  rowErrorsFrom,
} from "./upstream-editor-save";

export { timeouts } from "./upstream-editor-fields";

/**
 * The one upstream form, in either shell. `drawer` keeps the list's overlay and
 * its close/discard affordances; `page` renders the same fields inline so a
 * dedicated route can own the whole window (the HUB handoff popup) and close it
 * after a save instead of relying on an overlay that blocks the close.
 */
export function UpstreamFormFrame({
  frame,
  title,
  description,
  onClose,
  dirty,
  pending,
  children,
}: {
  frame: "drawer" | "page";
  title: string;
  description: string;
  onClose: () => void;
  dirty: boolean;
  pending: boolean;
  children: ReactNode;
}) {
  if (frame === "drawer") {
    return (
      <Editor
        drawer
        title={title}
        description={description}
        onClose={onClose}
        pending={pending}
        dirty={dirty}
      >
        {children}
      </Editor>
    );
  }
  return (
    <section className="flex flex-col gap-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold">{title}</h1>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>
        <Button className="rounded-xl" type="button" disabled={pending} onClick={onClose}>
          取消
        </Button>
      </header>
      {children}
    </section>
  );
}

export function UpstreamEditor({
  upstream,
  draft,
  initialCapabilities,
  initialFetch,
  onSubmitOverride,
  lockConnection = false,
  frame = "drawer",
  onClose,
  onSaved,
}: {
  upstream: Upstream | null;
  draft?: UpstreamDraft;
  initialCapabilities?: readonly Capability[];
  initialFetch?: ModelFetchState;
  onSubmitOverride?: (body: UpstreamInput & { api_key: string }) => Promise<void>;
  lockConnection?: boolean;
  /** `drawer` keeps the overlay used by the list; `page` renders the same form inline. */
  frame?: "drawer" | "page";
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const models = useQuery({
    queryKey: queryKeys.models,
    queryFn: ({ signal }) => modelsApi.list(signal),
  });
  const providers = useQuery({
    queryKey: queryKeys.upstreamProviders,
    queryFn: ({ signal }) => upstreamsApi.providers(signal),
  });
  const {
    providerPreset,
    baseUrl,
    authStyle,
    wireProtocol,
    compatibilityText,
    replaceNote,
    changeBaseUrl,
    changeWireProtocol,
    changeCompatibility,
    selectPreset,
    replaceWithPreset,
    preservedFields,
  } = useProviderPresetState({ upstream, draft });
  // 直连是默认值；选中出站代理后保存提交 egress_proxy_id。
  const [egressProxyId, setEgressProxyId] = useState(upstream?.egress_proxy_id ?? "");
  const [compatibilityError, setCompatibilityError] = useState<string>();
  const egressProxies = useQuery({
    queryKey: queryKeys.egressProxies,
    queryFn: ({ signal }) => egressApi.list(signal),
  });
  // 空字符串表示继承；保存时映射回 null。
  const [requestCompression, setRequestCompression] = useState(() => ({
    algorithm: requestCompressionAlgorithmOf(upstream?.request_compression_algorithm) ?? "",
  }));
  const compressionDefaults = useQuery({
    queryKey: queryKeys.dataPlane,
    queryFn: ({ signal }) => coresApi.dataPlane(signal),
  });
  const effectiveCompression = effectiveRequestCompression(
    {
      request_compression_algorithm: requestCompressionAlgorithmOf(requestCompression.algorithm),
    },
    compressionDefaults.data,
  );
  const [capabilities, setCapabilities] = useState<Capability[]>(() => [
    ...(upstream?.models ?? initialCapabilities ?? []),
  ]);
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [revision, setRevision] = useState(upstream?.capabilities_revision);
  const [tier, setTier] = useState<UpstreamTier>(
    upstream?.tier ?? (upstream?.enabled === false ? "disabled" : "standard"),
  );
  const [reloadNote, setReloadNote] = useState("");
  const [leaving, setLeaving] = useState(false);
  // Clear dirty before the route change so the Editor's blocker does not ask a
  // second time after its own discard confirmation.
  useEffect(() => {
    if (leaving) onClose();
  }, [leaving, onClose]);
  function closeEditor() {
    setDirty(false);
    setLeaving(true);
  }
  const { fetchState, toast, invalidateFetch, fetchUpstreamModels } = useUpstreamModelFetch(
    upstream,
    initialFetch,
  );

  const presets = providers.data?.data ?? [];
  const selectedPreset = presets.find((preset) => preset.id === providerPreset);
  const replaceBaseUrl =
    selectedPreset &&
    !lockConnection &&
    normalizeBaseUrl(baseUrl) !== normalizeBaseUrl(selectedPreset.base_url)
      ? () => {
          replaceWithPreset(selectedPreset);
          invalidateFetch();
          setDirty(true);
        }
      : undefined;
  // Field errors the save returned, keyed by binding row index.
  const [rowErrors, setRowErrors] = useState<
    ReadonlyMap<number, { short: string; detail: string }>
  >(new Map());
  // What the failed save already changed, so a half-applied save is never silent.
  const [saveFailure, setSaveFailure] = useState<{ note: string; created: string[] } | null>(null);
  // The draft is the only form this handler may read; never search the document
  // for a form, or a future sibling form silently swallows the request.
  const formRef = useRef<HTMLFormElement>(null);

  async function reloadCapabilities() {
    if (!upstream) return;
    try {
      const latest = await fetchLatestCapabilities(upstream.id, capabilities);
      setCapabilities(latest.models);
      setRevision(latest.revision);
      setError(undefined);
      setDirty(true);
      setReloadNote(latest.note);
    } catch (failure) {
      setError(failure);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setRowErrors(new Map());
    setSaveFailure(null);
    const incomplete = incompleteRow(capabilities);
    if (incomplete) {
      setError(new Error(incomplete));
      return;
    }
    // The store allows each of the two names once per upstream; catching it here
    // keeps the error next to the rows instead of returning from the server.
    const conflicts = bindingConflicts(capabilities);
    if (conflicts.length > 0) {
      setError(new Error("绑定冲突：请先修正标红行。"));
      flashBindingRow(conflicts[0].index);
      return;
    }
    const form = event.currentTarget;
    const data = new FormData(form);
    const compatibility = parseCompatibility(compatibilityText);
    if (compatibility.error !== undefined) {
      setCompatibilityError(compatibility.error);
      setError(undefined);
      return;
    }
    setCompatibilityError(undefined);
    const body = buildUpstreamBody(data, {
      capabilities,
      wireProtocol,
      tier,
      egressProxyId,
      compressionAlgorithm: requestCompression.algorithm,
      revision,
      providerPreset,
      compatibility: compatibility.value ?? null,
    });
    setPending(true);
    setError(undefined);
    try {
      // Secret stays in the password input and this request only, never in React/query state.
      const secret = String(data.get("api_key")) || null;
      const request = () =>
        upstream
          ? upstreamsApi.update(upstream.id, { ...body, api_key: secret })
          : upstreamsApi.create({ ...body, api_key: secret ?? "" });
      (form.elements.namedItem("api_key") as HTMLInputElement).value = "";
      // A typed system model that is still unknown by the time the request goes
      // out becomes a new, switched-off preset.
      const created = await createMissingSystemModels(newSystemModels(capabilities, models.data));
      if ("failure" in created) {
        // Refresh so a retry only creates the remainder, then surface the real
        // server error instead of a self-invented message.
        await models.refetch();
        setSaveFailure({ note: "系统模型创建失败，上游未保存。", created: created.created });
        throw created.failure;
      }
      try {
        if (onSubmitOverride) {
          await onSubmitOverride({ ...body, api_key: secret ?? "" });
        } else {
          await request();
        }
      } catch (failure) {
        // The models above exist even though the upstream was rejected; keep the
        // client list in sync so the retry does not create them again.
        if (created.created.length > 0) await models.refetch();
        setSaveFailure({
          note:
            created.created.length > 0
              ? "上游未保存；下列停用系统模型已创建，可在 Models 里启用或删除："
              : "上游未保存。",
          created: created.created,
        });
        const located = rowErrorsFrom(failure);
        setRowErrors(located);
        const first = [...located.keys()][0];
        if (first !== undefined) flashBindingRow(first);
        throw failure;
      }
      setDirty(false);
      setSaveFailure(null);
      await onSaved();
      closeEditor();
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <UpstreamFormFrame
        frame={frame}
        title={upstream ? "编辑上游" : "创建上游"}
        description="API Key 只写不读；保存时整体替换下面的列表。"
        onClose={closeEditor}
        pending={pending}
        dirty={dirty}
      >
        <form
          ref={formRef}
          onSubmit={submit}
          onChange={() => setDirty(true)}
          className="flex flex-col gap-6"
        >
          <fieldset disabled={pending} className="flex flex-col gap-6">
            <UpstreamProviderSection
              providers={providers}
              value={providerPreset}
              onChange={(next) => {
                selectPreset(next, presets);
                invalidateFetch();
                setCompatibilityError(undefined);
                setDirty(true);
              }}
              disabled={lockConnection || pending}
              preset={selectedPreset}
              preservedFields={selectedPreset ? preservedFields(selectedPreset) : []}
            />
            <UpstreamConnectionSection
              upstream={upstream}
              draft={draft}
              lockConnection={lockConnection}
              baseUrl={baseUrl}
              onBaseUrlChange={changeBaseUrl}
              replaceBaseUrl={replaceBaseUrl}
              replaceNote={replaceNote}
              authStyle={authStyle}
              wireProtocol={wireProtocol}
              onWireProtocolChange={(next) => {
                changeWireProtocol(next);
                setDirty(true);
              }}
              tier={tier}
              onTierChange={(next) => {
                setTier(next);
                setDirty(true);
              }}
              onConnectionChange={invalidateFetch}
            />
            <UpstreamTimeoutsSection upstream={upstream} />
            <UpstreamEgressSection
              proxies={egressProxies}
              value={egressProxyId}
              onChange={(next) => {
                setEgressProxyId(next);
                setDirty(true);
              }}
            />
            <UpstreamCompressionSection
              algorithm={requestCompression.algorithm}
              onAlgorithmChange={(next) => {
                setRequestCompression((current) => ({ ...current, algorithm: next }));
                setDirty(true);
              }}
              defaults={compressionDefaults}
              effective={effectiveCompression}
            />
            {onSubmitOverride ? null : (
              <UpstreamCompatibilitySection
                value={compatibilityText}
                onChange={(next) => {
                  changeCompatibility(next);
                  setCompatibilityError(undefined);
                }}
                error={compatibilityError}
              />
            )}
            {models.isPending ? (
              <Spinner label="正在加载模型选项" />
            ) : models.isError ? (
              <ErrorState
                message={errorMessage(models.error) ?? "模型加载失败"}
                onRetry={() => void models.refetch()}
              />
            ) : (
              <BindingEditor
                models={models.data}
                fetchState={fetchState}
                onFetch={() => {
                  if (formRef.current) void fetchUpstreamModels(formRef.current);
                }}
                value={capabilities}
                onChange={(next) => {
                  setCapabilities(next);
                  setDirty(true);
                  // The owner is editing the row the server rejected; keep the
                  // stale field error from outliving its content.
                  setRowErrors(new Map());
                }}
                rowErrors={rowErrors}
              />
            )}
            <p className="muted">
              先把上游提供的模型加进列表，再在下方为它们选系统模型；系统模型还不存在时，保存会新建一个停用的系统模型。
            </p>
          </fieldset>
          <UpstreamSaveNotices
            error={error}
            saveFailure={saveFailure}
            reloadNote={reloadNote}
            upstream={upstream}
            models={models}
            onReloadCapabilities={() => void reloadCapabilities()}
          />
          <div className="dialog-actions">
            <Button
              className="rounded-xl"
              type="submit"
              disabled={pending || !models.isSuccess || (upstream != null && revision == null)}
            >
              {pending ? "保存中…" : "保存上游"}
            </Button>
          </div>
        </form>
      </UpstreamFormFrame>
      {toast &&
        createPortal(
          <div
            role="status"
            aria-live="polite"
            className="fixed left-1/2 top-6 z-[200] flex -translate-x-1/2 items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm shadow-lg"
          >
            {toast.tone === "loading" ? (
              <Loader2 size={16} className="animate-spin" aria-hidden="true" />
            ) : (
              <CheckCircle2 size={16} className="text-[var(--success)]" aria-hidden="true" />
            )}
            <span>{toast.message}</span>
          </div>,
          document.body,
        )}
    </>
  );
}
