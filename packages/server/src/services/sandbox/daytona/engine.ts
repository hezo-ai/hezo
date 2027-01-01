import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import {
	DEFAULT_CONTAINER_DISK_GB,
	DEFAULT_CONTAINER_VCPU,
	managedBuildDockerfile,
} from '@hezo/shared';
import { trackBackground } from '../../../lib/background';
import { logger } from '../../../logger';
import { ContainerUnreachableError } from '../errors';
import { assertRegistryPullableImage, resolveDigestPinnedRef } from '../image-ref';
import {
	buildDiskUsageScript,
	buildKillByEnvMarkerScript,
	buildKillPidsScript,
	buildKillTunnelClientsScript,
	buildListHezoProcessesScript,
	buildMemoryUsageScript,
	parseCgroupMemory,
	parseDfKilobytes,
	parseHezoProcessList,
} from '../proc-scripts';
import type {
	ContainerByteChannel,
	ContainerConfig,
	ContainerEngine,
	ContainerInfo,
	ContainerMemoryStats,
	ContainerProcessInfo,
	ExecConfig,
	ExecResult,
	ExecStartOpts,
	ImageInfo,
	NameMatch,
	NetworkInfo,
	ProcessEnvMarker,
	SandboxFiles,
} from '../types';
import {
	type DaytonaApi,
	DaytonaApiError,
	type DaytonaCommand,
	type DaytonaLifecycle,
	type DaytonaSandbox,
	gatedChannelArgv,
} from './client';
import { daytonaSandboxFiles } from './files';

const log = logger.child('daytona-engine');

/**
 * Labels Hezo stamps on every sandbox it creates.
 *
 * Daytona has no notion of a container name or of the image a sandbox was built
 * from once the build is done, so both are carried as labels. That is what lets
 * `findContainerByNamePrefix` and `inspectContainer().Config.Image` answer the
 * same questions they answer on Docker.
 */
const NAME_LABEL = 'hezo.name';
const IMAGE_LABEL = 'hezo.image';

/**
 * The container-side **directories** a Docker bind list would have brought into
 * existence, from `host:container[:mode]` entries.
 *
 * Docker creates a bind's target as a side effect of create; a managed sandbox
 * has no binds, so the adapter has to meet the same postcondition itself -
 * "after createContainer, every declared mount target exists" - or the chown
 * that follows, and every clone and worktree after it, fails on a missing path
 * here and nowhere else.
 *
 * **Every bind is a directory now, and a file bind must never come back.** One
 * used to be a file - the egress CA - and this is where that broke: a file bind
 * can only be rendered here as "create its parent", so the directory appeared
 * and the cert never did, leaving `NODE_EXTRA_CA_CERTS` pointing at nothing and
 * `update-ca-certificates` installing nothing. It presented as TLS failing
 * against an unknown issuer, on Daytona only, with nothing naming the cause. The
 * CA now arrives through `SandboxFiles` (`provisionContainer`), which is the seam
 * that can actually carry contents. Anything else a container needs the *bytes*
 * of goes the same way; a bind can only ever mean "this directory exists".
 *
 * The file branch below stays because it is still the correct rendering of a
 * file bind, and because getting it wrong is worse than not handling it: an
 * earlier version guessed from a dot in the container path, read
 * `/workspace/.previews` as a file, and created `/workspace` in its place - so
 * the one target that had to be created was the one that never was. The host
 * side answers it properly, since the path is real and exists by the time a
 * container is created. An unreadable host path is treated as a directory,
 * matching what Docker does with a missing bind source - which is also the trap:
 * a file bind whose source is not on this host yet would `mkdir` a **directory**
 * at the file's path, and every later write there fails with `EISDIR`.
 */
export function bindMountDirs(binds: readonly string[]): Set<string> {
	const targets = new Set<string>();
	for (const bind of binds) {
		const parts = bind.split(':');
		const [source, target] = parts;
		if (!target) continue;
		targets.add(isHostFile(source) ? target.slice(0, target.lastIndexOf('/')) : target);
	}
	return targets;
}

function isHostFile(hostPath: string | undefined): boolean {
	if (!hostPath) return false;
	try {
		return statSync(hostPath).isFile();
	} catch {
		return false;
	}
}

/**
 * Disk (GB) requested when the caller states none. The image is a read-only
 * lower layer and does not count against it.
 *
 * A fallback only - `HostConfig.DiskGb` is what a Hezo-provisioned container
 * actually carries, from the instance setting and the project's override.
 */
const FALLBACK_DISK_GB = DEFAULT_CONTAINER_DISK_GB;

/**
 * Least disk this provider will give one sandbox, in GB. It refuses a smaller
 * request (measured), so one is raised to this rather than failed: disk is a
 * ceiling the provider bills by use, and more of it takes nothing from a run.
 */
const MIN_DISK_GB = 10;

/** Cores per sandbox. The provider sells whole cores of two vCPUs each (measured with `nproc`). */
const VCPU_PER_CORE = 2;
const DEFAULT_CORES = DEFAULT_CONTAINER_VCPU / VCPU_PER_CORE;

/**
 * Most memory this provider will give one sandbox, in GB.
 *
 * A request above it is **refused**, never quietly satisfied with less. The cap
 * is a memory *guarantee* the run is sized against - `enforceContainerMemoryLimit`
 * stops a container that exceeds it, and the whole capacity calculation divides
 * host memory by it - so a container silently provisioned smaller would OOM
 * partway through a run and read as an agent failure rather than as the
 * misconfiguration it is. Failing at provision names the real problem.
 */
const MAX_MEMORY_GB = 128;

