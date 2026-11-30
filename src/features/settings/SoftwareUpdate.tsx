import { useState } from "react";
import { Button } from "@/components/ui/button";
import { toAppError } from "@/lib/tauri";
import { version } from "../../../package.json";
import { updatesApi, type AvailableUpdate } from "./api";

type UpdateState =
  | { kind: "idle" | "checking" | "current" | "installing" }
  | { kind: "available"; update: AvailableUpdate }
  | { kind: "error"; message: string };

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
    setState({ kind: "installing" });
    try {
      await updatesApi.install(release.version);
    } catch (error) {
      setState({ kind: "error", message: toAppError(error).message });
    }
  }

  return { state, check, install };
}

export function SoftwareUpdate({ state, check, install }: ReturnType<typeof useSoftwareUpdate>) {
  const busy = state.kind === "checking" || state.kind === "installing";
  return (
    <section className="mt-4 border-t border-line pt-3">
      <div className="flex items-center justify-between">
        <div><h2 className="font-medium">软件更新</h2><p className="mt-1 text-xs text-muted">当前版本 {version}</p></div>
        {state.kind === "available" ? (
          <Button size="sm" variant="primary" onClick={() => void install(state.update)}>安装并重启</Button>
        ) : (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void check()}>
            {state.kind === "checking" ? "正在检查…" : state.kind === "installing" ? "正在安装…" : "检查更新"}
          </Button>
        )}
      </div>
      <div aria-live="polite" className="mt-1 text-xs text-muted">
        {state.kind === "current" && "已是最新版本"}
        {state.kind === "available" && <>
          <p className="text-ink-2">发现新版本 {state.update.version}</p>
          {state.update.notes && <p className="mt-1 whitespace-pre-line">{state.update.notes}</p>}
        </>}
        {state.kind === "installing" && "正在下载并验证更新，安装完成后将重启 GitDeck。"}
        {state.kind === "error" && <p role="alert" className="wrap-anywhere text-st-deleted">{state.message}</p>}
      </div>
    </section>
  );
}
