/**
 * Which SQL statement the arena's main thread is running, readable from another thread.
 *
 * The stall probe (stall-probe.worker.ts) sees that a blocked main thread is in pread64(arena.db), but not which
 * statement asked for the page; stalls outside the measured parts were reported as "unmeasured". Every statement
 * of the process's SQLite connections stores its number in shared memory while it runs, so each probe sample
 * names the statement too.
 */
import { Database } from 'bun:sqlite';

export const sqlSlot = new Int32Array(new SharedArrayBuffer(4));
const texts: string[] = [''];
const ids = new Map<string, number>();
const STATEMENT_METHODS = ['run', 'all', 'get', 'values'] as const;
let installed = false;

function idOf(sql: string): number {
  let id = ids.get(sql);
  if (id === undefined) {
    id = texts.push(sql) - 1;
    ids.set(sql, id);
  }
  return id;
}

/** The statement's text, whitespace collapsed and cut to `max` characters; null for 0 (no statement). */
export function sqlText(id: number, max = 70): string | null {
  const sql = texts[id];
  if (!sql) return null;
  const flat = sql.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function labelled<A extends unknown[], R>(id: number, fn: (...a: A) => R): (...a: A) => R {
  return function (this: unknown, ...a: A): R {
    const previous = Atomics.exchange(sqlSlot, 0, id);
    try {
      return fn.apply(this, a);
    } finally {
      Atomics.store(sqlSlot, 0, previous);
    }
  };
}

/** Labels every statement prepared from now on in this process (the arena calls it before opening a database). */
export function installSqlLabels(): void {
  if (installed) return;
  installed = true;
  const proto = Database.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const name of ['query', 'prepare']) {
    const original = proto[name]!;
    proto[name] = function (this: Database, sql: unknown, ...rest: unknown[]) {
      const st = original.call(this, sql, ...rest) as Record<string, unknown>;
      if (typeof sql === 'string' && !Object.hasOwn(st, '__sqlLabel')) {
        const id = idOf(sql);
        for (const m of STATEMENT_METHODS) {
          const f = st[m];
          if (typeof f === 'function') st[m] = labelled(id, f as (...a: unknown[]) => unknown);
        }
        Object.defineProperty(st, '__sqlLabel', { value: id });
      }
      return st;
    };
  }
  for (const name of ['exec', 'run']) {
    const original = proto[name]!;
    proto[name] = function (this: Database, sql: unknown, ...rest: unknown[]) {
      if (typeof sql !== 'string') return original.call(this, sql, ...rest);
      return labelled(idOf(sql), original).call(this, sql, ...rest);
    };
  }
}