/** Thrown when a project's memory cap exceeds what this provider can allocate. */
export class DaytonaMemoryCapExceededError extends Error {
	constructor(requestedGb: number) {
		super(
			`requested ${requestedGb} GB per container, but this sandbox service allocates at most ` +
				`${MAX_MEMORY_GB} GB. Lower the project's memory limit or the instance-wide ` +
				`default_ram_cap_per_container_gb setting - a container is never provisioned with ` +
				`less memory than its cap requires.`,
		);
		this.name = 'DaytonaMemoryCapExceededError';
	}
}

/**
 * Thrown when the account cannot take another sandbox: a limit is reached, or
 * its balance or budget is spent. Not a Hezo failure, so it names what the
 * operator can do rather than relaying the provider's JSON.
 */
export class DaytonaQuotaExceededError extends Error {
	constructor(detail: string) {
		super(
			`this sandbox service account cannot take another container: ${detail} ` +
				'Check its limits and balance in the provider dashboard, and remove sandboxes you no ' +
				'longer need. Hezo reclaims its own containers automatically once nothing is using them.',
		);
		this.name = 'DaytonaQuotaExceededError';
	}
}

/** Error codes with which the provider refuses a sandbox because of the account, not the request. */
const ACCOUNT_REFUSALS = new Set([
	'LIMIT_EXCEEDED',
	'ORG_SUSPENDED',
	'PROJECT_BUDGET_EXCEEDED',
	'ENTITLEMENT_REQUIRED',
]);

/** Bound on what a channel's stderr read-back returns. */
const STDERR_TAIL_BYTES = 256 * 1024;

/**
 * Ceiling on the in-flight exec table.
 *
 * Daytona has no exec handle, so the `execCreate`/`execStart`/`execInspect`
 * triad is reassembled here: `execCreate` records the spec against a minted id
 * and `execInspect` consumes it. Callers that only need the side effect (the
 * `/proc` kills) never inspect, so entries would accumulate without this. The
 * map is insertion-ordered, so eviction drops the oldest - an exec old enough
 * to be evicted has long since run.
 */
const MAX_TRACKED_EXECS = 512;

interface TrackedExec {
	containerId: string;
	command: DaytonaCommand;
	wantsStdout: boolean;
	wantsStderr: boolean;
	exitCode?: number;
}

/** An exec as the process API takes it. */
function commandFor(config: ExecConfig): DaytonaCommand {
	return {
		argv: config.Cmd,
		env: envObject(config.Env),
		user: config.User,
		cwd: config.WorkingDir,
	};
}

/** `KEY=value` entries as an object. */
function envObject(entries: readonly string[] | undefined): Record<string, string> {
	const env: Record<string, string> = {};
	for (const entry of entries ?? []) {
		const eq = entry.indexOf('=');
		if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
	}
	return env;
}

/**
 * `ContainerEngine` over Daytona's managed sandboxes.
 *
 * Everything provider-shaped lives here and in its siblings - no caller above the
 * seam learns that Daytona exists. Four of its API's properties differ from
 * Docker's enough to be worth naming, because each one is a place where a future
 * backend will need its own answer rather than a shared one:
 *
 * 1. **Create starts the sandbox.** There is no created-but-stopped state, so
 *    `startContainer` is a no-op on a sandbox that is already running.
 * 2. **Every sandbox has a lifetime.** The provider stops one a fixed time after
 *    its last start whatever it is doing, so using one pushes that back; see
 *    {@link LIFECYCLE}.
 * 3. **A channel merges stdout and stderr.** An exec keeps them apart; the
 *    bidirectional channel does not, so its stderr goes to a file there.
 * 4. **Images are built on the provider's side**, from Dockerfile text, so the
 *    image-management methods have nothing on this host to act on and are inert.
 */
export class DaytonaEngine implements ContainerEngine {
	private readonly execs = new Map<string, TrackedExec>();
	/**
	 * Sandbox records, cached because every exec needs the toolbox URL and that
	 * URL is fixed for a sandbox's lifetime. Invalidated explicitly on the
	 * lifecycle transitions that change `state`, and dropped on removal - so it
	 * is scoped to the sandbox's life rather than growing with it.
	 */
	private readonly sandboxes = new Map<string, DaytonaSandbox>();

	constructor(
		private readonly client: DaytonaApi,
		/**
		 * How long a stop or removal is waited on, and how often it is asked. The
		 * defaults are the measured figures below; a test passes its own so a wait
		 * that runs out takes milliseconds rather than minutes.
		 */
		private readonly stopWait: { timeoutMs: number; pollMs: number } = {
			timeoutMs: STOP_WAIT_TIMEOUT_MS,
			pollMs: STOP_WAIT_POLL_MS,
		},
		/** The same, for confirming a start; see {@link DAYTONA_START_ATTEMPTS}. */
		private readonly startWait: { dropGraceMs: number; timeoutMs: number; pollMs: number } = {
			dropGraceMs: START_DROP_GRACE_MS,
			timeoutMs: SETTLE_TIMEOUT_MS,
			pollMs: SETTLE_POLL_MS,
		},
		/** The same, for a new sandbox coming up; see {@link CREATE_WAIT_TIMEOUT_SECONDS}. */
		private readonly createWait: { timeoutMs: number; pollMs: number; maxPollMs: number } = {
			timeoutMs: CREATE_WAIT_TIMEOUT_SECONDS * 1000,
			pollMs: SETTLE_POLL_MS,
			maxPollMs: CREATE_POLL_MAX_MS,
		},
	) {}

	// ---- lifecycle ---------------------------------------------------------

