// Conversation fidelity: what the transcript must keep even when a provider
// reports it in a shape this plugin does not know.
import { describe, expect, it } from "vitest";
import { projectEvents, type EventRowLike } from "./capture";
import { renderInput } from "./capture-inputs";

const row = (seq: number, type: string, data: object): EventRowLike => ({ seq, type, data });

describe("conversation fidelity", () => {
  it("retains file reads and the final delegation result", () => {
    const entries = projectEvents([
      row(1, "item/completed", { item: { id: "f", type: "fileRead", path: "/repo/rules.md", content: "important rule" } }),
      row(2, "item/started", { item: { id: "d", type: "delegation", status: "pending", task: "audit" } }),
      row(3, "item/delegation/completed", { item: { id: "d", type: "delegation", status: "failed", summary: "failed to start" } }),
    ]).entries;
    expect(entries).toHaveLength(2);
    expect(entries[0]!.body).toContain("important rule");
    expect(entries[1]!.body).toContain("failed to start");
    expect(entries[1]!.body).not.toContain('"pending"');
    // Fields only the first event carried survive the final one.
    expect(entries[1]!.body).toContain("audit");
  });

  it("does not promote rejected, pending or agent requests into user instructions", () => {
    const request = (seq: number, id: string, text: string, initiator = "user") =>
      row(seq, "client/turn/requested", { requestId: id, initiator, input: [{ type: "text", text }] });
    const entries = projectEvents([
      request(1, "rejected", "wrong"), row(2, "client/turn/rejected", { requestId: "rejected" }),
      request(3, "pending", "not yet delivered"),
      request(4, "agent", "agent report", "agent"), row(5, "turn/input/accepted", { clientRequestId: "agent" }),
    ]).entries;
    expect(entries.filter((entry) => entry.kind === "user")).toHaveLength(0);
    expect(entries.some((entry) => entry.kind === "note" && entry.body.includes("agent report"))).toBe(true);
  });

  it("keeps attachments as references and unknown input parts visible", () => {
    expect(renderInput([
      { type: "text", text: "See these" },
      { type: "image", url: "https://example.com/a.png" },
      { type: "localImage", path: "shot.png" },
      { type: "localFile", name: "spec.md" },
      { type: "futurePart", value: 7 },
    ])).toBe([
      "See these",
      "[attached image reference: https://example.com/a.png]",
      "[attached file reference: shot.png]",
      "[attached file reference: spec.md]",
      '[input futurePart: {"type":"futurePart","value":7}]',
    ].join("\n\n"));
  });
});
