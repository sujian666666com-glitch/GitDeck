import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useRepoChanged } from "@/lib/events";
import { toAppError } from "@/lib/tauri";
import { graphApi } from "./api";
import { ROW_HEIGHT } from "./layout";
import type { BranchFilter, CommitPage, CommitSummary, RefLabel, RepoRefs } from "./types";

const PAGE_SIZE = 400;
const EMPTY_REFS: RefLabel[] = [];
type LoadMode = "reset" | "refresh" | "more";

interface Snapshot {
  page: CommitPage | null;
  refs: RepoRefs | null;
  nextSkip: number;
}

export function buildRefLabelMap(refs: RepoRefs | null): Map<string, RefLabel[]> {
  const labels = new Map<string, RefLabel[]>();
  if (!refs) return labels;
  const listFor = (hash: string) => {
    let list = labels.get(hash);
    if (!list) {
      list = [];
      labels.set(hash, list);
    }
    return list;
  };
  if (refs.head.detached && refs.head.hash) {
    listFor(refs.head.hash).push({
      name: "HEAD",
      fullName: "HEAD",
      kind: "head",
      isCurrent: true,
    });
  }
  for (const local of refs.locals) {
    const label: RefLabel = {
      name: local.name,
      fullName: `refs/heads/${local.name}`,
      kind: "local",
      isCurrent: local.isCurrent,
    };
    const list = listFor(local.hash);
    if (label.isCurrent) list.unshift(label);
    else list.push(label);
  }
  for (const remote of refs.remotes) {
    listFor(remote.hash).push({
      name: remote.name,
      fullName: `refs/remotes/${remote.name}`,
      kind: "remote",
      isCurrent: false,
    });
  }
  for (const tag of refs.tags) {
    listFor(tag.hash).push({
      name: tag.name,
      fullName: `refs/tags/${tag.name}`,
      kind: "tag",
      isCurrent: false,
    });
  }
  return labels;
}

export function attachRefLabels(commits: CommitSummary[], refs: RepoRefs | null): CommitSummary[] {
  const byHash = buildRefLabelMap(refs);
  return commits.map((commit) => {
    const labels = byHash.get(commit.hash) ?? EMPTY_REFS;
    if (commit.refs.length === 0 && labels.length === 0) return commit;
    return { ...commit, refs: labels };
  });
}

export function refsFingerprint(refs: RepoRefs): string {
  return JSON.stringify([
    refs.head.branch,
    refs.head.hash,
    refs.head.detached,
    refs.locals.map((b) => [b.name, b.hash, b.isCurrent, b.upstream, b.ahead, b.behind]),
    refs.remotes.map((b) => [b.name, b.remote, b.hash]),
    refs.tags.map((t) => [t.name, t.hash]),
  ]);
}

function appendCommits(previous: CommitSummary[], incoming: CommitSummary[]) {
  const seen = new Set(previous.map((commit) => commit.hash));
  const commits = [...previous];
  for (const commit of incoming) {
    if (seen.has(commit.hash)) continue;
    seen.add(commit.hash);
    commits.push(commit);
  }
  return commits;
}

