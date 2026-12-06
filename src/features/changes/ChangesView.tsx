import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertCircle,
  Copy,
  EyeOff,
  FileCheck2,
  FileCode2,
  GitMerge,
  Minus,
  Plus,
  Undo2,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { DiffViewer } from "@/components/diff/DiffViewer";
import { Button, IconButton } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/dialog";
import { EmptyState, Spinner } from "@/components/ui/feedback";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/menu";
import { CountBadge } from "@/components/ui/pill";
import { notify } from "@/components/ui/toast";
import { changesApi } from "@/features/changes/api";
import { CommitBox } from "@/features/changes/CommitBox";
import { ConflictFlow, type ConflictSession } from "@/features/changes/ConflictFlow";
import type { ChangeKind, StatusFile } from "@/features/changes/types";
import { useRepoStatus } from "@/features/changes/useRepoStatus";
import {
  continueLabels,
  getBadgeInfo,
  getDiscardConfirmOptions,
  getOperationBanner,
  isCommitDisabled,
  type CommitAction,
} from "@/features/changes/utils";
import { cn } from "@/lib/cn";
import type { FileDiff } from "@/lib/diff";
import { emitRepoChanged, type ChangeScope } from "@/lib/events";
import { splitPath } from "@/lib/format";
import type { AppError } from "@/lib/tauri";

/** 总变更项超过该数量时启用统一虚拟滚动（含 staged 与展开 Diff 状态） */
export const CHANGES_VIRTUALIZE_THRESHOLD = 100;

const WORKTREE_SCOPES: readonly ChangeScope[] = ["worktree", "all"];

type ChangeSection = "conflicted" | "staged" | "unstaged";

type ChangeListRow =
  | { kind: "header"; section: ChangeSection; key: string }
  | { kind: "file"; section: ChangeSection; file: StatusFile; key: string };

export interface ChangesViewProps {
  /** 仓库根目录绝对路径 */
  repoPath: string;
  /** 当前是否为可见 Tab */
  active: boolean;
  showChanges: () => void;
}

