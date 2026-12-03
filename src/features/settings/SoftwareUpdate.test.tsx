// @vitest-environment jsdom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { updatesApi, type UpdateProgress } from "./api";
import { SoftwareUpdate, useSoftwareUpdate } from "./SoftwareUpdate";

function Panel() { return <SoftwareUpdate {...useSoftwareUpdate()} />; }

afterEach(() => { cleanup(); clearMocks(); vi.restoreAllMocks(); });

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
  expect(invoke).toHaveBeenCalledWith("settings_install_update", expect.objectContaining({ version: "0.11.0" }));
  invoke.mockResolvedValueOnce(null);
  fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
  await screen.findByText("已是最新版本");
});

it("下载显示字节数和百分比，完成后再显示验签安装", async () => {
  vi.spyOn(updatesApi, "check").mockResolvedValue({ version: "0.11.0", notes: null });
  let report!: (event: UpdateProgress) => void;
  vi.spyOn(updatesApi, "install").mockImplementation((_version, receive) => {
    report = receive;
    return new Promise<void>(() => {});
  });
  render(<Panel />);
  fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
  fireEvent.click(await screen.findByRole("button", { name: "安装并重启" }));
  act(() => report({ phase: "downloading", downloaded: 1048576, total: 4194304 }));
  expect(screen.getByText("25%")).toBeTruthy();
  expect(screen.getByText("已下载 1.00 / 4.00 MiB")).toBeTruthy();
  act(() => report({ phase: "installing" }));
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.getByText(/正在验证签名并安装/)).toBeTruthy();
});
