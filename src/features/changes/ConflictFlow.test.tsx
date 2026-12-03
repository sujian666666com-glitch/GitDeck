// @vitest-environment jsdom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Tooltip } from "radix-ui";
import { afterEach, expect, it, vi } from "vitest";
import { ChangesView } from "./ChangesView";
import { changesMock, mockMergeConflict } from "./mock";
import { saveCommitAiConfig } from "@/features/settings/commitAiConfig";

function open(repo: string) {
  saveCommitAiConfig({ baseUrl: "http://localhost", model: "demo", apiKey: "" });
  const finish = vi.fn();
  mockMergeConflict(repo, finish);
  const invoke = vi.fn<Parameters<typeof mockIPC>[0]>((cmd, args) => changesMock[cmd](args ?? {}));
  mockIPC(invoke);
  render(<Tooltip.Provider><ChangesView repoPath={repo} active showChanges={() => {}} /></Tooltip.Provider>);
  return { finish, invoke };
}
afterEach(() => { cleanup(); clearMocks(); localStorage.clear(); vi.restoreAllMocks(); });

it("自动提示，跳过保留冲突，重新进入后按推荐方案暂存，用户确认后才完成合并", async () => {
  const { finish, invoke } = open("/test/pick-and-skip");
  fireEvent.click(await screen.findByRole("button", { name: "AI 辅助解决" }));
  await screen.findByText("登录超时应该怎么处理？");
  fireEvent.click(screen.getByRole("button", { name: "跳过" }));
  await screen.findByText("仍有 1 个文件需要处理");
  expect(invoke.mock.calls.some(([cmd]) => cmd === "changes_conflict_apply")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "返回更改列表" }));
  fireEvent.click(screen.getByRole("button", {name:"解决冲突"}));
  fireEvent.click(await screen.findByRole("button", { name: "AI 辅助解决" }));
  fireEvent.click(await screen.findByRole("button", { name: /保留配置项，默认 60 秒/ }));
  await screen.findByText("所有冲突均已解决");
  expect(invoke).toHaveBeenCalledWith("changes_conflict_apply", expect.objectContaining({
    resolution: { kind: "hunk", index: 0, content: "export const timeout = settings.timeout ?? 60;\n" },
  }));
  expect(finish).not.toHaveBeenCalled();
  const done = within(screen.getByRole("dialog", { name: "冲突处理结果" }));
  fireEvent.click(done.getByRole("button", { name: "完成合并" }));
  await waitFor(() => expect(finish).toHaveBeenCalledOnce());
});

it("自填处理方式会得到对应的替换文本", async () => {
  const { invoke } = open("/test/custom-answer");
  fireEvent.click(await screen.findByRole("button", { name: "AI 辅助解决" }));
  const input = await screen.findByRole("textbox", { name: "自行填写处理方式" });
  fireEvent.change(input, { target: { value: "保留配置项，默认 90 秒" } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await screen.findByText("所有冲突均已解决");
  expect(invoke).toHaveBeenCalledWith("changes_conflict_apply", expect.objectContaining({
    resolution: { kind: "hunk", index: 0, content: "export const timeout = settings.timeout ?? 90;\n" },
  }));
});

it("手动模式支持修改选择的内容，无需模型", async () => {
  const { invoke } = open("/test/manual-answer");
  fireEvent.click(await screen.findByRole("button", { name: "手动解决" }));
  fireEvent.click(await screen.findByRole("button", { name: "采用右侧" }));
  const result = screen.getByRole("textbox", { name: "最终结果" }) as HTMLTextAreaElement;
  expect(result.value).toContain("settings.timeout");
  fireEvent.change(result, { target: { value: "export const timeout = 45;\n" } });
  fireEvent.click(screen.getByRole("button", { name: "应用结果" }));
  await screen.findByText("所有冲突均已解决");
  expect(invoke.mock.calls.some(([cmd]) => cmd === "changes_conflict_ask")).toBe(false);
});