	/**
	 * Nothing to do. Every host-side preparation the local daemon needs - an
	 * extracted build context, a bundled-image prune, a published-tag refresh, a
	 * bind-mount probe - is about images and mounts on *this* machine, and this
	 * backend has neither: a sandbox is built from Dockerfile text on the
	 * provider's machines and has no binds at all.
	 *
	 * Spelled out rather than left off the class, because the seam asks every
	 * backend and "this provider genuinely has no host state" is an answer.
	 * Startup asks unconditionally and learns nothing about which one replied.
	 */
	async prepareHost(_opts: { dataDir: string }): Promise<void> {}

	ping(): Promise<boolean> {
		return this.client.ping();
	}

	async createContainer(
		name: string,
		config: ContainerConfig,
	): Promise<{ Id: string; Warnings: string[] }> {
		// Rounded **up**: a cap of 1.5 GB provisioned as 1 GB is a container that
		// OOMs below the limit its run was sized against.
		const memoryGb = config.HostConfig.Memory
			? Math.max(1, Math.ceil(config.HostConfig.Memory / 1024 ** 3))
			: undefined;
		if (memoryGb !== undefined && memoryGb > MAX_MEMORY_GB) {
			throw new DaytonaMemoryCapExceededError(memoryGb);
		}

		// Refused here rather than left to the provider: a sandbox built `FROM` a
		// local-only tag dies mid-build reporting a Docker Hub repository the
		// operator never typed, which is several steps from the real cause (a dev
		// instance switched to a managed backend while keeping the image reference
		// only local Docker could resolve).
		assertRegistryPullableImage(config.Image, 'Daytona');

		// The provider answers the same Dockerfile *text* with the image it already
		// built, so a tag-pinned reference would keep serving the first one for ever.
		// Pinning the digest is what makes that cache correct, not a nicety.
		const image = await resolveDigestPinnedRef(config.Image);

		const sandbox = await this.explainingRefusals(async () => {
			const imageId = await this.buildImage(managedBuildDockerfile(image));
			return this.client.createSandbox({
				imageId,
				// The *requested* image is recorded, not the resolved digest, so
				// `inspectContainer().Config.Image` answers the same question it
				// answers on Docker.
				labels: { ...config.Labels, [NAME_LABEL]: name, [IMAGE_LABEL]: config.Image },
				env: envObject(config.Env),
				cores: DEFAULT_CORES,
				memoryMib: memoryGb === undefined ? undefined : memoryGb * 1024,
				diskMib: Math.max(MIN_DISK_GB, config.HostConfig.DiskGb ?? FALLBACK_DISK_GB) * 1024,
				lifecycle: LIFECYCLE,
				createTimeoutSeconds: CREATE_WAIT_TIMEOUT_SECONDS,
			});
		});
		this.sandboxes.set(sandbox.id, sandbox);
		// Create returns while the sandbox is still coming up. Docker's create +
		// start hands back something immediately usable, so the wait belongs here
		// rather than at every call site: without it the caller's first
		// `inspectContainer` reads `Running: false` on a sandbox that is merely
		// coming up, and the container-death path fails the run out from under it.
		await this.waitForCreate(sandbox.id);
		// Docker's binds bring the run directories into existence as a side effect
		// of create; a managed sandbox has no binds, so the same postcondition -
		// "after createContainer, every declared mount target exists" - has to be
		// met here. Doing it in the adapter rather than at the call site is what
		// keeps the caller from ever learning which backend it is on: the chown
		// that follows, and every clone and worktree after it, would otherwise
		// fail on a missing path here and nowhere else.
		await this.createMountTargets(sandbox.id, config);
		return { Id: sandbox.id, Warnings: [] };
	}

	/** The container-side paths `config.HostConfig.Binds` would have created on Docker. */
	private async createMountTargets(sandboxId: string, config: ContainerConfig): Promise<void> {
		const targets = bindMountDirs(config.HostConfig.Binds ?? []);
		// The per-run ssh socket dir is not a bind on any backend; it is created by
		// provisioning on Docker and has to exist here too.
		targets.add('/run/hezo');
		const dirs = [...targets].filter((t) => t.startsWith('/'));
		if (dirs.length === 0) return;
		const sandbox = await this.usable(sandboxId);
		const made = await this.client.execute(sandbox, {
			argv: ['mkdir', '-p', ...dirs],
			user: 'root',
		});
		if (made.exitCode !== 0) {
			throw new Error(
				`could not create the run directories in sandbox ${sandboxId}: ${made.stderr.trim()}`,
			);
		}
	}

	/**
	 * Have the agent image built on the provider's side, and wait for it.
	 *
	 * Answered at once when it was built before. Measured at 35 seconds for the
	 * published image; bounded well past that, and loud when it runs out.
	 */
	private async buildImage(dockerfile: string): Promise<string> {
		const deadline = Date.now() + this.createWait.timeoutMs;
		let image = await this.client.ensureImage(dockerfile);
		while (image.status !== 'ready') {
			if (image.status === 'failed') {
				throw new Error(
					`Daytona could not build the agent image: ${image.error ?? 'no reason given'}. ` +
						'Check the image in the Daytona dashboard.',
				);
			}
			if (Date.now() >= deadline) {
				throw new Error(
					`Daytona had not built the agent image after ${Math.round(this.createWait.timeoutMs / 60_000)} minutes ` +
						`(last status "${image.status}"). Check the image in the Daytona dashboard.`,
				);
			}
			// The wait is held on the provider's side; the pause only spaces out an
			// answer that comes back early.
			await new Promise((resolve) => setTimeout(resolve, this.createWait.pollMs));
			image = await this.client.waitForImage(image.id);
		}
		return image.id;
	}

