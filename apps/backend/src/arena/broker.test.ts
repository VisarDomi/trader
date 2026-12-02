import { expect, test } from 'bun:test';
import { BrokerMirror, BROKER_SETTINGS, CLOSE_SOURCE, NOTE_CLOSE_UNCONFIRMED, brokerCloseActivity, confirmationMismatch, type MirrorCandidate } from './broker.ts';
import { ArenaDB, DEAL_STATUS } from './db.ts';
import { CapitalApiError, type CapitalClient } from '../capital/client.ts';
const RUN = 'demo:fixture:EURUSD:x1:hash';
const EPIC = 'EURUSD';
const ACCOUNT = 'arena-owned';
const NAME = 'Arena 01';
const CLOSED = 'REJECTED';
const LONG = 'long';

test('an unrelated rejection confirmation stays uncertain instead of becoming a retryable failed order', async () => {
  const db = new ArenaDB(':memory:');
  db.setSetting(BROKER_SETTINGS.ENABLED, true);
  db.setSetting(BROKER_SETTINGS.RUN_ACCOUNTS, { [RUN]: ACCOUNT });
  db.setSetting(BROKER_SETTINGS.ACCOUNTS, { [ACCOUNT]: { name: NAME, allocation: 100000, killed: false, hedging: true, leverage: 1 } });
  let posts = 0;
  const client = { historyTransactions: async () => ({ transactions: [], complete: true }), logins: 1, selectAccount: async () => {},
    get: async (path: string) => {
      if (path === '/api/v1/accounts') return { accounts: [{ accountId: ACCOUNT, accountName: NAME, balance: { balance: 100000, deposit: 100000, profitLoss: 0 } }] };
      if (path === '/api/v1/accounts/preferences') return { hedgingMode: true, leverages: {} };
      if (path.startsWith('/api/v1/history/')) return { transactions: [] };
      if (path.startsWith('/api/v1/confirms/')) return { dealStatus: CLOSED, epic: 'AUDUSD', direction: 'BUY', size: 100 };
      return { positions: [] };
    },
    post: async () => { posts++; return { dealReference: 'new-order' }; },
  } as unknown as CapitalClient;
  const now = Date.now();
  const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: LONG,
    entry: { size: 500, price: 1.12, time: now, stopLoss: null, takeProfit: null } };
  const mirror = new BrokerMirror(client, db, { prefix: 'Arena', accountTiers: { [NAME]: 1 } });
  mirror.setCandidateSource(() => [candidate]);
  try {
    await mirror.start();
    mirror.onRunEvent({ type: 'open', runId: RUN, side: LONG, size: 500, price: 1.12, time: now, stopLoss: null, takeProfit: null });
    for (let i = 0; i < 200 && !db.dealsForRun(RUN)[0]?.note?.includes('unconfirmed'); i++) await Bun.sleep(10);
    expect(posts).toBe(1);
    expect(db.openDeals()).toHaveLength(1);
    expect(db.openDeals()[0]!.deal_id).toBeNull();
    expect(db.openDeals()[0]!.note).toContain('unconfirmed');
  } finally { mirror.stop(); db.db.close(); }
});

test('Capital hourly request budget survives a process restart', () => {
  const db = new ArenaDB(':memory:');
  for (let i = 0; i < 12; i++) db.insertDeal({ account: NAME, account_id: ACCOUNT, run_id: RUN, epic: EPIC, side: LONG,
    size: 100, paper_size: 500, deal_id: null, status: 'failed', open_time: Date.now() - i * 1000, open_price: null,
    paper_open_price: 1.12, close_time: null, close_price: null, paper_close_price: null, pnl: null, note: 'rejected' });
  const restarted = new BrokerMirror({} as CapitalClient, db, { prefix: 'Arena', accountTiers: { [NAME]: 1 } });
  expect(restarted.status().opensLastHour).toBe(12);
  restarted.stop(); db.db.close();
});

/** No network: an owned, already-configured demo account and an inert Capital client. */
function fixture(candidates: MirrorCandidate[], current: Record<string, string>, postDelayMs = 0, confirmations: object[] = [],
  deleteErrors: (Error | null)[] = []) {
  const db = new ArenaDB(':memory:');
  db.setSetting(BROKER_SETTINGS.ENABLED, true);
  db.setSetting(BROKER_SETTINGS.RUN_ACCOUNTS, current);
  db.setSetting(BROKER_SETTINGS.ACCOUNTS, { [ACCOUNT]: { name: NAME, allocation: 100000, hedging: true, leverage: 1, killed: false } });
  let posts = 0;
  let deletes = 0;
  // Like Capital.com: a confirmation carries the order's direction, so closing this long confirms as SELL.
  let lastOrder: 'BUY' | 'SELL' = 'BUY';
  const client = {
    transactions: async () => ({ transactions: [], complete: true }), logins: 1, selectAccount: async () => {},
    get: async (path: string) => {
      if (path === '/api/v1/accounts') return { accounts: [{ accountId: ACCOUNT, accountName: NAME, balance: { balance: 100000, deposit: 100000, profitLoss: 0 } }] };
      if (path === '/api/v1/accounts/preferences') return { hedgingMode: true, leverages: {} };
      if (path.startsWith('/api/v1/confirms/'))
        return confirmations.shift() ?? { dealStatus: 'ACCEPTED', epic: EPIC, direction: lastOrder, size: 100, dealId: 'ours', level: 1.12 };
      return { positions: [] };
    },
    post: async (_path: string, _body: unknown, hooks?: { sent?: () => void }) => {
      if (postDelayMs) await Bun.sleep(postDelayMs);
      hooks?.sent?.();
      posts++;
      lastOrder = 'BUY';
      return { dealReference: 'fixture' };
    },
    delete: async () => {
      deletes++;
      const err = deleteErrors.shift();
      if (err) throw err;
      lastOrder = 'SELL';
      return { dealReference: 'fixture' };
    },
  } as unknown as CapitalClient;
  const mirror = new BrokerMirror(client, db, { prefix: 'Arena', accountTiers: { [NAME]: 1 } });
  mirror.setCandidateSource(() => candidates);
  return { db, mirror, counts: () => ({ posts, deletes }) };
}

