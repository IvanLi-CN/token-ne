import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useMatch, useNavigate } from "react-router";
import { ErrorState, PageHeader, PageTitle, Spinner } from "../../components/primitives";
import { queryKeys } from "../../lib/query-client";
import { type Capability, type UpstreamDraft, upstreamsApi } from "./api";
import type { ModelFetchState } from "./binding-editor";
import { useHubHandoff } from "./hub-handoff";
import { UpstreamEditor } from "./upstream-editor";

/**
 * The upstream form as a page, for the window HUB Companion opens.
 *
 * Routes: `/upstreams/hub-handoff/new` and `/upstreams/hub-handoff/:upstream_id/edit`.
 * The site's own `/upstreams/new` and `/upstreams/:upstream_id/edit` keep their
 * drawer; this page exists so the handoff window can own its window and close
 * itself once the save is confirmed.
 */
export default function UpstreamHubHandoffPage() {
  const client = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const createMatch = useMatch("/upstreams/hub-handoff/new");
  const editMatch = useMatch("/upstreams/hub-handoff/:upstream_id/edit");
  const locationState = location.state as {
    upstreamDraft?: UpstreamDraft;
    initialCapabilities?: readonly Capability[];
    initialFetchState?: ModelFetchState;
  } | null;

  const handoff = useHubHandoff(Boolean(createMatch));
  const draft = handoff.prefill
    ? {
        name: handoff.prefill.name,
        base_url: handoff.prefill.base_url,
        api_key: handoff.prefill.api_key,
      }
    : locationState?.upstreamDraft;
  const initialCapabilities = handoff.prefill?.capabilities ?? locationState?.initialCapabilities;
  const initialFetchState = handoff.prefill
    ? { status: "success" as const, models: handoff.prefill.candidates, at: Date.now() }
    : locationState?.initialFetchState;

  const upstreamId = editMatch?.params.upstream_id;
  const upstreams = useQuery({
    queryKey: queryKeys.upstreams,
    queryFn: ({ signal }) => upstreamsApi.list(signal),
    enabled: Boolean(upstreamId),
  });
  const editing = upstreamId
    ? upstreams.data?.find((upstream) => upstream.id === upstreamId)
    : undefined;

  const leave = () => {
    // `close()` is the handoff cancel path: without a handoff it would post a
    // cancel for no flow and close a window it did not open.
    // Keyed like the editor's handoff props: the hook only arms on the create
    // route, so an edit URL carrying `?hub_handoff=` must navigate, not close.
    if (createMatch && handoff.handoffId) handoff.close();
    else void navigate("/upstreams", { replace: true });
  };

  if (!createMatch && !editMatch) {
    return <ErrorState message="未知的上游表单路由。" />;
  }
  if (editMatch && upstreams.isError) {
    return <ErrorState message="上游加载失败。" onRetry={() => void upstreams.refetch()} />;
  }
  if (createMatch && handoff.handoffId && !handoff.prefill) {
    // `PageHeader` and `PageTitle` both emit `#page-title`; rendering them
    // together would duplicate the id and point focus at the hidden one.
    if (handoff.error) {
      return (
        <PageHeader eyebrow="Upstreams" title="无法获取上游配置" description={handoff.error} />
      );
    }
    return (
      <>
        <PageTitle title="上游配置" />
        <Spinner label="正在等待 HUB Companion 预填信息" />
      </>
    );
  }
  if (editMatch && upstreams.isSuccess && !editing) {
    // Create mode would silently add a second upstream for a stale or archived id.
    return (
      <>
        <PageTitle title="上游配置" />
        <ErrorState message="该上游不存在或已归档；请回到 HUB Companion 重新选择。" />
      </>
    );
  }
  if (editMatch && upstreams.isLoading) {
    return (
      <>
        <PageTitle title="上游配置" />
        <Spinner label="正在加载上游信息" />
      </>
    );
  }

  return (
    <>
      <PageHeader
        eyebrow="Upstreams"
        title={createMatch ? "创建上游" : "编辑上游"}
        description="API Key 只写不读；保存时整体替换下面的列表。"
      />
      <UpstreamEditor
        key={location.key}
        frame="page"
        upstream={createMatch ? null : (editing ?? null)}
        draft={createMatch ? draft : undefined}
        initialCapabilities={createMatch ? initialCapabilities : undefined}
        initialFetch={initialFetchState}
        onSubmitOverride={createMatch && handoff.handoffId ? handoff.submit : undefined}
        lockConnection={Boolean(createMatch && handoff.handoffId)}
        onClose={leave}
        onSaved={
          createMatch && handoff.handoffId
            ? async () => {
                handoff.settle();
              }
            : async () => {
                await client.invalidateQueries({ queryKey: queryKeys.upstreams });
                void navigate("/upstreams", { replace: true });
              }
        }
      />
    </>
  );
}