	async startContainer(containerId: string): Promise<void> {
		// A stop that has been *accepted* but not finished leaves the sandbox in
		// `stopping`. Settling first is what makes stop-then-start work, which is
		// exactly what the chat's resume path and the pool's resume rung both do.
		const settled = await this.settle(containerId);
		// Unlike Docker, create leaves the sandbox running - starting a running
		// sandbox is a 409 there, so the state check is required rather than an
		// optimization.
		if (settled && isRunning(settled.state)) return;
		// The caller hands the container to a run the moment this resolves, so it
		// resolves only once the sandbox is running. A start is accepted before it
		// happens, and one the provider lets go of is asked again, bounded.
		let last = settled;
		for (let attempt = 1; attempt <= DAYTONA_START_ATTEMPTS; attempt++) {
			if (attempt > 1) {
				log.warn(
					`Daytona dropped the start of sandbox ${containerId} (state "${last?.state}"); ` +
						`asking again, attempt ${attempt} of ${DAYTONA_START_ATTEMPTS}`,
				);
			}
			await this.explainingRefusals(() =>
				this.client.start(containerId, START_QUEUE_TIMEOUT_SECONDS),
			);
			this.sandboxes.delete(containerId);
			const outcome = await this.waitForStart(containerId);
			last = outcome.sandbox;
			if (outcome.kind === 'started') return;
			if (outcome.kind !== 'dropped') break;
		}
		throw new Error(
			`Daytona sandbox ${containerId} did not start (${describeLastState(last)}). ` +
				'Check the sandbox in the Daytona dashboard, and the account limits if it will not start there either.',
		);
	}

	/**
	 * Wait, bounded, for a sandbox create has accepted to come up.
	 *
	 * Resolves only once the sandbox is `running`. Every command after create
	 * goes through the sandbox's toolbox, which is not there until then, so going
	 * on from any other state hands the caller an error naming the wrong thing. A
	 * failed sandbox, one that stopped or vanished, and a wait that runs out each
	 * fail the create naming the sandbox, its last state and the provider's
	 * reason, and nothing is run in it.
	 *
	 * Polled quickly at first, because a create is normally up in about a second,
	 * and less often as the wait grows, because one waiting for capacity is not.
	 */
	private async waitForCreate(sandboxId: string): Promise<void> {
		const { timeoutMs, pollMs, maxPollMs } = this.createWait;
		const deadline = Date.now() + timeoutMs;
		let interval = pollMs;
		for (;;) {
			const sandbox = await this.fetch(sandboxId, { refresh: true });
			if (sandbox && isRunning(sandbox.state) && isSettled(sandbox)) return;
			const why = !sandbox
				? 'it disappeared'
				: isFailed(sandbox.state)
					? 'it failed'
					: isSettled(sandbox)
						? 'it came to rest without starting'
						: Date.now() >= deadline
							? `it was still not running after ${Math.round(timeoutMs / 60_000)} minutes`
							: null;
			if (why) {
				throw new Error(
					`Daytona sandbox ${sandboxId} did not come up after it was created: ${why} ` +
						`(${describeLastState(sandbox)}). Check the sandbox in the Daytona dashboard, and ` +
						'the account limits if it is still waiting for capacity.',
				);
			}
			await new Promise((resolve) => setTimeout(resolve, interval));
			interval = Math.min(interval * 2, maxPollMs);
		}
	}

	/**
	 * Wait, bounded, for a start the provider has accepted to bring the sandbox up.
	 *
	 * `dropped` means the sandbox is at rest with no start pending and no reason
	 * given, so asking again is safe. One that gives a reason (it waited out the
	 * capacity queue) has failed: asking again would only wait it out again. The
	 * grace covers the beat between an accepted start and the record showing it.
	 */
	private async waitForStart(containerId: string): Promise<{
		kind: 'started' | 'dropped' | 'failed' | 'timeout';
		sandbox: DaytonaSandbox | null;
	}> {
		const begun = Date.now();
		const deadline = begun + this.startWait.timeoutMs;
		for (;;) {
			const sandbox = await this.fetch(containerId, { refresh: true });
			if (sandbox && isRunning(sandbox.state) && isSettled(sandbox)) {
				return { kind: 'started', sandbox };
			}
			if (!sandbox || isFailed(sandbox.state)) return { kind: 'failed', sandbox };
			if (isSettled(sandbox) && Date.now() - begun >= this.startWait.dropGraceMs) {
				return { kind: sandbox.errorReason ? 'failed' : 'dropped', sandbox };
			}
			if (Date.now() >= deadline) return { kind: 'timeout', sandbox };
			await new Promise((resolve) => setTimeout(resolve, this.startWait.pollMs));
		}
	}

	async stopContainer(containerId: string): Promise<void> {
		const settled = await this.settle(containerId);
		// Already at rest is the desired end state, and the *common* case rather than
		// a rare race, because the provider stops sandboxes on its own idle interval
		// as well.
		if (settled && isRunning(settled.state)) await this.client.stop(containerId);
		this.sandboxes.delete(containerId);
		// The stop was accepted, not finished, and the provider bills a stopping
		// sandbox at the running rate. The engine contract is that this resolves
		// once the stop is done, because the caller closes the container's uptime
		// interval the moment it does. A plain settle is not enough: right after
		// the request the sandbox can still read `running`, which is a resting
		// state, and an interval closed then was measured closing nearly two
		// minutes before the provider reported the sandbox stopped.
		await this.waitFor(containerId, 'stop', (s) => !s || (isSettled(s) && !isRunning(s.state)));
	}

	async removeContainer(containerId: string): Promise<void> {
		await this.client.destroy(containerId);
		this.sandboxes.delete(containerId);
		// Accepted, not done - the same contract as stop, for the same reason.
		await this.waitFor(containerId, 'removal', (s) => !s);
	}

