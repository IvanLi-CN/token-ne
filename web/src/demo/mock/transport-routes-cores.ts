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
      };
      const compressionChanged =
        state.dataPlane.default_request_compression_algorithm !==
          before.default_request_compression_algorithm ||
        state.dataPlane.default_request_compression_level !==
          before.default_request_compression_level;
      return {
        response: json(state.dataPlane),
        label: compressionChanged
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
