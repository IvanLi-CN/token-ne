import type { SourceModel } from "../../lib/api";

function usd(input: number, output: number) {
  return {
    input_usd_per_mtok: input,
    cached_input_usd_per_mtok: Number((input / 10).toFixed(2)),
    cache_write_usd_per_mtok: null,
    audio_input_usd_per_mtok: null,
    audio_output_usd_per_mtok: null,
    reasoning_usd_per_mtok: null,
    image_input_usd_per_mtok: null,
    cached_image_input_usd_per_mtok: null,
    image_output_usd_per_mtok: null,
    output_usd_per_mtok: output,
    tiers: [],
  };
}

export function buildPriceSourceCatalog(): SourceModel[] {
  return [
    {
      source_model_id: "zhipuai/glm-5.3",
      vendor: "Zhipu AI",
      released_at: "2026-09-12T00:00:00Z",
      deprecated_at: null,
      model_id: "demo-scene-atlas",
      installed: true,
      synced: true,
      billing: usd(0.6, 2.2),
    },
    {
      source_model_id: "zhipuai/glm-5.3-flash",
      vendor: "Zhipu AI",
      released_at: "2026-09-12T00:00:00Z",
      deprecated_at: null,
      model_id: "demo-scene-atlas-mini",
      installed: true,
      synced: true,
      billing: usd(0.1, 0.4),
    },
    {
      source_model_id: "openai/gpt-4o-mini",
      vendor: "OpenAI",
      released_at: "2024-07-18T00:00:00Z",
      deprecated_at: null,
      model_id: "gpt-4o-mini",
      installed: false,
      synced: false,
      billing: usd(0.15, 0.6),
    },
  ];
}