async function settled(mirror: BrokerMirror): Promise<void> {
  for (let i = 0; i < 200 && mirror.status().queued; i++) await Bun.sleep(10);
  // The active job is removed from the queue before its awaited API work finishes.
  await Bun.sleep(30);
}

test('queued broker opens use rebased profit protection and resync changes that preceded confirmation',async()=>{
 const db=new ArenaDB(':memory:'),now=Date.now(),posts:any[]=[],puts:any[]=[];
 db.setSetting(BROKER_SETTINGS.ENABLED,true);db.setSetting(BROKER_SETTINGS.RUN_ACCOUNTS,{[RUN]:ACCOUNT});
 db.setSetting(BROKER_SETTINGS.ACCOUNTS,{[ACCOUNT]:{name:NAME,allocation:100000,hedging:true,leverage:1,killed:false}});
 const entry={size:500,price:1.12,time:now,stopLoss:1.10,takeProfit:1.20,trailingStop:null};
 const candidate:MirrorCandidate={runId:RUN,epic:EPIC,tier:1,score:0,side:LONG,entry};
 const client={logins:1,selectAccount:async()=>{},historyTransactions:async()=>({transactions:[],complete:true}),
  get:async(path:string)=>{
   if(path==='/api/v1/accounts')return{accounts:[{accountId:ACCOUNT,accountName:NAME,balance:{balance:100000,deposit:100000,profitLoss:0}}]};
   if(path==='/api/v1/accounts/preferences')return{hedgingMode:true,leverages:{}};
   if(path.startsWith('/api/v1/confirms/'))return{dealStatus:'ACCEPTED',epic:EPIC,direction:'BUY',size:100,dealId:'ours',level:1.12};
   if(path==='/api/v1/positions/ours')return{position:{dealId:'ours',direction:'BUY',size:100,createdDateUTC:new Date(now).toISOString().replace('Z','')},market:{epic:EPIC}};
   return{positions:[]};
  },post:async(_path:string,body:any)=>{posts.push(body);entry.takeProfit=1.23;entry.stopLoss=1.09;return{dealReference:'new'}},
  put:async(path:string,body:any)=>{puts.push({path,body})}
 } as unknown as CapitalClient;
 const mirror=new BrokerMirror(client,db,{prefix:'Arena',accountTiers:{[NAME]:1}});mirror.setCandidateSource(()=>[candidate]);
 try{
  await mirror.start();await settled(mirror);
  if(!posts.length)mirror.onRunEvent({type:'open',runId:RUN,side:LONG,size:500,price:1.12,time:now,stopLoss:1.11,takeProfit:1.19});
  for(let i=0;i<200&&!puts.length;i++)await Bun.sleep(10);
  expect(posts[0]).toMatchObject({stopLevel:1.10,profitLevel:1.20,size:100});
  expect(puts).toContainEqual({path:'/api/v1/positions/ours',body:{trailingStop:false,stopLevel:1.09,profitLevel:1.23}});
 }finally{mirror.stop();db.db.close()}
});

test('Paper <-> Capital demo and Capital demo <-> Real promotion/demotion are manual, with confirmation only on Real', async () => {
  const incumbents = Array.from({ length: 50 }, (_, i): MirrorCandidate => ({
    runId: `demo:incumbent-${i}:${EPIC}:x1:hash`, epic: EPIC, tier: 1, score: 0, side: null, entry: null,
  }));
  const waiting: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 100, side: null, entry: null, eligible: true, specialAdmission: true };
  const { db, mirror } = fixture([...incumbents, waiting], Object.fromEntries(incumbents.map(c => [c.runId, ACCOUNT])));
  try {
    await mirror.start();
    await settled(mirror);
    // Automatic rebalance keeps existing promoted incumbents and never auto-promotes or auto-swaps waiting runs.
    expect(mirror.mirroredRuns).toHaveLength(50);
    expect(mirror.mirroredRuns).not.toContain(RUN);
    // Promoting when the tier is full is rejected cleanly until a slot is freed.
    expect(() => mirror.promoteToDemo(RUN)).toThrow(/No free 1:1 slot/);
    // Demoting an incumbent frees its slot immediately (no confirm); promoting the waiting run takes it.
    const freed = incumbents[0]!.runId;
    mirror.demoteToPaper(freed);
    expect(mirror.mirroredRuns).not.toContain(freed);
    mirror.promoteToDemo(RUN);
    expect(mirror.mirroredRuns).toContain(RUN);
    // Demo <-> Real requires explicit confirmation in both directions, enforces single-agent control,
    // moves the run off PC demo while on Hetzner Real, and returns it to its demo tier on demotion.
    await expect(mirror.setReal(RUN, true, false)).rejects.toThrow(/Confirmation required/);
    await mirror.setReal(RUN, true, true);
    expect(mirror.realRuns).toEqual([RUN]);
    expect(mirror.mirroredRuns).not.toContain(RUN);
    // Second run cannot be promoted to Real until the current Real run is demoted.
    const other = incumbents[1]!.runId;
    await expect(mirror.setReal(other, true, true)).rejects.toThrow(/already controlled by/);
    expect(() => mirror.demoteToPaper(RUN)).toThrow(/Demote from Real/);
    await expect(mirror.setReal(RUN, false, false)).rejects.toThrow(/Confirmation required/);
    await mirror.setReal(RUN, false, true);
    expect(mirror.realRuns).toEqual([]);
    expect(mirror.mirroredRuns).toContain(RUN);
    mirror.demoteToPaper(RUN);
    expect(mirror.mirroredRuns).not.toContain(RUN);
  } finally { mirror.stop(); db.db.close(); }
});

