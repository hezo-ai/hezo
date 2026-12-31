import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	channelBytes,
	chunkPayload,
	DaytonaApiError,
	DaytonaClient,
	gatedChannelArgv,
} from '../src/services/sandbox/daytona/client';
import { ContainerUnreachableError, ExecStreamLostError } from '../src/services/sandbox/errors';

/**
 * The HTTP client, against a scripted `fetch`. The engine's tests drive a fake
 * `DaytonaApi`, so the request the client sends and what it makes of the answer
 * are covered only here. Every reply shape below was measured on the live v2 API.
 */

const BASE = 'https://api.daytona.com';
const TOOLBOX = 'https://proxy.test/toolbox';
const PROCESSES = `${TOOLBOX}/sbx-1/processes`;

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

interface Call {
	url: string;
	method: string;
	body: unknown;
	signal?: AbortSignal;
}

/** Answer every request from `reply`, which sees the call and how many came before it. */
function stubFetch(reply: (call: Call, index: number) => Response | Promise<Response>): Call[] {
	const calls: Call[] = [];
	vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
		const call: Call = {
			url: String(input),
			method: init?.method ?? 'GET',
			body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
			signal: init?.signal ?? undefined,
		};
		calls.push(call);
		return reply(call, calls.length - 1);
	});
	return calls;
}

/** Reply to each call in order; the last entry repeats. */
const inOrder =
	(...replies: Array<() => Response>) =>
	(_call: Call, i: number) =>
		replies[Math.min(i, replies.length - 1)]();

const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
	Response.json(body, { status, headers });

const refusal = (status: number, code: string, message: string, source = 'DAYTONA_DAEMON') =>
	json({ code, message, source }, status);

/** What a gateway returns when it cannot reach the service. */
const badGateway = () =>
	new Response('<html>\n<head><title>502 Bad Gateway</title></head>\n</html>\n', { status: 502 });

/** A client whose retries do not sleep. */
const client = () => new DaytonaClient('k', BASE, { retryDelaysMs: [0, 0, 0] });

const failure = (promise: Promise<unknown>) =>
	promise.then(
		() => {
			throw new Error('expected a rejection');
		},
		(e: unknown) => e as DaytonaApiError,
	);

const sandbox = { id: 'sbx-1', state: 'running', toolboxProxyUrl: TOOLBOX };
const HI = { argv: ['echo', 'hi'] };

const b64 = (text: string | Uint8Array) => Buffer.from(text).toString('base64');
const frame = (cursor: string, data: string | Uint8Array, channel = 'stdout') =>
	`id: ${cursor}\nevent: log\ndata: ${JSON.stringify({ channel, data: b64(data) })}\n\n`;
const TERMINAL = { id: 'p1', state: 'terminal', exitCode: 0 };
const ended = (record: object = TERMINAL) => `event: state\ndata: ${JSON.stringify(record)}\n\n`;
const EOF = 'event: eof\ndata: {}\n\n';

/** A log stream that delivers `parts`, one per read, then ends, breaks or stays open. */
function stream(parts: string[], then: 'end' | 'break' | 'hang', signal?: AbortSignal): Response {
	const queue = [...parts];
	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream({
			start(c) {
				signal?.addEventListener('abort', () => c.error(signal.reason), { once: true });
			},
			pull(c) {
				const next = queue.shift();
				if (next !== undefined) c.enqueue(encoder.encode(next));
				else if (then === 'end') c.close();
				else if (then === 'break') c.error(new Error('ECONNRESET'));
				else return new Promise(() => {});
			},
		}),
	);
}

/** The start and the log stream of one streamed command. */
function stubStreamedCommand(logs: (attempt: number, call: Call) => Response): Call[] {
	let attempt = 0;
	return stubFetch((call) => {
		if (call.method === 'POST') return json({ id: 'p1', state: 'running' }, 201);
		if (call.url.includes('/logs')) return logs(++attempt, call);
		return json(TERMINAL);
	});
}

/** Run a command with a sink and collect what it was handed. */
async function runStreamed(signal?: AbortSignal) {
	const chunks: Array<{ stream: string; text: string }> = [];
	const result = await client().execute(sandbox, HI, {
		signal,
		onChunk: (c) => void chunks.push(c),
	});
	return { ...result, chunks, text: chunks.map((c) => c.text).join('') };
}

