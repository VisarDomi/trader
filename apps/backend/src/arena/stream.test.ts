import {expect,test} from 'bun:test';
import {QuoteStream,type LiveQuote} from './stream.ts';
import {TICK_SOURCE} from '../engine/ticks.ts';
import type {CapitalClient} from '../capital/client.ts';
test('an invalid future/stale quote cannot poison the stream watermark or block subsequent fresh prices',()=>{
 const quotes:LiveQuote[]=[],t=Date.now();const stream=new QuoteStream({} as CapitalClient,['US500'],q=>quotes.push(q),()=>{});
 const send=(offset:number)=> (stream as any).handleQuote({epic:'US500',bid:100,ask:101,time:t+offset,receivedAt:t,source:TICK_SOURCE.LIVE});
 send(3600000);send(-60000);send(0);send(-1);send(0);
 expect(quotes).toHaveLength(2);expect(stream.lastQuote.get('US500')!.time).toBe(t);
});

test('sockets without a quote during Capital maintenance reuse the session and log once, then once on recovery', async () => {
  class FakeSocket {
    static OPEN = 1;
    static all: FakeSocket[] = [];
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number }) => void) | null = null;
    onerror: (() => void) | null = null;
    sent: string[] = [];
    constructor() {
      FakeSocket.all.push(this);
    }
    send(s: string) {
      this.sent.push(s);
    }
    close() {}
  }
  const real = globalThis.WebSocket;
  (globalThis as any).WebSocket = FakeSocket;
  try {
    let sessions = 0;
    const client = { ensureSession: async () => void sessions++, tokens: () => ({ cst: 'c', securityToken: 's' }) } as unknown as CapitalClient;
    const logs: string[] = [];
    const stream = new QuoteStream(client, ['US500'], () => {}, (level, msg) => logs.push(`${level}: ${msg}`));
    (stream as any).scheduleReconnect = () => {};
    const subscribed = { data: JSON.stringify({ destination: 'marketData.subscribe', status: 'OK' }) };
    // Silent, or only the subscription confirmed: both are maintenance sockets (the real service on 2026-11-30 22:00).
    for (let i = 0; i < 3; i++) {
      await (stream as any).connect();
      const ws = FakeSocket.all.at(-1)!;
      ws.onopen!();
      if (i > 0) ws.onmessage!(subscribed);
      ws.onclose!({ code: 1006 });
    }
    await (stream as any).connect();
    const ws = FakeSocket.all.at(-1)!;
    ws.onopen!();
    ws.onmessage!(subscribed);
    const now = Date.now();
    ws.onmessage!({ data: JSON.stringify({ destination: 'quote', payload: { epic: 'US500', bid: 100, ofr: 101, timestamp: now } }) });
    ws.onclose!({ code: 1006 });
    expect(sessions).toBe(4);
    expect(logs).toEqual([
      'info: stream connected, subscribed to 1 instruments',
      'warn: stream closed (code 1006) before its first quote; reconnecting, and counting further silent sockets',
      expect.stringMatching(/^info: stream receiving again, subscribed to 1 instruments, after 3 sockets closed without a quote over 0 min$/),
      'warn: stream closed (code 1006); reconnecting',
    ]);
  } finally {
    globalThis.WebSocket = real;
  }
});