test('the Capital mirror discards an expired timed entry before sending an order', async () => {
  const now = Date.now();
  const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: LONG,
    entry: { size: 500, price: 1.12, time: now, stopLoss: null, takeProfit: null, validUntil: now - 1 } };
  const { db, mirror, counts } = fixture([candidate], { [RUN]: ACCOUNT });
  try {
    await mirror.start();
    await settled(mirror);
    mirror.onRunEvent({ type: 'open', runId: RUN, side: LONG, size: 500, price: 1.12, time: now, stopLoss: null, takeProfit: null });
    await settled(mirror);
    expect(counts().posts).toBe(0);
    expect(db.dealsForRun(RUN)).toHaveLength(0);
  } finally { mirror.stop(); db.db.close(); }
});

test('the Capital clock requests the scheduled close without a quote or a new bar', async () => {
  const now = Date.now();
  const deadline = now + 1000;
  const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: LONG,
    entry: { size: 500, price: 1.12, time: now, stopLoss: null, takeProfit: null, closeAt: deadline } };
  const { db, mirror, counts } = fixture([candidate], { [RUN]: ACCOUNT });
  try {
    await mirror.start();
    await settled(mirror);
    db.insertDeal({ account: NAME, account_id: ACCOUNT, run_id: RUN, epic: EPIC, side: LONG,
      size: 100, paper_size: 500, deal_id: 'ours', status: DEAL_STATUS.OPEN, open_time: now, open_price: 1.12,
      paper_open_price: 1.12, close_time: null, close_price: null, paper_close_price: null, pnl: null, note: null });
    mirror.onClock(deadline - 1);
    expect(counts().deletes).toBe(0);
    mirror.onClock(deadline);
    mirror.onClock(deadline + 1);
    for (let i = 0; i < 100 && db.openDeals().length; i++) await Bun.sleep(10);
    expect(counts().deletes).toBe(1);
    expect(db.openDeals()).toHaveLength(0);
    // Closed by its own confirmation, so the exit price is recorded.
    expect(db.dealsForRun(RUN).find(d => d.deal_id === 'ours')?.close_price).toBe(1.12);
  } finally { mirror.stop(); db.db.close(); }
});

test('a timed entry expiring in the HTTP pacer is never sent and is not left uncertain', async () => {
  const now = Date.now();
  const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: LONG,
    entry: { size: 500, price: 1.12, time: now, stopLoss: null, takeProfit: null } };
  const { db, mirror, counts } = fixture([candidate], { [RUN]: ACCOUNT }, 60);
  try {
    await mirror.start();
    await settled(mirror);
    candidate.entry!.validUntil = Date.now() + 20;
    mirror.onRunEvent({ type: 'open', runId: RUN, side: LONG, size: 500, price: 1.12, time: now, stopLoss: null, takeProfit: null });
    for (let i = 0; i < 200 && db.dealsForRun(RUN)[0]?.status !== DEAL_STATUS.FAILED; i++) await Bun.sleep(10);
    expect(counts().posts).toBe(0);
    expect(db.dealsForRun(RUN)[0]?.status).toBe(DEAL_STATUS.FAILED);
    expect(db.dealsForRun(RUN)[0]?.note).toContain('expired before submission');
    expect(db.openDeals()).toHaveLength(0);
  } finally { mirror.stop(); db.db.close(); }
});

test('a decided paper order reaches Capital at the decision; its later paper fill is linked, not sent again', async () => {
  const now = Date.now();
  const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: null, entry: null, pendingOpen: { side: LONG, at: now } };
  const { db, mirror, counts } = fixture([candidate], { [RUN]: ACCOUNT });
  try {
    await mirror.start();
    await settled(mirror);
    mirror.onRunEvent({ type: 'order', kind: 'open', runId: RUN, time: now, side: LONG, size: 500, price: 1.1201, stopLoss: null, takeProfit: null });
    await orderDone(db);
    expect(counts().posts).toBe(1);
    const sent = db.dealsForRun(RUN)[0]!;
    expect(sent).toMatchObject({ decision_time: now, virtual_fill_time: null, paper_open_price: 1.1201 });
    // The paper position fills seconds later, on the first quote stamped after the order's due time.
    candidate.pendingOpen = null; candidate.side = LONG;
    candidate.entry = { size: 500, price: 1.1203, time: now + 8_500, stopLoss: null, takeProfit: null };
    mirror.onRunEvent({ type: 'open', runId: RUN, side: LONG, size: 500, price: 1.1203, time: now + 8_500, decisionTime: now, stopLoss: null, takeProfit: null });
    await settled(mirror);
    expect(counts().posts).toBe(1);
    expect(db.dealsForRun(RUN)).toHaveLength(1);
    expect(db.dealsForRun(RUN)[0]).toMatchObject({ virtual_fill_time: now + 8_500, paper_open_price: 1.1203 });
  } finally { mirror.stop(); db.db.close(); }
});

