import { CONTROL_SLUGS, LIFECYCLE,silentDaysFor } from '../engine/policy.ts';
import { explain,beforeEntryState } from '../strategy/evidence.ts';
import { VirtualVenue, DEFAULT_EXECUTION_MS, VIRTUAL_MODEL, type CapitalMarket } from '../engine/venue.ts';
import {
  backtestGate,
  admissionGate,
  EXECUTION_SCENARIOS,
  VIRTUAL_COMPARISON_TARGET,
  VIRTUAL_RUN_CAP,
  SHADOW_MARKER,
  isShadow,
  isCandidate,
  loserMature,
} from './pipeline.ts';
import { Judging, judgedT } from './judging.ts';
import { Portfolios } from './portfolio.ts';
import { runKey,PRIMARY_BACKTEST_WINDOW_ID } from '../engine/run-id.ts';
import { monitorEventLoopDelay } from 'node:perf_hooks';
/**
 * The Arena — runs every agent forward on live Capital.com demo prices.
 *
 * - 1-minute candles: polled from the REST API every minute (same source as
 *   the backtest history; gaps heal on the next poll).
 * - Quotes: streamed over WebSocket for tick-precision stops and fill prices.
 * - Each agent × instrument × account leverage is a demo run with $10,000 of
 *   virtual capital, persisted after every minute so restarts resume where
 *   they left off.
 * - A changed agent file (new code hash) retires the old demo run and starts a
 *   fresh one: a track record always belongs to one exact version of the code.
 * - agents/roster.json sets each agent's leverage tiers and retires single runs
 *   without touching agent code (see src/engine/roster.ts).
 */
import type { CapitalClient } from '../capital/client.ts';
import { RESOLUTION } from '../capital/client.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../engine/clock.ts';
import { riskAdjusted, type EquityPoint, type RunMetrics } from '../engine/metrics.ts';
import { getInstrument } from '../engine/instruments.ts';
import type { LoadedAgent } from '../engine/loader.ts';
import { loadAgents } from '../engine/loader.ts';
import type { Roster } from '../engine/roster.ts';
import { demoAdmissionFor, loadRoster, planRuns, retiredBy } from '../engine/roster.ts';
import { demoRunId } from '../engine/run-id.ts';
import type { ClosedBar } from '../engine/market.ts';
import { MarketEngine } from '../engine/market.ts';
import type { AgentRun, RunEvent, RunSnapshot } from '../engine/run.ts';
import { RUN_STATUS } from '../engine/run.ts';
import type { Candle } from '../engine/series.ts';
import type { BrokerMirror, MirrorCandidate } from './broker.ts';
import type { ArenaDB } from './db.ts';
import { CANDLES_BEFORE_SQL, EQUITY_TAIL_SQL, RUN_KIND } from './db.ts';
import { Rates } from './rates.ts';
import { LiveForecastProvider } from './forecast-client.ts';
import { QuoteStream, type LiveQuote } from './stream.ts';
import type { TickJournal } from './tick-journal.ts';
import type { DiskWorker } from './disk.ts';
import {TICK_SOURCE,type Tick} from '../engine/ticks.ts';
import {ENGINE_VERSION} from '../engine/version.ts';
import { ForecastAvailability } from './dependency.ts';
import { CpuBudget } from './cpu-budget.ts';
import { describeStall, StallMonitor } from './stall-monitor.ts';
import { describeSlowPoll, PollTiming, SLOW_POLL_MS } from './poll-timing.ts';
import { startStallProbe } from './stall-probe.ts';
import { ENGINE_SINCE_KEY, ENGINE_VERSION_KEY } from './twins.ts';

export const DEMO_CAPITAL = 10_000;
/** 1-minute history kept for warming agents up (4h agents need ~35 days for 200 bars). */
export const HISTORY_DAYS = Number(process.env.ARENA_HISTORY_DAYS ?? 120);
// Capital.com still revises a minute candle a few seconds after it closes; wait for that.
const POLL_OFFSET_MS = 10_000;
const METRICS_EVERY_MS = 10 * MINUTE_MS;
const MAX_PRICE_WINDOW = 1000;
/** Quotes older than this are not used for fills. */
const QUOTE_FRESH_MS = 30_000;
const FORECASTER_PROBE_MS = 5 * MINUTE_MS;

export interface ArenaOptions {
  db: ArenaDB;
  dataClient: CapitalClient;
  forecasterUrl: string;
  broker: BrokerMirror | null;
  agentsDir?: string;
  /** Offline replay and capacity verification: never starts sockets, timers or forecast calls. */
  live?: boolean;
  tickJournal?: TickJournal;
  /** Reads cold pages of arena.db before the main thread writes them (disk.ts). */
  disk?: DiskWorker | null;
}

/**
 * Longest a write waits for its pages to be warmed; past it the write reads them itself. The hour's equity points
 * are written inside the minute poll, so their wait must leave the poll time to finish within its minute.
 */
const HOUR_WARM_TIMEOUT_MS = 15_000;
const HOUSEKEEPING_WARM_TIMEOUT_MS = 60_000;
/** Quotes kept for the runs while the arena starts (about 25 a second); past it they are only recorded. */
const MAX_STARTUP_QUOTES = 200_000;

interface Tracked {
  startedAt: number;
  run: AgentRun;
  agent: LoadedAgent;
  epic: string;
  leverage: number;
  persistedTrades: number;
  dirty: boolean;
}

export class Arena {
  readonly db: ArenaDB;
  readonly tickJournal: TickJournal | null;
  readonly disk: DiskWorker | null;
  private readonly client: CapitalClient;
  readonly forecasts: LiveForecastProvider;
  readonly forecastAvailability: ForecastAvailability;
  /** Treasury bill and CPI series for the cash and inflation comparisons. */
  readonly rates: Rates;
  /** The daily clock records are judged on: candidates for Capital slots, losing evidence, the evidence shown. */
  readonly judging: Judging;
  /** Portfolios judged as one record: their monthly picks from backtests (portfolio.ts). */
  readonly portfolios: Portfolios;
  readonly broker: BrokerMirror | null;
  private readonly agentsDir?: string;
  private readonly liveMode: boolean;
  readonly engines = new Map<string, MarketEngine>();
  readonly tracked = new Map<string, Tracked>();
  readonly lastCandle = new Map<string, number>();
  agents: LoadedAgent[] = [];
  roster: Roster | null = null;
  loadErrors: { file: string; error: string }[] = [];
  stream: QuoteStream | null = null;
  startedAt = Date.now();
  private admissionTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private probeTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  readonly venues = new Map<string, VirtualVenue>();
  private readonly loopDelay = monitorEventLoopDelay({ resolution: 20 });
  /** Time per part of the arena's work (quotes, bars, persistence, API …), see executionStatus(). */
  readonly cpu = new CpuBudget();
  /** Every event-loop stall of 5 s or more, split into its cause (stall-monitor.ts), as a warn event. */
  readonly stalls: StallMonitor;
  private readonly cpuStarted = process.cpuUsage();
  private lastPollMs = 0;
  private maxPollMs = 0;
  ready = false;
  private lastMetricsAt = 0;
  private lastHourWritten = 0;
  private replayClock:number|null=null;
  /**
   * A quote dirties one instrument, not thousands of run-id hash lookups per second. Only runs a quote can
   * change (a position, an order in flight, a tick callback; see AgentRun.quoteIdle) are saved for it every minute; flat idle
   * runs are saved with the 10-minute metrics pass and hourly. A restart replays the candles and quote
   * tail since each run's saved time, so nothing a flat run did in between is lost.
   */
  private readonly dirtyEpics = new Set<string>();

