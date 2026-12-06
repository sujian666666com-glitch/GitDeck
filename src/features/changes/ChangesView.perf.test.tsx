// @vitest-environment jsdom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Tooltip } from "radix-ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHANGES_VIRTUALIZE_THRESHOLD, ChangesView } from "./ChangesView";
import { SyncActions } from "./SyncActions";
import type { RepoStatus } from "./types";
import { resetRepoStatusStore } from "./useRepoStatus";
import type { FileDiff } from "@/lib/diff";
import { emitRepoChanged } from "@/lib/events";
import * as format from "@/lib/format";

function makeStatus(overrides?: Partial<RepoStatus>): RepoStatus {
  return {
    branch: "main",
    headHash: "1111111111111111111111111111111111111111",
    upstream: "origin/main",
    ahead: 1,
    behind: 0,
    hasRemote: true,
    unreadablePaths: 0,
    staged: [],
    unstaged: [{ path: "src/app.ts", oldPath: null, kind: "modified" }],
    conflicted: [],
    operation: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(600);
});

afterEach(() => {
  cleanup();
  clearMocks();
  resetRepoStatusStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("RepoStatus 共享与轮询优化", () => {
  it("SyncActions 与 ChangesView 共享同一 RepoStatus，挂载与事件均去重为单次 IPC", async () => {
    const repo = "/test/shared-status";
    let status = makeStatus({ ahead: 2 });
    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>((cmd) => {
      if (cmd === "changes_status") return status;
      throw new Error(`unexpected cmd: ${cmd}`);
    });
    mockIPC(invoke);

    render(
      <Tooltip.Provider>
        <SyncActions repoPath={repo} />
        <ChangesView repoPath={repo} active showChanges={() => {}} />
      </Tooltip.Provider>,
    );

    expect(await screen.findByText("app.ts")).toBeTruthy();
    expect(screen.getByText("↑2")).toBeTruthy();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "changes_status")).toHaveLength(1);

    // 触发仓库变更事件，两组件同时监听但应合并为一次 IPC 调用
    status = makeStatus({
      ahead: 3,
      unstaged: [{ path: "src/next.ts", oldPath: null, kind: "modified" }],
    });
    act(() => {
      emitRepoChanged(repo, "all");
    });

    expect(await screen.findByText("next.ts")).toBeTruthy();
    expect(screen.getByText("↑3")).toBeTruthy();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "changes_status")).toHaveLength(2);
  });

  it("较新的刷新请求结果不会被更早的过期在途响应覆盖", async () => {
    const repo = "/test/stale-guard";
    const resolvers: Array<(value: RepoStatus) => void> = [];
    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>((cmd) => {
      if (cmd === "changes_status") {
        return new Promise<RepoStatus>((resolve) => {
          resolvers.push(resolve);
        });
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    });
    mockIPC(invoke);

    render(
      <Tooltip.Provider>
        <ChangesView repoPath={repo} active showChanges={() => {}} />
      </Tooltip.Provider>,
    );

    await waitFor(() => expect(resolvers).toHaveLength(1));

    // 在下一事件循环触发新一轮刷新（此时第 1 个请求仍在途）
    await act(async () => {
      await Promise.resolve();
      emitRepoChanged(repo, "worktree");
    });
    await waitFor(() => expect(resolvers).toHaveLength(2));

    // 先返回较新的第 2 个请求，再返回过期的第 1 个请求
    await act(async () => {
      resolvers[1](makeStatus({ unstaged: [{ path: "src/fresh.ts", oldPath: null, kind: "modified" }] }));
      await Promise.resolve();
    });
    expect(await screen.findByText("fresh.ts")).toBeTruthy();

    await act(async () => {
      resolvers[0](makeStatus({ unstaged: [{ path: "src/stale.ts", oldPath: null, kind: "modified" }] }));
      await Promise.resolve();
    });
    expect(screen.getByText("fresh.ts")).toBeTruthy();
    expect(screen.queryByText("stale.ts")).toBeNull();
  });

  it("首次读取失败时 SyncActions 与 ChangesView 共享错误态，点击重试后一并恢复", async () => {
    const repo = "/test/shared-error";
    let shouldFail = true;
    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>((cmd) => {
      if (cmd === "changes_status") {
        if (shouldFail) throw { kind: "git", message: "仓库损坏" };
        return makeStatus({ ahead: 4 });
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    });
    mockIPC(invoke);

    render(
      <Tooltip.Provider>
        <SyncActions repoPath={repo} />
        <ChangesView repoPath={repo} active showChanges={() => {}} />
      </Tooltip.Provider>,
    );

    expect(await screen.findByText("无法读取仓库状态")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "无法读取仓库状态" }).length).toBeGreaterThanOrEqual(1);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "changes_status")).toHaveLength(1);

    shouldFail = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    expect(await screen.findByText("app.ts")).toBeTruthy();
    expect(screen.getByText("↑4")).toBeTruthy();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "changes_status")).toHaveLength(2);
  });

  it("非活跃态与隐藏窗口不执行 10 秒轮询，切回活跃态时立即刷新", async () => {
    vi.useFakeTimers();
    const repo = "/test/polling-gate";
    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>((cmd) => {
      if (cmd === "changes_status") return makeStatus();
      throw new Error(`unexpected cmd: ${cmd}`);
    });
    mockIPC(invoke);

    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

    const { rerender } = render(
      <Tooltip.Provider>
        <ChangesView repoPath={repo} active={false} showChanges={() => {}} />
      </Tooltip.Provider>,
    );

    // 首次挂载拉取 1 次
    await act(async () => {
      await Promise.resolve();
    });
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "changes_status")).toHaveLength(1);

    // 非活跃态推进 35 秒，不应轮询
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35000);
    });
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "changes_status")).toHaveLength(1);

    // 切回活跃态：立即触发 1 次刷新
    rerender(
      <Tooltip.Provider>
        <ChangesView repoPath={repo} active showChanges={() => {}} />
      </Tooltip.Provider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "changes_status")).toHaveLength(2);

    // 活跃且可见，推进 10 秒触发 1 次轮询
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "changes_status")).toHaveLength(3);

    // 窗口隐藏时推进 30 秒，不应轮询
    visibility.mockReturnValue("hidden");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "changes_status")).toHaveLength(3);

    // 切回非活跃态且窗口可见，推进 30 秒不应轮询
    visibility.mockReturnValue("visible");
    rerender(
      <Tooltip.Provider>
        <ChangesView repoPath={repo} active={false} showChanges={() => {}} />
      </Tooltip.Provider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "changes_status")).toHaveLength(3);
  });
});

