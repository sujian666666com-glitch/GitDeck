import { describe, expect, it } from "vitest";
import type { Channel } from "@tauri-apps/api/core";
import type { TerminalEvent } from "./api";
import { decodeBase64, encodeBase64 } from "./codec";
import { terminalMock } from "./mock";

describe("terminal base64 codec", () => {
  it("matches RFC 4648 vectors", () => {
    const vectors: [string, string][] = [
      ["", ""],
      ["f", "Zg=="],
      ["fo", "Zm8="],
      ["foo", "Zm9v"],
      ["foob", "Zm9vYg=="],
      ["fooba", "Zm9vYmE="],
      ["foobar", "Zm9vYmFy"],
    ];
    for (const [plain, encoded] of vectors) {
      const bytes = new TextEncoder().encode(plain);
      expect(encodeBase64(bytes)).toBe(encoded);
      expect(decodeBase64(encoded)).toEqual(bytes);
    }
  });

  it("round-trips all 256 byte values, ANSI escapes, and multi-byte UTF-8", () => {
    const allBytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(decodeBase64(encodeBase64(allBytes))).toEqual(allBytes);

    const text = "\x1b[32m中文终端输出\x1b[0m 🚀\r\n";
    const encoded = encodeBase64(new TextEncoder().encode(text));
    expect(new TextDecoder().decode(decodeBase64(encoded))).toBe(text);
  });

  it("handles large payloads without exceeding call stack", () => {
    const large = new Uint8Array(100_000);
    for (let i = 0; i < large.length; i++) large[i] = i & 0xff;
    const encoded = encodeBase64(large);
    expect(decodeBase64(encoded)).toEqual(large);
  });
});

describe("terminalMock", () => {
  it("emits base64-encoded output events", () => {
    const events: TerminalEvent[] = [];
    const onEvent = {
      onmessage: (event: TerminalEvent) => events.push(event),
    } as unknown as Channel<TerminalEvent>;

    const id = terminalMock.terminal_open({ repoPath: "/tmp/demo", onEvent }) as string;
    terminalMock.terminal_write({ sessionId: id, data: "pwd\r" });
    terminalMock.terminal_close({ sessionId: id });

    expect(events.length).toBeGreaterThan(1);
    const decoded = events
      .filter((e): e is Extract<TerminalEvent, { type: "output" }> => e.type === "output")
      .map(e => new TextDecoder().decode(decodeBase64(e.data)))
      .join("");
    expect(decoded).toContain("浏览器预览");
    expect(decoded).toContain("/tmp/demo");
  });
});
