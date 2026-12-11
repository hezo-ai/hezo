import { afterEach, describe, expect, it, vi } from 'vitest';
import { type FlowStep, PolledFlows, SETTLED_RETENTION_MS } from '../src/lib/polled-flows';

/**
 * The registry every browser-polled sign-in and connect flow lives in. Each case
 * is one of the ways a page that is still asking could otherwise be told a flow
 * it just finished does not exist.
 */

interface Live {
	name: string;
}

type Outcome = { ok: true; value: string } | { ok: false; reason: string };

const TTL_MS = 60_000;
const OWNER = 'owner-a';

/** A promise the test resolves when it chooses, standing in for slow cleanup. */
function gate() {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { open, opened };
}

function registry(release?: (live: Live) => Promise<void>) {
	return new PolledFlows<Live, Outcome, { waitMs: number }>({
		liveTtlMs: TTL_MS,
		expired: () => ({ ok: false, reason: 'expired' }),
		release,
	});
}

afterEach(() => {
	vi.useRealTimers();
});

describe('settling', () => {
	it('makes the outcome readable before the flow is released, and keeps it there', async () => {
		const slowRelease = gate();
		const released: string[] = [];
		const flows = registry(async (live) => {
			await slowRelease.opened;
			released.push(live.name);
		});
		const { id } = flows.open(OWNER, () => ({ name: 'login' }));

		const settled = flows.settle(id, { ok: true, value: 'config-1' });

		// The window a managed backend opens while it destroys a container: the
		// release has not finished, and a poll must still find the flow.
		expect(flows.read(id, OWNER)).toEqual({
			settled: true,
			outcome: { ok: true, value: 'config-1' },
		});
		expect(released).toEqual([]);

		slowRelease.open();
		await settled;
		expect(released).toEqual(['login']);
		expect(flows.read(id, OWNER)).toEqual({
			settled: true,
			outcome: { ok: true, value: 'config-1' },
		});
	});

	it('keeps the first outcome and releases once', async () => {
		const release = vi.fn(async () => undefined);
		const flows = registry(release);
		const { id } = flows.open(OWNER, () => ({ name: 'login' }));

		await flows.settle(id, { ok: true, value: 'first' });
		await flows.settle(id, { ok: false, reason: 'cancelled' });

		expect(flows.read(id, OWNER)).toEqual({ settled: true, outcome: { ok: true, value: 'first' } });
		expect(release).toHaveBeenCalledTimes(1);
	});

	it('reports the outcome even when the release fails', async () => {
		const flows = registry(async () => {
			throw new Error('provider would not delete it');
		});
		const { id } = flows.open(OWNER, () => ({ name: 'login' }));

		await expect(flows.settle(id, { ok: true, value: 'config-1' })).resolves.toBeUndefined();
		expect(flows.read(id, OWNER)).toEqual({
			settled: true,
			outcome: { ok: true, value: 'config-1' },
		});
	});
});

describe('retention and expiry', () => {
	it('answers with the outcome for the whole retention window, then forgets it', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const flows = registry();
		const { id } = flows.open(OWNER, () => ({ name: 'login' }));
		await flows.settle(id, { ok: true, value: 'config-1' });

		// A page the browser suspended comes back late and still reads the outcome.
		vi.setSystemTime(Date.now() + SETTLED_RETENTION_MS - 1_000);
		expect(flows.read(id, OWNER)?.settled).toBe(true);

		vi.setSystemTime(Date.now() + 2_000);
		expect(flows.read(id, OWNER)).toBeNull();
	});

	it('settles a flow past its live time as expired and releases it', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const release = vi.fn(async () => undefined);
		const flows = registry(release);
		const { id } = flows.open(OWNER, () => ({ name: 'login' }));

		vi.setSystemTime(Date.now() + TTL_MS + 1);
		expect(flows.read(id, OWNER)).toEqual({
			settled: true,
			outcome: { ok: false, reason: 'expired' },
		});
		expect(release).toHaveBeenCalledWith({ name: 'login' });
	});
});

