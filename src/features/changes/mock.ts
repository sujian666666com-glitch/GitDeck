import { conflictMock, startMockMerge } from "./conflictMock";
import type { FileDiff } from "@/lib/diff";
import { mockError, type MockHandlers } from "@/mock/types";
import type { CommitAiConfig, RepoStatus } from "./types";

const repos = new Map<string, RepoStatus>();

function status(repoPath: string): RepoStatus {
  const saved = repos.get(repoPath);
  if (saved) return saved;
  const initial: RepoStatus = {
    branch: "ik/150-sso-login",
    headHash: "f00d" + "0".repeat(36),
    upstream: "origin/ik/150-sso-login",
    ahead: 1,
    behind: 0,
    hasRemote: true,
    unreadablePaths: 0,
    staged: [],
    unstaged: [
      { path: "src/login.ts", oldPath: null, kind: "modified" },
      { path: "src/auth.ts", oldPath: null, kind: "modified" },
      { path: "config.json", oldPath: null, kind: "untracked" },
    ],
    conflicted: [],
    operation: null,
  };
  repos.set(repoPath, initial);
  return initial;
}

export function mockMergeConflict(repoPath: string, finish: () => void) {
  startMockMerge(repoPath, status(repoPath), finish);
}

const MODIFIED_PATCH = (path: string) => `diff --git a/${path} b/${path}
index 3b18e51..a2c4f0d 100644
--- a/${path}
+++ b/${path}
@@ -1,5 +1,6 @@
 import { session } from "./session";

-export function login(user: string) {
+export async function login(user: string) {
+  await session.refresh();
   return session.create(user);
 }
`;

const NEW_FILE_PATCH = (path: string) => `diff --git a/${path} b/${path}
new file mode 100644
--- /dev/null
+++ b/${path}
@@ -0,0 +1,4 @@
+{
+  "sso": true,
+  "timeout": 30
+}
`;

export const changesMock: MockHandlers = {
  changes_conflict_read: ({ repoPath, path }) => conflictMock.read(repoPath, path),
  changes_conflict_ask: ({ repoPath, request, config }) => conflictMock.ask(repoPath, request.path, request.instruction, config),
  changes_conflict_apply: ({ repoPath, path, stamp, resolution }) => conflictMock.apply(repoPath, path, stamp, resolution, status(repoPath)),
  changes_status: ({ repoPath }) => structuredClone(status(repoPath)),

  changes_generate_message: ({ repoPath, config }: { repoPath: string; config: CommitAiConfig }) => {
    const repo = status(repoPath);
    if (!config.baseUrl.trim() || !config.model.trim()) {
      mockError("invalid", "请先在设置的「AI 提交与冲突解决」中填写 API 地址和模型名");
    }
    const files = repo.staged.length ? repo.staged : repo.unstaged;
    if (!files.length) mockError("invalid", "没有可生成提交信息的更改");
    const changesLogin = files.some(file => file.path.startsWith("src/"));
    if (changesLogin && files.some(file => file.path === "config.json")) {
      return [
        "feat(auth): 启用单点登录并在登录前刷新会话",
        "",
        "change-id: refresh-sso-session",
        "",
        "- 创建登录会话前先等待会话刷新完成",
        "- 启用单点登录并将超时设为 30",
        "- 测试与验证：未提供测试结果。",
      ].join("\n");
    }
    return changesLogin
      ? "fix(auth): 登录前刷新会话"
      : "chore(config): 启用单点登录配置";
  },

  changes_file_diff: ({ repoPath, path, staged: fromIndex }: { repoPath: string; path: string; staged: boolean }): FileDiff => {
    const repo = status(repoPath);
    const list = fromIndex ? repo.staged : repo.unstaged;
    const file = list.find((f) => f.path === path) ?? mockError("notFound", "文件已不在变更列表中");
    const isNew = file.kind === "untracked" || file.kind === "added";
    return { path, oldPath: null, binary: false, truncated: false, patch: isNew ? NEW_FILE_PATCH(path) : MODIFIED_PATCH(path) };
  },

  changes_stage: ({ repoPath, paths }: { repoPath: string; paths: string[] }) => {
    const repo = status(repoPath);
    const moving = repo.unstaged.filter((f) => paths.includes(f.path));
    repo.unstaged = repo.unstaged.filter((f) => !paths.includes(f.path));
    for (const file of moving) {
      repo.staged = repo.staged.filter((f) => f.path !== file.path);
      repo.staged.push({ ...file, kind: file.kind === "untracked" ? "added" : file.kind });
    }
    return null;
  },

  changes_unstage: ({ repoPath, paths }: { repoPath: string; paths: string[] }) => {
    const repo = status(repoPath);
    const moving = repo.staged.filter((f) => paths.includes(f.path));
    repo.staged = repo.staged.filter((f) => !paths.includes(f.path));
    for (const file of moving) {
      repo.unstaged = repo.unstaged.filter((f) => f.path !== file.path);
      repo.unstaged.push({ ...file, kind: file.kind === "added" ? "untracked" : file.kind });
    }
    return null;
  },

  changes_ignore_local: ({ repoPath, path }: { repoPath: string; path: string }) => {
    const repo = status(repoPath);
    const file = repo.unstaged.find(file => file.path === path);
    if (file?.kind !== "untracked") mockError("invalid", "仅可忽略当前仓库中的未跟踪文件");
    repo.unstaged = repo.unstaged.filter(file => file.path !== path);
    return null;
  },

  changes_discard: ({ repoPath, paths }: { repoPath: string; paths: string[] }) => {
    const repo = status(repoPath);
    repo.unstaged = repo.unstaged.filter((f) => !paths.includes(f.path));
    return null;
  },

  changes_commit: ({ repoPath, message, amend }: { repoPath: string; message: string; amend: boolean }) => {
    const repo = status(repoPath);
    if (!message.trim() && !amend) mockError("invalid", "提交信息不能为空");
    if (amend && !repo.headHash) {
      mockError("invalid", "当前仓库尚无提交，无法修改提交");
    }
    if (repo.staged.length === 0 && !amend) {
      if (repo.unstaged.length === 0) mockError("invalid", "没有可提交的更改");
      repo.staged = repo.unstaged.map((f) => ({ ...f, kind: f.kind === "untracked" ? "added" : f.kind }));
      repo.unstaged = [];
    }
    repo.staged = [];
    const seq = Number(repo.headHash?.slice(4) ?? 0) + 1;
    repo.headHash = `f00d${String(seq).padStart(36, "0")}`;
    if (!amend) repo.ahead += 1;
    return { hash: repo.headHash, summary: message.split("\n")[0] || "amended commit" };
  },

  remote_fetch: () => null,
  remote_pull: ({ repoPath }) => {
    status(repoPath).behind = 0;
    return null;
  },
  remote_push: ({ repoPath }) => {
    status(repoPath).ahead = 0;
    return null;
  },

  changes_operation_continue: ({ repoPath }) => conflictMock.finish(repoPath, status(repoPath), false),
  changes_operation_abort: ({ repoPath }) => conflictMock.finish(repoPath, status(repoPath), true),
};