export function ChangesView({ repoPath, active, showChanges }: ChangesViewProps) {
  const handleStatusError = useCallback((err: AppError, hadStatus: boolean) => {
    if (hadStatus) {
      notify.error(err, "刷新工作区状态失败");
    }
  }, []);

  const {
    status,
    error: statusError,
    loading,
    refresh: refreshStatus,
  } = useRepoStatus(repoPath, {
    scopes: WORKTREE_SCOPES,
    onError: handleStatusError,
  });

  const [session, setSession] = useState<ConflictSession | null>(null);
  const notified = useRef<string | null>(null);

  // 统一写操作互斥状态 (G7, S1)
  const [isWriting, setIsWriting] = useState(false);
  const [generating, setGenerating] = useState(false);
  const isOperating = isWriting || generating;

  // Diff 展开状态（手风琴：同一时刻最多展开一个，记录所属分区 S2）
  const [expandedDiff, setExpandedDiff] = useState<{
    path: string;
    section: "staged" | "unstaged";
  } | null>(null);
  const [diffData, setDiffData] = useState<FileDiff | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const diffReqId = useRef(0);
  const lastDiffSigRef = useRef<string | null>(null);

  const statusRef = useRef(status);
  statusRef.current = status;
  const isOperatingRef = useRef(isOperating);
  isOperatingRef.current = isOperating;
  const expandedRef = useRef(expandedDiff);
  expandedRef.current = expandedDiff;

  // 仅在 Changes 视图活跃且窗口可见时轮询；切回活跃时触发一次刷新
  const prevActiveRef = useRef(active);
  useEffect(() => {
    const becameActive = active && !prevActiveRef.current;
    prevActiveRef.current = active;
    if (!active) return;

    if (becameActive) {
      void refreshStatus();
    }

    const timer = setInterval(() => {
      if (document.visibilityState === "visible") {
        void refreshStatus();
      }
    }, 10000);
    return () => clearInterval(timer);
  }, [active, refreshStatus]);

  useEffect(() => {
    if (!status) return;
    if (!status.conflicted.length) {
      notified.current = null;
      return;
    }
    const episode = `${status.operation ?? "worktree"}:${status.headHash}`;
    if (notified.current === episode) return;
    notified.current = episode;
    setSession((open) => open ?? { mode: null, paths: status.conflicted.map((file) => file.path) });
  }, [status]);

  const openConflicts = useCallback((path?: string) => {
    const current = statusRef.current;
    if (!current) return;
    const paths = current.conflicted.map((file) => file.path);
    setSession({ mode: null, paths: path ? [path, ...paths.filter((p) => p !== path)] : paths });
  }, []);

  // 当 status 变化时，根据分区与文件签名精准判断 Diff 刷新或关闭 (S2)
  useEffect(() => {
    if (!status || !expandedRef.current) return;
    const { path, section } = expandedRef.current;
    const list = section === "staged" ? status.staged : status.unstaged;
    const file = list.find((f) => f.path === path);
    if (!file) {
      diffReqId.current++;
      setExpandedDiff(null);
      setDiffData(null);
      lastDiffSigRef.current = null;
    } else {
      const currentSig = `${file.kind}:${file.oldPath ?? ""}`;
      if (currentSig !== lastDiffSigRef.current) {
        lastDiffSigRef.current = currentSig;
        const id = ++diffReqId.current;
        changesApi
          .fileDiff(repoPath, path, section === "staged")
          .then((d) => {
            if (id === diffReqId.current) setDiffData(d);
          })
          .catch(() => {
            if (id === diffReqId.current) {
              setExpandedDiff(null);
              setDiffData(null);
              lastDiffSigRef.current = null;
            }
          });
      }
    }
  }, [status, repoPath]);

  // 点击展开 / 收起 Diff（带自增序号防乱序错配 S2）
  const toggleDiff = useCallback(
    async (path: string, section: ChangeSection) => {
      if (section === "conflicted") {
        openConflicts(path);
        return;
      }
      const currentExpanded = expandedRef.current;
      if (currentExpanded?.path === path && currentExpanded?.section === section) {
        diffReqId.current++;
        setExpandedDiff(null);
        setDiffData(null);
        lastDiffSigRef.current = null;
        return;
      }
      const id = ++diffReqId.current;
      setExpandedDiff({ path, section });
      setDiffData(null);
      setLoadingDiff(true);
      try {
        const diff = await changesApi.fileDiff(repoPath, path, section === "staged");
        if (id === diffReqId.current) {
          setDiffData(diff);
          const list = section === "staged" ? statusRef.current?.staged : statusRef.current?.unstaged;
          const f = list?.find((item) => item.path === path);
          lastDiffSigRef.current = f ? `${f.kind}:${f.oldPath ?? ""}` : "";
        }
      } catch (err) {
        if (id === diffReqId.current) {
          notify.error(err, "加载文件差异失败");
          setExpandedDiff(null);
          lastDiffSigRef.current = null;
        }
      } finally {
        if (id === diffReqId.current) {
          setLoadingDiff(false);
        }
      }
    },
    [repoPath, openConflicts],
  );

  // 暂存操作
  const handleStage = useCallback(
    async (paths: string[]) => {
      if (isOperatingRef.current) return;
      setIsWriting(true);
      try {
        await changesApi.stage(repoPath, paths);
      } catch (err) {
        notify.error(err, "暂存失败");
      } finally {
        setIsWriting(false);
        emitRepoChanged(repoPath, "worktree");
      }
    },
    [repoPath],
  );

  const handleStagePath = useCallback((path: string) => void handleStage([path]), [handleStage]);

  // 取消暂存
  const handleUnstage = useCallback(
    async (paths: string[]) => {
      if (isOperatingRef.current) return;
      setIsWriting(true);
      try {
        await changesApi.unstage(repoPath, paths);
      } catch (err) {
        notify.error(err, "取消暂存失败");
      } finally {
        setIsWriting(false);
        emitRepoChanged(repoPath, "worktree");
      }
    },
    [repoPath],
  );

  const handleUnstagePath = useCallback(
    (path: string) => void handleUnstage([path]),
    [handleUnstage],
  );

  // 丢弃修改
  const handleDiscard = useCallback(
    async (paths: string[]) => {
      const current = statusRef.current;
      if (isOperatingRef.current || !current) return;
      const options = getDiscardConfirmOptions(paths, current.unstaged, current.staged);
      if (await confirmDialog(options)) {
        setIsWriting(true);
        try {
          await changesApi.discard(repoPath, paths);
        } catch (err) {
          notify.error(err, "丢弃更改失败");
        } finally {
          setIsWriting(false);
          emitRepoChanged(repoPath, "worktree");
        }
      }
    },
    [repoPath],
  );

  const handleDiscardPath = useCallback(
    (path: string) => void handleDiscard([path]),
    [handleDiscard],
  );

  const handleIgnoreLocal = useCallback(
    async (path: string) => {
      if (isOperatingRef.current) return;
      setIsWriting(true);
      try {
        await changesApi.ignoreLocal(repoPath, path);
        notify.success("已在本地忽略该文件", path);
      } catch (err) {
        notify.error(err, "本地忽略失败");
      } finally {
        setIsWriting(false);
        emitRepoChanged(repoPath, "worktree");
      }
    },
    [repoPath],
  );

  // 复制路径
  const handleCopyPath = useCallback(async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      notify.success("已复制路径");
    } catch (err) {
      notify.error(err, "复制路径失败");
    }
  }, []);

  // 继续进行中的操作 (G5)
  const handleContinue = useCallback(async () => {
    if (isOperatingRef.current) return;
    setIsWriting(true);
    try {
      await changesApi.operationContinue(repoPath);
      notify.success("已成功继续当前操作");
    } catch (err) {
      const latest = await changesApi.status(repoPath).catch(() => null);
      if (latest?.conflicted.length) {
        setSession({ mode: null, paths: latest.conflicted.map((file) => file.path) });
      } else notify.error(err, "继续操作失败");
    } finally {
      setIsWriting(false);
      emitRepoChanged(repoPath, "all");
    }
  }, [repoPath]);

  // 中止进行中的操作 (G5)
  const handleAbort = useCallback(async () => {
    if (isOperatingRef.current) return;
    const ok = await confirmDialog({
      danger: true,
      title: "中止当前操作？",
      description: "将中止当前 Git 操作，并放弃这次操作中的冲突处理结果。",
      confirmText: "中止",
    });
    if (!ok) return;

    setIsWriting(true);
    try {
      await changesApi.operationAbort(repoPath);
      notify.success("已成功中止操作并还原状态");
    } catch (err) {
      notify.error(err, "中止操作失败");
    } finally {
      setIsWriting(false);
      emitRepoChanged(repoPath, "all");
    }
  }, [repoPath]);

  // 提交动作入口 (S1, L7)
  const executeCommit = useCallback(
    async (action: CommitAction, message: string): Promise<boolean> => {
      const currentStatus = statusRef.current;
      if (isCommitDisabled(currentStatus, message, isOperatingRef.current, action)) return false;

      // amend 检查是否已推送到远端 (S1)
      if (action === "amend" && currentStatus?.upstream && currentStatus.ahead === 0) {
        const ok = await confirmDialog({
          danger: true,
          title: "修改已推送的提交？",
          description: `该提交已推送到 ${currentStatus.upstream}，修改后需要强制推送才能同步，GitDeck 不提供强制推送。`,
          confirmText: "修改提交",
        });
        if (!ok) return false;
      }

      const currentRepo = repoPath;
      setIsWriting(true);
      try {
        const isAmend = action === "amend";
        const res = await changesApi.commit(repoPath, message, isAmend);
        const shortHash = res.hash.slice(0, 7);

        if (action === "commitAndPush") {
          try {
            await changesApi.push(repoPath);
            notify.success(`已提交并推送：${shortHash}`, res.summary);
          } catch (pushErr) {
            notify.error(pushErr, `已提交（${shortHash}），但推送失败`);
          }
        } else if (action === "commitAndSync") {
          try {
            await changesApi.pull(repoPath);
            await changesApi.push(repoPath);
            notify.success(`已提交并同步：${shortHash}`, res.summary);
          } catch (syncErr) {
            notify.error(syncErr, `已提交（${shortHash}），但同步失败`);
          }
        } else {
          notify.success(
            isAmend ? `已修改提交：${shortHash}` : `已提交：${shortHash}`,
            res.summary,
          );
        }

        return true;
      } catch (err) {
        notify.error(err, "提交失败");
        return false;
      } finally {
        setIsWriting(false);
        emitRepoChanged(currentRepo, "all");
      }
    },
    [repoPath],
  );

  const handleStageAll = useCallback(() => {
    const current = statusRef.current;
    if (current) void handleStage(current.unstaged.map((f) => f.path));
  }, [handleStage]);

  const handleUnstageAll = useCallback(() => {
    const current = statusRef.current;
    if (current) void handleUnstage(current.staged.map((f) => f.path));
  }, [handleUnstage]);

  const handleDiscardAll = useCallback(() => {
    const current = statusRef.current;
    if (current) void handleDiscard(current.unstaged.map((f) => f.path));
  }, [handleDiscard]);

  const stagedCount = status?.staged.length ?? 0;
  const unstagedCount = status?.unstaged.length ?? 0;
  const conflictedCount = status?.conflicted.length ?? 0;
  const totalCount = stagedCount + unstagedCount + conflictedCount;

  const operationBanner = getOperationBanner(status?.operation ?? null);
  const listContainerRef = useRef<HTMLDivElement>(null);

  const flatRows = useMemo<ChangeListRow[]>(() => {
    if (!status || totalCount <= CHANGES_VIRTUALIZE_THRESHOLD) return [];
    const list: ChangeListRow[] = [];
    if (status.conflicted.length > 0) {
      list.push({ kind: "header", section: "conflicted", key: "header-conflicted" });
      for (const file of status.conflicted) {
        list.push({ kind: "file", section: "conflicted", file, key: `conflicted-${file.path}` });
      }
    }
    if (status.staged.length > 0) {
      list.push({ kind: "header", section: "staged", key: "header-staged" });
      for (const file of status.staged) {
        list.push({ kind: "file", section: "staged", file, key: `staged-${file.path}` });
      }
    }
    if (status.unstaged.length > 0) {
      list.push({ kind: "header", section: "unstaged", key: "header-unstaged" });
      for (const file of status.unstaged) {
        list.push({ kind: "file", section: "unstaged", file, key: `unstaged-${file.path}` });
      }
    }
    return list;
  }, [status, totalCount]);

  // 首次读取失败错误状态 (G4)
  if (!status && statusError) {
    return (
      <div className="flex h-full min-h-0 flex-col justify-between">
        <EmptyState
          icon={<AlertCircle className="size-8 text-st-deleted" />}
          title="无法读取仓库状态"
          description={statusError.message}
          action={
            <Button variant="outline" size="sm" onClick={() => void refreshStatus()}>
              重试
            </Button>
          }
          className="flex-1"
        />
        {/* 错误态下提交区禁用 */}
        <div className="shrink-0 border-t border-line bg-app pt-3 pb-1 opacity-60 pointer-events-none">
          <textarea
            disabled
            placeholder="提交信息..."
            rows={3}
            className="w-full resize-none rounded-card border border-line-strong bg-surface p-3 text-[13px] text-ink outline-none"
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {session && (
        <ConflictFlow
          repoPath={repoPath}
          session={session}
          operation={status?.operation ?? null}
          close={() => setSession(null)}
          start={showChanges}
          resume={handleContinue}
        />
      )}
      {/* 无法识别 UTF-8 的路径警告 (G6) */}
      {status && status.unreadablePaths > 0 && (
        <div className="mb-2 flex shrink-0 items-center gap-2 rounded-lg bg-st-conflict-bg px-3 py-2 text-[12px] font-medium text-st-conflict">
          <AlertCircle className="size-4 shrink-0" />
          <span>有 {status.unreadablePaths} 个文件名无法识别，已跳过显示，请在终端处理</span>
        </div>
      )}

      {/* 进行中操作提示条 (G5) */}
      {operationBanner && (
        <div className="mb-2 flex shrink-0 items-center justify-between gap-2 rounded-lg bg-st-modified-bg px-3 py-2 text-[12px] font-medium text-st-modified">
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="size-4 shrink-0" />
            <span className="truncate">{operationBanner}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 ml-2">
            <Button
              size="sm"
              variant="outline"
              disabled={isOperating || conflictedCount > 0}
              onClick={handleContinue}
              className="h-6 px-2 text-[11px]"
            >
              {status?.operation && continueLabels[status.operation]}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={isOperating}
              onClick={handleAbort}
              className="h-6 px-2 text-[11px] text-st-deleted hover:bg-st-deleted-bg"
            >
              中止
            </Button>
          </div>
        </div>
      )}

      {/* 滚动变更列表 */}
      <div ref={listContainerRef} className="min-h-0 flex-1 overflow-y-auto pr-1">
        {loading && !status ? (
          <div className="flex h-32 items-center justify-center">
            <Spinner />
          </div>
        ) : totalCount === 0 ? (
          <EmptyState
            icon={<FileCheck2 className="size-8" />}
            title={status?.operation ? "当前操作等待继续" : "没有需要提交的更改"}
            description={
              status?.operation
                ? `点击「${continueLabels[status.operation]}」继续。`
                : "工作区干净，所有修改均已提交。"
            }
            className="py-16"
          />
        ) : totalCount > CHANGES_VIRTUALIZE_THRESHOLD ? (
          <VirtualizedChangeList
            rows={flatRows}
            active={active}
            scrollElementRef={listContainerRef}
            conflictedCount={conflictedCount}
            stagedCount={stagedCount}
            unstagedCount={unstagedCount}
            isOperating={isOperating}
            expandedDiff={expandedDiff}
            loadingDiff={loadingDiff}
            diffData={diffData}
            onToggleDiff={toggleDiff}
            onOpenConflicts={openConflicts}
            onStagePath={handleStagePath}
            onUnstagePath={handleUnstagePath}
            onDiscardPath={handleDiscardPath}
            onIgnoreLocal={handleIgnoreLocal}
            onCopyPath={handleCopyPath}
            onStageAll={handleStageAll}
            onUnstageAll={handleUnstageAll}
            onDiscardAll={handleDiscardAll}
          />
        ) : (
          <div className="space-y-4 pb-4">
            {/* 1. 合并冲突区（置顶） */}
            {conflictedCount > 0 && (
              <section>
                <SectionHeader
                  section="conflicted"
                  count={conflictedCount}
                  isOperating={isOperating}
                  onOpenConflicts={openConflicts}
                />
                <div className="mt-1 space-y-0.5">
                  {status!.conflicted.map((file) => (
                    <FileItemRow
                      key={`conflicted-${file.path}`}
                      file={file}
                      section="conflicted"
                      disabled={isOperating}
                      isExpanded={false}
                      onToggleDiff={toggleDiff}
                      onResolve={openConflicts}
                      onCopyPath={handleCopyPath}
                      diffData={null}
                    />
                  ))}
                </div>
              </section>
            )}

            {/* 2. 暂存的更改区 */}
            {stagedCount > 0 && (
              <section>
                <SectionHeader
                  section="staged"
                  count={stagedCount}
                  isOperating={isOperating}
                  onUnstageAll={handleUnstageAll}
                />
                <div className="mt-1 space-y-0.5">
                  {status!.staged.map((file) => {
                    const isExpanded =
                      expandedDiff?.path === file.path && expandedDiff.section === "staged";
                    return (
                      <FileItemRow
                        key={`staged-${file.path}`}
                        file={file}
                        section="staged"
                        disabled={isOperating}
                        isExpanded={isExpanded}
                        onToggleDiff={toggleDiff}
                        onUnstage={handleUnstagePath}
                        onCopyPath={handleCopyPath}
                        loadingDiff={isExpanded && loadingDiff}
                        diffData={isExpanded ? diffData : null}
                      />
                    );
                  })}
                </div>
              </section>
            )}

            {/* 3. 更改区（未暂存），只有冲突时隐藏 (L3) */}
            {unstagedCount > 0 && (
              <section>
                <SectionHeader
                  section="unstaged"
                  count={unstagedCount}
                  isOperating={isOperating}
                  onStageAll={handleStageAll}
                  onDiscardAll={handleDiscardAll}
                />
                <div className="mt-1 space-y-0.5">
                  {status!.unstaged.map((file) => {
                    const isExpanded =
                      expandedDiff?.path === file.path && expandedDiff.section === "unstaged";
                    return (
                      <FileItemRow
                        key={`unstaged-${file.path}`}
                        file={file}
                        section="unstaged"
                        disabled={isOperating}
                        isExpanded={isExpanded}
                        onToggleDiff={toggleDiff}
                        onStage={handleStagePath}
                        onDiscard={handleDiscardPath}
                        onIgnoreLocal={handleIgnoreLocal}
                        onCopyPath={handleCopyPath}
                        loadingDiff={isExpanded && loadingDiff}
                        diffData={isExpanded ? diffData : null}
                      />
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        )}
      </div>

      {/* 底部固定提交区（独立状态，打字不触发列表与 Diff 重渲染） */}
      <CommitBox
        repoPath={repoPath}
        status={status}
        isWriting={isWriting}
        generating={generating}
        onGeneratingChange={setGenerating}
        onCommit={executeCommit}
      />
    </div>
  );
}

interface SectionHeaderProps {
  section: ChangeSection;
  count: number;
  isOperating: boolean;
  onOpenConflicts?: () => void;
  onStageAll?: () => void;
  onUnstageAll?: () => void;
  onDiscardAll?: () => void;
}

const SectionHeader = memo(function SectionHeader({
  section,
  count,
  isOperating,
  onOpenConflicts,
  onStageAll,
  onUnstageAll,
  onDiscardAll,
}: SectionHeaderProps) {
  if (section === "conflicted") {
    return (
      <div className="group flex h-8 items-center justify-between px-2">
        <span className="text-[14px] font-semibold text-ink">文件冲突</span>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="outline" disabled={isOperating} onClick={() => onOpenConflicts?.()}>
            解决冲突
          </Button>
          <CountBadge>{count}</CountBadge>
        </div>
      </div>
    );
  }
  if (section === "staged") {
    return (
      <div className="group flex h-8 items-center justify-between px-2">
        <span className="text-[14px] font-semibold text-ink">暂存的更改</span>
        <div className="flex items-center gap-1.5">
          <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity flex items-center gap-1">
            <IconButton
              label="全部取消暂存"
              size="sm"
              disabled={isOperating}
              onClick={onUnstageAll}
            >
              <Minus />
            </IconButton>
          </div>
          <CountBadge>{count}</CountBadge>
        </div>
      </div>
    );
  }
  return (
    <div className="group flex h-8 items-center justify-between px-2">
      <span className="text-[14px] font-semibold text-ink">更改</span>
      <div className="flex items-center gap-1.5">
        {count > 0 && (
          <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity flex items-center gap-1">
            <IconButton
              label="全部丢弃"
              size="sm"
              disabled={isOperating}
              onClick={onDiscardAll}
            >
              <Undo2 />
            </IconButton>
            <IconButton
              label="全部暂存"
              size="sm"
              disabled={isOperating}
              onClick={onStageAll}
            >
              <Plus />
            </IconButton>
          </div>
        )}
        <CountBadge>{count}</CountBadge>
      </div>
    </div>
  );
});

interface VirtualizedChangeListProps {
  rows: ChangeListRow[];
  active: boolean;
  scrollElementRef: RefObject<HTMLDivElement | null>;
  conflictedCount: number;
  stagedCount: number;
  unstagedCount: number;
  isOperating: boolean;
  expandedDiff: { path: string; section: "staged" | "unstaged" } | null;
  loadingDiff: boolean;
  diffData: FileDiff | null;
  onToggleDiff: (path: string, section: ChangeSection) => void;
  onOpenConflicts: (path?: string) => void;
  onStagePath: (path: string) => void;
  onUnstagePath: (path: string) => void;
  onDiscardPath: (path: string) => void;
  onIgnoreLocal: (path: string) => void;
  onCopyPath: (path: string) => void;
  onStageAll: () => void;
  onUnstageAll: () => void;
  onDiscardAll: () => void;
}

function VirtualizedChangeList({
  rows,
  active,
  scrollElementRef,
  conflictedCount,
  stagedCount,
  unstagedCount,
  isOperating,
  expandedDiff,
  loadingDiff,
  diffData,
  onToggleDiff,
  onOpenConflicts,
  onStagePath,
  onUnstagePath,
  onDiscardPath,
  onIgnoreLocal,
  onCopyPath,
  onStageAll,
  onUnstageAll,
  onDiscardAll,
}: VirtualizedChangeListProps) {
  const estimateSize = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) return 34;
      if (row.kind === "header") return index === 0 ? 36 : 52;
      if (
        expandedDiff &&
        row.section === expandedDiff.section &&
        row.file.path === expandedDiff.path
      ) {
        return loadingDiff ? 140 : 380;
      }
      return 34;
    },
    [rows, expandedDiff, loadingDiff],
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollElementRef.current,
    getItemKey: useCallback((index: number) => rows[index].key, [rows]),
    estimateSize,
    measureElement: (el) => {
      const height = el.getBoundingClientRect().height;
      if (height > 0) return height;
      const idx = Number(el.getAttribute("data-index"));
      return Number.isFinite(idx) ? estimateSize(idx) : 34;
    },
    overscan: 15,
  });

  useEffect(() => {
    if (active) {
      virtualizer.measure();
    }
  }, [active, expandedDiff, loadingDiff, diffData, virtualizer]);

  return (
    <div
      data-virtualized-changes="true"
      className="pb-4"
      style={{
        height: `${virtualizer.getTotalSize()}px`,
        width: "100%",
        position: "relative",
      }}
    >
      {virtualizer.getVirtualItems().map((virtualRow) => {
        const row = rows[virtualRow.index];
        return (
          <div
            key={virtualRow.key}
            data-index={virtualRow.index}
            ref={virtualizer.measureElement}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              transform: `translateY(${virtualRow.start}px)`,
            }}
            className={
              row.kind === "header"
                ? virtualRow.index === 0
                  ? "pb-1"
                  : "pt-4 pb-1"
                : "pb-0.5"
            }
          >
            {row.kind === "header" ? (
              <SectionHeader
                section={row.section}
                count={
                  row.section === "conflicted"
                    ? conflictedCount
                    : row.section === "staged"
                      ? stagedCount
                      : unstagedCount
                }
                isOperating={isOperating}
                onOpenConflicts={onOpenConflicts}
                onStageAll={onStageAll}
                onUnstageAll={onUnstageAll}
                onDiscardAll={onDiscardAll}
              />
            ) : (
              (() => {
                const isExpanded =
                  row.section !== "conflicted" &&
                  expandedDiff?.path === row.file.path &&
                  expandedDiff.section === row.section;
                return (
                  <FileItemRow
                    file={row.file}
                    section={row.section}
                    disabled={isOperating}
                    isExpanded={isExpanded}
                    onToggleDiff={onToggleDiff}
                    onResolve={row.section === "conflicted" ? onOpenConflicts : undefined}
                    onStage={row.section === "unstaged" ? onStagePath : undefined}
                    onUnstage={row.section === "staged" ? onUnstagePath : undefined}
                    onDiscard={row.section === "unstaged" ? onDiscardPath : undefined}
                    onIgnoreLocal={row.section === "unstaged" ? onIgnoreLocal : undefined}
                    onCopyPath={onCopyPath}
                    loadingDiff={isExpanded && loadingDiff}
                    diffData={isExpanded ? diffData : null}
                  />
                );
              })()
            )}
          </div>
        );
      })}
    </div>
  );
}

