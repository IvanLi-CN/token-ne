import { apiRequest } from "../../lib/api";
import { listData } from "../models/api";

export type SystemAPIKeyScope =
  | "upstreams:write"
  | "upstreams:read"
  | "models:fetch"
  | "conversations:write";

export interface SystemAPIKey {
  id: string;
  name: string;
  scopes: SystemAPIKeyScope[];
  created_at: string;
  last_used_at?: string | null;
  revoked_at?: string | null;
}

export interface CreatedSystemAPIKey extends SystemAPIKey {
  key: string;
}

export interface SystemAPIKeyInput {
  name: string;
  scopes: SystemAPIKeyScope[];
}

export const systemAPIKeysApi = {
  list: (signal?: AbortSignal) => listData<SystemAPIKey>("/system-api-keys", signal),
  create: (body: SystemAPIKeyInput) =>
    apiRequest<CreatedSystemAPIKey>("/system-api-keys", { method: "POST", body }),
  revoke: (id: string) =>
    apiRequest<void>(`/system-api-keys/${encodeURIComponent(id)}`, { method: "DELETE" }),
};