describe('the control plane', () => {
	const wire = {
		id: 'sbx-1',
		status: 'stopped',
		start_pending: true,
		version: 7,
		labels: { a: 'b' },
		error: null,
		last_error: 'QUEUE_TIMEOUT',
		toolbox_proxy_url: TOOLBOX,
		memory_mib: 2048,
		lifecycle_policy: { timeout_at: '2027-01-02T03:04:05Z' },
	};

	it('reads a sandbox record', async () => {
		stubFetch(() => json(wire));
		expect(await client().getSandbox('sbx-1')).toEqual({
			id: 'sbx-1',
			state: 'stopped',
			startPending: true,
			provisional: false,
			labels: { a: 'b' },
			errorReason: 'QUEUE_TIMEOUT',
			toolboxProxyUrl: TOOLBOX,
			memoryMib: 2048,
			lifetimeEndsAt: Date.parse('2027-01-02T03:04:05Z'),
		});
	});

	it('marks a reading the API has not recorded yet', async () => {
		stubFetch(() => json({ ...wire, status: 'running', version: 0 }));
		expect((await client().getSandbox('sbx-1'))?.provisional).toBe(true);
	});

	it('reads a deleted sandbox as gone, whether the API still knows it or not', async () => {
		stubFetch(
			inOrder(
				() => json({ id: 'sbx-1', status: 'deleted' }),
				() => refusal(404, 'NOT_FOUND', 'no such sandbox', 'DAYTONA_API'),
			),
		);
		expect(await client().getSandbox('sbx-1')).toBeNull();
		expect(await client().getSandbox('sbx-1')).toBeNull();
	});

	it('creates a sandbox that keeps its disk, stops rather than deletes, and never wakes by itself', async () => {
		const calls = stubFetch(() => json({ id: 'sbx-1', status: 'pending' }, 202));
		await client().createSandbox({
			imageId: 'img-1',
			labels: { 'hezo.instance': 'i' },
			cores: 1,
			memoryMib: 4096,
			diskMib: 10_240,
			lifecycle: { lifetimeSeconds: 86_400, idleSeconds: 600 },
			createTimeoutSeconds: 1200,
		});
		expect(calls[0].body).toMatchObject({
			image: 'img-1',
			persistent: true,
			// The maximum left out is 16 cores and all the memory a sandbox may have.
			cpu: 1,
			cores_max: 1,
			memory_mib: 4096,
			memory_max_mib: 4096,
			disk_mib: 10_240,
			lifecycle_policy: {
				timeout_seconds: 86_400,
				on_timeout: 'stop',
				idle_expiry_seconds: 600,
				on_idle_timeout: 'stop',
				wake_on_request: false,
			},
			create_timeout_seconds: 1200,
		});
	});

	it('re-sends a create under the same key, so a request that landed makes one sandbox', async () => {
		const calls = stubFetch(inOrder(badGateway, () => json({ id: 'sbx-1', status: 'pending' })));
		await client().createSandbox({
			imageId: 'img-1',
			cores: 1,
			diskMib: 10_240,
			lifecycle: { lifetimeSeconds: 1, idleSeconds: 1 },
			createTimeoutSeconds: 1,
		});
		const keys = calls.map((c) => (c.body as { idempotency_key: string }).idempotency_key);
		expect(keys).toHaveLength(2);
		expect(keys[0]).toMatch(/^[0-9a-f]{32}$/);
		expect(keys[1]).toBe(keys[0]);
	});

	it('returns the new deadline when it extends a lifetime', async () => {
		const calls = stubFetch(() => json(wire));
		const endsAt = await client().renewLifetime('sbx-1', { lifetimeSeconds: 9, idleSeconds: 3 });
		expect(endsAt).toBe(Date.parse('2027-01-02T03:04:05Z'));
		expect(calls[0]).toMatchObject({
			method: 'PATCH',
			url: `${BASE}/sandboxes/sbx-1/lifecycle-policy`,
			body: { timeout_seconds: 9, idle_expiry_seconds: 3 },
		});
	});

	it('names the permissions the key needs when it is refused one', async () => {
		stubFetch(() => refusal(403, 'FORBIDDEN', 'missing scope', 'DAYTONA_API'));
		const err = await failure(client().ensureImage('FROM x\n'));
		expect(err.message).toContain('read and write on images');
		expect(err.code).toBe('FORBIDDEN');
	});
});

