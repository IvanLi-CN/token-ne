/**
 * Pinned HUB GraphQL documents (AxonHub v0.9.32 admin surface). Each document is
 * asserted against the response before any value leaves this module; when HUB
 * changes a field the call fails closed instead of writing guessed data.
 */
import { z } from "zod";
import { CompanionError } from "./errors";
import {
  type CreatedHubKey,
  type HubKey,
  type HubKeyProfile,
  type HubProject,
  sanitizeDisplayText,
} from "./schemas";

export const HUB_GRAPHQL_PATH = "/admin/graphql";

export const DOCUMENTS = {
  listKeys: `query HubCompanionListKeys($first: Int!, $after: Cursor) {
  apiKeys(first: $first, after: $after) {
    edges {
      node {
        id
        name
        projectID
        status
        createdAt
        profiles {
          activeProfile
          profiles { name channelIDs channelBindingMode modelIDs }
        }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`,
  createKey: `mutation HubCompanionCreateKey($input: CreateAPIKeyInput!) {
  createAPIKey(input: $input) {
    id
    key
    name
    status
  }
}`,
  pinProfile: `mutation HubCompanionPinProfile($id: ID!, $input: UpdateAPIKeyProfilesInput!) {
  updateAPIKeyProfiles(id: $id, input: $input) {
    id
    profiles {
      activeProfile
      profiles { name channelIDs channelBindingMode modelIDs }
    }
  }
}`,
  updateStatus: `mutation HubCompanionUpdateKeyStatus($id: ID!, $status: APIKeyStatus!) {
  updateAPIKeyStatus(id: $id, status: $status) {
    id
    status
  }
}`,
  archiveKeys: `mutation HubCompanionArchiveKeys($ids: [ID!]!) {
  bulkArchiveAPIKeys(ids: $ids)
}`,
  listProjects: `query HubCompanionListProjects($first: Int!) {
  projects(first: $first) {
    edges { node { id name } }
  }
}`,
} as const;

export function graphqlSchemaError(detail: string): CompanionError {
  return new CompanionError(
    "hub",
    "schema",
    `HUB GraphQL 响应无法识别：${detail}。需要更新 HUB Companion。`,
  );
}

interface GraphQLErrorLike {
  message?: unknown;
}

export function readGraphQLErrors(payload: Record<string, unknown>): string[] {
  const errors = payload.errors;
  if (!Array.isArray(errors)) return [];
  return errors
    .map((entry: GraphQLErrorLike) =>
      typeof entry?.message === "string" ? entry.message.trim() : "未知 GraphQL 错误",
    )
    .filter((message) => message.length > 0);
}

export function classifyGraphQLError(messages: string[], status: number): CompanionError {
  const joined = messages.join("；");
  if (/deny rule|privacy/i.test(joined)) {
    return new CompanionError(
      "hub",
      "forbidden",
      `HUB 权限不足或未选择项目：${joined}`,
      { status },
    );
  }
  if (/already exists|duplicate|conflict|unique/i.test(joined)) {
    return new CompanionError("hub", "conflict", `HUB 拒绝了重复写入：${joined}`, { status });
  }
  if (/unauth|unauthenticated|unauthorized|expired|forbidden|permission|jwt|token(?!-ne)/i.test(joined)) {
    return new CompanionError("hub", "auth", `HUB 会话不可用：${joined}`, { status });
  }
  if (/unknown field|not defined|validation|expected type|cannot query field/i.test(joined)) {
    return new CompanionError("hub", "version", `HUB schema 与脚本固定的查询不一致：${joined}`, {
      status,
    });
  }
  return new CompanionError("hub", "schema", `HUB GraphQL 调用失败：${joined}`, { status });
}

const keyNodeSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  projectID: z.string().nullish(),
  status: z.string().nullish(),
  createdAt: z.string().nullish(),
  profiles: z
    .object({
      activeProfile: z.string().nullish(),
      profiles: z
        .array(
          z.object({
            name: z.string(),
            channelIDs: z.array(z.union([z.number().int(), z.string()])).nullish(),
            channelBindingMode: z.string().nullish(),
            modelIDs: z.array(z.string()).nullish(),
          }),
        )
        .nullish(),
    })
    .nullish(),
});

