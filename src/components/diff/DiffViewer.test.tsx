// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DIFF_VIRTUALIZE_THRESHOLD, DiffViewer } from "./DiffViewer";
import type { FileDiff } from "@/lib/diff";

beforeEach(() => {
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(800);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeLargePatch(lineCount: number): string {
  const lines = [
    "diff --git a/big.ts b/big.ts",
    "index 1111111..2222222 100644",
    "--- a/big.ts",
    "+++ b/big.ts",
    `@@ -1,1 +1,${lineCount} @@`,
    "-old line",
  ];
  for (let i = 1; i <= lineCount; i++) {
    lines.push(`+const line_${i} = ${i};`);
  }
  return `${lines.join("\n")}\n`;
}

describe("DiffViewer", () => {
  it("二进制文件与空差异展示提示文案", () => {
    const { rerender } = render(
      <DiffViewer
        diff={{ path: "logo.png", oldPath: null, binary: true, truncated: false, patch: "" }}
      />,
    );
    expect(screen.getByText("二进制文件，无法显示差异")).toBeTruthy();

    rerender(
      <DiffViewer
        diff={{ path: "chmod.sh", oldPath: null, binary: false, truncated: false, patch: "" }}
      />,
    );
    expect(screen.getByText("没有可显示的文本差异（可能只修改了文件权限）")).toBeTruthy();
  });

  it("小 Diff 直接渲染全部行、行号、元信息与截断提示", () => {
    const diff: FileDiff = {
      path: "a.ts",
      oldPath: null,
      binary: false,
      truncated: true,
      patch: [
        "diff --git a/a.ts b/a.ts",
        "@@ -1,2 +1,2 @@",
        " const a = 1;",
        "-const b = 2;",
        "+const b = 3;",
        "\\ No newline at end of file",
      ].join("\n"),
    };

    const { container } = render(<DiffViewer diff={diff} />);
    expect(container.querySelector('[data-virtualized="true"]')).toBeNull();
    expect(screen.getByText("@@ -1,2 +1,2 @@")).toBeTruthy();
    expect(screen.getByText("const a = 1;")).toBeTruthy();
    expect(screen.getByText("const b = 2;")).toBeTruthy();
    expect(screen.getByText("const b = 3;")).toBeTruthy();
    expect(screen.getByText("\\ No newline at end of file")).toBeTruthy();
    expect(screen.getByText("差异内容过长，只显示前一部分")).toBeTruthy();
  });

  it("超大 Diff 启用虚拟滚动，仅挂载可视区及缓冲行", () => {
    const totalAdded = DIFF_VIRTUALIZE_THRESHOLD + 700;
    const diff: FileDiff = {
      path: "big.ts",
      oldPath: null,
      binary: false,
      truncated: true,
      patch: makeLargePatch(totalAdded),
    };

    const { container } = render(<DiffViewer diff={diff} className="max-h-[400px]" />);
    const scroller = container.querySelector('[data-virtualized="true"]');
    expect(scroller).not.toBeNull();

    const mountedRows = container.querySelectorAll("[data-index]");
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThan(120);
    expect(screen.getByText("const line_1 = 1;")).toBeTruthy();
    expect(screen.queryByText(`const line_${totalAdded} = ${totalAdded};`)).toBeNull();
    expect(screen.getByText("差异内容过长，只显示前一部分")).toBeTruthy();
  });
});
