// Cross-machine transfer. Every bb thread is pinned to one enrolled machine,
// so moving a session to another one is three decisions: which host, which
// workspace on that host, and what working state has to travel alongside the
// transcript because the git remote does not carry it.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MACHINE_READ_TIMEOUT_MS, readFromBb, withinBudget } from "./bb-read";

export type WorkspaceMode = "reuse" | "checkout" | "worktree" | "personal";

export interface Machine {
  id: string;
  name: string;
  connected: boolean;
  isPrimary: boolean;
}

/** A transfer the user can fix by choosing differently; message is user-facing. */
export class TransferError extends Error {}

export async function listMachines(bb: BbPluginApi, signal?: AbortSignal): Promise<Machine[]> {
  const hosts = await readFromBb("the list of machines", (stop) => bb.sdk.hosts.list({ signal: stop }), { signal });
  let primaryHostId: string | null = null;
  try {
    const config = await readFromBb("bb's configuration", (stop) => bb.sdk.system.config({ signal: stop }), { signal });
    primaryHostId = config.primaryHostId ?? null;
  } catch {
    // No primary reported — every machine is then treated as non-primary.
  }
  return hosts.map((host) => ({
    id: host.id,
    name: host.name,
    connected: host.status === "connected",
    isPrimary: host.id === primaryHostId,
  }));
}

/** Resolve a machine by id or (case-insensitive) name. */
export function matchMachine(machines: Machine[], needle: string): Machine | null {
  const trimmed = needle.trim();
  const lowered = trimmed.toLowerCase();
  return (
    machines.find((machine) => machine.id === trimmed) ??
    machines.find((machine) => machine.name.toLowerCase() === lowered) ??
    null
  );
}

export async function resolveMachine(bb: BbPluginApi, needle: string): Promise<Machine> {
  const machines = await listMachines(bb);
  const match = matchMachine(machines, needle);
  if (!match) {
    const known = machines.map((machine) => machine.name).join(", ") || "(none)";
    throw new TransferError(`Unknown machine "${needle}". Enrolled machines: ${known}`);
  }
  return match;
}

// --- Planning ---------------------------------------------------------------

export interface TransferPlan {
  /** Undefined targets bb's primary host, matching the spawn API. */
  hostId: string | undefined;
  hostName: string | null;
  /** True when the target machine differs from the source thread's machine. */
  crossMachine: boolean;
  sourceHostName: string | null;
  workspace: WorkspaceMode;
  /** Absolute path on the target host — "checkout" mode only. */
  checkoutPath: string | null;
  /** Branch the new worktree is based on, when the target host has it. */
  baseBranch: string | null;
  /** Planning adjustments worth telling the user and the receiving agent. */
  notes: string[];
}

export interface TransferInputs {
  projectId: string;
  /** Host the source thread runs on; undefined when its environment is gone. */
  sourceHostId: string | undefined;
  sourceBranch: string | null;
  hasEnvironment: boolean;
  workspace: WorkspaceMode;
  /** Target machine id or name; omit to stay on the source machine. */
  machine?: string | null;
}

/** Remote lookups in a handler get this long before they are written off. */
export const REMOTE_LOOKUP_TIMEOUT_MS = 3_000;

/**
 * Ask a machine, but not for long. Null means "unknown", never "no".
 *
 * Anything routed at an explicit `hostId` can reach another machine, and a
 * machine that is asleep or off the network does not fail fast — it just never
 * answers.
 */
async function askMachine<T>(
  what: string,
  signal: AbortSignal | undefined,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  try {
    return await withinBudget(REMOTE_LOOKUP_TIMEOUT_MS, signal, (stop) => readFromBb(what, read, { signal: stop }));
  } catch {
    return null;
  }
}

/** The sources a checkout lookup needs, without refetching the project list. */
export interface ProjectSourceLike {
  hostId: string | null;
  path: string | null;
  isDefault?: boolean;
}

/** The project's checkout on one host, preferring the default source. */
export function sourcePathOnHostFrom(
  sources: readonly ProjectSourceLike[],
  hostId: string,
): string | null {
  const onHost = sources.filter((source) => source.hostId === hostId);
  const chosen = onHost.find((source) => source.isDefault) ?? onHost[0];
  return chosen?.path ?? null;
}

