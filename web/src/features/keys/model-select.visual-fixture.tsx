// Test-only, login-free visual fixture. Never imported by the production entry.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { ModelRoute } from "../../lib/api";
import type { Model } from "../models/api";
import { ModelSelect } from "./model-select";
import "../../index.css";

const timestamp = "2026-12-27T00:00:00Z";
const models: Model[] = [
  {
    model_id: "deepseek-v4.1-flash",
    enabled: true,
    shutdown_date: null,
    billing: { input_usd_per_mtok: 1, cached_input_usd_per_mtok: 0.1, output_usd_per_mtok: 2 },
    created_at: timestamp,
    updated_at: timestamp,
  },
  {
    model_id: "deepseek-v4.1-flash-1214",
    enabled: true,
    shutdown_date: null,
    billing: { input_usd_per_mtok: 1, cached_input_usd_per_mtok: 0.1, output_usd_per_mtok: 2 },
    created_at: timestamp,
    updated_at: timestamp,
  },
  {
    model_id: "deepseek-v4.1-flash-slow",
    enabled: true,
    shutdown_date: null,
    billing: { input_usd_per_mtok: 1, cached_input_usd_per_mtok: 0.1, output_usd_per_mtok: 2 },
    created_at: timestamp,
    updated_at: timestamp,
  },
];
const routes: ModelRoute[] = [
  {
    id: "route-1",
    pattern: "deepseek-v4.1-flash",
    match_type: "exact",
    target_model_id: "deepseek-v4.1-flash-1214",
    upstream_id: null,
    position: 0,
    enabled: true,
    description: null,
    created_at: timestamp,
    updated_at: timestamp,
  },
];

function Fixture() {
  const [value, setValue] = useState<string[]>(["deepseek-v4.1-flash"]);
  return (
    <div data-visual-evidence-surface style={{ background: "var(--surface)", padding: 48 }}>
      <div data-visual-evidence-target style={{ width: 560 }}>
        <ModelSelect models={models} routes={routes} value={value} onChange={setValue} />
      </div>
    </div>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<Fixture />);
