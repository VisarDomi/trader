import { measuredFetch, recordPace } from './telemetry.ts';
/**
 * Capital.com REST client.
 *
 * `new CapitalClient(...)` defaults strictly to DEMO_BASE_URL so the PC arena,
 * lab, and demo mirror can never point at the live API by accident. Only the
 * dedicated Hetzner real executor constructs a live client via
 * `CapitalClient.forLiveRealAccount(...)`.
 *
 * Handles: session auth, re-auth on 401, account switching, request pacing,
 * and 429 back-off.
 *
 * Capital.com limits (open-api.capital.com, checked 2026-10-07). They apply per
 * login, so every process using these credentials (arena, lab, position-opener)
 * shares them:
 *   - 10 requests/s per user; opening positions/orders at most 1 per 0.1 s
 *   - POST /session 1 per second per API key; a session expires after 10 min idle
 *   - demo: POST /positions + POST /workingorders 1,000 per hour
 *   - WebSocket: at most 40 instruments per subscription
 */

export const DEMO_BASE_URL = 'https://demo-api-capital.backend-capital.com';
export const REAL_BASE_URL = 'https://api-capital.backend-capital.com';
export const STREAM_URL = 'wss://api-streaming-capital.backend-capital.com/connect';

const HEADER_API_KEY = 'X-CAP-API-KEY';
const HEADER_CST = 'CST';
const HEADER_SECURITY = 'X-SECURITY-TOKEN';

const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_TOO_MANY = 429;
const HTTP_SERVER_ERROR = 500;
/** Requests safe to repeat after a gateway error (an order POST is not: it may have gone through). */
const RETRY_ON_SERVER_ERROR = new Set(['GET']);

/** Default pace for one process (~3 req/s of the login's 10), so other apps on the same login keep working. */
const DEFAULT_MIN_INTERVAL_MS = 300;
/** POST /session is limited to 1 per second per API key. */
const LOGIN_MIN_INTERVAL_MS = 1_100;
const MAX_RETRIES = 5;
/** Session expires after 10 min idle; refresh at 8. */
const SESSION_REFRESH_MS = 8 * 60_000;

export interface CapitalCredentials {
  apiKey: string;
  identifier: string;
  password: string;
}

export function credentialsFromEnv(): CapitalCredentials {
  const apiKey = process.env.CAPITAL_API_KEY;
  const identifier = process.env.CAPITAL_IDENTIFIER;
  const password = process.env.CAPITAL_PASSWORD;
  if (!apiKey || !identifier || !password) {
    throw new Error('Missing CAPITAL_API_KEY / CAPITAL_IDENTIFIER / CAPITAL_PASSWORD');
  }
  return { apiKey, identifier, password };
}

/** Credentials for the Hetzner real-account service (optional CAPITAL_REAL_* overrides). */
export function realCredentialsFromEnv(): CapitalCredentials {
  const apiKey = process.env.CAPITAL_REAL_API_KEY || process.env.CAPITAL_API_KEY;
  const identifier = process.env.CAPITAL_REAL_IDENTIFIER || process.env.CAPITAL_IDENTIFIER;
  const password = process.env.CAPITAL_REAL_PASSWORD || process.env.CAPITAL_PASSWORD;
  if (!apiKey || !identifier || !password) {
    throw new Error('Missing CAPITAL_REAL_* or CAPITAL_* credentials');
  }
  return { apiKey, identifier, password };
}

export class CapitalApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    path: string,
  ) {
    // Gateway errors come back as HTML pages; keep only their text.
    super(
      `Capital.com ${status} on ${path}: ${body
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300)}`,
    );
  }
}

export interface PriceBar {
  /** Bar open time, ms UTC. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** ask - bid at bar close. */
  spread: number;
  volume: number;
}

interface RawPrice {
  snapshotTimeUTC: string;
  openPrice: { bid: number; ask: number };
  highPrice: { bid: number; ask: number };
  lowPrice: { bid: number; ask: number };
  closePrice: { bid: number; ask: number };
  lastTradedVolume?: number;
}

export const RESOLUTION = {
  MINUTE: 'MINUTE',
  MINUTE_5: 'MINUTE_5',
  MINUTE_15: 'MINUTE_15',
  HOUR: 'HOUR',
  HOUR_4: 'HOUR_4',
  DAY: 'DAY',
} as const;
export type Resolution = (typeof RESOLUTION)[keyof typeof RESOLUTION];

