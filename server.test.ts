// The rpc handlers and the CLI as bb runs them: through the SDK's fake host, which
// checks every input and output against the contract.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

type Overrides = NonNullable<NonNullable<Parameters<typeof createFakePluginHost>[0]>["sdk"]>;

const THREAD = {
  id: "thr_src",
  title: "Stream the CSV exporter",
  providerId: "claude-code",
  projectId: "proj_1",
  environmentId: "env_1",
  status: "idle",
  hasPendingInteraction: false,
};

/** A message per event, seq 1..count. */
const message = (seq: number) => ({
  seq,
  type: "item/completed",
  data: { item: { type: "agentMessage", id: `m${seq}`, text: `Message ${seq}` } },
});

/** bb's event list for a thread with `count` events; each page takes `pageMs`. */
function eventsOf(count: number, pageMs = 0) {
  return vi.fn(async ({ afterSeq, limit, order }: { afterSeq?: number | string; limit?: number | string; order?: string }) => {
    if (pageMs > 0) await new Promise((resolve) => setTimeout(resolve, pageMs));
    if (order === "desc") return count > 0 ? [message(count)] : [];
    const from = Number(afterSeq ?? 0) + 1;
    const length = Math.max(0, Math.min(Number(limit), count - from + 1));
    return Array.from({ length }, (_, index) => message(from + index));
  });
}

const dropped = () =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  });

async function start(overrides: Overrides & { events?: ReturnType<typeof eventsOf> } = {}) {
  const { events = eventsOf(3), threads, ...rest } = overrides;
  const { bb, harness } = createFakePluginHost({
    pluginId: "handoff",
    sdk: {
      threads: { get: async () => THREAD, events: { list: events }, ...threads },
      environments: { get: async () => ({ hostId: "host_a", path: "/Users/dev/aurora", branchName: "feature-x" }) },
      hosts: {
        list: async () => [
          { id: "host_a", name: "laptop", status: "connected" },
          { id: "host_b", name: "mini", status: "connected" },
        ],
      },
      system: { config: async () => ({ primaryHostId: "host_a" }) },
      projects: {
        list: async () => [{ id: "proj_1", name: "aurora", sources: [{ hostId: "host_a", path: "/Users/dev/aurora", isDefault: true }] }],
      },
      providers: { list: async () => [{ id: "codex", displayName: "Codex", available: true }] },
      files: { list: async () => ({ files: [] }) },
      ...rest,
    } as Overrides,
  });
  await plugin(bb);
  return { harness, events };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("prepareHandoff", () => {
  it("measures an ordinary session", async () => {
    const { harness } = await start({ events: eventsOf(250) });
    await expect(harness.callRpc("prepareHandoff", { threadId: "thr_src" })).resolves.toMatchObject({
      title: "Stream the CSV exporter",
      providerId: "claude-code",
      branchName: "feature-x",
      hasEnvironment: true,
      sourceState: "idle",
      size: { turns: 0, entries: 250, docBytes: expect.any(Number) },
    });
  });

  it("answers in seconds for a session too long to measure, and stops reading it", async () => {
    vi.useFakeTimers();
    const { harness, events } = await start({ events: eventsOf(238_560, 200) });
    const prepared = harness.callRpc("prepareHandoff", { threadId: "thr_src" });
    await vi.advanceTimersByTimeAsync(15_000);
    // Everything the panel needs to start the handoff is there; only the size is not.
    await expect(prepared).resolves.toMatchObject({
      title: "Stream the CSV exporter",
      providerId: "claude-code",
      hasEnvironment: true,
      size: null,
    });
    const pages = events.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events.mock.calls.length).toBe(pages);
  });

  it("stops reading when the window that asked is gone", async () => {
    vi.useFakeTimers();
    const { harness, events } = await start({ events: eventsOf(5_000, 200) });
    const gone = new AbortController();
    const prepared = harness.callRpc("prepareHandoff", { threadId: "thr_src" }, { signal: gone.signal });
    await vi.advanceTimersByTimeAsync(1_000);
    gone.abort();
    // It answers rather than throws: bb logs a throwing handler as a failure of the plugin.
    await expect(prepared).resolves.toMatchObject({ size: null });
    const pages = events.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events.mock.calls.length).toBe(pages);
  });

  it("survives a dropped connection", async () => {
    const list = eventsOf(250);
    let drops = 1;
    const events = vi.fn(async (query: Parameters<typeof list>[0]) => {
      if (String(query.afterSeq) === "100" && drops-- > 0) throw dropped();
      return list(query);
    }) as unknown as typeof list;
    const { harness } = await start({ events });
    await expect(harness.callRpc("prepareHandoff", { threadId: "thr_src" }))
      .resolves.toMatchObject({ size: { entries: 250 } });
  });

  it("says what it could not read when bb stays unreachable", async () => {
    vi.useFakeTimers();
    const { harness } = await start({ threads: { get: async () => { throw dropped(); } } });
    const prepared = harness.callRpc("prepareHandoff", { threadId: "thr_src" }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await prepared as Error).message).toMatch(/dropped 3 times in a row while reading the source thread \(ECONNRESET\)/);
  });
});