const listKeysSchema = z.object({
  apiKeys: z
    .object({
      edges: z.array(z.object({ node: keyNodeSchema })).nullish(),
      nodes: z.array(keyNodeSchema).nullish(),
      pageInfo: z
        .object({
          hasNextPage: z.boolean().nullish(),
          endCursor: z.string().nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

export function parseHubKeyNode(input: z.infer<typeof keyNodeSchema>): HubKey {
  return {
    id: input.id,
    name: sanitizeDisplayText(input.name),
    projectId: input.projectID ?? null,
    status: input.status ?? null,
    createdAt: input.createdAt ?? null,
    profile: {
      activeProfile: input.profiles?.activeProfile ?? null,
      profiles: (input.profiles?.profiles ?? []).map((profile) => ({
        name: profile.name,
        channelIds: profile.channelIDs ?? null,
        bindingMode: profile.channelBindingMode ?? null,
        modelIds: profile.modelIDs ?? null,
      })),
    },
  };
}

export interface KeyPage {
  keys: HubKey[];
  hasNextPage: boolean;
  endCursor: string | null;
}

export function parseKeyList(data: unknown): KeyPage {
  const parsed = listKeysSchema.safeParse(data);
  if (!parsed.success) throw graphqlSchemaError("apiKeys 连接结构缺失或字段类型不符");
  const connection = parsed.data.apiKeys;
  if (!connection) throw graphqlSchemaError("响应缺少 apiKeys");
  if (!connection.edges && !connection.nodes) {
    throw graphqlSchemaError("apiKeys 既没有 edges 也没有 nodes，不能当作空列表");
  }
  const nodes = connection.edges?.map((edge) => edge.node) ?? connection.nodes ?? [];
  return {
    keys: nodes.map(parseHubKeyNode),
    hasNextPage: connection.pageInfo?.hasNextPage === true,
    endCursor: connection.pageInfo?.endCursor ?? null,
  };
}

const createKeySchema = z.object({
  createAPIKey: z.object({
    id: z.string().nullish(),
    key: z.string().nullish(),
    name: z.string().nullish(),
    status: z.string().nullish(),
  }),
});

export function parseCreatedKey(data: unknown): CreatedHubKey {
  const parsed = createKeySchema.safeParse(data);
  if (!parsed.success) throw graphqlSchemaError("createAPIKey 未返回 id/key/name");
  const created = parsed.data.createAPIKey;
  const id = created.id?.trim() ?? "";
  const plaintext = created.key?.trim() ?? "";
  const name = created.name?.trim() ?? "";
  if (!id || !plaintext || !name) {
    const fields = `id=${id ? "有" : "缺失"}, key=${plaintext ? "有" : "缺失"}, name=${name ? "有" : "缺失"}`;
    const cleanup = id ? `Key ID：${id}，请在 HUB 中人工归档。` : "HUB 未返回 Key ID，请在 HUB Key 列表中人工核对。";
    throw new CompanionError(
      "hub",
      "schema",
      `createAPIKey 响应缺少必要字段（${fields}），未继续创建上游。${cleanup}`,
    );
  }
  return { id, name, plaintext, status: created.status ?? null };
}

const profileMutationSchema = z.object({
  updateAPIKeyProfiles: z
    .object({
      id: z.string().nullish(),
      profiles: z.object({
        activeProfile: z.string().nullish(),
        profiles: z
          .array(
            z.object({
              name: z.string(),
              channelIDs: z.array(z.union([z.number().int(), z.string()])).nullish(),
              channelBindingMode: z.string().nullish(),
              modelIDs: z.array(z.string()).nullish(),
            }),
          )
          .nullish(),
      }),
    })
    .nullish(),
});

export function parsePinnedProfile(
  data: unknown,
  expected: { profileName: string; modelIds: string[]; channelIds?: number[] },
): HubKeyProfile {
  const parsed = profileMutationSchema.safeParse(data);
  if (!parsed.success) throw graphqlSchemaError("updateAPIKeyProfiles 未返回 profiles");
  const result = parsed.data.updateAPIKeyProfiles;
  if (!result) throw graphqlSchemaError("响应缺少 updateAPIKeyProfiles");
  const profile = {
    activeProfile: result.profiles.activeProfile ?? null,
    profiles: (result.profiles.profiles ?? []).map((entry) => ({
      name: entry.name,
      channelIds: entry.channelIDs ?? null,
      bindingMode: entry.channelBindingMode ?? null,
      modelIds: entry.modelIDs ?? null,
    })),
  };
  if (profile.activeProfile !== expected.profileName) {
    throw new CompanionError(
      "hub",
      "schema",
      `profile 未按预期激活（期望 ${expected.profileName}，实际 ${profile.activeProfile ?? "无"}）。`,
    );
  }
  const active = profile.profiles.find((entry) => entry.name === expected.profileName);
  if (!active) throw graphqlSchemaError(`激活的 profile ${expected.profileName} 不在返回列表中`);
  const expectedChannels = expected.channelIds ?? [];
  if (expectedChannels.length > 0) {
    // HUB echoes channelIDs as [Int!]; accept a local id or a global channel id.
    const echoed = new Set(
      (active.channelIds ?? [])
        .map((id) => {
          const text = String(id).trim();
          const match = /^(?:gid:\/\/axonhub\/Channel\/)?(\d+)$/.exec(text);
          return match ? Number(match[1]) : Number.NaN;
        })
        .filter(Number.isFinite),
    );
    const missingChannels = expectedChannels.filter((id) => !echoed.has(id));
    if (missingChannels.length > 0) {
      throw new CompanionError(
        "hub",
        "schema",
        `profile 回读缺少渠道 ${missingChannels.join(", ")}，未将 Key 交给 token-ne。`,
      );
    }
    if (active.bindingMode !== null && active.bindingMode !== "manual") {
      throw new CompanionError(
        "hub",
        "schema",
        `profile 渠道绑定模式为 ${active.bindingMode}，不是 manual；Key 可能被路由到其他渠道，未将 Key 交给 token-ne。`,
      );
    }
  }
  const pinned = new Set(active.modelIds ?? []);
  const missing = expected.modelIds.filter((modelId) => !pinned.has(modelId));
  if (missing.length > 0) {
    throw new CompanionError(
      "hub",
      "schema",
      `profile 回读缺少模型 ${missing.join(", ")}，未将 Key 交给 token-ne。`,
    );
  }
  return profile;
}

const statusMutationSchema = z.object({
  updateAPIKeyStatus: z.object({ id: z.string(), status: z.string().nullish() }),
});

export function parseStatusResult(data: unknown): { id: string; status: string | null } {
  const parsed = statusMutationSchema.safeParse(data);
  if (!parsed.success) throw graphqlSchemaError("updateAPIKeyStatus 未返回 id/status");
  return { id: parsed.data.updateAPIKeyStatus.id, status: parsed.data.updateAPIKeyStatus.status ?? null };
}

const archiveMutationSchema = z.object({ bulkArchiveAPIKeys: z.unknown() });

export function parseArchiveResult(data: unknown, ids: string[]): void {
  const parsed = archiveMutationSchema.safeParse(data);
  if (!parsed.success) throw graphqlSchemaError("bulkArchiveAPIKeys 响应缺失");
  const value = parsed.data.bulkArchiveAPIKeys;
  if (
    value !== true &&
    !(Array.isArray(value) && value.length === ids.length && value.every((entry) => entry === true))
  ) {
    throw new CompanionError(
      "hub",
      "schema",
      `bulkArchiveAPIKeys 未确认归档 ${ids.length} 个 Key 成功。`,
    );
  }
}

const projectsSchema = z.object({
  projects: z
    .object({
      edges: z.array(z.object({ node: z.object({ id: z.string(), name: z.string() }) })).nullish(),
      nodes: z.array(z.object({ id: z.string(), name: z.string() })).nullish(),
    })
    .nullish(),
});

export function parseProjects(data: unknown): HubProject[] {
  const parsed = projectsSchema.safeParse(data);
  if (!parsed.success) throw graphqlSchemaError("projects 连接结构缺失");
  const connection = parsed.data.projects;
  if (!connection) throw graphqlSchemaError("响应缺少 projects");
  if (!connection.edges && !connection.nodes) {
    throw graphqlSchemaError("projects 既没有 edges 也没有 nodes");
  }
  const nodes = connection.edges?.map((edge) => edge.node) ?? connection.nodes ?? [];
  return nodes.map((node) => ({ id: node.id, name: sanitizeDisplayText(node.name) }));
}
