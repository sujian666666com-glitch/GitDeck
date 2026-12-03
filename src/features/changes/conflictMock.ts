import { mockError } from "@/mock/types";
import type { CommitAiConfig, ConflictFile, RepoStatus, Resolution } from "./types";

const example = "src/session-timeout.ts";
const left = "export const timeout = 60;\n";
const right = "export const timeout = settings.timeout ?? 30;\n";
const combined = "export const timeout = settings.timeout ?? 60;\n";
const marked = `<<<<<<< HEAD\n${left}=======\n${right}>>>>>>> origin/docs/sso\n`;

interface Pending { result: string | null; finish: () => void }
const pending = new Map<string, Pending>();

export function startMockMerge(repoPath: string, status: RepoStatus, finish: () => void) {
  status.operation = "merge";
  status.conflicted = [{ path: example, kind: "conflicted", oldPath: null }];
  pending.set(repoPath, { result: null, finish });
}

function read(repoPath: string, path: string): ConflictFile {
  const item = pending.get(repoPath);
  if (path !== example || !item || item.result !== null) mockError("invalid", "文件已不在冲突列表");
  return {
    stamp: "mock-index", externalOnly: false,
    left: { label: "当前提交 · a701234", exists: true, text: left },
    right: { label: "合入提交 · origin/docs/sso", exists: true, text: right },
    working: marked, hunks: [{ start: 0, end: marked.length, left, right, base: null }],
  };
}

export const conflictMock = {
  read,
  ask(repoPath: string, path: string, instruction: string | null, config: CommitAiConfig) {
    read(repoPath, path);
    if (!config.baseUrl || !config.model) mockError("invalid", "请先在设置的「AI 提交与冲突解决」中填写 API 地址和模型名");
    const duration = instruction?.match(/\d+/)?.[0];
    return {
      question: "登录超时应该怎么处理？", explanation: "当前提交将默认超时延长到 60 秒，合入提交允许从设置中读取超时。",
      options: instruction ? [{ label: "按填写的处理方式合并", kind: "text", content: combined.replace("60", duration ?? "60") }] : [
        { label: "保留配置项，默认 60 秒", kind: "text", content: combined },
        { label: "保留配置项，默认 30 秒", kind: "right" },
        { label: "固定为 60 秒", kind: "left" },
      ],
    };
  },
  apply(repoPath: string, path: string, stamp: string, edit: Resolution, status: RepoStatus) {
    const file = read(repoPath, path);
    if (file.stamp !== stamp) mockError("invalid", "冲突已变化");
    const result = edit.kind === "left" ? left : edit.kind === "right" ? right : edit.content;
    pending.get(repoPath)!.result = result;
    status.conflicted = [];
    if (result !== left) status.staged.push({ path, oldPath: null, kind: "modified" });
    return true;
  },
  finish(repoPath: string, status: RepoStatus, abort: boolean) {
    if (!abort && status.conflicted.length) mockError("invalid", "请先解决冲突");
    if (!abort) pending.get(repoPath)?.finish();
    pending.delete(repoPath);
    status.operation = null;
    status.conflicted = [];
    status.staged = status.staged.filter(f => f.path !== example);
  },
};
