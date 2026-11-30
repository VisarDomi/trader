import { expect, test } from 'bun:test';
import { CapitalClient, DEMO_BASE_URL, REAL_BASE_URL, RequestPacer, CapitalApiError, LoginHold } from './client.ts';
import { networkStats, route } from './telemetry.ts';

test('default CapitalClient stays demo-only and only forLiveRealAccount targets REAL_BASE_URL', () => {
  const creds = { apiKey: 'k', identifier: 'u', password: 'p' };
  expect(new CapitalClient(creds, new RequestPacer(0)).endpoint).toBe(DEMO_BASE_URL);
  expect(CapitalClient.forLiveRealAccount(creds, new RequestPacer(0)).endpoint).toBe(REAL_BASE_URL);
});
const POST = 'POST';
const API_KEY = 'test-key';
const SECRET = 'test-password';
const AUTH = '/api/v1/session';
const POSITIONS = '/api/v1/positions';
test('uncertain order failures are never replayed and telemetry keeps no credentials', async () => {
  const saved = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init: RequestInit) => {
    const path = String(url).slice(DEMO_BASE_URL.length);
    calls.push(`${init.method} ${path}`);
    expect(String(url).startsWith(DEMO_BASE_URL)).toBe(true);
    expect(init.signal).toBeDefined();
    if (path === AUTH)
      return new Response(JSON.stringify({ currentAccountId: 'arena' }), {
        headers: { CST: 'test-cst', 'X-SECURITY-TOKEN': 'test-token' },
      });
    return new Response('gateway timeout', { status: 504 });
  }) as typeof fetch;
  try {
    const client = new CapitalClient({ apiKey: API_KEY, identifier: 'test@example.invalid', password: SECRET }, new RequestPacer(0));
    await expect(client.post(POSITIONS, { size: 100 })).rejects.toBeInstanceOf(CapitalApiError);
    expect(calls.filter(c => c === `${POST} ${POSITIONS}`)).toHaveLength(1);
    const telemetry = JSON.stringify(networkStats());
    expect(telemetry.includes(API_KEY)).toBe(false);
    expect(telemetry.includes(SECRET)).toBe(false);
    expect(telemetry.includes('test-cst')).toBe(false);
    expect(networkStats().errorsByRoute[`${POST} ${POSITIONS} 504`]).toBeGreaterThanOrEqual(1);
    expect(route('DELETE', `${DEMO_BASE_URL}/api/v1/positions/00000000-7386-e3f2?x=1`)).toBe('DELETE /api/v1/positions/:id');
  } finally {
    globalThis.fetch = saved;
  }
});
test('one pacer spaces concurrent callers instead of granting a simultaneous burst', async () => {
  const pacer = new RequestPacer(10);
  const times = await Promise.all(
    Array.from({ length: 4 }, async () => {
      await pacer.wait();
      return performance.now();
    }),
  );
  expect(times[3]! - times[0]!).toBeGreaterThanOrEqual(25);
});

test('silently truncated transaction history is recovered by time bisection and de-duplicated', async () => {
  const transactions = Array.from({ length: 301 }, (_, i) => ({
    reference: String(i),
    dateUtc: new Date(i * 60_000).toISOString().slice(0, -1),
    transactionType: 'TRADE',
    size: '1',
    currency: 'USD',
    status: 'PROCESSED',
  }));
  class HistoryClient extends CapitalClient {
    override async get<T>(path: string): Promise<T> {
      const u = new URL(path, DEMO_BASE_URL);
      const lo = Date.parse(u.searchParams.get('from')! + 'Z'),
        hi = Date.parse(u.searchParams.get('to')! + 'Z');
      return {
        transactions: transactions
          .filter(t => Date.parse(t.dateUtc + 'Z') >= lo && Date.parse(t.dateUtc + 'Z') <= hi)
          .reverse()
          .slice(0, 100),
      } as T;
    }
  }
  const client = new HistoryClient({ apiKey: API_KEY, identifier: 'test@example.invalid', password: SECRET });
  const history = await client.historyTransactions(0, 301 * 60_000);
  expect(history.complete).toBe(true);
  expect(history.requests).toBeGreaterThan(1);
  expect(history.transactions).toHaveLength(301);
});
test('waiting orders take the next slot ahead of earlier background requests', async () => {
  const { REQUEST_PRIORITY, requestPriority } = await import('./client.ts');
  const pacer = new RequestPacer(20);
  const order: string[] = [];
  await pacer.wait();
  const jobs = [
    ...Array.from({ length: 5 }, (_, i) => pacer.wait(REQUEST_PRIORITY.BACKGROUND).then(() => order.push(`poll ${i}`))),
    pacer.wait(REQUEST_PRIORITY.FOLLOW_UP).then(() => order.push('confirm')),
    pacer.wait(REQUEST_PRIORITY.ORDER).then(() => order.push('order')),
  ];
  await Promise.all(jobs);
  expect(order.slice(0, 2)).toEqual(['order', 'confirm']);
  expect(order.slice(2)).toEqual(['poll 0', 'poll 1', 'poll 2', 'poll 3', 'poll 4']);
  expect(requestPriority('POST', '/api/v1/positions')).toBe(REQUEST_PRIORITY.ORDER);
  expect(requestPriority('DELETE', '/api/v1/positions/abc')).toBe(REQUEST_PRIORITY.ORDER);
  expect(requestPriority('GET', '/api/v1/confirms/ref')).toBe(REQUEST_PRIORITY.FOLLOW_UP);
  expect(requestPriority('GET', '/api/v1/prices/US500')).toBe(REQUEST_PRIORITY.BACKGROUND);
});

test('failed logins hold the next login for 2 s, doubling to 30 s, until one succeeds', () => {
  const hold = new LoginHold();
  const t = 1_000_000;
  hold.check(t);
  hold.failed(new Error('Capital.com 504 on /session'), t);
  expect(() => hold.check(t + 1_999)).toThrow(/held 1 s after 1 failed logins \(last: Capital.com 504 on \/session\)/);
  hold.check(t + 2_000);
  for (let i = 0; i < 6; i++) hold.failed('timeout', t);
  expect(() => hold.check(t + 29_999)).toThrow(/after 7 failed logins/);
  hold.check(t + 30_000);
  hold.succeeded();
  hold.check(t);
});
