/**
 * Server-side client for the arena API on loopback (127.0.0.1:4120).
 */
import { env } from '$env/dynamic/private';
import type {
	PortfolioView,
	AgentBundle,
	AgentDetail,
	AgentListItem,
	ArenaEvent,
	ArenaStatus,
	BrokerStatus,
	Deal,
	LeaderboardRow,
	RunDetail,
	RunKind,
	GraveyardEntry,
	EvidenceOverview,
	BacktestPeriods,
} from '@trader/shared';

const DEFAULT_ARENA_URL = 'http://127.0.0.1:4120';

function base(): string {
	return env.ARENA_URL ?? env.BACKEND_URL ?? DEFAULT_ARENA_URL;
}

export class ArenaUnavailable extends Error {}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
	let res: Response;
	try {
		res = await fetch(`${base()}${path}`, { ...init, signal: AbortSignal.timeout(15_000) });
	} catch (error) {
		const timedOut=error instanceof Error&&(error.name==='TimeoutError'||error.name==='AbortError');
		throw new ArenaUnavailable(timedOut?'The arena request timed out.':'The arena is temporarily unavailable.');
	}
	const text = await res.text();
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw new Error(`Arena returned non-JSON (${res.status})`);
	}
	if (!res.ok) throw new Error((body as { error?: string }).error ?? `Arena error ${res.status}`);
	return body as T;
}

export const arena = {
	health: () => call<{ ok: boolean; ready: boolean; streamConnected: boolean; time: number }>('/api/health'),
	evidence: () => call<EvidenceOverview>('/api/evidence'),
	execution: () => call<any>('/api/execution'),
	scenarios: () => call<{ name: string; count: number }[]>('/api/scenarios'),
	status: () => call<ArenaStatus>('/api/status'),
	events: (limit = 200) => call<ArenaEvent[]>(`/api/events?limit=${limit}`),
	leaderboard: (kind: RunKind, retired = false, stage = '', scenario = '', agents: readonly string[] = []) => call<LeaderboardRow[]>(`/api/leaderboard?kind=${kind}${retired ? '&retired=1' : ''}${stage ? `&stage=${stage}` : ''}${scenario ? `&scenario=${encodeURIComponent(scenario)}` : ''}${agents.length ? `&agents=${encodeURIComponent(agents.join(','))}` : ''}`),
	agents: (runs: 'standard' | 'none' | 'all' = 'standard') =>
		call<AgentListItem[]>(runs === 'standard' ? '/api/agents' : `/api/agents?runs=${runs}`),
	graveyard: () => call<GraveyardEntry[]>('/api/graveyard'),
	agent: (id: string, opts?: { source?: boolean; shadows?: boolean }) => {
		const qs = new URLSearchParams();
		if (opts?.source === false) qs.set('source', '0');
		if (opts?.shadows === false) qs.set('shadows', '0');
		const suffix = qs.size ? `?${qs}` : '';
		return call<AgentDetail>(`/api/agents/${id.split('/').map(encodeURIComponent).join('/')}${suffix}`);
	},
	agentBundle: (id: string, trades = 80) =>
		call<AgentBundle>(`/api/agent-bundle/${id.split('/').map(encodeURIComponent).join('/')}?trades=${trades}`),
	run: (id: string, trades = 2000) => call<RunDetail>(`/api/runs/${encodeURIComponent(id)}?trades=${trades}`),
	/** Every period of `days` in a backtest: the chart behind a record's frequency. */
	periods: (backtestId: string, days: number) => call<BacktestPeriods>(`/api/runs/${encodeURIComponent(backtestId)}/periods?days=${days}`),
	portfolios: () => call<PortfolioView[]>('/api/portfolios'),
	broker: (deals?: number) =>
		call<{ status: BrokerStatus | null; deals: Deal[] }>(deals === undefined ? '/api/broker' : `/api/broker?deals=${deals}`),
	twins: (days: number, sinceEngine = false) => call<any>(`/api/twins?days=${days}${sinceEngine ? '&since=engine' : ''}`),
	setMirror: (enabled: boolean) => post<BrokerStatus>('/api/broker/mirror', { enabled }),
	setExcluded: (runId: string, excluded: boolean) => post<BrokerStatus>('/api/broker/exclude', { runId, excluded }),
	setStage: (runId: string, target: 'backtest' | 'virtual' | 'demo' | 'real', confirmed = false) =>
		post<{ ok: boolean; runId: string; target: string; broker: BrokerStatus | null }>('/api/stage', { runId, target, confirmed }),
};

function post<T>(path: string, body: unknown): Promise<T> {
	return call<T>(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.ARENA_TOKEN ?? ''}` },
		body: JSON.stringify(body),
	});
}