test('a decided order the paper run no longer holds is never sent', async () => {
  const now = Date.now();
  const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: null, entry: null, pendingOpen: null };
  const { db, mirror, counts } = fixture([candidate], { [RUN]: ACCOUNT });
  try {
    await mirror.start();
    await settled(mirror);
    mirror.onRunEvent({ type: 'order', kind: 'open', runId: RUN, time: now, side: LONG, size: 500, price: 1.12, stopLoss: null, takeProfit: null });
    await settled(mirror);
    expect(counts().posts).toBe(0);
    expect(db.dealsForRun(RUN)).toHaveLength(0);
  } finally { mirror.stop(); db.db.close(); }
});

test('a decided close reaches Capital at the decision, before the paper close fills', async () => {
  const now = Date.now();
  const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: LONG,
    entry: { size: 500, price: 1.12, time: now - 60_000, stopLoss: null, takeProfit: null } };
  const { db, mirror, counts } = fixture([candidate], { [RUN]: ACCOUNT });
  try {
    await mirror.start();
    await settled(mirror);
    db.insertDeal({ account: NAME, account_id: ACCOUNT, run_id: RUN, epic: EPIC, side: LONG, size: 100, paper_size: 500, deal_id: 'ours',
      status: DEAL_STATUS.OPEN, open_time: now - 60_000, open_price: 1.12, paper_open_price: 1.12, close_time: null, close_price: null,
      paper_close_price: null, pnl: null, note: null });
    mirror.onRunEvent({ type: 'order', kind: 'close', runId: RUN, time: now, side: LONG, reason: 'signal' });
    for (let i = 0; i < 100 && db.openDeals().length; i++) await Bun.sleep(10);
    expect(counts().deletes).toBe(1);
    expect(db.dealsForRun(RUN)[0]?.note).toBe('paper signal decided');
  } finally { mirror.stop(); db.db.close(); }
});

test('the minute sync keeps a decided demo deal while its paper order is still on its way', async () => {
  const now = Date.now();
  const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: null, entry: null, pendingOpen: { side: LONG, at: now } };
  const { db, mirror, counts } = fixture([candidate], { [RUN]: ACCOUNT });
  try {
    db.insertDeal({ account: NAME, account_id: ACCOUNT, run_id: RUN, epic: EPIC, side: LONG, size: 100, paper_size: 500, deal_id: 'ours',
      status: DEAL_STATUS.OPEN, open_time: now, open_price: 1.12, paper_open_price: 1.12, close_time: null, close_price: null,
      paper_close_price: null, pnl: null, note: null });
    db.updateDeal(db.dealsForRun(RUN)[0]!.id, { decision_time: now });
    await mirror.start(); // runs a cycle, including the paper sync
    await settled(mirror);
    (mirror as unknown as { syncWithPaper(): void }).syncWithPaper();
    await settled(mirror);
    expect(counts().deletes).toBe(0);
    expect(db.openDeals()).toHaveLength(1);
    // Without the pending order the run is flat and the deal is closed.
    candidate.pendingOpen = null;
    (mirror as unknown as { syncWithPaper(): void }).syncWithPaper();
    for (let i = 0; i < 100 && db.openDeals().length; i++) await Bun.sleep(10);
    expect(counts().deletes).toBe(1);
    await settled(mirror);
  } finally { mirror.stop(); db.db.close(); }
});

test('a paper fill whose decided deal was already closed opens a new demo deal', async () => {
  const now = Date.now();
  const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: LONG,
    entry: { size: 500, price: 1.12, time: now + 9_000, stopLoss: null, takeProfit: null } };
  const { db, mirror, counts } = fixture([candidate], { [RUN]: ACCOUNT });
  try {
    await mirror.start();
    await settled(mirror);
    db.insertDeal({ account: NAME, account_id: ACCOUNT, run_id: RUN, epic: EPIC, side: LONG, size: 100, paper_size: 500, deal_id: 'old',
      status: DEAL_STATUS.CLOSED, open_time: now, open_price: 1.12, paper_open_price: 1.12, close_time: now + 1000, close_price: 1.12,
      paper_close_price: null, pnl: 0, note: 'closed at broker (stop/TP or manual)' });
    db.updateDeal(db.dealsForRun(RUN)[0]!.id, { decision_time: now });
    mirror.onRunEvent({ type: 'open', runId: RUN, side: LONG, size: 500, price: 1.12, time: now + 9_000, decisionTime: now, stopLoss: null, takeProfit: null });
    await orderDone(db, 2);
    expect(counts().posts).toBe(1);
    expect(db.dealsForRun(RUN)).toHaveLength(2);
  } finally { mirror.stop(); db.db.close(); }
});

