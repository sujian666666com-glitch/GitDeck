import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { changesApi } from "@/features/changes/api";
import type { RepoStatus } from "@/features/changes/types";
import { useRepoChanged, type ChangeScope } from "@/lib/events";
import { toAppError, type AppError } from "@/lib/tauri";

export interface RepoStatusSnapshot {
  status: RepoStatus | null;
  error: AppError | null;
  loading: boolean;
}

export interface UseRepoStatusOptions {
  /** 需要响应的仓库变更范围；省略时响应全部范围 */
  scopes?: readonly ChangeScope[];
  /** 刷新失败回调（hadStatus 为 true 表示此前已有有效状态） */
  onError?: (error: AppError, hadStatus: boolean) => void;
}

export interface UseRepoStatusResult extends RepoStatusSnapshot {
  refresh: () => Promise<RepoStatus | null>;
}

interface RepoStatusEntry {
  snapshot: RepoStatusSnapshot;
  seq: number;
  inFlight: Promise<RepoStatus | null> | null;
  inFlightThisTurn: boolean;
  subscribers: Set<() => void>;
  errorListeners: Set<(error: AppError, hadStatus: boolean) => void>;
}

const INITIAL_SNAPSHOT: RepoStatusSnapshot = {
  status: null,
  error: null,
  loading: true,
};

const entries = new Map<string, RepoStatusEntry>();

function getOrCreateEntry(repoPath: string): RepoStatusEntry {
  let entry = entries.get(repoPath);
  if (!entry) {
    entry = {
      snapshot: INITIAL_SNAPSHOT,
      seq: 0,
      inFlight: null,
      inFlightThisTurn: false,
      subscribers: new Set(),
      errorListeners: new Set(),
    };
    entries.set(repoPath, entry);
  }
  return entry;
}

function updateSnapshot(entry: RepoStatusEntry, next: RepoStatusSnapshot): void {
  const prev = entry.snapshot;
  if (prev.status === next.status && prev.error === next.error && prev.loading === next.loading) {
    return;
  }
  entry.snapshot = next;
  for (const listener of [...entry.subscribers]) {
    listener();
  }
}

function getSnapshot(repoPath: string): RepoStatusSnapshot {
  return entries.get(repoPath)?.snapshot ?? INITIAL_SNAPSHOT;
}

/**
 * 共享仓库状态拉取入口：
 * - `force: false`（挂载初始化）：复用在途请求或已缓存状态；
 * - `force: true`（事件/轮询/手动重试）：合并同一事件循环内的重复触发，
 *   但允许后续新事件覆盖更早的在途请求，并通过递增序号丢弃过期响应。
 */
export function fetchRepoStatus(
  repoPath: string,
  options?: { force?: boolean },
): Promise<RepoStatus | null> {
  const force = options?.force ?? true;
  const entry = getOrCreateEntry(repoPath);

  if (!force) {
    if (entry.inFlight) return entry.inFlight;
    if (entry.snapshot.status !== null) return Promise.resolve(entry.snapshot.status);
  } else if (entry.inFlight && entry.inFlightThisTurn) {
    return entry.inFlight;
  }

  const id = ++entry.seq;
  entry.inFlightThisTurn = true;
  queueMicrotask(() => {
    entry.inFlightThisTurn = false;
  });

  if (entry.snapshot.status === null) {
    updateSnapshot(entry, { status: null, error: null, loading: true });
  }

  const promise = changesApi
    .status(repoPath)
    .then((res) => {
      if (entries.get(repoPath) !== entry || id !== entry.seq) {
        return res;
      }
      entry.inFlight = null;
      updateSnapshot(entry, { status: res, error: null, loading: false });
      return res;
    })
    .catch((err: unknown) => {
      if (entries.get(repoPath) !== entry || id !== entry.seq) {
        return null;
      }
      entry.inFlight = null;
      const appErr = toAppError(err);
      const hadStatus = entry.snapshot.status !== null;
      updateSnapshot(entry, {
        status: entry.snapshot.status,
        error: appErr,
        loading: false,
      });
      for (const listener of [...entry.errorListeners]) {
        listener(appErr, hadStatus);
      }
      return null;
    });

  entry.inFlight = promise;
  return promise;
}

/** 仅供测试清理缓存 */
export function resetRepoStatusStore(): void {
  for (const entry of entries.values()) {
    entry.seq++;
  }
  entries.clear();
}

/**
 * 订阅指定仓库的共享 `RepoStatus`（SyncActions 与 ChangesView 共用同一缓存与在途请求）。
 */
export function useRepoStatus(
  repoPath: string,
  options?: UseRepoStatusOptions,
): UseRepoStatusResult {
  const scopesRef = useRef(options?.scopes);
  const onErrorRef = useRef(options?.onError);
  useLayoutEffect(() => {
    scopesRef.current = options?.scopes;
    onErrorRef.current = options?.onError;
  });

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const entry = getOrCreateEntry(repoPath);
      entry.subscribers.add(onStoreChange);
      const errorListener = (error: AppError, hadStatus: boolean) => {
        onErrorRef.current?.(error, hadStatus);
      };
      entry.errorListeners.add(errorListener);
      return () => {
        entry.subscribers.delete(onStoreChange);
        entry.errorListeners.delete(errorListener);
        if (entry.subscribers.size === 0 && entries.get(repoPath) === entry) {
          entry.seq++;
          entries.delete(repoPath);
        }
      };
    },
    [repoPath],
  );

  const snapshot = useSyncExternalStore(
    subscribe,
    () => getSnapshot(repoPath),
    () => INITIAL_SNAPSHOT,
  );

  useEffect(() => {
    void fetchRepoStatus(repoPath, { force: false });
  }, [repoPath]);

  useRepoChanged(repoPath, (scope) => {
    const scopes = scopesRef.current;
    if (!scopes || scopes.includes(scope)) {
      void fetchRepoStatus(repoPath, { force: true });
    }
  });

  const refresh = useCallback(() => fetchRepoStatus(repoPath, { force: true }), [repoPath]);

  return {
    status: snapshot.status,
    error: snapshot.error,
    loading: snapshot.loading,
    refresh,
  };
}