describe('listSandboxes follows the cursor', () => {
	const page = (ids: string[], next: string | null) => () =>
		json({ sandboxes: ids.map((id) => ({ id, status: 'running' })), next_cursor: next });

	it('returns every page, and carries the label filter onto each', async () => {
		// Dropping the filter after page one would sweep another instance's sandboxes.
		const calls = stubFetch(inOrder(page(['a'], 'c1'), page(['b'], 'c2'), page(['c'], null)));
		const { items } = await client().listSandboxes({ 'hezo.instance': 'abc' });
		expect(items.map((s) => s.id)).toEqual(['a', 'b', 'c']);
		const queries = calls.map((c) => new URL(c.url).searchParams);
		expect(queries.map((q) => q.get('cursor'))).toEqual([null, 'c1', 'c2']);
		for (const q of queries) expect(q.get('labels')).toBe('{"hezo.instance":"abc"}');
	});

	it('leaves out a sandbox that is already deleted', async () => {
		stubFetch(() =>
			json({
				sandboxes: [
					{ id: 'a', status: 'deleted' },
					{ id: 'b', status: 'stopped' },
				],
			}),
		);
		expect((await client().listSandboxes()).items.map((s) => s.id)).toEqual(['b']);
	});

	it('stops at a bounded page count, and says so', async () => {
		// A sweep that silently covered part of the fleet reads like a complete one.
		const said = vi.spyOn(console, 'log').mockImplementation(() => {});
		stubFetch(page(['x'], 'always'));
		expect((await client().listSandboxes()).items).toHaveLength(100);
		expect(said.mock.calls.some((c) => String(c[0]).includes('keep billing'))).toBe(true);
	});
});

describe('a transient failure is retried rather than surfaced', () => {
	it('recovers a read that blips once', async () => {
		const calls = stubFetch(inOrder(badGateway, () => json({ id: 'sbx-1', status: 'running' })));
		expect((await client().getSandbox('sbx-1'))?.state).toBe('running');
		expect(calls).toHaveLength(2);
	});

	it('gives up after a bounded number of attempts, on one readable line', async () => {
		const calls = stubFetch(badGateway);
		const err = await failure(client().getSandbox('sbx-1'));
		expect(calls).toHaveLength(4);
		expect(err).toBeInstanceOf(DaytonaApiError);
		expect(err.message).toContain('(502)');
		expect(err.message).not.toContain('\n');
	});

	it('waits as long as a rate limit asks', async () => {
		vi.useFakeTimers();
		const limited = () =>
			json({ code: 'RATE_LIMITED', message: 'slow down' }, 429, { 'Retry-After': '7' });
		const calls = stubFetch(inOrder(limited, () => json({ id: 'sbx-1', status: 'running' })));
		const read = client().getSandbox('sbx-1');
		await vi.advanceTimersByTimeAsync(6_900);
		expect(calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(200);
		expect((await read)?.state).toBe('running');
	});

	it('does not wait on a full account, which no pause will empty', async () => {
		const calls = stubFetch(() => refusal(429, 'LIMIT_EXCEEDED', 'too many', 'DAYTONA_API'));
		const err = await failure(client().ensureImage('FROM x\n'));
		expect(err.code).toBe('LIMIT_EXCEEDED');
		expect(calls).toHaveLength(1);
	});

	it('never re-sends a start, a stop or a command', async () => {
		const calls = stubFetch(badGateway);
		await failure(client().start('sbx-1', 150));
		await failure(client().stop('sbx-1'));
		await failure(client().execute(sandbox, HI));
		expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
			'/sandboxes/sbx-1/start',
			'/sandboxes/sbx-1/stop',
			'/toolbox/sbx-1/processes',
		]);
	});

	it('re-sends a delete and reads the follow-up 404 as done', async () => {
		stubFetch(inOrder(badGateway, () => refusal(404, 'NOT_FOUND', 'gone', 'DAYTONA_API')));
		await expect(client().destroy('sbx-1')).resolves.toBeUndefined();
	});
});

