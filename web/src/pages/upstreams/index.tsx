import { Navigate, useLocation, useSearchParams } from "react-router";
import { PageTitle } from "../../components/primitives";
import { UpstreamLiveSection } from "../../features/live/panels-performance";
import { useLiveParams } from "../../features/live/params";
import { WindowSelector } from "../../features/live/window-selector";
import UpstreamsList from "../../features/upstreams/page";
import { TierBoard } from "../../features/upstreams/tier-board";
import { LiveModeSwitch } from "../live/controls";

/**
 * The 上游 top-level surface. Its presentation lives in the URL, so a bookmark
 * or a link keeps the operational grid or the management list, and both share
 * the shell's live connection.
 */
export default function UpstreamPage() {
  const [params, setParams] = useSearchParams();
  const liveParams = useLiveParams();
  const location = useLocation();
  const presentationParam = params.get("presentation");
  if (!presentationParam) {
    const nextParams = new URLSearchParams(location.search);
    nextParams.set("presentation", "list");
    const nextSearch = nextParams.toString();
    return (
      <Navigate
        to={{
          pathname: "/upstreams",
          search: nextSearch ? `?${nextSearch}` : "",
          hash: location.hash,
        }}
        replace
      />
    );
  }
  const presentation =
    presentationParam === "list" ? "list" : presentationParam === "model" ? "model" : "live";
  const setPresentation = (next: string) => {
    setParams(
      (current) => {
        const nextParams = new URLSearchParams(current);
        nextParams.set("presentation", next);
        return nextParams;
      },
      { replace: true },
    );
  };
  return (
    <>
      <PageTitle title="上游" />
      <div className="live-page">
        <div className="live-view-toolbar">
          <LiveModeSwitch
            label="上游展示形式"
            value={presentation}
            options={[
              { value: "live", label: "实时" },
              { value: "list", label: "列表" },
              { value: "model", label: "模型" },
            ]}
            onChange={setPresentation}
          />
          {presentation === "live" ? (
            <WindowSelector
              label="上游统计窗口"
              value={liveParams.upstreamWindow}
              onChange={liveParams.setUpstreamWindow}
            />
          ) : null}
        </div>
        {presentation === "live" ? (
          <UpstreamLiveSection />
        ) : presentation === "model" ? (
          <TierBoard />
        ) : (
          <UpstreamsList embedded onPresentationChange={setPresentation} />
        )}
      </div>
    </>
  );
}
