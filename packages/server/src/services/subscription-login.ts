import {
	type AgentRuntime,
	type AiProvider,
	effectiveRuntime,
	type SubscriptionLoginFailure,
} from '@hezo/shared';
import { type FlowReading, PolledFlows } from '../lib/polled-flows';
import { RUNTIME_HOME_LAYOUTS } from './runtime-home';
import {
	bracketedPasteEnabled,
	buildSubscriptionLoginCodeScript,
	buildSubscriptionLoginScript,
	LOGIN_EXIT_FILE,
	LOGIN_LOG_FILE,
} from './sandbox/proc-scripts';
import type { ContainerEngine } from './sandbox/types';
import {
	type LoginChallenge,
	SUBSCRIPTION_LOGIN_DRIVERS,
	type SubscriptionLoginDriver,
} from './subscription-login-drivers';

/**
 * Driving a coding CLI's own sign-in from Hezo, so the operator can complete it
 * on whatever device they are holding.
 *
 * The CLI runs inside a container believing a local browser is available. It is
 * not: Hezo reads the challenge the CLI printed, hands it to the operator's
 * browser, and feeds back whatever that browser produced. The CLI performs its
 * own token exchange and writes its own credential file, which is read out
 * through {@link ContainerEngine.files} straight into the vault - so the
 * credential never passes through the operator's clipboard, browser or form
 * state, which is what pasting `auth.json` by hand requires today.
 *
 * **There is no port forwarding here, and there must not be.** The tunnel is
 * container-initiated and restricted to fixed target keys, deliberately, so a
 * CLI's loopback callback port can never be reached from outside. Every flow
 * this drives is one the vendor already offers without a loopback: a device code
 * the CLI polls itself, or a hosted callback page that displays a code.
 */

/** Where a flow's FIFO, log and exit file live inside the container. */
const LOGIN_BASE_DIR = '/tmp/.hezo-login';

/**
 * How long an unfinished flow survives.
 *
 * Matches the longest vendor challenge expiry (15 minutes for a Codex device
 * code) plus a minute of slack, so the flow outlives the code the operator is
 * looking at rather than expiring under them.
 */
export const LOGIN_FLOW_TTL_MS = 16 * 60_000;

/** How often the log is re-read while waiting for a challenge or a credential. */
const POLL_INTERVAL_MS = 1_000;

/**
 * How long a delivered code has to become a credential before the flow gives up
 * on it.
 *
 * A CLI that refuses a code says so on its own screen and keeps running, so
 * without this the flow waits out its whole completion timeout while the
 * operator watches a step that will never advance. The exchange itself is one
 * request - a wrong code comes back in a couple of seconds - so this is long
 * enough that only a code that was actually refused reaches it.
 */
const CODE_ACCEPT_TIMEOUT_MS = 45_000;

/** Where a live flow stands. */
export type LoginFlowState =
	| { status: 'starting' }
	| { status: 'awaiting_user'; challenge: LoginChallenge; completion: 'none' | 'code' };

/** How a flow ended. A success names the stored config and never carries the credential. */
export type LoginOutcome =
	| { status: 'succeeded'; configId: string }
	| { status: 'failed'; error: string; code: LoginFailureCode };

/**
 * Named so a caller can tell "the CLI moved" from "the operator gave up", and
 * shared so the web can render each one in the operator's own language.
 */
export type LoginFailureCode = SubscriptionLoginFailure;

export interface LoginFlow {
	readonly id: string;
	readonly provider: AiProvider;
	readonly runtime: AgentRuntime;
	/** The user this flow belongs to; re-checked on every poll. */
	readonly ownerId: string;
	readonly createdAt: number;
	state: LoginFlowState;
}

/**
 * Stores the credential a flow harvested and says how the flow ended. Supplied
 * by whoever starts the flow, because storing needs the vault and the database,
 * which this service does not hold.
 */
export type StoreLoginCredential = (credential: string, flow: LoginFlow) => Promise<LoginOutcome>;

interface FlowEntry extends LoginFlow {
	driver: SubscriptionLoginDriver;
	engine: ContainerEngine;
	containerId: string;
	dir: string;
	/** Released on every exit path - success, failure, cancel, expiry. */
	teardown: () => Promise<void>;
	store: StoreLoginCredential;
	abort: AbortController;
	/** When the operator's code reached the CLI; null until one has. */
	codeSubmittedAt: number | null;
}

