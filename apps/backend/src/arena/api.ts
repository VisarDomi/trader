import { networkStats, percentile } from '../capital/telemetry.ts';
import { computeMetrics } from '../engine/metrics.ts';
import { isShadow, backtestGate, STAGE } from './pipeline.ts';
/**
 * Arena HTTP API (127.0.0.1 only; the dashboard calls it server-side, the lab
 * pushes backtests to it over loopback). Mutating endpoints need the
 * ARENA_TOKEN bearer token.
 */
import type { RunMetrics } from '../engine/metrics.ts';
import { ALL_EPICS } from '../engine/instruments.ts';
import type { BacktestResult } from '../lab/backtest-core.ts';
import type { ArenaStatus, LeaderboardRow } from '@trader/shared';
import { getInstrument } from '../engine/instruments.ts';
import { effectiveLeverage } from '../engine/leverage.ts';
import { runKey,PRIMARY_BACKTEST_WINDOW_ID } from '../engine/run-id.ts';
import type { Candle } from '../engine/series.ts';
import type { Arena } from './arena.ts';
import type { AgentRow, RunKind, RunRow } from './db.ts';
import { RUN_KIND } from './db.ts';
import { TICK_API, TICK_EXPORT_LIMIT } from '../engine/ticks.ts';
import {ENGINE_VERSION} from '../engine/version.ts';
import { graveyard } from './graveyard.ts';
import { AgentEvidenceService, familyLabel } from './evidence.ts';
import { costFingerprint, ingestCosts } from './cost-ingest.ts';
import { ENGINE_SINCE_KEY, ENGINE_VERSION_KEY, twinReport, TWIN_DEFAULT_DAYS, TWIN_MAX_DAYS } from './twins.ts';

type Handler = (req: Request, params: Record<string, string>, url: URL) => Response | Promise<Response>;

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
  auth: boolean;
}

const METHOD_GET = 'GET';
const METHOD_POST = 'POST';