  constructor(opts: ArenaOptions) {
    this.loopDelay.enable();
    this.db = opts.db;
    this.tickJournal = opts.tickJournal ?? null;
    this.disk = opts.disk ?? null;
    this.client = opts.dataClient;
    this.forecasts = new LiveForecastProvider(opts.forecasterUrl);
    this.forecastAvailability = new ForecastAvailability(opts.db);
    this.rates = new Rates(opts.db);
    this.judging = new Judging(opts.db);
    this.portfolios = new Portfolios(opts.db, this.judging, () => this.roster?.portfolios ?? {});
    this.broker = opts.broker;
    this.agentsDir = opts.agentsDir;
    this.liveMode = opts.live !== false;
    this.stalls = new StallMonitor(this.cpu, r => this.db.event('warn', 'arena', describeStall(r)));
  }

  async start(): Promise<void> {
    const now = Date.now();
    // Each startup step's wall time, for the "arena started" event: after a reboot the main thread was blocked
    // 119 s in startup on 2026-11-30 with nothing saying where.
    const steps: string[] = [];
    let mark = performance.now();
    steps.push(`process ${(mark / 1000).toFixed(1)} s`);
    const step = (name: string) => {
      const t = performance.now();
      steps.push(`${name} ${((t - mark) / 1000).toFixed(1)} s`);
      mark = t;
    };
    const { agents, errors } = await loadAgents(this.agentsDir);
    this.agents = agents;
    this.loadErrors = errors;
    for (const e of errors) this.db.event('error', 'loader', `${e.file}: ${e.error}`);
    for (const a of agents) this.db.upsertAgent(a, now);
    this.db.deactivateMissingAgents(agents.map(a => a.id));
    this.roster = loadRoster(this.agentsDir);
    step('agents');

    const epics = [...new Set(agents.flatMap(a => a.def.instruments))];
    for (const epic of epics) {
      const instrument = { ...getInstrument(epic) };
      this.engines.set(epic, new MarketEngine(instrument, this.forecasts));
      this.venues.set(epic, new VirtualVenue(instrument));
    }
    await this.refreshMarkets();
    step('markets');

    const fresh = this.createRuns(now);
    step('runs');
    // A run drops a tick at or below its last tick's sequence, so new ticks are numbered above every restored run's
    // before the stream records any.
    if(this.tickJournal)for(const {run} of this.tracked.values()) {
      const tick=run.snapshot().lastTick;
      if(tick?.journalId===this.tickJournal.journalId && tick.sequence!==undefined)this.tickJournal.reserveAfter(tick.sequence);
    }
    // Quotes are recorded from here rather than after the warm-up, which takes 10–30 s after a deploy and minutes
    // after a boot: every restart left that much of the tick record empty (20–50 s per deploy, 30 times from 11-21
    // to 12-02). The warm-up replays the journal only up to here; later quotes wait in startupQuotes.
    const replayThrough=this.tickJournal?.lastId??Infinity;
    if (this.liveMode) this.startStream(epics);
    await this.backfill(epics);
    step('backfill');
    const since = Date.now() - HISTORY_DAYS * DAY_MS;
    this.seedDaily(epics, since);
    step('daily bars');
    this.warmUp(epics, fresh, since, replayThrough);
    step('warm-up');
    // The twin check judges the engine that runs now: remember when this version first ran.
    if(this.liveMode && this.db.getSetting<string|null>(ENGINE_VERSION_KEY,null)!==ENGINE_VERSION) {
      this.db.setSetting(ENGINE_VERSION_KEY,ENGINE_VERSION);
      this.db.setSetting(ENGINE_SINCE_KEY,Date.now());
    }
    if(this.liveMode && this.db.getSetting<number|null>('feed.ticksSince',null)===null) {
      const at=Math.floor(Date.now()/MINUTE_MS)*MINUTE_MS;
      this.db.setSetting('feed.ticksSince',at);
      this.db.event('info','engine',`tick-driven prices and bars enabled (${ENGINE_VERSION}); earlier run histories retained`);
    }
    this.db.event(
      'info',
      'arena',
      `arena started: ${agents.length} agents, ${this.tracked.size} demo runs on ${epics.length} instruments (${fresh.size} new); ${steps.join(', ')}`,
    );

    this.ready = true;
    this.replayStartupQuotes();
    // Backtests can arrive after createRuns while startup is still warming history.
    // Their API callback cannot schedule a reload until readiness, so recheck persisted gates.
    this.scheduleAdmissions();
    if (!this.liveMode) return;
    this.forecastAvailability.observe(this.forecasts.reachable,Date.now());
    this.stalls.start(startStallProbe());
    this.schedulePoll();
    this.clockTimer = setInterval(() => {
      const now = Date.now();
      this.cpu.measure('clock',()=>{
        this.forecastAvailability.observe(this.forecasts.reachable,now);
        this.tickJournal?.maintain(now);
        this.broker?.onClock(now);
      });
      for(const [epic,engine] of this.engines) {
        this.dispatchClosed(engine,this.cpu.measure('clock',()=>engine.stepClock(now)));
        this.saveStreamCandles(epic,engine);
      }
    }, 1000);
    // Stored Sharpe ratios are re-measured above T-bills whenever the rates change (and once now).
    this.rates.onReload = () => this.rescoreSharpe();
    this.rescoreSharpe();
    this.rates.start();
    void this.forecasts.probe();
    this.probeTimer = setInterval(() => void this.forecasts.probe(), FORECASTER_PROBE_MS);
  }

  /** Backtest metrics with Sharpe and Sortino measured above T-bills from their own equity curve. */
  withRiskFree(metrics: RunMetrics, equity: readonly EquityPoint[]): RunMetrics {
    const years = (metrics.endTime - metrics.startTime) / DAY_MS / 365.25;
    const risk = riskAdjusted(equity, years, (a, b) => this.rates.cash(a, b));
    return risk.riskFree ? { ...metrics, ...risk } : metrics;
  }

