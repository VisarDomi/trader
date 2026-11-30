import { arena } from '$lib/server/arena';

export async function load() {
	try {
		const health = await arena.health();
		return {
			arena: {
				up: true,
				streamConnected: health.streamConnected,
			},
		};
	} catch {
		return { arena: { up: false, streamConnected: false } };
	}
}
