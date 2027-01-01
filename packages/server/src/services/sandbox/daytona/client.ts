import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { DEFAULT_DAYTONA_API_URL } from '../../../config/types';
import { trackBackground } from '../../../lib/background';
import { combineAbortSignals } from '../../../lib/net';
import { logger } from '../../../logger';
import { ContainerUnreachableError, ExecStreamLostError } from '../errors';
import { ProcessOutput, readServerSentEvents } from './process-log';

const log = logger.child('daytona');

export { DEFAULT_DAYTONA_API_URL };

/** File transfers are bigger than a control call but must still not hang a run. */
const FILE_TIMEOUT_MS = 120_000;

/** Control-plane calls are quick; a wedged one must never stall the run loop. */
const CONTROL_TIMEOUT_MS = 60_000;

/**
 * Statuses worth sending the same request again for: the provider's edge never
 * reached the service, or the service asked for a pause. Everything else is an
 * *answer*, and repeating it changes nothing.
 */
const TRANSIENT_STATUSES = new Set([408, 429, 502, 503, 504]);

/**
 * Backoff between attempts at a transient failure, jittered on use. Short,
 * because this sits underneath poll loops that carry their own deadline, and
 * jittered because the container sync fans out over every project at once.
 */
const RETRY_DELAYS_MS = [250, 750, 2000];

/** The longest a rate limit's own `Retry-After` is honoured for. Its window is a minute. */
const MAX_RETRY_AFTER_MS = 60_000;

/**
 * Methods re-sent on a transient failure from their own semantics alone. A POST
 * is re-sent only where its call site says why that is safe.
 */
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'DELETE']);

/**
 * A response body reduced to one line, for embedding in an error message.
 *
 * Gateways answer with an HTML page rather than the API's JSON, so the raw body
 * turns a one-line failure into a six-line one - and this is a message that
 * lands in the log once per project per tick while an outage lasts. Collapsing
 * the whitespace keeps the diagnosis (the status and what the page said) and
 * drops the layout.
 */
