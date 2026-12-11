import { isTransientFailure } from './api';

/**
 * How long the page keeps asking after requests that got no answer from Hezo.
 * Long enough to ride out a dropped connection or a proxy restarting, short
 * enough that a server that has really gone soon shows the operator a way out.
 */
export const TRANSIENT_FAILURE_WINDOW_MS = 30_000;

/** The pause before asking again after a request that got no answer. */
export const TRANSIENT_RETRY_DELAY_MS = 2_000;

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll a flow the server holds until the caller says the answer is final.
 *
 * The server keeps a flow's outcome readable after it ends, so asking again is
 * always safe. A request that got no answer from Hezo is asked again for up to
 * {@link TRANSIENT_FAILURE_WINDOW_MS} since the last answer; an answer Hezo
 * gave, an error included, is final and rejects at once. Resolves quietly when
 * the caller stops.
 */
export async function pollFlow<T>(opts: {
	poll: () => Promise<T>;
	/** Handles one answer: milliseconds to wait before asking again, or null to stop. */
	onAnswer: (answer: T) => number | null;
	/** True once the page no longer wants answers. */
	stopped: () => boolean;
}): Promise<void> {
	let answeredAt = Date.now();
	while (!opts.stopped()) {
		let answer: T;
		try {
			answer = await opts.poll();
		} catch (e) {
			if (opts.stopped()) return;
			if (!isTransientFailure(e) || Date.now() - answeredAt > TRANSIENT_FAILURE_WINDOW_MS) {
				throw e;
			}
			await wait(TRANSIENT_RETRY_DELAY_MS);
			continue;
		}
		if (opts.stopped()) return;
		answeredAt = Date.now();
		const next = opts.onAnswer(answer);
		if (next === null) return;
		await wait(next);
	}
}