export class SubscriptionLoginUnsupportedError extends Error {
	readonly code: LoginFailureCode;
	constructor(message: string, code: LoginFailureCode = 'unsupported') {
		super(message);
		this.name = 'SubscriptionLoginUnsupportedError';
		this.code = code;
	}
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const t = setTimeout(resolve, ms);
		signal.addEventListener('abort', () => {
			clearTimeout(t);
			resolve();
		});
	});
}

async function execCapture(
	engine: ContainerEngine,
	containerId: string,
	script: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const execId = await engine.execCreate(containerId, {
		Cmd: ['sh', '-c', script],
		AttachStdout: true,
		AttachStderr: true,
	});
	const { stdout, stderr } = await engine.execStart(execId);
	const { ExitCode } = await engine.execInspect(execId);
	return { exitCode: ExitCode, stdout, stderr };
}

/**
 * Which runtime a provider's guided sign-in would run on, or null when it has
 * none.
 *
 * Resolved through `effectiveRuntime` so a config pinned to an alternate CLI
 * gets that CLI's flow rather than the provider's default - the same resolution
 * the run path uses.
 */
export function loginRuntimeFor(
	provider: AiProvider,
	storedRuntime: AgentRuntime | null,
): AgentRuntime | null {
	const runtime = effectiveRuntime(provider, storedRuntime);
	if (!runtime) return null;
	return SUBSCRIPTION_LOGIN_DRIVERS[runtime] ? runtime : null;
}

/**
 * The live sign-ins, held in {@link PolledFlows}.
 *
 * Every exit path - success, each failure, cancel and expiry - settles the flow
 * there, which makes the outcome readable before the container is released.
 * Releasing a managed-backend container waits for the provider to finish
 * destroying it, and a poll landing in that wait must still find the flow.
 */
export class SubscriptionLoginService {
	private readonly flows = new PolledFlows<FlowEntry, LoginOutcome>({
		liveTtlMs: LOGIN_FLOW_TTL_MS,
		expired: () => ({
			status: 'failed',
			error: 'Sign-in expired before it was completed',
			code: 'completion_timeout',
		}),
		release: async (flow) => {
			flow.abort.abort();
			await flow.teardown();
		},
	});

	/**
	 * Launch a sign-in and return its id. The challenge is not ready yet; the
	 * caller polls {@link read} for it.
	 *
	 * The capability probe runs before anything is shown, so a CLI that no longer
	 * offers this flow fails here by name rather than as a silent hang.
	 */
	async start(opts: {
		provider: AiProvider;
		storedRuntime: AgentRuntime | null;
		ownerId: string;
		engine: ContainerEngine;
		containerId: string;
		teardown: () => Promise<void>;
		store: StoreLoginCredential;
	}): Promise<LoginFlow> {
		const { provider, storedRuntime, ownerId, engine, containerId, teardown, store } = opts;

		const runtime = effectiveRuntime(provider, storedRuntime);
		const driver = runtime ? SUBSCRIPTION_LOGIN_DRIVERS[runtime] : null;
		if (!runtime || !driver) {
			await teardown();
			throw new SubscriptionLoginUnsupportedError(
				`${runtime ?? provider} has no guided sign-in - paste the credential manually instead`,
			);
		}

		if (driver.capabilityProbe) {
			const { argv, mustContain } = driver.capabilityProbe;
			const probe = await execCapture(engine, containerId, argv.join(' ')).catch(() => null);
			if (!probe || !`${probe.stdout}${probe.stderr}`.includes(mustContain)) {
				await teardown();
				throw new SubscriptionLoginUnsupportedError(
					`the installed ${argv[0]} CLI no longer offers ${mustContain} - paste the credential manually instead`,
					'probe_failed',
				);
			}
		}

		const { id, live: entry } = this.flows.open(ownerId, (flowId) => ({
			id: flowId,
			provider,
			runtime,
			ownerId,
			createdAt: Date.now(),
			state: { status: 'starting' },
			driver,
			engine,
			containerId,
			dir: `${LOGIN_BASE_DIR}/${flowId}`,
			teardown,
			store,
			abort: new AbortController(),
			codeSubmittedAt: null,
		}));
		const { dir } = entry;
		const layout = RUNTIME_HOME_LAYOUTS[runtime];

		// The CLI's config home is the flow's own directory, so `auth-file`
		// harvesting reads exactly the path a run would later mount.
		const home = `${dir}/home`;
		const script = buildSubscriptionLoginScript({
			dir,
			argv: driver.argv,
			env: { [layout.envVarName]: home, ...driver.extraEnv },
			holdSecs: Math.ceil(LOGIN_FLOW_TTL_MS / 1000),
		});

		const launched = await execCapture(engine, containerId, `mkdir -p ${home} && ${script}`).catch(
			(e: unknown) => ({ exitCode: 1, stdout: '', stderr: String(e) }),
		);
		if (launched.exitCode !== 0) {
			await this.finish(id, {
				status: 'failed',
				error: `could not start ${driver.argv[0]}: ${launched.stderr.trim() || 'unknown error'}`,
				code: 'internal',
			});
			throw new SubscriptionLoginUnsupportedError(
				`could not start ${driver.argv[0]} in the container`,
				'internal',
			);
		}

		void this.watch(entry);
		return entry;
	}