/** Which waiting request gets the next slot: orders first, their follow-ups next, everything else last. */
export const REQUEST_PRIORITY = { ORDER: 0, FOLLOW_UP: 1, BACKGROUND: 2 } as const;
export type RequestPriority = (typeof REQUEST_PRIORITY)[keyof typeof REQUEST_PRIORITY];

/**
 * Spaces requests at least `minIntervalMs` apart. Clients that share one pacer
 * share one request budget (e.g. the arena's data client and broker sessions).
 * When requests wait, the next slot goes to the highest priority (FIFO within
 * one), so an order never queues behind candle polls or reconciliation.
 */
export class RequestPacer {
  private nextSlot = 0;
  private readonly waiting: { resolve: () => void; since: number }[][] = [[], [], []];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(readonly minIntervalMs: number) {}

  wait(priority: RequestPriority = REQUEST_PRIORITY.BACKGROUND): Promise<void> {
    const now = Date.now();
    if (now >= this.nextSlot && !this.waiting.some(q => q.length > 0)) {
      this.nextSlot = now + this.minIntervalMs;
      return Promise.resolve();
    }
    return new Promise(resolve => {
      this.waiting[priority]!.push({ resolve, since: now });
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const next = this.waiting.find(q => q.length > 0)?.shift();
      if (!next) return;
      const now = Date.now();
      this.nextSlot = now + this.minIntervalMs;
      recordPace(now - next.since);
      next.resolve();
      if (this.waiting.some(q => q.length > 0)) this.schedule();
    }, Math.max(0, this.nextSlot - Date.now()));
  }
}

/** Orders (open and close) first; confirmations, position checks, stops and session work next. */
export function requestPriority(method: string, path: string): RequestPriority {
  if ((method === 'POST' && path === '/api/v1/positions') || (method === 'DELETE' && path.startsWith('/api/v1/positions/'))) return REQUEST_PRIORITY.ORDER;
  if (path.startsWith('/api/v1/confirms/') || path.startsWith('/api/v1/positions/') || path === '/api/v1/session') return REQUEST_PRIORITY.FOLLOW_UP;
  return REQUEST_PRIORITY.BACKGROUND;
}

/** Every client in this process shares the login limit. */
const loginPacer = new RequestPacer(LOGIN_MIN_INTERVAL_MS);

/** After a failed login, the next waits 2 s, doubling per failure up to 30 s. */
const LOGIN_HOLD_MS = [2_000, 4_000, 8_000, 16_000, 30_000];

/**
 * Failed logins hold every client of this process: during Capital's 504 outage on 2026-11-28 07:24–07:39 UTC
 * the stream, the data client and nine broker sessions each retried POST /session on their own schedule, and it
 * ended with 429s for the whole login (shared with other apps). While the hold lasts a login fails at once.
 */
export class LoginHold {
  private until = 0;
  private failures = 0;
  private lastError = '';

  check(now = Date.now()): void {
    if (now < this.until)
      throw new Error(`Capital.com login held ${Math.ceil((this.until - now) / 1000)} s after ${this.failures} failed logins (last: ${this.lastError})`);
  }

  failed(err: unknown, now = Date.now()): void {
    this.failures++;
    this.lastError = (err instanceof Error ? err.message : String(err)).slice(0, 120);
    this.until = now + LOGIN_HOLD_MS[Math.min(this.failures, LOGIN_HOLD_MS.length) - 1]!;
  }

  succeeded(): void {
    this.failures = 0;
    this.until = 0;
  }
}
const loginHold = new LoginHold();

export interface RequestHooks {
  sent?: () => void;
  accepted?: () => void;
}

export interface CashTransaction {
  reference: string;
  dealId?: string;
  dateUtc: string;
  transactionType: string;
  size: string;
  currency: string;
  status: string;
}

export class CapitalClient {
  private cst = '';
  private securityToken = '';
  private authedAt = 0;
  private accountId: string | null = null;
  private authPromise: Promise<void> | null = null;
  /** Incremented on every successful login, so callers can tell when to re-verify the active account. */
  logins = 0;

  private readonly baseUrl: string;

  constructor(
    private readonly creds: CapitalCredentials,
    private readonly pacer = new RequestPacer(DEFAULT_MIN_INTERVAL_MS),
    baseUrl: typeof DEMO_BASE_URL | typeof REAL_BASE_URL = DEMO_BASE_URL,
  ) {
    this.baseUrl = baseUrl;
  }

  /** Explicit live-account constructor, used exclusively by the Hetzner real-account service. */
  static forLiveRealAccount(
    creds: CapitalCredentials,
    pacer = new RequestPacer(DEFAULT_MIN_INTERVAL_MS),
  ): CapitalClient {
    return new CapitalClient(creds, pacer, REAL_BASE_URL);
  }

