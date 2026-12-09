/** The ten billing dimensions every timeline segment and draft edits. */
export const priceFields = [
  ["input_usd_per_mtok", "输入价格"],
  ["cached_input_usd_per_mtok", "缓存输入价格"],
  ["cache_write_usd_per_mtok", "缓存写入价格"],
  ["audio_input_usd_per_mtok", "音频输入价格"],
  ["audio_output_usd_per_mtok", "音频输出价格"],
  ["reasoning_usd_per_mtok", "推理价格"],
  ["image_input_usd_per_mtok", "图像输入价格"],
  ["cached_image_input_usd_per_mtok", "缓存图像输入价格"],
  ["image_output_usd_per_mtok", "图像输出价格"],
  ["output_usd_per_mtok", "输出价格"],
] as const;

export const sourceLabels = { manual: "手工", price_source: "报价源" } as const;
