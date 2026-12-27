import type { ModelRoute } from "../../lib/api";
import { globMatches } from "../../lib/glob";
import type { Model } from "../models/api";

export interface RequestResolution {
  /** Resolved system model ID; null when a matched rule targets a disabled or missing model. */
  resolvedModel: string | null;
  /** The rule that matched; null when resolution fell back to the system model ID. */
  matchedRule: ModelRoute | null;
}

/**
 * Mirrors core `routing::resolve`: upstream scopes in ascending `upstream_id`
 * order, then the global scope, each by `position`; the first match wins and a
 * matched target must be an enabled system model. Unmatched names fall back to
 * the system model ID.
 */
export function resolveRequestedModel(
  requested: string,
  models: Model[],
  routes: ModelRoute[],
): RequestResolution {
  if (!requested.trim() || [...requested].length > 256) {
    return { resolvedModel: null, matchedRule: null };
  }
  const enabled = routes.filter((rule) => rule.enabled);
  const candidates = [...enabled].sort((left, right) => {
    if ((left.upstream_id === null) !== (right.upstream_id === null)) {
      return left.upstream_id === null ? 1 : -1;
    }
    if (left.upstream_id !== right.upstream_id) {
      return (left.upstream_id ?? "") < (right.upstream_id ?? "") ? -1 : 1;
    }
    return left.position - right.position;
  });
  const hit = candidates.find((rule) =>
    rule.match_type === "glob" ? globMatches(rule.pattern, requested) : rule.pattern === requested,
  );
  if (hit) {
    const target = models.find((model) => model.model_id === hit.target_model_id);
    return { resolvedModel: target?.enabled ? target.model_id : null, matchedRule: hit };
  }
  const fallback = models.find((model) => model.model_id === requested);
  return { resolvedModel: fallback?.enabled ? fallback.model_id : null, matchedRule: null };
}