	async inspectContainer(containerId: string): Promise<ContainerInfo | null> {
		const sandbox = await this.fetch(containerId, { refresh: true });
		if (!sandbox) return null;
		const running = isRunning(sandbox.state);
		return {
			Id: sandbox.id,
			State: {
				Status: dockerStatusFor(sandbox.state),
				Running: running,
				Pid: 0,
				// Daytona reports no exit code. A sandbox that failed is surfaced as
				// a nonzero one so the existing death-detection path reads it the
				// same way it reads a crashed container.
				ExitCode: isFailed(sandbox.state) ? 1 : 0,
				// Mid-transition the sandbox is still billed, so the reconcile must not
				// read a `stopping` sandbox as stopped.
				Transitioning: !isSettled(sandbox),
			},
			Config: { Image: sandbox.labels?.[IMAGE_LABEL] ?? '' },
			// What the provider actually allocated, which is the request rounded up to
			// its whole-GB unit (see `createContainer`) and so never less than the
			// ceiling that was asked for. Absent on a sandbox the API declines to
			// describe, which reads as unknown rather than as unlimited.
			HostConfig: {
				MemoryBytes: sandbox.memoryMib === undefined ? null : sandbox.memoryMib * 1024 ** 2,
			},
		};
	}

	async listContainersByLabel(label: string): Promise<Array<{ Id: string; Names: string[] }>> {
		const eq = label.indexOf('=');
		const filter = eq > 0 ? { [label.slice(0, eq)]: label.slice(eq + 1) } : undefined;
		const { items } = await this.client.listSandboxes(filter);
		// A bare key has no server-side equivalent, so presence is filtered here.
		const key = eq > 0 ? null : label;
		return items
			.filter((s) => (key ? s.labels?.[key] !== undefined : true))
			.map((s) => ({ Id: s.id, Names: [`/${s.labels?.[NAME_LABEL] ?? s.id}`] }));
	}

	async findContainerByNamePrefix(prefix: string): Promise<ContainerInfo | null> {
		const { items } = await this.client.listSandboxes();
		const match = items.find((s) => (s.labels?.[NAME_LABEL] ?? '').startsWith(prefix));
		return match ? this.inspectContainer(match.id) : null;
	}

	/**
	 * Per-sandbox memory, read from the sandbox's own cgroup by the same script
	 * `diskUsedBytes` uses for disk - the measurement is runtime-agnostic and only
	 * its transport differs.
	 *
	 * Deliberately not the provider's own metrics: the same script on every backend
	 * is what makes one memory threshold mean the same thing on all of them. A
	 * sandbox is a virtual machine, so the reading is of the whole machine.
	 *
	 * Returns null when the script cannot measure, which the caller already treats
	 * as "no reading this tick" rather than as a sandbox using zero.
	 */
	async containerStats(containerId: string): Promise<ContainerMemoryStats | null> {
		try {
			const script = buildMemoryUsageScript({ ownKernel: true });
			return parseCgroupMemory(await this.runScript(containerId, script));
		} catch (e) {
			log.warn(`memory reading unavailable for ${containerId}: ${(e as Error).message}`);
			return null;
		}
	}

	/**
	 * No provider log stream, and nothing useful in one if there were: PID 1 is
	 * `sleep infinity`, so a container's log is empty by construction. The
	 * content the UI shows is provisioning and lifecycle output Hezo produces
	 * itself, and the caller already handles a null response.
	 */
	async containerLogs(): Promise<Response | null> {
		return null;
	}

	// ---- images and networks ----------------------------------------------

	/**
	 * The image lives on the provider's side and is built there at create, from a
	 * digest-pinned `FROM`, so this host has nothing to query, pull or remove.
	 * Reporting it as present is what keeps `ensureImage` from attempting a pull
	 * that has no meaning here.
	 */
	async imageExists(): Promise<boolean> {
		return true;
	}

	async inspectImage(): Promise<ImageInfo | null> {
		return null;
	}

	async removeImage(): Promise<void> {}

	async pullImage(): Promise<void> {}

	/** Docker bridge networking has no analogue; the provider supplies its own. */
	async inspectNetwork(): Promise<NetworkInfo | null> {
		return null;
	}

	// ---- exec --------------------------------------------------------------

	/**
	 * Run a call that needs room on the account, turning a refusal into advice.
	 *
	 * Absorbed here rather than at the call site because it is a fact about this
	 * provider, and nothing above the seam may learn which backend is in use.
	 */
	private async explainingRefusals<T>(call: () => Promise<T>): Promise<T> {
		try {
			return await call();
		} catch (e) {
			if (!(e instanceof DaytonaApiError) || !ACCOUNT_REFUSALS.has(e.code)) throw e;
			let detail = e.code;
			const { message } = JSON.parse(e.body) as { message?: string };
			if (message) detail = message.replace(/\s+/g, ' ').trim();
			throw new DaytonaQuotaExceededError(detail.endsWith('.') ? detail : `${detail}.`);
		}
	}

	async execCreate(containerId: string, config: ExecConfig): Promise<string> {
		const id = `dtn-exec-${randomBytes(8).toString('hex')}`;
		this.track(id, {
			containerId,
			command: commandFor(config),
			wantsStdout: config.AttachStdout,
			wantsStderr: config.AttachStderr,
		});
		return id;
	}

