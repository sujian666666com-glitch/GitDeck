// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Tooltip } from "radix-ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppStateProvider, useAppState } from "@/app/AppState";
import { DialogHost } from "@/components/ui/dialog";
import type { ProjectNode } from "./types";
import { useProjects } from "./useProjects";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  rename: vi.fn(),
  remove: vi.fn(),
  addFolder: vi.fn(),
  removeFolder: vi.fn(),
  rescanFolder: vi.fn(),
}));

const dialogOpen = vi.hoisted(() => vi.fn());

vi.mock("./api", () => ({ projectsApi: api }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: dialogOpen }));

const PROJECTS: ProjectNode[] = [
  {
    id: "p1",
    name: "AgentFlow",
    folders: [
      {
        id: "f1",
        path: "/code/backend",
        name: "backend",
        exists: true,
        isRepo: false,
        truncated: false,
        repos: [{ path: "/code/backend/casdoor", name: "casdoor" }],
      },
    ],
  },
];

/** 同一个仓库被添加到两个项目 */
const SHARED: ProjectNode[] = [
  {
    id: "pa",
    name: "ProjectA",
    folders: [
      {
        id: "fa",
        path: "/code/a",
        name: "a",
        exists: true,
        isRepo: false,
        truncated: false,
        repos: [{ path: "/code/shared", name: "shared" }],
      },
    ],
  },
  {
    id: "pb",
    name: "ProjectB",
    folders: [
      {
        id: "fb",
        path: "/code/b",
        name: "b",
        exists: true,
        isRepo: false,
        truncated: false,
        repos: [{ path: "/code/shared", name: "shared" }],
      },
    ],
  },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolveFn, rejectFn) => {
    resolve = resolveFn;
    reject = rejectFn;
  });
  return { promise, resolve, reject };
}

function SelectionProbe() {
  const { selection } = useAppState();
  return (
    <span data-testid="selection">
      {selection ? `${selection.projectId}|${selection.projectName}|${selection.repoPath}` : "none"}
    </span>
  );
}

/** 把 hook 的操作暴露成按钮，省去右键菜单的交互细节 */
function Harness() {
  const controller = useProjects();
  const project = controller.projects[0];
  const folder = project?.folders[0];
  return (
    <>
      <span data-testid="loading">{String(controller.loading)}</span>
      <span data-testid="tree">
        {controller.projects
          .map(
            (item) =>
              `${item.name}(${item.folders
                .map((candidate) => `${candidate.name}[${candidate.repos.map((repo) => repo.name).join(",")}]`)
                .join(",")})`,
          )
          .join("|")}
      </span>
      <button type="button" onClick={() => void controller.rescan()}>
        rescan
      </button>
      <button type="button" onClick={() => void controller.createProject()}>
        create
      </button>
      <button type="button" disabled={!project} onClick={() => project && void controller.addFolder(project)}>
        add-folder-first
      </button>
      <button
        type="button"
        disabled={!project || !folder}
        onClick={() => project && folder && void controller.rescanFolder(project, folder)}
      >
        rescan-first
      </button>
      <button type="button" disabled={!project} onClick={() => project && void controller.renameProject(project)}>
        rename-first
      </button>
      <button
        type="button"
        disabled={!project || !folder}
        onClick={() => project && folder && void controller.removeFolder(project, folder)}
      >
        remove-first
      </button>
      <button type="button" disabled={!project} onClick={() => project && void controller.deleteProject(project)}>
        delete-first
      </button>
      <SelectionProbe />
      <DialogHost />
    </>
  );
}

function renderHarness() {
  return render(
    <AppStateProvider>
      <Tooltip.Provider>
        <Harness />
      </Tooltip.Provider>
    </AppStateProvider>,
  );
}

function seedSelection(selection: { repoPath: string; repoName: string; projectId: string; projectName: string }) {
  localStorage.setItem("gitdeck.ui.v1", JSON.stringify({ selection, tab: "graph" }));
}

async function treeText(): Promise<string> {
  return screen.getByTestId("tree").textContent ?? "";
}

