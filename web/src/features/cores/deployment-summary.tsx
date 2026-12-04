import { useState } from "react";
import { Link } from "react-router";
import type { AreaRevealShapeProps } from "recharts";
import {
  Area,
  AreaChart,
  AreaRevealShape,
  CartesianGrid,
  Tooltip as ChartTooltip,
  ResponsiveContainer,
  XAxis,
  YAxis,
} from "recharts";
import { StatusBadge } from "../../components/primitives";
import { SegmentedControl } from "../../components/segmented";
import { displayNumber, displayTime } from "../overview/usage";
import type { Deployment, Instance, TrafficSeries, Version } from "./api";
import { compareVersionsDesc, terminalStates } from "./model";
import { coreStatusForVersion, coreStatusLabels, coreStatusTone } from "./status";
import "./deployment-summary.css";

export type DeploymentSummaryModel = {
  active: { version: string; instanceCount: number; weight: number }[];
  inactive: { version: string; state: string; updatedAt: string } | null;
  ongoing: Deployment[];
};

type ChartPoint = { at: string; weights: Map<string, number> };

type StrokePoint = { x?: number | null; y?: number | null };

/**
 * Build the step outline for the buckets that actually have a value. A zero
 * bucket still has a top edge at the cumulative stack height, so drawing the
 * default Area stroke makes an empty series paint over the series below it.
 */
export function areaStrokePath(
  points: ReadonlyArray<StrokePoint>,
  baseLine: AreaRevealShapeProps["baseLine"],
) {
  const tops = points.map((point) =>
    point && Number.isFinite(point.x) && Number.isFinite(point.y)
      ? { x: point.x as number, y: point.y as number }
      : null,
  );
  const bases = Array.isArray(baseLine) ? baseLine : null;
  const hasValue = (index: number) => {
    const top = tops[index];
    if (!top) return false;
    const base = bases?.[index];
    return !base || !Number.isFinite(base.y) || Math.abs(top.y - (base.y as number)) > 0.01;
  };
  let path = "";
  let drawing = false;
  for (let index = 0; index < tops.length; index += 1) {
    const point = tops[index];
    if (!point || !hasValue(index)) {
      drawing = false;
      continue;
    }
    const previous = tops[index - 1];
    if (!drawing) {
      if (previous && !hasValue(index - 1) && Math.abs(previous.y - point.y) > 0.01) {
        path += `M ${point.x} ${previous.y} L ${point.x} ${point.y}`;
      } else {
        path += `M ${point.x} ${point.y}`;
      }
      drawing = true;
    } else if (previous && Math.abs(previous.y - point.y) > 0.01) {
      path += ` L ${point.x} ${point.y}`;
    }
    const next = tops[index + 1];
    if (next) {
      path += ` L ${next.x} ${point.y}`;
      if (!hasValue(index + 1)) {
        path += ` L ${next.x} ${next.y}`;
        drawing = false;
      }
    }
  }
  return path.trim();
}

