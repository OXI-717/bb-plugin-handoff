// Reads from bb that survive a dropped connection and never wait forever.
//
// Every bb.sdk call is an HTTP request to the bb server this plugin runs in.
// When that server stalls for a few seconds, it closes the idle connections kept
// open for reuse, and a request sent on one of them fails with a bare "fetch
// failed" although nothing is wrong with the request. Asked again on a new
// connection, it succeeds.
//
// Only reads belong here. After a dropped connection nobody can tell whether a
// write took effect, so sending, spawning, uploading and writing files must fail
// instead of being repeated.

/** The first try and two more. */
export const READ_ATTEMPTS = 3;

const RETRY_DELAYS_MS = [250, 1_000];

/** For what bb answers from its own database. Stalls of up to 18 s were seen on a loaded server. */
export const READ_TIMEOUT_MS = 30_000;

/** For what a machine or another server has to work for, such as git on a large repository. */
export const MACHINE_READ_TIMEOUT_MS = 75_000;

/** The connection ended before an answer came: reset, or closed by the server. */
const DROPPED_CODES = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);

/** The code of a dropped connection, or null when the failure was something else. */
export function droppedConnection(error: unknown): string | null {
  // fetch keeps the reason in a chain of causes.
  let at = error;
  for (let depth = 0; depth < 5 && typeof at === "object" && at !== null; depth++) {
    const { code, cause } = at as { code?: unknown; cause?: unknown };
    if (typeof code === "string" && DROPPED_CODES.has(code)) return code;
    at = cause;
  }
  return null;
}

/** bb never answered, so after a write nobody can tell whether it took effect. */
export function isUnanswered(error: unknown): boolean {
  return droppedConnection(error) !== null || (error instanceof Error && error.name === "BbRequestTimeoutError");
}

/** A read that got no answer. What was asked about may well be there. */
export class NoAnswerError extends Error {}

const TIMED_OUT = Symbol("timed out");

/**
 * Give `work` at most `ms`. Its signal aborts at that moment, or as soon as
 * `outer` does. Either way this settles at once, even if `work` ignores it.
 */
async function limit<T>(
  ms: number,
  outer: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | typeof TIMED_OUT> {
  outer?.throwIfAborted();
  const inner = new AbortController();
  let stop = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ended = new Promise<typeof TIMED_OUT>((resolve, reject) => {
    timer = setTimeout(() => {
      resolve(TIMED_OUT);
      inner.abort();
    }, ms);
    stop = () => {
      reject(outer!.reason);
      inner.abort(outer!.reason);
    };
  });
  outer?.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([work(inner.signal), ended]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", stop);
  }
}

export interface ReadOptions {
  /** Aborts when the caller stops waiting; no further attempt is made then. */
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Read `what` from bb. Repeats the request only when its connection was dropped.
 * An error bb answered with is passed on as it is, and silence is not worth a
 * second try: it would only add work to a server that cannot keep up.
 */
export async function readFromBb<T>(
  what: string,
  read: (signal: AbortSignal) => Promise<T>,
  { signal, timeoutMs = READ_TIMEOUT_MS }: ReadOptions = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await limit(timeoutMs, signal, read);
      if (result !== TIMED_OUT) return result;
    } catch (error) {
      const code = droppedConnection(error);
      if (code === null) {
        if (!isUnanswered(error)) throw error;
        // The SDK's own limit on a request ran out before this one did.
        throw new NoAnswerError(
          `bb did not answer in time while reading ${what}. Reading changes nothing, so it is safe to try again.`,
          { cause: error },
        );
      }
      if (attempt === READ_ATTEMPTS) {
        throw new NoAnswerError(
          `The connection to bb was dropped ${attempt} times in a row while reading ${what} (${code}). Reading changes nothing, so it is safe to try again.`,
          { cause: error },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt - 1]));
      continue;
    }
    throw new NoAnswerError(
      `bb did not answer within ${timeoutMs / 1_000} seconds while reading ${what}. Reading changes nothing, so it is safe to try again.`,
    );
  }
}

/**
 * Run read-only work for someone looking at the screen. Null when it is not done
 * after `ms`, or when they are gone and the answer would reach nobody.
 */
export async function withinBudget<T>(
  ms: number,
  signal: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  try {
    const result = await limit(ms, signal, work);
    return result === TIMED_OUT ? null : result;
  } catch (error) {
    if (signal?.aborted) return null;
    throw error;
  }
}
