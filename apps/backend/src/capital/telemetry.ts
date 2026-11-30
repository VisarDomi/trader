/** Bounded, payload-only telemetry. No credentials, bodies, account IDs or deal IDs are retained. */
const WINDOW = 2048;
const TIMEOUT_MS = 30_000;
type Sample = { ms: number; status: number; route: string };
const samples: Sample[] = [];
let sampleCursor = 0;
/**
 * "METHOD /path" with the query dropped and every segment holding a digit (deal ids, references, epics) as ":id",
 * so failures can be told apart without retaining identifiers.
 */
export function route(method: string | undefined, url: string): string {
  const path = new URL(url).pathname.split('/').map(s => (/\d/.test(s) && !/^v\d+$/.test(s) ? ':id' : s)).join('/');
  return `${method ?? 'GET'} ${path}`;
}
let requests = 0,
  sentBytes = 0,
  receivedBytes = 0,
  paceMs = 0,
  streamBytes = 0;
export function recordPace(ms: number): void {
  paceMs += ms;
}
export function recordStream(bytes: number): void {
  streamBytes += bytes;
}
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]! * 100) / 100;
}
export async function measuredFetch(url: string, init: RequestInit): Promise<Response> {
  const started = performance.now();
  requests++;
  if (typeof init.body === 'string') sentBytes += Buffer.byteLength(init.body);
  else if (init.body != null) sentBytes += Buffer.byteLength(String(init.body));
  let status = 0;
  try {
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = response.status;
    const body = await response.text();
    receivedBytes += Buffer.byteLength(body);
    return new Response(body || null, {
      status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } finally {
    const entry: Sample = { ms: performance.now() - started, status, route: route(init.method, url) };
    if (samples.length < WINDOW) samples.push(entry);
    else samples[sampleCursor++ % WINDOW] = entry;
  }
}
export function networkStats() {
  return {
    requests,
    sentPayloadBytes: sentBytes,
    receivedPayloadBytes: receivedBytes,
    streamPayloadBytes: streamBytes,
    paceWaitMs: Math.round(paceMs),
    sampleSize: samples.length,
    requestP50Ms: percentile(
      samples.map(s => s.ms),
      0.5,
    ),
    requestP95Ms: percentile(
      samples.map(s => s.ms),
      0.95,
    ),
    errorsInWindow: samples.filter(s => s.status === 0 || s.status >= 400).length,
    /** Failed requests in the window by "route status" (status 0: no response), most frequent first. */
    errorsByRoute: Object.fromEntries(
      [...Map.groupBy(samples.filter(s => s.status === 0 || s.status >= 400), s => `${s.route} ${s.status}`)]
        .map(([k, v]) => [k, v.length] as const).sort((a, b) => b[1] - a[1])),
  };
}