describe('a command that finishes quickly', () => {
	const done = (over: object = {}) =>
		json(
			{
				...TERMINAL,
				exitCode: 3,
				logs: {
					frames: [
						{ channel: 'stdout', cursor: '1', data: b64('out\n') },
						{ channel: 'stderr', cursor: '2', data: b64('err\n') },
					],
					eof: true,
				},
				...over,
			},
			201,
		);

	it('costs one request, and returns both streams and the exit code', async () => {
		const calls = stubFetch(() => done());
		const command = { argv: ['git', 'status'], env: { A: '1' }, user: 'node', cwd: '/w' };
		expect(await client().execute(sandbox, command)).toEqual({
			exitCode: 3,
			stdout: 'out\n',
			stderr: 'err\n',
		});
		expect(calls).toHaveLength(1);
		expect(calls[0].body).toMatchObject({ kind: 'exec', ...command });
	});

	it('leaves the finished process alone, since ending it could take a service with it', async () => {
		const calls = stubFetch(() => done());
		await client().execute(sandbox, HI);
		expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
	});

	it('joins a character split across two frames', async () => {
		const [a, b] = [new Uint8Array([0xe2, 0x82]), new Uint8Array([0xac])];
		stubFetch(() =>
			done({
				logs: {
					frames: [
						{ channel: 'stdout', cursor: '1', data: b64(a) },
						{ channel: 'stdout', cursor: '2', data: b64(b) },
					],
					eof: true,
				},
			}),
		);
		expect((await client().execute(sandbox, HI)).stdout).toBe('€');
	});

	it('reports a killed command the way a shell does, never as a success', async () => {
		stubFetch(
			inOrder(
				() => done({ exitCode: null, signal: 'SIGKILL' }),
				() => done({ exitCode: null }),
			),
		);
		expect((await client().execute(sandbox, HI)).exitCode).toBe(137);
		expect((await client().execute(sandbox, HI)).exitCode).toBe(1);
	});

	it.each([
		['spawn failed: No such file or directory (os error 2)', 127],
		['spawn failed: Permission denied (os error 13)', 126],
	])('answers "%s" with exit code %i, as a shell would', async (message, exitCode) => {
		// Callers probe for a tool by its exit code; the API answers with a refusal.
		stubFetch(() => refusal(400, 'PROCESS_START_FAILED', message));
		expect(await client().execute(sandbox, HI)).toEqual({
			exitCode,
			stdout: '',
			stderr: `${message}\n`,
		});
	});

	it('hands the reason to the sink when the command is streamed', async () => {
		stubFetch(() => refusal(400, 'PROCESS_START_FAILED', 'spawn failed: No such file'));
		const { chunks, exitCode, stderr } = await runStreamed();
		expect(exitCode).toBe(127);
		expect(chunks).toEqual([{ stream: 'stderr', text: 'spawn failed: No such file\n' }]);
		expect(stderr).toBe('');
	});

	it('keeps any other refusal an error', async () => {
		stubFetch(() => refusal(400, 'BAD_REQUEST', 'argv is required'));
		expect(await failure(client().execute(sandbox, HI))).toBeInstanceOf(DaytonaApiError);
	});
});

