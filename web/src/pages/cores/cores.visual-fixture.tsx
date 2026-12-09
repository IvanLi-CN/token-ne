// Test-only, login-free fixture for the Cores card navigation. Never imported
// by the production entry.
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { AppProviders } from "../../app/providers";
import { routes } from "../../app/router";
import { createQueryClient } from "../../lib/query-client";
import "../../index.css";

const fixtureNow = Date.now();
const stamp = (minutesAgo: number) => new Date(fixtureNow - minutesAgo * 60_000).toISOString();

const versions = Array.from({ length: 12 }, (_, index) => {
  const patch = 12 - index;
  return {
    id: `ver-${String(patch).padStart(3, "0")}`,
    version: `0.0.${patch}`,
    image_ref: `ghcr.io/ivanli-cn/token-ne-core:0.0.${patch}`,
    image_digest: `sha256:${String(patch).padStart(4, "0")}5c8e0a2f4b6d8c1e3a5f`,
    protocol_version: 1,
    config_schema_min: 1,
    config_schema_max: 1,
    created_at: stamp(2_000 - patch * 10),
  };
});

const instances = [
  {
    id: "inst-3",
    version: "0.0.3",
    container_name: "token-ne-core-0-0-3-97dad920-1",
    weight: 50,
    state: "running",
    inflight: 0,
    config_revision_applied: 12,
    config_revision_desired: 15,
    config_source: "control_plane",
    spool_unacked: 0,
    last_heartbeat_at: stamp(2),
  },
  {
    id: "inst-2",
    version: "0.0.1",
    container_name: "token-ne-core",
    weight: 50,
    state: "running",
    inflight: 0,
    config_revision_applied: 12,
    config_revision_desired: 15,
    config_source: "control_plane",
    spool_unacked: 0,
    last_heartbeat_at: stamp(9),
  },
  {
    id: "inst-1",
    version: "0.0.1",
    container_name: "token-ne-core-0-0-1-bb953bd0-1",
    weight: 0,
    state: "stopped",
    inflight: 0,
    config_revision_applied: 12,
    config_revision_desired: 12,
    config_source: "control_plane",
    spool_unacked: 0,
    last_heartbeat_at: stamp(640),
  },
];

const deployments = [
  {
    id: "dep-004",
    from_version: "0.0.1",
    to_version: "0.0.3",
    state: "shifting",
    target_weights: { "inst-3": 50, "inst-2": 50 },
    next_weights: { "inst-3": 100, "inst-2": 0 },
    error: null,
    created_at: stamp(30),
    updated_at: stamp(10),
    weight_history: [
      {
        at: stamp(30),
        weights: { "inst-3": 0, "inst-2": 100 },
      },
      {
        at: stamp(25),
        weights: { "inst-3": 10, "inst-2": 90 },
      },
      {
        at: stamp(20),
        weights: { "inst-3": 50, "inst-2": 50 },
      },
      {
        at: stamp(10),
        weights: { "inst-3": 50, "inst-2": 50 },
      },
    ],
  },
  {
    id: "dep-003",
    from_version: "0.0.1",
    to_version: "0.0.3",
    state: "completed",
    target_weights: { "inst-3": 100, "inst-2": 0 },
    next_weights: null,
    error: null,
    created_at: stamp(58),
    updated_at: stamp(55),
    weight_history: [
      {
        at: stamp(58),
        weights: { "inst-2": 100, "inst-3": 0 },
      },
      {
        at: stamp(57),
        weights: { "inst-2": 90, "inst-3": 10 },
      },
      {
        at: stamp(56),
        weights: { "inst-2": 50, "inst-3": 50 },
      },
      {
        at: stamp(55),
        weights: { "inst-2": 0, "inst-3": 100 },
      },
    ],
  },
  {
    id: "dep-002",
    from_version: null,
    to_version: "0.0.1",
    state: "completed",
    target_weights: { "inst-2": 100 },
    next_weights: null,
    error: null,
    created_at: stamp(985),
    updated_at: stamp(985),
  },
];

const authSettings = {
  revision: 0,
  oidc_enabled: true,
  issuer_url: "https://auth.example.test",
  client_id: "token-ne",
  client_secret_configured: true,
  scopes: ["openid", "profile", "email"],
  binding: {
    issuer: "https://auth.example.test",
    subject: "7f3c2f64-40f5-4d6c-9c3a-0f9f4e6c2a11",
    bound_at: stamp(1440),
  },
  local_login_enabled: true,
  session_ttl_hours: 720,
  effective_source: {
    oidc_enabled: "database",
    issuer_url: "database",
    client_id: "database",
    client_secret: "database",
    scopes: "database",
    local_login_enabled: "database",
    session_ttl_hours: "database",
  },
  updated_at: stamp(1440),
  updated_by: "operator",
};

window.fetch = async (input, init) => {
  const url = new URL(String(input), window.location.origin).pathname;
  if (init?.method && init.method !== "GET") {
    return Response.json(
      {
        error: {
          code: "fixture_read_only",
          message: "视觉测试场景不保存修改",
          request_id: "fixture",
          details: [],
        },
      },
      { status: 422 },
    );
  }
  switch (url) {
    case "/api/auth/me":
      return Response.json({ id: "fixture-admin", username: "operator" });
    case "/api/cores":
      return Response.json({ versions, instances, deployments });
    case "/api/cores/spool":
      return Response.json({ data: [] });
    case "/api/cores/traffic": {
      const now = Date.now();
      return Response.json({
        minutes: 15,
        interval_seconds: 5,
        points: Array.from({ length: 181 }, (_, index) => ({
          at: new Date(now - (180 - index) * 5_000).toISOString(),
          requests: {
            "0.0.3": 10 + (index % 3),
            ...(index < 12 ? { "0.0.2": 1 } : {}),
          },
        })),
      });
    }
    case "/api/data-plane-settings":
      return Response.json({
        stream_usage_injection: true,
        default_request_compression_algorithm: "identity",
        default_request_compression_level: "balanced",
        affinity_last_resort_max_context_tokens: 100_000,
        affinity_standard_max_context_tokens: 50_000,
      });
    case "/api/settings/auth":
      return Response.json(authSettings);
    case "/api/auth/config":
      return Response.json({
        local_login_enabled: true,
        oidc_enabled: true,
        oidc_login_available: true,
      });
    default:
      return Response.json({}, { status: 404 });
  }
};

const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <AppProviders client={createQueryClient()}>
      <RouterProvider router={createMemoryRouter(routes, { initialEntries: ["/system/cores"] })} />
    </AppProviders>,
  );