	async execStart(execId: string, opts: ExecStartOpts = {}): Promise<ExecResult> {
		const rec = this.execs.get(execId);
		if (!rec) throw new Error(`unknown exec ${execId}`);
		const sandbox = await this.usable(rec.containerId);
		const { onChunk } = opts;
		const res = await this.client.execute(sandbox, rec.command, {
			signal: opts.signal,
			// Streaming keeps the never-retain contract: chunks go straight to the
			// caller and nothing accumulates.
			onChunk: onChunk && ((chunk) => (this.wants(rec, chunk.stream) ? onChunk(chunk) : undefined)),
		});
		rec.exitCode = res.exitCode;
		return {
			stdout: rec.wantsStdout ? res.stdout : '',
			stderr: rec.wantsStderr ? res.stderr : '',
		};
	}

	private wants(rec: TrackedExec, stream: 'stdout' | 'stderr'): boolean {
		return stream === 'stdout' ? rec.wantsStdout : rec.wantsStderr;
	}

	/**
	 * The tunnel's transport on Daytona: a process's stdin and stdout over a
	 * WebSocket.
	 *
	 * The socket merges stdout and stderr with nothing telling them apart, which a
	 * framed protocol cannot survive, so stderr goes to a file in the sandbox and
	 * is read back once the channel has closed. That is exactly when it is wanted:
	 * the tunnel client writes nothing there unless it could not start, and its
	 * `cannot listen on 127.0.0.1:19080: EADDRINUSE` is the only thing that says
	 * why.
	 */
	async openExecChannel(containerId: string, config: ExecConfig): Promise<ContainerByteChannel> {
		const sandbox = await this.usable(containerId);
		const stderrPath = `/tmp/.hezo-chan-${randomBytes(6).toString('hex')}.err`;
		const channel = await this.client.openChannel(sandbox, {
			...commandFor(config),
			argv: gatedChannelArgv(config.Cmd, stderrPath),
		});
		return {
			write: (data) => channel.send(data),
			onData: (handler) => channel.onData(handler),
			onStderr: (handler) => {
				channel.onClose(() => {
					trackBackground(
						this.drainChannelStderr(sandbox, stderrPath).then((text) => {
							if (text.trim()) handler(new TextEncoder().encode(text));
						}),
					);
				});
			},
			onClose: (handler) => channel.onClose(handler),
			close: () => channel.close(),
		};
	}

	/** Read back the tail of what a channel's command wrote to stderr, and remove the file. */
	private async drainChannelStderr(sandbox: DaytonaSandbox, stderrPath: string): Promise<string> {
		try {
			const script = `tail -c ${STDERR_TAIL_BYTES} "$1" 2>/dev/null; rm -f "$1"`;
			const res = await this.client.execute(sandbox, {
				argv: ['sh', '-c', script, 'sh', stderrPath],
			});
			return res.stdout;
		} catch (e) {
			// The sandbox may be gone with the channel; losing the diagnostic must
			// never become a second failure on top of the first.
			log.debug(`channel stderr unavailable for ${sandbox.id}: ${(e as Error).message}`);
			return '';
		}
	}

	async execInspect(execId: string): Promise<{ ExitCode: number; Running: boolean; Pid: number }> {
		const rec = this.execs.get(execId);
		this.execs.delete(execId);
		// An exec with no recorded code never finished, and must not read as success.
		return { ExitCode: rec?.exitCode ?? 1, Running: false, Pid: 0 };
	}

	// ---- process management ------------------------------------------------

	async killProcessesByEnvMarker(
		containerId: string,
		name: ProcessEnvMarker,
		value: string,
	): Promise<void> {
		await this.runScript(containerId, buildKillByEnvMarkerScript(name, value));
	}

	killRunProcesses(containerId: string, runId: string): Promise<void> {
		return this.killProcessesByEnvMarker(containerId, 'HEZO_HEARTBEAT_RUN_ID', runId);
	}

	async listHezoProcesses(containerId: string): Promise<ContainerProcessInfo[]> {
		const out = await this.runScript(containerId, buildListHezoProcessesScript());
		return parseHezoProcessList(out);
	}

	async killPids(containerId: string, pids: number[]): Promise<void> {
		if (pids.length === 0) return;
		await this.runScript(containerId, buildKillPidsScript(pids));
	}

	/**
	 * The backend this exists for. A process here outlives the socket attached to
	 * it, so a server that died before its close path ran leaves a client holding
	 * this sandbox's tunnel ports for as long as the sandbox runs.
	 */
	async killTunnelClients(containerId: string): Promise<void> {
		await this.runScript(containerId, buildKillTunnelClientsScript());
	}

	/**
	 * Disk used, via the same `df` script the Docker engine runs - the measurement
	 * is runtime-agnostic and only its transport differs.
	 */
	async diskUsedBytes(containerId: string, path: string): Promise<number | null> {
		try {
			return parseDfKilobytes(await this.runScript(containerId, buildDiskUsageScript(path)));
		} catch {
			return null;
		}
	}

	/**
	 * Null: these containers run on Daytona's machines, so the memory they consume
	 * is not this host's to budget. The provider's own per-sandbox ceiling and the
	 * operator's spend guard are what bound them instead.
	 */
	containerHostMemory(): null {
		return null;
	}

