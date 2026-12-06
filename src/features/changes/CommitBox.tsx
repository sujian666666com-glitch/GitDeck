import { ChevronDown, Sparkles } from "lucide-react";
import { memo, useRef, useState } from "react";
import { Button, IconButton } from "@/components/ui/button";
import { Spinner } from "@/components/ui/feedback";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { notify } from "@/components/ui/toast";
import { Tip } from "@/components/ui/tooltip";
import { changesApi } from "@/features/changes/api";
import type { RepoStatus } from "@/features/changes/types";
import { continueLabels, isCommitDisabled, type CommitAction } from "@/features/changes/utils";
import { readCommitAiConfig } from "@/features/settings/commitAiConfig";
import { cn } from "@/lib/cn";
import { isMac, isModKey } from "@/lib/runtime";

export interface CommitBoxProps {
  repoPath: string;
  status: RepoStatus | null;
  isWriting: boolean;
  generating: boolean;
  onGeneratingChange: (generating: boolean) => void;
  onCommit: (action: CommitAction, message: string) => Promise<boolean>;
}

/**
 * 底部提交区：独立持有 commitMsg 输入状态，避免打字时触发文件列表与 DiffViewer 重渲染。
 */
export const CommitBox = memo(function CommitBox({
  repoPath,
  status,
  isWriting,
  generating,
  onGeneratingChange,
  onCommit,
}: CommitBoxProps) {
  const [commitMsg, setCommitMsg] = useState("");
  const repoPathRef = useRef(repoPath);
  repoPathRef.current = repoPath;

  const isOperating = isWriting || generating;
  const stagedCount = status?.staged.length ?? 0;
  const unstagedCount = status?.unstaged.length ?? 0;
  const conflictedCount = status?.conflicted.length ?? 0;
  const totalCount = stagedCount + unstagedCount + conflictedCount;
  const sequencing = status?.operation === "rebase" || status?.operation === "am";
  const continueHint = sequencing ? `请在上方使用「${continueLabels[status.operation!]}」` : "";
  const canGenerate = !isOperating && conflictedCount === 0 && totalCount > 0 && !sequencing;

  async function handleCommit(action: CommitAction) {
    if (isCommitDisabled(status, commitMsg, isOperating, action)) return;
    const currentRepo = repoPath;
    const committed = await onCommit(action, commitMsg);
    if (committed && repoPathRef.current === currentRepo) {
      setCommitMsg("");
    }
  }

  async function generateMessage() {
    if (!canGenerate) return;
    const currentRepo = repoPath;
    const initialMsg = commitMsg;
    onGeneratingChange(true);
    try {
      const message = await changesApi.generateMessage(repoPath, readCommitAiConfig());
      if (repoPathRef.current === currentRepo) {
        setCommitMsg((current) => (current === initialMsg ? message : current));
      }
    } catch (err) {
      notify.error(err, "生成提交信息失败");
    } finally {
      onGeneratingChange(false);
    }
  }

  return (
    <div className="shrink-0 border-t border-line bg-app pt-3 pb-1">
      <div className="relative">
        <textarea
          value={commitMsg}
          disabled={isWriting || sequencing}
          onChange={(e) => setCommitMsg(e.target.value)}
          onKeyDown={(e) => {
            if (isModKey(e) && e.key === "Enter") {
              e.preventDefault();
              void handleCommit("commit");
            }
          }}
          placeholder={sequencing ? continueHint : "提交信息..."}
          rows={Math.min(8, Math.max(3, commitMsg.split("\n").length))}
          className="block w-full resize-none rounded-card border border-line-strong bg-surface p-3 pr-11 text-[13px] text-ink outline-none placeholder:text-faint focus:border-accent disabled:opacity-50"
        />
        <IconButton
          className="absolute right-2 top-2"
          label={
            generating
              ? "正在生成提交信息"
              : commitMsg
                ? "用 AI 重新生成提交信息"
                : "用 AI 生成提交信息"
          }
          disabled={!canGenerate}
          aria-busy={generating}
          onClick={generateMessage}
        >
          {generating ? <Spinner /> : <Sparkles />}
        </IconButton>
      </div>

      <div className="mt-2 flex items-center gap-1.5">
        {/* 主按钮固定为「提交」，悬停提示智能提交说明 (S1, L14) */}
        <Tip
          content={
            sequencing
              ? continueHint
              : stagedCount === 0 && unstagedCount > 0
                ? "暂存区为空，将自动暂存全部更改并提交"
                : ""
          }
        >
          <span className="flex-1">
            <Button
              size="lg"
              variant="primary"
              disabled={isCommitDisabled(status, commitMsg, isOperating, "commit")}
              onClick={() => void handleCommit("commit")}
              className="w-full font-medium"
            >
              {isWriting ? <Spinner className="text-white" /> : "提交"}
            </Button>
          </span>
        </Tip>

        {/* 独立下拉菜单：点击立即执行相应动作并严格校验 (S1) */}
        <Menu>
          <MenuTrigger asChild>
            <button
              type="button"
              disabled={isOperating || sequencing}
              aria-label="更多提交选项"
              className={cn(
                "inline-flex size-10 shrink-0 items-center justify-center rounded-card border border-line-strong bg-surface text-ink transition-colors",
                "hover:bg-subtle outline-none focus-visible:ring-2 focus-visible:ring-focus/60 disabled:cursor-not-allowed disabled:text-faint",
              )}
            >
              <ChevronDown className="size-4 text-muted" />
            </button>
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem
              disabled={isCommitDisabled(status, commitMsg, isOperating, "commit")}
              hint={isMac ? "⌘↵" : "Ctrl+↵"}
              onSelect={() => void handleCommit("commit")}
            >
              提交
            </MenuItem>
            <MenuItem
              disabled={isCommitDisabled(status, commitMsg, isOperating, "amend")}
              hint="amend"
              onSelect={() => void handleCommit("amend")}
            >
              提交（修改）
            </MenuItem>
            <MenuItem
              disabled={isCommitDisabled(status, commitMsg, isOperating, "commitAndPush")}
              onSelect={() => void handleCommit("commitAndPush")}
            >
              提交和推送
            </MenuItem>
            <MenuItem
              disabled={isCommitDisabled(status, commitMsg, isOperating, "commitAndSync")}
              onSelect={() => void handleCommit("commitAndSync")}
            >
              提交和同步
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
    </div>
  );
});