describe("previewHandoff", () => {
  it("renders the document", async () => {
    const { harness } = await start();
    await expect(harness.callRpc("previewHandoff", { threadId: "thr_src" }))
      .resolves.toMatchObject({ doc: expect.stringContaining("Message 3"), truncated: false });
  });

  it("gives up on a session too long to preview and says what still works", async () => {
    vi.useFakeTimers();
    const { harness, events } = await start({ events: eventsOf(238_560, 200) });
    const preview = harness.callRpc("previewHandoff", { threadId: "thr_src" }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await preview as Error).message).toMatch(/too long to preview.*handing it off still carries all of it/i);
    const pages = events.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events.mock.calls.length).toBe(pages);
  });

  it("does not report a failure for a window that is gone", async () => {
    vi.useFakeTimers();
    const { harness } = await start({ events: eventsOf(5_000, 200) });
    const gone = new AbortController();
    const preview = harness.callRpc("previewHandoff", { threadId: "thr_src" }, { signal: gone.signal });
    await vi.advanceTimersByTimeAsync(1_000);
    gone.abort();
    await expect(preview).resolves.toMatchObject({ doc: "" });
  });
});

describe("listTargets", () => {
  it("lists agents and machines, reading the thread once", async () => {
    const { harness } = await start();
    await expect(harness.callRpc("listTargets", { threadId: "thr_src" })).resolves.toMatchObject({
      providers: [{ id: "codex", available: true }],
      machines: [{ id: "host_a", isSource: true, hasCheckout: true }, { id: "host_b", isSource: false, hasCheckout: false }],
      sourceMachineId: "host_a",
    });
    expect(harness.sdk.callsTo("threads.get")).toHaveLength(1);
  });

  it("survives a dropped connection", async () => {
    let drops = 1;
    const { harness } = await start({ threads: { get: async () => { if (drops-- > 0) throw dropped(); return THREAD; } } });
    await expect(harness.callRpc("listTargets", { threadId: "thr_src" })).resolves.toMatchObject({ sourceMachineId: "host_a" });
  });

  it("does not claim there are no agents when the machine did not answer", async () => {
    vi.useFakeTimers();
    const { harness } = await start({ providers: { list: () => new Promise<never>(() => {}) } });
    const targets = harness.callRpc("listTargets", { threadId: "thr_src" });
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(targets).resolves.toMatchObject({ providers: null, sourceMachineId: "host_a" });
  });

  it("does not show this machine's agents as those of a machine it could not look up", async () => {
    const hosts = { list: async () => { throw new Error("HTTP 500: Internal error"); } };
    const { harness } = await start({ hosts });
    await expect(harness.callRpc("listTargets", { threadId: "thr_src", machineId: "host_b" })).rejects.toThrow("Internal error");
    // Without a chosen machine the picker is simply not shown.
    await expect(harness.callRpc("listTargets", { threadId: "thr_src" })).resolves.toMatchObject({ machines: [] });
  });
});

describe("listModels", () => {
  it("survives a dropped connection", async () => {
    let drops = 1;
    const models = async () => {
      if (drops-- > 0) throw dropped();
      return { models: [{ model: "m1", displayName: "M1", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [] }] };
    };
    const { harness } = await start({ providers: { models } as Overrides["providers"] });
    await expect(harness.callRpc("listModels", { threadId: "thr_src", providerId: "codex" }))
      .resolves.toMatchObject({ models: [{ model: "m1" }] });
  });
});

describe("bb handoff", () => {
  it("targets: fails when the machine did not answer, instead of listing nothing", async () => {
    vi.useFakeTimers();
    const { harness } = await start({ providers: { list: () => new Promise<never>(() => {}) } });
    const run = harness.runCli(["targets", "--thread", "thr_src"]);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(run).resolves.toMatchObject({ exitCode: 1, stderr: expect.stringContaining("did not answer in time") });
  });

  it("--dry-run: says when the uncommitted work of the source is unknown", async () => {
    const plugins = { callRpc: async () => { throw new Error("host plugin call exceeded its deadline"); } };
    const { harness } = await start({ plugins } as Overrides);
    const run = await harness.runCli(["thr_src", "--dry-run", "--machine", "mini", "--workspace", "personal"]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toMatch(/Uncommitted work to carry: unknown.*exceeded its deadline/);
    expect(run.stdout).not.toContain("source tree is clean");
  });
});