function bodySnippet(text: string, maxLength = 400): string {
	const collapsed = text.replace(/\s+/g, ' ').trim();
	return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength)}…` : collapsed;
}

/**
 * Whether a thrown request failure is worth another attempt.
 *
 * An abort is excluded in both its forms - the caller cancelling, and this
 * attempt's own timeout. Neither is a blip: the first is a decision, and
 * retrying the second would stack whole control timeouts, taking a wedged call
 * far past the deadline whoever is waiting on it is measuring against. What
 * remains out of `fetch` is a transport failure (refused, reset, DNS, TLS),
 * which is precisely what a second attempt exists for.
 */
function isRetryableFailure(error: unknown): boolean {
	if (error instanceof DaytonaApiError) return TRANSIENT_STATUSES.has(error.status);
	const name = (error as { name?: string } | null)?.name;
	return name !== 'AbortError' && name !== 'TimeoutError';
}

/**
 * How many times in a row a command's log stream may fail to make progress
 * before the run is failed. A connection that delivered anything, or that stayed
 * open for {@link LOG_STREAM_HEALTHY_MS}, resets the count: a resume continues
 * from a cursor and replays nothing, so a long quiet command may reconnect as
 * often as it needs to.
 */
const MAX_LOG_STREAM_FAILURES = 5;
const LOG_STREAM_HEALTHY_MS = 10_000;

/** How long the output of a command that has exited may stay quiet before it is over. */
const OUTPUT_DRAIN_MS = 2_000;

/**
 * How long a command is waited on inside the request that starts it. Most
 * commands Hezo runs finish well within it, which makes them one round trip.
 */
const INLINE_WAIT_MS = 15_000;

/**
 * Longest a command runs when its caller can neither cancel it nor watch it.
 *
 * Those are Hezo's own short ones: the memory and disk readings, the process
 * sweeps, provisioning steps. One that never ends would hold whatever waits on it,
 * and the periodic container sync waits on the memory reading.
 */
const COMMAND_TIMEOUT_MS = 60_000;

/** How long a channel's WebSocket has to finish its handshake. A half-open upgrade fires neither `open` nor `error`. */
const CHANNEL_CONNECT_TIMEOUT_MS = 30_000;

/**
 * How often an idle channel is pinged. The tunnel carries no bytes while the
 * agent is thinking, and idle is what an intermediary reaps, telling neither end.
 */
const CHANNEL_KEEPALIVE_MS = 20_000;

/** Largest single WebSocket message, and how much may sit unflushed behind it. */
const CHANNEL_MAX_SEND_BYTES = 64 * 1024;
const CHANNEL_SEND_HIGH_WATER_BYTES = 256 * 1024;
const CHANNEL_DRAIN_POLL_MS = 5;
/** Below git's own low-speed floor, so a clone blocked behind this channel is diagnosed here first. */
const CHANNEL_DRAIN_WARN_MS = 10_000;

/** Attempts at ending a process; see {@link DaytonaClient.endProcess}. */
const PROCESS_END_ATTEMPTS = 3;
const PROCESS_END_RETRY_MS = 500;

/** The page size asked for, and the pages followed before the listing is called unbounded. */
const SANDBOX_PAGE_SIZE = 200;
const MAX_SANDBOX_PAGES = 100;

/** The longest one request waits on an image build before asking again. */
const IMAGE_WAIT_MS = 30_000;

/**
 * Sandbox statuses the v2 API reports. Open rather than closed: an unrecognized
 * one must read as "not running" rather than fail to parse.
 */
export type DaytonaState =
	| 'queued'
	| 'pending'
	| 'assigned'
	| 'booting'
	| 'running'
	| 'pausing'
	| 'paused'
	| 'stopping'
	| 'stopped'
	| 'deleting'
	| 'deleted'
	| 'failed'
	| 'lost'
	| (string & {});

export interface DaytonaSandbox {
	id: string;
	state: DaytonaState;
	/** A start the provider accepted and has not finished; `state` can still read `stopped`. */
	startPending?: boolean;
	/** `state` is ahead of the provider's own record, and the next read may go back on it. */
	provisional?: boolean;
	labels?: Record<string, string>;
	errorReason?: string | null;
	toolboxProxyUrl?: string;
	memoryMib?: number;
	/** When the provider stops the sandbox whatever it is doing, as epoch ms. */
	lifetimeEndsAt?: number;
}

/** A sandbox as the API writes it. Only what is read here. */
interface WireSandbox {
	id: string;
	status: string;
	start_pending?: boolean | null;
	/** Rises with every change; 0 on a read that may not match the record yet. */
	version?: number;
	labels?: Record<string, string> | null;
	error?: string | null;
	last_error?: string | null;
	toolbox_proxy_url?: string | null;
	memory_mib?: number;
	lifecycle_policy?: { timeout_at?: string | null } | null;
}

function fromWire(wire: WireSandbox): DaytonaSandbox {
	const endsAt = Date.parse(wire.lifecycle_policy?.timeout_at ?? '');
	return {
		id: wire.id,
		state: wire.status,
		startPending: wire.start_pending ?? false,
		provisional: wire.version === 0,
		labels: wire.labels ?? undefined,
		errorReason: wire.error ?? wire.last_error ?? null,
		toolboxProxyUrl: wire.toolbox_proxy_url ?? undefined,
		memoryMib: wire.memory_mib,
		lifetimeEndsAt: Number.isNaN(endsAt) ? undefined : endsAt,
	};
}

export interface DaytonaImage {
	id: string;
	status: string;
	error?: string | null;
}

/** When the provider acts on a sandbox by itself. Both actions stop it and keep its disk. */
export interface DaytonaLifecycle {
	/** Wall-clock seconds from each start. The provider has no "never". */
	lifetimeSeconds: number;
	idleSeconds: number;
}

export interface CreateSandboxSpec {
	imageId: string;
	labels?: Record<string, string>;
	env?: Record<string, string>;
	/** Physical cores. **One core is two vCPUs**, and Hezo sizes in vCPUs. */
	cores: number;
	memoryMib?: number;
	diskMib: number;
	lifecycle: DaytonaLifecycle;
	/** How long the provider may take to bring it up before it fails the create itself. */
	createTimeoutSeconds: number;
}

/** One command, as the process API takes it: argv, env and user are its own fields. */
export interface DaytonaCommand {
	argv: string[];
	env?: Record<string, string>;
	user?: string;
	cwd?: string;
}

export interface DaytonaExecOptions {
	signal?: AbortSignal;
	/**
	 * Upper bound on the whole command. Left out, a command with neither a signal
	 * nor a sink gets {@link COMMAND_TIMEOUT_MS}; any other is its caller's to end.
	 */
	timeoutMs?: number;
	/** Receives output as it arrives. Without it the output is returned. */
	onChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void | Promise<void>;
}

export interface DaytonaExecResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

function daytonaFailure(message: string, status: number, body: string): Error {
	return isUnreachable(status, body)
		? new ContainerUnreachableError(message)
		: new DaytonaApiError(message, status, body);
}

/**
 * Whether a toolbox call never got as far as the sandbox.
 *
 * Read from the envelope's `source`, because the status alone is ambiguous: the
 * toolbox's own 404 is "no such file", and the proxy in front of it answers 404
 * for a sandbox that is gone, 409 for one that is stopped and 502 for one on its
 * way down (all measured).
 */
function isUnreachable(status: number, body: string): boolean {
	const { source } = errorEnvelope(body);
	return source === 'DAYTONA_PROXY' && UNREACHABLE_STATUSES.has(status);
}

const UNREACHABLE_STATUSES = new Set([404, 409, 502]);

/** The fields read from the API's JSON error envelope; empty for anything else. */
function errorEnvelope(body: string): { code?: string; source?: string; message?: string } {
	try {
		const parsed: unknown = JSON.parse(body);
		return parsed && typeof parsed === 'object' ? parsed : {};
	} catch {
		return {};
	}
}

export class DaytonaApiError extends Error {
	readonly code: string;
	constructor(
		message: string,
		readonly status: number,
		readonly body: string,
	) {
		super(message);
		this.name = 'DaytonaApiError';
		this.code = errorEnvelope(body).code ?? '';
	}
}

/**
 * The slice of Daytona's API the engine drives, so a test supplies a complete
 * implementation instead of a partial object cast through `unknown`.
 */
export interface DaytonaApi {
	ping(): Promise<boolean>;
	/** Have the image for this Dockerfile text built, or find the one already built from it. */
	ensureImage(dockerfile: string): Promise<DaytonaImage>;
	/** Look at an image, holding the request a while for it to be ready. */
	waitForImage(id: string): Promise<DaytonaImage>;
	createSandbox(spec: CreateSandboxSpec): Promise<DaytonaSandbox>;
	getSandbox(id: string): Promise<DaytonaSandbox | null>;
	listSandboxes(labels?: Record<string, string>): Promise<{ items: DaytonaSandbox[] }>;
	start(id: string, queueTimeoutSeconds: number): Promise<void>;
	stop(id: string): Promise<void>;
	destroy(id: string): Promise<void>;
	/** Restart the lifetime countdown, returning the new deadline. */
	renewLifetime(id: string, lifecycle: DaytonaLifecycle): Promise<number | undefined>;
	execute(
		sandbox: DaytonaSandbox,
		command: DaytonaCommand,
		opts?: DaytonaExecOptions,
	): Promise<DaytonaExecResult>;
	openChannel(sandbox: DaytonaSandbox, command: DaytonaCommand): Promise<DaytonaChannel>;

	// ---- files -------------------------------------------------------------
	listFiles(sandbox: DaytonaSandbox, path: string): Promise<DaytonaFileEntry[]>;
	downloadFile(sandbox: DaytonaSandbox, path: string): Promise<Uint8Array | null>;
	/** Metadata for one path, or null when it is not there. Answers for a directory too. */
	statFile(sandbox: DaytonaSandbox, path: string): Promise<DaytonaFileEntry | null>;
	uploadFile(
		sandbox: DaytonaSandbox,
		path: string,
		content: Uint8Array,
		mode?: number,
	): Promise<void>;
	createFolder(sandbox: DaytonaSandbox, path: string, mode?: number): Promise<void>;
	/**
	 * Delete a path. `recursive` is required for a directory - without it the API
	 * refuses with a 400 rather than deleting what it can.
	 */
	deleteFile(sandbox: DaytonaSandbox, path: string, opts?: { recursive?: boolean }): Promise<void>;
}

/** One entry from the toolbox directory listing. */
export interface DaytonaFileEntry {
	name: string;
	path: string;
	size: number;
	isDir: boolean;
	/** Octal string, e.g. `0644`. */
	permissions?: string;
}

/** A raw bidirectional byte channel to one process in a sandbox. */
export interface DaytonaChannel {
	send(data: Uint8Array): void;
	onData(handler: (chunk: Uint8Array) => void): void;
	onClose(handler: () => void): void;
	close(): void;
}

/** A process record, as create and get answer it. */
interface WireProcess {
	id: string;
	state: string;
	exitCode?: number | null;
	signal?: string | null;
	reason?: string | null;
	truncatedHead?: boolean;
	logs?: {
		frames: { channel: string; cursor: string; data: string }[];
		nextCursor?: string | null;
		eof?: boolean;
		truncatedHead?: boolean;
	} | null;
}

/**
 * Waits for one line on stdin, then becomes the command.
 *
 * Output a process writes before anything is attached to it is not replayed on
 * the socket, and a tunnel client announces itself in its first bytes. Held at
 * this gate, it cannot write until the socket is open and says so. A POSIX
 * `read` takes a pipe one byte at a time, so nothing after the newline is lost.
 *
 * stderr goes to a file because the socket carries both streams with nothing
 * telling them apart, and a framed protocol survives no stray byte.
 */
export function gatedChannelArgv(argv: readonly string[], stderrPath: string): string[] {
	const gate = 'err=$1; shift; IFS= read -r _ && exec "$@" 2>"$err"';
	return ['sh', '-c', gate, 'sh', stderrPath, ...argv];
}

/** The exit code a shell would report. The API leaves it out when a signal ended the process. */
function exitCodeOf(process: WireProcess): number {
	if (typeof process.exitCode === 'number') return process.exitCode;
	return (process.signal && SIGNAL_EXIT_CODES[process.signal]) || 1;
}

const SIGNAL_EXIT_CODES: Record<string, number> = {
	SIGHUP: 129,
	SIGINT: 130,
	SIGABRT: 134,
	SIGKILL: 137,
	SIGSEGV: 139,
	SIGTERM: 143,
};

/** What a shell exits with for a command it cannot find, and for one it cannot run. */
const EXIT_NOT_FOUND = 127;
const EXIT_NOT_RUNNABLE = 126;

/**
 * Thin REST client for Daytona v2: the control plane, and the per-sandbox
 * **toolbox** on a regional host the sandbox record names.
 *
 * Deliberately not the official SDK: the surface Hezo needs is small, and a
 * hand-rolled client keeps the dependency out of the single-binary build and
 * makes the error shapes ours to map.
 */
export class DaytonaClient implements DaytonaApi {
	private readonly retryDelaysMs: number[];

	constructor(
		private readonly apiKey: string,
		private readonly apiUrl: string = DEFAULT_DAYTONA_API_URL,
		/** Test hook: overrides the transient-failure backoff so specs don't sleep. */
		opts: { retryDelaysMs?: number[] } = {},
	) {
		this.retryDelaysMs = opts.retryDelaysMs ?? RETRY_DELAYS_MS;
	}

	/**
	 * The one HTTP attempt loop every non-streaming call goes through.
	 *
	 * It owns exactly three things - the auth header, a **per-attempt** timeout,
	 * and the transient retry - and deliberately does not interpret the result.
	 * "Not ok" means something different at every endpoint here (a 404 from
	 * `files` is an answer, a 404 from the control plane is not; a 400 from
	 * process create can mean the command does not exist), so the response is handed back
	 * for the caller to read. On give-up that means the caller raises its own
	 * named error carrying the transient status, exactly as it did before there
	 * was a retry at all.
	 *
	 * The timeout is minted per attempt rather than shared: one signal created
	 * outside the loop is already counting down when the second attempt starts,
	 * and would abort it instantly. A caller's own signal is combined with it, so
	 * supplying a cancel never costs the call its upper bound.
	 */
	private async send(
		method: string,
		url: string,
		init: {
			body?: BodyInit;
			headers?: Record<string, string>;
			timeoutMs?: number;
			/**
			 * A caller-owned cancel, combined with the per-attempt timeout rather
			 * than replacing it. Replacing it left every signalled call unbounded,
			 * and those are exactly the calls a run makes while holding a container
			 * and the credential lock.
			 */
			signal?: AbortSignal;
			/** Overrides the method-derived default. */
			retry?: boolean;
		} = {},
	): Promise<Response> {
		const retry = init.retry ?? IDEMPOTENT_METHODS.has(method.toUpperCase());
		const delays = retry ? this.retryDelaysMs : [];

		for (let attempt = 0; ; attempt++) {
			let failure: unknown;
			let waitMs = 0;
			try {
				const res = await fetch(url, {
					method,
					headers: { Authorization: `Bearer ${this.apiKey}`, ...init.headers },
					body: init.body,
					signal: combineAbortSignals(
						init.signal,
						AbortSignal.timeout(init.timeoutMs ?? CONTROL_TIMEOUT_MS),
					),
				});
				if (res.ok || !TRANSIENT_STATUSES.has(res.status)) {
					if (attempt > 0) {
						log.debug(`${method} ${url} recovered on attempt ${attempt + 1}`);
					}
					return res;
				}
				if (attempt >= delays.length) return res;
				// Read rather than abandoned: an unread body holds its connection open,
				// and this path runs on every sync tick during an outage.
				const text = await res.text().catch(() => '');
				// A 429 for a full account is an answer. Only the rate limit passes.
				if (errorEnvelope(text).code === 'LIMIT_EXCEEDED') {
					return new Response(text, { status: res.status, headers: res.headers });
				}
				failure = new DaytonaApiError(`transient ${res.status}`, res.status, text);
				const asked = Number(res.headers.get('Retry-After')) * 1000;
				if (asked > 0) waitMs = Math.min(asked, MAX_RETRY_AFTER_MS);
			} catch (e) {
				if (attempt >= delays.length || !isRetryableFailure(e)) throw e;
				failure = e;
			}
			const base = delays[attempt];
			await new Promise((r) => setTimeout(r, Math.max(waitMs, base) + Math.random() * base * 0.5));
			log.debug(
				`${method} ${url} retrying after ${(failure as Error).message} ` +
					`(attempt ${attempt + 2}/${delays.length + 1})`,
			);
		}
	}

	private async request<T>(
		method: string,
		path: string,
		body?: unknown,
		opts: { timeoutMs?: number; retry?: boolean } = {},
	): Promise<T> {
		const res = await this.send(method, `${this.apiUrl}${path}`, {
			...(body === undefined ? {} : { headers: JSON_HEADERS }),
			body: body === undefined ? undefined : JSON.stringify(body),
			timeoutMs: opts.timeoutMs,
			retry: opts.retry,
		});
		const text = await res.text();
		if (!res.ok) {
			const hint =
				res.status === 403
					? ' (the API key is likely missing a permission - Hezo needs read, write and delete on sandboxes, and read and write on images)'
					: '';
			throw daytonaFailure(
				`Daytona ${method} ${path} failed (${res.status})${hint}: ${bodySnippet(text)}`,
				res.status,
				text,
			);
		}
		if (text.trim() === '') return undefined as T;
		return JSON.parse(text) as T;
	}

	// ---- control plane -----------------------------------------------------

	async ping(): Promise<boolean> {
		try {
			await this.request('GET', '/sandboxes/search?limit=1', undefined, { timeoutMs: 10_000 });
			return true;
		} catch (e) {
			log.warn(`Daytona ping failed: ${(e as Error).message}`);
			return false;
		}
	}

	/**
	 * Safe to re-send: the API answers the same text with the image it already
	 * has. The image is anonymous, so the provider deletes it after a week without
	 * a sandbox created from it, and the next create builds it again.
	 */
	ensureImage(dockerfile: string): Promise<DaytonaImage> {
		return this.request<DaytonaImage>('POST', '/images', { dockerfile }, { retry: true });
	}

	waitForImage(id: string): Promise<DaytonaImage> {
		return this.request<DaytonaImage>(
			'GET',
			`/images/${encodeURIComponent(id)}?wait=ready&timeout_ms=${IMAGE_WAIT_MS}`,
		);
	}

	async createSandbox(spec: CreateSandboxSpec): Promise<DaytonaSandbox> {
		// Reserved and maximum are set alike: the size is what the run was planned
		// against, and left out the maximum is 16 cores and all the memory a sandbox
		// may have.
		const created = await this.request<WireSandbox>(
			'POST',
			'/sandboxes',
			{
				image: spec.imageId,
				// Without this the provider deletes the disk when the sandbox stops.
				persistent: true,
				labels: spec.labels,
				env: spec.env,
				cpu: spec.cores,
				cores_max: spec.cores,
				memory_mib: spec.memoryMib,
				memory_max_mib: spec.memoryMib,
				disk_mib: spec.diskMib,
				disk_max_mib: spec.diskMib,
				lifecycle_policy: lifecycleBody(spec.lifecycle),
				create_timeout_seconds: spec.createTimeoutSeconds,
				wait_seconds: 0,
				idempotency_key: randomBytes(16).toString('hex'),
			},
			// Billable, and still safe to re-send: the key above makes a request that
			// already landed answer with the sandbox it made.
			{ retry: true },
		);
		return fromWire(created);
	}

	async getSandbox(id: string): Promise<DaytonaSandbox | null> {
		try {
			const wire = await this.request<WireSandbox>('GET', `/sandboxes/${encodeURIComponent(id)}`);
			// A deleted sandbox stays readable for a while, and to every caller here
			// that is a sandbox that is gone.
			return wire.status === 'deleted' ? null : fromWire(wire);
		} catch (e) {
			if (e instanceof DaytonaApiError && e.status === 404) return null;
			throw e;
		}
	}

	/**
	 * Every sandbox matching the labels, followed to the last page. Bounded, and
	 * loudly: a truncated sweep that says nothing reads like a complete one, while
	 * everything past the cut keeps billing.
	 */
	async listSandboxes(labels?: Record<string, string>): Promise<{ items: DaytonaSandbox[] }> {
		const items: DaytonaSandbox[] = [];
		let cursor: string | null = null;
		for (let page = 0; page < MAX_SANDBOX_PAGES; page++) {
			const query = new URLSearchParams({ limit: String(SANDBOX_PAGE_SIZE) });
			if (labels) query.set('labels', JSON.stringify(labels));
			if (cursor) query.set('cursor', cursor);
			const res: { sandboxes?: WireSandbox[]; next_cursor?: string | null } = await this.request<{
				sandboxes?: WireSandbox[];
				next_cursor?: string | null;
			}>('GET', `/sandboxes/search?${query}`);
			// The search index trails a deletion briefly.
			items.push(...(res.sandboxes ?? []).filter((s) => s.status !== 'deleted').map(fromWire));
			cursor = res.next_cursor ?? null;
			if (!cursor) return { items };
		}
		log.warn(
			`listSandboxes stopped at ${MAX_SANDBOX_PAGES} pages (${items.length} sandboxes) with a cursor still pending; ` +
				'anything past this point is not swept and will keep billing',
		);
		return { items };
	}

	start(id: string, queueTimeoutSeconds: number): Promise<void> {
		return this.request('POST', `/sandboxes/${encodeURIComponent(id)}/start`, {
			queue_timeout_seconds: queueTimeoutSeconds,
		});
	}

	stop(id: string): Promise<void> {
		return this.request('POST', `/sandboxes/${encodeURIComponent(id)}/stop`);
	}

	async destroy(id: string): Promise<void> {
		try {
			await this.request('DELETE', `/sandboxes/${encodeURIComponent(id)}`);
		} catch (e) {
			if (e instanceof DaytonaApiError && e.status === 404) return;
			throw e;
		}
	}

	async renewLifetime(id: string, lifecycle: DaytonaLifecycle): Promise<number | undefined> {
		const res = await this.request<Pick<WireSandbox, 'lifecycle_policy'>>(
			'PATCH',
			`/sandboxes/${encodeURIComponent(id)}/lifecycle-policy`,
			lifecycleBody(lifecycle),
			// Setting the same policy twice only moves the deadline later again.
			{ retry: true },
		);
		const endsAt = Date.parse(res.lifecycle_policy?.timeout_at ?? '');
		return Number.isNaN(endsAt) ? undefined : endsAt;
	}

	// ---- processes ---------------------------------------------------------

	/** The base every toolbox call for this sandbox hangs off. */
	private async toolboxBase(sandbox: DaytonaSandbox): Promise<string> {
		const proxy = sandbox.toolboxProxyUrl ?? (await this.getSandbox(sandbox.id))?.toolboxProxyUrl;
		if (!proxy) {
			throw new ContainerUnreachableError(
				`Daytona gave no toolbox address for sandbox ${sandbox.id}, so nothing can be run in it`,
			);
		}
		return `${proxy}/${sandbox.id}`;
	}

	/** Run a command to completion. A run that is given up on is ended in the sandbox too. */
	async execute(
		sandbox: DaytonaSandbox,
		command: DaytonaCommand,
		opts: DaytonaExecOptions = {},
	): Promise<DaytonaExecResult> {
		const base = await this.toolboxBase(sandbox);
		const timeoutMs =
			opts.timeoutMs ?? (opts.signal || opts.onChunk ? undefined : COMMAND_TIMEOUT_MS);
		const signal = combineAbortSignals(
			opts.signal,
			timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs),
		);
		// A streamed command must not wait for its own end before its first byte.
		const inline = opts.onChunk ? '' : `?waitMs=${INLINE_WAIT_MS}&logs=base64`;
		const tag = `hezo-${randomBytes(8).toString('hex')}`;
		let text: string;
		let res: Response;
		try {
			// Never retried: a request that landed would run the command a second time.
			res = await this.send('POST', `${base}/processes${inline}`, {
				headers: JSON_HEADERS,
				body: JSON.stringify({ kind: 'exec', tag, ...command }),
				signal,
			});
			text = await res.text();
		} catch (e) {
			// Cut off before the answer, so there is no id to end and the command may
			// well be running. The tag reaches it.
			await this.killByTag(base, tag);
			throw e;
		}
		if (!res.ok) {
			const failed = commandNeverStarted(res.status, text);
			if (failed) {
				await opts.onChunk?.({ stream: 'stderr', text: failed.stderr });
				return opts.onChunk ? { ...failed, stderr: '' } : failed;
			}
			throw daytonaFailure(
				`Daytona could not start a command (${res.status}): ${bodySnippet(text)}`,
				res.status,
				text,
			);
		}
		const started = JSON.parse(text) as WireProcess;
		const processUrl = `${base}/processes/${encodeURIComponent(started.id)}`;
		try {
			const output = new ProcessOutput(opts.onChunk);
			const page = started.logs;
			if (page) {
				if (page.truncatedHead || started.truncatedHead) throw outputDropped();
				for (const frame of page.frames) await output.push(frame.channel, frame.data);
			}
			const finished =
				page?.eof && started.state === 'terminal'
					? started
					: await this.followProcess(processUrl, page?.nextCursor ?? null, output, signal);
			await output.end();
			return { exitCode: exitCodeOf(finished), stdout: output.stdout, stderr: output.stderr };
		} catch (e) {
			// A command outlives the connection reading it, so one given up on would go
			// on working in a container the pool has handed to the next run. Awaited for
			// the same reason. A command that finished is left alone: its record expires
			// by itself, and ending it could take a service it left running with it.
			await this.endProcess(processUrl).catch((err) => {
				log.warn(`could not end process ${started.id}: ${(err as Error).message}`);
			});
			throw e;
		}
	}

	private async killByTag(base: string, tag: string): Promise<void> {
		try {
			const res = await this.send('POST', `${base}/processes:kill`, {
				headers: JSON_HEADERS,
				body: JSON.stringify({ tag }),
				retry: true,
			});
			if (!res.ok) throw new Error(`${res.status}: ${bodySnippet(await res.text())}`);
		} catch (e) {
			log.warn(`could not end the command tagged ${tag}: ${(e as Error).message}`);
		}
	}

	/**
	 * Follow a process's log to its end, resuming from the last cursor when the
	 * stream drops, and return the final record.
	 *
	 * The stream is open for the whole command and drops for reasons that are not
	 * the command's: an intermediary, or Bun's own fetch idle timeout (see
	 * `.dev/bun-issues.md`). The API sends a comment every 15 seconds and resumes
	 * exactly from a cursor.
	 *
	 * **Dropped output is a failure, never a gap.** The provider keeps a bounded
	 * log per process and, for a reader that falls behind it, skips ahead and says
	 * so in a `warning` event (measured: 40 MB written in under a second lost 16).
	 *
	 * The stream stays open past the command's own end for as long as anything it
	 * started still holds its output (measured), so a service left in the
	 * background would hold the run open with it. Once the command has exited, the
	 * rest is read until it goes quiet.
	 */
	private async followProcess(
		processUrl: string,
		from: string | null,
		output: ProcessOutput,
		signal: AbortSignal | undefined,
	): Promise<WireProcess> {
		let cursor = from;
		let failures = 0;
		for (;;) {
			const openedAt = Date.now();
			let progressed = false;
			let cause: unknown;
			let final: WireProcess | undefined;
			const settled = new AbortController();
			let drain: ReturnType<typeof setTimeout> | undefined;
			const armDrain = () => {
				clearTimeout(drain);
				drain = setTimeout(() => settled.abort(), OUTPUT_DRAIN_MS);
			};
			try {
				const query = new URLSearchParams({ follow: 'true', encoding: 'base64' });
				if (cursor) query.set('cursor', cursor);
				const res = await fetch(`${processUrl}/logs?${query}`, {
					headers: { Authorization: `Bearer ${this.apiKey}` },
					signal: combineAbortSignals(signal, settled.signal),
				});
				if (!res.ok) {
					const text = await res.text();
					if (errorEnvelope(text).code === 'CURSOR_EXPIRED') throw outputDropped();
					if (!TRANSIENT_STATUSES.has(res.status)) {
						throw daytonaFailure(
							`Daytona command log stream failed (${res.status}): ${bodySnippet(text)}`,
							res.status,
							text,
						);
					}
					throw new DaytonaApiError(`transient ${res.status}`, res.status, text);
				}
				for await (const event of readServerSentEvents(res)) {
					if (event.name === 'log') {
						const frame = JSON.parse(event.data) as { channel: string; data: string };
						await output.push(frame.channel, frame.data);
						// Moved only once the frame is delivered, so a drop between the two
						// cannot skip it.
						if (event.id) cursor = event.id;
						progressed = true;
						if (final) armDrain();
					} else if (event.name === 'state') {
						const state = JSON.parse(event.data) as WireProcess;
						if (state.state === 'terminal') {
							final = state;
							armDrain();
						}
					} else if (event.name === 'warning') {
						throw outputDropped();
					} else if (event.name === 'eof') {
						return final ?? (await this.readProcess(processUrl));
					}
				}
			} catch (e) {
				if (final && settled.signal.aborted && !signal?.aborted) return final;
				if (signal?.aborted || e instanceof ExecStreamLostError) throw e;
				if (output.sinkFailure) throw output.sinkFailure;
				if (e instanceof ContainerUnreachableError) throw e;
				if (e instanceof DaytonaApiError && !TRANSIENT_STATUSES.has(e.status)) throw e;
				cause = e;
			} finally {
				clearTimeout(drain);
			}
			if (progressed || Date.now() - openedAt >= LOG_STREAM_HEALTHY_MS) failures = 0;
			failures += 1;
			if (failures > MAX_LOG_STREAM_FAILURES) {
				throw new ExecStreamLostError('Daytona process log', { cause });
			}
			log.debug(`log stream dropped; resuming (${failures}/${MAX_LOG_STREAM_FAILURES})`);
			const base = this.retryDelaysMs[Math.min(failures, this.retryDelaysMs.length) - 1] ?? 0;
			await new Promise((r) => setTimeout(r, base + Math.random() * base * 0.5));
		}
	}

	private async readProcess(processUrl: string): Promise<WireProcess> {
		const res = await this.send('GET', processUrl);
		const text = await res.text();
		if (!res.ok) {
			throw daytonaFailure(
				`Daytona process record fetch failed (${res.status}): ${bodySnippet(text)}`,
				res.status,
				text,
			);
		}
		return JSON.parse(text) as WireProcess;
	}

	/**
	 * Kill a process and everything it started, and forget its log.
	 *
	 * One delete does all three (measured, with a background child). It is the only
	 * thing that ends a process whose socket has closed, and a tunnel client left
	 * alive holds the container's loopback ports against the next run, so a failure
	 * is retried past what a single request already retries.
	 */
	private async endProcess(processUrl: string): Promise<void> {
		for (let attempt = 1; ; attempt++) {
			try {
				const res = await this.send('DELETE', processUrl);
				if (res.ok || res.status === 404) return;
				const text = await res.text();
				throw daytonaFailure(
					`Daytona process delete failed (${res.status}): ${bodySnippet(text)}`,
					res.status,
					text,
				);
			} catch (e) {
				if (attempt >= PROCESS_END_ATTEMPTS) throw e;
				await new Promise((r) => setTimeout(r, PROCESS_END_RETRY_MS * attempt));
			}
		}
	}

	/**
	 * Start a command and hand back a byte channel to its stdin and stdout. The
	 * command is expected to be wrapped by {@link gatedChannelArgv}; the newline
	 * that opens its gate is sent here once the socket is up.
	 */
	async openChannel(sandbox: DaytonaSandbox, command: DaytonaCommand): Promise<DaytonaChannel> {
		const base = await this.toolboxBase(sandbox);
		const res = await this.send('POST', `${base}/processes`, {
			headers: JSON_HEADERS,
			// The tunnel can carry gigabytes, and nothing reads them back from a log.
			body: JSON.stringify({ kind: 'exec', ...command, stdin: 'open', keepLogs: 'none' }),
		});
		const text = await res.text();
		if (!res.ok) {
			throw daytonaFailure(
				`Daytona could not start a channel's command (${res.status}): ${bodySnippet(text)}`,
				res.status,
				text,
			);
		}
		const { id } = JSON.parse(text) as WireProcess;
		const processUrl = `${base}/processes/${encodeURIComponent(id)}`;
		const socket = new WebSocket(`${processUrl.replace(/^http/, 'ws')}/attach`, {
			headers: { Authorization: `Bearer ${this.apiKey}` },
		} as unknown as string[]);
		socket.binaryType = 'arraybuffer';

		const connected = Promise.withResolvers<void>();
		const connectTimer = setTimeout(() => {
			connected.reject(
				new Error(`Daytona channel did not connect within ${CHANNEL_CONNECT_TIMEOUT_MS}ms`),
			);
		}, CHANNEL_CONNECT_TIMEOUT_MS);
		socket.onopen = () => connected.resolve();
		socket.onerror = () => connected.reject(new Error('Daytona channel connect failed'));
		socket.onclose = () => connected.reject(new Error('Daytona channel closed while connecting'));
		try {
			await connected.promise;
		} catch (e) {
			socket.close();
			await this.endProcess(processUrl).catch(() => undefined);
			throw e;
		} finally {
			clearTimeout(connectTimer);
		}

		let closed = false;
		let onData: ((chunk: Uint8Array) => void) | undefined;
		const closeHandlers: (() => void)[] = [];
		// Bytes and an end that arrive before the caller has registered for them are
		// held, not dropped: the gate opens below, before this method returns.
		const early: Uint8Array[] = [];
		const keepalive = setInterval(() => {
			(socket as unknown as { ping?: () => void }).ping?.();
		}, CHANNEL_KEEPALIVE_MS);
		(keepalive as unknown as { unref?: () => void }).unref?.();
		const ended = () => {
			if (closed) return;
			closed = true;
			clearInterval(keepalive);
			for (const handler of closeHandlers) handler();
		};
		socket.onclose = ended;
		socket.onerror = () => {
			if (closed) return;
			log.warn(`Daytona channel ${id} errored; treating it as closed`);
			ended();
		};
		socket.onmessage = (event) => {
			const chunk = channelBytes(event.data);
			if (chunk === null) {
				// Text has been through a UTF-8 decode, so it cannot be protocol bytes.
				log.warn(`Daytona channel ${id} delivered a text message; ignoring it`);
				return;
			}
			if (onData) onData(chunk);
			else early.push(chunk);
		};
		socket.send('\n');

		// Writes go through one chain so their pieces never interleave, and wait for
		// the socket to drain: `send` queues without bound.
		let sendChain: Promise<void> = Promise.resolve();
		const buffered = () => (socket as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0;
		const sendPaced = (data: Uint8Array) => {
			sendChain = sendChain
				.then(async () => {
					for (const piece of chunkPayload(data, CHANNEL_MAX_SEND_BYTES)) {
						if (closed) return;
						socket.send(piece as Uint8Array<ArrayBuffer>);
						const waitStarted = Date.now();
						let reported = false;
						while (!closed && buffered() > CHANNEL_SEND_HIGH_WATER_BYTES) {
							await new Promise((r) => setTimeout(r, CHANNEL_DRAIN_POLL_MS));
							// No ceiling, because the alternative is dropping bytes the framing
							// layer has counted - so a long wait says so instead.
							if (!reported && Date.now() - waitStarted > CHANNEL_DRAIN_WARN_MS) {
								reported = true;
								log.warn(
									`Daytona channel ${id} has waited ${Math.round((Date.now() - waitStarted) / 1000)}s ` +
										`for the socket to drain (${buffered()} byte(s) still queued); the far end is not reading`,
								);
							}
						}
					}
				})
				.catch((e) => {
					// The channel is gone, which `onclose` carries to the caller.
					log.warn(`Daytona channel ${id} write failed: ${(e as Error).message}`);
				});
		};

		return {
			send: sendPaced,
			onData: (handler) => {
				onData = handler;
				for (const chunk of early.splice(0)) handler(chunk);
			},
			onClose: (handler) => {
				if (closed) handler();
				else closeHandlers.push(handler);
			},
			close: () => {
				socket.close();
				ended();
				// Closing the socket leaves the process running (measured). Backgrounded:
				// this is the run's exit path.
				trackBackground(
					this.endProcess(processUrl).catch((e) => {
						log.error(
							`could not end channel process ${id} after retries: ${(e as Error).message} - ` +
								'its client may still hold the tunnel ports on this container',
						);
					}),
				);
			},
		};
	}

	// ---- files -------------------------------------------------------------

	private async fileRequest(
		sandbox: DaytonaSandbox,
		method: string,
		path: string,
		init: { body?: BodyInit; missingOk?: boolean } = {},
	): Promise<Response> {
		const base = await this.toolboxBase(sandbox);
		// Reads and deletes carry the method default and retry; an upload does not,
		// since a re-sent write is a second write.
		const res = await this.send(method, `${base}${path}`, {
			body: init.body,
			timeoutMs: FILE_TIMEOUT_MS,
		});
		if (!res.ok) {
			const text = await res.text();
			// Absence is an answer only where the caller asked about it, and only from
			// the sandbox: the same status for a sandbox that is gone must not read as
			// "no such file". A write that met one has not happened.
			if (init.missingOk && res.status === 404 && !isUnreachable(res.status, text)) return res;
			throw daytonaFailure(
				`Daytona file ${method} ${path} failed (${res.status}): ${bodySnippet(text, 300)}`,
				res.status,
				text,
			);
		}
		return res;
	}

	async listFiles(sandbox: DaytonaSandbox, path: string): Promise<DaytonaFileEntry[]> {
		const res = await this.fileRequest(sandbox, 'GET', `/files?path=${encodeURIComponent(path)}`, {
			missingOk: true,
		});
		if (!res.ok) return [];
		const body = (await res.json()) as DaytonaFileEntry[] | null;
		return Array.isArray(body) ? body : [];
	}

	async downloadFile(sandbox: DaytonaSandbox, path: string): Promise<Uint8Array | null> {
		const res = await this.fileRequest(
			sandbox,
			'GET',
			`/files/download?path=${encodeURIComponent(path)}`,
			{ missingOk: true },
		);
		// A missing file is not an error here - `SandboxFiles.exists` is built on
		// it, and every read-back call site treats absence as "nothing to recover".
		if (!res.ok) return null;
		return new Uint8Array(await res.arrayBuffer());
	}

	async uploadFile(
		sandbox: DaytonaSandbox,
		path: string,
		content: Uint8Array,
		mode?: number,
	): Promise<void> {
		const form = new FormData();
		// The field name is `file`; the filename is ignored in favour of `?path=`.
		form.append('file', new Blob([content as BlobPart]), basename(path));
		await this.fileRequest(sandbox, 'POST', `/files/upload?path=${encodeURIComponent(path)}`, {
			body: form,
		});
		// Uploads land 0644 owned by root regardless of the caller, so a mode that
		// matters - a credential file the agent must not read, a config it must -
		// is applied as a second call rather than assumed.
		if (mode !== undefined) await this.setPermissions(sandbox, path, mode);
	}

	/** Sets the mode on a directory that already exists too, so ask only for one that does not. */
	async createFolder(sandbox: DaytonaSandbox, path: string, mode = 0o755): Promise<void> {
		await this.fileRequest(
			sandbox,
			'POST',
			`/files/folder?path=${encodeURIComponent(path)}&mode=${mode.toString(8)}`,
		);
	}

	/**
	 * Metadata for one path. Unlike `files/download` this answers for a directory
	 * as well as a file, which is what makes it the right primitive for an
	 * existence check - downloading a directory is a 400, not a "no".
	 */
	async statFile(sandbox: DaytonaSandbox, path: string): Promise<DaytonaFileEntry | null> {
		const res = await this.fileRequest(
			sandbox,
			'GET',
			`/files/info?path=${encodeURIComponent(path)}`,
			{ missingOk: true },
		);
		if (!res.ok) return null;
		return (await res.json()) as DaytonaFileEntry;
	}

	async deleteFile(
		sandbox: DaytonaSandbox,
		path: string,
		opts: { recursive?: boolean } = {},
	): Promise<void> {
		// A non-empty directory is refused outright without this - "cannot delete
		// directory without recursive flag", measured - so a scrub that omitted it
		// left the whole tree in place while looking like it had worked.
		const recursive = opts.recursive ? '&recursive=true' : '';
		await this.fileRequest(
			sandbox,
			'DELETE',
			`/files?path=${encodeURIComponent(path)}${recursive}`,
			{ missingOk: true },
		);
	}

	private async setPermissions(sandbox: DaytonaSandbox, path: string, mode: number): Promise<void> {
		await this.fileRequest(
			sandbox,
			'POST',
			`/files/permissions?path=${encodeURIComponent(path)}&mode=${mode.toString(8).padStart(3, '0')}`,
		);
	}
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function lifecycleBody(lifecycle: DaytonaLifecycle): Record<string, unknown> {
	return {
		timeout_seconds: lifecycle.lifetimeSeconds,
		on_timeout: 'stop',
		idle_expiry_seconds: lifecycle.idleSeconds,
		on_idle_timeout: 'stop',
		// Left out, the project's own default applies, and with it on, a stray read of
		// a stopped sandbox would start it and its billing.
		wake_on_request: false,
	};
}