export function startApi(arena: Arena, port: number, token: string): ReturnType<typeof Bun.serve> {
  const routes: Route[] = [];
  const add = (method: string, path: string, handler: Handler, auth = false): void => {
    const keys: string[] = [];
    const pattern = new RegExp(
      '^' +
        path.replace(/\*(\w+)/g, (_, k: string) => (keys.push(k), '(.+)')).replace(/:(\w+)/g, (_, k: string) => (keys.push(k), '([^/]+)')) +
        '$',
    );
    routes.push({ method, pattern, keys, handler, auth });
  };
  const db = arena.db;
  const evidence = new AgentEvidenceService(arena);
  // Pre-warm evidence caches once the arena finishes startup so the first client request is instant.
  const warmTimer = setInterval(() => {
    if (!arena.ready) return;
    clearInterval(warmTimer);
    // A named part: it reads every record's equity once (5.2 s after the 2026-11-30 deploy, most of it cold pages).
    try { arena.cpu.measure('evidence warm', () => evidence.warm()); } catch { /* will compute on demand */ }
  }, 1500);
  warmTimer.unref?.();
  add(METHOD_GET,'/api/evidence',()=>json(evidence.overview()));
  add(METHOD_GET,'/api/portfolios',()=>json(evidence.portfolios()));
  add(METHOD_GET,'/api/evidence/cost-candidates',(_req,_p,url)=>{
    const from=Number(url.searchParams.get('from')),limit=Number(url.searchParams.get('limit')??5000);
    if(!Number.isSafeInteger(from)||from<0||!Number.isInteger(limit)||limit<1||limit>5000)return json({error:'invalid candidate window'},400);
    return json(db.costCandidates(from,limit).map(t=>({...t,fingerprint:costFingerprint(t)})));
  },true);
  add(METHOD_POST,'/api/evidence/costs',async req=>{
    try {const result=ingestCosts(db,await req.json());evidence.invalidate();return json(result);}
    catch(error){return json({error:error instanceof Error?error.message:'invalid costs'},400);}
  },true);

  add(METHOD_GET, '/api/health', () => json({ ok: true, ready: arena.ready, time: Date.now() }));
  add(METHOD_GET, TICK_API.STATUS, () => json(arena.tickJournal?.status() ?? null));
  add(METHOD_GET,TICK_API.STORAGE,()=>json(db.getSetting('ticks.storage',null)));
  add(METHOD_POST,TICK_API.STORAGE,async req=>{const report=await req.json() as {at:number;totalBytes:number;budgetBytes:number};if(![report.at,report.totalBytes,report.budgetBytes].every(Number.isFinite))return json({error:'invalid storage report'},400);db.setSetting('ticks.storage',report);return json({ok:true});},true);
  add(METHOD_GET, TICK_API.EXPORT, (_req,_p,url) => {
    if(!arena.tickJournal) return json({error:'tick recording unavailable'},503);
    return json(arena.tickJournal.export(Number(url.searchParams.get('after')??0),Number(url.searchParams.get('limit')??TICK_EXPORT_LIMIT)));
  },true);
  add(METHOD_POST, TICK_API.ACK, async req => {
    if(!arena.tickJournal) return json({error:'tick recording unavailable'},503);
    const body=await req.json() as {journalId:string;through:number};
    arena.tickJournal.acknowledge(body.journalId,body.through);
    return json({ok:true});
  },true);

  add(METHOD_GET, '/api/status', () => {
    const quotes = Object.fromEntries(
      ALL_EPICS.map(epic => {
        const q = arena.stream?.lastQuote.get(epic);
        return [
          epic,
          {
            bid: q?.bid ?? null,
            ask: q?.ask ?? null,
            quoteTime: q?.time ?? null,
            lastCandle: arena.lastCandle.get(epic) ?? null,
          },
        ];
      }),
    );
    const status: ArenaStatus = {
      startedAt: arena.startedAt,
      now: Date.now(),
      agents: arena.agents.length,
      demoRuns: arena.tracked.size,
      loadErrors: arena.loadErrors,
      stream: {
        connected: arena.stream?.connected ?? false,
        connectedSince: arena.stream?.connectedSince ?? 0,
        reconnects: arena.stream?.reconnects ?? 0,
      },
      quotes,
      forecaster: {
        reachable: arena.forecasts.reachable,
        lastProbeAt: arena.forecasts.lastProbeAt,
        lastSuccessAt: arena.forecasts.lastSuccessAt,
        lastError: arena.forecasts.lastError,
        requests: arena.forecasts.requests,
        failures: arena.forecasts.failures,
      },
      broker: arena.broker?.status() ?? null,
      execution: arena.executionStatus(),
      network: networkStats(),
      ticks:arena.tickJournal?.status()??null,
      tickStorage:db.getSetting('ticks.storage',null),
      memoryMb: Math.round(process.memoryUsage().rss / 1e6),
    };
    return json(status);
  });

  add(METHOD_GET, '/api/events', (_req, _p, url) => json(db.events(Number(url.searchParams.get('limit') ?? 200))));

  add(METHOD_GET, '/api/leaderboard', (_req, _p, url) => {
    const kind = url.searchParams.get('kind') === RUN_KIND.BACKTEST ? RUN_KIND.BACKTEST : RUN_KIND.DEMO;
    const actual=url.searchParams.get('stage')===STAGE.DEMO;
    // agents=a,b,…: only those agents' rows (the Night Lab needs 20 of thousands).
    const agents=url.searchParams.get('agents');
    const rows = leaderboard(arena, kind, url.searchParams.get('retired') === '1',actual?undefined:evidence,url.searchParams.get('scenario'),
      agents?new Set(agents.split(',')):undefined);
    return json(actual ? demoLeaderboard(arena, rows,evidence,Boolean(agents)) : rows);
  });

  add(METHOD_GET, '/api/scenarios', () =>
    json(
      [...Map.groupBy(db.listRuns(RUN_KIND.DEMO), r => (r.extra ? (JSON.parse(r.extra).scenario ?? 'standard') : 'standard'))].map(
        ([name, rs]) => ({ name, count: rs.length }),
      ),
    ),
  );

  add(METHOD_GET, '/api/execution', () =>
    json({
      virtual: arena.executionStatus(),
      disk: arena.disk?.status() ?? null,
      network: networkStats(),
      parity: executionParity(arena),
    }),
  );

  add(METHOD_GET, '/api/agents', (_req, _p, url) => {
    const runsMode = url.searchParams.get('runs') ?? 'standard';
    if (runsMode === 'none') {
      return json(db.agents().map(a => ({ ...agentJson(a), demo: [], backtest: [] })));
    }
    const demoByAgent = Map.groupBy(db.listRuns(RUN_KIND.DEMO, false, runsMode !== 'all'), r => r.agent_id);
    const btByAgent = Map.groupBy(db.listRuns(RUN_KIND.BACKTEST, false), r => r.agent_id);
    return json(
      db.agents().map(a => ({
        ...agentJson(a),
        demo: (demoByAgent.get(a.id) ?? []).map(compactRunSummary),
        backtest: (btByAgent.get(a.id) ?? []).map(compactRunSummary),
      })),
    );
  });
  add(METHOD_GET, '/api/graveyard', () => json(graveyard(db)));

  add(METHOD_GET, '/api/agent-bundle/*id', (_req, { id }, url) => {
    const a = db.agent(id!);
    if (!a) return json({ error: 'agent not found' }, 404);
    const tradesLimit = Math.max(0, Math.min(2000, Number(url.searchParams.get('trades') ?? 100) || 100));
    const allRuns = db.listRunsForAgent(a.id, false);
    const now = Date.now();
    const liveRows = allRuns.filter(r => r.kind === RUN_KIND.DEMO && !r.retired && !isShadow(r.id));
    const liveRuns = liveRows.map(r => {
      const tracked = arena.tracked.get(r.id);
      const full = tracked ? null : db.run(r.id);
      const pos = tracked?.run.position ?? (full?.snapshot ? (JSON.parse(full.snapshot) as { position: unknown }).position : null);
      return {
        ...compactRunSummary(r),
        evidence: evidence.forRun(r, now),
        params: JSON.parse(r.params),
        extra: r.extra ? JSON.parse(r.extra) : null,
        position: pos,
        state: null,
        trades: tradesLimit > 0 ? db.viewTrades(r.id, tradesLimit) : [],
        equityCurve: [],
        logs: [],
        deals: db.dealsForRun(r.id),
      };
    });
    const only = new Set([a.id]);
    const capitalRows = demoLeaderboard(arena, leaderboard(arena, RUN_KIND.DEMO, true, undefined, 'standard', only), evidence, true);
    const backtestRows = leaderboard(arena, RUN_KIND.BACKTEST, false, evidence, null, only);
    return json({
      agent: {
        ...agentJson(a),
        versions: db.agentVersions(a.id, false),
        runs: allRuns.map(compactRunSummary),
      },
      liveRuns,
      capital: capitalRows,
      backtests: backtestRows,
      realService: arena.broker?.status().realService ?? null,
    });
  });

  add(METHOD_GET, '/api/agents/*id', (_req, { id }, url) => {
    const a = db.agent(id!);
    if (!a) return json({ error: 'agent not found' }, 404);
    const includeSource = url.searchParams.get('source') !== '0';
    const includeShadows = url.searchParams.get('shadows') !== '0';
    return json({
      ...agentJson(a),
      versions: db.agentVersions(a.id, includeSource),
      runs: db.listRunsForAgent(a.id, includeShadows).map(runSummary),
    });
  });

  add(METHOD_GET, '/api/runs/:id', (_req, { id }, url) => {
    const runId = decodeURIComponent(id!);
    const r = db.run(runId);
    if (!r) return json({ error: 'run not found' }, 404);
    const tracked = arena.tracked.get(runId);
    return json({
      ...runSummary(r),
      evidence:evidence.forRun(r),
      params: JSON.parse(r.params),
      extra: r.extra ? JSON.parse(r.extra) : null,
      position: tracked?.run.position ?? (r.snapshot ? (JSON.parse(r.snapshot) as { position: unknown }).position : null),
      state: tracked?.run.state ?? null,
      trades: db.viewTrades(runId, Number(url.searchParams.get('trades') ?? 1000)),
      equityCurve: db.equity(runId),
      logs: db.logs(runId, 200),
      deals: db.dealsForRun(runId),
    });
  });

  // Every period of `days` in a backtest by its end date: the chart behind a record's frequency (frequency.ts).
  add(METHOD_GET, '/api/runs/:id/periods', (_req, { id }, url) => {
    const r = db.run(id!), days = Number(url.searchParams.get('days'));
    if (!r || r.kind !== RUN_KIND.BACKTEST) return json({ error: 'backtest not found' }, 404);
    if (!Number.isInteger(days) || days < 1 || days > 1000) return json({ error: 'days must be a whole number from 1 to 1000' }, 400);
    return json(evidence.periods(r, days));
  });

  add(METHOD_GET, '/api/broker', (_req, _p, url) => {
    const dealsLimit = url.searchParams.has('deals') ? Math.max(0, Math.min(1000, Number(url.searchParams.get('deals')) || 0)) : 300;
    return json({ status: arena.broker?.status() ?? null, deals: dealsLimit > 0 ? db.deals(dealsLimit) : [] });
  });

  add(METHOD_GET, '/api/twins', (_req, _p, url) => {
    const days = Number(url.searchParams.get('days') ?? TWIN_DEFAULT_DAYS);
    if (!Number.isFinite(days) || days <= 0 || days > TWIN_MAX_DAYS) return json({ error: `days must be in (0, ${TWIN_MAX_DAYS}]` }, 400);
    // since=engine: only trades decided since the current engine version started; or a time in ms.
    const engine = { version: db.getSetting<string | null>(ENGINE_VERSION_KEY, null), since: db.getSetting<number>(ENGINE_SINCE_KEY, 0) };
    const sinceParam = url.searchParams.get('since');
    const since = sinceParam === 'engine' ? engine.since : Number(sinceParam ?? 0);
    if (!Number.isFinite(since) || since < 0) return json({ error: 'since must be "engine" or a time in ms' }, 400);
    return json({ ...twinReport(db, days, Date.now(), since), engine, feed: arena.feedStatus() });
  });

  add(
    METHOD_POST,
    '/api/broker/mirror',
    async req => {
      if (!arena.broker) return json({ error: 'broker disabled' }, 400);
      const body = (await req.json()) as { enabled?: boolean };
      if (typeof body.enabled === 'boolean') arena.broker.setEnabled(body.enabled);
      return json(arena.broker.status());
    },
    true,
  );

  add(
    METHOD_POST,
    '/api/broker/exclude',
    async req => {
      if (!arena.broker) return json({ error: 'broker disabled' }, 400);
      const body = (await req.json()) as { runId?: string; excluded?: boolean };
      if (typeof body.runId !== 'string' || typeof body.excluded !== 'boolean')
        return json({ error: 'runId and excluded are required' }, 400);
      arena.broker.setExcluded(body.runId, body.excluded);
      return json(arena.broker.status());
    },
    true,
  );

  add(
    METHOD_POST,
    '/api/stage',
    async req => {
      const body = (await req.json()) as { runId?: string; target?: string; confirmed?: boolean };
      if (typeof body.runId !== 'string' || !['backtest', 'virtual', 'demo', 'real'].includes(body.target ?? '')) {
        return json({ error: 'runId and target (backtest|virtual|demo|real) are required' }, 400);
      }
      try {
        if (body.target === 'backtest') {
          arena.demotePaperToBacktest(body.runId);
        } else {
          if (!arena.broker) return json({ error: 'broker disabled' }, 400);
          if (body.target === 'real') await arena.broker.setReal(body.runId, true, body.confirmed === true);
          else if (body.target === 'demo') {
            if (arena.broker.realRuns.includes(body.runId)) await arena.broker.setReal(body.runId, false, body.confirmed === true);
            else arena.broker.promoteToDemo(body.runId);
          } else {
            arena.broker.demoteToPaper(body.runId);
          }
        }
        evidence.invalidate();
        return json({ ok: true, runId: body.runId, target: body.target, broker: arena.broker?.status() ?? null });
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    },
    true,
  );

  add(
    METHOD_POST,
    '/api/history/daily',
    async req => {
      // Daily bars from the lab's 1-minute history, used at the next start to warm 1d series (arena.ts seedDaily).
      const body = (await req.json()) as { epic?: string; bars?: Candle[] };
      if (typeof body.epic !== 'string' || !ALL_EPICS.includes(body.epic) || !Array.isArray(body.bars))
        return json({ error: 'a known epic and bars are required' }, 400);
      db.insertDailyBars(body.epic, body.bars);
      return json({ stored: body.bars.length });
    },
    true,
  );

  add(
    METHOD_POST,
    '/api/backtests',
    async req => {
      const body = (await req.json()) as { results?: BacktestResult[] };
      // Results from a lab without leverage tiers cannot be matched to a demo run.
      const results = (body.results ?? []).filter(r => typeof r.leverage === 'number');
      // The lab measures Sharpe without rates; the arena's are the T-bills every stored Sharpe is measured above.
      for (const r of results) db.saveBacktest({ ...r, metrics: arena.withRiskFree(r.metrics, r.equity) });
      evidence.invalidate();
      arena.scheduleAdmissions();
      return json({
        stored: results.length,
        ignored: (body.results?.length ?? 0) - results.length,
      });
    },
    true,
  );

  return Bun.serve({
    hostname: '127.0.0.1',
    port,
    async fetch(req) {
      const url = new URL(req.url);
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.pattern);
        if (!m) continue;
        if (r.auth && req.headers.get('authorization') !== `Bearer ${token}`) return json({ error: 'unauthorized' }, 401);
        const params: Record<string, string> = {};
        r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]!)));
        try {
          // The synchronous part of a handler is its CPU cost; awaited I/O is not counted.
          const started = performance.now();
          const pending = r.handler(req, params, url);
          arena.cpu?.add('api', performance.now() - started);
          return await pending;
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : String(err) }, 500);
        }
      }
      return json({ error: 'not found' }, 404);
    },
  });
}

