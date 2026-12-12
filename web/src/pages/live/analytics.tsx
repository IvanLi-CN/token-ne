import { useSearchParams } from "react-router";
import { PageTitle } from "../../components/primitives";
import { LiveView } from "../../features/live/page";
import StatsPage from "../stats";
import { LiveModeSwitch } from "./controls";

export default function AnalyticsPage() {
  const [params, setParams] = useSearchParams();
  const scope = params.get("scope") === "history" ? "history" : "live";
  const setScope = (next: string) => {
    setParams(
      (current) => {
        const nextParams = new URLSearchParams(current);
        if (next === "live") nextParams.delete("scope");
        else nextParams.set("scope", "history");
        return nextParams;
      },
      { replace: true },
    );
  };
  return (
    <>
      <PageTitle title="分析" />
      <div className="live-page">
        <LiveModeSwitch
          label="分析范围"
          value={scope}
          options={[
            { value: "live", label: "实时" },
            { value: "history", label: "历史" },
          ]}
          onChange={setScope}
        />
        {scope === "history" ? (
          <div className="flex flex-col gap-5">
            <StatsPage embedded />
          </div>
        ) : (
          <LiveView view="insights" />
        )}
      </div>
    </>
  );
}
