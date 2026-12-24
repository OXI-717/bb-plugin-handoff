import { describe, expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { captureThread, type EventRowLike } from "./capture";

interface EventQuery {
  afterSeq?: string;
  limit: string;
  order?: "asc" | "desc";
  signal?: AbortSignal;
}

/** Rows seq 1..count, each a turn start, so `turns` counts what was captured. */
const turnRows = (count: number): EventRowLike[] =>
  Array.from({ length: count }, (_, index) => ({ seq: index + 1, type: "turn/started", data: {} }));

/** bb's event list over `rows`: at most 100 per page, oldest or newest first. */
function listOf(rows: EventRowLike[]) {
  return async ({ afterSeq, limit, order }: EventQuery) => {
    const size = Number(limit);
    if (size > 100) throw new Error("Thread event limit cannot exceed 100");
    const after = rows.filter((row) => row.seq > Number(afterSeq ?? 0));
    return (order === "desc" ? after.reverse() : after).slice(0, size);
  };
}

function bbWith(list: (query: EventQuery) => Promise<EventRowLike[]>, thread: object = {}, environments?: object) {
  return {
    sdk: {
      threads: { get: async () => ({ providerId: "unknown", projectId: "p", ...thread }), events: { list } },
      environments,
    },
  } as unknown as BbPluginApi;
}

/** What fetch throws when the server closes a reused connection. */
const droppedConnection = () =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  });

describe("captureThread event pagination", () => {
  it("fails a repeated page instead of looping or claiming a complete capture", async () => {
    const rows = turnRows(250);
    const bb = bbWith(async (query) => listOf(rows)({ ...query, afterSeq: undefined }));
    await expect(captureThread(bb, "t")).rejects.toThrow(/did not advance/);
  });

  it("cuts both the document and the archive at the selected sequence", async () => {
    const page = [
      { seq: 1, type: "item/completed", data: { item: { id: "a", type: "agentMessage", text: "before" } } },
      { seq: 2, type: "item/completed", data: { item: { id: "b", type: "agentMessage", text: "future" } } },
    ];
    const capture = await captureThread(bbWith(listOf(page)), "t", { untilSeq: 1 });
    expect(capture.latestOutput).toBe("before");
    expect(capture.rawEvents).toEqual([page[0]]);
  });

  it.each([1, 100, 251])("captures all %i events within the BB page limit", async (count) => {
    const cursors: number[] = [];
    const list = listOf(turnRows(count));
    const bb = bbWith(async (query) => {
      if (query.order !== "desc") cursors.push(Number(query.afterSeq));
      return list(query);
    });
    const result = await captureThread(bb, "t");
    expect(result.eventCount).toBe(count);
    expect(result.turns).toBe(count);
    expect(cursors).toEqual(count === 251 ? [0, 100, 200] : [0]);
  });

  it("reads on past a page the server capped below the limit", async () => {
    const list = listOf(turnRows(120));
    const bb = bbWith(async (query) => (await list(query)).slice(0, 30));
    expect((await captureThread(bb, "t")).eventCount).toBe(120);
  });

  it("captures a thread that has no events yet", async () => {
    expect((await captureThread(bbWith(listOf([])), "t")).eventCount).toBe(0);
  });

  it("ends at the newest event there was, although the source keeps working", async () => {
    // Every request finds one more event, so no page is ever empty.
    const rows = turnRows(150);
    let requests = 0;
    const bb = bbWith(async (query) => {
      if (++requests > 20) throw new Error("still following the source thread");
      const page = await listOf(rows)(query);
      rows.push({ seq: rows.length + 1, type: "turn/started", data: {} });
      return page;
    });
    const capture = await captureThread(bb, "t");
    expect(capture.eventCount).toBeGreaterThanOrEqual(150);
    expect(requests).toBeLessThanOrEqual(3);
  });
});

describe("captureThread on an unreliable connection", () => {
  it("reads a page again when its connection was dropped, without repeating events", async () => {
    const list = listOf(turnRows(251));
    let failures = 1;
    const bb = bbWith(async (query) => {
      if (query.afterSeq === "100" && failures-- > 0) throw droppedConnection();
      return list(query);
    });
    const capture = await captureThread(bb, "t");
    expect(capture.rawEvents?.map((row) => row.seq)).toEqual(turnRows(251).map((row) => row.seq));
  });

  it("captures a thread whose workspace bb has already removed", async () => {
    const missing = Object.assign(new Error("HTTP 404: Environment not found"), { status: 404 });
    const capture = await captureThread(
      bbWith(listOf(turnRows(3)), { environmentId: "env_1" }, { get: async () => { throw missing; } }), "t");
    expect(capture).toMatchObject({ eventCount: 3, environmentId: "env_1", hostId: undefined, workspacePath: null });
  });

  it("refuses to go on without knowing which machine the source runs on", async () => {
    // Taken for "no workspace", this would drop the uncommitted changes of a
    // cross-machine handoff and could start it on the wrong machine.
    const failed = Object.assign(new Error("HTTP 500: Internal error"), { status: 500 });
    await expect(captureThread(
      bbWith(listOf(turnRows(3)), { environmentId: "env_1" }, { get: async () => { throw failed; } }), "t"),
    ).rejects.toThrow("Internal error");
  });

  it("stops reading as soon as it is told to", async () => {
    const stop = new AbortController();
    const list = listOf(turnRows(1_000));
    let pages = 0;
    const bb = bbWith(async (query) => {
      if (query.order !== "desc" && ++pages === 2) stop.abort(new Error("the panel is gone"));
      return list(query);
    });
    await expect(captureThread(bb, "t", { signal: stop.signal })).rejects.toThrow("the panel is gone");
    expect(pages).toBe(2);
  });
});
