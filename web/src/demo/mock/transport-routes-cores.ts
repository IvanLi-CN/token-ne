import {
  createKey,
  type DeployInput,
  deployVersion,
  drainInstance,
  pruneInstances,
  pullVersion,
  registerVersion,
  removeKey,
  rollbackDeployment,
  rotateKey,
  shiftDeployment,
  updateKey,
  type VersionInput,
} from "./mutations";
import type { DemoState } from "./state-types";
import { failure, json, notFound, type Route } from "./transport-http";

export const coreRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/downstream-keys$/,
    handler: (state) => json({ data: state.keys }),
  },
  {
    method: "POST",
    pattern: /^\/downstream-keys$/,
    handler: (state, call) => {
      const body = call.body as Parameters<typeof createKey>[1];
      return {
        response: json(createKey(state, body), 201),
        label: `创建 Key ${body.name}`,
      };
    },
  },
  {
    method: "PUT",
    pattern: /^\/downstream-keys\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const updated = updateKey(state, id, call.body as Parameters<typeof updateKey>[2]);
      return updated
        ? { response: json(updated), label: `更新 Key ${updated.name}` }
        : notFound("Key");
    },
  },
  {
    method: "POST",
    pattern: /^\/downstream-keys\/([^/]+)\/rotate$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const rotated = rotateKey(state, id);
      return rotated
        ? { response: json(rotated), label: `轮换 Key ${rotated.name}` }
        : notFound("Key");
    },
  },
  {
    method: "DELETE",
    pattern: /^\/downstream-keys\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      return removeKey(state, id)
        ? { response: new Response(null, { status: 204 }), label: `删除 Key ${id}` }
        : notFound("Key");
    },
  },
  {
    method: "GET",
    pattern: /^\/cores$/,
    handler: (state) => json(state.cores),
  },
  {
    method: "GET",
    pattern: /^\/cores\/traffic$/,
    handler: (state) => {
      const now = Date.now();
      const interval = 5;
      const minutes = 15;
      const points: { at: string; requests: Record<string, number> }[] = [];
      const buckets = (minutes * 60) / interval;
      const deployment = [...state.cores.deployments].sort(
        (left, right) =>
          Date.parse(right.updated_at || right.created_at || "") -
          Date.parse(left.updated_at || left.created_at || ""),
      )[0];
      const history = [...(deployment?.weight_history ?? [])].sort((left, right) =>
        left.at.localeCompare(right.at),
      );
      const instanceVersion = new Map(
        state.cores.instances.map((instance) => [instance.id, instance.version]),
      );
      const currentWeights = Object.fromEntries(
        state.cores.instances
          .filter((instance) => instance.weight > 0)
          .map((instance) => [instance.id, instance.weight]),
      );
      const sharesFor = (weights: Record<string, number>) => {
        const totals = new Map<string, number>();
        for (const [instanceId, weight] of Object.entries(weights)) {
          const version = instanceVersion.get(instanceId);
          if (version) totals.set(version, (totals.get(version) ?? 0) + weight);
        }
        const total = [...totals.values()].reduce((sum, weight) => sum + weight, 0);
        return new Map(
          [...totals.entries()].map(([version, weight]) => [
            version,
            total > 0 ? weight / total : 0,
          ]),
        );
      };
      const currentShares = sharesFor(currentWeights);
      const sharesAt = (at: string) => {
        if (history.length === 0) return currentShares;
        let sample = history[0];
        for (const candidate of history) {
          if (candidate.at <= at) sample = candidate;
          else break;
        }
        return sharesFor(sample.weights);
      };
      const versions = new Set(currentShares.keys());
      for (const sample of history) {
        for (const version of sharesFor(sample.weights).keys()) versions.add(version);
      }
      const admission = new Map([...versions].map((version) => [version, [] as number[]]));
      for (let index = 0; index < buckets; index += 1) {
        const at = new Date(now - (buckets - 1 - index) * interval * 1_000).toISOString();
        const shares = sharesAt(at);
        const total = 20 + ((index % 5) - 2) * 0.2;
        for (const version of versions) {
          admission.get(version)?.push(total * (shares.get(version) ?? 0));
        }
      }
      const completionBuckets = 18;
      for (let index = 0; index < buckets; index += 1) {
        const requests: Record<string, number> = {};
        for (const version of versions) {
          let admitted = 0;
          let count = 0;
          for (let offset = 0; offset < completionBuckets && index - offset >= 0; offset += 1) {
            admitted += admission.get(version)?.[index - offset] ?? 0;
            count += 1;
          }
          requests[version] = Math.round(admitted / count);
        }
        points.push({
          at: new Date(now - (buckets - 1 - index) * interval * 1_000).toISOString(),
          requests,
        });
      }
      return json({ minutes, interval_seconds: interval, points });
    },
  },
  {
    method: "GET",
    pattern: /^\/cores\/spool$/,
    handler: (state) => json({ data: state.spool }),
  },
  {
    method: "GET",
    pattern: /^\/data-plane-settings$/,
    handler: (state) => json(state.dataPlane),
  },
  {
    method: "PUT",
    pattern: /^\/data-plane-settings$/,
    handler: (state, call) => {
      const body = call.body as Partial<DemoState["dataPlane"]>;
      const before = state.dataPlane;
      state.dataPlane = {
        stream_usage_injection: Boolean(body.stream_usage_injection),
        default_request_compression_algorithm:
          body.default_request_compression_algorithm ??
          before.default_request_compression_algorithm,
        default_request_compression_level:
          body.default_request_compression_level ?? before.default_request_compression_level,
        affinity_last_resort_max_context_tokens:
          body.affinity_last_resort_max_context_tokens ??
          before.affinity_last_resort_max_context_tokens,
        affinity_standard_max_context_tokens:
          body.affinity_standard_max_context_tokens ?? before.affinity_standard_max_context_tokens,
      };
      const compressionChanged =
        state.dataPlane.default_request_compression_algorithm !==
          before.default_request_compression_algorithm ||
        state.dataPlane.default_request_compression_level !==
          before.default_request_compression_level;
      const affinityChanged =
        state.dataPlane.affinity_last_resort_max_context_tokens !==
          before.affinity_last_resort_max_context_tokens ||
        state.dataPlane.affinity_standard_max_context_tokens !==
          before.affinity_standard_max_context_tokens;
      return {
        response: json(state.dataPlane),
        label: affinityChanged
          ? "亲和档位偏好已更新"
          : compressionChanged
            ? `请求压缩默认值 ${state.dataPlane.default_request_compression_algorithm} + ${state.dataPlane.default_request_compression_level}`
            : `流式 usage 注入 ${state.dataPlane.stream_usage_injection ? "开启" : "关闭"}`,
      };
    },
  },
  {
    method: "POST",
    pattern: /^\/cores\/versions$/,
    handler: (state, call) => {
      const version = registerVersion(state, call.body as VersionInput);
      return { response: json(version, 201), label: `登记版本 ${version.version}` };
    },
  },
  {
    method: "POST",
    pattern: /^\/cores\/versions\/([^/]+)\/pull$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[3]);
      const version = pullVersion(state, id);
      return version
        ? { response: json(version), label: `拉取镜像 ${version.version}` }
        : notFound("核心版本");
    },
  },
  {
    method: "POST",
    pattern: /^\/cores\/deploy$/,
    handler: (state, call) => {
      const deployment = deployVersion(state, call.body as DeployInput);
      return { response: json(deployment, 201), label: `部署 ${deployment.to_version}` };
    },
  },
  {
    method: "POST",
    pattern: /^\/cores\/deployments\/([^/]+)\/(shift|rollback)$/,
    handler: (state, call) => {
      const [, id, action] =
        call.path.match(/^\/cores\/deployments\/([^/]+)\/(shift|rollback)$/) ?? [];
      const target = decodeURIComponent(id ?? "");
      if (action === "rollback") {
        const deployment = rollbackDeployment(state, target);
        return deployment
          ? { response: json(deployment), label: "回滚部署" }
          : notFound("部署记录");
      }
      const body = call.body as { weights: Record<string, number> };
      const deployment = shiftDeployment(state, target, body.weights ?? {});
      return deployment
        ? { response: json(deployment), label: "切换部署权重" }
        : notFound("部署记录");
    },
  },
  {
    method: "POST",
    pattern: /^\/cores\/instances\/([^/]+)\/drain$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[3]);
      const body = call.body as { force?: boolean };
      const instance = drainInstance(state, id, Boolean(body.force));
      return instance
        ? { response: json(instance), label: `排水实例 ${instance.container_name}` }
        : notFound("核心实例");
    },
  },
  {
    method: "POST",
    pattern: /^\/cores\/prune$/,
    handler: (state, call) => {
      const body = call.body as { instance_ids: string[] };
      const pruned = pruneInstances(state, body.instance_ids ?? []);
      return pruned
        ? { response: json({ pruned }), label: `清理实例 ${pruned.join("、")}` }
        : failure(409, "instance_not_prunable", "仅可清理已停止且权重为 0 的实例。");
    },
  },
];