describe('ownership', () => {
	it('hides a flow, live or settled, from anyone but its owner', async () => {
		const flows = registry();
		const { id } = flows.open(OWNER, () => ({ name: 'login' }));
		expect(flows.read(id, 'owner-b')).toBeNull();
		expect(
			await flows.advance(id, 'owner-b', async () => ({
				done: true,
				outcome: { ok: true, value: 'x' },
			})),
		).toBeNull();

		await flows.settle(id, { ok: true, value: 'config-1' });
		expect(flows.read(id, 'owner-b')).toBeNull();
	});

	it('hands the builder the id it registers the flow under', () => {
		const flows = registry();
		const { id, live } = flows.open(OWNER, (flowId) => ({ name: `dir-${flowId}` }));
		expect(live.name).toBe(`dir-${id}`);
		expect(id).toMatch(/^[0-9a-f]{32}$/);
	});
});

describe('poll-driven steps', () => {
	it('runs one step for overlapping polls and gives every poll its answer', async () => {
		const flows = registry();
		const { id } = flows.open(OWNER, () => ({ name: 'device' }));
		const exchange = gate();
		let exchanges = 0;
		const step = async (): Promise<FlowStep<Outcome, { waitMs: number }>> => {
			exchanges++;
			await exchange.opened;
			return { done: true, outcome: { ok: true, value: 'connection-1' } };
		};

		const polls = [flows.advance(id, OWNER, step), flows.advance(id, OWNER, step)];
		exchange.open();
		const answers = await Promise.all(polls);

		// A device code is exchanged once; a second exchange would be refused and
		// would report a failure for a connection that was made.
		expect(exchanges).toBe(1);
		for (const answer of answers) {
			expect(answer).toEqual({ done: true, outcome: { ok: true, value: 'connection-1' } });
		}
		// And a poll after the flow ended gets the same answer without a step.
		expect(await flows.advance(id, OWNER, step)).toEqual({
			done: true,
			outcome: { ok: true, value: 'connection-1' },
		});
		expect(exchanges).toBe(1);
	});

	it('runs a fresh step on the next poll while the flow is pending', async () => {
		const flows = registry();
		const { id } = flows.open(OWNER, () => ({ name: 'device' }));
		let asked = 0;
		const step = async (): Promise<FlowStep<Outcome, { waitMs: number }>> => {
			asked++;
			return asked < 2
				? { done: false, pending: { waitMs: 5_000 } }
				: { done: true, outcome: { ok: true, value: 'connection-1' } };
		};

		expect(await flows.advance(id, OWNER, step)).toEqual({
			done: false,
			pending: { waitMs: 5_000 },
		});
		expect(flows.read(id, OWNER)?.settled).toBe(false);
		expect(await flows.advance(id, OWNER, step)).toEqual({
			done: true,
			outcome: { ok: true, value: 'connection-1' },
		});
	});

	it('leaves the flow live when a step throws, so the next poll can try again', async () => {
		const flows = registry();
		const { id } = flows.open(OWNER, () => ({ name: 'device' }));

		await expect(
			flows.advance(id, OWNER, async () => {
				throw new Error('provider unreachable');
			}),
		).rejects.toThrow('provider unreachable');
		expect(flows.read(id, OWNER)?.settled).toBe(false);

		expect(
			await flows.advance(id, OWNER, async () => ({
				done: true,
				outcome: { ok: true, value: 'later' },
			})),
		).toEqual({ done: true, outcome: { ok: true, value: 'later' } });
	});

	it('reports a cancel that landed while the step was running', async () => {
		const flows = registry();
		const { id } = flows.open(OWNER, () => ({ name: 'device' }));
		const exchange = gate();

		const poll = flows.advance(id, OWNER, async () => {
			await exchange.opened;
			return { done: true, outcome: { ok: true, value: 'connection-1' } };
		});
		await flows.settle(id, { ok: false, reason: 'cancelled' });
		exchange.open();

		expect(await poll).toEqual({ done: true, outcome: { ok: false, reason: 'cancelled' } });
	});
});