  private rescoring = false;
  /**
   * Re-measures stored Sharpe and Sortino above T-bills from each record's stored equity curve: backtests and
   * retired runs, in batches between other work. Live runs re-measure on their next metrics pass.
   */
  rescoreSharpe(): void {
    if (this.rescoring || this.rates.cash(Date.UTC(2024, 0, 1), Date.UTC(2024, 0, 2)) === null) return;
    this.rescoring = true;
    let after = '', updated = 0;
    const batch = () => {
      // Small batches with pauses: quotes and orders must not wait behind a long synchronous scan.
      const rows = this.db.metricsWithoutRiskFree(after, 20);
      for (const row of rows) {
        after = row.id;
        if (this.tracked.has(row.id)) continue;
        const metrics = JSON.parse(row.metrics) as RunMetrics, next = this.withRiskFree(metrics, this.db.equity(row.id));
        if (next !== metrics) { this.db.updateMetrics(row.id, next); updated++; }
      }
      if (rows.length) setTimeout(batch, 25);
      else {
        this.rescoring = false;
        if (updated) this.db.event('info', 'rates', `Sharpe and Sortino of ${updated} stored records re-measured above T-bills`);
      }
    };
    batch();
  }

  stop(): void {
    if (this.admissionTimer) clearTimeout(this.admissionTimer);
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.clockTimer) clearInterval(this.clockTimer);
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.rates.stop();
    this.stalls.stop();
    this.stream?.stop();
    this.loopDelay.disable();
    this.persistAll(true);
  }

  // ------------------------------------------------------------------ runs

  /** Create or restore one demo run per agent × instrument × leverage tier. Returns ids of brand-new runs. */
  /** Backtest pushes can satisfy a previously missing gate. Debounce a service reload until the batch is quiet. */
  scheduleAdmissions(): void {
    if (!this.liveMode || !this.ready || !this.roster) return;
    const backtests = new Map(this.db.runs(RUN_KIND.BACKTEST).filter(r=>r.window_id===PRIMARY_BACKTEST_WINDOW_ID).map(r => [runKey(r.agent_id, r.epic, r.leverage ?? 0), r]));
    const waiting = planRuns(this.agents, this.roster).runs.filter(
      ({ agent, epic, leverage }) =>
        !this.db.run(demoRunId(agent.id, epic, leverage, agent.codeHash)) &&
        admissionGate(backtests.get(runKey(agent.id, epic, leverage)), agent.codeHash, agent.slug,
          demoAdmissionFor(this.roster!, agent.id, epic, leverage, agent.codeHash)).passed,
    );
    if (!waiting.length) return;
    if (this.admissionTimer) clearTimeout(this.admissionTimer);
    this.admissionTimer = setTimeout(() => {
      this.db.event('info', 'pipeline', `reloading after backtest gate passed: ${waiting.length} new standard runs`);
      process.kill(process.pid, 'SIGTERM'); // systemd resumes existing records and admits the new code after warm-up
    }, 120_000);
  }

  private createRuns(now: number): Set<string> {
    const fresh = new Set<string>();
    const active = this.db.runs(RUN_KIND.DEMO);
    const plan = planRuns(this.agents, this.roster!);
    const backtests = new Map(this.db.runs(RUN_KIND.BACKTEST).filter(r=>r.window_id===PRIMARY_BACKTEST_WINDOW_ID).map(r => [runKey(r.agent_id, r.epic, r.leverage ?? 0), r]));
    const rosterRetired = new Set<string>();
    for (const { agent, epic, leverage, entry } of plan.retired) {
      for (const old of active.filter(r => r.agent_id === agent.id && r.epic === epic && r.leverage === leverage)) {
        rosterRetired.add(old.id);
        this.db.retireRun(old.id, now, RUN_STATUS.STOPPED, entry.reason);
        this.db.appendLog(old.id, {
          time: now,
          message: `retired ${entry.date}: ${entry.reason}`,
        });
        this.db.event('info', 'arena', `retired ${old.id} (roster): ${entry.reason}`);
      }
    }
    for (const { agent, epic, leverage } of plan.runs) {
      if (this.tracked.size >= VIRTUAL_RUN_CAP) break;
      const id = demoRunId(agent.id, epic, leverage, agent.codeHash);
      const existing = this.db.run(id);
      const gate = backtestGate(backtests.get(runKey(agent.id, epic, leverage)), agent.codeHash, agent.slug);
      const experiment = demoAdmissionFor(this.roster!, agent.id, epic, leverage, agent.codeHash);
      const admission = admissionGate(backtests.get(runKey(agent.id, epic, leverage)), agent.codeHash, agent.slug, experiment);
      if (existing?.retired || (!existing && !admission.passed)) continue;
      const engine = this.engines.get(epic)!;
      const run = engine.addRun({
        runId: id,
        agent,
        leverage,
        capital: DEMO_CAPITAL,
        checkStopsOnCandles: false,
        execution: {
          venue: this.venues.get(epic)!,
          latencyMs: DEFAULT_EXECUTION_MS,
          now:()=>this.replayClock??Date.now(),
          entryAllowed:()=>this.tickJournal?.lastError==null,
        },
        onEvent: e => this.onRunEvent(e),
        beforeEntryContext:['timesfm-band','timesfm-vol-breakout'].includes(agent.slug)?state=>beforeEntryState(agent.slug,state):undefined,
        onEntryDecision: (ctx,side,options,at,before) => {
          if(!this.ready)return;
          try {const frame=explain(agent.id,agent.codeHash,ctx,side,options,'recorded',before);frame.at=at;this.db.saveDecision(id,at,JSON.stringify(frame));}
          catch {this.db.event('warn','evidence',`entry context could not be retained for ${id}`);}
        },
      });
      if (existing && !existing.retired && existing.snapshot) {
        run.restore(JSON.parse(existing.snapshot) as RunSnapshot, this.db.trades(id, 100_000), this.dailyEquity(id));
      } else {
        if (!existing)
          this.db.createDemoRun({
            id,
            agentId: agent.id,
            codeHash: agent.codeHash,
            epic,
            leverage,
            capital: DEMO_CAPITAL,
            params: agent.params,
            now,
          });
        run.allowOrders = false;
        fresh.add(id);
      }
      const prevExtra = existing?.extra ? JSON.parse(existing.extra) : {};
      this.db.setRunExtra(id, {
        ...prevExtra,
        executionModel: VIRTUAL_MODEL,
        modelChangedAt: prevExtra.modelChangedAt ?? now,
        latencyMs: DEFAULT_EXECUTION_MS,
        scenario: 'standard',
        gate: gate.reason,
        grandfathered: !gate.passed && !experiment,
        demoAdmission: experiment,
        priceFeed:'ticks',tickEngineVersion:ENGINE_VERSION,
      });
      this.tracked.set(id, {
        startedAt: existing?.started_at ?? now,
        run,
        agent,
        epic,
        leverage,
        persistedTrades: run.trades.length,
        dirty: true,
      });
    }
    // Each scenario changes order-to-fill delay, keeping strategy parameters and random stream fixed.
    // New comparisons need an admitted standard run. Existing frozen comparisons have their own
    // history and survive that standard run's performance retirement; they never take Capital slots.
    const existingComparisons=new Set(active.filter(r=>isShadow(r.id)).map(r=>r.id.slice(0,r.id.indexOf(SHADOW_MARKER))));
    const qualified = plan.runs.filter(({agent,epic,leverage})=>{
      const base=demoRunId(agent.id,epic,leverage,agent.codeHash);
      return existingComparisons.has(base)||(this.tracked.has(base)&&fresh.has(base)&&
        backtestGate(backtests.get(runKey(agent.id,epic,leverage)),agent.codeHash,agent.slug).passed);
    });
    const comparisonScenarios = EXECUTION_SCENARIOS.slice(
      0,
      Math.floor((VIRTUAL_COMPARISON_TARGET - this.tracked.size) / Math.max(1, qualified.length)),
    );
    for (const latencyMs of EXECUTION_SCENARIOS) {
      for (const { agent, epic, leverage } of qualified) {
        if (this.tracked.size >= VIRTUAL_RUN_CAP) break;
        const baseId = demoRunId(agent.id, epic, leverage, agent.codeHash);
        const id = `${baseId}${SHADOW_MARKER}${latencyMs}`;
        const row = this.db.run(id);
        if(!row && (!this.tracked.has(baseId) || !comparisonScenarios.includes(latencyMs) ||
          !backtestGate(backtests.get(runKey(agent.id,epic,leverage)),agent.codeHash,agent.slug).passed))continue;
        if (row?.retired) continue;
        const run = this.engines.get(epic)!.addRun({
          runId: id,
          agent,
          leverage,
          capital: DEMO_CAPITAL,
          checkStopsOnCandles: false,
          execution: {
            venue: this.venues.get(epic)!,
            latencyMs,
            now:()=>this.replayClock??Date.now(),
            entryAllowed:()=>this.tickJournal?.lastError==null,
          },
          onEvent: e => this.onRunEvent(e),
        });
        if (row?.snapshot) run.restore(JSON.parse(row.snapshot), this.db.trades(id, 100_000), this.dailyEquity(id));
        else {
          if (!row)
            this.db.createDemoRun({
              id,
              agentId: agent.id,
              codeHash: agent.codeHash,
              epic,
              leverage,
              capital: DEMO_CAPITAL,
              params: agent.params,
              now,
            });
          run.allowOrders = false;
          fresh.add(id);
        }
        this.db.setRunExtra(id, {
          executionModel: VIRTUAL_MODEL,
          latencyMs,
          scenario: `delay ${latencyMs} ms`,
          baseRunId: baseId,
          comparisonOnly: true,
        });
        this.tracked.set(id, {
          startedAt: row?.started_at ?? now,
          run,
          agent,
          epic,
          leverage,
          persistedTrades: run.trades.length,
          dirty: true,
        });
      }
    }
    // Runs no longer planned: their agent changed or disappeared, or their leverage tier moved.
    const agentHash = new Map(this.agents.map(a => [a.id, a.codeHash]));
    for (const old of active) {
      if (this.tracked.has(old.id) || rosterRetired.has(old.id)) continue;
      const hash = agentHash.get(old.agent_id);
      const why = (old.leverage===null?null:retiredBy(this.roster!,old.agent_id,old.epic,old.leverage)?.reason) ?? (
        hash === undefined
          ? 'agent no longer exists'
          : hash !== old.code_hash
            ? 'agent code changed'
            : old.leverage === null
              ? 'runs now trade at an account leverage; restarted per tier'
              : 'its leverage tier is no longer planned (agents/roster.json)');
      this.db.retireRun(old.id, now, RUN_STATUS.STOPPED, why);
      this.db.event('info', 'arena', `retired ${old.id}: ${why}`);
    }
    return fresh;
  }

  private dailyEquity(runId: string): { t: number; equity: number }[] {
    const byDay = new Map<number, number>();
    for (const p of this.db.equity(runId)) byDay.set(Math.floor(p.t / DAY_MS) * DAY_MS, p.equity);
    return [...byDay.entries()].map(([t, equity]) => ({ t, equity }));
  }

  // ------------------------------------------------------------------ history

  /** Fetch missing 1-minute candles from REST into the local store. */
  private async backfill(epics: string[]): Promise<void> {
    const now = Date.now();
    const horizon = now - HISTORY_DAYS * DAY_MS;
    await Promise.all(
      epics.map(async epic => {
        const last = this.db.lastCandleTime(epic);
        const from = Math.max(horizon, last === null ? horizon : last + MINUTE_MS);
        const n = await this.fetchCandles(epic, from, now, false);
        if (n > 0) this.db.event('info', 'arena', `backfilled ${n} candles for ${epic}`);
      }),
    );
  }

  /** Fetch completed candles in [from, to) and store them. Returns how many were new. */
  private async fetchCandles(epic: string, from: number, to: number, process: boolean): Promise<number> {
    const completedBefore = Math.floor(to / MINUTE_MS) * MINUTE_MS;
    let cursor = from;
    let stored = 0;
    while (cursor < completedBefore) {
      const windowEnd = Math.min(cursor + (MAX_PRICE_WINDOW - 1) * MINUTE_MS, completedBefore - MINUTE_MS);
      const bars = await this.client.prices(epic, RESOLUTION.MINUTE, cursor, windowEnd, MAX_PRICE_WINDOW);
      const fresh = bars.filter(b => b.time >= cursor && b.time < completedBefore);
      if (fresh.length > 0) {
        this.db.insertCandles(epic, fresh);
        stored += fresh.length;
        if(process)this.lastCandle.set(epic,fresh.at(-1)!.time);
      }
      cursor = windowEnd + MINUTE_MS;
    }
    return stored;
  }

  /**
   * Daily series start with the lab's daily bars from before the 1-minute
   * history (pushed nightly, see src/lab/push-history.ts), so agents with
   * 200-day lookbacks trade from day one instead of after months of warm-up.
   * The day the 1-minute replay starts in is built from candles as usual.
   */
  private seedDaily(epics: string[], since: number): void {
    const before = Math.floor(since / DAY_MS) * DAY_MS;
    let seeded = 0;
    for (const epic of epics) {
      const series = this.engines.get(epic)!.series.get('1d');
      if (!series) continue;
      const bars = this.db.dailyBarsBefore(epic, before);
      series.seed(bars);
      seeded += bars.length;
    }
    if (seeded > 0) this.db.event('info', 'arena', `seeded ${seeded} daily bars from the lab's history`);
  }

  /**
   * Replay stored history into every series. Brand-new runs see it through
   * onBar with orders disabled (to warm their state); restored runs catch up on
   * candles they missed while the arena was down, with orders enabled.
   */
  private warmUp(epics: string[], fresh: Set<string>, since: number, replayThrough = Infinity): void {
    for (const epic of epics) {
      const engine = this.engines.get(epic)!;
      const candles = this.db.candlesSince(epic, since);
      const runs = engine.runs;
      const representative = new Map<string, AgentRun>();
      const cloneOf = new Map<string, AgentRun>();
      for (const r of runs) {
        if (!fresh.has(r.runId)) continue;
        const key = `${r.agentId}:${r.leverage}`;
        const source = representative.get(key);
        if (source) cloneOf.set(r.runId, source);
        else representative.set(key, r);
      }
      const resumeAt = new Map(runs.map(r => [r.runId, fresh.has(r.runId) ? Infinity : r.snapshot().lastTime]));
      const restored=runs.filter(r=>!fresh.has(r.runId));
      const replayFrom=this.tickJournal && this.db.getSetting<number|null>('feed.ticksSince',null)!==null && restored.length
        ? Math.min(...restored.map(r=>resumeAt.get(r.runId)!)) : Infinity;
      // Most restored runs resume at the end of history. Do not scan thousands of dormant runs
      // against every historical candle; activate them only when their resume time is reached.
      const waiting = runs.filter(r => !fresh.has(r.runId)).sort((a, b) => resumeAt.get(a.runId)! - resumeAt.get(b.runId)!);
      let next = 0;
      const active: AgentRun[] = [];
      const barRuns = new Map<string, AgentRun[]>();
      const addBarRun = (r: AgentRun) => {
        const list = barRuns.get(r.primary.timeframe) ?? [];
        list.push(r);
        barRuns.set(r.primary.timeframe, list);
      };
      for (const r of runs) if (fresh.has(r.runId) && !cloneOf.has(r.runId)) addBarRun(r);
      for (const c of candles) {
        if(c.time>=replayFrom)break;
        while (waiting[next] && resumeAt.get(waiting[next]!.runId)! <= c.time) {
          const r = waiting[next++]!;
          active.push(r);
          addBarRun(r);
        }
        for (const r of active) r.onCandle(c);
        for (const cb of engine.pushHistory(c)) {
          const closeTime = cb.bar.time + cb.series.tfMs;
          for (const r of barRuns.get(cb.series.timeframe) ?? []) {
            const resume = resumeAt.get(r.runId)!;
            if (resume === Infinity || closeTime > resume) {
              r.forecast = null;
              r.onBar(cb.bar);
            }
          }
        }
        this.lastCandle.set(epic, c.time);
      }
      const syncedTo = (this.lastCandle.get(epic) ?? 0) + MINUTE_MS;
      const lastCandle = candles.findLast(c=>c.time+MINUTE_MS<=syncedTo);
      for (const r of runs) {
        const source = cloneOf.get(r.runId);
        if (source) {
          const snapshot = r.snapshot();
          const warm = source.snapshot();
          snapshot.state = structuredClone(warm.state);
          snapshot.rngState = warm.rngState;
          r.restore(snapshot, [], []);
        }
        if (lastCandle) r.primeQuote(lastCandle);
        r.markSynced(syncedTo);
        r.allowOrders = true;
        const t = this.tracked.get(r.runId);
        if (t) t.dirty = true;
      }
      const tail=(this.tickJournal?.recent(epic,Math.max(syncedTo-MINUTE_MS,Date.now()-2*DAY_MS))??[]).filter(q=>q.id<=replayThrough);
      const ticks:Tick[]=tail.map(q=>({time:q.time,receivedAt:q.receivedAt,bid:q.bid,ask:q.ask,source:TICK_SOURCE.RECORDED,sequence:q.id,journalId:this.tickJournal!.journalId}));
      engine.seedTickHistory(ticks.filter(q=>q.time<syncedTo),syncedTo);
      const dispatchRecovery=(closed:ClosedBar[])=>{
        for(const cb of closed)for(const r of engine.runsOn(cb.series.timeframe)) {
          if(cloneOf.has(r.runId) || (!fresh.has(r.runId) && cb.bar.time+cb.series.tfMs<=resumeAt.get(r.runId)!))continue;
          r.adoptQuote(engine.lastAcceptedTick);r.forecast=null;r.onBar(cb.bar);
        }
      };
      for(const r of runs)if(fresh.has(r.runId))r.allowOrders=false;
      try {
        for(const q of ticks) {
          if(q.time<syncedTo)continue;
          this.replayClock=q.receivedAt;
          dispatchRecovery(engine.stepClock(q.receivedAt));
          const closed=engine.stepTick(q);if(closed===null)continue;
          dispatchRecovery(closed);engine.dispatchTick(q);
        }
      }finally{this.replayClock=null;}
      this.saveStreamCandles(epic,engine);
      for(const r of runs) {
        const source=cloneOf.get(r.runId);if(!source)continue;
        const snapshot=r.snapshot(),warm=source.snapshot();snapshot.state=structuredClone(warm.state);snapshot.rngState=warm.rngState;r.restore(snapshot,[],[]);
      }
      for(const r of runs){r.allowOrders=true;const t=this.tracked.get(r.runId);if(t)t.dirty=true;}
    }
    this.persistAll(true);
  }

  // ------------------------------------------------------------------ live loop

  private schedulePoll(): void {
    const now = Date.now();
    const next = Math.floor(now / MINUTE_MS) * MINUTE_MS + MINUTE_MS + POLL_OFFSET_MS;
    this.pollTimer = setTimeout(() => void this.poll(), next - now);
  }

  private async poll(): Promise<void> {
    if (this.polling) return this.schedulePoll();
    this.polling = true;
    try {
      const started = performance.now();
      const now = Date.now();
      const timing = new PollTiming(started);
      await this.refreshMarkets();
      timing.lap('markets');
      for (const [epic] of this.engines) {
        const last = this.lastCandle.get(epic) ?? this.db.lastCandleTime(epic) ?? now - HOUR_MS;
        const from = performance.now();
        try {
          await this.fetchCandles(epic, last + MINUTE_MS, now, true);
        } catch (err) {
          this.db.event('warn', 'arena', `candle poll failed for ${epic}: ${err instanceof Error ? err.message : err}`);
        }
        timing.epic(epic, performance.now() - from);
      }
      timing.lap('candles');
      // The hour's equity points go to a page per run, most of them evicted since the last hour on a busy PC.
      if (this.disk && Math.floor(Date.now() / HOUR_MS) * HOUR_MS !== this.lastHourWritten) {
        await this.disk.warm(EQUITY_TAIL_SQL, [...this.tracked.keys()].map(id => [id]), HOUR_WARM_TIMEOUT_MS);
        timing.lap('hour warm');
      }
      this.persistAll(false);
      timing.lap('persist');
      // Not awaited: its warming reads may take minutes, and the next poll must not wait for them.
      if (now % HOUR_MS < MINUTE_MS + POLL_OFFSET_MS * 2) void this.housekeeping(now);
      this.lastPollMs = performance.now() - started;
      this.maxPollMs = Math.max(this.maxPollMs, this.lastPollMs);
      if (this.lastPollMs >= SLOW_POLL_MS)
        this.db.event('warn', 'arena', describeSlowPoll(this.lastPollMs, timing));
    } catch (err) {
      this.db.event('error', 'arena', `poll failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      this.polling = false;
      this.schedulePoll();
    }
  }

  private dispatchClosed(engine:MarketEngine,closed:ClosedBar[]):void {
    for(const cb of closed) {
      this.cpu.measure('bars',()=>{
        for(const r of engine.runsOn(cb.series.timeframe)){const t=this.tracked.get(r.runId);if(t)t.dirty=true;}
        engine.dispatchBar(cb,r=>!r.agent.forecast);
      });
      if(!engine.runsOn(cb.series.timeframe).some(r=>r.agent.forecast))continue;
      // Quotes and risk checks continue while the GPU works. Never deliver a delayed forecast
      // callback against series that have advanced beyond that decision's closed bars.
      void this.prepareForecasts(engine,cb).then(()=>{
        const closeTime=cb.bar.time+cb.series.tfMs;
        const current=cb.series.last===cb.bar;
        this.cpu.measure('bars',()=>engine.dispatchBar(cb,r=>{
          if(!r.agent.forecast)return false;
          const stale=!current || [...r.extra.values()].some(s=>s.last && s.last.time+s.tfMs>closeTime);
          if(stale){this.db.appendLog(r.runId,{time:Date.now(),message:'forecast callback skipped: its closed-bar context has advanced'});return false;}
          return true;
        }));
      }).catch(e=>this.db.event('warn','forecast',String(e)));
    }
  }

  private saveStreamCandles(epic:string,engine:MarketEngine):void {
    const candles=engine.takeCompletedCandles();
    if(candles.length)this.cpu.measure('candles',()=>this.db.insertStreamCandles(epic,candles));
  }

  private async prepareForecasts(engine: MarketEngine, cb: ClosedBar): Promise<void> {
    const items = engine
      .runsOn(cb.series.timeframe)
      .filter(r => r.agent.forecast && r.status === RUN_STATUS.RUNNING)
      .map(r => ({
        series: cb.series,
        spec: r.agent.forecast!,
        bar: cb.bar,
      }));
    if (items.length > 0) await this.forecasts.prepare(items);
  }

  private startupQuotes: LiveQuote[] | null = [];

  private startStream(epics: string[]): void {
    this.stream = new QuoteStream(
      this.client,
      epics,
      q => {
        if (this.ready) this.onQuote(q.epic, q);
        else if (this.startupQuotes && this.startupQuotes.length < MAX_STARTUP_QUOTES) this.startupQuotes.push(q);
      },
      (level, msg) => this.db.event(level, 'stream', msg),
      this.tickJournal,
    );
    this.stream.start();
  }

  /**
   * Quotes the stream delivered while the arena started, in order, as live quotes: the runs act on them late, as after
   * a stall. A quote in a minute the warm-up already took from Capital's candles is skipped, as in the journal replay.
   */
  private replayStartupQuotes(): void {
    const quotes = this.startupQuotes ?? [];
    this.startupQuotes = null;
    let used = 0;
    for (const q of quotes) {
      if (q.time < (this.lastCandle.get(q.epic) ?? 0) + MINUTE_MS) continue;
      this.onQuote(q.epic, q);
      used++;
    }
    if (quotes.length)
      this.db.event('info', 'arena', `${quotes.length} quotes arrived during startup; ${used} after the warmed-up minutes went to the runs`);
  }

  private onQuote(epic: string, q:Tick): void {
    const engine = this.engines.get(epic);
    if (!engine) return;
    const t0 = performance.now();
    const closed = engine.stepTick(q);
    this.cpu.add('quotes', performance.now() - t0);
    if(closed===null)return;
    this.dispatchClosed(engine,closed);
    const t1 = performance.now();
    engine.dispatchTick(q);
    this.cpu.add('tickAgents', performance.now() - t1);
    this.saveStreamCandles(epic,engine);
    this.dirtyEpics.add(epic);
  }

  private onRunEvent(e: RunEvent): void {
    if(e.type==='open'&&!isShadow(e.runId)){
      try {this.db.linkDecision(e.runId,e.decisionTime??e.time,e.time);}catch {/* Derived metadata cannot affect fills. */}
    }
    const t = this.tracked.get(e.runId);
    if (t) t.dirty = true;
    if (e.type === 'log' || e.type === 'error')
      this.db.appendLog(e.runId, {
        time: e.time,
        message: e.type === 'error' ? `ERROR ${e.message}` : e.message,
      });
    if (this.ready && !isShadow(e.runId)) this.broker?.onRunEvent(e);
  }

  // ------------------------------------------------------------------ persistence

  persistAll(force: boolean): void {
    const now = Date.now();
    const withMetrics = force || now - this.lastMetricsAt > METRICS_EVERY_MS;
    if (withMetrics) this.lastMetricsAt = now;
    const hour = Math.floor(now / HOUR_MS) * HOUR_MS;
    const writeHour = hour !== this.lastHourWritten;
    this.cpu.measure(withMetrics ? 'persist+metrics' : 'persist', () => this.db.tx(() => {
      // Idle runs skipped quotes; their snapshots and metrics carry the quote they would hold.
      for (const engine of this.engines.values()) engine.adoptLatestQuote();
      for (const t of this.tracked.values()) {
        const moving = !t.run.quoteIdle;
        if (!t.dirty && !(moving && this.dirtyEpics.has(t.epic)) && !withMetrics && !writeHour) continue;
        const { run } = t;
        for (let i = t.persistedTrades; i < run.trades.length; i++) this.db.appendTrade(run.runId, i, run.trades[i]!);
        t.persistedTrades = run.trades.length;
        const equity = run.markToMarket();
        this.db.saveRunState({
          id: run.runId,
          status: run.status,
          equity,
          snapshot: run.snapshot(),
          metrics: withMetrics ? run.metrics() : null,
          now,
        });
        if (writeHour || force) this.db.upsertEquity(run.runId, hour, Math.round(equity * 100) / 100);
        t.dirty = false;
      }
    }));
    this.dirtyEpics.clear();
    if (writeHour) this.lastHourWritten = hour;
    if (withMetrics && this.ready) this.cpu.measure('demotions', () => this.demoteVirtual(now));
  }

  /** One-way manual demotion from Paper (virtual) to Backtest (no confirm). */
  demotePaperToBacktest(runId: string, reason = 'manual demotion to backtest'): void {
    const t = this.tracked.get(runId);
    if (!t || isShadow(runId)) throw new Error('Run is not an active paper run');
    if (this.broker?.realRuns.includes(runId)) throw new Error('Demote from Real to Capital demo (with confirmation) first');
    if (this.broker?.mirroredRuns.includes(runId)) throw new Error('Demote from Capital demo to paper first');
    const row = this.db.run(runId)!;
    const now = Date.now();
    this.retireTrackedRun(runId, t, row, now, reason);
  }

  private retireTrackedRun(id: string, t: Tracked, row: ReturnType<ArenaDB['run']>, now: number, reason: string): void {
    t.run.stop();
    // Persist the close before archiving the run.
    for (let i = t.persistedTrades; i < t.run.trades.length; i++) this.db.appendTrade(id, i, t.run.trades[i]!);
    this.db.saveRunState({
      id,
      status: t.run.status,
      equity: t.run.markToMarket(),
      snapshot: t.run.snapshot(),
      metrics: t.run.metrics(),
      now,
    });
    this.db.setRunExtra(id, {
      ...(row?.extra ? JSON.parse(row.extra) : {}),
      demotedTo: 'backtest',
      demotedAt: now,
      demotionReason: reason,
    });
    this.db.retireRun(id, now, RUN_STATUS.STOPPED, reason);
    this.engines.get(t.epic)!.removeRun(t.run);
    this.tracked.delete(id);
    this.db.event('info', 'pipeline', `demoted ${id} from virtual to backtest: ${reason}`);
  }

  private demoteVirtual(now: number): void {
    const mirrored = new Set(this.broker?.mirroredRuns ?? []);
    const real = new Set(this.broker?.realRuns ?? []);
    const demotions = this.db.getSetting<Record<string, { at: number }>>('broker.demotions', {});
    for (const [id, t] of this.tracked) {
      if (CONTROL_SLUGS.has(t.agent.slug)) continue;
      const broken =
        t.run.status === RUN_STATUS.BUSTED
          ? 'virtual account busted'
          : t.run.status === RUN_STATUS.ERROR
            ? 'agent errors'
            : null;
      // Comparison copies keep their own history unless broken; they are never judged on performance or silence.
      if (isShadow(id)) {
        if (broken) this.retireTrackedRun(id, t, this.db.runMeta(id), now, broken);
        continue;
      }
      // Demo <-> Paper promotion/demotion is manual: never auto-demote a promoted Demo/Real run for performance or silence.
      if (mirrored.has(id) || real.has(id)) {
        if (broken) this.broker?.demoteToVirtual(id, broken);
        continue;
      }
      const demoted = demotions[id];
      const since = demoted?.at ?? t.startedAt;
      const pausedMs = t.agent.def.forecast ? (this.forecastAvailability.evidence(since, now)?.pausedMs ?? 0) : 0;
      const days = Math.max(0, now - since - pausedMs) / DAY_MS;
      const trades = demoted ? t.run.trades.filter(tr => tr.entryTime >= demoted.at) : t.run.trades;
      let reason =
        broken ??
        (trades.length === 0 && !t.run.position && days >= silentDaysFor(t.agent.id)
          ? `no trades in ${silentDaysFor(t.agent.id)} days`
          : null);
      // Only read daily equity / backtest judging once the run has enough evidence to be retired for losses.
      if (!reason && loserMature(trades.length, days)) {
        const daily = judgedT(
          this.judging.forward({ id, capital: t.run.capital, started_at: t.startedAt }, since, now),
          this.judging.backtestFor({ agent_id: t.agent.id, epic: t.epic, leverage: t.leverage, code_hash: t.agent.codeHash }, now)?.daily,
        );
        if (daily <= LIFECYCLE.RETIRE_TSTAT) reason = 'losing virtual evidence';
      }
      if (!reason) continue;
      if (demoted && days < LIFECYCLE.REENTRY_DAYS) continue;
      this.retireTrackedRun(id, t, this.db.runMeta(id), now, reason);
    }
  }

  private housekeepingRunning = false;

  private async housekeeping(now: number): Promise<void> {
    if (this.housekeepingRunning) return;
    this.housekeepingRunning = true;
    try {
      const before = now - (HISTORY_DAYS + 5) * DAY_MS;
      const thinning = this.db.equityThinningDue(now);
      if (this.disk) {
        // The rows these statements delete are the oldest in their tables: read them off the main thread first.
        const epics = [...this.engines.keys()].map(epic => [epic, before]);
        await this.disk.warm(CANDLES_BEFORE_SQL('candles'), epics, HOUSEKEEPING_WARM_TIMEOUT_MS);
        await this.disk.warm(CANDLES_BEFORE_SQL('stream_candles'), epics, HOUSEKEEPING_WARM_TIMEOUT_MS);
        if (thinning) await this.disk.warm(thinning.warmSql, [thinning.warmParams], HOUSEKEEPING_WARM_TIMEOUT_MS);
      }
      // Measured as wall time: these statements wait on disk reads, not CPU.
      this.cpu.measure('housekeeping', () => {
        this.db.pruneCandles(before);
        this.db.pruneLogs();
        this.db.pruneDecisions(now);
        this.db.thinEquity(now);
      });
      // Stored picks survive a restart; a month that began while the machine was off is picked at the next hour.
      if (this.liveMode && this.ready) this.cpu.measure('portfolio', () => this.portfolios.repick(now));
    } catch (err) {
      this.db.event('error', 'arena', `housekeeping failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      this.housekeepingRunning = false;
    }
  }

  /** O(1) current position & pending-order snapshot for one run (broker order & reconcile paths). */
  mirrorCandidateFor(runId: string): MirrorCandidate | undefined {
    if (isShadow(runId)) return undefined;
    const t = this.tracked.get(runId);
    if (!t || t.run.status !== RUN_STATUS.RUNNING) return undefined;
    const p = t.run.position;
    return {
      runId: t.run.runId,
      epic: t.epic,
      tier: t.leverage,
      side: p?.side ?? null,
      entry: p
        ? {
            size: p.size,
            price: p.entryPrice,
            time: p.entryTime,
            stopLoss: p.stopLoss,
            takeProfit: p.takeProfit,
            trailingStop: p.trailingStop,
            validUntil: p.validUntil,
            closeAt: p.closeAt,
          }
        : null,
      pendingOpen: t.run.pendingOpen,
      score: 0,
    };
  }

  /** Standard virtual runs for Capital slots; only mature evidence can earn a new assignment. */
  mirrorCandidates(): MirrorCandidate[] {
    return this.cpu.measure('candidates', () => this.buildMirrorCandidates());
  }

  private buildMirrorCandidates(): MirrorCandidate[] {
    const out: MirrorCandidate[] = [];
    const now = Date.now();
    const demotions = this.db.getSetting<Record<string, { at: number }>>('broker.demotions', {});
    // The daily t of a record since `since`, its volatility never below its same-code backtest's (judging.ts).
    const dailyT = (t: Tracked, since: number) =>
      judgedT(
        this.judging.forward({ id: t.run.runId, capital: t.run.capital, started_at: t.startedAt }, since, now),
        this.judging.backtestFor({ agent_id: t.agent.id, epic: t.epic, leverage: t.leverage, code_hash: t.agent.codeHash }, now)?.daily,
      );
    const monkeys = new Map<string, number>();
    for (const t of this.tracked.values())
      if (!isShadow(t.run.runId) && t.agent.slug === 'random-baseline')
        monkeys.set(t.epic, Math.max(monkeys.get(t.epic) ?? -Infinity, dailyT(t, t.startedAt)));

    for (const t of this.tracked.values()) {
      if (t.run.status !== RUN_STATUS.RUNNING || isShadow(t.run.runId)) continue;
      const p = t.run.position;
      const since = demotions[t.run.runId]?.at ?? t.startedAt;
      const dependency = t.agent.def.forecast ? this.forecastAvailability.evidence(since,now) : undefined;
      // Evidence since its last demotion: trades entered and days observed since then, known forecast outages removed.
      const trades = demotions[t.run.runId] ? t.run.trades.filter(tr => tr.entryTime >= demotions[t.run.runId]!.at).length : t.run.trades.length;
      const days = Math.max(0, now - since - (dependency?.pausedMs ?? 0)) / DAY_MS;
      const daily = dailyT(t, since);
      const eligible = (!dependency || dependency.state === 'available') && isCandidate(trades, days, daily, monkeys.get(t.epic) ?? null);
      // This bypass is admission-only: normal demotion and safety rules still apply.
      const experiment = !demotions[t.run.runId] && !!demoAdmissionFor(this.roster!, t.agent.id, t.epic, t.leverage, t.agent.codeHash);
      out.push({
        runId: t.run.runId,
        epic: t.epic,
        tier: t.leverage,
        side: p?.side ?? null,
        entry: p
          ? {
              size: p.size,
              price: p.entryPrice,
              time: p.entryTime,
              stopLoss: p.stopLoss,
              takeProfit: p.takeProfit,
              trailingStop: p.trailingStop,
              validUntil: p.validUntil,
              closeAt: p.closeAt,
            }
          : null,
        pendingOpen: t.run.pendingOpen,
        // Ranked on the same evidence that made it eligible: its daily t since its last demotion.
        score: eligible ? daily : -1_000_000,
        specialAdmission: experiment,
        eligible: eligible || experiment,
      });
    }
    return out;
  }

  private async refreshMarkets(): Promise<void> {
    for (const [epic, venue] of this.venues) {
      try {
        venue.update(await this.client.get<CapitalMarket>(`/api/v1/markets/${epic}`), Date.now());
      } catch (err) {
        this.db.event('warn', 'virtual', `market rules refresh failed for ${epic}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  executionStatus() {
    const cpu = process.cpuUsage(this.cpuStarted);
    const elapsedMs = Date.now() - this.startedAt;
    const totals = {
      submitted: 0,
      filled: 0,
      rejected: 0,
      totalDelayMs: 0,
      maxDelayMs: 0,
      pending: 0,
    };
    for (const { run } of this.tracked.values()) {
      for (const key of ['submitted', 'filled', 'rejected', 'totalDelayMs'] as const) totals[key] += run.executionStats[key];
      totals.maxDelayMs = Math.max(totals.maxDelayMs, run.executionStats.maxDelayMs);
      totals.pending += run.pendingOrders;
    }
    return {
      ready: this.ready,
      model: VIRTUAL_MODEL,
      runCap: VIRTUAL_RUN_CAP,
      standardRuns: [...this.tracked.keys()].filter(id => !isShadow(id)).length,
      comparisonRuns: [...this.tracked.keys()].filter(isShadow).length,
      ...totals,
      meanDelayMs: totals.filled ? Math.round(totals.totalDelayMs / totals.filled) : null,
      cpuCorePercent: elapsedMs > 0 ? Math.round((cpu.user + cpu.system) / (elapsedMs * 10)) : 0,
      eventLoopP95Ms: Math.round(this.loopDelay.percentile(95) / 1e6),
      eventLoopMaxMs: Math.round(this.loopDelay.max / 1e6),
      stalls: { count: this.stalls.stalls, maxMs: Math.round(this.stalls.maxStallMs), last: this.stalls.last },
      lastPollMs: Math.round(this.lastPollMs),
      maxPollMs: Math.round(this.maxPollMs),
      cpuParts: this.cpu.report(),
      feed: this.feedStatus(),
      markets: [...this.venues].map(([epic, v]) => ({
        epic,
        updatedAt: v.updatedAt,
        marketStatus: v.market?.snapshot.marketStatus ?? 'UNKNOWN',
      })),
    };
  }

  /** How late Capital's stream delivers quotes, per instrument (receive time minus quote time). */
  feedStatus() {
    const epics = [...this.engines].map(([epic, e]) => {
      const delays = e.ticks.slice(-200).map(q => q.receivedAt - q.time).sort((a, b) => a - b);
      const at = (p: number) => (delays.length ? delays[Math.min(delays.length - 1, Math.floor((delays.length - 1) * p))]! : null);
      return { epic, smoothedMs: Math.round(e.feedDelayMs), clockGraceMs: e.clockGraceMs, p50Ms: at(0.5), p95Ms: at(0.95), lastQuoteAt: e.lastAcceptedTick?.time ?? null,
        runs: e.runs.length, positions: e.runs.filter(r => r.position !== null).length,
        runsPerQuote: e.acceptedTicks ? Math.round((e.deliveredRunTicks / e.acceptedTicks) * 10) / 10 : null };
    });
    const p50s = epics.flatMap(e => (e.p50Ms === null ? [] : [e.p50Ms])).sort((a, b) => a - b);
    return { medianDelayMs: p50s.length ? p50s[Math.floor(p50s.length / 2)]! : null, epics };
  }
}
