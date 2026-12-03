import { Dialog } from "radix-ui";
import { ArrowRight, CircleHelp, FilePenLine, GitMerge, Pencil, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, IconButton } from "@/components/ui/button";
import { Spinner } from "@/components/ui/feedback";
import { confirmDialog } from "@/components/ui/dialog";
import { readCommitAiConfig } from "@/features/settings/commitAiConfig";
import { emitRepoChanged } from "@/lib/events";
import { toAppError } from "@/lib/tauri";
import { changesApi } from "./api";
import type { ConflictAdvice, ConflictChoice, ConflictFile, ConflictHunk, RepoOperation, RepoStatus, Resolution } from "./types";
import { continueLabels } from "./utils";

type Mode = "manual" | "ai";
export interface ConflictSession { paths: string[]; mode: Mode | null }
const operationNames = { merge: "合并", rebase: "变基", cherryPick: "拣选提交", revert: "还原提交", am: "应用补丁" };

interface Props {
  repoPath: string;
  session: ConflictSession;
  operation: RepoOperation | null;
  close: () => void;
  start: () => void;
  resume: () => Promise<void>;
}

export function ConflictFlow({ repoPath, session, operation, close, start, resume }: Props) {
  const [mode, setMode] = useState(session.mode);
  const [cursor, setCursor] = useState(0);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<{ path: string; before: string; after: string } | null>(null);
  const [finalStatus, setFinalStatus] = useState<RepoStatus | null>(null);
  const [error, setError] = useState("");
  const [check, setCheck] = useState(0);
  const path = session.paths[cursor];
  const done = cursor >= session.paths.length;
  const title = done ? "冲突处理结果" : mode === "ai" ? "AI 解决冲突" : mode === "manual" ? "手动解决冲突" : "发现文件冲突";

  useEffect(() => {
    if (!done) return;
    let current = true;
    changesApi.status(repoPath).then(s => { if (current) setFinalStatus(s); })
      .catch(e => { if (current) setError(toAppError(e).message); });
    return () => { current = false; };
  }, [done, repoPath, check]);

  function enter(next: Mode) { start(); setMode(next); }
  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !busy) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/20" />
        <Dialog.Content aria-describedby={undefined} className={`fixed left-1/2 top-1/2 z-50 max-h-[88vh] w-[calc(100vw-48px)] -translate-1/2 overflow-y-auto rounded-card border border-line bg-surface p-5 text-ink shadow-pop outline-none ${mode === "manual" && !done ? "max-w-3xl" : "max-w-xl"}`}>
          <header className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-muted">
              {mode === "ai" ? <CircleHelp size={16} /> : <GitMerge size={16} />}
              <Dialog.Title className="text-[13px] font-medium">{title}</Dialog.Title>
            </div>
            <IconButton noTip label="关闭冲突处理" disabled={busy} onClick={close}><X /></IconButton>
          </header>
          {!mode && <div className="mt-4">
            <h3 className="text-[15px] font-semibold">{operation ? operationNames[operation] + "时有" : "工作区有"} {session.paths.length} 个文件需要解决冲突</h3>
            <p className="mt-2 text-muted">手动对照内容，或让 AI 根据冲突提问。选择 AI 会将当前冲突和附近代码发送到设置中的模型。</p>
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="outline" onClick={() => enter("manual")}><FilePenLine />手动解决</Button>
              <Button variant="primary" onClick={() => enter("ai")}><Sparkles />AI 辅助解决</Button>
            </div>
          </div>}
          {mode && !done && <>
            <div className="mt-2 flex items-center justify-between gap-3 border-b border-line pb-2">
              <span className="min-w-0 wrap-anywhere text-xs text-muted">{session.paths.length > 1 && `${cursor + 1} / ${session.paths.length} · `}{path}</span>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setMode(mode === "ai" ? "manual" : "ai")}>
                {mode === "ai" ? "切换到手动" : "切换到 AI"}
              </Button>
            </div>
            <ConflictEditor key={path} repoPath={repoPath} path={path} mode={mode} busy={busy} setBusy={setBusy}
              next={() => setCursor(n => n + 1)} applied={(before, after) => setLast({ path, before, after })} />
          </>}
          {done && <div className="mt-4">
            {finalStatus ? <>
              <h3 className="text-[15px] font-semibold">{finalStatus.conflicted.length ? `仍有 ${finalStatus.conflicted.length} 个文件需要处理` : "所有冲突均已解决"}</h3>
              <div className="mt-4 flex justify-end">
                {!finalStatus.conflicted.length && finalStatus.operation
                  ? <Button variant="primary" onClick={() => { close(); void resume(); }}>{continueLabels[finalStatus.operation]}</Button>
                  : <Button variant="outline" onClick={close}>返回更改列表</Button>}
              </div>
            </> : error ? <ErrorLine message={error}><Button size="sm" onClick={() => { setError(""); setCheck(n => n + 1); }}>重试</Button></ErrorLine> : <Spinner />}
          </div>}
          {last && <details className="mt-3 border-t border-line pt-2 text-xs text-muted">
            <summary className="cursor-pointer">查看上一步改动 · {last.path}</summary>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <section><h4>处理前</h4><pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono select-text">{last.before}</pre></section>
              <section><h4>采用的结果</h4><pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono select-text">{last.after || "（空内容）"}</pre></section>
            </div>
          </details>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ErrorLine({ message, children }: { message: string; children?: ReactNode }) {
  return <div role="alert" className="my-2 space-y-1 text-sm text-st-deleted"><p className="wrap-anywhere">{message}</p>{children}</div>;
}

interface EditorProps {
  repoPath: string; path: string; mode: Mode; busy: boolean;
  setBusy: (busy: boolean) => void; next: () => void; applied: (before: string, after: string) => void;
}

function ConflictEditor({ repoPath, path, mode, busy, setBusy, next, applied }: EditorProps) {
  const [file, setFile] = useState<ConflictFile | null>(null);
  const [index, setIndex] = useState(0);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState("");
  const saving = useRef(false);
  useEffect(() => {
    let current = true;
    changesApi.conflictRead(repoPath, path).then(data => { if (current) setFile(data); })
      .catch(e => { if (current) setError(toAppError(e).message); });
    return () => { current = false; };
  }, [repoPath, path, reload]);

  const hunk = file?.hunks[index];
  function skip() { if (file && index + 1 < file.hunks.length) setIndex(index + 1); else next(); }
  async function apply(choice: ConflictChoice) {
    if (!file || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      let edit: Resolution = choice;
      let result: string;
      if (hunk) {
        result = choice.kind === "text" ? choice.content : hunk[choice.kind];
        edit = { kind: "hunk", index, content: result };
      } else if (choice.kind === "left" || choice.kind === "right") {
        const side = file[choice.kind];
        if (!side.exists && !await confirmDialog({ title: "按此版本删除文件？", description: path, danger: true, confirmText: "删除文件" })) return;
        result = side.exists ? side.text ?? side.label : "已采用删除";
      } else { result = choice.content; }

      const resolved = await changesApi.conflictApply(repoPath, path, file.stamp, edit);
      const before = hunk ? `<<<<<<< ${file.left.label}\n${hunk.left}=======\n${hunk.right}>>>>>>> ${file.right.label}` : file.working ?? "文件级冲突";
      applied(before, result);
      emitRepoChanged(repoPath, "all");
      if (resolved) { next(); return; }
      const updated = await changesApi.conflictRead(repoPath, path);
      if (updated.hunks.length && index >= updated.hunks.length) next();
      else { setFile(updated); if (!updated.hunks.length) setIndex(0); }
    } catch (e) { setError(toAppError(e).message); }
    finally { saving.current = false; setBusy(false); }
  }
  const retry = () => { setError(""); setFile(null); setIndex(0); setReload(n => n + 1); };
  return <div className="mt-3">
    {error && <ErrorLine message={error}><Button size="sm" variant="outline" onClick={retry}>重新读取文件</Button></ErrorLine>}
    {!file && !error && <Spinner />}
    {file?.externalOnly && <p className="text-muted">此路径包含子模块、目录或特殊文件，请在外部处理并暂存，然后刷新。</p>}
    {file && !file.externalOnly && <>
      {file.hunks.length > 1 && <p className="mb-2 text-xs text-muted">冲突块 {index + 1} / {file.hunks.length}</p>}
      {mode === "manual"
        ? <Manual key={file.stamp + ":" + index} file={file} hunk={hunk} busy={busy} apply={apply} skip={skip} />
        : <AiQuestion key={file.stamp + ":" + index} repoPath={repoPath} path={path} file={file} index={hunk ? index : null} busy={busy} apply={apply} skip={skip} />}
    </>}
    {(!file || file.externalOnly) && <div className="mt-3 flex justify-end"><Button size="sm" variant="ghost" disabled={busy} onClick={skip}>跳过</Button></div>}
  </div>;
}

function Manual({ file, hunk, busy, apply, skip }: { file: ConflictFile; hunk?: ConflictHunk; busy: boolean; skip: () => void; apply: (choice: ConflictChoice) => Promise<void> }) {
  const [draft, setDraft] = useState<string | null>(hunk ? null : file.working);
  const [chosenSide, setChosenSide] = useState<"left" | "right" | null>(null);
  const [preview, setPreview] = useState(false);
  function previewText() {
    if (!hunk || !file.working) return draft ?? "";
    const bytes = new TextEncoder().encode(file.working);
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    const after = decoder.decode(bytes.subarray(hunk.end));
    const content = draft ?? decoder.decode(bytes.subarray(hunk.start, hunk.end));
    return decoder.decode(bytes.subarray(0, hunk.start)) + content + (content && after && !content.endsWith("\n") ? "\n" : "") + after;
  }
  const editable = file.working !== null;
  return <>
    <div className="grid grid-cols-2 gap-2">
      {(["left", "right"] as const).map((key, i) => {
        const side = file[key];
        const content = hunk ? hunk[key] : side.text;
        return <section key={key} className="min-w-0 rounded-lg border border-line p-2">
          <h3 className="truncate text-xs text-muted" title={side.label}>{side.label}</h3>
          <pre className="my-2 max-h-44 min-h-12 overflow-auto whitespace-pre-wrap wrap-anywhere font-mono text-xs select-text">{!side.exists ? "该侧已删除文件" : content === null ? "非文本、特殊文件或文件过大" : content || "（空内容）"}</pre>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => {
            if (side.exists && editable && content !== null) { setDraft(content); setChosenSide(key); }
            else void apply({ kind: key });
          }}>{!side.exists ? "采用删除" : i === 0 ? "采用左侧" : "采用右侧"}</Button>
        </section>;
      })}
    </div>
    {editable && <label className="mt-3 block text-xs font-medium">
      {hunk ? "此冲突块的最终结果" : "文件的最终结果"}
      <textarea aria-label="最终结果" className="mt-1 block min-h-24 w-full rounded-lg border border-line-strong bg-surface p-2 font-mono text-xs text-ink outline-none focus:border-accent"
        spellCheck={false} disabled={busy} value={draft ?? ""} placeholder="选择一侧，或直接编辑合并结果" onChange={e => { setDraft(e.target.value); setChosenSide(null); }} />
    </label>}
    {hunk && <details className="mt-2 text-xs text-muted" open={preview} onToggle={e => setPreview(e.currentTarget.open)}>
      <summary className="cursor-pointer">预览整个文件</summary>
      {preview && <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap font-mono select-text">{previewText()}</pre>}
    </details>}
    <div className="mt-3 flex justify-end gap-2">
      <Button variant="ghost" disabled={busy} onClick={skip}>跳过</Button>
      {editable && <Button variant="primary" disabled={busy || draft === null}
        onClick={() => { if (draft !== null) void apply(chosenSide ? { kind: chosenSide } : { kind: "text", content: draft }); }}>应用结果</Button>}
    </div>
  </>;
}

type QuestionProps = { skip: () => void; repoPath: string; path: string; file: ConflictFile; index: number | null; busy: boolean; apply: (choice: ConflictChoice) => Promise<void> };
function AiQuestion({ repoPath, path, file, index, busy, apply, skip }: QuestionProps) {
  const [advice, setAdvice] = useState<ConflictAdvice | null>(null);
  const [error, setError] = useState("");
  const [answer, setAnswer] = useState("");
  const [sending, setSending] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const alive = useRef(false);
  const pending = useRef<{ attempt: number; request: Promise<ConflictAdvice> } | null>(null);
  useEffect(() => {
    alive.current = true;
    let current = true;
    if (pending.current?.attempt !== attempt) {
      pending.current = { attempt, request: changesApi.conflictAsk(repoPath, path, file.stamp, index, null, readCommitAiConfig()) };
    }
    pending.current.request.then(value => { if (current) setAdvice(value); })
      .catch(e => { if (current) setError(toAppError(e).message); });
    return () => { current = false; alive.current = false; };
  }, [repoPath, path, file.stamp, index, attempt]);

  async function submit() {
    if (!answer.trim() || sending || busy) return;
    setSending(true); setError("");
    try {
      const custom = await changesApi.conflictAsk(repoPath, path, file.stamp, index, answer.trim(), readCommitAiConfig());
      if (alive.current) await apply(custom.options[0]);
    } catch (e) { if (alive.current) setError(toAppError(e).message); }
    finally { if (alive.current) setSending(false); }
  }
  return <>
    {error && <ErrorLine message={error}><Button size="sm" variant="outline" onClick={() => { setError(""); setAttempt(a => a + 1); }}>重新询问</Button></ErrorLine>}
    {!advice && !error && <p className="flex items-center gap-2 py-3 text-muted"><Spinner />正在分析这处冲突…</p>}
    {advice && <>
      <h3 className="mt-3 text-[15px] font-semibold">{advice.question}</h3>
      <p className="my-2 whitespace-pre-wrap text-[13px] text-muted">{advice.explanation}</p>
      <div className="space-y-1">
        {advice.options.map((option, i) => <button key={i} type="button" disabled={busy || sending} onClick={() => void apply(option)}
          className="group flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left hover:bg-subtle focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50">
          <span className="rounded border border-line px-1.5 font-mono text-xs text-muted">{i + 1}</span>
          <span className="flex-1">{option.label}{i === 0 && <span className="ml-1 text-xs text-muted">（推荐）</span>}</span>
          <ArrowRight size={14} className="text-muted opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" />
        </button>)}
      </div>
      <form className="mt-3 flex items-center gap-2 border-t border-line pt-2" onSubmit={e => { e.preventDefault(); void submit(); }}>
        <Pencil size={14} className="shrink-0 text-muted" />
        <input aria-label="自行填写处理方式" placeholder="或自行填写处理方式" className="min-w-0 flex-1 bg-transparent px-1 py-2 outline-none"
          disabled={busy || sending} value={answer} onChange={e => setAnswer(e.target.value)} />
        <Button size="sm" variant="ghost" disabled={busy} onClick={skip}>跳过</Button>
        <Button size="sm" type="submit" disabled={!answer.trim() || busy || sending}>{sending ? "处理中…" : "发送"}</Button>
      </form>
    </>}
    {!advice && <div className="flex justify-end"><Button size="sm" variant="ghost" onClick={skip}>跳过</Button></div>}
  </>;
}
