import { randomBytes } from 'node:crypto';
import { logger } from '../logger';
import { trackBackground } from './background';

const log = logger.child('polled-flows');

/**
 * How long a flow's outcome stays readable after it settles.
 *
 * Sized to a page the browser stopped running, not to a page that is polling:
 * a hidden tab's timers are throttled to one wakeup a minute, and a phone
 * suspends the tab outright while its owner is signing in somewhere else. The
 * page asks again whenever it wakes, and that question has to find the outcome.
 */
export const SETTLED_RETENTION_MS = 15 * 60_000;

/** Where a flow stands when a poll reads it. */
export type FlowReading<Live, Outcome> =
	| { settled: false; live: Live; openedAt: number }
	| { settled: true; outcome: Outcome };

/** What one step of a poll-driven flow found. */
export type FlowStep<Outcome, Pending> =
	| { done: true; outcome: Outcome }
	| { done: false; pending: Pending };

type Phase<Live, Outcome> =
	| { settled: false; live: Live; step: Promise<FlowStep<Outcome, unknown>> | null }
	| { settled: true; outcome: Outcome; settledAt: number };

interface Entry<Live, Outcome> {
	ownerKey: string;
	openedAt: number;
	phase: Phase<Live, Outcome>;
}

export interface PolledFlowsOptions<Live, Outcome> {
	/** How long a flow may stay live before it settles as expired. */
	liveTtlMs: number;
	/** The outcome a flow settles on when its live time runs out. */
	expired: (live: Live) => Outcome;
	/** Frees what a live flow holds. Runs once, after its outcome is readable. */
	release?: (live: Live) => Promise<void>;
}

/**
 * Holds every sign-in or connect flow that a browser polls to its end.
 *
 * Any flow whose result the browser learns by asking repeatedly is held here.
 * The registry guarantees three things:
 *
 * - **No gap.** A flow is readable from the moment it opens until its retention
 *   ends. Settling is synchronous: the outcome is readable in the same tick the
 *   flow stops being live, and the flow's own cleanup runs only after that, so a
 *   poll that lands while a container is still being removed reads the outcome
 *   rather than "not found".
 * - **The same answer twice.** An outcome stays readable for
 *   {@link SETTLED_RETENTION_MS}, so a retried request, a second tab or a page
 *   the browser suspended reads what happened instead of an error about a flow
 *   that finished.
 * - **One step at a time.** A poll-driven flow runs at most one step at once;
 *   a poll arriving mid-step shares that step's answer. A device code is
 *   exchanged once, and a second exchange is refused, so two overlapping polls
 *   must never both ask the provider.
 *
 * In memory on purpose. A flow is bound to a provider handshake, and often a
 * container, that both die with the process, so a row surviving a restart would
 * describe something that no longer exists. A restart answers "not found" and
 * the operator starts again, which is the honest outcome. Bounded by time:
 * live flows settle as expired after their TTL and outcomes are dropped after
 * their retention, both checked on every touch.
 */
export class PolledFlows<Live, Outcome, Pending = never> {
	private readonly entries = new Map<string, Entry<Live, Outcome>>();

	constructor(private readonly opts: PolledFlowsOptions<Live, Outcome>) {}

	/**
	 * Register a live flow under a fresh unguessable id. `ownerKey` is what every
	 * later read must present, so one owner can never see or settle another's flow.
	 */
	open(ownerKey: string, build: (id: string) => Live): { id: string; live: Live } {
		this.prune();
		const id = randomBytes(16).toString('hex');
		const live = build(id);
		this.entries.set(id, {
			ownerKey,
			openedAt: Date.now(),
			phase: { settled: false, live, step: null },
		});
		return { id, live };
	}

	/** The flow's live state or its outcome; null when unknown or not this owner's. */
	read(id: string, ownerKey: string): FlowReading<Live, Outcome> | null {
		this.prune();
		const entry = this.owned(id, ownerKey);
		if (!entry) return null;
		return entry.phase.settled
			? { settled: true, outcome: entry.phase.outcome }
			: { settled: false, live: entry.phase.live, openedAt: entry.openedAt };
	}

	/**
	 * End a live flow with an outcome. The first settle wins; a later one changes
	 * nothing. Resolves once the flow's resources are released, which callers that
	 * must answer only after cleanup (a cancel) await and the rest leave running.
	 */
	settle(id: string, outcome: Outcome): Promise<void> {
		const entry = this.entries.get(id);
		if (!entry || entry.phase.settled) return Promise.resolve();
		const { live } = entry.phase;
		entry.phase = { settled: true, outcome, settledAt: Date.now() };
		return this.release(live);
	}

	/**
	 * Run one step of a flow the poll itself drives, and settle it when the step
	 * says it is done.
	 *
	 * A step that has spent something it cannot spend again, such as a device code
	 * the provider just exchanged, must return an outcome rather than throw. A
	 * throw leaves the flow live, and the next poll would ask the provider again
	 * with a code it already used.
	 */
	async advance(
		id: string,
		ownerKey: string,
		step: (live: Live) => Promise<FlowStep<Outcome, Pending>>,
	): Promise<FlowStep<Outcome, Pending> | null> {
		this.prune();
		const entry = this.owned(id, ownerKey);
		if (!entry) return null;
		const { phase } = entry;
		if (phase.settled) return { done: true, outcome: phase.outcome };

		if (!phase.step) {
			const running = step(phase.live).then((result) => {
				if (result.done) void this.settle(id, result.outcome);
				return result;
			});
			phase.step = running;
			const clear = () => {
				if (phase.step === running) phase.step = null;
			};
			running.then(clear, clear);
		}
		const result = (await phase.step) as FlowStep<Outcome, Pending>;
		// Settled by something else while the step ran (a cancel, an expiry): that
		// outcome is the one every reader sees, so this poll reports it too.
		const now = this.entries.get(id)?.phase;
		return now?.settled ? { done: true, outcome: now.outcome } : result;
	}

	/** Every flow still live, for a caller that must know what they hold. */
	liveFlows(): Live[] {
		this.prune();
		const live: Live[] = [];
		for (const { phase } of this.entries.values()) {
			if (!phase.settled) live.push(phase.live);
		}
		return live;
	}

	private owned(id: string, ownerKey: string): Entry<Live, Outcome> | null {
		const entry = this.entries.get(id);
		return entry && entry.ownerKey === ownerKey ? entry : null;
	}

	private release(live: Live): Promise<void> {
		const { release } = this.opts;
		if (!release) return Promise.resolve();
		// The outcome is already decided and readable, so a failed release changes
		// nothing a poller sees; it is logged for whoever has to collect the leftover.
		return trackBackground(
			release(live).catch((e: unknown) => {
				log.warn(`could not release a settled flow: ${String(e)}`);
			}),
		);
	}

	private prune(): void {
		const now = Date.now();
		for (const [id, entry] of this.entries) {
			const { phase } = entry;
			if (phase.settled) {
				if (now - phase.settledAt > SETTLED_RETENTION_MS) this.entries.delete(id);
			} else if (now - entry.openedAt > this.opts.liveTtlMs) {
				void this.settle(id, this.opts.expired(phase.live));
			}
		}
	}
}
