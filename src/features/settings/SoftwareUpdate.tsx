import { useState } from "react";
import { Button } from "@/components/ui/button";
import { toAppError } from "@/lib/tauri";
import { version } from "../../../package.json";
import { updatesApi, type AvailableUpdate, type UpdateProgress } from "./api";

type UpdateState =
  | { kind: "idle" | "checking" | "current" }
  | { kind: "updating"; progress: UpdateProgress }
  | { kind: "available"; update: AvailableUpdate }
  | { kind: "error"; message: string; update?: AvailableUpdate };

export function useSoftwareUpdate() {
  const [state, setState] = useState<UpdateState>({ kind: "idle" });

  async function check() {
    setState({ kind: "checking" });
    try {
      const update = await updatesApi.check();
      setState(update ? { kind: "available", update } : { kind: "current" });
    } catch (error) {
      setState({ kind: "error", message: toAppError(error).message });
    }
  }

  async function install(release: AvailableUpdate) {
    setState({ kind: "updating", progress: { phase: "downloading", downloaded: 0, total: null } });
    try {
      await updatesApi.install(release.version, progress => {
        setState(current => current.kind === "updating" ? { kind: "updating", progress } : current);
      });
    } catch (error) {
      setState({ kind: "error", message: toAppError(error).message, update: release });
    }
  }

  return { state, check, install };
}

export function SoftwareUpdate({ state, check, install }: ReturnType<typeof useSoftwareUpdate>) {
  const busy = state.kind === "checking" || state.kind === "updating";
  const progress = state.kind === "updating" ? state.progress : undefined;
  const retry = state.kind === "error" ? state.update : undefined;
  let checkLabel = "检查更新";
  if (state.kind === "checking") checkLabel = "正在检查…";
  if (progress) checkLabel = progress.phase === "downloading" ? "正在下载…" : "正在安装…";
  return (
    <section className="mt-4 border-t border-line pt-3">
      <div className="flex items-center justify-between">
        <div><h2 className="font-medium">软件更新</h2><p className="mt-1 text-xs text-muted">当前版本 {version}</p></div>
        <div className="flex items-center gap-1">
          {retry && <Button size="sm" variant="outline" onClick={() => void install(retry)}>重试更新</Button>}
          {state.kind === "available" ? (
            <Button size="sm" variant="primary" onClick={() => void install(state.update)}>安装并重启</Button>
          ) : (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void check()}>
              {checkLabel}
            </Button>
          )}
        </div>
      </div>
      <div aria-live="polite" className="mt-1 text-xs text-muted">
        {state.kind === "current" && "已是最新版本"}
        {state.kind === "available" && <>
          <p className="text-ink-2">发现新版本 {state.update.version}</p>
          {state.update.notes && <p className="mt-1 whitespace-pre-line">{state.update.notes}</p>}
        </>}
        {progress?.phase === "installing" && "正在验证签名并安装，完成后将重启 GitDeck。"}
        {progress?.phase === "downloading" && <DownloadProgress received={progress.downloaded} total={progress.total} />}
        {state.kind === "error" && <p role="alert" className="wrap-anywhere text-st-deleted">{state.message}</p>}
      </div>
    </section>
  );
}

function DownloadProgress({ received, total }: { received: number; total: number | null }) {
  const mib = (bytes: number) => (bytes / 1048576).toFixed(2);
  return (
    <div className="mt-2" aria-live="off">
      <div className="flex justify-between tabular-nums">
        <span>{received === 0 && !total ? "正在连接更新服务器…" : `已下载 ${mib(received)}${total ? ` / ${mib(total)}` : ""} MiB`}</span>
        {total !== null && total > 0 && <span>{Math.floor(received * 100 / total)}%</span>}
      </div>
      <progress aria-label="更新包下载进度" className="mt-1 h-1 w-full accent-accent"
        value={total ? received : undefined} max={total || undefined} />
    </div>
  );
}