export function useCommitHistory(repoPath: string, active: boolean, scrollRef: RefObject<HTMLDivElement | null>) {
  const [filter, setFilter] = useState<BranchFilter>({ kind: "all" });
  const [data, setData] = useState<Snapshot>({ page: null, refs: null, nextSkip: 0 });
  const [loading, setLoading] = useState<LoadMode | null>(null);
  const [failure, setFailure] = useState<{ mode: LoadMode; message: string } | null>(null);
  const snapshotRef = useRef<Snapshot>(data);
  const lastRefsFingerprint = useRef<string | null>(null);
  const pending = useRef<LoadMode | null>(null);
  const generation = useRef(0);
  const dirty = useRef(true);
  const restoreTop = useRef<number | null>(null);

  function updateSnapshot(next: Snapshot) {
    snapshotRef.current = next;
    setData(next);
  }

  function recordScrollAnchor(previous: CommitSummary[], next: CommitSummary[]) {
    if (!scrollRef.current || previous.length === 0) return;
    const top = scrollRef.current.scrollTop;
    const index = Math.floor(top / ROW_HEIGHT);
    const anchor = previous[index]?.hash;
    const nextIndex = top === 0 || !anchor ? -1 : next.findIndex((commit) => commit.hash === anchor);
    restoreTop.current = nextIndex < 0 ? top : nextIndex * ROW_HEIGHT + (top % ROW_HEIGHT);
  }

  async function load(mode: LoadMode, selected = filter) {
    const current = snapshotRef.current;
    if (mode === "more" && (pending.current !== null || !current.page?.hasMore)) return;
    const request = ++generation.current;
    dirty.current = false;
    pending.current = mode;
    setLoading(mode);
    setFailure(null);
    if (mode === "reset") {
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      updateSnapshot({ ...current, page: null });
    }

    const previous = mode === "reset" ? [] : (current.page?.commits ?? []);
    const skip = mode === "more" ? current.nextSkip : 0;
    try {
      if (mode === "more") {
        const page = await graphApi.commits(repoPath, {
          filter: selected,
          skip,
          limit: PAGE_SIZE,
          omitRefs: true,
        });
        if (generation.current !== request) return;
        const incoming = attachRefLabels(page.commits, current.refs);
        updateSnapshot({
          page: { ...page, commits: appendCommits(previous, incoming) },
          refs: current.refs,
          nextSkip: skip + page.commits.length,
        });
        return;
      }

      if (mode === "refresh" && current.page && current.refs) {
        const refs = await graphApi.refs(repoPath);
        if (generation.current !== request) return;
        const nextFingerprint = refsFingerprint(refs);
        if (nextFingerprint === lastRefsFingerprint.current) return;
        const page = await graphApi.commits(repoPath, {
          filter: selected,
          skip: 0,
          limit: Math.max(PAGE_SIZE, previous.length),
          omitRefs: true,
        });
        if (generation.current !== request) return;
        const commits = attachRefLabels(page.commits, refs);
        recordScrollAnchor(previous, commits);
        lastRefsFingerprint.current = nextFingerprint;
        updateSnapshot({
          page: { ...page, commits },
          refs,
          nextSkip: page.commits.length,
        });
        return;
      }

      const [page, refs] = await Promise.all([
        graphApi.commits(repoPath, {
          filter: selected,
          skip: 0,
          limit: mode === "refresh" ? Math.max(PAGE_SIZE, previous.length) : PAGE_SIZE,
          omitRefs: true,
        }),
        graphApi.refs(repoPath),
      ]);
      if (generation.current !== request) return;
      const commits = attachRefLabels(page.commits, refs);
      if (mode === "refresh") recordScrollAnchor(previous, commits);
      lastRefsFingerprint.current = refsFingerprint(refs);
      updateSnapshot({
        page: { ...page, commits },
        refs,
        nextSkip: page.commits.length,
      });
    } catch (error) {
      if (generation.current !== request) return;
      const failure = toAppError(error);
      if (selected.kind === "ref" && failure.kind === "notFound") {
        // A deleted reference can no longer be used as the active filter.
        const all = { kind: "all" } as const;
        setFilter(all);
        void load("reset", all);
      } else {
        setFailure({ mode, message: failure.message });
      }
    } finally {
      if (generation.current === request) {
        pending.current = null;
        setLoading(null);
      }
    }
  }

  const activate = useEffectEvent(() => {
    if (dirty.current) void load("refresh");
  });

  useEffect(() => {
    if (active) activate();
  }, [active]);

  useLayoutEffect(() => {
    if (restoreTop.current !== null && scrollRef.current) {
      scrollRef.current.scrollTop = restoreTop.current;
      restoreTop.current = null;
    }
  }, [data.page, scrollRef]);

  useRepoChanged(repoPath, (scope) => {
    if (scope === "worktree") return;
    if (active) void load("refresh");
    else dirty.current = true;
  });

  return {
    page: data.page,
    refs: data.refs,
    filter,
    loading,
    failure,
    selectFilter(selected: BranchFilter) {
      setFilter(selected);
      void load("reset", selected);
    },
    refresh: () => void load("reset"),
    loadMore: () => void load("more"),
    retry: () => failure && void load(failure.mode),
  };
}
