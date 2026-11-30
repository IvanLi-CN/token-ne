import { PageTitle } from "../../components/primitives";
import {
  FeatureError,
  FeatureLoading,
  FeatureSwitch,
  useFeatures,
} from "../features/feature-switch";

const sourceLabels: Record<string, string> = {
  database: "数据库",
  default: "默认值",
};

export default function FeaturesPage() {
  const features = useFeatures();
  if (features.isPending) return <FeatureLoading />;
  if (features.isError || !features.data) {
    return <FeatureError error={features.error} onRetry={() => void features.refetch()} />;
  }
  return (
    <>
      <PageTitle title="功能" />
      <section className="surface-card" aria-labelledby="feature-switches">
        <div className="panel-heading">
          <div>
            <h2 id="feature-switches">产品功能</h2>
            <p className="muted">
              功能开关只启用或停用具体能力，不改变导航、页面和设置入口；关闭不会删除数据。
            </p>
          </div>
        </div>
        <ul className="divide-y divide-[var(--border-quiet)]">
          {features.data.map((feature) => (
            <li
              key={feature.key}
              className="flex flex-wrap items-start justify-between gap-4 px-5 py-4 sm:px-6"
            >
              <div className="min-w-0 max-w-3xl">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-semibold">{feature.name}</h3>
                  <code className="muted text-xs">{feature.key}</code>
                </div>
                <p className="muted mt-1 text-sm">{feature.description}</p>
                <p className="muted mt-2 text-xs">
                  来源：{sourceLabels[feature.source] ?? feature.source} · revision{" "}
                  {feature.revision} · 默认{feature.default_enabled ? "开启" : "关闭"}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <span className="muted text-sm">{feature.enabled ? "已开启" : "已关闭"}</span>
                <FeatureSwitch feature={feature} />
              </div>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