interface FileItemRowProps {
  file: StatusFile;
  section: ChangeSection;
  disabled: boolean;
  isExpanded: boolean;
  onToggleDiff: (path: string, section: ChangeSection) => void;
  onResolve?: (path: string) => void;
  onStage?: (path: string) => void;
  onUnstage?: (path: string) => void;
  onDiscard?: (path: string) => void;
  onIgnoreLocal?: (path: string) => void;
  onCopyPath: (path: string) => void;
  loadingDiff?: boolean;
  diffData: FileDiff | null;
}

/**
 * 文件行组件：彻底解构嵌套按钮，左侧主区域为 button，右侧快捷按钮与之平级 (L2)
 */
const FileItemRow = memo(function FileItemRow({
  file,
  section,
  disabled,
  isExpanded,
  onToggleDiff,
  onResolve,
  onStage,
  onUnstage,
  onDiscard,
  onIgnoreLocal,
  onCopyPath,
  loadingDiff,
  diffData,
}: FileItemRowProps) {
  const { dir, name } = splitPath(file.path);
  const fileAction = onResolve ?? onStage;
  const actionLabel = onResolve ? "解决此文件的冲突" : "暂存更改";

  return (
    <div className="flex flex-col">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            className={cn(
              "group flex h-8 items-center gap-2 rounded-lg px-2 select-none transition-colors hover:bg-subtle",
              isExpanded && "bg-subtle",
            )}
          >
            {/* 点击展开 Diff 的主按钮 (L2) */}
            <button
              type="button"
              onClick={() => onToggleDiff(file.path, section)}
              className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none cursor-pointer"
            >
              <FileCode2 className="size-4 shrink-0 text-muted" />
              <div className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
                <span className="truncate text-[13px] font-medium text-ink">{name}</span>
                {dir && <span className="truncate text-[12px] text-muted">{dir}</span>}
                {file.oldPath && (
                  <span className="truncate text-[11px] text-muted">← {file.oldPath}</span>
                )}
              </div>
            </button>

            {/* 行内悬停快捷操作（与主 button 平级，键盘 focus 时可达） */}
            <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity flex shrink-0 items-center gap-0.5">
              {onDiscard && (
                <IconButton
                  label="丢弃更改"
                  size="sm"
                  disabled={disabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDiscard(file.path);
                  }}
                >
                  <Undo2 />
                </IconButton>
              )}
              {fileAction && (
                <IconButton
                  label={actionLabel}
                  size="sm"
                  disabled={disabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    fileAction(file.path);
                  }}
                >
                  {onResolve ? <GitMerge /> : <Plus />}
                </IconButton>
              )}
              {onUnstage && (
                <IconButton
                  label="取消暂存"
                  size="sm"
                  disabled={disabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    onUnstage(file.path);
                  }}
                >
                  <Minus />
                </IconButton>
              )}
            </div>

            {/* 状态徽标 */}
            <StatusBadge kind={file.kind} />
          </div>
        </ContextMenuTrigger>

        <ContextMenuContent>
          {fileAction && (
            <ContextMenuItem
              disabled={disabled}
              icon={onResolve ? <GitMerge /> : <Plus />}
              onSelect={() => fileAction(file.path)}
            >
              {actionLabel}
            </ContextMenuItem>
          )}
          {onUnstage && (
            <ContextMenuItem
              disabled={disabled}
              icon={<Minus />}
              onSelect={() => onUnstage(file.path)}
            >
              取消暂存
            </ContextMenuItem>
          )}
          {onIgnoreLocal && file.kind === "untracked" && !file.path.endsWith("/") && (
            <ContextMenuItem
              disabled={disabled}
              icon={<EyeOff />}
              onSelect={() => onIgnoreLocal(file.path)}
            >
              仅本地忽略
            </ContextMenuItem>
          )}
          {onDiscard && (
            <ContextMenuItem
              danger
              disabled={disabled}
              icon={<Undo2 />}
              onSelect={() => onDiscard(file.path)}
            >
              丢弃更改
            </ContextMenuItem>
          )}
          <ContextMenuSeparator />
          <ContextMenuItem icon={<Copy />} onSelect={() => onCopyPath(file.path)}>
            复制相对路径
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      {/* 手风琴展开的 Diff 区域 */}
      {isExpanded && (
        <div className="my-1.5 overflow-hidden rounded-lg border border-line bg-surface">
          {loadingDiff ? (
            <div className="flex h-24 items-center justify-center">
              <Spinner />
            </div>
          ) : diffData ? (
            <DiffViewer diff={diffData} className="max-h-[50vh]" />
          ) : null}
        </div>
      )}
    </div>
  );
});

function StatusBadge({ kind }: { kind: ChangeKind }) {
  const info = getBadgeInfo(kind);
  return (
    <span
      title={info.label}
      className={cn(
        "inline-flex size-5 shrink-0 select-none items-center justify-center rounded text-[11px] font-semibold tabular-nums",
        info.className,
      )}
    >
      {info.letter}
    </span>
  );
}
