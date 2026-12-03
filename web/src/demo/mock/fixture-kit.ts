import type { DemoState } from "./state-types";

/**
 * Every fixture identifier carries this prefix so the production bundle can be
 * grepped for demo data (REQ-DEMO-009). The `?demo=` value stays unprefixed.
 */
export const fixturePrefix = "demo-scene";

export function fixtureId(kind: string, index?: number): string {
  return `${fixturePrefix}-${kind}${index === undefined ? "" : `-${index + 1}`}`;
}

export function iso(at: number): string {
  return new Date(at).toISOString();
}

export function nextFixtureId(state: DemoState, kind: string): string {
  state.nextFixtureSequence += 1;
  return `${fixturePrefix}-${kind}-${state.nextFixtureSequence}`;
}