describe('a command that is streamed', () => {
	it('hands output over as it arrives and keeps none of it', async () => {
		const calls = stubStreamedCommand(() =>
			stream([frame('1', 'one\n'), frame('2', 'oops\n', 'stderr'), ended(), EOF], 'end'),
		);
		const { chunks, stdout, stderr, exitCode } = await runStreamed();
		expect(chunks).toEqual([
			{ stream: 'stdout', text: 'one\n' },
			{ stream: 'stderr', text: 'oops\n' },
		]);
		expect({ stdout, stderr, exitCode }).toEqual({ stdout: '', stderr: '', exitCode: 0 });
		// Waiting inline would hold the first byte back until the command had ended.
		expect(calls[0].url).toBe(PROCESSES);
	});

	it('resumes a dropped stream from its last cursor, with nothing lost or repeated', async () => {
		const calls = stubStreamedCommand((attempt) =>
			attempt === 1
				? stream([frame('c1', 'one\n'), frame('c2', 'two\n')], 'break')
				: stream([frame('c3', 'three\n'), ended({ ...TERMINAL, exitCode: 4 }), EOF], 'end'),
		);
		const { text, exitCode } = await runStreamed();
		expect(text).toBe('one\ntwo\nthree\n');
		expect(exitCode).toBe(4);
		const cursors = calls
			.filter((c) => c.url.includes('/logs'))
			.map((c) => new URL(c.url).searchParams.get('cursor'));
		expect(cursors).toEqual([null, 'c2']);
	});

	it('reads the exit code from the record when the stream ended without one', async () => {
		stubStreamedCommand(() => stream([frame('1', 'x'), EOF], 'end'));
		expect((await runStreamed()).exitCode).toBe(0);
	});

	it('keeps a gateway error page out of the output', async () => {
		stubStreamedCommand((attempt) =>
			attempt === 1 ? badGateway() : stream([frame('1', 'one\n'), ended(), EOF], 'end'),
		);
		expect((await runStreamed()).text).toBe('one\n');
	});

	it('gives up on a stream that never delivers, and ends the command', async () => {
		const calls = stubStreamedCommand(() => stream([], 'break'));
		expect(await failure(runStreamed())).toBeInstanceOf(ExecStreamLostError);
		expect(calls.filter((c) => c.url.includes('/logs'))).toHaveLength(6);
		expect(calls.at(-1)).toMatchObject({ method: 'DELETE', url: `${PROCESSES}/p1` });
	});

	it('does not reconnect to a stream the API refuses', async () => {
		const calls = stubStreamedCommand(() => refusal(403, 'FORBIDDEN', 'nope'));
		expect((await failure(runStreamed())).status).toBe(403);
		expect(calls.filter((c) => c.url.includes('/logs'))).toHaveLength(1);
	});

	it.each([
		['skipped ahead', () => stream(['event: warning\ndata: {}\n\n', ended(), EOF], 'end')],
		['no longer has the cursor', () => refusal(410, 'CURSOR_EXPIRED', 'expired')],
	])('fails when the provider %s, instead of leaving a gap in the output', async (_why, logs) => {
		stubStreamedCommand(logs);
		const err = await failure(runStreamed());
		expect(err).toBeInstanceOf(ExecStreamLostError);
		expect(err.message).toContain('discarded some');
	});

	it('ends once the command has exited, though a service it left running holds the stream', async () => {
		vi.useFakeTimers();
		const calls = stubStreamedCommand((_n, call) =>
			stream([frame('1', 'up\n'), ended(), frame('2', 'late\n')], 'hang', call.signal),
		);
		const run = runStreamed();
		await vi.advanceTimersByTimeAsync(2_100);
		const { text, exitCode } = await run;
		// What was still in flight when it exited is read before the stream is left.
		expect(text).toBe('up\nlate\n');
		expect(exitCode).toBe(0);
		expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
	});

	it("surfaces the consumer's own failure as it is, and ends the command", async () => {
		const calls = stubStreamedCommand(() => stream([frame('1', 'x'), ended(), EOF], 'end'));
		const run = client().execute(sandbox, HI, {
			onChunk: () => {
				throw new Error('disk full');
			},
		});
		expect((await failure(run)).message).toBe('disk full');
		expect(calls.filter((c) => c.url.includes('/logs'))).toHaveLength(1);
		expect(calls.at(-1)?.method).toBe('DELETE');
	});

	it('ends the command when the caller cancels', async () => {
		const calls = stubStreamedCommand((_n, call) => stream([frame('1', 'x')], 'hang', call.signal));
		const cancel = new AbortController();
		const run = failure(runStreamed(cancel.signal));
		await vi.waitFor(() => expect(calls.some((c) => c.url.includes('/logs'))).toBe(true));
		cancel.abort(new Error('caller cancelled'));
		expect((await run).message).toBe('caller cancelled');
		expect(calls.at(-1)).toMatchObject({ method: 'DELETE', url: `${PROCESSES}/p1` });
	});
});