describe("useProjects", () => {
  beforeEach(() => {
    localStorage.clear();
    Object.values(api).forEach((fn) => fn.mockReset());
    dialogOpen.mockReset();
    api.list.mockResolvedValue(structuredClone(PROJECTS));
    api.removeFolder.mockResolvedValue(null);
    api.remove.mockResolvedValue(null);
  });

  afterEach(() => {
    cleanup();
  });

  it("移除文件夹导致当前仓库消失时清空选中，且不触发全量重扫", async () => {
    seedSelection({
      repoPath: "/code/backend/casdoor",
      repoName: "casdoor",
      projectId: "p1",
      projectName: "AgentFlow",
    });

    renderHarness();
    await waitFor(() => expect(screen.getByTestId("selection").textContent).toBe("p1|AgentFlow|/code/backend/casdoor"));

    fireEvent.click(screen.getByRole("button", { name: "remove-first" }));
    fireEvent.click(await screen.findByRole("button", { name: "移除" }));

    await waitFor(() => expect(screen.getByTestId("selection").textContent).toBe("none"));
    expect(api.removeFolder).toHaveBeenCalledWith("p1", "f1");
    await waitFor(async () => expect(await treeText()).toBe("AgentFlow()"));
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it("旧的重新扫描响应晚于移除返回时，不会恢复已移除的文件夹（且移除不触发额外全量重扫）", async () => {
    const initial = deferred<ProjectNode[]>();
    const stale = deferred<ProjectNode[]>();
    const queue = [initial, stale];
    api.list.mockImplementation(() => {
      const next = queue.shift();
      if (!next) throw new Error("出现预期之外的 projects_list 调用");
      return next.promise;
    });

    renderHarness();
    initial.resolve(structuredClone(PROJECTS));
    await waitFor(async () => expect(await treeText()).toBe("AgentFlow(backend[casdoor])"));

    // 用户点「重新扫描」：旧请求挂起
    fireEvent.click(screen.getByRole("button", { name: "rescan" }));
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));

    // 随后移除文件夹：本地直接生效并推进序号，不发起第 3 次 projects_list
    fireEvent.click(screen.getByRole("button", { name: "remove-first" }));
    fireEvent.click(await screen.findByRole("button", { name: "移除" }));
    await waitFor(async () => expect(await treeText()).toBe("AgentFlow()"));
    expect(api.list).toHaveBeenCalledTimes(2);

    // 旧扫描（仍含 backend）晚到：必须被丢弃
    stale.resolve(structuredClone(PROJECTS));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await treeText()).toBe("AgentFlow()");
  });

  it("重命名只合并名称并同步选中项目名，不覆盖文件夹也不触发全量重扫", async () => {
    seedSelection({
      repoPath: "/code/backend/casdoor",
      repoName: "casdoor",
      projectId: "p1",
      projectName: "AgentFlow",
    });
    // 后端重命名不扫描磁盘，返回的 folders 为空：只能合并名称
    api.rename.mockResolvedValue({ id: "p1", name: "新名字", folders: [] });

    renderHarness();
    await waitFor(async () => expect(await treeText()).toBe("AgentFlow(backend[casdoor])"));

    fireEvent.click(screen.getByRole("button", { name: "rename-first" }));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "新名字" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(async () => expect(await treeText()).toBe("新名字(backend[casdoor])"));
    await waitFor(() => expect(screen.getByTestId("selection").textContent).toBe("p1|新名字|/code/backend/casdoor"));
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it("删除项目后，同一仓库的其他项目接管选中且不触发全量重扫", async () => {
    api.list.mockResolvedValue(structuredClone(SHARED));
    seedSelection({ repoPath: "/code/shared", repoName: "shared", projectId: "pa", projectName: "ProjectA" });

    renderHarness();
    await waitFor(() => expect(screen.getByTestId("selection").textContent).toBe("pa|ProjectA|/code/shared"));

    fireEvent.click(screen.getByRole("button", { name: "delete-first" }));
    fireEvent.click(await screen.findByRole("button", { name: "删除" }));

    await waitFor(() =>
      expect(screen.getByTestId("selection").textContent).toBe("pb|ProjectB|/code/shared"),
    );
    await waitFor(async () => expect(await treeText()).toBe("ProjectB(b[shared])"));
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it("新建项目与添加文件夹直接更新本地树，不触发额外 projects_list", async () => {
    api.create.mockResolvedValue({ id: "p2", name: "新项目", folders: [] });
    dialogOpen.mockResolvedValue("/code/apps");
    api.addFolder.mockResolvedValue({
      id: "f2",
      path: "/code/apps",
      name: "apps",
      exists: true,
      isRepo: false,
      truncated: false,
      repos: [{ path: "/code/apps/web", name: "web" }],
    });

    renderHarness();
    await waitFor(async () => expect(await treeText()).toBe("AgentFlow(backend[casdoor])"));

    fireEvent.click(screen.getByRole("button", { name: "create" }));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "新项目" } });
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(async () => expect(await treeText()).toBe("AgentFlow(backend[casdoor])|新项目()"));

    fireEvent.click(screen.getByRole("button", { name: "add-folder-first" }));
    await waitFor(async () =>
      expect(await treeText()).toBe("AgentFlow(backend[casdoor],apps[web])|新项目()"),
    );
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it("单目录重新扫描只调用 rescanFolder、更新目标文件夹并丢弃旧的全量快照", async () => {
    const initial = deferred<ProjectNode[]>();
    const staleList = deferred<ProjectNode[]>();
    const queue = [initial, staleList];
    api.list.mockImplementation(() => {
      const next = queue.shift();
      if (!next) throw new Error("出现预期之外的 projects_list 调用");
      return next.promise;
    });
    seedSelection({
      repoPath: "/code/backend/casdoor",
      repoName: "casdoor",
      projectId: "p1",
      projectName: "AgentFlow",
    });

    renderHarness();
    initial.resolve(structuredClone(PROJECTS));
    await waitFor(async () => expect(await treeText()).toBe("AgentFlow(backend[casdoor])"));

    // 先触发一次慢速全量重扫
    fireEvent.click(screen.getByRole("button", { name: "rescan" }));
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));

    // 再触发单目录重扫：原仓库已消失、出现新仓库
    api.rescanFolder.mockResolvedValue({
      id: "f1",
      path: "/code/backend",
      name: "backend",
      exists: true,
      isRepo: false,
      truncated: false,
      repos: [{ path: "/code/backend/api", name: "api" }],
    });
    fireEvent.click(screen.getByRole("button", { name: "rescan-first" }));

    await waitFor(async () => expect(await treeText()).toBe("AgentFlow(backend[api])"));
    await waitFor(() => expect(screen.getByTestId("selection").textContent).toBe("none"));
    expect(api.rescanFolder).toHaveBeenCalledWith("p1", "f1");
    expect(api.list).toHaveBeenCalledTimes(2);

    // 早于单目录重扫发起的全量快照晚到：必须丢弃
    staleList.resolve(structuredClone(PROJECTS));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await treeText()).toBe("AgentFlow(backend[api])");
  });

  it("首次加载尚未完成时新建项目，会回退执行一次全量刷新并正确结束 loading", async () => {
    const initial = deferred<ProjectNode[]>();
    const afterCreate = deferred<ProjectNode[]>();
    const queue = [initial, afterCreate];
    api.list.mockImplementation(() => {
      const next = queue.shift();
      if (!next) throw new Error("出现预期之外的 projects_list 调用");
      return next.promise;
    });
    api.create.mockResolvedValue({ id: "p2", name: "新项目", folders: [] });

    renderHarness();
    expect(screen.getByTestId("loading").textContent).toBe("true");
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "create" }));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "新项目" } });
    fireEvent.click(screen.getByRole("button", { name: "创建" }));

    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));

    afterCreate.resolve([...structuredClone(PROJECTS), { id: "p2", name: "新项目", folders: [] }]);
    await waitFor(() => expect(screen.getByTestId("loading").textContent).toBe("false"));
    expect(await treeText()).toBe("AgentFlow(backend[casdoor])|新项目()");

    // 旧的首次加载响应晚到：不应覆盖掉新建项目
    initial.resolve(structuredClone(PROJECTS));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await treeText()).toBe("AgentFlow(backend[casdoor])|新项目()");
  });
});