	/**
	 * {@link SandboxFiles} over the toolbox file API, rooted inside the sandbox.
	 *
	 * There is no bind mount here, so this is the only way a run's artefacts reach
	 * the container at all - the prompt file, the runtime home and its
	 * credentials, the tunnel config - and the only way its read-backs come out
	 * again. The sandbox record is resolved once per call rather than per
	 * operation: the toolbox base is per-sandbox, and looking it up on every read
	 * would add a control-plane round trip to something that already costs one.
	 */
	files(containerId: string, containerRoot: string): SandboxFiles {
		const load = async (): Promise<DaytonaSandbox> => {
			const sandbox = await this.fetch(containerId);
			if (!sandbox) throw new ContainerUnreachableError(`sandbox ${containerId} no longer exists`);
			return sandbox;
		};
		// A thin forwarding shell so each operation resolves the sandbox lazily -
		// `files()` itself is synchronous by the interface's contract, and the
		// sandbox may not be fetched yet when the caller asks for it.
		const bound = async (): Promise<SandboxFiles> =>
			daytonaSandboxFiles(this.client, await load(), containerRoot);
		return {
			exists: async (relPath: string) => (await bound()).exists(relPath),
			read: async (relPath: string) => (await bound()).read(relPath),
			readBytes: async (relPath: string) => (await bound()).readBytes(relPath),
			size: async (relPath: string) => (await bound()).size(relPath),
			remove: async (relPath: string) => (await bound()).remove(relPath),
			removeDir: async (relPath: string) => (await bound()).removeDir(relPath),
			findByName: async (relDir: string, name: NameMatch, maxDepth: number) =>
				(await bound()).findByName(relDir, name, maxDepth),
			readTail: async (relPath: string, maxBytes: number) =>
				(await bound()).readTail(relPath, maxBytes),
			readHead: async (relPath: string, maxBytes: number) =>
				(await bound()).readHead(relPath, maxBytes),
			write: async (
				relPath: string,
				contents: string,
				opts?: { mode?: number; dirMode?: number },
			) => (await bound()).write(relPath, contents, opts),
			writeBytes: async (
				relPath: string,
				contents: Uint8Array,
				opts?: { mode?: number; dirMode?: number },
			) => (await bound()).writeBytes(relPath, contents, opts),
			mkdir: async (relPath: string, opts?: { mode?: number }) =>
				(await bound()).mkdir(relPath, opts),
			list: async (relDir: string) => (await bound()).list(relDir),
		};
	}

	/**
	 * Run one of the shared `/proc` scripts. They run as root, which is Daytona's
	 * default exec identity, so no elevation is requested - the scripts are
	 * identical to the ones the Docker engine runs.
	 */
	private async runScript(containerId: string, script: string): Promise<string> {
		if (!(await this.fetch(containerId))) return '';
		const sandbox = await this.usable(containerId);
		return (await this.client.execute(sandbox, { argv: ['sh', '-c', script] })).stdout;
	}

	/**
	 * A sandbox about to be given a command, with enough of its lifetime left.
	 *
	 * The provider stops a sandbox a fixed time after its last start however busy
	 * it is, and a pool container is reused for longer than that. The deadline is
	 * moved only once half of it has gone, so this is one extra call every few
	 * hours and no single command starts with less than that ahead of it. The
	 * periodic memory reading comes through here too, which is what carries a run
	 * that outlasts even that.
	 */
	private async usable(containerId: string): Promise<DaytonaSandbox> {
		const sandbox = await this.fetch(containerId);
		if (!sandbox) throw new ContainerUnreachableError(`sandbox ${containerId} no longer exists`);
		const endsAt = sandbox.lifetimeEndsAt;
		if (endsAt === undefined || endsAt - Date.now() > (LIFECYCLE.lifetimeSeconds * 1000) / 2) {
			return sandbox;
		}
		try {
			sandbox.lifetimeEndsAt = await this.client.renewLifetime(containerId, LIFECYCLE);
		} catch (e) {
			// Not fatal while time is left: the next command asks again, and a sandbox
			// that is not running fails the command itself, by name.
			log.warn(`could not extend the lifetime of ${containerId}: ${(e as Error).message}`);
		}
		return sandbox;
	}

	// ---- internals ---------------------------------------------------------

	private track(id: string, rec: TrackedExec): void {
		if (this.execs.size >= MAX_TRACKED_EXECS) {
			const oldest = this.execs.keys().next();
			if (!oldest.done) this.execs.delete(oldest.value);
		}
		this.execs.set(id, rec);
	}

	/**
	 * Wait for a sandbox to reach a resting state.
	 *
	 * Daytona's lifecycle calls return when the transition has been **accepted**,
	 * not when it has happened. Docker's equivalents do not behave that way, so
	 * absorbing the difference is this adapter's job - leaking it upward has
	 * produced a conflict on stop-then-start, and a just-created sandbox reading
	 * `Running: false` to the container-death path.
	 *
	 * Unknown states are treated as **transitional**, deliberately. A new
	 * transitional state that we proceeded through would resurface as the conflict
	 * this exists to remove, whereas a new resting state costs one bounded wait and
	 * logs itself, which is how we would find out about it.
	 */
	private async settle(
		containerId: string,
		timeoutMs = SETTLE_TIMEOUT_MS,
	): Promise<DaytonaSandbox | null> {
		const deadline = Date.now() + timeoutMs;
		let sandbox = await this.fetch(containerId, { refresh: true });
		while (sandbox && !isSettled(sandbox)) {
			if (Date.now() >= deadline) {
				log.warn(
					`sandbox ${containerId} still in state "${sandbox.state}" after ${timeoutMs}ms; proceeding`,
				);
				return sandbox;
			}
			await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
			sandbox = await this.fetch(containerId, { refresh: true });
		}
		return sandbox;
	}