describe('a command that never ends', () => {
	/** Every deadline the client asks for, each brought forward to `ms`. */
	function hurryDeadlines(ms: number): void {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(ms));
	}

	it('is given up on and ended when its caller can neither cancel nor watch it', async () => {
		hurryDeadlines(50);
		const calls = stubStreamedCommand((_n, call) => stream([], 'hang', call.signal));
		expect((await failure(client().execute(sandbox, HI))).name).toBe('TimeoutError');
		expect(calls.at(-1)).toMatchObject({ method: 'DELETE', url: `${PROCESSES}/p1` });
	});

	// An agent run lasts for hours, and is ended by whoever is watching it.
	it('is left running when it streams or its caller holds a signal', async () => {
		hurryDeadlines(20);
		stubStreamedCommand((_n, call) => stream([], 'hang', call.signal));
		for (const watched of ['streamed', 'cancellable']) {
			const cancel = new AbortController();
			const run = failure(
				watched === 'streamed'
					? runStreamed(cancel.signal)
					: client().execute(sandbox, HI, { signal: cancel.signal }),
			);
			const waited = new Promise((resolve) => setTimeout(() => resolve('still running'), 100));
			expect(await Promise.race([run, waited])).toBe('still running');
			cancel.abort(new Error('caller cancelled'));
			expect((await run).message).toBe('caller cancelled');
		}
	});
});

describe('a command whose start is cut off', () => {
	/** A start that answers nothing and ends only when its signal says so. */
	function stubHangingStart(kill: () => Response = () => json({})): Call[] {
		return stubFetch((call) => {
			if (call.url.endsWith('processes:kill')) return kill();
			return new Promise((_resolve, reject) => {
				const { signal } = call;
				if (signal?.aborted) return reject(signal.reason);
				signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
			});
		});
	}

	it('keeps its timeout when the caller also passed a signal that never fires', async () => {
		stubHangingStart();
		const { signal } = new AbortController();
		const err = await failure(client().execute(sandbox, HI, { signal, timeoutMs: 25 }));
		expect(err.name).toBe('TimeoutError');
	});

	it('is ended by its tag, because no answer means no id and it may be running', async () => {
		const calls = stubHangingStart();
		const cancel = new AbortController();
		const run = failure(client().execute(sandbox, HI, { signal: cancel.signal }));
		await vi.waitFor(() => expect(calls).toHaveLength(1));
		cancel.abort(new Error('caller cancelled'));
		expect((await run).message).toBe('caller cancelled');
		const { tag } = calls[0].body as { tag: string };
		expect(tag).toMatch(/^hezo-/);
		expect(calls[1]).toMatchObject({ url: `${TOOLBOX}/sbx-1/processes:kill`, body: { tag } });
	});

	const kills = (calls: Call[]) => calls.filter((c) => c.url.endsWith('processes:kill'));
	const incomplete = () => refusal(408, 'PROCESS_KILL_INCOMPLETE', 'still running');

	it('is ended again when the API says it could not end it yet', async () => {
		const answers = [incomplete()];
		const calls = stubHangingStart(() => answers.shift() ?? json({}));
		const err = await failure(client().execute(sandbox, HI, { timeoutMs: 5 }));
		expect(err.name).toBe('TimeoutError');
		expect(kills(calls)).toHaveLength(2);
	});

	it('says so when it could not be ended, and still reports why it was given up', async () => {
		const said = vi.spyOn(console, 'log').mockImplementation(() => {});
		const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
		stubHangingStart(incomplete);
		const err = await failure(client().execute(sandbox, HI, { timeoutMs: 5 }));
		expect(err.name).toBe('TimeoutError');
		const lines = [...said.mock.calls, ...warned.mock.calls].flat().join('\n');
		expect(lines).toContain('could not end the command tagged hezo-');
	});
});

