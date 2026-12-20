export function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

/**
 * Decide whether a periodic clock tick or tab visibility change should trigger
 * a bus timetable refresh: always refresh when the UK calendar date has rolled
 * over since the last fetch, and on visibility changes also refresh if data has
 * aged past `staleAfterMs`.
 */
export function shouldRefreshForClockTick(
  lastFetch: { at: number; date: string },
  nowMs: number,
  currentUkDate: string,
  checkStaleAge: boolean,
  staleAfterMs: number,
): boolean {
  if (lastFetch.date && lastFetch.date !== currentUkDate) {
    return true;
  }
  if (checkStaleAge && lastFetch.at > 0 && nowMs - lastFetch.at > staleAfterMs) {
    return true;
  }
  return false;
}

export interface RequestHandle {
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
}

/**
 * Coordinates overlapping async requests driven by user interactions (rapid
 * dropdown changes, follow-up AI questions, or reset/unmount):
 * - Aborts any prior in-flight request when a new one begins.
 * - Exposes `handle.isCurrent()` so stale or aborted work never mutates state.
 * - Guards `onError` against `AbortError` and superseded requests.
 * - Guards `onFinish` (`finally`) so an older aborted request never clears
 *   loading state for a newer in-flight request.
 */
export class LatestRequestGuard {
  private activeController: AbortController | null = null;
  private activeSeq = 0;

  start(): RequestHandle {
    this.activeController?.abort();
    const controller = new AbortController();
    const seq = ++this.activeSeq;
    this.activeController = controller;
    return {
      signal: controller.signal,
      isCurrent: () =>
        this.activeSeq === seq &&
        this.activeController === controller &&
        !controller.signal.aborted,
    };
  }

  cancel(): void {
    this.activeSeq++;
    this.activeController?.abort();
    this.activeController = null;
  }

  async run(
    task: (handle: RequestHandle) => Promise<void>,
    callbacks: {
      onStart?: () => void;
      onError?: (err: unknown) => void;
      onFinish?: () => void;
    } = {},
  ): Promise<void> {
    const handle = this.start();
    callbacks.onStart?.();
    try {
      await task(handle);
    } catch (err) {
      if (!handle.isCurrent() || isAbortError(err)) return;
      callbacks.onError?.(err);
    } finally {
      if (handle.isCurrent()) {
        callbacks.onFinish?.();
      }
    }
  }
}
