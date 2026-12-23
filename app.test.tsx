// @vitest-environment jsdom
// The Hand off panel as bb mounts it: the registered thread tab, with the test
// answering its rpc calls.
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";

// jsdom has no media queries; the vendored controls ask for the pointer type.
window.matchMedia = (query) =>
  ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;

const app = await loadPluginApp(() => import("./app"));

const PREPARED = {
  title: "Stream the CSV exporter",
  providerId: "claude-code",
  size: { turns: 3, entries: 12, docBytes: 4_096 },
  nativeSessionPath: null,
  workspacePath: "/Users/dev/aurora",
  branchName: "feature-x",
  hasEnvironment: true,
  sourceState: "idle",
};
const CODEX = { id: "codex", displayName: "Codex", available: true, logoUrl: null, iconTint: null };
const TARGETS = {
  providers: [CODEX],
  machines: [{ id: "host_a", name: "laptop", connected: true, isSource: true, hasCheckout: true }],
  sourceMachineId: "host_a",
};
const STARTED = {
  newThreadId: "thr_new", docBytes: 1, briefing: "off", targetMachine: null, crossMachine: false, patchPath: null, notes: [],
};
const pending = () => new Promise<never>(() => {});

function open(rpc: Record<string, () => unknown> = {}) {
  return renderSlot(app.tabs[0]! as Parameters<typeof renderSlot>[0], { threadId: "thr_src", params: null }, {
    rpc: {
      prepareHandoff: () => PREPARED,
      listTargets: () => TARGETS,
      listModels: () => ({ models: [] }),
      history: () => ({ handoffs: [] }),
      startHandoff: () => STARTED,
      ...rpc,
    },
    context: { projectId: "proj_1", threadId: "thr_src" },
  });
}

const chooseCodex = async () => fireEvent.click(await screen.findByRole("radio", { name: /Codex/ }));
const button = (name: RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const callsTo = (slot: ReturnType<typeof open>, method: string) =>
  slot.inspection.rpcCalls.filter((call) => call.method === method);

afterEach(cleanup);

describe("Hand off panel", () => {
  it("shows how much an ordinary session holds", async () => {
    open();
    expect(await screen.findByText("3 turns")).toBeTruthy();
    expect(screen.getByText("12 entries")).toBeTruthy();
    expect(screen.getByText("4 KB")).toBeTruthy();
  });

  it("shows a session too long to measure as just that, not as an error", async () => {
    open({ prepareHandoff: () => ({ ...PREPARED, size: null }) });
    expect(await screen.findByText(/^Long session/)).toBeTruthy();
    expect(screen.getByText("feature-x")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("hands off without waiting for the session to be measured", async () => {
    const slot = open({ prepareHandoff: pending });
    await chooseCodex();
    expect(button(/Hand off to Codex/).disabled).toBe(false);
    fireEvent.click(button(/Hand off to Codex/));
    await waitFor(() => expect(slot.inspection.navigateCalls).toHaveLength(1));
    expect(callsTo(slot, "startHandoff")).toHaveLength(1);
  });

  it("still hands off when the session could not be read, and offers to read it again", async () => {
    const prepareHandoff = vi.fn(() => PREPARED as unknown)
      .mockImplementationOnce(() => { throw new Error("The connection to bb was dropped 3 times in a row"); });
    open({ prepareHandoff });
    expect((await screen.findByRole("alert")).textContent).toContain("dropped 3 times in a row");
    await chooseCodex();
    expect(button(/Hand off to Codex/).disabled).toBe(false);
    fireEvent.click(button(/Retry/));
    expect(await screen.findByText("3 turns")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["could not be asked for", () => { throw new Error("The connection to bb was dropped 3 times in a row"); }, /dropped 3 times in a row/],
    ["did not arrive in time", () => ({ ...TARGETS, providers: null }), /laptop did not answer in time/],
  ])("does not call the agents missing when their list %s", async (_, failing, message) => {
    const listTargets = vi.fn(() => TARGETS as unknown).mockImplementationOnce(failing);
    open({ listTargets });
    expect((await screen.findByRole("alert")).textContent).toMatch(message);
    expect(screen.queryByText(/Install a provider CLI/)).toBeNull();
    fireEvent.click(button(/Retry/));
    expect(await screen.findByRole("radio", { name: /Codex/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does say so when a machine has no agents", async () => {
    open({ listTargets: () => ({ ...TARGETS, providers: [] }) });
    expect(await screen.findByText(/Install a provider CLI/)).toBeTruthy();
  });

  it("says why a preview failed, and tries again the next time it is opened", async () => {
    const previewHandoff = vi.fn(() => ({ doc: "The whole story", docBytes: 15, truncated: false }) as unknown)
      .mockImplementationOnce(() => { throw new Error("This session is too long to preview."); });
    const slot = open({ previewHandoff });
    fireEvent.click(button(/Preview/));
    expect(await screen.findByText(/too long to preview/)).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(button(/Preview/));
    expect(await screen.findByText(/The whole story/)).toBeTruthy();
    expect(callsTo(slot, "previewHandoff")).toHaveLength(2);
  });
});