describe('a sandbox that is not up reads as unreachable, not as a bad request', () => {
	const down: Array<[string, number, string]> = [
		['stopped', 409, 'SANDBOX_NOT_RUNNING'],
		['stopping', 502, 'BAD_GATEWAY'],
		['deleted', 404, 'NOT_FOUND'],
	];

	it.each(down)('a %s one, for a command and for a file', async (_state, status, code) => {
		stubFetch(() => refusal(status, code, 'sandbox', 'DAYTONA_PROXY'));
		const failures = await Promise.all([
			failure(client().execute(sandbox, HI)),
			failure(client().downloadFile(sandbox, '/x')),
			failure(client().createFolder(sandbox, '/x')),
		]);
		// Backend-agnostic on purpose: the retry above this seam keys on it.
		for (const e of failures) expect(e).toBeInstanceOf(ContainerUnreachableError);
	});

	it('is not confused with a file that is not there', async () => {
		stubFetch(() => refusal(404, 'NOT_FOUND', 'no such file'));
		expect(await client().downloadFile(sandbox, '/x')).toBeNull();
		expect(await client().statFile(sandbox, '/x')).toBeNull();
		expect(await client().listFiles(sandbox, '/x')).toEqual([]);
		await expect(client().deleteFile(sandbox, '/x')).resolves.toBeUndefined();
		// A write that met one did not happen, so it must not pass for success.
		await failure(client().uploadFile(sandbox, '/x', new Uint8Array()));
	});

	it('looks the toolbox address up when the record in hand has none', async () => {
		const calls = stubFetch((call) =>
			call.url.startsWith(BASE)
				? json({ id: 'sbx-1', status: 'running', toolbox_proxy_url: TOOLBOX })
				: json([]),
		);
		await client().listFiles({ id: 'sbx-1', state: 'running' }, '/w');
		expect(calls[1].url).toBe(`${TOOLBOX}/sbx-1/files?path=%2Fw`);
	});
});

describe('files', () => {
	it('applies the mode of an upload as its own call, since an upload ignores it', async () => {
		const calls = stubFetch(() => json({}));
		await client().uploadFile(sandbox, '/run/creds', new Uint8Array([1]), 0o600);
		expect(calls.map((c) => c.url.slice(`${TOOLBOX}/sbx-1`.length))).toEqual([
			'/files/upload?path=%2Frun%2Fcreds',
			'/files/permissions?path=%2Frun%2Fcreds&mode=600',
		]);
	});

	it('asks for a recursive delete only when told to', async () => {
		const calls = stubFetch(() => json({}));
		await client().deleteFile(sandbox, '/a');
		await client().deleteFile(sandbox, '/b', { recursive: true });
		expect(calls.map((c) => new URL(c.url).search)).toEqual([
			'?path=%2Fa',
			'?path=%2Fb&recursive=true',
		]);
	});
});

/** A stand-in for the attach WebSocket that opens by itself. */
class FakeSocket {
	static last: FakeSocket;
	static opened = 0;
	binaryType = '';
	bufferedAmount = 0;
	onopen?: () => void;
	onerror?: () => void;
	onclose?: () => void;
	onmessage?: (event: { data: ArrayBuffer | string }) => void;
	readonly sent: Array<string | Uint8Array> = [];

	constructor(readonly url: string) {
		FakeSocket.last = this;
		FakeSocket.opened += 1;
		queueMicrotask(() => this.connect());
	}
	connect(): void {
		this.onopen?.();
	}
	send(data: string | Uint8Array): void {
		this.sent.push(typeof data === 'string' ? data : new Uint8Array(data));
	}
	close(): void {
		this.onclose?.();
	}
	ping(): void {}
}