/** The project's checkout on one host, preferring the default source. */
export async function sourcePathOnHost(
  bb: BbPluginApi,
  projectId: string,
  hostId: string,
): Promise<string | null> {
  const sources = await projectSources(bb, projectId);
  return sourcePathOnHostFrom(sources, hostId);
}

/** One project-list fetch, reusable across every machine in a request. */
export async function projectSources(
  bb: BbPluginApi,
  projectId: string,
  signal?: AbortSignal,
): Promise<readonly ProjectSourceLike[]> {
  // A failure surfaces. Read as "no sources", it would tell the user to add a
  // checkout that the project already has.
  const projects = await readFromBb("the project list", (stop) =>
    bb.sdk.projects.list({ includePersonal: true, signal: stop }), { signal });
  return projects.find((candidate) => candidate.id === projectId)?.sources ?? [];
}

/** Provider discovery, bounded. Null when the machine did not answer: that is not "no agents". */
export async function listProvidersBounded(
  bb: BbPluginApi,
  args: { hostId: string } | { environmentId: string } | undefined,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<BbPluginApi["sdk"]["providers"]["list"]>> | null> {
  return askMachine("the installed agents", signal, (stop) => bb.sdk.providers.list({ ...args, signal: stop }));
}

/** Null when it could not be checked. */
async function hostHasBranch(
  bb: BbPluginApi,
  projectId: string,
  hostId: string,
  branch: string,
): Promise<boolean | null> {
  // Listing branches runs git on `hostId`, which may be another machine.
  const found = await askMachine("the project's branches", undefined, (stop) =>
    bb.sdk.projects.branches({ projectId, hostId, query: branch, limit: "100", signal: stop }));
  return found && found.branches.includes(branch);
}

/**
 * Decide where the handed-off thread runs and validate that it can. Throws
 * TransferError with an actionable message rather than letting a spawn fail
 * with a bb-internal one.
 */
export async function planTransfer(bb: BbPluginApi, inputs: TransferInputs): Promise<TransferPlan> {
  // Staying on the source machine must not depend on the host list, so a
  // failure to enumerate machines is only fatal when one was actually named.
  const machines = inputs.machine
    ? await listMachines(bb)
    : await listMachines(bb).catch(() => [] as Machine[]);
  const source = inputs.sourceHostId
    ? (machines.find((machine) => machine.id === inputs.sourceHostId) ?? null)
    : null;

  let target: Machine | null = null;
  if (inputs.machine) {
    target = matchMachine(machines, inputs.machine);
    if (!target) {
      const known = machines.map((machine) => machine.name).join(", ") || "(none)";
      throw new TransferError(`Unknown machine "${inputs.machine}". Enrolled machines: ${known}`);
    }
  } else {
    target = source;
  }

  const hostId = target?.id ?? inputs.sourceHostId;
  const crossMachine = Boolean(inputs.sourceHostId) && hostId !== inputs.sourceHostId;
  const notes: string[] = [];
  if (target && crossMachine && !target.connected) {
    throw new TransferError(
      `${target.name} is disconnected — bring it online before handing a session to it.`,
    );
  }

  const plan: TransferPlan = {
    hostId,
    hostName: target?.name ?? null,
    crossMachine,
    sourceHostName: source?.name ?? null,
    workspace: inputs.workspace,
    checkoutPath: null,
    baseBranch: null,
    notes,
  };
  const targetLabel = plan.hostName ?? "the target machine";

  if (inputs.workspace === "reuse") {
    if (crossMachine) {
      throw new TransferError(
        `"Same workspace" reuses the source thread's environment, which lives on ${plan.sourceHostName ?? "the source machine"}. To run on ${targetLabel}, choose the project checkout there, a new worktree, or a blank workspace.`,
      );
    }
    if (!inputs.hasEnvironment) {
      throw new TransferError("Source thread has no environment to reuse — pick worktree or personal.");
    }
    return plan;
  }

  if (inputs.workspace === "personal") return plan;

  if (inputs.workspace === "checkout") {
    const checkoutPath = hostId ? await sourcePathOnHost(bb, inputs.projectId, hostId) : null;
    if (!checkoutPath) {
      throw new TransferError(
        `This project has no checkout on ${targetLabel} — add one to the project's sources first, or hand off to a new worktree or a blank workspace.`,
      );
    }
    plan.checkoutPath = checkoutPath;
    return plan;
  }

  // worktree. Same-machine keeps its long-standing "isolated copy off the
  // default branch" meaning; crossing machines it would silently strand the
  // agent on the wrong history, so there the source branch is carried over.
  if (crossMachine && hostId) {
    if (!(await sourcePathOnHost(bb, inputs.projectId, hostId))) {
      throw new TransferError(
        `This project has no checkout on ${targetLabel}, so there is nothing to build a worktree from. Add a source for it there, or hand off to a blank personal workspace.`,
      );
    }
    if (inputs.sourceBranch) {
      const there = await hostHasBranch(bb, inputs.projectId, hostId, inputs.sourceBranch);
      if (there) {
        plan.baseBranch = inputs.sourceBranch;
      } else {
        notes.push(
          there === null
            ? `Could not check whether branch \`${inputs.sourceBranch}\` exists on ${targetLabel}, so the new worktree is based on the default branch. Switch it to that branch to continue from the same commits.`
            : `Branch \`${inputs.sourceBranch}\` does not exist on ${targetLabel}, so the new worktree is based on the default branch. Push that branch to continue from the same commits.`,
        );
      }
    }
  }
  return plan;
}

// --- Working state ----------------------------------------------------------

export interface WorkingFile {
  path: string;
  status: string;
}

export interface WorkingState {
  branch: string | null;
  headSha: string | null;
  dirty: boolean;
  files: WorkingFile[];
  insertions: number;
  deletions: number;
  /** Unified diff of everything uncommitted; null when clean or unavailable. */
  patch: string | null;
  /** The diff did not fit, so the patch holds only the files that fit whole. */
  patchTruncated: boolean;
  /** Uncommitted files left out of a truncated patch. */
  patchOmitted: string[];
  /** Why there is no patch, when there is uncommitted work but no diff. */
  note: string | null;
}

/** A patch beyond this is not worth shipping through a handoff. */
export const MAX_PATCH_BYTES = 2_000_000;

/**
 * bb's bundled Git plugin owns workspace git reads. These are the parts of its
 * `workspaceStatus` and `diff` results this plugin reads (`bb plugin rpc
 * inspect bb--git` prints the full contract).
 */
const GIT_PLUGIN_ID = "bb--git";

const gitUnavailableSchema = z.union([
  z.object({ outcome: z.literal("not_applicable"), message: z.string() }),
  z.object({ outcome: z.literal("unavailable"), failure: z.object({ message: z.string() }) }),
]);

const gitWorkspaceStatusSchema = z.union([
  z.object({
    outcome: z.literal("available"),
    workspace: z.object({
      workingTree: z.object({
        files: z.array(z.object({ path: z.string(), status: z.string() })),
        hasUncommittedChanges: z.boolean(),
        insertions: z.number(),
        deletions: z.number(),
      }),
      checkout: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("branch"), branchName: z.string(), headSha: z.string().nullable() }),
        z.object({ kind: z.literal("detached"), headSha: z.string().nullable() }),
        z.object({ kind: z.literal("unborn"), branchName: z.string().nullable() }),
        z.object({ kind: z.literal("unknown") }),
      ]),
    }),
  }),
  gitUnavailableSchema,
]);

