import { call } from "@/lib/tauri";

export interface AvailableUpdate {
  version: string;
  notes: string | null;
}

export const updatesApi = {
  check: () => call<AvailableUpdate | null>("settings_check_update"),
  install: (version: string) => call<void>("settings_install_update", { version }),
};