	/**
	 * Wait, bounded, for a stop or removal the provider has accepted to finish.
	 *
	 * Fails loudly when the bound runs out rather than returning as if it had
	 * finished: the caller would then close the container's uptime interval while
	 * the provider is still billing it. Left open, the interval is closed by the
	 * liveness reconcile once the sandbox reports at rest.
	 */
	private async waitFor(
		containerId: string,
		what: 'stop' | 'removal',
		done: (sandbox: DaytonaSandbox | null) => boolean,
	): Promise<void> {
		const deadline = Date.now() + this.stopWait.timeoutMs;
		let sandbox = await this.fetch(containerId, { refresh: true });
		while (!done(sandbox)) {
			if (Date.now() >= deadline) {
				throw new Error(
					`Daytona sandbox ${containerId} did not finish its ${what} within ` +
						`${Math.round(this.stopWait.timeoutMs / 1000)}s (last state "${sandbox?.state}"). ` +
						'Hezo keeps metering it until it reports at rest; check the sandbox in the Daytona dashboard.',
				);
			}
			await new Promise((resolve) => setTimeout(resolve, this.stopWait.pollMs));
			sandbox = await this.fetch(containerId, { refresh: true });
		}
	}

	private async fetch(
		containerId: string,
		opts: { refresh?: boolean } = {},
	): Promise<DaytonaSandbox | null> {
		if (!opts.refresh) {
			const cached = this.sandboxes.get(containerId);
			if (cached) return cached;
		}
		const sandbox = await this.client.getSandbox(containerId);
		if (sandbox) this.sandboxes.set(containerId, sandbox);
		else this.sandboxes.delete(containerId);
		return sandbox;
	}
}

/**
 * When the provider stops a sandbox by itself.
 *
 * `idleSeconds` is a backstop for a server that died holding sandboxes, not the
 * mechanism: Hezo suspends idle containers itself, on tighter windows. Were it
 * equal, the provider could stop a container in the same moment Hezo was handing
 * it to the next run. A command being followed or a channel held open counts as
 * activity.
 *
 * `lifetimeSeconds` is the longest every Daytona plan allows. The provider has
 * no "never", and counts from the last start; see {@link DaytonaEngine.usable}.
 */
const LIFECYCLE: DaytonaLifecycle = { lifetimeSeconds: 24 * 60 * 60, idleSeconds: 10 * 60 };

/**
 * How long a start or stop waits for the sandbox to reach a resting state, and
 * how often it asks. A warm transition settles in about a second; the poll is
 * only paid while something is actually in flight. A create has its own, longer
 * bound, because it can include building the image.
 */
const SETTLE_TIMEOUT_MS = 180_000;
const SETTLE_POLL_MS = 500;

/**
 * How long a start may wait for free capacity before the provider gives it up.
 * Inside {@link SETTLE_TIMEOUT_MS}, so the provider's reason is what is reported.
 * Left out it is a day, and the sandbox would start with nobody waiting for it.
 */
const START_QUEUE_TIMEOUT_SECONDS = 150;

/**
 * How long a new sandbox may take to come up, and the same again for an image
 * that has to be built first; then the longest gap between two looks at it.
 *
 * A create is normally up in a second and the published image builds in 35
 * (both measured). Twenty minutes is what the image builds of Daytona's previous
 * platform needed on a bad day, and it is passed to the provider as well, so a
 * create given up on here is not one that turns up later.
 */
const CREATE_WAIT_TIMEOUT_SECONDS = 20 * 60;
const CREATE_POLL_MAX_MS = 5_000;

/** How many times a start that came to nothing is asked for before `startContainer` gives up. */
export const DAYTONA_START_ATTEMPTS = 3;

/**
 * How long a sandbox may sit at rest with no start pending before the start
 * counts as dropped. The record shows a pending start at once (measured), so the
 * grace only ever delays the retry.
 */
const START_DROP_GRACE_MS = 5_000;

/**
 * How long a stop or removal is waited on before the call fails, and how often
 * the sandbox is asked in the meantime.
 *
 * Production audit logs put a stop's completion at twenty seconds to about 1.7
 * minutes after the request. Five minutes is well clear of that, so a timeout
 * means something is wrong with the sandbox rather than that it was slow. Polled
 * every two seconds: these waits are long, the answer only changes once, and a
 * busy instance retires several containers at a time.
 */
const STOP_WAIT_TIMEOUT_MS = 5 * 60_000;
const STOP_WAIT_POLL_MS = 2_000;

/** A sandbox's last known state and the provider's reason, for an error message. */
function describeLastState(sandbox: DaytonaSandbox | null): string {
	const reason = sandbox?.errorReason ? `, reason: ${sandbox.errorReason}` : '';
	return `last state "${sandbox?.state ?? 'gone'}"${reason}`;
}

function isRunning(state: string): boolean {
	return state === 'running';
}

/** States only a removal leads out of. */
function isFailed(state: string): boolean {
	return state === 'failed' || state === 'lost';
}

/**
 * Whether a sandbox is at rest: in a state it stays in until something asks it to
 * move, with no accepted start still to come and nothing provisional about the
 * reading. Both count for a running one too: for up to two seconds after a create or
 * a start, reads alternate between `running` and the state before it (measured).
 * Everything else is a transition in flight; see {@link DaytonaEngine.settle} for why the unknown case falls there.
 */
function isSettled({ state, startPending, provisional }: DaytonaSandbox): boolean {
	if (isFailed(state)) return true;
	if (startPending || provisional) return false;
	return isRunning(state) || state === 'stopped' || state === 'paused';
}

/**
 * Map a Daytona state onto the Docker status string the rest of Hezo branches
 * on. Only `running` and `exited` carry meaning downstream; the transitional
 * states report as `created` so a sandbox mid-start is never mistaken for a
 * dead one and failed out from under its run.
 */
function dockerStatusFor(state: string): string {
	if (isRunning(state)) return 'running';
	if (isFailed(state)) return 'exited';
	switch (state) {
		case 'stopped':
		case 'paused':
			return 'exited';
		default:
			return 'created';
	}
}