describe('openChannel', () => {
	function stubTransport(socket: unknown = FakeSocket): Call[] {
		FakeSocket.opened = 0;
		vi.stubGlobal('WebSocket', socket);
		return stubFetch((call) =>
			call.method === 'POST' ? json({ id: 'p1', state: 'running' }, 201) : json({}),
		);
	}
	const bytes = (sent: Array<string | Uint8Array>) =>
		Buffer.concat(sent.filter((s): s is Uint8Array => typeof s !== 'string'));

	it('starts the command with its input open and no log, then opens its gate', async () => {
		const calls = stubTransport();
		await client().openChannel(sandbox, HI);
		// The tunnel can carry gigabytes, and nothing reads them back from a log.
		expect(calls[0].body).toEqual({ kind: 'exec', ...HI, stdin: 'open', keepLogs: 'none' });
		expect(FakeSocket.last.url).toBe(`${PROCESSES}/p1/attach`.replace('https', 'wss'));
		expect(FakeSocket.last.sent).toEqual(['\n']);
	});

	it('splits a large write and keeps separate writes in order', async () => {
		stubTransport();
		const channel = await client().openChannel(sandbox, HI);
		const first = new Uint8Array(150_000).map((_, i) => i % 251);
		const second = new Uint8Array(5_000).fill(252);
		channel.send(first);
		channel.send(second);
		await vi.waitFor(() => expect(bytes(FakeSocket.last.sent).byteLength).toBe(155_000));
		expect(bytes(FakeSocket.last.sent)).toEqual(Buffer.concat([first, second]));
		for (const piece of FakeSocket.last.sent) expect(piece.length).toBeLessThanOrEqual(64 * 1024);
	});

	it('holds bytes that arrive before the caller listens, and ignores text', async () => {
		stubTransport();
		const channel = await client().openChannel(sandbox, HI);
		FakeSocket.last.onmessage?.({ data: new Uint8Array([1, 2]).buffer });
		const got: Uint8Array[] = [];
		channel.onData((chunk) => got.push(chunk));
		vi.spyOn(console, 'log').mockImplementation(() => {});
		FakeSocket.last.onmessage?.({ data: 'text' });
		FakeSocket.last.onmessage?.({ data: new Uint8Array([3]).buffer });
		expect(got).toEqual([new Uint8Array([1, 2]), new Uint8Array([3])]);
	});

	it('ends the process when it is closed, because closing the socket does not', async () => {
		const calls = stubTransport();
		const channel = await client().openChannel(sandbox, HI);
		let closes = 0;
		channel.onClose(() => {
			closes += 1;
		});
		channel.close();
		expect(closes).toBe(1);
		await vi.waitFor(() =>
			expect(calls.at(-1)).toMatchObject({ method: 'DELETE', url: `${PROCESSES}/p1` }),
		);
	});

	it('ends the process when the socket cannot connect', async () => {
		const calls = stubTransport(
			class extends FakeSocket {
				override connect(): void {
					this.onerror?.();
				}
			},
		);
		await expect(client().openChannel(sandbox, HI)).rejects.toThrow('connect failed');
		expect(calls.at(-1)?.method).toBe('DELETE');
	});

	it('names the status of a refused start, and opens no socket', async () => {
		// Left to the socket this surfaced as a 30-second wait naming neither.
		stubTransport();
		stubFetch(badGateway);
		const err = await failure(client().openChannel(sandbox, HI));
		expect(err).toBeInstanceOf(DaytonaApiError);
		expect(err.message).toContain('(502)');
		expect(err.message).not.toContain('\n');
		expect(FakeSocket.opened).toBe(0);
	});
});

describe('channel helpers', () => {
	it('passes the command through the gate as arguments, never as shell text', async () => {
		const argv = ['run', "it's $HOME", '; rm -rf /'];
		const gated = gatedChannelArgv(argv, '/tmp/e.err');
		expect(gated.slice(-3)).toEqual(argv);
		expect(gated[2]).not.toContain('rm -rf');
	});

	it('reads bytes from a buffer or a view, and refuses what it cannot name', () => {
		const buffer = new Uint8Array([9, 1, 2]).buffer;
		expect(channelBytes(buffer)).toEqual(new Uint8Array([9, 1, 2]));
		expect(channelBytes(new Uint8Array(buffer, 1))).toEqual(new Uint8Array([1, 2]));
		expect(channelBytes('text')).toBeNull();
		expect(() => channelBytes({})).toThrow(/unsupported message type/);
	});

	it('splits without copying, and leaves nothing out', () => {
		const data = new Uint8Array(10).map((_, i) => i);
		const pieces = chunkPayload(data, 4);
		expect(pieces.map((p) => p.length)).toEqual([4, 4, 2]);
		expect(Buffer.concat(pieces)).toEqual(Buffer.from(data));
		expect(pieces[0].buffer).toBe(data.buffer);
	});
});
