import { Companion } from "../core/companion";
import { checkHubCompatibility, type HubCompatibility } from "../core/compat";
import { HubClient, HUB_KEY_DISABLED_STATUS } from "../core/hub-client";
import { buildManagedKeyRows, type ManagedKeyRow } from "../core/managed-keys";
import { FlowStore } from "../core/flow";
import { CompanionError, toCompanionError } from "../core/errors";
import { HubHandoff } from "./hub-handoff";
import type { HubListing } from "../core/market";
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

export type PanelTab = "market" | "keys" | "flow" | "settings";

/** One-shot UI intent raised outside React, e.g. by the HUB marketplace click hijack. */
export interface HijackState {
  seq: number;
  open: boolean;
  tab: PanelTab;
  message: string | null;
  recovery: string | null;
  listing: HubListing | null;
  projectId: string | null;
}

export class HijackStore {
  private snapshot: HijackState = {
    seq: 0,
    open: false,
    tab: "market",
    message: null,
    recovery: null,
    listing: null,
    projectId: null,
  };
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly get = (): HijackState => this.snapshot;

  private emit(next: Omit<HijackState, "seq">): void {
    this.snapshot = { ...next, seq: this.snapshot.seq + 1 };
    for (const listener of this.listeners) listener();
  }

  openFlow(): void {
    this.emit({
      open: true,
      tab: "flow",
      message: null,
      recovery: null,
      listing: null,
      projectId: null,
    });
  }

  openSetup(listing: HubListing, projectId: string): void {
    this.emit({
      open: true,
      tab: "market",
      message: null,
      recovery: null,
      listing,
      projectId,
    });
  }

  showProblem(message: string, recovery: string | null, tab: PanelTab = "settings"): void {
    this.emit({ open: true, tab, message, recovery, listing: null, projectId: null });
  }

  clearNotice(): void {
    if (!this.snapshot.message && !this.snapshot.open) return;
    this.emit({
      open: false,
      tab: this.snapshot.tab,
      message: null,
      recovery: null,
      listing: this.snapshot.listing,
      projectId: this.snapshot.projectId,
    });
  }

  clearSetup(): void {
    if (!this.snapshot.listing) return;
    this.emit({
      open: this.snapshot.open,
      tab: this.snapshot.tab,
      message: this.snapshot.message,
      recovery: this.snapshot.recovery,
      listing: null,
      projectId: null,
    });
  }
}

export interface CompanionRuntime {
  companion: Companion;
  hub: HubClient;
  settings: SettingsStore;
  diagnostics: MemoryDiagnostics;
  status: HubStatusStore;
  hijack: HijackStore;
  handoff: HubHandoff;
  buildOrigin: string;
  session: () => HubSessionState;
  projectId: () => string | null;
  validateSystemKey: (key: string) => Promise<void>;
  loadManagedKeys: () => Promise<ManagedKeysLoad>;
  disableHubKey: (keyId: string) => Promise<string | null>;
  archiveHubKey: (keyId: string) => Promise<void>;
  archiveUpstream: (upstreamId: string) => Promise<void>;
  openInTokenNe: (path: string) => string;
}

export function createRuntime(pageWindow: Window): CompanionRuntime {
  const buildOriginValue = buildOrigin();
  const settings = new SettingsStore(gmStore);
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
    origin: () => buildOriginValue,
    systemApiKey: settings.getSystemApiKey,
    diagnostics,
  });
  const companion = new Companion({
    hub,
    tokenne,
    store: new FlowStore(),
    writeAllowed: status.writeAllowed,
    diagnostics,
  });
  const hijack = new HijackStore();
  const handoff = new HubHandoff({
    pageWindow,
    companion,
    // Handoff may carry the HUB LLM Key prefill; it must only target the host
    // pinned by @connect at build time.
    origin: () => buildOriginValue,
  });

  void status.refresh();

  return {
    companion,
    hub,
    settings,
    diagnostics,
    status,
    hijack,
    handoff,
    buildOrigin: buildOriginValue,
    session: () => hubSessionState(pageWindow),
    projectId: () => readHubProjectId(pageWindow),
    validateSystemKey: (key: string) => tokenne.validateSystemKey(key),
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
    archiveUpstream: async (upstreamId: string) => {
      await tokenne.archiveUpstream(upstreamId);
    },
    openInTokenNe: (path: string) => `${buildOriginValue}${path}`,
  };
}