const gitDiffSchema = z.union([
  z.object({
    outcome: z.literal("available"),
    diff: z.object({ diff: z.string(), truncated: z.boolean() }),
  }),
  gitUnavailableSchema,
]);

/**
 * A diff cut at a byte limit ends mid-hunk, and `git apply` rejects the whole
 * patch over one broken hunk. Keep only the file sections before the cut, so
 * the patch still applies and carries every file that fit.
 */
export function wholeFilesOnly(diff: string): string {
  const lastFile = diff.lastIndexOf("\ndiff --git ");
  return lastFile === -1 ? "" : diff.slice(0, lastFile + 1);
}

/**
 * How git writes a path in a diff header: as is, or C-quoted with octal escapes
 * when it holds a quote, a backslash, a control character or a non-ASCII byte.
 */
function gitHeaderPath(path: string): string {
  if (!/["\\\x00-\x1f\x7f-\uffff]/.test(path)) return path;
  const named: Record<number, string> = { 7: "a", 8: "b", 9: "t", 10: "n", 11: "v", 12: "f", 13: "r", 34: '"', 92: "\\" };
  let out = "";
  for (const byte of new TextEncoder().encode(path)) {
    if (named[byte]) out += `\\${named[byte]}`;
    else if (byte < 0x20 || byte >= 0x7f) out += `\\${byte.toString(8).padStart(3, "0")}`;
    else out += String.fromCharCode(byte);
  }
  return `"${out}"`;
}

/** Whether a unified diff has a section for this path. */
function patchCovers(patch: string, path: string): boolean {
  const a = gitHeaderPath(`a/${path}`);
  const b = gitHeaderPath(`b/${path}`);
  return patch.includes(`diff --git ${a} `) || patch.includes(` ${b}\n`);
}

/**
 * The source workspace's git state, including a patch of everything
 * uncommitted. Cross-machine handoffs need this because the target machine
 * only ever sees what has been pushed.
 *
 * Null when the workspace is not a git repository. Throws when its state could
 * not be read: the user has to hear that, or work left behind goes unnoticed.
 */
export async function captureWorkingState(
  bb: BbPluginApi,
  environmentId: string,
): Promise<WorkingState | null> {
  const status = await readFromBb("the source workspace's git state", (signal) =>
    bb.sdk.plugins.callRpc({
      pluginId: GIT_PLUGIN_ID,
      method: "workspaceStatus",
      input: { environmentId },
      outputSchema: gitWorkspaceStatusSchema,
      signal,
    }), { timeoutMs: MACHINE_READ_TIMEOUT_MS });
  if (status.outcome === "not_applicable") return null;
  if (status.outcome === "unavailable") throw new Error(status.failure.message);
  const { workingTree, checkout } = status.workspace;
  const branch = checkout.kind === "branch" || checkout.kind === "unborn" ? checkout.branchName : null;
  const headSha = "headSha" in checkout ? checkout.headSha : null;
  const files: WorkingFile[] = workingTree.files.map((file) => ({
    path: file.path,
    status: file.status,
  }));
  const state: WorkingState = {
    branch,
    headSha,
    dirty: workingTree.hasUncommittedChanges || files.length > 0,
    files,
    insertions: workingTree.insertions,
    deletions: workingTree.deletions,
    patch: null,
    patchTruncated: false,
    patchOmitted: [],
    note: null,
  };
  if (!state.dirty) return state;

  try {
    const result = await readFromBb("the uncommitted changes", (signal) =>
      bb.sdk.plugins.callRpc({
        pluginId: GIT_PLUGIN_ID,
        method: "diff",
        input: { environmentId, target: { type: "uncommitted" }, maxDiffBytes: MAX_PATCH_BYTES },
        outputSchema: gitDiffSchema,
        signal,
      }), { timeoutMs: MACHINE_READ_TIMEOUT_MS });
    if (result.outcome !== "available") {
      state.note = "message" in result ? result.message : result.failure.message;
      return state;
    }
    const { diff, truncated } = result.diff;
    // `truncated` also covers capped file lists, where the diff itself is
    // whole. Only a diff that reached the byte limit was cut mid-hunk.
    const cut = truncated && new TextEncoder().encode(diff).byteLength >= MAX_PATCH_BYTES - 4;
    const kept = cut ? wholeFilesOnly(diff) : diff;
    state.patch = kept.length > 0 ? (kept.endsWith("\n") ? kept : `${kept}\n`) : null;
    state.patchTruncated = truncated;
    if (truncated) {
      state.patchOmitted = files.map((file) => file.path).filter((path) => !patchCovers(kept, path));
    }
    if (state.patch === null) {
      state.note = truncated
        ? `The uncommitted changes are larger than the ${MAX_PATCH_BYTES / 1_000_000} MB patch limit.`
        : "No diff could be produced for the uncommitted files.";
    }
  } catch (error) {
    state.note = error instanceof Error ? error.message : String(error);
  }
  return state;
}

/**
 * Put the source machine's uncommitted patch on the target machine, where the
 * receiving agent can actually read and apply it. Returns the absolute path,
 * or null when the write failed (never fatal — the handoff still goes).
 */
export async function deliverPatch(
  bb: BbPluginApi,
  options: { hostId: string; sourceThreadId: string; patch: string },
): Promise<string | null> {
  const path = `/tmp/bb-handoff-${options.sourceThreadId}.patch`;
  try {
    const written = await bb.sdk.files.write({
      hostId: options.hostId,
      path,
      content: options.patch,
      createParents: true,
    });
    return written.outcome === "written" ? path : null;
  } catch {
    return null;
  }
}
