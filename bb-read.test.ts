import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  droppedConnection,
  isUnanswered,
  NoAnswerError,
  READ_ATTEMPTS,
  READ_TIMEOUT_MS,
  readFromBb,
  withinBudget,
} from "./bb-read";

const dropped = (code = "ECONNRESET") =>
  Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read failed"), { code }) });
const answered = (status: number) => Object.assign(new Error(`HTTP ${status}: refused`), { status });
const never = () => new Promise<never>(() => {});

/** A signal that counts who still listens to it. */
function countedSignal() {
  const controller = new AbortController();
  const { signal } = controller;
  let listeners = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((...args: Parameters<typeof add>) => { listeners++; add(...args); }) as typeof add;
  signal.removeEventListener = ((...args: Parameters<typeof remove>) => { listeners--; remove(...args); }) as typeof remove;
  return { controller, signal, listeners: () => listeners };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("droppedConnection", () => {
  it("recognizes what the runtime really throws", async () => {
    const endings: ((socket: Socket) => void)[] = [
      (socket) => socket.destroy(),
      (socket) => socket.resetAndDestroy(),
      // The connection dies halfway through the answer.
      (socket) => socket.write("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nhalf", () => socket.destroy()),
    ];
    for (const end of endings) {
      const server = createServer((request) => end(request.socket)).listen(0, "127.0.0.1");
      try {
        await new Promise((resolve) => server.once("listening", resolve));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
        const error = await fetch(url).then((response) => response.text()).catch((reason: unknown) => reason);
        expect(droppedConnection(error)).toMatch(/^(ECONNRESET|UND_ERR_SOCKET)$/);
      } finally {
        server.close();
      }
    }
  });

  it("leaves every other failure alone", () => {
    expect(droppedConnection(answered(500))).toBeNull();
    // Never connected, so nothing was sent: that is an answer about a write, too.
    expect(droppedConnection(dropped("ECONNREFUSED"))).toBeNull();
    expect(droppedConnection(new DOMException("aborted", "AbortError"))).toBeNull();
    expect(droppedConnection("fetch failed")).toBeNull();
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    expect(droppedConnection(loop)).toBeNull();
  });
});

describe("isUnanswered", () => {
  it("covers a dropped connection and bb's own request limit, not a refusal", () => {
    expect(isUnanswered(dropped("UND_ERR_SOCKET"))).toBe(true);
    expect(isUnanswered(Object.assign(new Error("BB request timed out"), { name: "BbRequestTimeoutError" }))).toBe(true);
    expect(isUnanswered(answered(400))).toBe(false);
  });
});

describe("readFromBb", () => {
  it("asks once when bb answers", async () => {
    const read = vi.fn(async () => "answer");
    await expect(readFromBb("it", read)).resolves.toBe("answer");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("asks again when the connection is dropped", async () => {
    vi.useFakeTimers();
    const read = vi.fn<() => Promise<string>>()
      .mockRejectedValueOnce(dropped()).mockRejectedValueOnce(dropped("UND_ERR_SOCKET")).mockResolvedValue("answer");
    const result = readFromBb("it", read);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBe("answer");
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("gives up after the last attempt and says what it was reading and why it failed", async () => {
    vi.useFakeTimers();
    const failure = dropped();
    const read = vi.fn(async () => { throw failure; });
    const result = readFromBb("the history", read).catch((error: unknown) => error as Error);
    await vi.runAllTimersAsync();
    const error = await result;
    expect((error as Error).message).toMatch(/dropped 3 times in a row while reading the history \(ECONNRESET\)/);
    expect((error as Error).cause).toBe(failure);
    expect(read).toHaveBeenCalledTimes(READ_ATTEMPTS);
  });

  it("passes on an error bb answered with, without asking again", async () => {
    const refusal = answered(500);
    const read = vi.fn(async () => { throw refusal; });
    await expect(readFromBb("it", read)).rejects.toBe(refusal);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("takes the SDK's own request limit for silence, not for an answer", async () => {
    const limit = Object.assign(new Error("BB request timed out"), { name: "BbRequestTimeoutError" });
    const read = vi.fn(async () => { throw limit; });
    const error = await readFromBb("the history", read).catch((error: unknown) => error as Error);
    expect(error).toBeInstanceOf(NoAnswerError);
    expect((error as Error).message).toMatch(/did not answer in time while reading the history/);
    expect((error as Error).cause).toBe(limit);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("stops waiting for a silent server and cancels the request", async () => {
    vi.useFakeTimers();
    let request: AbortSignal | undefined;
    const read = vi.fn((signal: AbortSignal) => { request = signal; return never(); });
    const result = readFromBb("the history", read).catch((error: unknown) => error as Error);
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1);
    expect(request?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(request?.aborted).toBe(true);
    expect(((await result) as Error).message).toMatch(/did not answer within 30 seconds while reading the history/);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("stops at once when the caller leaves during a request", async () => {
    const stop = new AbortController();
    let request: AbortSignal | undefined;
    const read = vi.fn((signal: AbortSignal) => { request = signal; return never(); });
    const result = readFromBb("it", read, { signal: stop.signal });
    stop.abort(new Error("gone"));
    await expect(result).rejects.toThrow("gone");
    expect(request?.aborted).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not ask again for a caller who left between attempts", async () => {
    const stop = new AbortController();
    const read = vi.fn(async () => { throw dropped(); });
    const result = readFromBb("it", read, { signal: stop.signal });
    setTimeout(() => stop.abort(new Error("gone")), 20);
    await expect(result).rejects.toThrow("gone");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("leaves nothing behind on a signal that outlives thousands of reads", async () => {
    const { signal, listeners } = countedSignal();
    for (let page = 0; page < 50; page++) await readFromBb("a page", async () => page, { signal });
    expect(listeners()).toBe(0);
  });
});

describe("withinBudget", () => {
  it("returns the result when the work is done in time", async () => {
    await expect(withinBudget(1_000, new AbortController().signal, async () => 7)).resolves.toBe(7);
  });

  it("returns null and stops the work when time is up", async () => {
    vi.useFakeTimers();
    let working: AbortSignal | undefined;
    const result = withinBudget(1_000, new AbortController().signal, (signal) => { working = signal; return never(); });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBeNull();
    expect(working?.aborted).toBe(true);
  });

  it("returns null when nobody waits for the answer any more", async () => {
    const stop = new AbortController();
    const result = withinBudget(60_000, stop.signal, never);
    stop.abort();
    await expect(result).resolves.toBeNull();
  });

  it("does not hide a real failure", async () => {
    await expect(withinBudget(1_000, new AbortController().signal, async () => { throw answered(500); }))
      .rejects.toThrow("HTTP 500");
  });
});