	/** The flow's live state or its outcome, for its owner only. */
	read(id: string, ownerId: string): FlowReading<LoginFlow, LoginOutcome> | null {
		return this.flows.read(id, ownerId);
	}

	/**
	 * The containers live sign-ins are running in. No table records them, so the
	 * orphan sweep reads them here; without them a sign-in that outlasts two
	 * sweeps has its container destroyed under it.
	 */
	heldContainerIds(): string[] {
		return this.flows.liveFlows().map((flow) => flow.containerId);
	}

	/** The live flow, for its owner only. */
	private live(id: string, ownerId: string): FlowEntry | null {
		const reading = this.flows.read(id, ownerId);
		return reading && !reading.settled ? reading.live : null;
	}

	/**
	 * Deliver the operator's code to a waiting CLI.
	 *
	 * Rejected unless the flow actually asked for one - a driver whose CLI polls
	 * the vendor itself has no prompt to answer, and writing to its FIFO would
	 * put stray input in front of whatever it does read.
	 */
	async submitCode(id: string, ownerId: string, code: string): Promise<boolean> {
		const flow = this.live(id, ownerId);
		if (!flow) return false;
		if (flow.state.status !== 'awaiting_user' || flow.driver.completion !== 'code') return false;

		// The prompt's own paste setting, taken from the output it has printed so
		// far. Read here rather than stored on the driver because it is a property
		// of the prompt currently on screen, not of the binary.
		const log = await flow.engine
			.files(flow.containerId, flow.dir)
			.read(LOGIN_LOG_FILE)
			.catch(() => '');

		const res = await execCapture(
			flow.engine,
			flow.containerId,
			buildSubscriptionLoginCodeScript(flow.dir, code.trim(), {
				bracketed: bracketedPasteEnabled(log),
			}),
		).catch(() => null);

		if (res?.exitCode !== 0) return false;
		// Starts the clock the watcher settles the flow on. Only the first delivery
		// sets it, so a repeated submit cannot keep pushing the deadline out.
		flow.codeSubmittedAt ??= Date.now();
		return true;
	}

	/** Operator-initiated stop. Answers once the container is released. */
	async cancel(id: string, ownerId: string): Promise<boolean> {
		if (!this.live(id, ownerId)) return false;
		await this.finish(id, { status: 'failed', error: 'Sign-in cancelled', code: 'cancelled' });
		return true;
	}

