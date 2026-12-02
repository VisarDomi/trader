/**
 * BrokerMirror — copies the paper trades of manually promoted runs onto Capital.com DEMO
 * accounts as real demo orders. It measures how far real fills drift from the
 * paper fills the leaderboard is built on.
 *
 * Accounts: every demo account whose name starts with the prefix (default
 * "Arena", case-insensitive), picked up within a minute. Other accounts (the
 * user's) are never touched. Accounts are tracked by accountId, so renaming one
 * keeps its deals; renaming it away from the prefix closes the arena's deals
 * there and stops using it. Capital.com allows 10 demo accounts per login.
 *
 * Leverage: agents/roster.json gives each account a leverage tier ("Arena 01":
 * 1 … "Arena 09": 200). The mirror sets the account's per-asset-class leverage
 * to match (re-checked on every reconcile) and only mirrors runs of that tier
 * there, so a deal gets the same leverage as its paper run. Accounts without a
 * tier get no runs.
 *
 * Capacity and manual promotion: a new account is topped up to the 100k demo maximum and switched
 * to hedging mode, so it can hold many runs on the same instrument, each as its
 * own deal. Every mirrored order is SCALE × the paper size, and each run
 * reserves SCALE × $10,000 of an account: 50 runs per $100,000 account. An
 * account that cannot be switched to hedging holds one run per instrument.
 * Paper ↔ Capital demo assignment and Capital demo ↔ Real tracking are manual
 * (`broker.promoted` and `broker.real`): the mirror never auto-promotes, auto-swaps,
 * or auto-demotes runs on performance metrics.
 *
 * Requests: one Capital session per account (BrokerOptions.sessionFor), so no
 * account switching; each account runs its own job queue (orders before
 * reconciliation) and all share the arena's request budget, where orders take
 * the next free slot (RequestPacer priorities). Without sessionFor, one session
 * switches between accounts and jobs run one at a time.
 *
 * Safety rails (an older experiment wiped an account with a runaway loop):
 *   - the session's account is verified after every switch and re-login
 *   - a run opening MAX_OPENS_PER_RUN_PER_HOUR times in an hour is excluded
 *   - at most MAX_OPENS_PER_HOUR opens per hour in total (demo limit is 1,000)
 *   - kill switch per account: equity below KILL_FRACTION of its allocation on
 *     two consecutive checks closes its deals and stops using it
 *   - one open deal per run; positions the arena did not open are never touched
 *   - hedging mode and leverage are re-checked on every reconcile; no order goes
 *     to an account whose leverage is not confirmed
 *   - opens from replayed history (after a restart) are not mirrored, and a
 *     deal whose paper position is gone is closed
 *   - an open the broker rejected is tried again OPEN_RETRIES times,
 *     OPEN_RETRY_MS apart, while the paper position lasts (the first at once,
 *     after QUICK_RETRY_MS, when Capital gave no reason); one refused because
 *     the market is closed (daily break, weekend) waits until the market trades
 *     again, without using up the retries; a close is retried every cycle until
 *     it goes through
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { CapitalClient } from '../capital/client.ts';
import { CapitalApiError } from '../capital/client.ts';
import type { Instrument } from '../engine/instruments.ts';
import { ALL_EPICS, getInstrument } from '../engine/instruments.ts';
import { accountLeverages } from '../engine/leverage.ts';
import { parseDemoRunId } from '../engine/run-id.ts';
import { SCHEDULED_EXIT_NOTE } from '../engine/clock.ts';
import type { RunEvent } from '../engine/run.ts';
import type { Side } from '../sdk/types.ts';
import type { ArenaDB, DealRow } from './db.ts';
import { DEAL_STATUS } from './db.ts';
import type { RealRemoteClient } from './real-remote.ts';
import type { SlotCandidate } from './slots.ts';
import { accountsNeeded, assignSlots } from './slots.ts';
import type { RealStatus } from '@trader/shared/types';

export const BROKER_SETTINGS = {
  ENABLED: 'broker.enabled',
  /** runId → accountId */
  RUN_ACCOUNTS: 'broker.runAccounts',
  /** runIds manually promoted to Capital demo slots */
  PROMOTED: 'broker.promoted',
  /** runIds manually promoted from Capital demo to the tracked Real stage (confirmed) */
  REAL: 'broker.real',
  /** runIds never to mirror (set by hand or by the runaway guard) */
  EXCLUDED: 'broker.excluded',
  /** accountId → StoredAccount */
  ACCOUNTS: 'broker.accountState',
} as const;

class ExpiredEntry extends Error {}

/** Keys of earlier mirror versions (accounts by name), dropped on start. */
const LEGACY_KEYS = ['broker.assignments', 'broker.accounts', 'broker.runs', 'broker.startBalance', 'broker.killed'];

export const DEFAULT_ACCOUNT_PREFIX = 'Arena';
/** Broker size = paper size × SCALE. At 0.2, 0.7% of backtest trades fall below a minimum size. */
export const SCALE = 0.2;
/** Paper runs are sized for this much capital. */
const PAPER_CAPITAL = 10_000;
/** Account balance each mirrored run reserves. */
export const RUN_ALLOCATION = SCALE * PAPER_CAPITAL;
/** Capital.com caps a demo account's balance, and its total deposits, at 100,000. */
const MAX_BALANCE = 100_000;
/** An account is used only once it can hold at least this many runs. */
const MIN_RUNS_PER_ACCOUNT = 10;
/** Capital.com limit observed 2026-10: 10 demo accounts per login. */
export const MAX_ACCOUNTS_PER_LOGIN = 10;

const DIRECTION_BUY = 'BUY';
const DIRECTION_SELL = 'SELL';
const MAX_OPENS_PER_RUN_PER_HOUR = 12;
const MAX_OPENS_PER_HOUR = 600;
const HOUR_MS = 3_600_000;
const TOP_UP_RETRY_MS = 24 * HOUR_MS;
const KILL_FRACTION = 0.5;
const KILL_CONFIRMATIONS = 2;
/** Paper opens older than this (replayed history) are not mirrored. */
const STALE_EVENT_MS = 2 * 60_000;
/** An order whose confirmation was lost is adopted from /positions, or marked failed after this long. */
const ADOPT_WINDOW_MS = 5 * 60_000;
const CONFIRM_ATTEMPTS = 8;
const CONFIRM_DELAY_MS = 300;
const CYCLE_MS = 60_000;
/** Bars close at :00 and orders follow the candle poll at :10, so housekeeping runs later in the minute. */
const CYCLE_OFFSET_MS = 35_000;
/** How often an account's positions are re-read: unconfirmed deals, open deals, nothing open. */
const RECONCILE_UNCONFIRMED_MS = CYCLE_MS;
const RECONCILE_OPEN_MS = 2 * CYCLE_MS;
const RECONCILE_IDLE_MS = 5 * CYCLE_MS;
/** Slack so a reconcile due "every 2 cycles" is not pushed to the third by timer jitter. */
const RECONCILE_SLACK_MS = 5_000;
/** Jobs for the account the session is on run first, unless an older job has waited this long. */
const JOB_MAX_WAIT_MS = 10_000;
/** A job whose account switch failed (e.g. a Capital.com gateway timeout) is tried once more after this. */
const JOB_RETRY_DELAY_MS = 5_000;
/** Do not over-size: skip when the minimum deal is more than this multiple of the scaled size. */
const MAX_MIN_SIZE_INFLATION = 3;
/** A rejected open is tried again this many times, this far apart, while its paper position is open. */
const OPEN_RETRIES = 4;
const OPEN_RETRY_MS = 5 * 60_000;
/**
 * Capital sometimes refuses an order without a reason: its activity shows a REJECTED working order from SYSTEM (3 of
 * ~170 orders on 2026-11-11, at busy moments). Other orders on the same account seconds
 * later and each retry went through, so the first retry of such a refusal goes out after this, not OPEN_RETRY_MS.
 */
const QUICK_RETRY_MS = 1_000;
/** Capital.com's rejection while an instrument is in its daily break or closed. */
const MARKET_CLOSED = /currently closed|market_closed/i;
const NOTE_REJECTED = 'rejected:';
/**
 * On an open deal: an earlier close request may have gone through without a confirmation of it (one naming another
 * deal, or a failed request). A later "not found" then does not show that Capital's stop or target closed it first.
 */
export const NOTE_CLOSE_UNCONFIRMED = 'close sent without a matching confirmation';
/** GET /markets/{epic} snapshot.marketStatus while the market takes orders. */
const MARKET_TRADEABLE = 'TRADEABLE';

export interface BrokerOptions {
  /** Accounts whose name starts with this (case-insensitive) are used. */
  prefix: string;
  /** Account name → leverage tier (agents/roster.json "accounts"). */
  accountTiers: Readonly<Record<string, number>>;
  /**
   * A Capital session for one account. With it every account keeps its own session (no switching) and its
   * own job queue, so an order on one account never waits for another account's work.
   */
  sessionFor?: (accountId: string) => CapitalClient;
  /** Optional remote client to the standalone Hetzner `trader-real` service (single Real USD account). */
  realRemote?: RealRemoteClient;
}

/** A live demo run the arena offers for mirroring. */
export interface MirrorCandidate extends SlotCandidate {
  /** Side of the paper position, null when flat. */
  side: Side | null;
  /** Higher is mirrored first when slots are short. */
  score: number;
  eligible?: boolean;
  /** Explicit roster exception; given admission priority, without changing performance statistics. */
  specialAdmission?: boolean;
  /** The run's leverage tier: it is mirrored on an account of that tier. */
  tier: number;
  /** The paper open order on its way to the paper venue (side and decision time), when there is one. */
  pendingOpen?: { side: Side; at: number } | null;
  /** The paper position, when there is one (to retry an open the broker rejected). */
  entry: {
    size: number;
    price: number;
    time: number;
    stopLoss: number | null;
    takeProfit: number | null;
    trailingStop?: number | null;
    validUntil?: number;
    closeAt?: number;
  } | null;
}

/** A demo open: sent when the paper order is decided, or (fallback) when the paper position has filled. */
interface OpenRequest {
  runId: string;
  side: Side;
  size: number;
  /** The paper fill price, or the executable price when the order was decided. */
  price: number;
  decisionTime: number;
  /** Set when the paper position already exists (the fallback and retry path). */
  fillTime: number | null;
  barCloseTime?: number;
  stopLoss: number | null;
  takeProfit: number | null;
  trailingStop?: number | null;
  validUntil?: number;
  closeAt?: number;
  /** Already sent once more after a refusal without a reason (QUICK_RETRY_MS). */
  resent?: boolean;
}

