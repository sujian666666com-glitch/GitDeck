import { Channel } from "@tauri-apps/api/core";
import { call } from "@/lib/tauri";

export interface AvailableUpdate {
  version: string;
  notes: string | null;
}

export type UpdateProgress =
  | { phase: "downloading"; downloaded: number; total: number | null }
  | { phase: "installing" };

export const updatesApi = {
  check: () => call<AvailableUpdate | null>("settings_check_update"),
  install(version: string, receive: (event: UpdateProgress) => void) {
    const onProgress = new Channel<UpdateProgress>(receive);
    return call<void>("settings_install_update", { version, onProgress });
  },
};
