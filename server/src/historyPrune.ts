import type { Storage } from './storage';
import { sleep } from './util';

export interface HistoryPruneOptions {
  /** Signals deleted per slice (each its own transaction). */
  rows?: number;
  /** Freed pages returned to the filesystem per slice. */
  pages?: number;
  /** Pause between slices, so cycles, the API and the watchdog's health read run in between. */
  pauseMs?: number;
  /** Stop between slices (shutdown). */
  stopped?: () => boolean;
}

export interface HistoryPruneResult {
  deleted: number;
  slices: number;
  freePages: number;
  ms: number;
}

/**
 * Deletes signals older than olderThanTs and returns the freed pages, a slice at a time. One synchronous DELETE
 * of an 18-hour backlog (~1.6M rows, after a day of crash-restarts kept the hourly prune from ever running)
 * blocked the VPS server for 2.5 min until the watchdog restarted it mid-vacuum (2026-12-21 16:09 UTC). Each
 * slice commits on its own, so a restart keeps the progress made.
 */
export async function pruneHistory(storage: Storage, olderThanTs: number, opts: HistoryPruneOptions = {}): Promise<HistoryPruneResult> {
  // 2,000-row slices took 0.7-1.1 s each on the VPS (2026-12-22, a copy of the 2.5 GB table): 500 keeps a
  // slice near 0.25 s, and the pause lets at least as much other work run in between.
  const rows = opts.rows ?? 500;
  const pages = opts.pages ?? 512;
  const pauseMs = opts.pauseMs ?? 200;
  const t0 = Date.now();
  let deleted = 0;
  let slices = 0;
  let freePages = 0;
  let deleting = true;
  for (;;) {
    const step = storage.pruneStep(olderThanTs, deleting ? rows : 0, pages);
    slices++;
    deleted += step.deleted;
    freePages = step.freePages;
    if (step.deleted === 0) deleting = false; // the oldest rows left are inside retention
    if (!deleting && step.freePages === 0) break;
    if (opts.stopped?.()) return { deleted, slices, freePages, ms: Date.now() - t0 };
    await sleep(pauseMs);
  }
  storage.truncateWal();
  return { deleted, slices, freePages, ms: Date.now() - t0 };
}
