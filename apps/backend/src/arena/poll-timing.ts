/**
 * Where a slow minute poll spent its time. The poll refreshes every market's rules, fetches every market's new
 * candles (both background requests on the login's shared pace, behind broker orders and their follow-ups), warms the
 * hour's equity pages and persists. A poll still running at the next minute's start makes that minute's poll wait a
 * whole minute, so a poll past SLOW_POLL_MS is reported part by part.
 */
import { networkStats } from '../capital/telemetry.ts';

export const SLOW_POLL_MS = 30_000;

export class PollTiming {
  readonly parts: [string, number][] = [];
  readonly epics: [string, number][] = [];
  private last: number;
  private readonly network = networkStats();

  constructor(private readonly started: number) {
    this.last = started;
  }

  lap(part: string, now = performance.now()): void {
    this.parts.push([part, now - this.last]);
    this.last = now;
  }

  epic(epic: string, ms: number): void {
    this.epics.push([epic, ms]);
  }

  /** Capital requests from the whole process during the poll, and their total wait for a pace slot. */
  requests(): { requests: number; paceWaitMs: number } {
    const now = networkStats();
    return { requests: now.requests - this.network.requests, paceWaitMs: now.paceWaitMs - this.network.paceWaitMs };
  }
}

const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export function describeSlowPoll(totalMs: number, t: PollTiming, requests = t.requests()): string {
  const parts = t.parts.map(([p, ms]) => `${p} ${s(ms)}`).join(', ');
  const slowest = [...t.epics].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([e, ms]) => `${e} ${s(ms)}`).join(', ');
  return (
    `minute poll took ${s(totalMs)}: ${parts}` +
    (slowest ? `; slowest candle polls ${slowest}` : '') +
    `; ${requests.requests} Capital requests from the process meanwhile, ${s(requests.paceWaitMs)} waited for the login's pace`
  );
}
