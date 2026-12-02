import { Companion } from "../core/companion";
import { checkHubCompatibility, type HubCompatibility } from "../core/compat";
import { HubClient, HUB_KEY_DISABLED_STATUS } from "../core/hub-client";
import { buildManagedKeyRows, type ManagedKeyRow } from "../core/managed-keys";
import { FlowStore } from "../core/flow";
import { CompanionError, toCompanionError } from "../core/errors";
import type { HubKey } from "../core/schemas";
import { TokenNeClient } from "../core/tokenne-client";
import type { HubSession } from "../core/ports";
import { buildOrigin } from "./meta";
import {
  createHubTransport,
  gmStore,
  gmTransport,
  hubSessionState,
  MemoryDiagnostics,
  readHubProjectId,
  readHubSession,
  secureSuffix,
  SettingsStore,
  type HubSessionState,
} from "./runtime";

export interface HubStatusSnapshot {
  version: string | null;
  compatibility: HubCompatibility;
  error: string | null;
}

export class HubStatusStore {
  private snapshot: HubStatusSnapshot = {
    version: null,
    compatibility: checkHubCompatibility(null),
    error: null,
  };
  private readonly listeners = new Set<() => void>();

  constructor(private readonly hub: HubClient) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly get = (): HubStatusSnapshot => this.snapshot;

  readonly writeAllowed = (): boolean => this.snapshot.compatibility.writeAllowed;

  async refresh(): Promise<void> {
    try {
      const version = await this.hub.health();
      this.snapshot = {
        version,
        compatibility: checkHubCompatibility(version),
        error: null,
      };
    } catch (error) {
      this.snapshot = {
        version: null,
        compatibility: checkHubCompatibility(null),
        error: toCompanionError(error, "hub").message,
      };
    }
    for (const listener of this.listeners) listener();
  }
}

export interface ManagedKeysLoad {
  rows: ManagedKeyRow[];
  keys: HubKey[];
  hubError: string | null;
  tokenneError: string | null;
}

export interface CompanionRuntime {
  companion: Companion;
  hub: HubClient;
  settings: SettingsStore;
  diagnostics: MemoryDiagnostics;
  status: HubStatusStore;
  buildOrigin: string;
  session: () => HubSessionState;
  loadManagedKeys: () => Promise<ManagedKeysLoad>;
  disableHubKey: (keyId: string) => Promise<string | null>;
  archiveHubKey: (keyId: string) => Promise<void>;
  openInTokenNe: (path: string) => string;
}

export function createRuntime(pageWindow: Window): CompanionRuntime {
  const buildOriginValue = buildOrigin();
  const settings = new SettingsStore(gmStore, buildOriginValue);
  const diagnostics = new MemoryDiagnostics();
  const readSession = (): HubSession | null => readHubSession(pageWindow);
  const hub = new HubClient({
    transport: createHubTransport(pageWindow.fetch.bind(pageWindow)),
    readSession,
    readProjectId: () => readHubProjectId(pageWindow),
    diagnostics,
  });
  const status = new HubStatusStore(hub);
  const tokenne = new TokenNeClient({
    transport: gmTransport,
    origin: settings.getOrigin,
    systemApiKey: settings.getSystemApiKey,
    diagnostics,
  });
  const companion = new Companion({
    hub,
    tokenne,
    store: new FlowStore(),
    randomSuffix: secureSuffix,
    writeAllowed: status.writeAllowed,
    diagnostics,
  });

  void status.refresh();

  return {
    companion,
    hub,
    settings,
    diagnostics,
    status,
    buildOrigin: buildOriginValue,
    session: () => hubSessionState(pageWindow),
    loadManagedKeys: async () => {
      const [keysResult, upstreamsResult] = await Promise.allSettled([
        hub.listKeys(),
        tokenne.listUpstreams(),
      ]);
      const keys = keysResult.status === "fulfilled" ? keysResult.value : [];
      const upstreams = upstreamsResult.status === "fulfilled" ? upstreamsResult.value : [];
      const hubError =
        keysResult.status === "rejected" ? toCompanionError(keysResult.reason, "hub").message : null;
      const tokenneError =
        upstreamsResult.status === "rejected"
          ? toCompanionError(upstreamsResult.reason, "tokenne").message
          : null;
      return {
        rows: buildManagedKeyRows(keys, upstreams),
        keys,
        hubError,
        tokenneError,
      };
    },
    disableHubKey: async (keyId: string) => {
      if (!status.writeAllowed()) {
        throw new CompanionError(
          "flow",
          "version",
          "禁用 HUB LLM Key 已阻止：HUB 版本不在支持范围或尚未确认。",
        );
      }
      const result = await hub.updateStatus(keyId, HUB_KEY_DISABLED_STATUS);
      return result.status;
    },
    archiveHubKey: async (keyId: string) => {
      if (!status.writeAllowed()) {
        throw new CompanionError(
          "flow",
          "version",
          "归档 HUB LLM Key 已阻止：HUB 版本不在支持范围或尚未确认。",
        );
      }
      await hub.archiveKeys([keyId]);
    },
    openInTokenNe: (path: string) => `${settings.getOrigin()}${path}`,
  };
}