function compactMetrics(raw: string): RunMetrics {
  const metrics = JSON.parse(raw) as RunMetrics;
  return { ...metrics, monthly: [] };
}

function leaderboard(arena: Arena, kind: typeof RUN_KIND.DEMO | typeof RUN_KIND.BACKTEST, includeRetired: boolean,
  evidence?:AgentEvidenceService,scenario:string|null=null,only?:ReadonlySet<string>): LeaderboardRow[] {
  const db = arena.db;
  const agents = new Map(db.agents().map(a => [a.id, a]));
  const now=Date.now();
  // A few agents: read only their runs (indexed) instead of every run of every kind.
  const standardOnly = scenario === 'standard';
  const scoped=only?[...only].flatMap(id=>db.listRunsForAgent(id,!standardOnly)).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0):undefined;
  const runsOf=(k:RunKind,retired:boolean,stdOnly=false)=>scoped?scoped.filter(r=>r.kind===k&&(retired||!r.retired)&&(!stdOnly||!isShadow(r.id))):db.listRuns(k,retired,stdOnly);
  const backtests = new Map(runsOf(RUN_KIND.BACKTEST,false).filter(r=>r.window_id===PRIMARY_BACKTEST_WINDOW_ID).map(r => [runKey(r.agent_id, r.epic, r.leverage ?? 0), r]));
  const demotions = db.getSetting<Record<string, { at: number }>>('broker.demotions', {});
  const mirrored = new Set(arena.broker?.mirroredRuns ?? []);
  const real = new Set(arena.broker?.realRuns ?? []);
  const demoRows=runsOf(RUN_KIND.DEMO,false,true);
  const forward = new Map(
    demoRows
      .filter(r => !isShadow(r.id))
      .map(r => [runKey(r.agent_id, r.epic, r.leverage ?? 0), r]),
  );
  const rows=kind===RUN_KIND.DEMO&&!includeRetired&&standardOnly?demoRows:runsOf(kind,includeRetired,kind===RUN_KIND.DEMO&&standardOnly);
  return rows.filter(r=>(!scenario||scenario==='all'||(r.extra?JSON.parse(r.extra).scenario??'standard':'standard')===scenario)).map(r => {
    const activeForward = forward.get(runKey(r.agent_id, r.epic, r.leverage ?? 0));
    const extra = r.extra ? JSON.parse(r.extra) : {};
    const a = agents.get(r.agent_id);
    const bt = kind === RUN_KIND.DEMO ? backtests.get(runKey(r.agent_id, r.epic, r.leverage ?? 0)) : undefined;
    const evaluation=evidence&&!isShadow(r.id)?evidence.forRun(r,now):undefined;
    const dependency=r.kind===RUN_KIND.DEMO&&!r.retired&&a?.uses_forecast?arena.forecastAvailability?.evidence(demotions[r.id]?.at??r.started_at,now):undefined;
    return {
      runId: r.id,
      agentId: r.agent_id,
      name: a?.name ?? r.agent_id,
      slug: a?.slug ?? r.agent_id,
      family: familyLabel(arena.roster, a ?? { slug: r.agent_id.split('/')[0]!, name: r.agent_id }),
      timeframe: a?.timeframe ?? '',
      epic: r.epic,
      leverage: r.leverage,
      effectiveLeverage: r.leverage === null ? null : effectiveLeverage(getInstrument(r.epic), r.leverage),
      status: r.retired ? 'retired' : r.status,
      codeHash: r.code_hash,
      startedAt: r.started_at,
      updatedAt: r.updated_at,
      equity: r.equity,
      metrics: r.metrics ? compactMetrics(r.metrics) : null,
      data:extra.data??null,
      usesForecast: Boolean(a?.uses_forecast),
      ...(dependency?{dependency}:{}),
      ...(evaluation?{evidence:evaluation}:{}),
      backtest: bt
        ? {
            runId: bt.id,
            metrics: bt.metrics ? compactMetrics(bt.metrics) : null,
            codeHash: bt.code_hash,
            sameCode: bt.code_hash === r.code_hash,
            sameEngine:bt.extra?JSON.parse(bt.extra).engineVersion===ENGINE_VERSION:false,
            data:bt.extra?JSON.parse(bt.extra).data??null:null,
          }
        : null,
      mirrored: mirrored.has(r.id),
      ...(real.has(r.id) ? { real: true } : {}),
      stage:
        kind === RUN_KIND.BACKTEST
          ? activeForward?.code_hash === r.code_hash
            ? real.has(activeForward.id)
              ? 'real'
              : mirrored.has(activeForward.id)
                ? STAGE.DEMO
                : STAGE.VIRTUAL
            : STAGE.BACKTEST
          : extra.demotedTo === STAGE.BACKTEST
            ? STAGE.BACKTEST
            : real.has(r.id)
              ? 'real'
              : mirrored.has(r.id)
                ? STAGE.DEMO
                : STAGE.VIRTUAL,
      scenario: extra.scenario ?? 'standard',
      comparisonOnly: isShadow(r.id),
      ...(extra.demoAdmission ? { demoAdmission: extra.demoAdmission } : {}),
      stageReason:
        kind === RUN_KIND.BACKTEST
          ? backtestGate(r, a?.code_hash ?? r.code_hash, a?.slug ?? r.agent_id).reason
          : r.extra
            ? (JSON.parse(r.extra).demotionReason ?? JSON.parse(r.extra).gate ?? '')
            : '',
    };
  });
}

