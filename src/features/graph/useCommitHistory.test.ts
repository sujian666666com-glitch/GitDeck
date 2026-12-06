// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { emitRepoChanged } from "@/lib/events";
import { graphApi } from "./api";
import type { CommitSummary, RepoRefs } from "./types";
import { attachRefLabels, refsFingerprint, useCommitHistory } from "./useCommitHistory";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function commit(hash: string): CommitSummary {
  return { hash, shortHash: hash, parents: [], subject: hash, authorName: "", authorEmail: "", authorTime: 0, refs: [] };
}

it("deduplicates overlapping pages, passes omitRefs, and skips graph_refs on loadMore", async () => {
  const initial = [commit("first"), commit("second")];
  const third = commit("third");
  const last = commit("last");
  const fetchCommits = vi.spyOn(graphApi, "commits")
    .mockResolvedValueOnce({ commits: initial, hasMore: true })
    .mockResolvedValueOnce({ commits: [initial[1], third, third], hasMore: true })
    .mockResolvedValueOnce({ commits: [third], hasMore: true })
    .mockResolvedValueOnce({ commits: [last], hasMore: false });
  const fetchRefs = vi.spyOn(graphApi, "refs").mockResolvedValue({
    head: { branch: "main", hash: "first", detached: false },
    locals: [],
    remotes: [],
    tags: [{ name: "v0.1.0", hash: "last" }],
  });
  const scroll = { current: null };
  const { result } = renderHook(() => useCommitHistory("/repo", true, scroll));
  await waitFor(() => expect(result.current.page?.commits).toEqual(initial));
  expect(fetchCommits).toHaveBeenCalledWith("/repo", expect.objectContaining({ omitRefs: true }));
  for (const nextSkip of [2, 5, 6]) {
    await act(async () => result.current.loadMore());
    expect(fetchCommits).toHaveBeenLastCalledWith("/repo", expect.objectContaining({ skip: nextSkip, omitRefs: true }));
  }
  expect(fetchRefs).toHaveBeenCalledTimes(1);
  expect(result.current.page?.hasMore).toBe(false);
  expect(result.current.page?.commits.map((c) => c.hash)).toEqual(["first", "second", "third", "last"]);
  expect(result.current.page?.commits[3].refs).toEqual([
    { name: "v0.1.0", fullName: "refs/tags/v0.1.0", kind: "tag", isCurrent: false },
  ]);
});

it("attaches ordered ref labels matching Rust ref_labels for attached and detached HEAD", () => {
  const attachedRefs: RepoRefs = {
    head: { branch: "main", hash: "c1", detached: false },
    locals: [
      { name: "aaa", hash: "c1", isCurrent: false, upstream: null, ahead: 0, behind: 0 },
      { name: "main", hash: "c1", isCurrent: true, upstream: "origin/main", ahead: 1, behind: 0 },
    ],
    remotes: [{ name: "origin/topic", remote: "origin", hash: "c1" }],
    tags: [
      { name: "v1", hash: "c1" },
      { name: "v2", hash: "c1" },
    ],
  };
  const [c1, c2] = attachRefLabels([commit("c1"), commit("c2")], attachedRefs);
  expect(c1.refs).toEqual([
    { name: "main", fullName: "refs/heads/main", kind: "local", isCurrent: true },
    { name: "aaa", fullName: "refs/heads/aaa", kind: "local", isCurrent: false },
    { name: "origin/topic", fullName: "refs/remotes/origin/topic", kind: "remote", isCurrent: false },
    { name: "v1", fullName: "refs/tags/v1", kind: "tag", isCurrent: false },
    { name: "v2", fullName: "refs/tags/v2", kind: "tag", isCurrent: false },
  ]);
  expect(c2.refs).toEqual([]);

  const detachedRefs: RepoRefs = {
    head: { branch: null, hash: "c1", detached: true },
    locals: [{ name: "main", hash: "c1", isCurrent: false, upstream: null, ahead: 0, behind: 0 }],
    remotes: [],
    tags: [{ name: "v1", hash: "c1" }],
  };
  const [detached] = attachRefLabels([commit("c1")], detachedRefs);
  expect(detached.refs).toEqual([
    { name: "HEAD", fullName: "HEAD", kind: "head", isCurrent: true },
    { name: "main", fullName: "refs/heads/main", kind: "local", isCurrent: false },
    { name: "v1", fullName: "refs/tags/v1", kind: "tag", isCurrent: false },
  ]);
});

it("skips reloading commits on refresh when refs are unchanged, but reloads on ref change or explicit refresh", async () => {
  const initialRefs: RepoRefs = {
    head: { branch: "main", hash: "c1", detached: false },
    locals: [{ name: "main", hash: "c1", isCurrent: true, upstream: null, ahead: 0, behind: 0 }],
    remotes: [],
    tags: [],
  };
  const updatedRefs: RepoRefs = {
    head: { branch: "main", hash: "c2", detached: false },
    locals: [{ name: "main", hash: "c2", isCurrent: true, upstream: null, ahead: 0, behind: 0 }],
    remotes: [],
    tags: [],
  };
  expect(refsFingerprint(initialRefs)).toBe(refsFingerprint(structuredClone(initialRefs)));
  expect(refsFingerprint(initialRefs)).not.toBe(refsFingerprint(updatedRefs));

  const fetchCommits = vi.spyOn(graphApi, "commits")
    .mockResolvedValueOnce({ commits: [commit("c1")], hasMore: false })
    .mockResolvedValueOnce({ commits: [commit("c2"), commit("c1")], hasMore: false })
    .mockResolvedValueOnce({ commits: [commit("c2"), commit("c1")], hasMore: false });
  const fetchRefs = vi.spyOn(graphApi, "refs")
    .mockResolvedValueOnce(structuredClone(initialRefs))
    .mockResolvedValueOnce(structuredClone(initialRefs))
    .mockResolvedValueOnce(structuredClone(updatedRefs))
    .mockResolvedValueOnce(structuredClone(updatedRefs));

  const scroll = { current: null };
  const { result } = renderHook(() => useCommitHistory("/repo-skip", true, scroll));
  await waitFor(() => expect(result.current.page?.commits.map((c) => c.hash)).toEqual(["c1"]));
  const initialPage = result.current.page;
  expect(fetchCommits).toHaveBeenCalledTimes(1);
  expect(fetchRefs).toHaveBeenCalledTimes(1);

  // Focus / repo-changed refresh with identical refs skips graphApi.commits and keeps page identity.
  await act(async () => emitRepoChanged("/repo-skip", "all"));
  await waitFor(() => expect(fetchRefs).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(result.current.loading).toBeNull());
  expect(fetchCommits).toHaveBeenCalledTimes(1);
  expect(result.current.page).toBe(initialPage);

  // Refresh with changed refs fetches commits and updates page.
  await act(async () => emitRepoChanged("/repo-skip", "all"));
  await waitFor(() => expect(result.current.page?.commits.map((c) => c.hash)).toEqual(["c2", "c1"]));
  expect(fetchRefs).toHaveBeenCalledTimes(3);
  expect(fetchCommits).toHaveBeenCalledTimes(2);

  // Explicit user refresh (mode === "reset") always reloads even when refs are unchanged.
  await act(async () => result.current.refresh());
  await waitFor(() => expect(fetchCommits).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(result.current.loading).toBeNull());
  expect(fetchRefs).toHaveBeenCalledTimes(4);
});