function DeploymentAreaShape(props: AreaRevealShapeProps) {
  const path = areaStrokePath(props.points ?? [], props.baseLine);
  return (
    <>
      <AreaRevealShape {...props} stroke="none" />
      {path ? (
        <path
          className="recharts-curve recharts-area-curve"
          d={path}
          fill="none"
          stroke={props.stroke}
          strokeWidth={props.strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : null}
    </>
  );
}

const seriesColors = [
  "var(--series-1)",
  "var(--series-2)",
  "var(--series-3)",
  "var(--series-4)",
  "var(--series-5)",
];

function trackColor(index: number) {
  const base = seriesColors[index % seriesColors.length];
  const cycle = Math.floor(index / seriesColors.length);
  return cycle === 0
    ? base
    : `color-mix(in srgb, ${base} ${Math.max(30, 85 - cycle * 12)}%, var(--fg))`;
}

export function summarizeDeployments(
  versions: Version[],
  instances: Instance[],
  deployments: Deployment[],
): DeploymentSummaryModel {
  const active = new Map<string, { instanceCount: number; weight: number }>();
  for (const instance of instances) {
    if (instance.weight <= 0) continue;
    const current = active.get(instance.version) ?? { instanceCount: 0, weight: 0 };
    active.set(instance.version, {
      instanceCount: current.instanceCount + 1,
      weight: current.weight + instance.weight,
    });
  }
  const activeVersions = [...active.entries()]
    .map(([version, value]) => ({ version, ...value }))
    .sort((a, b) => compareVersionsDesc(b.version, a.version));
  const versionById = new Map(versions.map((version) => [version.id, version.version]));
  const resolveVersion = (ref?: string | null) => (ref ? (versionById.get(ref) ?? ref) : null);
  const ongoing = deployments.filter((deployment) => !terminalStates[deployment.state]);
  const ongoingTargets = new Set(ongoing.map((deployment) => deployment.to_version));
  const isAvailable = (version: string | null) =>
    version !== null && !active.has(version) && !ongoingTargets.has(version);

  let inactive: DeploymentSummaryModel["inactive"] = null;
  for (const deployment of deployments) {
    if (deployment.state !== "completed") continue;
    const version = resolveVersion(deployment.from_version);
    if (isAvailable(version)) {
      inactive = {
        version: version as string,
        state: deployment.state,
        updatedAt: deployment.updated_at,
      };
      break;
    }
  }
  if (!inactive) {
    for (const deployment of deployments) {
      if (!terminalStates[deployment.state]) continue;
      if (!isAvailable(deployment.to_version ?? null)) continue;
      inactive = {
        version: deployment.to_version as string,
        state: deployment.state,
        updatedAt: deployment.updated_at,
      };
      break;
    }
  }
  return { active: activeVersions, inactive, ongoing };
}

function samplesFor(deployment: Deployment) {
  if (deployment.weight_history?.length) return deployment.weight_history;
  if (deployment.updated_at && Object.keys(deployment.target_weights).length > 0)
    return [{ at: deployment.updated_at, weights: deployment.target_weights }];
  return [];
}

function groupWeights(
  weights: Record<string, number>,
  instanceVersion: Map<string, string>,
  fallbackVersion: string,
) {
  const grouped = new Map<string, number>();
  for (const [instanceId, weight] of Object.entries(weights)) {
    if (weight <= 0) continue;
    const version = instanceVersion.get(instanceId) ?? fallbackVersion;
    grouped.set(version, (grouped.get(version) ?? 0) + weight);
  }
  return grouped;
}

type DeployTooltipRow = { name?: string; value?: number | string; color?: string };

function DeployTooltip({
  active,
  payload,
  label,
  mode,
  interval,
  configuredShares,
  configuredSharesByLabel,
}: {
  active?: boolean;
  payload?: DeployTooltipRow[];
  label?: string;
  mode: "actual" | "configured";
  interval: number;
  configuredShares?: Map<string, number>;
  configuredSharesByLabel?: Map<string, Map<string, number>>;
}) {
  const snapshotShares = configuredSharesByLabel?.get(label ?? "") ?? configuredShares;
  if (!active) return null;
  const rows = (payload ?? [])
    .map((row) => {
      const name = String(row.name ?? "");
      return {
        name,
        value: Number(row.value ?? 0),
        configured: snapshotShares?.get(name) ?? 0,
        color: row.color ?? "var(--muted)",
      };
    })
    .filter((row) => row.value > 0 || (mode === "actual" && row.configured > 0));
  if (rows.length === 0) return null;
  return (
    <div className="deploy-tooltip">
      <p className="muted text-xs">{label}</p>
      <ul>
        {rows.map((row) => (
          <li key={row.name}>
            <span
              className="deploy-legend-swatch"
              style={{ background: row.color }}
              aria-hidden="true"
            />
            <span className="font-mono text-xs">{row.name}</span>
            <span className="tabular-nums text-xs">
              {mode === "actual"
                ? `${displayNumber(row.value)} 请求 / ${interval}s`
                : `${displayNumber(row.value)}%`}
            </span>
            {mode === "actual" && row.configured > 0 && (
              <span className="muted tabular-nums text-xs">
                设定 {displayNumber(row.configured)}%
              </span>
            )}
          </li>
        ))}
      </ul>
      {mode === "actual" ? (
        <p className="muted text-xs">
          每 {interval}s 快照的完成请求数；百分比为该快照时刻的设定权重
        </p>
      ) : null}
    </div>
  );
}

export function DeploymentSummary({
  versions,
  instances,
  deployments,
  traffic,
}: {
  versions: Version[];
  instances: Instance[];
  deployments: Deployment[];
  traffic?: TrafficSeries;
}) {
  const [metric, setMetric] = useState<"actual" | "configured">("actual");
  const summary = summarizeDeployments(versions, instances, deployments);
  const instanceVersion = new Map(instances.map((instance) => [instance.id, instance.version]));
  const currentWeights = new Map<string, number>();
  for (const instance of instances) {
    if (instance.weight <= 0) continue;
    currentWeights.set(
      instance.version,
      (currentWeights.get(instance.version) ?? 0) + instance.weight,
    );
  }
  const normalizedShares = (weights: Map<string, number>) => {
    const total = [...weights.values()].reduce((sum, weight) => sum + weight, 0);
    const shares = new Map<string, number>();
    for (const [version, weight] of weights) {
      shares.set(version, total > 0 ? (weight / total) * 100 : 0);
    }
    return shares;
  };
  const configuredShares = normalizedShares(currentWeights);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const latestDeployment = deployments[0];
  const latestStart = latestDeployment?.created_at ?? latestDeployment?.updated_at;
  const ongoing = latestDeployment ? !terminalStates[latestDeployment.state] : false;
  const windowStartMs =
    ongoing && latestStart
      ? Math.max(
          nowMs - 7 * 24 * 60 * 60_000,
          Math.min(nowMs - 24 * 60 * 60_000, Date.parse(latestStart)),
        )
      : nowMs - 24 * 60 * 60_000;
  const historySamples = [...deployments]
    .slice(0, 6)
    .reverse()
    .flatMap((deployment) => samplesFor(deployment))
    .filter((sample) => Date.parse(sample.at) >= windowStartMs);
  const hasConfiguredHistory = historySamples.length > 0;
  const configuredByTime = new Map<string, Map<string, number>>();
  for (const sample of historySamples) {
    configuredByTime.set(sample.at, groupWeights(sample.weights, instanceVersion, "未知版本"));
  }
  configuredByTime.set(now, currentWeights);
  const configuredPoints: ChartPoint[] = [...configuredByTime.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .slice(-16)
    .map(([at, weights]) => ({ at, weights: normalizedShares(weights) }));

  const interval = traffic?.interval_seconds ?? 5;
  const actualPoints: ChartPoint[] = (traffic?.points ?? []).map((point) => ({
    at: point.at,
    weights: new Map(Object.entries(point.requests)),
  }));
  const sharesAt = (at: string) => {
    let weights = configuredPoints[0]?.weights ?? currentWeights;
    for (const point of configuredPoints) {
      if (point.at <= at) weights = point.weights;
      else break;
    }
    return normalizedShares(weights);
  };
  const configuredSharesByLabel = new Map<string, Map<string, number>>();
  for (const point of actualPoints) {
    configuredSharesByLabel.set(shortTime(point.at), sharesAt(point.at));
  }
  const hasActual = actualPoints.length > 0;
  const selectedMetric = metric === "actual" && hasActual ? "actual" : "configured";
  const selectedPoints = selectedMetric === "actual" ? actualPoints : configuredPoints;
  const inactiveSummary = summary.inactive;
  const chartVersions = [
    ...new Set([
      ...configuredPoints.flatMap((point) => [...point.weights.keys()]),
      ...actualPoints.flatMap((point) => [...point.weights.keys()]),
      ...summary.active.map((version) => version.version),
      ...(inactiveSummary ? [inactiveSummary.version] : []),
      ...summary.ongoing.flatMap((deployment) =>
        deployment.to_version ? [deployment.to_version] : [],
      ),
    ]),
  ].sort((a, b) => compareVersionsDesc(a, b));
  const chartData = selectedPoints.map(({ at, weights }) => {
    const row: Record<string, string | number> = { label: shortTime(at) };
    chartVersions.forEach((version, index) => {
      row[`v${index}`] = weights.get(version) ?? 0;
    });
    return row;
  });
  const versionById = new Map(versions.map((row) => [row.id, row.version]));
  const activeInstancesByVersion = new Map<string, number>();
  for (const instance of instances) {
    if (instance.weight > 0) {
      activeInstancesByVersion.set(
        instance.version,
        (activeInstancesByVersion.get(instance.version) ?? 0) + 1,
      );
    }
  }
  const latest = selectedPoints.at(-1)?.weights;
  const metricLabel = selectedMetric === "actual" ? "实际请求数" : "配置权重";
  const unit = selectedMetric === "actual" ? `${interval}s 请求数` : "权重";

  return (
    <section id="core-deployments" className="surface-card anchor-card">
      <div className="panel-heading">
        <div>
          <h2>部署进度</h2>
          <p className="muted">
            {hasActual
              ? `实际请求数取最近 ${traffic?.minutes ?? 15} 分钟、每 ${interval} 秒桶的完成数量；长请求会跨桶完成。面积为各版本请求数堆叠，顶部是总数。配置权重取最近 24 小时部署阶段。`
              : "实际流量采样尚未就绪；当前显示最近 24 小时的配置权重。"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {hasActual && (
            <SegmentedControl
              label="部署进度指标"
              value={selectedMetric}
              options={[
                { value: "actual", label: "实际请求数" },
                { value: "configured", label: "配置权重" },
              ]}
              onChange={(value) => setMetric(value as "actual" | "configured")}
            />
          )}
          <Link className="button button-secondary" to="/system/cores/deployments">
            查看全部部署记录
          </Link>
        </div>
      </div>
      <div className="px-4 pb-6 sm:px-6">
        {chartVersions.length > 0 && selectedPoints.length > 0 ? (
          <>
            <div
              className="deploy-chart"
              role="img"
              aria-label={`版本部署时间轴；${metricLabel}；${chartVersions
                .map((version) => {
                  const value = latest?.get(version) ?? 0;
                  return `${version} ${selectedMetric === "actual" ? `${displayNumber(value)} 请求 / ${interval}s` : `${displayNumber(value)}%`}`;
                })
                .join("，")}`}
            >
              <ResponsiveContainer
                width="100%"
                height="100%"
                initialDimension={{ width: 760, height: 220 }}
              >
                <AreaChart data={chartData} margin={{ left: 4, right: 14, top: 12, bottom: 4 }}>
                  <CartesianGrid vertical={false} stroke="var(--border)" />
                  <XAxis
                    dataKey="label"
                    tick={{ fontSize: 11, fill: "var(--muted)" }}
                    minTickGap={24}
                  />
                  <YAxis
                    domain={selectedMetric === "actual" ? [0, "auto"] : [0, 100]}
                    width={52}
                    tick={{ fontSize: 11, fill: "var(--muted)" }}
                    tickFormatter={(value) =>
                      selectedMetric === "actual" ? displayNumber(value) : `${value}%`
                    }
                  />
                  <ChartTooltip
                    filterNull={false}
                    content={
                      <DeployTooltip
                        mode={selectedMetric}
                        interval={interval}
                        configuredShares={configuredShares}
                        configuredSharesByLabel={configuredSharesByLabel}
                      />
                    }
                  />
                  {chartVersions.map((version, index) => {
                    const color = trackColor(index);
                    return (
                      <Area
                        key={version}
                        type="stepAfter"
                        dataKey={`v${index}`}
                        name={version}
                        stackId="weights"
                        stroke={color}
                        fill={color}
                        fillOpacity={0.35}
                        strokeWidth={2}
                        shape={<DeploymentAreaShape />}
                        isAnimationActive={false}
                      />
                    );
                  })}
                </AreaChart>
              </ResponsiveContainer>
            </div>
            <div className="deploy-legend">
              {chartVersions.map((version, index) => {
                const active = (activeInstancesByVersion.get(version) ?? 0) > 0;
                const status = coreStatusForVersion(version, instances, deployments, versionById);
                return (
                  <div key={version} className="deploy-legend-item">
                    <span
                      className="deploy-legend-swatch"
                      style={{ background: trackColor(index) }}
                      aria-hidden="true"
                    />
                    <span className="font-mono text-xs">{version}</span>
                    {active && (
                      <span className="muted tabular-nums text-xs">
                        {activeInstancesByVersion.get(version) ?? 0} 实例
                      </span>
                    )}
                    <StatusBadge tone={coreStatusTone(status)}>
                      {coreStatusLabels[status]}
                    </StatusBadge>
                  </div>
                );
              })}
            </div>
            {selectedMetric === "configured" && !hasConfiguredHistory && (
              <p className="muted text-xs">最近窗口内没有部署阶段权重样本；仅显示当前权重。</p>
            )}
            {selectedMetric === "actual" && (
              <p className="muted text-xs">
                每点是一个 {interval}s
                桶的完成请求数，按阶梯显示、不插值；长请求会跨桶完成。悬停查看设定比例。
              </p>
            )}
            <details className="text-xs">
              <summary className="muted cursor-pointer">查看时间轴数据</summary>
              <div className="table-scroll mt-2 max-h-64 overflow-y-auto">
                <table>
                  <caption>版本部署时间轴</caption>
                  <thead>
                    <tr>
                      <th scope="col">时间</th>
                      <th scope="col">版本</th>
                      <th scope="col">{unit}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedPoints.flatMap(({ at, weights }) =>
                      chartVersions
                        .filter((version) => (weights.get(version) ?? 0) > 0)
                        .map((version) => (
                          <tr key={`${at}-${version}`}>
                            <td>{displayTime(at)}</td>
                            <td>
                              <code>{version}</code>
                            </td>
                            <td className="tabular-nums">
                              {selectedMetric === "actual"
                                ? `${displayNumber(weights.get(version))}`
                                : `${displayNumber(weights.get(version))}%`}
                            </td>
                          </tr>
                        )),
                    )}
                  </tbody>
                </table>
              </div>
            </details>
          </>
        ) : (
          <p className="muted text-sm">
            {hasActual
              ? "暂无实际流量记录。"
              : "实际流量采样尚未就绪；当前显示最近 24 小时的配置权重。"}
          </p>
        )}
      </div>
    </section>
  );
}

const shortTime = (value: string) =>
  new Date(value).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