function demoLeaderboard(arena: Arena, rows: LeaderboardRow[], evidence?:AgentEvidenceService,scoped=false): LeaderboardRow[] {
  const deals = scoped ? rows.flatMap(r => arena.db.dealsForRun(r.runId)) : arena.db.deals(100_000);
  const grouped = Map.groupBy(deals, d => d.run_id);
  const scale = arena.broker?.status().scale ?? 0.2;
  return rows
    .filter(r => grouped.has(r.runId) || r.mirrored || r.real)
    .map(r => {
      const mine = (grouped.get(r.runId) ?? []).sort((a, b) => a.open_time - b.open_time);
      const closed = mine.filter(d => d.status === 'closed');
      const priced = closed.filter(d => d.pnl !== null);
      const capital = 10_000 * scale;
      const trades = priced.map(d => ({
        side: d.side as 'long' | 'short',
        size: d.size,
        entryTime: d.open_time,
        entryPrice: d.open_price ?? 0,
        exitTime: d.close_time!,
        exitPrice: d.close_price ?? 0,
        pnl: d.pnl! + (d.cash_adjustment ?? 0),
        funding: d.cash_adjustment ?? 0,
        exitReason: 'signal' as const,
        barsHeld: 0,
      }));
      const adjustmentsOnOpen = mine.filter(d => d.status === 'open').reduce((n, d) => n + (d.cash_adjustment ?? 0), 0);
      const open=mine.filter(d=>d.status==='open');
      const unrealized=open.every(d=>d.upl!=null&&Date.now()-(d.reconciled_at??0)<5*60_000)?open.reduce((n,d)=>n+d.upl!,0):null;
      const equity = capital + trades.reduce((n, t) => n + t.pnl, 0) + adjustmentsOnOpen;
      const since = mine[0]?.open_time ?? r.startedAt;
      // Gross broker results must never be replaced by virtual metrics. Missing closes are explicit.
      let cash = capital,
        peak = capital,
        drawdown = 0;
      const curve = [{ t: since, equity: capital }];
      for (const t of [...trades].sort((a, b) => a.exitTime - b.exitTime)) {
        cash += t.pnl;
        peak = Math.max(peak, cash);
        drawdown = Math.max(drawdown, (peak - cash) / peak);
        const day = Math.floor(t.exitTime / 86_400_000) * 86_400_000;
        if (curve.at(-1)!.t === day) curve.at(-1)!.equity = cash;
        else curve.push({ t: day, equity: cash });
      }
      const metrics =
        closed.length === priced.length && mine.length > 0
          ? computeMetrics({
              trades,
              equity: curve,
              initialCapital: capital,
              finalEquity: equity,
              startTime: since,
              endTime: Date.now(),
              maxDrawdown: drawdown,
              exposure: 0,
            })
          : null;
      return {
        ...r,
        startedAt: since,
        equity,
        metrics,
        // The comparison uses the Capital cash metrics above, not the virtual row's.
        ...(evidence?{evidence:evidence.forCapital({...r,startedAt:since,equity,metrics},unrealized,open.length>0)}:{}),
        brokerEvidence: {
          closed: closed.length,
          priced: priced.length,
          failed: mine.filter(d => d.status === 'failed').length,
          open: mine.filter(d => d.status === 'open').length,
          basis: 'realized trade P&L plus linked adjustments; unlinked funding/corporate actions are at account level',
        },
      };
    });
}

