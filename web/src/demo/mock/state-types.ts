import type { Deployment, Instance, Spool, Version } from "../../features/cores/api";
import type { DownstreamKey } from "../../features/keys/api";
import type { Model } from "../../features/models/api";
import type { ProxySubscription, ProxySubscriptionRun } from "../../features/proxy/api";
import type { ModelAttributionCorrection, RequestSummary } from "../../features/requests/api";
import type { SystemAPIKey } from "../../features/system-api-keys/api";
import type { ScheduledTask } from "../../features/tasks/api";
import type { EgressProxy, Upstream, UpstreamTrash } from "../../features/upstreams/api";
import type {
  AdminUser,
  AuthConfig,
  AuthSettings,
  Feature,
  GeneralSettings,
  Ledger,
  LedgerScopeSummary,
  PriceSnapshotState,
  PriceSyncRun,
  PriceTimeline,
  RecalcBatch,
  RuntimeVersion,
  SourceMapping,
  SourceModel,
  UpstreamEgressSettings,
  UpstreamPolicy,
} from "../../lib/api";
import type { RequestCompressionAlgorithm, RequestCompressionLevel } from "../../lib/compression";
import type { SceneId } from "../scenes";
import type { ShareState } from "../share-state";

export interface MutationRecord {
  at: string;
  method: string;
  path: string;
  label: string;
}

export interface CoresSnapshot {
  versions: Version[];
  instances: Instance[];
  deployments: Deployment[];
}

/**
 * A ledger timeline names its owning ledger, exactly like `store.PriceTimeline`;
 * the Web projection omits the field, so the demo carries it explicitly.
 */
export interface DemoLedgerTimeline extends PriceTimeline {
  ledger_id: string;
}

export interface DemoState {
  scene: SceneId;
  preset: string;
  share: ShareState;
  /** Session gate: only the `session-expired` scene boots closed. */
  authenticated: boolean;
  admin: AdminUser;
  version: RuntimeVersion;
  authConfig: AuthConfig;
  authSettings: AuthSettings;
  /** Effective business timezone view; a demo save flips its source to `database`. */
  generalSettings: GeneralSettings;
  /** Effective upstream egress policy; a demo save flips its source to `database`. */
  upstreamEgress: UpstreamEgressSettings;
  features: Feature[];
  priceSnapshot: PriceSnapshotState;
  priceSnapshotRun: PriceSyncRun;
  priceSourceCatalog: SourceModel[];
  dataPlane: {
    stream_usage_injection: boolean;
    default_request_compression_algorithm: RequestCompressionAlgorithm;
    default_request_compression_level: RequestCompressionLevel;
    affinity_last_resort_max_context_tokens: number;
    affinity_standard_max_context_tokens: number;
  };
  models: Model[];
  upstreams: Upstream[];
  /** Archived upstreams are a separate collection so live reads never see them. */
  archivedUpstreams: UpstreamTrash[];
  egressProxies: EgressProxy[];
  /** 每个档案的凭据身份令牌；明文从不进入列表投影。 */
  egressCredentialTokens: Record<string, unknown>;
  proxySubscriptions: ProxySubscription[];
  /** Full URLs stay in memory; the list projection is domain-masked. */
  proxySubscriptionURLs: Record<string, string>;
  proxyRuns: Record<string, ProxySubscriptionRun[]>;
  scheduledTasks: ScheduledTask[];
  scheduledTaskRuns: ProxySubscriptionRun[];
  policies: UpstreamPolicy[];
  keys: DownstreamKey[];
  systemAPIKeys: SystemAPIKey[];
  cores: CoresSnapshot;
  spool: Spool[];
  requests: RequestSummary[];
  corrections: ModelAttributionCorrection[];
  timelines: Record<string, PriceTimeline>;
  recalcBatches: RecalcBatch[];
  /** Shared price ledgers; archived rows stay in the collection for restore. */
  priceLedgers: Ledger[];
  /** One scope summary list per ledger: the global scope plus overrides. */
  ledgerScopes: Record<string, LedgerScopeSummary[]>;
  /** One at-most-one source mapping list per ledger scope. */
  ledgerMappings: Record<string, SourceMapping[]>;
  /** Ledger-scope timelines keyed by `ledgerTimelineKey(ledger_id, upstream_id)`. */
  ledgerTimelines: Record<string, DemoLedgerTimeline>;
  mutations: MutationRecord[];
  bootAt: number;
  /** Monotonic counter behind create-time ids: a delete never frees an id. */
  nextFixtureSequence: number;
  /** Stable timestamps for generated demo live records, keyed by record id. */
  liveRecordTimes?: Map<number, string>;
  /** Incremented whenever fixture data is rebuilt; affinity mock memory resets with it. */
  dataVersion: number;
}
