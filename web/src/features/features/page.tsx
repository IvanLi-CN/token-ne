import { PageTitle } from "../../components/primitives";
import type { Feature } from "../../lib/api";
import {
  FeatureControl,
  FeatureError,
  FeatureLoading,
  useFeatures,
} from "../features/feature-switch";

const sourceLabels: Record<string, string> = {
  database: "数据库",
  default: "默认值",
};

function FeatureList({ features }: { features: Feature[] }) {
  if (features.length === 0) {
    return <p className="muted px-5 py-4 text-sm">暂无功能。</p>;
  }
  return (
    <ul className="divide-y divide-[var(--border-quiet)]">
      {features.map((feature) => (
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
              来源：{sourceLabels[feature.source] ?? feature.source} · revision {feature.revision} ·
              默认{" "}
              {typeof feature.default_value === "boolean"
                ? feature.default_value
                  ? "开启"
                  : "关闭"
                : String(feature.default_value)}
            </p>
            {feature.lifecycle === "experimental" ? (
              <p className="muted mt-2 text-xs">
                实验性 · owner {feature.owner ?? "-"} · 退出条件 {feature.exit_criteria ?? "-"} ·
                到期 {feature.remove_after ?? "-"}
              </p>
            ) : null}
          </div>
          <div className="flex items-center gap-3">
            <FeatureControl feature={feature} />
          </div>
        </li>
      ))}
    </ul>
  );
}

export default function FeaturesPage() {
  const features = useFeatures();
  if (features.isPending) return <FeatureLoading />;
  if (features.isError || !features.data) {
    return <FeatureError error={features.error} onRetry={() => void features.refetch()} />;
  }
  const standard = features.data.filter((feature) => feature.lifecycle === "standard");
  const experimental = features.data.filter((feature) => feature.lifecycle === "experimental");
  return (
    <>
      <PageTitle title="功能" />
      <section className="surface-card" aria-labelledby="standard-features">
        <div className="panel-heading">
          <div>
            <h2 id="standard-features">普通功能</h2>
            <p className="muted">
              功能控件只启用或停用具体能力，不改变导航、页面和设置入口；关闭不会删除数据。
            </p>
          </div>
        </div>
        <FeatureList features={standard} />
      </section>
      <section className="surface-card" aria-labelledby="experimental-features">
        <div className="panel-heading">
          <div>
            <h2 id="experimental-features">实验性功能</h2>
            <p className="muted">实验性功能全量生效，没有百分比；到期前必须转为普通功能或删除。</p>
          </div>
        </div>
        <FeatureList features={experimental} />
      </section>
    </>
  );
}