test('in a reversal the paper close of the old side leaves the new side\'s decided deal open', async () => {
  const now = Date.now();
  const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: LONG,
    entry: { size: 500, price: 1.12, time: now + 3_000, stopLoss: null, takeProfit: null } };
  const { db, mirror, counts } = fixture([candidate], { [RUN]: ACCOUNT });
  try {
    await mirror.start();
    await settled(mirror);
    // The long left at the decision (the old short was closed then too); the paper reversal fills 3 s later.
    db.insertDeal({ account: NAME, account_id: ACCOUNT, run_id: RUN, epic: EPIC, side: LONG, size: 100, paper_size: 500, deal_id: 'ours',
      status: DEAL_STATUS.OPEN, open_time: now, open_price: 1.12, paper_open_price: 1.12, close_time: null, close_price: null,
      paper_close_price: null, pnl: null, note: null });
    db.updateDeal(db.dealsForRun(RUN)[0]!.id, { decision_time: now });
    mirror.onRunEvent({ type: 'close', runId: RUN, trade: { side: 'short', size: 500, entryTime: now - 60_000, entryPrice: 1.121,
      exitTime: now + 3_000, exitPrice: 1.12, pnl: 0.5, funding: 0, exitReason: 'reverse', barsHeld: 1 } });
    mirror.onRunEvent({ type: 'open', runId: RUN, side: LONG, size: 500, price: 1.12, time: now + 3_000, decisionTime: now, stopLoss: null, takeProfit: null });
    await settled(mirror);
    expect(counts()).toEqual({ posts: 0, deletes: 0 });
    expect(db.openDeals()).toHaveLength(1);
    expect(db.dealsForRun(RUN)[0]).toMatchObject({ status: DEAL_STATUS.OPEN, virtual_fill_time: now + 3_000 });
  } finally { mirror.stop(); db.db.close(); }
});

test('a burst sends only orders and confirmations; reconciliation checks the new positions in one request and hands a mismatch to adoption', async () => {
  const now = Date.now(), RUN_B = 'demo:fixture-b:EURUSD:x1:hash', calls: string[] = [];
  const db = new ArenaDB(':memory:');
  db.setSetting(BROKER_SETTINGS.ENABLED, true);
  db.setSetting(BROKER_SETTINGS.RUN_ACCOUNTS, { [RUN]: ACCOUNT, [RUN_B]: ACCOUNT });
  db.setSetting(BROKER_SETTINGS.ACCOUNTS, { [ACCOUNT]: { name: NAME, allocation: 100000, hedging: true, leverage: 1, killed: false } });
  const candidates: MirrorCandidate[] = [RUN, RUN_B].map(runId => ({ runId, epic: EPIC, tier: 1, score: 0, side: null, entry: null, pendingOpen: { side: LONG, at: now } }));
  const created = new Date(now).toISOString().replace('Z', '');
  // Capital's book after the burst: deal1 is run A's; "deal2" (named by run B's confirmation) is another SELL;
  // run B's own BUY is deal3. Before the burst the account held only the older SELL.
  let positions: unknown[] = [{ position: { dealId: 'deal2', direction: 'SELL', size: 100, createdDateUTC: created }, market: { epic: EPIC } }];
  let n = 0;
  const client = {
    logins: 1, selectAccount: async () => {}, historyTransactions: async () => ({ transactions: [], complete: true }),
    get: async (path: string) => {
      if (path === '/api/v1/accounts') return { accounts: [{ accountId: ACCOUNT, accountName: NAME, balance: { balance: 100000, deposit: 100000, profitLoss: 0 } }] };
      if (path === '/api/v1/accounts/preferences') return { hedgingMode: true, leverages: {} };
      if (path.startsWith('/api/v1/confirms/')) {
        calls.push(`confirm ${path.slice(17)}`);
        return { dealStatus: 'ACCEPTED', epic: EPIC, direction: 'BUY', size: 100, dealId: `deal${path.slice(-1)}`, level: 1.12 };
      }
      if (path === '/api/v1/positions') { calls.push('positions'); return { positions }; }
      calls.push(`get ${path}`);
      return {};
    },
    post: async (_path: string, _body: unknown, hooks?: { sent?: () => void; accepted?: () => void }) => {
      hooks?.sent?.();
      calls.push(`post ${++n}`);
      hooks?.accepted?.();
      return { dealReference: `ref${n}` };
    },
  } as unknown as CapitalClient;
  const mirror = new BrokerMirror(client, db, { prefix: 'Arena', accountTiers: { [NAME]: 1 } });
  mirror.setCandidateSource(() => candidates);
  const internal = mirror as unknown as { accounts: Map<string, { lastReconcileAt: number }>; cycle(): Promise<void> };
  try {
    await mirror.start();
    await settled(mirror);
    calls.length = 0;
    for (const runId of [RUN, RUN_B])
      mirror.onRunEvent({ type: 'order', kind: 'open', runId, time: now, side: LONG, size: 500, price: 1.12, stopLoss: null, takeProfit: null });
    for (let i = 0; i < 300 && calls.filter(c => c.startsWith('confirm')).length < 2; i++) await Bun.sleep(10);
    await settled(mirror);
    expect(calls).toEqual(['post 1', 'confirm ref1', 'post 2', 'confirm ref2']);
    expect(db.dealsForRun(RUN_B)[0]).toMatchObject({ deal_id: 'deal2' });
    positions = [
      { position: { dealId: 'deal1', direction: 'BUY', size: 100, createdDateUTC: created }, market: { epic: EPIC } },
      ...positions,
      { position: { dealId: 'deal3', direction: 'BUY', size: 100, level: 1.121, createdDateUTC: created }, market: { epic: EPIC } },
    ];
    internal.accounts.get(ACCOUNT)!.lastReconcileAt = 0;
    await internal.cycle();
    await settled(mirror);
    expect(calls.filter(c => c === 'positions' || c.startsWith('get /api/v1/positions/'))).toEqual(['positions']);
    expect(db.dealsForRun(RUN)[0]).toMatchObject({ deal_id: 'deal1', open_price: 1.12, note: null });
    // Run B's deal was not its order's position: unconfirmed, then adopted as the BUY it really opened.
    expect(db.dealsForRun(RUN_B)[0]).toMatchObject({ deal_id: 'deal3', open_price: 1.121, confirmed_time: null, note: 'unconfirmed: confirmed position does not match the request' });
  } finally { mirror.stop(); db.db.close(); }
});