function outputDropped(): ExecStreamLostError {
	return new ExecStreamLostError(
		'Daytona process log (the command wrote faster than its output could be read, and the provider discarded some)',
	);
}

/**
 * The result of a command the sandbox could not launch, or null when the request
 * failed for any other reason. A shell answers a missing program with an exit
 * code, and callers probe for tools that way; the API answers with a 400.
 */
function commandNeverStarted(status: number, body: string): DaytonaExecResult | null {
	const { code, message = 'the command did not start' } = errorEnvelope(body);
	if (status !== 400 || code !== 'PROCESS_START_FAILED') return null;
	return {
		exitCode: /^spawn failed: No such file/i.test(message) ? EXIT_NOT_FOUND : EXIT_NOT_RUNNABLE,
		stdout: '',
		stderr: `${message}\n`,
	};
}

/** A channel message's bytes, or null for text. Any other type is refused by name. */
export function channelBytes(data: unknown): Uint8Array | null {
	if (typeof data === 'string') return null;
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	if (ArrayBuffer.isView(data)) {
		return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	}
	throw new Error(
		`Daytona channel delivered an unsupported message type ${Object.prototype.toString.call(data)}`,
	);
}

/** Split a write into messages no larger than `maxBytes`, without copying. */
export function chunkPayload(data: Uint8Array, maxBytes: number): Uint8Array[] {
	const out: Uint8Array[] = [];
	for (let offset = 0; offset < data.byteLength; offset += maxBytes) {
		out.push(data.subarray(offset, Math.min(offset + maxBytes, data.byteLength)));
	}
	return out;
}