function fillRequest(e: Extract<RunEvent, { type: 'open' }>): OpenRequest {
  return { runId: e.runId, side: e.side, size: e.size, price: e.price, decisionTime: e.decisionTime ?? e.time, fillTime: e.time,
    barCloseTime: e.barCloseTime, stopLoss: e.stopLoss, takeProfit: e.takeProfit, trailingStop: e.trailingStop };
}

interface Confirmation {
  dealStatus: 'ACCEPTED' | 'REJECTED' | 'UNKNOWN';
  epic?: string;
  direction?: string;
  size?: number;
  dealId?: string;
  affectedDeals?: { dealId: string; status: string }[];
  level?: number;
  profit?: number;
  reason?: string;
}

interface BrokerPosition {
  position: {
    dealId: string;
    direction: string;
    size: number;
    level: number;
    upl?: number;
    createdDateUTC?: string;
    trailingStop?: boolean;
  };
  market: { epic: string; bid: number; offer: number };
}

interface ApiAccount {
  accountId: string;
  accountName: string;
  balance: { balance: number; deposit: number; profitLoss: number };
}

interface Preferences {
  hedgingMode: boolean;
  /** Capital.com asset class (INDICES, CURRENCIES, …) → current and available leverage. */
  leverages?: Record<string, { current: number; available: number[] }>;
}

interface StoredAccount {
  name: string;
  allocation: number | null;
  killed: boolean;
  /** Last hedging mode read from the account (kept so a restart does not reshuffle runs). */
  hedging?: boolean;
  /** Leverage tier last confirmed on the account. */
  leverage?: number;
  /** Last top-up attempt (ms). */
  topUpAt?: number;
}

interface Account {
  id: string;
  name: string;
  balance: number;
  deposit: number;
  equity: number;
  allocation: number | null;
  /** Null until read from the account's preferences. */
  hedging: boolean | null;
  /** Leverage tier from the roster; null = no tier, no runs. */
  tier: number | null;
  /** Whether the account's leverages match its tier; null until read. */
  leverageOk: boolean | null;
  /** Renamed away from the prefix: no new runs; the arena's deals there are being closed. */
  retiring: boolean;
  lowReadings: number;
  foreignEpics: Set<string>;
  lastReconcileAt: number;
}

export interface BrokerAccountStatus {
  id: string;
  name: string;
  balance: number;
  equity: number;
  allocation: number | null;
  slots: number;
  hedging: boolean | null;
  /** Leverage tier (agents/roster.json); null = not used. */
  leverage: number | null;
  /** The account's leverage settings match the tier; null until read. */
  leverageOk: boolean | null;
  runs: string[];
  openDeals: number;
  killed: boolean;
  retiring: boolean;
  /** Instruments with positions the arena did not open. */
  foreignEpics: string[];
  lastReconcileAt: number;
}

export interface BrokerStatus {
  enabled: boolean;
  prefix: string;
  /** Broker size ÷ paper size. */
  scale: number;
  /** Runs a full ($100,000, hedging) account holds. */
  slotsPerAccount: number;
  maxAccountsPerLogin: number;
  accounts: BrokerAccountStatus[];
  /** Per leverage tier: its accounts and how many of its live runs are mirrored. */
  tiers: {
    leverage: number;
    accounts: string[];
    slots: number;
    liveRuns: number;
    mirrored: number;
  }[];
  coverage: {
    liveRuns: number;
    mirrored: number;
    excluded: number;
    unassigned: number;
    accountsNeeded: number;
  };
  excluded: string[];
  promoted: string[];
  real: string[];
  realService?: RealStatus | null;
  queued: number;
  opensLastHour: number;
  maxOpensPerHour: number;
  lastCycleAt: number;
  lastError: string | null;
}

const JOB_RECONCILE = 'reconcile';

interface Job {
  accountId: string;
  enqueuedAt: number;
  run: () => Promise<void>;
  tag?: typeof JOB_RECONCILE;
  /** Set when the job was put back after its account switch failed. */
  retried?: boolean;
}

export class BrokerMirror {
  private readonly accounts = new Map<string, Account>();
  private readonly queue: Job[] = [];
  private draining = false;
  private readonly drainingAccounts = new Set<string>();
  /** The account whose job is running, for this.client (jobs of different accounts run concurrently). */
  private readonly jobAccount = new AsyncLocalStorage<string>();
  private readonly sessions = new Map<string, CapitalClient>();
  private readonly verifiedSessions = new Map<string, number>();
  private sessionAccount: string | null = null;
  private verifiedLogins = -1;
  private readonly opens: number[] = [];
  private readonly runOpens = new Map<string, number[]>();
  private candidates: () => MirrorCandidate[] = () => [];
  private candidateLookup?: (runId: string) => MirrorCandidate | undefined;
  private live: MirrorCandidate[] = [];
  private unassigned: SlotCandidate[] = [];
  private cycleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Pending resends of orders Capital refused without a reason (QUICK_RETRY_MS). */
  private readonly resendTimers = new Set<ReturnType<typeof setTimeout>>();
  /** Deals whose close waits for their market to reopen (logged once). */
  private readonly closeWaiting = new Set<number>();
  /** Run → when its market was last checked for reopening (an open refused because the market was closed). */
  private readonly reopenChecks = new Map<string, number>();
  private readonly timedCloseAttempts = new Map<string, number>();
  /** Confirmed opens whose position the account's next reconciliation checks (deal row id → what was ordered). */
  private readonly unverified = new Map<number, { accountId: string; dealId: string; runId: string; expected: { epic: string; direction: string; size: number } }>();
  private cycling = false;
  private lastCycleAt = 0;
  private lastError: string | null = null;
  private ready = false;

  constructor(
    private readonly controlClient: CapitalClient,
    private readonly db: ArenaDB,
    private readonly opts: BrokerOptions,
  ) {
    // API limits span process restarts. Reconstruct attempts, including refused/uncertain POSTs.
    const now = Date.now();
    for (const d of this.db.deals(10_000)) {
      if (now - d.open_time >= HOUR_MS) continue;
      this.opens.push(d.open_time);
      const recent = this.runOpens.get(d.run_id) ?? [];
      recent.push(d.open_time); this.runOpens.set(d.run_id, recent);
    }
    this.opens.sort((a, b) => a - b);
  }

  /** The session for the running job's account, or the control session outside jobs. */
  private get client(): CapitalClient {
    const id = this.jobAccount.getStore();
    return id !== undefined && this.opts.sessionFor ? this.session(id) : this.controlClient;
  }

  private session(accountId: string): CapitalClient {
    let s = this.sessions.get(accountId);
    if (!s) {
      s = this.opts.sessionFor!(accountId);
      this.sessions.set(accountId, s);
    }
    return s;
  }

  /** The arena's live runs. Must be set before start(). Pass an O(1) `lookup` to avoid full scans on order/reconcile paths. */
  setCandidateSource(source: () => MirrorCandidate[], lookup?: (runId: string) => MirrorCandidate | undefined): void {
    this.candidates = source;
    this.candidateLookup = lookup;
  }

  private lookupCandidate(runId: string): MirrorCandidate | undefined {
    return this.candidateLookup ? this.candidateLookup(runId) : this.candidates().find(c => c.runId === runId);
  }

  get enabled(): boolean {
    return this.db.getSetting<boolean>(BROKER_SETTINGS.ENABLED, false);
  }

  private get runAccounts(): Record<string, string> {
    return this.db.getSetting<Record<string, string>>(BROKER_SETTINGS.RUN_ACCOUNTS, {});
  }

  private get excluded(): string[] {
    return this.db.getSetting<string[]>(BROKER_SETTINGS.EXCLUDED, []);
  }

  /** Manually promoted Capital demo run ids; on first run, seeds from existing assignments. */
  private get promoted(): string[] {
    const stored = this.db.getSetting<string[] | null>(BROKER_SETTINGS.PROMOTED, null);
    if (stored !== null) return stored;
    const seeded = Object.keys(this.runAccounts);
    this.db.setSetting(BROKER_SETTINGS.PROMOTED, seeded);
    return seeded;
  }

  /** Run ids promoted from Capital demo to the tracked Real stage. */
  get realRuns(): string[] {
    return this.db.getSetting<string[]>(BROKER_SETTINGS.REAL, []);
  }

  private get stored(): Record<string, StoredAccount> {
    return this.db.getSetting<Record<string, StoredAccount>>(BROKER_SETTINGS.ACCOUNTS, {});
  }

  private storeAccount(a: Account, patch: Partial<StoredAccount>): void {
    const all = this.stored;
    all[a.id] = {
      ...(all[a.id] ?? { name: a.name, allocation: null, killed: false }),
      name: a.name,
      ...patch,
    };
    this.db.setSetting(BROKER_SETTINGS.ACCOUNTS, all);
  }

  private isKilled(id: string): boolean {
    return this.stored[id]?.killed ?? false;
  }

  /** Run ids currently assigned to a broker account. */
  get mirroredRuns(): string[] {
    return Object.keys(this.runAccounts);
  }

  async start(): Promise<void> {
    for (const key of LEGACY_KEYS) this.db.deleteSetting(key);
    await this.cycle();
    this.scheduleCycle();
  }

  stop(): void {
    if (this.cycleTimer) clearTimeout(this.cycleTimer);
    for (const t of this.resendTimers) clearTimeout(t);
    this.resendTimers.clear();
  }