test('a decided order sent after its paper fill is that fill\'s deal; the fill does not try a second open', async () => {
  const now = Date.now();
  const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: LONG,
    entry: { size: 500, price: 1.1203, time: now + 2_500, stopLoss: null, takeProfit: null } };
  const { db, mirror, counts } = fixture([candidate], { [RUN]: ACCOUNT });
  try {
    await mirror.start();
    await settled(mirror);
    // The account's queue held the decided order until after the paper fill; both reach the queue in that order.
    mirror.onRunEvent({ type: 'order', kind: 'open', runId: RUN, time: now, side: LONG, size: 500, price: 1.1201, stopLoss: null, takeProfit: null });
    mirror.onRunEvent({ type: 'open', runId: RUN, side: LONG, size: 500, price: 1.1203, time: now + 2_500, decisionTime: now, stopLoss: null, takeProfit: null });
    await orderDone(db);
    await settled(mirror);
    expect(counts().posts).toBe(1);
    expect(db.dealsForRun(RUN)).toHaveLength(1);
    expect(db.dealsForRun(RUN)[0]).toMatchObject({ decision_time: now, virtual_fill_time: now + 2_500 });
    expect(db.events(50).filter(e => e.message.includes('previous deal is still open'))).toHaveLength(0);
  } finally { mirror.stop(); db.db.close(); }
});

/** The newest deal's order job has finished: confirmed, or left unconfirmed (the fixture has no position lookup). */
async function orderDone(db: ArenaDB, deals = 1): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const all = db.dealsForRun(RUN), d = all.at(-1);
    if (all.length >= deals && d && (d.deal_id || d.note || d.status !== DEAL_STATUS.OPEN)) break;
    await Bun.sleep(10);
  }
  await Bun.sleep(30);
}

test('with a session per account, accounts work in parallel and an order goes before that account\'s reconciliation', async () => {
  const OTHER = 'arena-two', OTHER_NAME = 'Arena 02', RUN2 = 'demo:fixture:EURUSD:x2:hash';
  const db = new ArenaDB(':memory:');
  db.setSetting(BROKER_SETTINGS.ENABLED, true);
  db.setSetting(BROKER_SETTINGS.RUN_ACCOUNTS, { [RUN]: ACCOUNT, [RUN2]: OTHER });
  db.setSetting(BROKER_SETTINGS.ACCOUNTS, { [ACCOUNT]: { name: NAME, allocation: 100000, hedging: true, leverage: 1, killed: false },
    [OTHER]: { name: OTHER_NAME, allocation: 100000, hedging: true, leverage: 2, killed: false } });
  const log: string[] = [];
  const selected: string[] = [];
  let blockedReconcile = true;
  const session = (label: string) => {
    let account = '';
    return {
      logins: 1, historyTransactions: async () => ({ transactions: [], complete: true }),
      selectAccount: async (id: string) => { account = id; selected.push(`${label}:${id}`); },
      get: async (path: string) => {
        if (path === '/api/v1/accounts') return { accounts: [
          { accountId: ACCOUNT, accountName: NAME, balance: { balance: 100000, deposit: 100000, profitLoss: 0 } },
          { accountId: OTHER, accountName: OTHER_NAME, balance: { balance: 100000, deposit: 100000, profitLoss: 0 } }] };
        if (path === '/api/v1/accounts/preferences') return { hedgingMode: true, leverages: {} };
        if (path === '/api/v1/positions') {
          // Account 1's reconciliation hangs until released; account 2 must not wait for it.
          while (account === ACCOUNT && blockedReconcile) await Bun.sleep(5);
          return { positions: [] };
        }
        if (path.startsWith('/api/v1/confirms/')) return { dealStatus: 'REJECTED', epic: EPIC, direction: 'BUY', size: 100, reason: 'fixture' };
        return {};
      },
      post: async (_p: string, _b: unknown, hooks?: { sent?: () => void }) => { hooks?.sent?.(); log.push(`order on ${account}`); return { dealReference: 'r' }; },
    } as unknown as CapitalClient;
  };
  const sessions = new Map<string, CapitalClient>();
  const candidates: MirrorCandidate[] = [
    { runId: RUN, epic: EPIC, tier: 1, score: 0, side: null, entry: null, pendingOpen: { side: LONG, at: Date.now() } },
    { runId: RUN2, epic: EPIC, tier: 2, score: 0, side: null, entry: null, pendingOpen: { side: LONG, at: Date.now() } },
  ];
  const mirror = new BrokerMirror(session('control'), db, { prefix: 'Arena', accountTiers: { [NAME]: 1, [OTHER_NAME]: 2 },
    sessionFor: id => sessions.get(id) ?? sessions.set(id, session(id)).get(id)! });
  mirror.setCandidateSource(() => candidates);
  try {
    void mirror.start();
    for (let i = 0; i < 100 && selected.length < 2; i++) await Bun.sleep(10);
    const at = candidates[1]!.pendingOpen!.at;
    mirror.onRunEvent({ type: 'order', kind: 'open', runId: RUN2, time: at, side: LONG, size: 500, price: 1.12, stopLoss: null, takeProfit: null });
    for (let i = 0; i < 100 && !log.length; i++) await Bun.sleep(10);
    expect(log).toEqual([`order on ${OTHER}`]); // account 1 is still stuck in its reconciliation
    blockedReconcile = false;
    for (let i = 0; i < 100 && mirror.status().queued; i++) await Bun.sleep(10);
    await Bun.sleep(30);
    expect(selected.sort()).toEqual([`${ACCOUNT}:${ACCOUNT}`, `${OTHER}:${OTHER}`]); // each session chose its account once
  } finally { mirror.stop(); db.db.close(); }
});