function executionParity(arena: Arena) {
  const deals = arena.db.deals(10_000);
  const opens = deals.filter(d => d.open_price !== null);
  const slippage = opens.map(d => (((d.side === 'long' ? 1 : -1) * (d.open_price! - d.paper_open_price)) / d.paper_open_price) * 10_000);
  const timed = opens.filter(d => d.confirmed_time && d.decision_time);
  return {
    accountCashflows: arena.db.cashflowSummary(),
    deals: deals.length,
    openFills: opens.length,
    failed: deals.filter(d => d.status === 'failed').length,
    unpricedCloses: deals.filter(d => d.status === 'closed' && d.pnl === null).length,
    adverseOpenSlippageBpsP50: percentile(slippage, 0.5),
    adverseOpenSlippageBpsP95: percentile(slippage, 0.95),
    timedDeals: timed.length,
    barToDecisionP95Ms: percentile(
      timed.filter(d => d.bar_close_time).map(d => d.decision_time! - d.bar_close_time!),
      0.95,
    ),
    virtualQueueP95Ms: percentile(
      timed.filter(d => d.virtual_fill_time).map(d => d.virtual_fill_time! - d.decision_time!),
      0.95,
    ),
    brokerQueueP95Ms: percentile(
      timed.filter(d => d.virtual_fill_time).map(d => d.sent_time! - d.virtual_fill_time!),
      0.95,
    ),
    postResponseP95Ms: percentile(
      timed.filter(d => d.accepted_time).map(d => d.accepted_time! - d.sent_time!),
      0.95,
    ),
    decisionToConfirmP95Ms: percentile(
      timed.map(d => d.confirmed_time! - d.decision_time!),
      0.95,
    ),
    queueToSendP95Ms: percentile(
      timed.map(d => d.sent_time! - d.decision_time!),
      0.95,
    ),
    sendToConfirmP95Ms: percentile(
      timed.map(d => d.confirmed_time! - d.sent_time!),
      0.95,
    ),
    limitations: [
      'shared-account cross-margin differs from independent virtual accounts',
      'dividends and corporate actions not simulated',
      'historical funding rates unavailable',
      'payload bytes exclude TLS and protocol overhead',
      'stress runs are correlated execution scenarios, not independent strategies',
    ],
  };
}

function agentJson(a: AgentRow) {
  return {
    id: a.id,
    slug: a.slug,
    variant: a.variant,
    name: a.name,
    description: a.description,
    author: a.author,
    timeframe: a.timeframe,
    instruments: JSON.parse(a.instruments) as string[],
    params: JSON.parse(a.params) as Record<string, unknown>,
    usesForecast: Boolean(a.uses_forecast),
    codeHash: a.code_hash,
    firstSeen: a.first_seen,
    updatedAt: a.updated_at,
    active: Boolean(a.active),
  };
}

function runSummary(r: RunRow) {
  return {
    id: r.id,
    kind: r.kind,
    agentId: r.agent_id,
    epic: r.epic,
    leverage: r.leverage,
    codeHash: r.code_hash,
    windowId: r.window_id,
    status: r.retired ? 'retired' : r.status,
    capital: r.capital,
    equity: r.equity,
    startedAt: r.started_at,
    updatedAt: r.updated_at,
    endedAt: r.ended_at,
    metrics: r.metrics ? (JSON.parse(r.metrics) as RunMetrics) : null,
  };
}

function compactRunSummary(r: RunRow) {
  return {
    ...runSummary(r),
    metrics: r.metrics ? compactMetrics(r.metrics) : null,
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
