import { useState } from "react";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/toast";
import { emitRepoChanged } from "@/lib/events";
import { toAppError } from "@/lib/tauri";
import { graphApi } from "./api";
import type { TagDialogRequest } from "./branchActions";
import { validateRefName } from "./branchDialogOptions";
import { GraphActionDialog } from "./BranchDialogs";
import { useGraphRequest } from "./useGraphRequest";

const field = "mt-1.5 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-[13px] text-ink outline-none focus:border-accent disabled:opacity-50";

export function TagDialog({ repoPath, request, close }: {
  repoPath: string;
  request: TagDialogRequest;
  close: () => void;
}) {
  const [localTag, setLocalTag] = useState(request.kind === "pushTag" ? request.name : "");
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  const [selection, setSelection] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const remotes = useGraphRequest(() => graphApi.tagRemotes(repoPath));
  const names = remotes.data ?? [];
  const preferred = names.includes("origin") ? "origin" : names[0] ?? "";
  const remote = selection ?? (localTag ? preferred : "");
  const title = localTag ? "推送标签" : "创建标签";
  const description = request.kind === "createTag" && !localTag ? `目标提交 ${request.hash.slice(0, 7)}` : `本地标签 ${localTag}`;

  async function submit() {
    const tag = localTag || name;
    const invalidName = !localTag && validateRefName(tag, "标签");
    if (invalidName) { setError(invalidName); return; }
    setError("");
    setBusy(true);
    try {
      if (!localTag && request.kind === "createTag") {
        await graphApi.createTag(repoPath, request.hash, tag, message);
        setLocalTag(tag);
        emitRepoChanged(repoPath, "refs");
      }
      if (remote) {
        await graphApi.pushTag(repoPath, tag, remote);
        emitRepoChanged(repoPath, "refs");
      }
      notify.success(remote ? `已将标签 ${tag} 推送到 ${remote}` : `已创建本地标签 ${tag}`);
      close();
    } catch (reason) {
      setError(toAppError(reason).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <GraphActionDialog title={title} description={description} close={close} submit={() => void submit()}
      busy={busy} confirmDisabled={localTag ? !remote : !name.trim()}
      confirmText={busy ? "处理中…" : localTag ? "推送标签" : remote ? "创建并推送" : "创建标签"}>
      <fieldset disabled={busy} className="mt-4 space-y-3 text-[12px] text-ink-2">
        {!localTag && <>
          <label className="block">标签名称
            <input autoFocus className={field} spellCheck={false} placeholder="v0.11.0"
              value={name} onChange={event => { setName(event.target.value); setError(""); }} />
          </label>
          <label className="block">标签说明（可选）
            <textarea rows={2} className={field} value={message} onChange={event => setMessage(event.target.value)} />
          </label>
        </>}
        <label className="block">推送到
          <select className={field} value={remote} disabled={!names.length}
            onChange={event => { setSelection(event.target.value); setError(""); }}>
            {!localTag && <option value="">仅在本地创建</option>}
            {localTag && !names.length && <option value="">{remotes.error ? "读取远程仓库失败" : remotes.data ? "未配置远程仓库" : "正在读取远程仓库…"}</option>}
            {names.map(item => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>
        {remote && <p className="text-muted">推送此标签可能触发仓库的发布流水线。</p>}
      </fieldset>
      {remotes.error && <p role="alert" className="mt-2 text-xs text-st-deleted">{remotes.error}
        <Button variant="ghost" size="sm" onClick={remotes.retry}>重试</Button></p>}
      {error && <p role="alert" className="mt-2 wrap-anywhere text-xs text-st-deleted">{error}</p>}
    </GraphActionDialog>
  );
}