test('an order Capital refuses without a reason goes out once more a second later; a reason or a second refusal waits for the retry cycle', async () => {
  // Capital's activity shows these as REJECTED working orders from SYSTEM, without a reason (2026-11-11: 3 of ~170 orders).
  const refused = { dealStatus: 'REJECTED', epic: EPIC, direction: 'BUY', size: 100 };
  for (const [confirmations, posts, statuses] of [
    [[refused], 2, [DEAL_STATUS.FAILED, DEAL_STATUS.OPEN]],
    [[refused, refused], 2, [DEAL_STATUS.FAILED, DEAL_STATUS.FAILED]],
    [[{ ...refused, reason: 'RISK_CHECK' }], 1, [DEAL_STATUS.FAILED]],
  ] as const) {
    const now = Date.now();
    const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: null, entry: null, pendingOpen: { side: LONG, at: now } };
    const { db, mirror, counts } = fixture([candidate], { [RUN]: ACCOUNT }, 0, [...confirmations]);
    try {
      await mirror.start();
      await settled(mirror);
      mirror.onRunEvent({ type: 'order', kind: 'open', runId: RUN, time: now, side: LONG, size: 500, price: 1.1201, stopLoss: null, takeProfit: null });
      await orderDone(db);
      await Bun.sleep(1_300);
      await orderDone(db, statuses.length);
      expect(counts().posts).toBe(posts);
      expect(db.dealsForRun(RUN).map(d => d.status)).toEqual([...statuses]);
      if (posts === 2 && statuses[1] === DEAL_STATUS.OPEN) expect(db.dealsForRun(RUN)[1]).toMatchObject({ deal_id: 'ours', decision_time: now });
    } finally { mirror.stop(); db.db.close(); }
  }
});

test('a close that finds the deal gone is the broker\'s, unless an earlier close of it went out unconfirmed', async () => {
  const now = Date.now();
  const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: LONG,
    entry: { size: 500, price: 1.12, time: now - 60_000, stopLoss: null, takeProfit: null } };
  const gone = () => new CapitalApiError(404, '{"errorCode":"error.not-found.dealId"}', '/api/v1/positions/ours');
  const other = { dealStatus: 'ACCEPTED', epic: 'AUDUSD', direction: 'SELL', size: 100, dealId: 'theirs', level: 0.65 };
  const { db, mirror, counts } = fixture([candidate], { [RUN]: ACCOUNT }, 0, [other], [null, gone(), gone()]);
  const open = () => db.insertDeal({ account: NAME, account_id: ACCOUNT, run_id: RUN, epic: EPIC, side: LONG, size: 100, paper_size: 500,
    deal_id: 'ours', status: DEAL_STATUS.OPEN, open_time: now - 60_000, open_price: 1.12, paper_open_price: 1.12, close_time: null,
    close_price: null, paper_close_price: null, pnl: null, note: null });
  const close = () => mirror.onRunEvent({ type: 'order', kind: 'close', runId: RUN, time: Date.now(), side: LONG, reason: 'stop_loss' });
  try {
    await mirror.start();
    await settled(mirror);
    open();
    close(); // its confirmation names another deal: the deal stays open, marked
    for (let i = 0; i < 100 && counts().deletes < 1; i++) await Bun.sleep(10);
    await settled(mirror);
    expect(db.openDeals()[0]?.note).toBe(NOTE_CLOSE_UNCONFIRMED);
    close(); // not found: our first close may have done it
    for (let i = 0; i < 100 && db.openDeals().length; i++) await Bun.sleep(10);
    expect(db.dealsForRun(RUN)[0]?.note).toBe('paper stop_loss decided; not found after an unconfirmed close');
    open();
    close(); // not found at the first attempt: Capital's own stop closed it
    for (let i = 0; i < 100 && db.openDeals().length; i++) await Bun.sleep(10);
    expect(db.dealsForRun(RUN).map(d => d.note)).toContain('paper stop_loss decided; already closed at broker');
    expect(counts().deletes).toBe(3);
  } finally { mirror.stop(); db.db.close(); }
});