	/**
	 * Poll the flow's log until it yields a challenge and then a credential.
	 *
	 * A file read rather than a byte stream, because `SandboxFiles` behaves
	 * identically on every backend where an exec channel's stream semantics do
	 * not - Daytona's redirects stderr to a file drained only on close, which
	 * would strand a challenge printed there.
	 */
	private async watch(flow: FlowEntry): Promise<void> {
		const { id, driver, engine, containerId, dir, abort } = flow;
		const files = engine.files(containerId, dir);
		const startedAt = Date.now();

		try {
			while (!abort.signal.aborted) {
				const log = await files.read(LOGIN_LOG_FILE).catch(() => '');

				if (flow.state.status === 'starting') {
					const challenge = driver.parseChallenge(log);
					if (challenge) {
						flow.state = {
							status: 'awaiting_user',
							challenge,
							completion: driver.completion,
						};
					} else if (Date.now() - startedAt > driver.challengeTimeoutMs) {
						await this.finish(id, {
							status: 'failed',
							error: `${driver.argv[0]} printed no sign-in link - its output format may have changed`,
							code: 'challenge_timeout',
						});
						return;
					}
				}

				if (flow.state.status === 'awaiting_user') {
					const credential = await this.tryHarvest(flow, files, log);
					if (credential) {
						await this.conclude(flow, credential);
						return;
					}
					// The CLI exiting without a credential is terminal: nothing else
					// is going to write one, so waiting out the TTL would only make
					// the operator watch a spinner for fifteen minutes.
					//
					// One last harvest first, against freshly read output. A CLI
					// issues its credential and exits in the same breath, and the log
					// above was read a round trip before this check - so a credential
					// written in between is in the container and not in `log`, and
					// failing on the exit file alone would throw away a sign-in that
					// actually succeeded.
					if (await files.exists(LOGIN_EXIT_FILE)) {
						const final = await files.read(LOGIN_LOG_FILE).catch(() => log);
						const late = await this.tryHarvest(flow, files, final);
						if (late) {
							await this.conclude(flow, late);
						} else {
							await this.finish(id, {
								status: 'failed',
								error: `${driver.argv[0]} exited before a credential was issued`,
								code: 'exited_without_credential',
							});
						}
						return;
					}
					// A refused code leaves the CLI running with its own error on screen,
					// which is a screen nobody is looking at. Checked after the harvest
					// above, so a code that did work is never reported as refused.
					if (
						flow.codeSubmittedAt !== null &&
						Date.now() - flow.codeSubmittedAt > CODE_ACCEPT_TIMEOUT_MS
					) {
						await this.finish(id, {
							status: 'failed',
							error: `${driver.argv[0]} did not accept that code - it may have been mistyped or expired`,
							code: 'code_rejected',
						});
						return;
					}
					if (Date.now() - startedAt > driver.completionTimeoutMs) {
						await this.finish(id, {
							status: 'failed',
							error: 'Sign-in expired before it was completed',
							code: 'completion_timeout',
						});
						return;
					}
				}

				await delay(POLL_INTERVAL_MS, abort.signal);
			}
		} catch (e) {
			await this.finish(id, {
				status: 'failed',
				error: e instanceof Error ? e.message : String(e),
				code: 'internal',
			});
		}
	}

	private async tryHarvest(
		flow: FlowEntry,
		files: ReturnType<ContainerEngine['files']>,
		log: string,
	): Promise<string | null> {
		const { harvest } = flow.driver;
		if (typeof harvest === 'function') return harvest(log);

		// `auth-file`: the runtime's own auth path under the flow's home, so the
		// path a login writes and the path a run reads cannot drift.
		const rel = RUNTIME_HOME_LAYOUTS[flow.runtime].authFileRelative;
		if (!rel) return null;
		const path = `home/${rel}`;
		if (!(await files.exists(path))) return null;
		const contents = await files.read(path).catch(() => '');
		return contents.trim().length > 0 ? contents : null;
	}

	/**
	 * Store a harvested credential and settle the flow on the result.
	 *
	 * Stored here, the moment the CLI issues it, rather than by whichever poll
	 * reads the result, so a sign-in the operator finished is kept even when their
	 * page never asks again. The flow stays live until the store answers, so a
	 * poll in the meantime still reads it as waiting.
	 */
	private async conclude(flow: FlowEntry, credential: string): Promise<void> {
		const outcome = await flow.store(credential, flow).catch(
			(e: unknown): LoginOutcome => ({
				status: 'failed',
				error: e instanceof Error ? e.message : String(e),
				code: 'internal',
			}),
		);
		await this.finish(flow.id, outcome);
	}

	/** Settle a flow and wait for its container to be released. */
	private finish(id: string, outcome: LoginOutcome): Promise<void> {
		return this.flows.settle(id, outcome);
	}
}

/**
 * The instance the routes drive. Module-level because a flow is bound to a
 * container and a challenge that both die with this process, so there is
 * nothing a second instance could usefully hold.
 */
export const subscriptionLoginService = new SubscriptionLoginService();
