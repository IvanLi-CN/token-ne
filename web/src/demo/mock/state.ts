import { defaultPreset, type SceneId } from "../scenes";
import { defaultShareState, type ShareState } from "../share-state";
import { adminUser, buildFixtures } from "./fixtures";
import type { DemoState } from "./state-types";

/** Create-time ids start above the seeded index range so they never collide. */
const FIXTURE_SEQUENCE_START = 100;

export function createDemoState(
  scene: SceneId,
  preset: string = defaultPreset(scene),
  share: ShareState = defaultShareState,
): DemoState {
  const bootAt = Date.now();
  return {
    scene,
    preset,
    share: { ...share },
    // Session state belongs to the runtime, not to the fixture rebuild; a
    // rebuild after logout must not silently sign the demo back in.
    authenticated: scene !== "session-expired",
    admin: adminUser(share.persona),
    mutations: [],
    bootAt,
    nextFixtureSequence: FIXTURE_SEQUENCE_START,
    liveRecordTimes: new Map(),
    dataVersion: 0,
    ...buildFixtures(bootAt, scene, share, preset),
  };
}

/** Regenerate fixture data in place, keeping the scene, session and mutation list. */
export function rebuildDemoData(state: DemoState): void {
  const dataVersion = state.dataVersion + 1;
  Object.assign(state, buildFixtures(Date.now(), state.scene, state.share, state.preset));
  state.liveRecordTimes = new Map();
  state.dataVersion = dataVersion;
  state.admin = adminUser(state.share.persona);
}

export { fixtureId, fixturePrefix } from "./fixture-kit";
export { personaUsername } from "./fixtures";
export type { DeployInput, VersionInput } from "./mutations";
export {
  allScheduledTaskRuns,
  applyAuthSettings,
  applyGeneralSettings,
  archiveUpstream,
  createdKey,
  createEgressProxy,
  createKey,
  createModel,
  createProxySubscription,
  createSystemAPIKey,
  createUpstream,
  deployVersion,
  drainInstance,
  egressReferences,
  modelReferences,
  proxySubscriptionBound,
  pruneInstances,
  pullVersion,
  purgeUpstream,
  recordMutation,
  refreshProxySubscription,
  refreshRetentionTask,
  refreshSubscriptionTask,
  registerVersion,
  removeEgressProxy,
  removeKey,
  removeModel,
  removeProxySubscription,
  restoreUpstream,
  revokeSystemAPIKey,
  rollbackDeployment,
  rotateKey,
  setFeature,
  shiftDeployment,
  testEgressProxy,
  updateDemoScheduledTaskSchedule,
  updateEgressProxy,
  updateKey,
  updateModel,
  updatePolicy,
  updateProxySubscription,
  updateUpstream,
} from "./mutations";
export { commitProxyImport, previewProxyImport } from "./proxy-imports";
export type { CoresSnapshot, DemoState, MutationRecord } from "./state-types";