test('a mismatched close confirmation is described field by field', () => {
  const deal = { epic: 'GBPUSD', direction: 'SELL', size: 5300, dealId: 'd1' };
  expect(
    confirmationMismatch(
      { dealStatus: 'ACCEPTED', epic: 'GBPUSD', direction: 'SELL', size: 2000, dealId: 'd2', affectedDeals: [{ dealId: 'd3', status: 'FULLY_CLOSED' }], level: 1.31 },
      deal,
    ),
  ).toBe('size 2000 ≠ 5300, deal ids [d2, d3:FULLY_CLOSED] ≠ d1, level 1.31');
  expect(confirmationMismatch({ dealStatus: 'ACCEPTED', epic: 'GBPUSD', direction: 'SELL', size: 5300, dealId: 'd1' }, deal)).toBe('no field differs');
});

test('Capital\'s activity names the order that closed a deal: the latest accepted change in the closing direction', () => {
  // As Capital returned it for Arena 08's NATURALGAS long, 2026-12-01: the open (USER BUY), then its target (TP SELL).
  const activities = [
    { dateUTC: '2026-12-01T12:22:54.458', source: 'TP', type: 'POSITION', status: 'ACCEPTED', details: { direction: 'SELL', level: 3.333, profitLevel: 3.33225 } },
    { dateUTC: '2026-12-01T12:22:54.458', source: 'TP', type: 'WORKING_ORDER', status: 'EXECUTED', details: { direction: 'SELL', level: 3.33225 } },
    { dateUTC: '2026-12-01T06:00:02.444', source: 'USER', type: 'POSITION', status: 'ACCEPTED', details: { direction: 'BUY', level: 3.287 } },
  ];
  expect(brokerCloseActivity(activities, 'long')).toEqual({ source: CLOSE_SOURCE.TARGET, level: 3.333, time: Date.parse('2026-12-01T12:22:54.458Z') });
  expect(brokerCloseActivity(activities, 'short')).toEqual({ source: CLOSE_SOURCE.USER, level: 3.287, time: Date.parse('2026-12-01T06:00:02.444Z') });
  expect(brokerCloseActivity(activities.slice(2), 'long')).toBeNull();
  expect(brokerCloseActivity(undefined, 'long')).toBeNull();
});

test('reconcile books a deal gone at Capital with the closing order\'s level and time; only an unexpected closer warns', async () => {
  const now = Date.now();
  const closedAt = now - 20_000;
  const cases = [
    { source: 'TP', note: null, level: 'info', dealNote: "closed at broker (Capital's target)" },
    { source: 'CLOSE_OUT', note: null, level: 'warn', dealNote: "closed at broker (Capital's margin close-out)" },
    { source: 'USER', note: NOTE_CLOSE_UNCONFIRMED, level: 'info', dealNote: `${NOTE_CLOSE_UNCONFIRMED}; it went through` },
    { source: null, note: null, level: 'warn', dealNote: "closed at broker (not in Capital's activity)" },
  ];
  for (const c of cases) {
    const db = new ArenaDB(':memory:');
    db.setSetting(BROKER_SETTINGS.ENABLED, true);
    db.setSetting(BROKER_SETTINGS.RUN_ACCOUNTS, { [RUN]: ACCOUNT });
    db.setSetting(BROKER_SETTINGS.ACCOUNTS, { [ACCOUNT]: { name: NAME, allocation: 100000, hedging: true, leverage: 1, killed: false } });
    const asked: string[] = [];
    const client = {
      historyTransactions: async () => ({ transactions: [], complete: true }), logins: 1, selectAccount: async () => {},
      get: async (path: string) => {
        if (path === '/api/v1/accounts') return { accounts: [{ accountId: ACCOUNT, accountName: NAME, balance: { balance: 100000, deposit: 100000, profitLoss: 0 } }] };
        if (path === '/api/v1/accounts/preferences') return { hedgingMode: true, leverages: {} };
        if (path.startsWith('/api/v1/history/activity')) {
          asked.push(path);
          return { activities: c.source === null ? [] : [{ dateUTC: new Date(closedAt).toISOString().slice(0, 23), source: c.source, type: 'POSITION', status: 'ACCEPTED', details: { direction: 'SELL', level: 1.1234 } }] };
        }
        return { positions: [] };
      },
    } as unknown as CapitalClient;
    const candidate: MirrorCandidate = { runId: RUN, epic: EPIC, tier: 1, score: 0, side: LONG,
      entry: { size: 500, price: 1.12, time: now - 120_000, stopLoss: 1.1, takeProfit: 1.1234 } };
    db.insertDeal({ account: NAME, account_id: ACCOUNT, run_id: RUN, epic: EPIC, side: LONG, size: 100, paper_size: 500,
      deal_id: 'ours', status: DEAL_STATUS.OPEN, open_time: now - 120_000, open_price: 1.12, paper_open_price: 1.12, close_time: null,
      close_price: null, paper_close_price: null, pnl: null, note: c.note });
    const mirror = new BrokerMirror(client, db, { prefix: 'Arena', accountTiers: { [NAME]: 1 } });
    mirror.setCandidateSource(() => [candidate]);
    try {
      await mirror.start();
      for (let i = 0; i < 200 && db.openDeals().length; i++) await Bun.sleep(10);
      const deal = db.dealsForRun(RUN)[0]!;
      expect(asked[0]).toContain('dealId=ours');
      expect(deal).toMatchObject({ status: DEAL_STATUS.CLOSED, note: c.dealNote, close_price: c.source === null ? null : 1.1234 });
      if (c.source !== null) expect(deal.close_time).toBe(closedAt);
      const event = db.events(50).find(e => /closed at the broker|went through/.test(e.message))!;
      expect(event.level).toBe(c.level);
    } finally { mirror.stop(); db.db.close(); }
  }
});