  get endpoint(): string {
    return this.baseUrl;
  }

  tokens(): { cst: string; securityToken: string } {
    return { cst: this.cst, securityToken: this.securityToken };
  }

  /** Logs in unless the session is fresh: any successful request keeps it alive for SESSION_REFRESH_MS. */
  async ensureSession(): Promise<void> {
    if (!this.cst || Date.now() - this.authedAt > SESSION_REFRESH_MS) await this.login();
  }

  /** Authenticate (and re-select the chosen sub-account, if any). */
  async login(): Promise<void> {
    if (this.authPromise) return this.authPromise;
    this.authPromise = this.doLogin().finally(() => {
      this.authPromise = null;
    });
    return this.authPromise;
  }

  private async doLogin(): Promise<void> {
    loginHold.check();
    await loginPacer.wait();
    loginHold.check();
    await this.pacer.wait(REQUEST_PRIORITY.FOLLOW_UP);
    let res: Response;
    try {
      res = await measuredFetch(`${this.baseUrl}/api/v1/session`, {
        method: 'POST',
        headers: {
          [HEADER_API_KEY]: this.creds.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          identifier: this.creds.identifier,
          password: this.creds.password,
        }),
      });
    } catch (err) {
      loginHold.failed(err);
      throw err;
    }
    if (!res.ok) {
      const err = new CapitalApiError(res.status, await res.text(), '/session');
      loginHold.failed(err);
      throw err;
    }
    loginHold.succeeded();
    this.cst = res.headers.get(HEADER_CST) ?? '';
    this.securityToken = res.headers.get(HEADER_SECURITY) ?? '';
    if (!this.cst || !this.securityToken) throw new Error('Capital.com auth: missing session tokens');
    this.authedAt = Date.now();
    const body = (await res.json()) as { currentAccountId: string };
    if (this.accountId && body.currentAccountId !== this.accountId) {
      await this.switchAccountRaw(this.accountId);
    }
    this.logins++;
  }

  /** Select a sub-account by its display name (e.g. "Gerti"). Session-scoped. */
  async useAccount(accountName: string): Promise<string> {
    const { accounts } = await this.get<{
      accounts: { accountId: string; accountName: string }[];
    }>('/api/v1/accounts');
    const match = accounts.find(a => a.accountName === accountName);
    if (!match) throw new Error(`Capital.com sub-account "${accountName}" not found`);
    await this.selectAccount(match.accountId);
    return match.accountId;
  }

  /**
   * Put this session on `accountId` and verify it with GET /session. The choice
   * survives re-logins. Note: Capital.com also makes it the login's "preferred"
   * account, which is where new logins (web, other apps) start.
   */
  async selectAccount(accountId: string): Promise<void> {
    if (!this.cst) await this.login();
    this.accountId = accountId;
    try {
      await this.switchAccountRaw(accountId);
    } catch (err) {
      if (!(err instanceof CapitalApiError && err.status === HTTP_UNAUTHORIZED)) throw err;
      await this.login(); // re-login switches to this.accountId
    }
    const session = await this.get<{ accountId: string }>('/api/v1/session');
    if (session.accountId !== accountId) {
      throw new Error(`Account switch to ${accountId} did not stick (session on ${session.accountId})`);
    }
  }

  private async switchAccountRaw(accountId: string): Promise<void> {
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      await this.pacer.wait(REQUEST_PRIORITY.FOLLOW_UP);
      res = await measuredFetch(`${this.baseUrl}/api/v1/session`, {
        method: 'PUT',
        headers: this.authHeaders(),
        body: JSON.stringify({ accountId }),
      });
      // Switching to the same account twice is harmless, so gateway errors are retried.
      if (res.status < HTTP_SERVER_ERROR || attempt >= MAX_RETRIES) break;
      await res.text();
      await Bun.sleep(1000 * 2 ** attempt);
    }
    // 400 "error.not-different.accountId" means we are already on it.
    if (!res.ok && res.status !== 400) throw new CapitalApiError(res.status, await res.text(), 'PUT /session');
    const cst = res.headers.get(HEADER_CST);
    const sec = res.headers.get(HEADER_SECURITY);
    if (cst && sec) {
      this.cst = cst;
      this.securityToken = sec;
    }
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }
  post<T>(path: string, body: unknown, hooks?: RequestHooks): Promise<T> {
    return this.request<T>('POST', path, body, hooks);
  }
  put<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('PUT', path, body);
  }
  delete<T>(path: string, hooks?: RequestHooks): Promise<T> {
    return this.request<T>('DELETE', path, undefined, hooks);
  }

  async request<T>(method: string, path: string, body?: unknown, hooks?: RequestHooks): Promise<T> {
    if (!this.cst || Date.now() - this.authedAt > SESSION_REFRESH_MS) await this.login();
    const priority = requestPriority(method, path);
    for (let attempt = 0; ; attempt++) {
      await this.pacer.wait(priority);
      hooks?.sent?.();
      const res = await measuredFetch(`${this.baseUrl}${path}`, {
        method,
        headers: this.authHeaders(),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.ok) {
        hooks?.accepted?.();
        this.authedAt = Date.now();
        const text = await res.text();
        return (text ? JSON.parse(text) : {}) as T;
      }
      const text = await res.text();
      if (attempt >= MAX_RETRIES) throw new CapitalApiError(res.status, text, path);
      if (res.status === HTTP_UNAUTHORIZED) {
        await this.login();
        continue;
      }
      if (res.status === HTTP_TOO_MANY || (res.status >= HTTP_SERVER_ERROR && RETRY_ON_SERVER_ERROR.has(method))) {
        await Bun.sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new CapitalApiError(res.status, text, path);
    }
  }

  /** The demo endpoint silently caps each response at 100 rows; split time windows until complete. */
  async historyTransactions(from: number, to: number): Promise<{ transactions: CashTransaction[]; complete: boolean; requests: number }> {
    let requests = 0;
    let complete = true;
    const found = new Map<string, CashTransaction>();
    const visit = async (lo: number, hi: number): Promise<void> => {
      if (requests >= 256) {
        complete = false;
        return;
      }
      requests++;
      const params = new URLSearchParams({ from: isoNoMs(lo), to: isoNoMs(hi) });
      const { transactions } = await this.get<{ transactions: CashTransaction[] }>(`/api/v1/history/transactions?${params}`);
      for (const t of transactions) found.set(`${t.reference}:${t.dateUtc}:${t.transactionType}`, t);
      if (transactions.length < 100) return;
      const middle = Math.floor((lo + hi) / 2000) * 1000;
      if (middle <= lo || middle >= hi || hi - lo <= 1000) {
        complete = false;
        return;
      }
      await visit(lo, middle);
      await visit(middle, hi);
    };
    await visit(from, to);
    return { transactions: [...found.values()], complete, requests };
  }

  /**
   * Price bars between [fromMs, toMs]. Returns [] when Capital.com has no data
   * for the window (weekends, before history start).
   */
  async prices(epic: string, resolution: Resolution, fromMs: number, toMs: number, max = 1000): Promise<PriceBar[]> {
    const params = new URLSearchParams({
      resolution,
      from: isoNoMs(fromMs),
      to: isoNoMs(toMs),
      max: String(max),
    });
    try {
      const data = await this.get<{ prices: RawPrice[] }>(`/api/v1/prices/${epic}?${params}`);
      return (data.prices ?? []).map(toPriceBar);
    } catch (err) {
      if (err instanceof CapitalApiError && (err.status === HTTP_NOT_FOUND || err.body.includes('not-found'))) return [];
      throw err;
    }
  }

  /** True when Capital.com has at least one bar ending at or before `toMs`. */
  async hasDataBefore(epic: string, toMs: number): Promise<boolean> {
    const params = new URLSearchParams({
      resolution: RESOLUTION.MINUTE,
      to: isoNoMs(toMs),
      max: '1',
    });
    try {
      const data = await this.get<{ prices: RawPrice[] }>(`/api/v1/prices/${epic}?${params}`);
      return (data.prices ?? []).length > 0;
    } catch (err) {
      if (err instanceof CapitalApiError && err.status === HTTP_NOT_FOUND) return false;
      throw err;
    }
  }

  private authHeaders(): Record<string, string> {
    return {
      [HEADER_API_KEY]: this.creds.apiKey,
      [HEADER_CST]: this.cst,
      [HEADER_SECURITY]: this.securityToken,
      'Content-Type': 'application/json',
    };
  }
}

function toPriceBar(p: RawPrice): PriceBar {
  return {
    time: Date.parse(p.snapshotTimeUTC.replace(/\/$/, '') + 'Z'),
    open: p.openPrice.bid,
    high: p.highPrice.bid,
    low: p.lowPrice.bid,
    close: p.closePrice.bid,
    spread: round(p.closePrice.ask - p.closePrice.bid, 8),
    volume: p.lastTradedVolume ?? 0,
  };
}

function isoNoMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19);
}

function round(x: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(x * f) / f;
}
