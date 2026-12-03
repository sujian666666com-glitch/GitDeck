import type { ConfirmOptions } from "@/components/ui/dialog";
import type { ChangeKind, RepoOperation, RepoStatus, StatusFile } from "./types";

export type CommitAction = "commit" | "amend" | "commitAndPush" | "commitAndSync";

export interface BadgeInfo {
  letter: string;
  className: string;
  label: string;
}

export function getBadgeInfo(kind: ChangeKind): BadgeInfo {
  switch (kind) {
    case "modified":
      return { letter: "M", className: "text-st-modified bg-st-modified-bg", label: "已修改" };
    case "untracked":
      return { letter: "U", className: "text-st-untracked bg-st-untracked-bg", label: "未跟踪" };
    case "added":
      return { letter: "A", className: "text-st-added bg-st-added-bg", label: "已新增" };
    case "deleted":
      return { letter: "D", className: "text-st-deleted bg-st-deleted-bg", label: "已删除" };
    case "renamed":
      return { letter: "R", className: "text-st-renamed bg-st-renamed-bg", label: "已重命名" };
    case "copied":
      return { letter: "C", className: "text-st-renamed bg-st-renamed-bg", label: "已复制" };
    case "typeChanged":
      return { letter: "T", className: "text-st-modified bg-st-modified-bg", label: "类型变更" };
    case "conflicted":
      return { letter: "!", className: "text-st-conflict bg-st-conflict-bg", label: "冲突" };
  }
}

export function getOperationBanner(op: RepoOperation | null): string | null {
  switch (op) {
    case "merge":
      return "正在合并：解决冲突并暂存后提交";
    case "rebase":
      return "正在变基：解决冲突并暂存后继续";
    case "cherryPick":
      return "正在拣选（Cherry-pick）：解决冲突并暂存后提交";
    case "am":
      return "正在应用补丁";
    case "revert":
      return "正在还原（Revert）：解决冲突并暂存后提交";
    default:
      return null;
  }
}

export function getDiscardConfirmOptions(
  paths: string[],
  unstaged: StatusFile[],
  staged: StatusFile[] = [],
): ConfirmOptions {
  const count = paths.length;
  const untrackedSet = new Set(unstaged.filter((f) => f.kind === "untracked").map((f) => f.path));
  const stagedSet = new Set(staged.map((f) => f.path));

  const hasUntracked = paths.some((p) => untrackedSet.has(p));
  const hasPartiallyStaged = paths.some((p) => stagedSet.has(p));

  const title = count === 1 ? "丢弃更改？" : `丢弃 ${count} 个文件的更改？`;
  let description: string;
  if (count === 1) {
    description = hasUntracked ? "将删除该未跟踪文件，无法撤销。" : "将丢弃此文件的修改，无法撤销。";
  } else {
    description = hasUntracked
      ? `将丢弃 ${count} 个文件的修改，包含的未跟踪文件会被删除，无法撤销。`
      : `将丢弃 ${count} 个文件的修改，无法撤销。`;
  }

  if (hasPartiallyStaged) {
    description += " 暂存区中的内容会保留。";
  }

  return {
    title,
    description,
    confirmText: "丢弃",
    danger: true,
  };
}

export function getCommitActionLabel(action: CommitAction): string {
  switch (action) {
    case "commit":
      return "提交";
    case "amend":
      return "提交（修改）";
    case "commitAndPush":
      return "提交和推送";
    case "commitAndSync":
      return "提交和同步";
  }
}

/**
 * 校验提交动作是否被禁用
 */
export function isCommitDisabled(
  status: RepoStatus | null,
  commitMsg: string,
  isOperating: boolean,
  action: CommitAction = "commit",
): boolean {
  if (isOperating) return true;
  if (!status || status.conflicted.length > 0) return true;
  // 变基过程中禁止常规 commit 和 amend，必须走继续
  if (status.operation === "rebase" || status.operation === "am") return true;

  if (action === "amend") {
    // 空仓库或合并过程中不允许 amend
    if (!status.headHash) return true;
    if (status.operation === "merge") return true;
    return false;
  }

  // 常规提交 / 提交并推送 / 提交并同步
  const totalCount = status.staged.length + status.unstaged.length + status.conflicted.length;
  if (totalCount === 0) return true;
  if (!commitMsg.trim()) return true;

  return false;
}

/**
 * 递增序号跟踪器，用于防止异步乱序响应覆盖最新状态
 */
export class SeqTracker {
  private currentId = 0;

  next(): number {
    return ++this.currentId;
  }

  isLatest(id: number): boolean {
    return id === this.currentId;
  }

  invalidate(): void {
    this.currentId++;
  }

  current(): number {
    return this.currentId;
  }
}

export const continueLabels: Record<RepoOperation, string> = {
  am: "继续应用补丁", merge: "完成合并", rebase: "继续变基", cherryPick: "继续拣选", revert: "继续还原",
};