  status(): BrokerStatus {
    const runAccounts = this.runAccounts;
    const open = this.db.openDeals();
    const liveIds = new Set(this.live.map(c => c.runId));
    const excluded = this.excluded.filter(id => liveIds.has(id));
    const now = Date.now();
    const accounts = [...this.accounts.values()];
    const tierList = [...new Set([...accounts.flatMap(a => (a.tier === null ? [] : [a.tier])), ...this.live.map(c => c.tier)])].sort(
      (a, b) => a - b,
    );
    const accountOf = (runId: string) => this.accounts.get(runAccounts[runId] ?? '');
    return {
      enabled: this.enabled,
      prefix: this.opts.prefix,
      scale: SCALE,
      slotsPerAccount: MAX_BALANCE / RUN_ALLOCATION,
      maxAccountsPerLogin: MAX_ACCOUNTS_PER_LOGIN,
      accounts: [...this.accounts.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(a => ({
          id: a.id,
          name: a.name,
          balance: a.balance,
          equity: a.equity,
          allocation: a.allocation,
          slots: slotsOf(a),
          hedging: a.hedging,
          leverage: a.tier,
          leverageOk: a.leverageOk,
          runs: Object.keys(runAccounts).filter(id => runAccounts[id] === a.id),
          openDeals: open.filter(d => d.account_id === a.id).length,
          killed: this.isKilled(a.id),
          retiring: a.retiring,
          foreignEpics: [...a.foreignEpics],
          lastReconcileAt: a.lastReconcileAt,
        })),
      tiers: tierList.map(leverage => {
        const mine = accounts.filter(a => a.tier === leverage && !a.retiring && !this.isKilled(a.id));
        const live = this.live.filter(c => c.tier === leverage);
        return {
          leverage,
          accounts: mine.map(a => a.name).sort(),
          slots: mine.reduce((n, a) => n + slotsOf(a), 0),
          liveRuns: live.length,
          mirrored: live.filter(c => accountOf(c.runId)?.tier === leverage).length,
        };
      }),
      coverage: {
        liveRuns: this.live.length,
        mirrored: Object.keys(runAccounts).length,
        excluded: excluded.length,
        unassigned: this.unassigned.length,
        accountsNeeded: accountsNeeded(this.unassigned, MAX_BALANCE / RUN_ALLOCATION, false),
      },
      excluded,
      promoted: this.promoted.filter(id => liveIds.has(id)),
      real: this.realRuns.filter(id => liveIds.has(id)),
      realService: this.opts.realRemote?.cachedStatus() ?? null,
      queued: this.queue.length,
      opensLastHour: this.opens.filter(t => now - t < HOUR_MS).length,
      maxOpensPerHour: MAX_OPENS_PER_HOUR,
      lastCycleAt: this.lastCycleAt,
      lastError: this.lastError,
    };
  }

  setEnabled(enabled: boolean): void {
    this.db.setSetting(BROKER_SETTINGS.ENABLED, enabled);
    if (enabled) {
      for (const a of this.accounts.values()) {
        this.storeAccount(a, { killed: false });
        a.lowReadings = 0;
      }
    } else {
      for (const d of this.db.openDeals()) this.enqueueClose(d, 'mirror disabled');
    }
    this.db.event('info', 'broker', `mirror ${enabled ? 'enabled' : 'disabled'}`);
  }

  /** Exclude a run from mirroring (closing its deals) or allow it again. */
  setExcluded(runId: string, excluded: boolean, why = 'by hand'): void {
    const set = new Set(this.excluded);
    if (excluded) {
      set.add(runId);
      const promoted = new Set(this.promoted);
      if (promoted.delete(runId)) this.db.setSetting(BROKER_SETTINGS.PROMOTED, [...promoted]);
      const real = new Set(this.realRuns);
      if (real.delete(runId)) this.db.setSetting(BROKER_SETTINGS.REAL, [...real]);
    } else {
      set.delete(runId);
    }
    this.db.setSetting(BROKER_SETTINGS.EXCLUDED, [...set]);
    this.db.event('info', 'broker', `${runId} ${excluded ? 'excluded from' : 'allowed back into'} the mirror (${why})`);
    this.rebalance();
  }

  /** Manually promote a running paper run into a free Capital demo slot of its tier (no confirm). */
  promoteToDemo(runId: string): void {
    const live = this.live.length ? this.live : this.candidates();
    const candidate = live.find(c => c.runId === runId);
    if (!candidate) throw new Error('Run is not an active paper run');
    const slug = parseDemoRunId(runId)?.agentId.split('/')[0];
    if (slug === 'bold-play' || slug === 'martingale-monkey') throw new Error('Ruin controls are paper-only');
    const before = this.runAccounts;
    if (!before[runId]) {
      const active = [...this.accounts.values()].filter(
        a => a.allocation !== null && !a.retiring && !this.isKilled(a.id) && a.tier === candidate.tier && a.leverageOk,
      );
      if (active.length > 0) {
        const hasRoom = active.some(a => {
          const used = Object.values(before).filter(id => id === a.id).length;
          return used < slotsOf(a);
        });
        if (!hasRoom) throw new Error(`No free 1:${candidate.tier} slot; demote a Capital demo run on that tier first`);
      }
    }
    const excluded = new Set(this.excluded);
    if (excluded.delete(runId)) this.db.setSetting(BROKER_SETTINGS.EXCLUDED, [...excluded]);
    const promoted = new Set(this.promoted);
    promoted.add(runId);
    this.db.setSetting(BROKER_SETTINGS.PROMOTED, [...promoted]);
    this.db.event('info', 'broker', `manually promoted ${runId} from paper to Capital demo`);
    this.rebalance();
  }

  /** Manually demote a Capital demo run back to paper (no confirm; closes demo deals and frees its slot). */
  demoteToPaper(runId: string): void {
    if (this.realRuns.includes(runId)) throw new Error('Demote from Real to Capital demo (with confirmation) first');
    const promoted = new Set(this.promoted);
    promoted.delete(runId);
    this.db.setSetting(BROKER_SETTINGS.PROMOTED, [...promoted]);
    this.db.event('info', 'broker', `manually demoted ${runId} from Capital demo to paper`);
    this.rebalance();
  }

  /**
   * Manually promote a single Capital demo run to the Hetzner Real USD account, or demote it back to
   * its appropriate Capital demo account (confirmation required in both directions).
   * Only one agent may control Real at a time; demotion closes any live Real deal and returns the run to demo.
   */
  async setReal(runId: string, enabled: boolean, confirmed: boolean): Promise<void> {
    if (!confirmed) throw new Error('Confirmation required for Real account stage changes');
    if (enabled) {
      const existingReal = this.realRuns.find(id => id !== runId) ?? this.opts.realRemote?.cachedStatus().assignment?.runId;
      if (existingReal && existingReal !== runId) {
        throw new Error(`Real USD account is already controlled by ${existingReal}; demote it from Real before promoting another run`);
      }
      if (!this.realRuns.includes(runId) && !this.promoted.includes(runId) && !this.runAccounts[runId]) {
        throw new Error('Promote this run to Capital demo before promoting to Real');
      }
      const parsed = parseDemoRunId(runId);
      const row = this.db.run(runId);
      const agentId = row?.agent_id ?? parsed?.agentId;
      const epic = row?.epic ?? parsed?.epic;
      const leverage = row?.leverage ?? parsed?.leverage;
      const codeHash = row?.code_hash ?? parsed?.codeHash ?? '';
      if (!agentId || !epic || !leverage) throw new Error(`Cannot resolve strategy metadata for ${runId}`);
      if (this.opts.realRemote) {
        await this.opts.realRemote.assign({ runId, agentId, epic, leverage, codeHash, confirmed: true });
      }
      this.db.setSetting(BROKER_SETTINGS.REAL, [runId]);
      // While running on Hetzner Real, release its PC Capital demo slot so the PC handles non-real only.
      const promoted = new Set(this.promoted);
      if (promoted.delete(runId)) this.db.setSetting(BROKER_SETTINGS.PROMOTED, [...promoted]);
      this.db.event('info', 'broker', `confirmed promotion of ${runId} from Capital demo to Hetzner Real USD account`);
      this.rebalance();
    } else {
      if (this.opts.realRemote) {
        await this.opts.realRemote.clear(runId, true);
      }
      const real = this.realRuns.filter(id => id !== runId);
      this.db.setSetting(BROKER_SETTINGS.REAL, real);
      // Return the demoted agent to an appropriate Capital demo account of its leverage tier.
      const excluded = new Set(this.excluded);
      if (excluded.delete(runId)) this.db.setSetting(BROKER_SETTINGS.EXCLUDED, [...excluded]);
      const promoted = new Set(this.promoted);
      promoted.add(runId);
      this.db.setSetting(BROKER_SETTINGS.PROMOTED, [...promoted]);
      this.db.event('info', 'broker', `confirmed demotion of ${runId} from Hetzner Real USD back to Capital demo`);
      this.rebalance();
    }
  }

  demoteToVirtual(runId: string, reason: string): void {
    const promoted = new Set(this.promoted);
    promoted.delete(runId);
    this.db.setSetting(BROKER_SETTINGS.PROMOTED, [...promoted]);
    const real = new Set(this.realRuns);
    real.delete(runId);
    this.db.setSetting(BROKER_SETTINGS.REAL, [...real]);
    const all = this.db.getSetting<Record<string, { at: number; reason: string }>>('broker.demotions', {});
    all[runId] = { at: Date.now(), reason };
    this.db.setSetting('broker.demotions', all);
    this.closeRunDeals(runId, `demoted to virtual: ${reason}`);
    this.db.event('info', 'pipeline', `demoted ${runId} from Capital demo to virtual: ${reason}`);
    this.rebalance();
  }

  /** Paper-trade event from the arena. */
  onRunEvent(e: RunEvent): void {
    if (e.type === 'log' || e.type === 'error' || !this.ready || !this.enabled) return;
    if (e.type === 'order') {
      // Capital's quote stream arrives seconds late, so the paper order fills on a quote that arrives
      // seconds after the decision. The demo order leaves at the decision, as a real trader's would.
      if (e.kind === 'close') {
        this.closeRunDeals(e.runId, `paper ${e.reason ?? 'exit'} decided`);
        return;
      }
      const id = this.runAccounts[e.runId];
      const account = id ? this.accounts.get(id) : undefined;
      if (!account || Date.now() - e.time > STALE_EVENT_MS || e.size === undefined || e.price === undefined) return;
      for (const d of this.db.openDeals().filter(d => d.run_id === e.runId && d.side !== e.side)) this.enqueueClose(d, 'paper reversal decided');
      const order: OpenRequest = { runId: e.runId, side: e.side, size: e.size, price: e.price, decisionTime: e.time, fillTime: null,
        barCloseTime: e.barCloseTime, stopLoss: e.stopLoss ?? null, takeProfit: e.takeProfit ?? null, trailingStop: e.trailingStop,
        validUntil: e.validUntil, closeAt: e.closeAt };
      this.enqueue(account.id, () => this.openDeal(account, order));
      return;
    }
    if (e.type === 'close') {
      // Only the closed side: in a reversal the new side's deal left at the decision, before this paper close.
      this.closeRunDeals(e.runId, `paper ${e.trade.exitReason}`, e.trade.exitPrice, e.trade.side);
      return;
    }
    if (e.type === 'stops') {
      const deal = this.db.openDeals().find(d => d.run_id === e.runId && d.deal_id && d.account_id);
      if (deal) this.enqueue(deal.account_id!, () => this.putStops(deal.deal_id!, e.stopLoss, e.takeProfit, e.trailingStop));
      return;
    }
    const id = this.runAccounts[e.runId];
    const account = id ? this.accounts.get(id) : undefined;
    if (!account || Date.now() - e.time > STALE_EVENT_MS) return;
    this.enqueue(account.id, () => this.linkFill(account, e));
  }

  /**
   * The paper position filled. Its demo deal normally left when the order was decided: record the paper
   * fill on it (twin pairing uses the fill time). Without one (no order event, e.g. across a restart) the
   * fill opens the demo deal, as before decision-time orders.
   */
  private async linkFill(account: Account, e: Extract<RunEvent, { type: 'open' }>): Promise<void> {
    // A decided order that waited in a burst until after the fill was sent already linked to it.
    const decided = e.decisionTime === undefined ? [] : this.db.dealsForRun(e.runId).filter(d =>
      d.decision_time === e.decisionTime && d.side === e.side && (d.virtual_fill_time === null || d.virtual_fill_time === e.time));
    for (const d of decided) this.db.updateDeal(d.id, { virtual_fill_time: e.time, paper_open_price: e.price, paper_size: e.size });
    // A decided deal that is open, still unconfirmed, or refused (retried by syncWithPaper) stands for this
    // fill. One already closed before the fill (e.g. by a stop) leaves the paper position to open anew.
    if (decided.some(d => d.status === DEAL_STATUS.OPEN || (d.status === DEAL_STATUS.FAILED && d.note?.startsWith(NOTE_REJECTED)))) return;
    await this.openDeal(account, fillRequest(e));
  }

  // ------------------------------------------------------------------ cycle

  /** Timed exits must still reach Capital when the price stream or candle poll is stalled. */
  onClock(time: number): void {
    if (!this.enabled) return;
    for (const c of this.live) {
      if (c.entry?.closeAt === undefined || time < c.entry.closeAt) continue;
      if (time - (this.timedCloseAttempts.get(c.runId) ?? 0) < CYCLE_MS) continue;
      this.timedCloseAttempts.set(c.runId, time);
      this.closeRunDeals(c.runId, SCHEDULED_EXIT_NOTE);
    }
  }

  private scheduleCycle(): void {
    const now = Date.now();
    let next = Math.floor(now / CYCLE_MS) * CYCLE_MS + CYCLE_OFFSET_MS;
    if (next <= now) next += CYCLE_MS;
    this.cycleTimer = setTimeout(() => {
      void this.cycle().finally(() => this.scheduleCycle());
    }, next - now);
  }

  /** Once a minute: balances, kill switches, slot assignment, paper sync, reconcile. */
  private async cycle(): Promise<void> {
    if (this.cycling) return;
    this.cycling = true;
    try {
      await this.refreshAccounts();
      if (!this.ready) this.db.fillDealAccountIds(new Map([...this.accounts.values()].map(a => [a.name, a.id])));
      this.checkKillSwitches();
      this.rebalance();
      this.syncWithPaper();
      this.scheduleReconciles();
      this.lastCycleAt = Date.now();
      this.ready = true;
    } catch (err) {
      this.fail('cycle', err);
    } finally {
      this.cycling = false;
    }
  }

  private scheduleReconciles(): void {
    const open = this.db.openDeals();
    const now = Date.now();
    for (const a of this.accounts.values()) {
      const mine = open.filter(d => d.account_id === a.id);
      const every =
        a.tier !== null && a.leverageOk === null
          ? 0
          : mine.some(d => !d.deal_id) || [...this.unverified.values()].some(u => u.accountId === a.id)
            ? RECONCILE_UNCONFIRMED_MS
            : mine.length > 0
              ? RECONCILE_OPEN_MS
              : RECONCILE_IDLE_MS;
      if (now - a.lastReconcileAt < every - RECONCILE_SLACK_MS) continue;
      if (this.queue.some(j => j.tag === JOB_RECONCILE && j.accountId === a.id)) continue;
      this.enqueue(a.id, () => this.reconcile(a), JOB_RECONCILE);
    }
  }

  /** Discover accounts, read every balance with one GET /accounts, fund and enroll new ones. */
  private async refreshAccounts(): Promise<void> {
    const { accounts } = await this.client.get<{ accounts: ApiAccount[] }>('/api/v1/accounts');
    const listed = new Set(accounts.map(a => a.accountId));
    const prefix = this.opts.prefix.toLowerCase();
    const now = Date.now();
    for (const api of accounts) {
      const matches = api.accountName.toLowerCase().startsWith(prefix);
      let a = this.accounts.get(api.accountId);
      if (!matches) {
        if (a && !a.retiring) this.retire(a, `renamed to "${api.accountName}"`);
        if (!a) continue;
      }
      if (!a) {
        a = {
          id: api.accountId,
          name: api.accountName,
          balance: 0,
          deposit: 0,
          equity: 0,
          allocation: this.stored[api.accountId]?.allocation ?? null,
          hedging: this.stored[api.accountId]?.hedging ?? null,
          tier: null,
          leverageOk: null,
          retiring: false,
          lowReadings: 0,
          foreignEpics: new Set(),
          lastReconcileAt: 0,
        };
        this.accounts.set(a.id, a);
      } else if (matches && a.retiring) {
        a.retiring = false;
        this.db.event('info', 'broker', `account ${api.accountName} matches "${this.opts.prefix}" again; using it`);
      }
      if (a.name !== api.accountName) {
        this.db.event('info', 'broker', `account ${a.name} is now called ${api.accountName}`);
        a.name = api.accountName;
      }
      const tier = this.opts.accountTiers[a.name] ?? null;
      if (tier !== a.tier || (a.tier === null && a.leverageOk !== null)) {
        a.tier = tier;
        // A restart trusts the leverage confirmed last time; a new tier is checked on the next reconcile.
        a.leverageOk = tier !== null && this.stored[a.id]?.leverage === tier ? true : null;
      }
      a.balance = api.balance.balance;
      a.deposit = api.balance.deposit;
      a.equity = api.balance.balance + api.balance.profitLoss;
      if (a.retiring) {
        const mine = this.db.openDeals().filter(d => d.account_id === a.id);
        if (mine.length === 0) {
          this.accounts.delete(a.id);
          this.db.event('info', 'broker', `stopped using ${a.name}: no arena deals left there`);
        } else if (!this.queue.some(j => j.accountId === a.id)) {
          for (const d of mine) this.enqueueClose(d, 'account no longer used');
        }
        continue;
      }
      if (a.allocation === null && !a.retiring) this.enroll(a, now);
    }
    for (const a of [...this.accounts.values()]) {
      if (listed.has(a.id)) continue;
      this.accounts.delete(a.id);
      if (this.sessionAccount === a.id) this.sessionAccount = null;
      for (const d of this.db.openDeals().filter(d => d.account_id === a.id)) {
        this.db.updateDeal(d.id, {
          status: DEAL_STATUS.FAILED,
          close_time: Date.now(),
          note: 'account deleted at Capital.com',
        });
      }
      this.db.event('warn', 'broker', `account ${a.name} no longer exists; its runs will be reassigned`);
    }
  }

  /** Top up once (retried daily) to the demo maximum, then reserve the balance for runs. */
  private enroll(a: Account, now: number): void {
    const st = this.stored[a.id];
    // Both the balance and the total deposits are capped; whichever is higher limits the top-up.
    const funded = Math.max(a.balance, a.deposit);
    if (funded < MAX_BALANCE - 1 && (!st?.topUpAt || now - st.topUpAt > TOP_UP_RETRY_MS)) {
      this.storeAccount(a, { topUpAt: now });
      this.enqueue(a.id, () => this.topUp(a, Math.floor(MAX_BALANCE - funded)));
      return; // enroll on the next cycle with the new balance
    }
    // Capital.com occasionally reports 0 on a first read; only a real balance enrolls an account.
    if (a.balance < MIN_RUNS_PER_ACCOUNT * RUN_ALLOCATION) return;
    a.allocation = Math.min(a.balance, MAX_BALANCE);
    this.storeAccount(a, { allocation: a.allocation });
    this.db.event(
      'info',
      'broker',
      `account ${a.name} enrolled: allocation ${a.allocation}, room for ${slotsOf({ ...a, hedging: true })} runs${a.tier === null ? '; no leverage tier in agents/roster.json, so no runs yet' : ` at 1:${a.tier}`}`,
    );
  }

  private retire(a: Account, why: string): void {
    a.retiring = true;
    this.db.event('warn', 'broker', `account ${a.name} ${why}: no longer used; closing the arena's deals there`);
    for (const d of this.db.openDeals().filter(d => d.account_id === a.id)) this.enqueueClose(d, `account ${why}`);
  }

  private async topUp(a: Account, amount: number): Promise<void> {
    if (amount <= 0) return;
    try {
      await this.client.post('/api/v1/accounts/topUp', { amount });
      this.db.event('info', 'broker', `topped up ${a.name} by ${amount} to the ${MAX_BALANCE} demo maximum`);
    } catch (err) {
      this.db.event(
        'warn',
        'broker',
        `could not top up ${a.name} (${errorText(err)}); will retry in a day, or use the current balance if it is enough`,
      );
    }
  }

  /** Fires when an account's equity is below KILL_FRACTION of its allocation on two consecutive cycles. */
  private checkKillSwitches(): void {
    if (!this.enabled) return;
    for (const a of this.accounts.values()) {
      if (a.allocation === null || this.isKilled(a.id)) continue;
      const floor = a.allocation * KILL_FRACTION;
      a.lowReadings = a.equity < floor ? a.lowReadings + 1 : 0;
      if (a.lowReadings < KILL_CONFIRMATIONS) continue;
      this.storeAccount(a, { killed: true });
      this.db.event(
        'error',
        'broker',
        `KILL SWITCH: ${a.name} equity ${a.equity} < ${floor} (${KILL_FRACTION * 100}% of its ${a.allocation} allocation); closing its deals`,
      );
      for (const d of this.db.openDeals().filter(d => d.account_id === a.id)) this.enqueueClose(d, 'kill switch');
    }
  }

  /** Keep manually promoted runs in their Capital demo slots; close deals for runs that leave. */
  private rebalance(): void {
    const live = [...this.candidates()];
    const before = this.runAccounts;
    if (live.length === 0 && Object.keys(before).length > 0) return; // arena not ready; keep what we have
    this.live = live;
    const liveIds = new Set(live.map(c => c.runId));
    const active = [...this.accounts.values()].filter(a => a.allocation !== null && !a.retiring && !this.isKilled(a.id) && a.tier !== null);
    // Modes are read on the next reconcile (due at once); until then keep what we have.
    if (active.some(a => a.hedging === null || a.leverageOk === null)) return;
    const usable = active
      .filter(a => a.leverageOk)
      .map(a => ({
        name: a.id,
        slots: slotsOf(a),
        onePerEpic: !a.hedging,
        blockedEpics: a.foreignEpics,
        tier: a.tier!,
      }));
    const promotedSet = new Set(this.promoted);
    const eligible = live.filter(c => {
      const slug = parseDemoRunId(c.runId)?.agentId.split('/')[0];
      if (slug === 'bold-play' || slug === 'martingale-monkey') return false;
      return promotedSet.has(c.runId);
    });
    // Manual promotion only: assignSlots keeps sticky slots for promoted runs without auto-swapping or auto-demoting.
    const excludedSet = new Set(this.excluded);
    const plan = assignSlots(before, usable, eligible, excludedSet);
    this.db.setSetting(BROKER_SETTINGS.RUN_ACCOUNTS, plan.assignments);
    // Prune Real entry only when a run is no longer live (e.g. code changed, retired, busted).
    // A Real run intentionally lives on Hetzner (not in PC demo `plan.assignments`).
    const real = this.realRuns;
    const activeReal = real.filter(id => liveIds.has(id));
    if (activeReal.length !== real.length) this.db.setSetting(BROKER_SETTINGS.REAL, activeReal);
    this.unassigned = live.filter(c => !plan.assignments[c.runId] && !excludedSet.has(c.runId));
    const dropped = Object.keys(before).filter(id => plan.assignments[id] === undefined);
    const added = Object.keys(plan.assignments).filter(id => before[id] === undefined);
    for (const id of dropped) this.closeRunDeals(id, 'run no longer mirrored');
    if (dropped.length > 0 || added.length > 0) {
      this.db.event(
        'info',
        'broker',
        `mirroring ${Object.keys(plan.assignments).length} of ${live.length} live runs on ${usable.length} accounts (+${added.length} −${dropped.length})`,
      );
    }
  }

  /** Close confirmed deals whose paper position is gone or on the other side; retry opens the broker rejected. */
  private syncWithPaper(): void {
    if (this.live.length === 0) return;
    const side = new Map(this.live.map(c => [c.runId, c.side]));
    // A demo deal sent at the decision precedes its paper fill (seconds later on Capital's delayed stream).
    const pendingSide = new Map(this.live.flatMap(c => (c.pendingOpen ? [[c.runId, c.pendingOpen.side] as const] : [])));
    const open = this.db.openDeals();
    for (const d of open) {
      if (!d.deal_id || !d.account_id || !this.accounts.has(d.account_id)) continue;
      const paper = side.get(d.run_id);
      if (paper === d.side || (d.virtual_fill_time === null && pendingSide.get(d.run_id) === d.side)) continue;
      this.enqueueClose(d, paper === undefined ? 'run is no longer live' : 'paper position is flat');
    }
    const withDeal = new Set(open.map(d => d.run_id));
    const runAccounts = this.runAccounts;
    const now = Date.now();
    for (const c of this.live) {
      if (!c.side || !c.entry || withDeal.has(c.runId)) continue;
      const account = this.accounts.get(runAccounts[c.runId] ?? '');
      if (!account) continue;
      // Attempts for this paper position (the first follows the paper entry within seconds).
      const tries = this.db.dealsForRun(c.runId).filter(d => d.open_time >= c.entry!.time - STALE_EVENT_MS);
      const rejected = tries.filter(d => d.status === DEAL_STATUS.FAILED && d.note?.startsWith(NOTE_REJECTED));
      if (rejected.length === 0 || rejected.length !== tries.length) continue;
      // Refusals while the market was closed do not count: those wait for it to trade again.
      const counted = rejected.filter(d => !MARKET_CLOSED.test(d.note ?? '')).length;
      if (counted > OPEN_RETRIES) continue;
      if (now - Math.max(...rejected.map(d => d.open_time), this.reopenChecks.get(c.runId) ?? 0) < OPEN_RETRY_MS) continue;
      const { size, price, stopLoss, takeProfit, trailingStop } = c.entry;
      const retry = () =>
        this.openDeal(account, fillRequest({
          type: 'open',
          runId: c.runId,
          side: c.side!,
          size,
          price,
          time: c.entry!.time,
          stopLoss,
          takeProfit,
          trailingStop,
        }));
      if (MARKET_CLOSED.test(rejected.at(-1)!.note ?? '')) {
        this.reopenChecks.set(c.runId, now);
        // Checked on whichever account the session is on (no switch), opened on the run's own.
        this.enqueue(this.sessionAccount ?? account.id, async () => {
          if (!(await this.marketTradeable(c.epic))) return;
          this.db.event('info', 'broker', `retrying the open for ${c.runId}: ${c.epic} trades again`);
          this.enqueue(account.id, retry);
        });
        continue;
      }
      this.db.event('info', 'broker', `retrying the rejected open for ${c.runId} (attempt ${counted + 1} of ${OPEN_RETRIES + 1})`);
      this.enqueue(account.id, retry);
    }
    for (const id of this.reopenChecks.keys()) if (!side.get(id)) this.reopenChecks.delete(id);
  }

  /** Whether Capital.com takes orders on this market now (not in its daily break or weekend). */
  private async marketTradeable(epic: string): Promise<boolean> {
    try {
      const m = await this.client.get<{ snapshot?: { marketStatus?: string } }>(`/api/v1/markets/${epic}`);
      return m.snapshot?.marketStatus === MARKET_TRADEABLE;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------ actions

  private closeRunDeals(runId: string, note: string, paperPrice?: number, side?: Side): void {
    for (const d of this.db.openDeals().filter(d => d.run_id === runId && (side === undefined || d.side === side)))
      this.enqueueClose(d, note, paperPrice);
  }

  private enqueueClose(d: DealRow, note: string, paperPrice?: number): void {
    if (d.account_id) this.enqueue(d.account_id, () => this.closeDeal(d, note, paperPrice));
  }

  private async openDeal(account: Account, e: OpenRequest): Promise<void> {
    const run = parseDemoRunId(e.runId);
    if (!this.enabled || !run || account.retiring || this.isKilled(account.id) || this.runAccounts[e.runId] !== account.id) return;
    if (account.leverageOk !== true || account.tier !== run.leverage) {
      this.db.event('warn', 'broker', `skip ${e.runId}: ${account.name} is not confirmed at 1:${run.leverage}`);
      return;
    }
    const candidate = this.lookupCandidate(e.runId);
    // A queue delay can outlive the paper order, its position or a reversal: never send that stale open.
    // A decided order is still pending, or has filled since (then the position's current protections apply).
    const filled = candidate?.entry && candidate.side === e.side &&
      (e.fillTime === null ? candidate.entry.time >= e.decisionTime : candidate.entry.time === e.fillTime) ? candidate.entry : null;
    const pending = e.fillTime === null && candidate?.pendingOpen?.side === e.side && candidate.pendingOpen.at === e.decisionTime;
    if (!filled && !pending) return;
    const validUntil = filled?.validUntil ?? e.validUntil, closeAt = filled?.closeAt ?? e.closeAt;
    if (validUntil !== undefined && Date.now() >= validUntil) return;
    if (closeAt !== undefined && Date.now() >= closeAt) return;
    const inst = getInstrument(run.epic);
    const open = this.db.openDeals();
    if (open.some(d => d.run_id === e.runId)) {
      this.db.event('warn', 'broker', `skip ${e.runId}: its previous deal is still open`);
      return;
    }
    if (!account.hedging) {
      if (account.foreignEpics.has(inst.epic)) {
        this.db.event(
          'warn',
          'broker',
          `skip ${e.runId}: ${account.name} (netting) holds a position on ${inst.epic} that the arena did not open`,
        );
        return;
      }
      if (open.some(d => d.account_id === account.id && d.epic === inst.epic)) {
        this.db.event('warn', 'broker', `skip ${e.runId}: ${account.name} (netting) already has a deal on ${inst.epic}`);
        return;
      }
    }
    if (!this.allowOpen(e.runId)) return;
    const size = scaledSize(inst, e.size, SCALE);
    if (size === null) {
      this.db.event('info', 'broker', `skip ${e.runId}: ${SCALE} × ${e.size} is below the ${inst.epic} minimum`);
      return;
    }
    const rowId = this.db.insertDeal({
      account: account.name,
      account_id: account.id,
      run_id: e.runId,
      epic: inst.epic,
      side: e.side,
      size,
      paper_size: filled?.size ?? e.size,
      deal_id: null,
      status: DEAL_STATUS.OPEN,
      open_time: Date.now(),
      open_price: null,
      paper_open_price: filled?.price ?? e.price,
      close_time: null,
      close_price: null,
      paper_close_price: null,
      pnl: null,
      note: null,
    });
    this.db.updateDeal(rowId, {
      decision_time: e.decisionTime,
      virtual_fill_time: filled ? filled.time : null,
      bar_close_time: e.barCloseTime ?? null,
    });
    let submitted = false;
    try {
      // onFill may have rebased protections before this queued open is sent.
      const protection = filled
        ? { stopLoss: filled.stopLoss, takeProfit: filled.takeProfit, trailingStop: filled.trailingStop }
        : { stopLoss: e.stopLoss, takeProfit: e.takeProfit, trailingStop: e.trailingStop };
      const ref = await this.client.post<{ dealReference: string }>(
        '/api/v1/positions',
        {
          epic: inst.epic,
          direction: e.side === 'long' ? DIRECTION_BUY : DIRECTION_SELL,
          size,
          ...(protection.trailingStop ? { trailingStop: true, stopDistance: protection.trailingStop } : protection.stopLoss === null ? {} : { stopLevel: protection.stopLoss }),
          ...(protection.takeProfit === null ? {} : { profitLevel: protection.takeProfit }),
        },
        {
          sent: () => {
            const now = Date.now();
            const entry = this.lookupCandidate(e.runId)?.entry;
            const until = entry?.validUntil ?? validUntil, at = entry?.closeAt ?? closeAt;
            if ((until !== undefined && now >= until) || (at !== undefined && now >= at))
              throw new ExpiredEntry('timed entry expired before submission');
            this.db.updateDeal(rowId, { sent_time: now });
          },
          accepted: () => this.db.updateDeal(rowId, { accepted_time: Date.now() }),
        },
      );
      submitted = true;
      const conf = await this.confirm(ref.dealReference);
      const expected = { epic: inst.epic, direction: e.side === 'long' ? DIRECTION_BUY : DIRECTION_SELL, size };
      if (!confirmsDeal(conf, expected)) {
        this.db.updateDeal(rowId, { note: 'unconfirmed: confirmation identity did not match the request' });
        this.db.event('warn', 'broker', `open for ${e.runId} got an unrelated confirmation; left to reconcile`);
        return;
      }
      if (conf.dealStatus !== 'ACCEPTED') {
        this.db.updateDeal(rowId, {
          status: DEAL_STATUS.FAILED,
          note: `${NOTE_REJECTED} ${conf.reason ?? 'unknown'}`,
        });
        const resend = conf.dealStatus === 'REJECTED' && !conf.reason && !e.resent;
        this.db.event(
          'warn',
          'broker',
          `open rejected for ${e.runId} on ${account.name}: ${conf.reason ?? 'unknown'} (${resend ? 'no reason given: sent once more in a second' : 'retried while the paper position lasts'})`,
        );
        if (resend) {
          const t = setTimeout(() => {
            this.resendTimers.delete(t);
            this.enqueue(account.id, () => this.openDeal(account, { ...e, resent: true }));
          }, QUICK_RETRY_MS);
          this.resendTimers.add(t);
        }
        return;
      }
      const dealId = conf.affectedDeals?.[0]?.dealId ?? conf.dealId ?? null;
      if (dealId && this.db.openDeals().some(d => d.deal_id === dealId)) {
        // Not this order's confirmation: leave the deal unconfirmed; reconcile adopts the position by epic, side and size.
        this.db.updateDeal(rowId, {
          note: `unconfirmed: confirmation was for ${conf.epic} ${conf.direction} ${conf.size} (${dealId})`,
        });
        this.db.event('warn', 'broker', `open of ${inst.epic} for ${e.runId} got another deal's confirmation; left to reconcile`);
        return;
      }
      if (!dealId) return;
      this.db.updateDeal(rowId, {
        deal_id: dealId,
        open_price: conf.level ?? null,
        confirmed_time: Date.now(),
      });
      this.db.event(
        'info',
        'broker',
        `opened ${e.side} ${size} ${inst.epic} @ ${conf.level} on ${account.name} for ${e.runId} (paper ${e.size} @ ${e.price}${e.fillTime === null ? ', at the decision' : ''})`,
      );
      // The position itself is checked by the account's next reconciliation, which lists every position in one
      // request: a burst carries only orders and confirmations. The protection resync follows the account's queued orders.
      this.unverified.set(rowId, { accountId: account.id, dealId, runId: e.runId, expected });
      this.enqueue(account.id, () => this.syncProtection(rowId, dealId, e, protection));
    } catch (err) {
      if (err instanceof ExpiredEntry) {
        this.db.updateDeal(rowId, { status: DEAL_STATUS.FAILED, note: err.message });
        return;
      }
      if (!submitted && err instanceof CapitalApiError && err.status >= 400 && err.status < 500 && err.status !== 408) {
        // Refused outright (e.g. the market is in its daily break): nothing was placed.
        this.db.updateDeal(rowId, {
          status: DEAL_STATUS.FAILED,
          note: `${NOTE_REJECTED} ${errorText(err)}`,
        });
        this.db.event(
          'warn',
          'broker',
          `open refused for ${e.runId} on ${account.name}${MARKET_CLOSED.test(err.body) ? ': market closed' : `: ${errorText(err)}`} (retried while the paper position lasts)`,
        );
        return;
      }
      // The order may still have gone through; reconcile() adopts it or marks it failed.
      this.db.updateDeal(rowId, { note: `unconfirmed: ${errorText(err)}` });
      this.fail(`open ${e.runId}`, err);
    }
  }

  /**
   * Stop events arriving before a permanent deal id cannot be applied yet: synchronize the levels the run changed
   * meanwhile once confirmation makes that possible. No request when nothing changed.
   */
  private async syncProtection(rowId: number, dealId: string, e: OpenRequest,
    protection: { stopLoss: number | null; takeProfit: number | null; trailingStop?: number | null }): Promise<void> {
    const row = this.db.openDeals().find(d => d.id === rowId);
    if (!row || row.deal_id !== dealId) return;
    const c = this.lookupCandidate(e.runId);
    const latest = c && c.side === e.side && c.entry &&
      (e.fillTime === null ? c.entry.time >= e.decisionTime : c.entry.time === e.fillTime) ? c.entry : undefined;
    if (latest && (latest.stopLoss !== protection.stopLoss || latest.takeProfit !== protection.takeProfit || latest.trailingStop !== protection.trailingStop))
      await this.putStops(dealId, latest.stopLoss, latest.takeProfit, latest.trailingStop);
  }

  /**
   * A same-sized stale confirmation may pass the shape checks, so the new position itself is checked (none failed in
   * 5,633 deals from October 1 to November 10). Why it is not this order's position, or null.
   */
  private static positionMismatch(p: BrokerPosition, row: DealRow, expected: { epic: string; direction: string; size: number }): string | null {
    const createdAt = brokerTime(p.position.createdDateUTC);
    if (!Number.isFinite(createdAt) || createdAt < row.open_time - 5000) return 'position predates this request or has no UTC creation time';
    if (p.market?.epic !== expected.epic || p.position.direction !== expected.direction || Math.abs(p.position.size - expected.size) > 1e-9)
      return 'confirmed position does not match the request';
    return null;
  }

  private async closeDeal(d: DealRow, note: string, paperPrice?: number): Promise<void> {
    const current = this.db.openDeals().find(x => x.id === d.id);
    if (!current) return;
    if (!current.close_requested_time)
      this.db.updateDeal(d.id, {
        close_requested_time: Date.now(),
        paper_close_price: paperPrice ?? null,
      });
    if (!current.deal_id) {
      if (Date.now() - current.open_time < ADOPT_WINDOW_MS) {
        // Not confirmed yet: retry after the next reconcile has had a chance to adopt it.
        setTimeout(() => this.enqueueClose(current, note, paperPrice), CYCLE_MS + 5_000);
      } else {
        this.db.updateDeal(d.id, {
          status: DEAL_STATUS.FAILED,
          close_time: Date.now(),
          note: `${note}; never confirmed`,
        });
      }
      return;
    }
    try {
      const ref = await this.client.delete<{ dealReference: string }>(`/api/v1/positions/${current.deal_id}`);
      const conf = await this.confirm(ref.dealReference);
      if (conf.dealStatus !== 'ACCEPTED') {
        // Still open at the broker (e.g. its market has not reopened yet): the next cycle tries again.
        if (!this.closeWaiting.has(d.id)) {
          this.db.event(
            'warn',
            'broker',
            `close of ${current.epic} for ${current.run_id} rejected: ${conf.reason ?? 'unknown'} (retried every cycle)`,
          );
        }
        this.closeWaiting.add(d.id);
        return;
      }
      // A close confirmation reports the closing order's direction: SELL closes a long, BUY a short
      // (verified with a round trip on Arena 01, 2026-11-09).
      const direction = closingDirection(current.side as Side);
      if (
        !confirmsDeal(conf, {
          epic: current.epic,
          direction,
          size: current.size,
          dealId: current.deal_id,
        })
      ) {
        // Another deal's confirmation, mostly on the hour and sometimes for another market (an AUDUSD price on a
        // EURUSD close). Such deals have been gone at the next try, so the close went through. Keep the deal open:
        // reconcile marks it closed at the broker if it is gone, or the next cycle closes it again. The event lists
        // which fields differed, since the cause is not known.
        this.db.updateDeal(d.id, { note: NOTE_CLOSE_UNCONFIRMED });
        this.db.event(
          'warn',
          'broker',
          `close of ${current.epic} for ${current.run_id} got a confirmation for ${conf.epic ?? 'another deal'}; left to reconcile (${confirmationMismatch(conf, { epic: current.epic, direction, size: current.size, dealId: current.deal_id })})`,
        );
        return;
      }
      const price = conf.level ?? null;
      this.db.updateDeal(d.id, {
        status: DEAL_STATUS.CLOSED,
        close_time: Date.now(),
        close_price: price,
        paper_close_price: paperPrice ?? current.paper_close_price ?? null,
        pnl:
          conf.profit ??
          (price !== null && current.open_price !== null ? dealPnl(current.side as Side, current.size, current.open_price, price) : null),
        note,
      });
      this.db.event('info', 'broker', `closed ${current.epic} deal on ${current.account} for ${current.run_id} @ ${price} (${note})`);
      this.closeWaiting.delete(d.id);
    } catch (err) {
      if (err instanceof CapitalApiError && err.status === 404) {
        // Gone before this request reached Capital: its own stop or target closed it, unless an earlier close may have.
        // Capital's activity names which order it was, and its level and time.
        const c = await this.brokerClose(current);
        const by = c ? ` (${closeSourceLabel(c.source)})` : '';
        this.db.updateDeal(d.id, {
          status: DEAL_STATUS.CLOSED,
          close_time: c?.time ?? Date.now(),
          ...(c?.level == null ? {} : { close_price: c.level }),
          paper_close_price: paperPrice ?? null,
          note: current.note === NOTE_CLOSE_UNCONFIRMED ? `${note}; not found after an unconfirmed close${by}` : `${note}; already closed at broker${by}`,
        });
        return;
      }
      if (err instanceof CapitalApiError && MARKET_CLOSED.test(err.body)) {
        // The next cycles retry it; it goes through when the market reopens.
        if (!this.closeWaiting.has(d.id))
          this.db.event('info', 'broker', `close of ${current.epic} for ${current.run_id} waits for the market to reopen`);
        this.closeWaiting.add(d.id);
        return;
      }
      this.db.updateDeal(d.id, { note: NOTE_CLOSE_UNCONFIRMED });
      this.fail(`close ${current.run_id}`, err);
    }
  }

  /** Broker-side copies of the paper stops: a safety net if the arena goes down. Best effort. */
  private async putStops(dealId: string, stopLoss: number | null, takeProfit: number | null, trailingStop?: number | null): Promise<void> {
    const body = trailingStop
      ? {
          trailingStop: true,
          stopDistance: trailingStop,
          profitLevel: takeProfit,
        }
      : { trailingStop: false, stopLevel: stopLoss, profitLevel: takeProfit };
    try {
      await this.client.put(`/api/v1/positions/${dealId}`, body);
    } catch (err) {
      this.db.event('warn', 'broker', `could not set broker stops on ${dealId}: ${errorText(err)}`);
    }
  }

  // ------------------------------------------------------------------ reconcile & safety

  /**
   * Hedging mode lets one account hold many runs on the same instrument, and the
   * account's leverage must match its tier; set both and keep them. A position
   * keeps the leverage it was opened with, so changing it never touches open deals.
   */
  private async ensureSettings(a: Account): Promise<void> {
    let prefs = await this.client.get<Preferences>('/api/v1/accounts/preferences');
    const want = a.tier === null ? null : accountLeverages(a.tier);
    const leverageWrong = () =>
      want !== null && Object.entries(want).some(([cls, l]) => prefs.leverages?.[cls] !== undefined && prefs.leverages[cls]!.current !== l);
    if (a.leverageOk === true && leverageWrong())
      this.db.event('error', 'broker', `${a.name} leverage changed outside the arena; setting it back to 1:${a.tier}`);
    if (!a.retiring && (!prefs.hedgingMode || leverageWrong())) {
      const body: {
        hedgingMode?: boolean;
        leverages?: Record<string, number>;
      } = {};
      if (!prefs.hedgingMode) body.hedgingMode = true;
      if (leverageWrong()) body.leverages = want!;
      try {
        await this.client.put('/api/v1/accounts/preferences', body);
      } catch (err) {
        this.db.event('warn', 'broker', `could not update ${a.name} settings ${JSON.stringify(body)} (${errorText(err)})`);
      }
      prefs = await this.client.get<Preferences>('/api/v1/accounts/preferences');
      if (body.hedgingMode) {
        this.db.event(
          prefs.hedgingMode ? 'info' : 'warn',
          'broker',
          prefs.hedgingMode ? `${a.name} switched to hedging mode` : `${a.name} stays in netting mode: one run per instrument`,
        );
      }
      if (body.leverages) {
        const settings = Object.entries(body.leverages)
          .map(([cls, l]) => `${cls} 1:${l}`)
          .join(', ');
        if (leverageWrong())
          this.db.event('error', 'broker', `${a.name} could not be set to 1:${a.tier} (${settings}); no runs there until it is`);
        else this.db.event('info', 'broker', `${a.name} set to 1:${a.tier}: ${settings}`);
      }
    }
    if (a.hedging === true && !prefs.hedgingMode)
      this.db.event('error', 'broker', `${a.name} left hedging mode; runs there are limited to one per instrument`);
    a.hedging = prefs.hedgingMode;
    a.leverageOk = want === null ? null : !leverageWrong();
    const patch: Partial<StoredAccount> = {};
    if (this.stored[a.id]?.hedging !== a.hedging) patch.hedging = a.hedging;
    if (a.leverageOk && this.stored[a.id]?.leverage !== a.tier) patch.leverage = a.tier!;
    if (Object.keys(patch).length > 0) this.storeAccount(a, patch);
  }

  /** Runs as a job on the account's session: match tracked deals with the account's positions. */
  private async reconcile(a: Account): Promise<void> {
    await this.ensureSettings(a);
    const { positions } = await this.client.get<{
      positions: BrokerPosition[];
    }>('/api/v1/positions');
    const open = new Map(positions.map(p => [p.position.dealId, p]));
    const tracked = this.db.openDeals().filter(d => d.account_id === a.id);
    const trackedIds = new Set(tracked.map(d => d.deal_id).filter(Boolean));
    // A deal the arena lost track of (e.g. its account was renamed) is still recognisable by its deal id.
    for (const p of positions) {
      if (trackedIds.has(p.position.dealId)) continue;
      const row = this.db.dealByDealId(p.position.dealId);
      if (!row || row.status === DEAL_STATUS.OPEN) continue;
      this.db.updateDeal(row.id, {
        status: DEAL_STATUS.OPEN,
        account: a.name,
        account_id: a.id,
        close_time: null,
        note: `re-attached on ${a.name}`,
      });
      trackedIds.add(p.position.dealId);
      tracked.push({
        ...row,
        status: DEAL_STATUS.OPEN,
        account: a.name,
        account_id: a.id,
      });
      this.db.event('warn', 'broker', `re-attached deal ${p.position.dealId} (${row.epic}, ${row.run_id}) found on ${a.name}`);
    }
    // Opens confirmed since the last pass: a position that is not this order's goes back to adoption below.
    for (const [rowId, u] of this.unverified) {
      if (u.accountId !== a.id) continue;
      this.unverified.delete(rowId);
      const d = tracked.find(x => x.id === rowId), p = open.get(u.dealId);
      if (!d || d.deal_id !== u.dealId || !p) continue; // closed or relinked meanwhile: the steps below book it
      const why = BrokerMirror.positionMismatch(p, d, u.expected);
      if (!why) continue;
      this.db.updateDeal(d.id, { deal_id: null, open_price: null, confirmed_time: null, note: `unconfirmed: ${why}` });
      this.db.event('warn', 'broker', `open for ${u.runId}: ${why}; left to reconcile`);
      trackedIds.delete(u.dealId);
      d.deal_id = null;
    }
    for (const d of tracked.filter(d => !d.deal_id)) {
      const direction = d.side === 'long' ? DIRECTION_BUY : DIRECTION_SELL;
      const matches = positions.filter(
        p =>
          !trackedIds.has(p.position.dealId) &&
          p.market.epic === d.epic &&
          p.position.direction === direction &&
          Math.abs(p.position.size - d.size) < 1e-9 &&
          brokerTime(p.position.createdDateUTC) >= d.open_time - 5000,
      );
      const match = matches.length === 1 ? matches[0] : undefined;
      if (match) {
        this.db.updateDeal(d.id, {
          deal_id: match.position.dealId,
          open_price: match.position.level,
        });
        trackedIds.add(match.position.dealId);
        d.deal_id = match.position.dealId;
        this.db.event('warn', 'broker', `adopted unconfirmed deal ${match.position.dealId} on ${a.name} for ${d.run_id}`);
      } else if (Date.now() - d.open_time > ADOPT_WINDOW_MS) {
        this.db.updateDeal(d.id, {
          status: DEAL_STATUS.FAILED,
          note: `${d.note ?? ''}; no matching position at the broker`,
        });
      }
    }
    for (const d of tracked) {
      if (d.deal_id && !open.has(d.deal_id) && Date.now() - d.open_time > 30_000) {
        // Mostly Capital's own stop or target: it fills before the stream, 6–12 s behind on weekdays, shows paper the
        // price, and sometimes at a price the stream never sends (NATURALGAS 2026-12-01: target 3.33225 filled at
        // 3.333 while the stream's best bid was 3.332). Anything else (a close-out, a hand close) is a warning.
        const c = await this.brokerClose(d);
        const ours = c?.source === CLOSE_SOURCE.USER && d.note === NOTE_CLOSE_UNCONFIRMED;
        this.db.updateDeal(d.id, {
          status: DEAL_STATUS.CLOSED,
          close_time: c?.time ?? Date.now(),
          ...(c?.level == null ? {} : { close_price: c.level }),
          note: ours ? `${NOTE_CLOSE_UNCONFIRMED}; it went through` : `closed at broker (${c ? closeSourceLabel(c.source) : 'not in Capital\'s activity'})`,
        });
        const at = c?.level == null ? '' : ` @ ${c.level}`;
        if (ours)
          this.db.event('info', 'broker', `close of deal ${d.deal_id} (${d.epic}, ${d.run_id}) on ${a.name} went through${at}`);
        else
          this.db.event(
            c && isProtectiveClose(c.source) ? 'info' : 'warn',
            'broker',
            `deal ${d.deal_id} (${d.epic}, ${d.run_id}) on ${a.name} was closed at the broker by ${c ? closeSourceLabel(c.source) : 'an order missing from Capital\'s activity'}${at}`,
          );
      }
    }
    for (const p of positions) {
      const d = this.db.dealByDealId(p.position.dealId);
      const candidate = d ? this.lookupCandidate(d.run_id) : undefined;
      if (d?.account_id === a.id && candidate?.entry?.trailingStop && !p.position.trailingStop) {
        await this.putStops(p.position.dealId, null, candidate.entry.takeProfit, candidate.entry.trailingStop);
      }
      if (d && d.account_id === a.id)
        this.db.updateDeal(d.id, {
          upl: p.position.upl ?? null,
          reconciled_at: Date.now(),
        });
    }
    const historyKey = `broker.cashflows.v2.${a.id}`;
    const through = this.db.getSetting<number>(historyKey, Date.now() - 14 * 24 * HOUR_MS);
    try {
      const history = await this.client.historyTransactions(through - HOUR_MS, Date.now());
      this.db.recordCashflows(a.id, history.transactions);
      if (history.complete) this.db.setSetting(historyKey, Date.now());
      else this.db.event('warn', 'broker', `cashflow history saturated on ${a.name}; watermark not advanced`);
    } catch (err) {
      this.db.event('warn', 'broker', `cashflow reconcile failed on ${a.name}: ${errorText(err)}`);
    }
    a.foreignEpics = new Set(positions.filter(p => !trackedIds.has(p.position.dealId)).map(p => p.market.epic));
    a.lastReconcileAt = Date.now();
  }

  private allowOpen(runId: string): boolean {
    const now = Date.now();
    const recent = (this.runOpens.get(runId) ?? []).filter(t => now - t < HOUR_MS);
    if (recent.length >= MAX_OPENS_PER_RUN_PER_HOUR) {
      this.setExcluded(runId, true, `opened ${recent.length} times in an hour`);
      return false;
    }
    while (this.opens.length > 0 && now - this.opens[0]! > HOUR_MS) this.opens.shift();
    if (this.opens.length >= MAX_OPENS_PER_HOUR) {
      this.db.event('warn', 'broker', `${MAX_OPENS_PER_HOUR} opens in the last hour; skipping the order for ${runId}`);
      return false;
    }
    recent.push(now);
    this.runOpens.set(runId, recent);
    this.opens.push(now);
    return true;
  }

  // ------------------------------------------------------------------ queue

  private enqueue(accountId: string, run: () => Promise<void>, tag?: Job['tag']): void {
    this.queue.push({ accountId, enqueuedAt: Date.now(), run, tag });
    if (this.opts.sessionFor) {
      if (!this.drainingAccounts.has(accountId)) void this.drainAccount(accountId);
    } else if (!this.draining) void this.drain();
  }

  /** Jobs for the session's current account first (fewer switches), unless the oldest job has waited too long. */
  private nextJob(): Job {
    if (Date.now() - this.queue[0]!.enqueuedAt < JOB_MAX_WAIT_MS) {
      const i = this.queue.findIndex(j => j.accountId === this.sessionAccount);
      if (i > 0) return this.queue.splice(i, 1)[0]!;
    }
    return this.queue.shift()!;
  }

  /** One session switching between accounts: one job at a time. */
  private async drain(): Promise<void> {
    this.draining = true;
    while (this.queue.length > 0) await this.runJob(this.nextJob());
    this.draining = false;
  }

  /** One account's own session and queue: its orders first, then reconciliation, in arrival order. */
  private async drainAccount(accountId: string): Promise<void> {
    this.drainingAccounts.add(accountId);
    try {
      for (;;) {
        let i = this.queue.findIndex(j => j.accountId === accountId && j.tag !== JOB_RECONCILE);
        if (i < 0) i = this.queue.findIndex(j => j.accountId === accountId);
        if (i < 0) break;
        await this.runJob(this.queue.splice(i, 1)[0]!);
      }
    } finally {
      this.drainingAccounts.delete(accountId);
    }
  }

  private async runJob(job: Job): Promise<void> {
    const name = this.accounts.get(job.accountId)?.name ?? job.accountId;
    try {
      await this.ensureAccount(job.accountId);
    } catch (err) {
      if (!job.retried && this.accounts.has(job.accountId)) {
        setTimeout(() => this.requeue({ ...job, retried: true }), JOB_RETRY_DELAY_MS);
        this.db.event('warn', 'broker', `switch to ${name} failed (${errorText(err)}); retrying the job`);
      } else {
        this.fail(`job on ${name}`, err);
      }
      return;
    }
    try {
      await this.jobAccount.run(job.accountId, job.run);
    } catch (err) {
      this.fail(`job on ${name}`, err);
    }
  }

  private requeue(job: Job): void {
    this.queue.push(job);
    if (this.opts.sessionFor) {
      if (!this.drainingAccounts.has(job.accountId)) void this.drainAccount(job.accountId);
    } else if (!this.draining) void this.drain();
  }

  /** Put the session on the account, verified; again after any re-login. */
  private async ensureAccount(id: string): Promise<void> {
    if (!this.accounts.has(id)) throw new Error(`account ${id} is not available`);
    if (this.opts.sessionFor) {
      // The account's own session: chosen once, re-verified after a re-login (which reselects it itself).
      const session = this.session(id);
      if (this.verifiedSessions.get(id) === session.logins) return;
      await session.selectAccount(id);
      this.verifiedSessions.set(id, session.logins);
      return;
    }
    if (this.sessionAccount === id && this.verifiedLogins === this.client.logins) return;
    this.sessionAccount = null;
    await this.client.selectAccount(id);
    this.sessionAccount = id;
    this.verifiedLogins = this.client.logins;
  }

  private async confirm(dealReference: string): Promise<Confirmation> {
    for (let i = 0; i < CONFIRM_ATTEMPTS; i++) {
      // The order request has returned, so its confirmation is usually ready at once.
      if (i > 0) await Bun.sleep(CONFIRM_DELAY_MS);
      try {
        const c = await this.client.get<Confirmation>(`/api/v1/confirms/${dealReference}`);
        if (c.dealStatus !== 'UNKNOWN') return c;
      } catch {
        // retry
      }
    }
    throw new Error(`no confirmation for ${dealReference}`);
  }

  /** Which order closed a deal that is gone at Capital, from Capital's activity on the session's account; null if unknown. */
  private async brokerClose(d: DealRow): Promise<BrokerClose | null> {
    if (!d.deal_id) return null;
    try {
      return await readBrokerClose(this.client, d.deal_id, d.open_time, d.side as Side);
    } catch (err) {
      this.db.event('warn', 'broker', `activity of deal ${d.deal_id} (${d.epic}) could not be read: ${errorText(err)}`);
      return null;
    }
  }

  private fail(what: string, err: unknown): void {
    this.lastError = `${what}: ${errorText(err)}`;
    this.db.event('error', 'broker', this.lastError);
  }
}

/**
 * Whether a confirmation is about this deal. GET /confirms/{reference} answers with the account's latest
 * confirmation when the reference is not the latest (it echoes the reference back), so a broker stop that
 * fills in between hands us another deal's confirmation.
 */
/** Direction of the order that closes a position of this side. */
export function closingDirection(side: Side): string {
  return side === 'long' ? DIRECTION_SELL : DIRECTION_BUY;
}

/** What a confirmation reports that differs from the deal: "size 2 ≠ 5300, deal ids [x] ≠ y, level 1.31". */
export function confirmationMismatch(
  conf: Confirmation,
  deal: { epic: string; direction: string; size: number; dealId?: string | null },
): string {
  const out: string[] = [];
  if (conf.epic !== deal.epic) out.push(`epic ${conf.epic ?? 'none'} ≠ ${deal.epic}`);
  if (conf.direction !== deal.direction) out.push(`direction ${conf.direction ?? 'none'} ≠ ${deal.direction}`);
  if (conf.size === undefined || Math.abs(conf.size - deal.size) > 1e-9) out.push(`size ${conf.size ?? 'none'} ≠ ${deal.size}`);
  const ids = [conf.dealId, ...(conf.affectedDeals ?? []).map(d => `${d.dealId}:${d.status}`)].filter(Boolean);
  if (deal.dealId && !ids.some(id => id!.split(':')[0] === deal.dealId)) out.push(`deal ids [${ids.join(', ')}] ≠ ${deal.dealId}`);
  if (conf.level !== undefined) out.push(`level ${conf.level}`);
  return out.join(', ') || 'no field differs';
}

export function confirmsDeal(
  conf: Confirmation,
  deal: {
    epic: string;
    direction: string;
    size: number;
    dealId?: string | null;
  },
): boolean {
  if (conf.epic !== deal.epic) return false;
  if (conf.direction !== deal.direction) return false;
  if (conf.size === undefined || Math.abs(conf.size - deal.size) > 1e-9) return false;
  if (!deal.dealId) return true;
  const ids = [conf.dealId, ...(conf.affectedDeals ?? []).map(d => d.dealId)].filter(Boolean);
  return ids.includes(deal.dealId);
}

/** Runs an account can hold: its allocation in RUN_ALLOCATION units; in netting mode also one per instrument. */
function slotsOf(a: Pick<Account, 'allocation' | 'hedging'>): number {
  if (a.allocation === null) return 0;
  // 1% tolerance: a $99,999.76 account still holds 50 runs.
  const bySize = Math.floor(a.allocation / RUN_ALLOCATION + 0.01);
  return a.hedging === false ? Math.min(bySize, ALL_EPICS.length) : bySize;
}

export function scaledSize(inst: Instrument, paperSize: number, scale: number): number | null {
  const target = paperSize * scale;
  let size = Math.floor(target / inst.sizeStep + 1e-9) * inst.sizeStep;
  size = Number(size.toFixed(10));
  if (size < inst.minSize) {
    if (inst.minSize > target * MAX_MIN_SIZE_INFLATION) return null;
    size = inst.minSize;
  }
  return size;
}

function dealPnl(side: Side, size: number, open: number, close: number): number {
  return side === 'long' ? (close - open) * size : (open - close) * size;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function brokerTime(value?: string): number {
  return Date.parse(value ? (/Z$|[+-]\d\d:\d\d$/.test(value) ? value : value + 'Z') : '');
}

function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19);
}

/** GET /history/activity refuses a window over one day ("error.invalid.daterange"); one day is accepted. */
const ACTIVITY_SPAN_MS = 24 * HOUR_MS;

/** Capital's activity `source`: the order that made the change. */
export const CLOSE_SOURCE = { STOP: 'SL', TARGET: 'TP', USER: 'USER', CLOSE_OUT: 'CLOSE_OUT', SYSTEM: 'SYSTEM', DEALER: 'DEALER' } as const;
/** The deal's own protection: a close by one of these is the order the arena placed with the deal. */
const PROTECTIVE_SOURCES = new Set<string>([CLOSE_SOURCE.STOP, CLOSE_SOURCE.TARGET]);
export const isProtectiveClose = (source: string) => PROTECTIVE_SOURCES.has(source);

export function closeSourceLabel(source: string): string {
  switch (source) {
    case CLOSE_SOURCE.STOP: return "Capital's stop";
    case CLOSE_SOURCE.TARGET: return "Capital's target";
    case CLOSE_SOURCE.CLOSE_OUT: return "Capital's margin close-out";
    case CLOSE_SOURCE.USER: return 'a close request on the login';
    default: return `Capital (${source})`;
  }
}

export interface BrokerClose {
  source: string;
  level: number | null;
  time: number;
}

/**
 * The close among a deal's activities: the latest accepted POSITION change in the closing direction. The opening
 * activity has the deal's own direction (seen on Arena 08 for NATURALGAS, 2026-12-01: USER BUY then TP SELL).
 */
/** Reads the close of one deal from Capital's activity on the session's account (the last day only). Throws on a failed request. */
export async function readBrokerClose(client: CapitalClient, dealId: string, openTime: number, side: Side): Promise<BrokerClose | null> {
  const to = Date.now();
  const params = new URLSearchParams({
    from: isoSeconds(Math.max(openTime - 60_000, to - ACTIVITY_SPAN_MS)),
    to: isoSeconds(to),
    detailed: 'true',
    dealId,
  });
  const r = await client.get<{ activities?: unknown }>(`/api/v1/history/activity?${params}`);
  return brokerCloseActivity(r?.activities, side);
}

export function brokerCloseActivity(activities: unknown, side: Side): BrokerClose | null {
  if (!Array.isArray(activities)) return null;
  const closing = closingDirection(side);
  let found: BrokerClose | null = null;
  for (const a of activities as { type?: string; status?: string; source?: string; dateUTC?: string; details?: { direction?: string; level?: unknown } }[]) {
    if (a?.type !== 'POSITION' || a.status !== 'ACCEPTED' || a.details?.direction !== closing) continue;
    const time = brokerTime(a.dateUTC);
    if (!Number.isFinite(time) || (found && found.time >= time)) continue;
    const level = typeof a.details.level === 'number' && Number.isFinite(a.details.level) ? a.details.level : null;
    found = { source: a.source ?? 'unknown', level, time };
  }
  return found;
}
