import { recordStream } from '../capital/telemetry.ts';
/**
 * Live quotes from the Capital.com streaming API for every instrument on one
 * WebSocket. Quotes drive tick-precision stops and fill prices; 1-minute
 * candles come from the REST API instead (same source as the backtest history).
 *
 * Reconnects with back-off, and a watchdog forces a reconnect when quotes stop
 * arriving. A reconnect reuses the session while it is fresh: during Capital's
 * maintenance (Saturdays 06:00–08:00 UTC, daily around 22:00 UTC) the server
 * accepts the socket, sends nothing and drops it after 60 s, and logging in
 * again each time spent about 120 logins of the shared login every Saturday.
 * Silent sockets are counted rather than logged one by one; the reconnect
 * after one stays quick, so quotes resume within seconds of the window's end.
 */
import type { CapitalClient } from '../capital/client.ts';
import { STREAM_URL } from '../capital/client.ts';
import { TICK_SOURCE, type Tick } from '../engine/ticks.ts';
import type { TickJournal } from './tick-journal.ts';
import {QUOTE_MAX_AGE_MS} from '../engine/venue.ts';

const DEST_SUBSCRIBE = 'marketData.subscribe';
const DEST_QUOTE = 'quote';
const DEST_PING = 'ping';
const PING_INTERVAL_MS = 4 * 60_000;
const WATCHDOG_INTERVAL_MS = 30_000;
/** Crypto quotes around the clock, so silence this long means the socket is dead. */
const STALE_AFTER_MS = 150_000;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];

export interface LiveQuote extends Tick {
  epic: string;
}

export class QuoteStream {
  private ws: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private lastMessageAt = 0;
  private correlation = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Sockets in a row that closed before their first quote, and when the first of them opened. In Capital's
   * maintenance a socket gets its subscription confirmed or nothing at all, then no quote, and is dropped after 60 s.
   */
  private silentCloses = 0;
  private silentSince = 0;
  private gotQuote = false;
  readonly lastQuote = new Map<string, LiveQuote>();
  connectedSince = 0;
  reconnects = 0;

  constructor(
    private readonly client: CapitalClient,
    private readonly epics: string[],
    private readonly onQuote: (q: LiveQuote) => void,
    private readonly log: (level: 'info' | 'warn' | 'error', msg: string) => void,
    private readonly journal?: TickJournal | null,
  ) {}

  start(): void {
    this.stopped = false;
    void this.connect();
    this.watchdogTimer = setInterval(() => this.watchdog(), WATCHDOG_INTERVAL_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.teardown();
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.client.ensureSession();
    } catch (err) {
      this.log('error', `stream login failed: ${err instanceof Error ? err.message : err}`);
      return this.scheduleReconnect();
    }
    const { cst, securityToken } = this.client.tokens();
    if (this.stopped) return;
    const ws = new WebSocket(STREAM_URL);
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.gotQuote = false;
      this.connectedSince = Date.now();
      this.lastMessageAt = Date.now();
      this.journal?.connected(this.epics, this.connectedSince);
      ws.send(JSON.stringify({ destination: DEST_SUBSCRIBE, correlationId: String(++this.correlation), cst, securityToken, payload: { epics: this.epics } }));
      this.pingTimer = setInterval(() => {
        const t = this.client.tokens();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ destination: DEST_PING, correlationId: String(++this.correlation), cst: t.cst, securityToken: t.securityToken }));
        }
      }, PING_INTERVAL_MS);
      if (this.silentCloses === 0) this.log('info', `stream connected, subscribed to ${this.epics.length} instruments`);
    };
    ws.onmessage = event => {
      if (this.ws !== ws || this.stopped) return;
      const receivedAt = Date.now();
      this.lastMessageAt = receivedAt;
      const raw = typeof event.data === 'string' ? event.data : String(event.data);
      recordStream(Buffer.byteLength(raw));
      let msg: { destination?: string; status?: string; payload?: Record<string, unknown> };
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.destination === DEST_QUOTE && msg.payload) {
        const p = msg.payload as { epic: string; bid: number; ofr: number; timestamp?: number };
        if (!this.epics.includes(p.epic) || !Number.isFinite(p.bid) || !Number.isFinite(p.ofr) || p.bid <= 0 || p.ofr < p.bid) { this.journal?.invalid();return; }
        const timestampFallback = !Number.isSafeInteger(p.timestamp) || p.timestamp! <= 0;
        const time = timestampFallback ? receivedAt : p.timestamp!;
        if (!this.gotQuote) this.firstQuote(receivedAt);
        const q: LiveQuote = {epic:p.epic,bid:p.bid,ask:p.ofr,time,receivedAt,source:TICK_SOURCE.LIVE};
        // Record before trading filters: late quotes, duplicates and equal timestamps are evidence too.
        if(this.journal) {q.sequence=this.journal.record({...q,timestampFallback});q.journalId=this.journal.journalId;}
        this.handleQuote(q);
      } else if (msg.destination === DEST_SUBSCRIBE && msg.status !== 'OK') {
        this.log('error', `subscribe failed: ${JSON.stringify(msg).slice(0, 300)}`);
      }
    };
    ws.onclose = event => {
      if(this.ws!==ws)return;
      this.clearPing();
      this.journal?.disconnected(`socket closed (${event.code})`);
      if (this.ws === ws) this.ws = null;
      if (!this.stopped) {
        if (this.gotQuote) this.log('warn', `stream closed (code ${event.code}); reconnecting`);
        else {
          if (this.silentCloses++ === 0) {
            this.silentSince = this.connectedSince;
            this.log('warn', `stream closed (code ${event.code}) before its first quote; reconnecting, and counting further silent sockets`);
          }
        }
        this.scheduleReconnect();
      }
    };
    ws.onerror = () => {
      // onclose follows and handles the reconnect.
    };
  }

  private firstQuote(now: number): void {
    this.gotQuote = true;
    if (this.silentCloses > 0) {
      this.log('info', `stream receiving again, subscribed to ${this.epics.length} instruments, after ${this.silentCloses} sockets closed without a quote over ${Math.round((now - this.silentSince) / 60_000)} min`);
    }
    this.silentCloses = 0;
  }

  private handleQuote(q: LiveQuote): void {
    if(q.time>q.receivedAt+1000 || q.receivedAt-q.time>QUOTE_MAX_AGE_MS)return;
    if ((this.lastQuote.get(q.epic)?.time ?? 0) > q.time) return;
    this.lastQuote.set(q.epic, q);
    this.onQuote(q);
  }

  private watchdog(): void {
    if (this.stopped || !this.ws) return;
    if (Date.now() - this.lastMessageAt > STALE_AFTER_MS) {
      this.log('warn', `no stream messages for ${Math.round((Date.now() - this.lastMessageAt) / 1000)}s; forcing reconnect`);
      this.teardown();
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]!;
    this.attempt++;
    this.reconnects++;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {this.reconnectTimer=null;void this.connect();}, delay);
  }

  private clearPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private teardown(): void {
    this.clearPing();
    this.journal?.disconnected(this.stopped ? 'stream stopped' : 'watchdog reconnect');
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // already closed
      }
    }
  }
}
