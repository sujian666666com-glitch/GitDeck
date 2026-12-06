import { useVirtualizer } from "@tanstack/react-virtual";
import { memo, useEffect, useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { parseUnifiedDiff, type DiffLine, type FileDiff } from "@/lib/diff";

/** 超过该行数时启用虚拟滚动，避免超大 Diff 一次性挂载上千行 DOM */
export const DIFF_VIRTUALIZE_THRESHOLD = 300;

/**
 * 统一 Diff 查看器（Graph 提交详情与 Changes 共用）。
 * 只负责渲染内容，外层容器决定尺寸与滚动；文件名等标题由调用方展示。
 */
export function DiffViewer({ diff, className }: { diff: FileDiff; className?: string }) {
  const parsed = useMemo(() => parseUnifiedDiff(diff.patch), [diff.patch]);

  const gridStyle = useMemo<CSSProperties>(() => {
    let maxNo = 0;
    for (const line of parsed.lines) {
      if (line.oldNo !== null && line.oldNo > maxNo) maxNo = line.oldNo;
      if (line.newNo !== null && line.newNo > maxNo) maxNo = line.newNo;
    }
    const digits = Math.max(3, String(maxNo).length);
    const col = `calc(${digits}ch + 1rem)`;
    return { gridTemplateColumns: `${col} ${col} minmax(0, 1fr)` };
  }, [parsed.lines]);

  if (diff.binary) return <Notice className={className}>二进制文件，无法显示差异</Notice>;
  if (parsed.lines.length === 0) {
    return <Notice className={className}>没有可显示的文本差异（可能只修改了文件权限）</Notice>;
  }

  if (parsed.lines.length > DIFF_VIRTUALIZE_THRESHOLD) {
    return (
      <VirtualizedDiffLines
        lines={parsed.lines}
        gridStyle={gridStyle}
        truncated={diff.truncated}
        className={className}
      />
    );
  }

  return (
    <div
      className={cn(
        "overflow-auto bg-surface font-mono text-[12px] leading-5 select-text [tab-size:4]",
        className,
      )}
    >
      <div className="w-full">
        {parsed.lines.map((line, index) => (
          <DiffRow key={index} line={line} gridStyle={gridStyle} />
        ))}
      </div>
      {diff.truncated && <Notice>差异内容过长，只显示前一部分</Notice>}
    </div>
  );
}

function VirtualizedDiffLines({
  lines,
  gridStyle,
  truncated,
  className,
}: {
  lines: DiffLine[];
  gridStyle: CSSProperties;
  truncated: boolean;
  className?: string;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 20,
    measureElement: (el) => {
      const height = el.getBoundingClientRect().height;
      return height > 0 ? height : 20;
    },
    overscan: 25,
  });

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
    virtualizer.measure();
  }, [lines, virtualizer]);

  return (
    <div
      ref={scrollRef}
      data-virtualized="true"
      className={cn(
        "overflow-auto bg-surface font-mono text-[12px] leading-5 select-text [tab-size:4]",
        className,
      )}
    >
      <div
        style={{
          height: `${virtualizer.getTotalSize()}px`,
          width: "100%",
          position: "relative",
        }}
      >
        {virtualizer.getVirtualItems().map((virtualRow) => (
          <div
            key={virtualRow.key}
            data-index={virtualRow.index}
            ref={virtualizer.measureElement}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              transform: `translateY(${virtualRow.start}px)`,
            }}
          >
            <DiffRow line={lines[virtualRow.index]} gridStyle={gridStyle} />
          </div>
        ))}
      </div>
      {truncated && <Notice>差异内容过长，只显示前一部分</Notice>}
    </div>
  );
}

const gutter = "select-none whitespace-nowrap px-2 text-right text-faint tabular-nums";

const DiffRow = memo(function DiffRow({
  line,
  gridStyle,
}: {
  line: DiffLine;
  gridStyle: CSSProperties;
}) {
  if (line.kind === "hunk") {
    return (
      <div className="min-h-5 bg-diff-hunk-bg px-3 py-0.5 text-diff-hunk whitespace-pre-wrap [overflow-wrap:anywhere]">
        {line.text}
      </div>
    );
  }
  if (line.kind === "meta") {
    return (
      <div className="grid text-muted" style={gridStyle}>
        <span className={gutter} aria-hidden="true" />
        <span className={gutter} aria-hidden="true" />
        <span className="min-h-5 px-3 italic">{line.text}</span>
      </div>
    );
  }

  const tone =
    line.kind === "add"
      ? { row: "bg-diff-add-bg", gutter: "bg-diff-add-gutter", sign: "+", signColor: "text-diff-add" }
      : line.kind === "del"
        ? { row: "bg-diff-del-bg", gutter: "bg-diff-del-gutter", sign: "-", signColor: "text-diff-del" }
        : { row: "", gutter: "", sign: " ", signColor: "" };

  return (
    <div className={cn("grid", tone.row)} style={gridStyle}>
      <span className={cn(gutter, tone.gutter)}>{line.oldNo ?? ""}</span>
      <span className={cn(gutter, tone.gutter)}>{line.newNo ?? ""}</span>
      <span className="min-h-5 px-3 whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
        <span className={cn("mr-2 inline-block w-2 select-none", tone.signColor)}>{tone.sign}</span>
        {line.text}
      </span>
    </div>
  );
});

function Notice({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("px-4 py-6 text-center text-[12px] text-muted", className)}>{children}</div>;
}
