import { afterEach, describe, expect, it, vi } from "vitest";
import { PULL_INPUT_BATCH_MS, TerminalInputBatcher } from "../lib/terminalInputBatch";

describe("TerminalInputBatcher", () => {
  afterEach(() => vi.useRealTimers());

  it("coalesces rapid printable input in order", () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const batcher = new TerminalInputBatcher((data) => sent.push(data));

    for (const key of "echo") batcher.push(key);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(PULL_INPUT_BATCH_MS);

    expect(sent).toEqual(["echo"]);
  });

  it("flushes control keys immediately with buffered text", () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const batcher = new TerminalInputBatcher((data) => sent.push(data));

    for (const key of "echo hello") batcher.push(key);
    batcher.push("\r");

    expect(sent).toEqual(["echo hello\r"]);
  });

  it("flushes pasted input immediately", () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const batcher = new TerminalInputBatcher((data) => sent.push(data));

    batcher.push("multi-line\npaste");

    expect(sent).toEqual(["multi-line\npaste"]);
  });

  it("flushes buffered input before binary input can be sent", () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const batcher = new TerminalInputBatcher((data) => sent.push(data));

    batcher.push("a");
    batcher.flush();
    batcher.push("b");
    batcher.flush();

    expect(sent).toEqual(["a", "b"]);
  });

  it("discards buffered input when a view is parked", () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const batcher = new TerminalInputBatcher((data) => sent.push(data));

    batcher.push("x");
    batcher.cancel();
    vi.advanceTimersByTime(PULL_INPUT_BATCH_MS);

    expect(sent).toEqual([]);
  });
});
