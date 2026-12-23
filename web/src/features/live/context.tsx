import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { LiveTopicName, LiveTopicPayloads, LiveTopicSpec, LiveUnavailable } from "./contract";
import { topicsKey } from "./contract";
import type { LiveEngine, LiveStatus, LiveStreamState, LiveTiming } from "./engine";
import { createLiveEngine, topicStateStale } from "./engine";

const LiveContext = createContext<LiveEngine | null>(null);

// Isolated component tests and storybook-style previews may render a live
// panel without a provider; they get an idle engine instead of a crash.
const idleState: LiveStreamState = {
  status: "connecting",
  now: 0,
  startedAt: null,
  connected: false,
  attempts: 0,
  nextRetryAt: null,
  disconnectedSince: null,
  disconnectReason: null,
  lastMessageAt: null,
  lastFrameAt: null,
  resume: null,
  topics: {},
  announcement: "",
  announcementSeq: 0,
  unauthorized: false,
  stopped: false,
};

const idleEngine: LiveEngine = {
  getState: () => idleState,
  subscribe: () => () => {},
  start: () => {},
  setTopics: () => {},
  reconnect: () => {},
  retryTopic: () => {},
  dispose: () => {},
  topicSpec: () => undefined,
};

export function LiveProvider({
  topics,
  timing,
  children,
}: {
  topics: LiveTopicSpec[];
  timing?: Partial<LiveTiming>;
  children: ReactNode;
}) {
  const [engine] = useState(() => createLiveEngine({ topics, timing }));
  useEffect(() => {
    engine.start();
    return () => engine.dispose();
  }, [engine]);
  const key = topicsKey(topics);
  const topicsRef = useRef(topics);
  topicsRef.current = topics;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the serialized topic identity, not a hook value.
  useEffect(() => {
    engine.setTopics(topicsRef.current);
  }, [engine, key]);
  return <LiveContext.Provider value={engine}>{children}</LiveContext.Provider>;
}

export function useLiveEngine(): LiveEngine {
  return useContext(LiveContext) ?? idleEngine;
}

export function useLive(): LiveStreamState {
  const engine = useLiveEngine();
  return useSyncExternalStore(engine.subscribe, engine.getState, engine.getState);
}

export interface LiveTopicView<T> {
  payload: T | undefined;
  unavailable: LiveUnavailable | null;
  stale: boolean;
  cachedAt: number | null;
  receivedAt: number | null;
  status: LiveStatus;
  loading: boolean;
  reconnect: () => void;
}

/** One topic's latest payload plus its own availability and freshness. */
export function useLiveTopic<T extends LiveTopicName>(
  name: T,
): LiveTopicView<LiveTopicPayloads[T]> {
  const engine = useLiveEngine();
  const state = useLive();
  const topic = state.topics[name];
  return {
    // The frame payload is validated by the contract boundary above; consumers
    // still treat every measurement as optional.
    payload: topic?.payload as LiveTopicPayloads[T] | undefined,
    unavailable: topic?.unavailable ?? null,
    stale: topicStateStale(topic, state),
    cachedAt: topic?.snapshotAt ?? null,
    receivedAt: topic?.receivedAt ?? null,
    status: state.status,
    loading: topic?.payload === undefined && !topic?.unavailable,
    reconnect: () => engine.retryTopic(name),
  };
}
