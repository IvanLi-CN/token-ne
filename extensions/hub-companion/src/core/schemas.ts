import { z } from "zod";

/** token-ne contract shapes (openapi.yaml) plus HUB management shapes (AxonHub v0.9.32). */

const hubSourceSchema = z.object({
  type: z.enum(["manual", "hub_companion", "system_api_key"]),
  system_api_key_id: z.string().nullish(),
  system_api_key_name: z.string().nullish(),
  hub_key_id: z.string().nullish(),
  hub_key_name: z.string().nullish(),
  hub_project_id: z.string().nullish(),
  hub_listing_id: z.string().nullish(),
  hub_channel_ids: z.array(z.string()).nullish(),
  hub_model_ids: z.array(z.string()).nullish(),
  imported: z.boolean().nullish(),
});

/** Routing tier shared by an upstream and each of its bindings (openapi.yaml). */
export const upstreamTierSchema = z.enum([
  "primary",
  "standard",
  "last_resort",
  "blocked",
  "disabled",
]);
export type UpstreamTier = z.infer<typeof upstreamTierSchema>;

/** How an upstream picks a member from its egress proxy pool. */
export const egressSelectionSchema = z.enum(["sticky", "lru", "load_balance"]);
export type EgressSelection = z.infer<typeof egressSelectionSchema>;

export const upstreamSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  base_url: z.string().min(1),
  auth_style: z.enum(["bearer", "api_key"]),
  enabled: z.boolean(),
  models: z
    .array(
      z.object({
        upstream_model_id: z.string(),
        model_id: z.string(),
        tier: upstreamTierSchema.nullable(),
      }),
    )
    .nullish(),
  source: hubSourceSchema.nullish(),
});

export type TokenNeUpstream = z.infer<typeof upstreamSchema>;

export const upstreamListSchema = z.object({ data: z.array(upstreamSchema) });
export const modelsFetchSchema = z.object({ data: z.array(z.string()) });
export interface HubKeyProfile {
  activeProfile: string | null;
  profiles: Array<{
    name: string;
    channelIds: Array<string | number> | null;
    /** `manual` is the only mode where channelIds constrain routing. */
    bindingMode: string | null;
    modelIds: string[] | null;
  }>;
}

export interface HubKey {
  id: string;
  name: string;
  projectId: string | null;
  status: string | null;
  createdAt: string | null;
  profile: HubKeyProfile;
}

export interface HubProject {
  id: string;
  name: string;
}

export interface CreatedHubKey {
  id: string;
  name: string;
  /** Plaintext HUB LLM Key; only ever held by the current flow. */
  plaintext: string;
  status: string | null;
}

export function sanitizeDisplayText(value: string | null | undefined): string {
  return (value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
}
