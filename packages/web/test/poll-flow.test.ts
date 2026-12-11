import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ApiError } from '../src/lib/api';
import {
	pollFlow,
	TRANSIENT_FAILURE_WINDOW_MS,
	TRANSIENT_RETRY_DELAY_MS,
} from '../src/lib/poll-flow';

/**
 * The loop every sign-in and connect dialog polls its flow through. A flow can
 * run for fifteen minutes at a request every second or two, so one request that
 * never reached Hezo must not end it; an answer Hezo actually gave must.
 */

const NOT_ANSWERED = new TypeError('Failed to fetch');
const GATEWAY_DOWN = new ApiError('UNKNOWN', 'Bad Gateway', 502);

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

test('asks again after a request that got no answer, and carries on', async () => {
	const poll = vi
		.fn<() => Promise<string>>()
		.mockRejectedValueOnce(NOT_ANSWERED)
		.mockRejectedValueOnce(GATEWAY_DOWN)
		.mockResolvedValueOnce('pending')
		.mockResolvedValueOnce('done');
	const answers: string[] = [];

	const run = pollFlow({
		poll,
		stopped: () => false,
		onAnswer: (answer) => {
			answers.push(answer);
			return answer === 'done' ? null : 1_000;
		},
	});
	await vi.runAllTimersAsync();
	await run;

	expect(answers).toEqual(['pending', 'done']);
	expect(poll).toHaveBeenCalledTimes(4);
});

test('ends at once on an answer Hezo gave, an error included', async () => {
	const notFound = new ApiError('NOT_FOUND', 'Sign-in session not found', 404);
	const poll = vi.fn<() => Promise<string>>().mockRejectedValue(notFound);

	await expect(pollFlow({ poll, stopped: () => false, onAnswer: () => 1_000 })).rejects.toBe(
		notFound,
	);
	expect(poll).toHaveBeenCalledTimes(1);
});

test("treats Hezo's own server error as its answer", async () => {
	// A 503 with a Hezo error code is a verdict (a connection that could not be
	// finished), unlike a bare 502 from the proxy in front of it.
	const finalizeFailed = new ApiError('DEVICE_FINALIZE_FAILED', 'identity lookup failed', 503);
	const poll = vi.fn<() => Promise<string>>().mockRejectedValue(finalizeFailed);

	await expect(pollFlow({ poll, stopped: () => false, onAnswer: () => 1_000 })).rejects.toBe(
		finalizeFailed,
	);
	expect(poll).toHaveBeenCalledTimes(1);
});

test('gives up once nothing has answered for the whole window', async () => {
	const poll = vi
		.fn<() => Promise<string>>()
		.mockResolvedValueOnce('pending')
		.mockRejectedValue(NOT_ANSWERED);

	const run = pollFlow({ poll, stopped: () => false, onAnswer: () => 1_000 });
	const settled = run.then(
		() => 'resolved',
		(e: unknown) => e,
	);
	await vi.advanceTimersByTimeAsync(TRANSIENT_FAILURE_WINDOW_MS + TRANSIENT_RETRY_DELAY_MS * 2);

	expect(await settled).toBe(NOT_ANSWERED);
	// It kept asking through the window rather than giving up on the first miss.
	expect(poll.mock.calls.length).toBeGreaterThan(
		TRANSIENT_FAILURE_WINDOW_MS / TRANSIENT_RETRY_DELAY_MS,
	);
});

test('stops quietly when the page no longer wants answers', async () => {
	let stopped = false;
	const poll = vi.fn<() => Promise<string>>().mockImplementation(async () => {
		stopped = true;
		throw NOT_ANSWERED;
	});

	await expect(pollFlow({ poll, stopped: () => stopped, onAnswer: () => 1_000 })).resolves.toBe(
		undefined,
	);
	expect(poll).toHaveBeenCalledTimes(1);
});