describe("ChangesView 虚拟化与 CommitBox 隔离", () => {
  it("大量 staged/unstaged 文件统一虚拟滚动，展开 Diff 时保持虚拟化不卸载退化", async () => {
    const repo = "/test/virtual-staged";
    const half = Math.ceil(CHANGES_VIRTUALIZE_THRESHOLD / 2) + 80;
    const staged = Array.from({ length: half }, (_, i) => ({
      path: `staged/file_${i}.ts`,
      oldPath: null,
      kind: "modified" as const,
    }));
    const unstaged = Array.from({ length: half }, (_, i) => ({
      path: `unstaged/file_${i}.ts`,
      oldPath: null,
      kind: "modified" as const,
    }));
    const diff: FileDiff = {
      path: "staged/file_0.ts",
      oldPath: null,
      binary: false,
      truncated: false,
      patch: "@@ -1 +1 @@\n-old\n+new\n",
    };

    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>((cmd) => {
      if (cmd === "changes_status") return makeStatus({ staged, unstaged });
      if (cmd === "changes_file_diff") return diff;
      throw new Error(`unexpected cmd: ${cmd}`);
    });
    mockIPC(invoke);

    const { container } = render(
      <Tooltip.Provider>
        <ChangesView repoPath={repo} active showChanges={() => {}} />
      </Tooltip.Provider>,
    );

    expect(await screen.findByText("file_0.ts")).toBeTruthy();
    expect(container.querySelector('[data-virtualized-changes="true"]')).not.toBeNull();
    const rowsBefore = container.querySelectorAll("[data-index]").length;
    expect(rowsBefore).toBeGreaterThan(0);
    expect(rowsBefore).toBeLessThan(80);

    // 点击展开第一个 staged 文件的 Diff
    fireEvent.click(screen.getByText("file_0.ts"));
    expect(await screen.findByText("new")).toBeTruthy();

    // 展开后仍然保持虚拟滚动，不会一次性挂载全部 260+ 行
    expect(container.querySelector('[data-virtualized-changes="true"]')).not.toBeNull();
    const rowsAfter = container.querySelectorAll("[data-index]").length;
    expect(rowsAfter).toBeLessThan(80);
  });

  it("在 CommitBox 输入提交信息不会触发文件列表行重渲染", async () => {
    const repo = "/test/commitbox-isolation";
    const status = makeStatus({
      staged: [{ path: "src/a.ts", oldPath: null, kind: "modified" }],
      unstaged: [{ path: "src/b.ts", oldPath: null, kind: "modified" }],
    });
    const invoke = vi.fn<Parameters<typeof mockIPC>[0]>((cmd) => {
      if (cmd === "changes_status") return status;
      if (cmd === "changes_commit") return { hash: "abcdef1234567890", summary: "feat: 测试提交" };
      throw new Error(`unexpected cmd: ${cmd}`);
    });
    mockIPC(invoke);

    const splitSpy = vi.spyOn(format, "splitPath");

    render(
      <Tooltip.Provider>
        <ChangesView repoPath={repo} active showChanges={() => {}} />
      </Tooltip.Provider>,
    );

    expect(await screen.findByText("a.ts")).toBeTruthy();
    expect(screen.getByText("b.ts")).toBeTruthy();

    splitSpy.mockClear();
    const textarea = screen.getByPlaceholderText("提交信息...") as HTMLTextAreaElement;
    for (const msg of ["f", "fe", "fea", "feat: 测试提交"]) {
      fireEvent.change(textarea, { target: { value: msg } });
    }

    // 多次打字期间 FileItemRow 不应发生任何重渲染
    expect(splitSpy).not.toHaveBeenCalled();

    // 提交仍正常工作并清空输入框
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "changes_commit",
        expect.objectContaining({ repoPath: repo, message: "feat: 测试提交", amend: false }),
      ),
    );
    await waitFor(() => expect(textarea.value).toBe(""));
  });
});
