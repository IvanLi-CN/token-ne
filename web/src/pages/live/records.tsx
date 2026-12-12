import { useSearchParams } from "react-router";
import { PageTitle } from "../../components/primitives";
import { LiveView } from "../../features/live/page";
import RequestsPage from "../requests";
import { LiveModeSwitch } from "./controls";

export default function RecordsPage() {
  const [params, setParams] = useSearchParams();
  const mode = params.get("mode") === "history" ? "history" : "live";
  const setMode = (next: string) => {
    setParams(
      (current) => {
        const nextParams = new URLSearchParams(current);
        if (next === "live") nextParams.delete("mode");
        else nextParams.set("mode", "history");
        return nextParams;
      },
      { replace: true },
    );
  };
  return (
    <>
      <PageTitle title="记录" />
      <div className="live-page">
        <LiveModeSwitch
          label="记录模式"
          value={mode}
          options={[
            { value: "live", label: "实时" },
            { value: "history", label: "历史" },
          ]}
          onChange={setMode}
        />
        {mode === "history" ? (
          <div className="flex flex-col gap-5">
            <RequestsPage embedded />
          </div>
        ) : (
          <LiveView view="records" />
        )}
      </div>
    </>
  );
}
