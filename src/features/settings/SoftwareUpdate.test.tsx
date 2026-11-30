// @vitest-environment jsdom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SoftwareUpdate, useSoftwareUpdate } from "./SoftwareUpdate";

function Panel() { return <SoftwareUpdate {...useSoftwareUpdate()} />; }

afterEach(() => { cleanup(); clearMocks(); });

it("手动检查并安装用户确认的版本，失败后可以重新检查", async () => {
  const invoke = vi.fn<Parameters<typeof mockIPC>[0]>(async (command) => {
    if (command === "settings_install_update") throw new Error("签名验证失败");
    return { version: "0.11.0", notes: "改进文件比较" };
  });
  mockIPC(invoke);
  render(<Panel />);
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
  await screen.findByText("发现新版本 0.11.0");
  fireEvent.click(screen.getByRole("button", { name: "安装并重启" }));
  expect((await screen.findByRole("alert")).textContent).toContain("签名验证失败");
  expect(invoke).toHaveBeenCalledWith("settings_install_update", { version: "0.11.0" });
  invoke.mockResolvedValueOnce(null);
  fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
  await screen.findByText("已是最新版本");
});
