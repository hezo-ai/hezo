import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
	type CreateSandboxSpec,
	type DaytonaApi,
	DaytonaApiError,
	type DaytonaCommand,
	type DaytonaFileEntry,
	type DaytonaImage,
	type DaytonaLifecycle,
	type DaytonaSandbox,
} from '../src/services/sandbox/daytona/client';
import {
	bindMountDirs,
	DAYTONA_START_ATTEMPTS,
	DaytonaEngine,
} from '../src/services/sandbox/daytona/engine';
import { clearImageDigestCache } from '../src/services/sandbox/image-ref';

interface Recorded {
	/** Dockerfile text handed over to be built. */
	builds: string[];
	creates: CreateSandboxSpec[];
	commands: DaytonaCommand[];
	started: string[];
	stopped: string[];
	destroyed: string[];
	renewed: Array<{ id: string; lifecycle: DaytonaLifecycle }>;
	/** Commands started behind a channel, and anything written to it after. */
	channels: DaytonaCommand[];
	channelWrites: Uint8Array[];
}

/** A finished command's result. */
function ok(stdout = '', exitCode = 0, stderr = '') {
	return { exitCode, stdout, stderr };
}

/**
 * A complete `DaytonaApi`, not a partial object cast into place - a stub that
 * omits a method only fails when production happens to call it.
 */
function fakeApi(
	overrides: Partial<DaytonaApi> = {},
	seed: DaytonaSandbox[] = [],
): { api: DaytonaApi; rec: Recorded; sandboxes: Map<string, DaytonaSandbox> } {
	const rec: Recorded = {
		builds: [],
		creates: [],
		commands: [],
		started: [],
		stopped: [],
		destroyed: [],
		renewed: [],
		channels: [],
		channelWrites: [],
	};
	const sandboxes = new Map(seed.map((s) => [s.id, s]));
	// The file half is a real (if flat) tree rather than five no-ops: a write the
	// fake forgets would let a read-back assertion pass against nothing.
	const files = new Map<string, { content: Uint8Array; mode: number; isDir: boolean }>();
	let n = 0;
	// Object.assign rather than a `...overrides` spread: spreading a Partial
	// widens every key it names to `T | undefined`, which quietly turns the
	// complete fake this claims to be back into a partial one.
	const api: DaytonaApi = Object.assign<DaytonaApi, Partial<DaytonaApi>>(
		{
			ping: async () => true,
			ensureImage: async (dockerfile) => {
				rec.builds.push(dockerfile);
				return { id: 'img-1', status: 'ready' };
			},
			waitForImage: async (id) => ({ id, status: 'ready' }),
			renewLifetime: async (id, lifecycle) => {
				rec.renewed.push({ id, lifecycle });
				return Date.now() + lifecycle.lifetimeSeconds * 1000;
			},
			createSandbox: async (spec) => {
				rec.creates.push(spec);
				n += 1;
				const s: DaytonaSandbox = {
					id: `sbx-${n}`,
					state: 'running',
					labels: spec.labels,
					toolboxProxyUrl: 'https://proxy.test/toolbox',
				};
				sandboxes.set(s.id, s);
				return s;
			},
			getSandbox: async (id) => sandboxes.get(id) ?? null,
			listSandboxes: async (labels) => ({
				items: [...sandboxes.values()].filter((s) =>
					labels ? Object.entries(labels).every(([k, v]) => s.labels?.[k] === v) : true,
				),
			}),
			start: async (id) => {
				rec.started.push(id);
				const s = sandboxes.get(id);
				if (s) s.state = 'running';
			},
			stop: async (id) => {
				rec.stopped.push(id);
				const s = sandboxes.get(id);
				if (s) s.state = 'stopped';
			},
			destroy: async (id) => {
				rec.destroyed.push(id);
				sandboxes.delete(id);
			},
			openChannel: async (_s, command) => {
				rec.channels.push(command);
				return {
					send: (data) => rec.channelWrites.push(data),
					onData: () => {},
					onClose: () => {},
					close: () => {},
				};
			},
			execute: async (_s, command) => {
				rec.commands.push(command);
				return ok();
			},
			listFiles: async (_s, path) => {
				const prefix = path.endsWith('/') ? path : `${path}/`;
				const out: DaytonaFileEntry[] = [];
				for (const [p, f] of files) {
					if (!p.startsWith(prefix)) continue;
					const rest = p.slice(prefix.length);
					if (rest === '' || rest.includes('/')) continue;
					out.push({
						name: rest,
						path: p,
						size: f.content.byteLength,
						isDir: f.isDir,
						permissions: f.mode.toString(8).padStart(4, '0'),
					});
				}
				return out;
			},
			// A directory has no content to download, matching the live API where
			// downloading one is a 400 rather than a "no" - which is why `exists` is
			// built on `statFile` instead.
			downloadFile: async (_s, path) => {
				const f = files.get(path);
				return f && !f.isDir ? f.content : null;
			},
			statFile: async (_s, path) => {
				const f = files.get(path);
				if (!f) return null;
				return {
					name: path.slice(path.lastIndexOf('/') + 1),
					path,
					size: f.content.byteLength,
					isDir: f.isDir,
					permissions: f.mode.toString(8).padStart(4, '0'),
				};
			},
			uploadFile: async (_s, path, content, mode) => {
				files.set(path, { content, mode: mode ?? 0o644, isDir: false });
			},
			createFolder: async (_s, path, mode) => {
				files.set(path, { content: new Uint8Array(), mode: mode ?? 0o755, isDir: true });
			},
			deleteFile: async (_s, path, opts) => {
				// Without `recursive` the live API refuses a non-empty directory
				// outright rather than deleting what it can, so the fake refuses too -
				// a fake that always succeeded would pass a contract production does
				// not offer, which is how the silent credential scrub shipped.
				const entry = files.get(path);
				const prefix = `${path}/`;
				const children = [...files.keys()].filter((p) => p.startsWith(prefix));
				if (entry?.isDir && children.length > 0 && !opts?.recursive) {
					throw new Error('bad request: cannot delete directory without recursive flag');
				}
				files.delete(path);
				if (opts?.recursive) for (const child of children) files.delete(child);
			},
		},
		overrides,
	);
	return { api, rec, sandboxes };
}

afterEach(() => {
	clearImageDigestCache();
	vi.restoreAllMocks();
});

/** A running sandbox; the exec tests all target `sbx-1`. */
const SBX: DaytonaSandbox = { id: 'sbx-1', state: 'running' };

const CONFIG = {
	Image: 'ghcr.io/hezo-ai/agent-base@sha256:abc',
	HostConfig: { Memory: 2 * 1024 ** 3 },
};

describe('DaytonaEngine lifecycle', () => {
	it('builds the pinned image first and creates the sandbox from what was built', async () => {
		const { api, rec } = fakeApi();
		await new DaytonaEngine(api).createContainer('hezo-p1', { ...CONFIG, HostConfig: {} });
		expect(rec.builds).toEqual(['FROM ghcr.io/hezo-ai/agent-base@sha256:abc\n']);
		expect(rec.creates[0].imageId).toBe('img-1');
	});

	it('pins a tagged image to its digest before building', async () => {
		// Daytona answers the same Dockerfile text with the image it already built,
		// so a tag would keep serving the first one - agents silently on an old
		// toolchain.
		const digest = 'sha256:c571976834e5ad497e3393231a83dd7a949f9218622812ff998cabb1f699f627';
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () =>
					new Response(null, {
						status: 200,
						headers: new Headers({ 'docker-content-digest': digest }),
					}),
			),
		);
		const { api, rec } = fakeApi();
		await new DaytonaEngine(api).createContainer('hezo-p1', {
			Image: 'ghcr.io/hezo-ai/agent-base:latest',
			HostConfig: {},
		});
		expect(rec.builds[0]).toBe(`FROM ghcr.io/hezo-ai/agent-base@${digest}\n`);
	});

	it('bounds its idle time and its lifetime, because the provider has no "never"', async () => {
		const { api, rec } = fakeApi();
		await new DaytonaEngine(api).createContainer('hezo-p1', CONFIG);
		// A day is the longest every Daytona plan allows, and longer is refused.
		expect(rec.creates[0].lifecycle).toEqual({ lifetimeSeconds: 86_400, idleSeconds: 600 });
	});

	it('asks for two vCPUs as one core, which is what Daytona calls them', async () => {
		const { api, rec } = fakeApi();
		await new DaytonaEngine(api).createContainer('hezo-p1', CONFIG);
		expect(rec.creates[0].cores).toBe(1);
	});

	it('raises a disk below what the provider will create, and passes a larger one on', async () => {
		const { api, rec } = fakeApi();
		const engine = new DaytonaEngine(api);
		await engine.createContainer('hezo-p1', { ...CONFIG, HostConfig: { DiskGb: 5 } });
		await engine.createContainer('hezo-p2', { ...CONFIG, HostConfig: { DiskGb: 25 } });
		expect(rec.creates.map((c) => c.diskMib)).toEqual([10 * 1024, 25 * 1024]);
	});

	it('waits for the image to be built before it creates anything', async () => {
		const statuses = ['building', 'building', 'ready'];
		const { api, rec } = fakeApi({
			ensureImage: async () => ({ id: 'img-new', status: 'pending' }),
			waitForImage: async (id): Promise<DaytonaImage> => {
				expect(rec.creates).toEqual([]);
				return { id, status: statuses.shift() ?? 'ready' };
			},
		});
		await new DaytonaEngine(api, FAST_STOP_WAIT, FAST_START_WAIT, FAST_CREATE_WAIT).createContainer(
			'hezo-p1',
			CONFIG,
		);
		expect(statuses).toEqual([]);
		expect(rec.creates[0].imageId).toBe('img-new');
	});

	it("fails on an image that will not build, naming Daytona's reason, and creates nothing", async () => {
		const { api, rec } = fakeApi({
			ensureImage: async () => ({ id: 'img-bad', status: 'failed', error: 'manifest unknown' }),
		});
		await expect(new DaytonaEngine(api).createContainer('hezo-p1', CONFIG)).rejects.toThrow(
			/could not build the agent image: manifest unknown/,
		);
		expect(rec.creates).toEqual([]);
	});

	it('gives up on an image still building when the wait runs out', async () => {
		const { api } = fakeApi({
			ensureImage: async () => ({ id: 'img-slow', status: 'building' }),
			waitForImage: async (id) => ({ id, status: 'building' }),
		});
		const engine = new DaytonaEngine(api, FAST_STOP_WAIT, FAST_START_WAIT, FAST_CREATE_WAIT);
		await expect(engine.createContainer('hezo-p1', CONFIG)).rejects.toThrow(
			/had not built the agent image .*last status "building"/,
		);
	});

	it('fails a create whose run directories could not be made', async () => {
		const { api } = fakeApi({ execute: async () => ok('', 1, 'read-only file system') });
		await expect(new DaytonaEngine(api).createContainer('hezo-p1', CONFIG)).rejects.toThrow(
			/could not create the run directories .*read-only file system/,
		);
	});

	it('converts the working-set ceiling into whole GB', async () => {
		const { api, rec } = fakeApi();
		await new DaytonaEngine(api).createContainer('hezo-p1', CONFIG);
		expect(rec.creates[0].memoryMib).toBe(2048);
	});

	it('rounds a fractional ceiling up, never down', async () => {
		// A 1.5 GB ceiling provisioned as 1 GB is a container that OOMs below the
		// limit its run was sized against - which reads as an agent failure.
		const { api, rec } = fakeApi();
		await new DaytonaEngine(api).createContainer('hezo-p1', {
			...CONFIG,
			HostConfig: { Memory: 1.5 * 1024 ** 3 },
		});
		expect(rec.creates[0].memoryMib).toBe(2048);
	});

	it('accepts a project set to exactly the provider ceiling', async () => {
		// The boundary case: headroom folded into the caller's figure once pushed the
		// documented maximum over itself, refusing a limit the operator set exactly.
		const { api, rec } = fakeApi();
		await new DaytonaEngine(api).createContainer('hezo-p1', {
			...CONFIG,
			HostConfig: { Memory: 128 * 1024 ** 3 },
		});
		expect(rec.creates[0].memoryMib).toBe(128 * 1024);
	});

	it('refuses a ceiling above what the provider can allocate, rather than shrinking it', async () => {
		const { api } = fakeApi();
		await expect(
			new DaytonaEngine(api).createContainer('hezo-p1', {
				...CONFIG,
				HostConfig: { Memory: 129 * 1024 ** 3 },
			}),
		).rejects.toThrow(/at most 128 GB/);
	});

	it('does not re-start a sandbox that create already started', async () => {
		// Docker's create leaves the container stopped; Daytona's does not, and
		// starting a started sandbox is an error there.
		const { api, rec } = fakeApi();
		const engine = new DaytonaEngine(api);
		const { Id } = await engine.createContainer('hezo-p1', CONFIG);
		await engine.startContainer(Id);
		expect(rec.started).toEqual([]);
	});

	it('starts a stopped sandbox', async () => {
		const { api, rec } = fakeApi({}, [{ id: 'sbx-9', state: 'stopped' }]);
		await new DaytonaEngine(api).startContainer('sbx-9');
		expect(rec.started).toEqual(['sbx-9']);
	});
});

/**
 * Docker brings a bind's target into existence as a side effect of create. A
 * managed sandbox has no binds, so the adapter has to meet the same
 * postcondition - or the chown that follows, and every clone and worktree after
 * it, fails on a missing path on one backend and nowhere else.
 */
describe('bindMountDirs', () => {
	let root: string;
	let dir: string;
	let file: string;

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), 'hezo-binds-'));
		dir = join(root, 'previews');
		mkdirSync(dir);
		file = join(root, 'hezo-egress.crt');
		writeFileSync(file, 'cert');
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	it('creates a dotted directory target rather than its parent', async () => {
		// The bug this exists for. Classification used to ask whether the *container*
		// path contained a dot, which is true of any dotted directory - so
		// `/workspace/.previews` was read as a file and `/workspace` was created in
		// its place, leaving the one target that had to be created the one that
		// never was.
		expect([...bindMountDirs([`${dir}:/workspace/.previews:rw`])]).toEqual([
			'/workspace/.previews',
		]);
	});

	it('creates the parent of a file mount, since the file itself is the mount', async () => {
		// The egress CA is a single file; its directory is what must exist.
		expect([...bindMountDirs([`${file}:/usr/local/share/ca-certificates/hezo.crt:ro`])]).toEqual([
			'/usr/local/share/ca-certificates',
		]);
	});

	it('reads the host side, not the container path, so an extensionless file still resolves', async () => {
		const plain = join(root, 'plainfile');
		writeFileSync(plain, 'x');
		expect([...bindMountDirs([`${plain}:/etc/hezo/marker:ro`])]).toEqual(['/etc/hezo']);
	});

	it('treats an unreadable host path as a directory, which is what Docker does', async () => {
		expect([...bindMountDirs([`${join(root, 'gone')}:/workspace:rw`])]).toEqual(['/workspace']);
	});

	it('handles the production bind list', async () => {
		const dirs = bindMountDirs([
			`${root}:/workspace:rw`,
			`${dir}:/workspace/.previews:rw`,
			`${file}:/usr/local/share/ca-certificates/hezo.crt:ro`,
		]);
		expect([...dirs].sort()).toEqual([
			'/usr/local/share/ca-certificates',
			'/workspace',
			'/workspace/.previews',
		]);
	});
});

describe('DaytonaEngine inspect', () => {
	const cases: Array<[string, string, boolean]> = [
		['running', 'running', true],
		['stopped', 'exited', false],
		['paused', 'exited', false],
		['failed', 'exited', false],
		['lost', 'exited', false],
		// Transitional states must NOT read as dead - a sandbox mid-start would
		// otherwise be failed out from under the run that just asked for it.
		['queued', 'created', false],
		['assigned', 'created', false],
		['booting', 'created', false],
		['some-future-state', 'created', false],
	];

	for (const [state, status, running] of cases) {
		it(`maps ${state} to ${status}`, async () => {
			const { api } = fakeApi({}, [{ id: 'sbx-1', state }]);
			const info = await new DaytonaEngine(api).inspectContainer('sbx-1');
			expect(info?.State.Status).toBe(status);
			expect(info?.State.Running).toBe(running);
		});
	}

	it('reports a nonzero exit code only for a failed sandbox', async () => {
		const { api } = fakeApi({}, [
			{ id: 'ok', state: 'stopped' },
			{ id: 'bad', state: 'failed' },
		]);
		const engine = new DaytonaEngine(api);
		expect((await engine.inspectContainer('ok'))?.State.ExitCode).toBe(0);
		expect((await engine.inspectContainer('bad'))?.State.ExitCode).toBe(1);
	});

	it('recovers the image from a label, since Daytona forgets what it built', async () => {
		const { api } = fakeApi();
		const engine = new DaytonaEngine(api);
		const { Id } = await engine.createContainer('hezo-p1', CONFIG);
		expect((await engine.inspectContainer(Id))?.Config.Image).toBe(CONFIG.Image);
	});

	it('reports a stopped sandbox with a start still to come as transitioning', async () => {
		const { api } = fakeApi({}, [{ id: 'sbx-1', state: 'stopped', startPending: true }]);
		const info = await new DaytonaEngine(api).inspectContainer('sbx-1');
		expect(info?.State.Transitioning).toBe(true);
	});

	it('reports the memory the provider allocated, in bytes', async () => {
		const { api } = fakeApi({}, [
			{ ...SBX, memoryMib: 2048 },
			{ id: 'sbx-2', state: 'stopped' },
		]);
		const engine = new DaytonaEngine(api);
		expect((await engine.inspectContainer('sbx-1'))?.HostConfig?.MemoryBytes).toBe(2 * 1024 ** 3);
		expect((await engine.inspectContainer('sbx-2'))?.HostConfig?.MemoryBytes).toBeNull();
	});

	it('returns null for a sandbox that is gone', async () => {
		const { api } = fakeApi();
		expect(await new DaytonaEngine(api).inspectContainer('nope')).toBeNull();
	});

	it('finds a container by name prefix through the name label', async () => {
		const { api } = fakeApi();
		const engine = new DaytonaEngine(api);
		await engine.createContainer('hezo-project-alpha', CONFIG);
		expect(await engine.findContainerByNamePrefix('hezo-project-')).not.toBeNull();
		expect(await engine.findContainerByNamePrefix('hezo-other-')).toBeNull();
	});
});

describe('DaytonaEngine exec', () => {
	it('carries the exit code from start through to inspect', async () => {
		// Daytona has no exec handle, so the create/start/inspect triad is
		// reassembled inside the adapter; the exit code has to survive that.
		const { api } = fakeApi({ execute: async () => ok('out', 42) }, [SBX]);
		const engine = new DaytonaEngine(api);
		const id = await engine.execCreate('sbx-1', {
			Cmd: ['false'],
			AttachStdout: true,
			AttachStderr: false,
		});
		await engine.execStart(id);
		expect((await engine.execInspect(id)).ExitCode).toBe(42);
	});

	it('streams through onChunk and retains nothing', async () => {
		const chunks: string[] = [];
		const { api } = fakeApi(
			{
				execute: async (_s, _c, opts) => {
					await opts?.onChunk?.({ stream: 'stdout', text: 'line-1\n' });
					await opts?.onChunk?.({ stream: 'stderr', text: 'not attached\n' });
					await opts?.onChunk?.({ stream: 'stdout', text: 'line-2\n' });
					return ok();
				},
			},
			[SBX],
		);
		const engine = new DaytonaEngine(api);
		const id = await engine.execCreate('sbx-1', {
			Cmd: ['agent'],
			AttachStdout: true,
			AttachStderr: false,
		});
		const res = await engine.execStart(id, { onChunk: (c) => void chunks.push(c.text) });
		expect(chunks).toEqual(['line-1\n', 'line-2\n']);
		// An agent transcript reaches hundreds of MB; a streaming exec that
		// buffered would reintroduce exactly the cost onChunk exists to avoid.
		expect(res.stdout).toBe('');
	});

	it('keeps stdout and stderr apart, and returns only what the caller attached', async () => {
		// Load-bearing upstream: a git exec parses stdout for shas while git writes
		// its progress to stderr.
		const { api } = fakeApi({ execute: async () => ok('sha\n', 1, 'progress\n') }, [SBX]);
		const engine = new DaytonaEngine(api);
		const run = async (AttachStderr: boolean) =>
			engine.execStart(
				await engine.execCreate('sbx-1', { Cmd: ['git'], AttachStdout: true, AttachStderr }),
			);
		expect(await run(true)).toEqual({ stdout: 'sha\n', stderr: 'progress\n' });
		expect(await run(false)).toEqual({ stdout: 'sha\n', stderr: '' });
	});

	it('hands over argv, env, user and directory as they are, with no shell between', async () => {
		const { api, rec } = fakeApi({}, [SBX]);
		const engine = new DaytonaEngine(api);
		const id = await engine.execCreate('sbx-1', {
			Cmd: ['echo', "it's $HOME"],
			Env: ['A=1', 'URL=https://x/?a=b'],
			User: 'node',
			WorkingDir: '/worktrees/T-1/repo',
			AttachStdout: true,
			AttachStderr: false,
		});
		await engine.execStart(id);
		expect(rec.commands).toEqual([
			{
				argv: ['echo', "it's $HOME"],
				env: { A: '1', URL: 'https://x/?a=b' },
				user: 'node',
				cwd: '/worktrees/T-1/repo',
			},
		]);
	});

	it('never reports an exec that did not finish as a success', async () => {
		const { api } = fakeApi(
			{
				execute: async () => {
					throw new Error('stream lost');
				},
			},
			[SBX],
		);
		const engine = new DaytonaEngine(api);
		const id = await engine.execCreate('sbx-1', {
			Cmd: ['agent'],
			AttachStdout: true,
			AttachStderr: true,
		});
		await expect(engine.execStart(id)).rejects.toThrow('stream lost');
		expect((await engine.execInspect(id)).ExitCode).not.toBe(0);
	});
});

/**
 * Daytona stops a sandbox a fixed time after its last start, busy or not, and a
 * pool container is reused for longer than that.
 */
describe('DaytonaEngine keeps a sandbox in use alive', () => {
	const HOUR = 60 * 60 * 1000;
	const execOn = async (engine: DaytonaEngine) =>
		engine.execStart(
			await engine.execCreate('sbx-1', { Cmd: ['true'], AttachStdout: true, AttachStderr: true }),
		);

	it('extends the lifetime before a command once half of it has gone', async () => {
		const { api, rec } = fakeApi({}, [{ ...SBX, lifetimeEndsAt: Date.now() + 11 * HOUR }]);
		const engine = new DaytonaEngine(api);
		await execOn(engine);
		expect(rec.renewed).toEqual([
			{ id: 'sbx-1', lifecycle: { lifetimeSeconds: 86_400, idleSeconds: 600 } },
		]);
		// The new deadline is remembered, so the next command costs no extra call.
		await execOn(engine);
		expect(rec.renewed).toHaveLength(1);
	});

	it('leaves it alone while more than half is left', async () => {
		const { api, rec } = fakeApi({}, [{ ...SBX, lifetimeEndsAt: Date.now() + 13 * HOUR }]);
		await execOn(new DaytonaEngine(api));
		expect(rec.renewed).toEqual([]);
	});

	it('extends it from the periodic memory reading too, which carries a very long run', async () => {
		const { api, rec } = fakeApi({}, [{ ...SBX, lifetimeEndsAt: Date.now() + HOUR }]);
		await new DaytonaEngine(api).containerStats('sbx-1');
		expect(rec.renewed).toHaveLength(1);
	});

	it('runs the command anyway when the extension fails, and asks again next time', async () => {
		let asked = 0;
		const { api, rec } = fakeApi(
			{
				renewLifetime: async () => {
					asked += 1;
					throw new Error('blip');
				},
			},
			[{ ...SBX, lifetimeEndsAt: Date.now() + HOUR }],
		);
		const engine = new DaytonaEngine(api);
		await execOn(engine);
		await execOn(engine);
		expect(rec.commands).toHaveLength(2);
		expect(asked).toBe(2);
	});
});

describe('DaytonaEngine process management', () => {
	it('runs the same /proc scripts the Docker engine runs', async () => {
		// The scripts are runtime-agnostic and shared; only the transport differs.
		// Reimplementing them per engine is how the two backends drift apart.
		const { api, rec } = fakeApi({}, [{ id: 'sbx-1', state: 'running' }]);
		const engine = new DaytonaEngine(api);
		await engine.killRunProcesses('sbx-1', 'run-abc');
		const [shell, flag, script] = rec.commands[0].argv;
		expect([shell, flag]).toEqual(['sh', '-c']);
		expect(script).toContain('HEZO_HEARTBEAT_RUN_ID=run-abc');
		expect(script).toContain('/proc/[0-9]*/environ');
	});

	it('rejects a marker value that would need shell escaping', async () => {
		const { api } = fakeApi({}, [{ id: 'sbx-1', state: 'running' }]);
		await expect(
			new DaytonaEngine(api).killRunProcesses('sbx-1', 'a"; rm -rf /; #'),
		).rejects.toThrow(/unsafe env marker/);
	});

	it('parses the /proc scan into process records', async () => {
		const { api } = fakeApi({ execute: async () => ok('42\trun-1\t1\t90\thezo-ssh-bridge\n') }, [
			{ id: 'sbx-1', state: 'running' },
		]);
		const procs = await new DaytonaEngine(api).listHezoProcesses('sbx-1');
		expect(procs).toEqual([
			{ pid: 42, runId: 'run-1', hasHezoSock: true, ageSecs: 90, cmdline: 'hezo-ssh-bridge' },
		]);
	});

	it('is a no-op on an empty pid list', async () => {
		const { api, rec } = fakeApi({}, [{ id: 'sbx-1', state: 'running' }]);
		await new DaytonaEngine(api).killPids('sbx-1', []);
		expect(rec.commands).toEqual([]);
	});

	it('rejects an unsafe pid', async () => {
		const { api } = fakeApi({}, [{ id: 'sbx-1', state: 'running' }]);
		await expect(new DaytonaEngine(api).killPids('sbx-1', [1])).rejects.toThrow(/unsafe pid/);
	});
});

describe('DaytonaEngine degradations', () => {
	it('reports no memory reading rather than zero when the cgroup cannot be read', async () => {
		// The caller treats null as "no reading this tick". Returning 0 would read
		// as a sandbox using no memory and defeat the cap enforcement entirely.
		const { api } = fakeApi();
		expect(await new DaytonaEngine(api).containerStats('sbx-1')).toBeNull();
	});

	it('measures disk with the shared df script, in bytes', async () => {
		// The same script the Docker engine runs - only the transport differs. A
		// second copy per adapter is how the two backends silently drift apart.
		const { api } = fakeApi({ execute: async () => ok('3072\n') }, [SBX]);
		expect(await new DaytonaEngine(api).diskUsedBytes('sbx-1', '/workspace')).toBe(3 * 1024 * 1024);
	});

	it('reports no disk reading rather than zero when df cannot answer', async () => {
		// Same reasoning as the memory reading above: 0 would mean "this container
		// is empty" and make the pool reuse a container that is actually full.
		const { api } = fakeApi(
			{
				execute: async () => {
					throw new Error('sandbox gone');
				},
			},
			[SBX],
		);
		expect(await new DaytonaEngine(api).diskUsedBytes('sbx-1', '/workspace')).toBeNull();
	});

	it('measures memory with the shared cgroup script, as a working set', async () => {
		// The same arithmetic the Docker engine applies to the daemon's figures -
		// total charge less reclaimable page cache - because one threshold is
		// compared against both and they must be the same quantity.
		const ran: string[] = [];
		const { api } = fakeApi(
			{
				execute: async (_s, command) => {
					ran.push(command.argv.join(' '));
					return ok('2147483648 1073741824\n');
				},
			},
			[SBX],
		);
		expect(await new DaytonaEngine(api).containerStats('sbx-1')).toEqual({
			usedBytes: 1024 ** 3,
			rawUsageBytes: 2 * 1024 ** 3,
		});
		// The file a virtual machine has. `memory.current` does not exist in one, and
		// reading it left this backend with no memory enforcement at all.
		expect(ran).toEqual([expect.stringContaining('memory.stat')]);
		expect(ran[0]).not.toContain('memory.current');
	});

	it('reports no memory reading when the script says nothing', async () => {
		// Which is what it does in an unlimited cgroup: the reading there would be
		// the host's, not this container's, and enforcing against it would stop the
		// container on the first poll.
		const { api } = fakeApi({ execute: async () => ok() }, [SBX]);
		expect(await new DaytonaEngine(api).containerStats('sbx-1')).toBeNull();
	});

	it('tolerates an exec that cannot run at all', async () => {
		const { api } = fakeApi(
			{
				execute: async () => {
					throw new Error('sandbox gone');
				},
			},
			[SBX],
		);
		expect(await new DaytonaEngine(api).containerStats('sbx-1')).toBeNull();
	});

	it('has no container log stream, because PID 1 is sleep infinity', async () => {
		const { api } = fakeApi();
		expect(await new DaytonaEngine(api).containerLogs()).toBeNull();
	});

	it('reports the image as present so nothing attempts a meaningless pull', async () => {
		// Daytona builds from Dockerfile text and exposes no image store; the
		// build happens at sandbox create.
		const { api } = fakeApi();
		const engine = new DaytonaEngine(api);
		expect(await engine.imageExists()).toBe(true);
		await expect(engine.pullImage()).resolves.toBeUndefined();
		expect(await engine.inspectNetwork()).toBeNull();
	});
});

/**
 * Daytona's lifecycle calls return when the transition has been **accepted**,
 * not when it has happened - create answers `pending`, stop answers `stopping`.
 * Docker's do not behave that way, so absorbing it is the adapter's job, and
 * leaking it upward produced two real failures: a refused start on
 * stop-then-start, and a just-created
 * sandbox reading `Running: false` straight into the container-death path.
 */
/** Stop and removal waits that fail in milliseconds rather than minutes. */
const FAST_STOP_WAIT = { timeoutMs: 2_000, pollMs: 5 };

describe('DaytonaEngine settles a transition before returning', () => {
	/**
	 * An API whose state machine takes `steps` polls to reach its resting state,
	 * the way the real one does.
	 */
	function laggyApi(opts: {
		createStates?: string[];
		stopStates?: string[];
		startStates?: string[];
	}): { api: DaytonaApi; polls: () => number } {
		const queue = {
			create: [...(opts.createStates ?? [])],
			stop: [...(opts.stopStates ?? [])],
			start: [...(opts.startStates ?? [])],
		};
		let active: 'create' | 'stop' | 'start' = 'create';
		let polls = 0;
		const sandbox: DaytonaSandbox = {
			id: 'sbx-lag',
			state: 'running',
			labels: {},
			toolboxProxyUrl: 'https://proxy.test/toolbox',
		};
		const { api } = fakeApi(
			{
				createSandbox: async () => {
					active = 'create';
					sandbox.state = queue.create.length > 0 ? 'pending' : 'running';
					return sandbox;
				},
				getSandbox: async () => {
					polls += 1;
					const next = queue[active].shift();
					if (next) sandbox.state = next;
					return sandbox;
				},
				stop: async () => {
					active = 'stop';
					sandbox.state = 'stopping';
				},
				start: async () => {
					active = 'start';
					sandbox.state = queue.start.length > 0 ? 'booting' : 'running';
				},
			},
			[sandbox],
		);
		return { api, polls: () => polls };
	}

	it('waits for a created sandbox to leave `pending`', async () => {
		const { api } = laggyApi({ createStates: ['pending', 'pending', 'running'] });
		const engine = new DaytonaEngine(api);
		const { Id } = await engine.createContainer('c', {
			Image: 'img',
			HostConfig: {},
		} as never);
		// The caller's very first inspect must not read a coming-up sandbox as dead.
		expect((await engine.inspectContainer(Id))?.State.Running).toBe(true);
	});

	it('waits out a `stopping` sandbox instead of starting into a 409', async () => {
		// The live API rejects a start while the stop is still in flight, which is
		// exactly what the chat's resume path and the pool's resume rung do.
		const { api } = laggyApi({ stopStates: ['stopping', 'stopped'], startStates: ['running'] });
		const engine = new DaytonaEngine(api, FAST_STOP_WAIT);
		await engine.stopContainer('sbx-lag');
		// Settled on the way out: a suspended container must not read as dead.
		expect((await engine.inspectContainer('sbx-lag'))?.State.Running).toBe(false);
		await engine.startContainer('sbx-lag');
		expect((await engine.inspectContainer('sbx-lag'))?.State.Running).toBe(true);
	});

	it('does not call stop on a sandbox that is already stopped', async () => {
		// The provider stops sandboxes on its own idle interval, so by the time
		// Hezo's idle-stop runs the sandbox is routinely already at rest.
		const { api, rec } = fakeApi({}, [
			{ id: 'sbx-down', state: 'stopped', labels: {}, toolboxProxyUrl: 'https://p/toolbox' },
		]);
		await new DaytonaEngine(api).stopContainer('sbx-down');
		expect(rec.stopped).toEqual([]);
	});

	it('still surfaces a stop rejection when the sandbox is left running', async () => {
		// Swallowing it would park a running container in the pool's books as stopped.
		const { api } = fakeApi(
			{
				stop: async () => {
					throw new DaytonaApiError('Daytona stop failed (400): something else', 400, '');
				},
			},
			[{ id: 'sbx-up2', state: 'running', labels: {}, toolboxProxyUrl: 'https://p/toolbox' }],
		);
		await expect(new DaytonaEngine(api).stopContainer('sbx-up2')).rejects.toThrow(/400/);
	});

	it('resolves a stop only once the sandbox reports stopped, not when the request is accepted', async () => {
		// Measured in production: right after the stop request the sandbox can
		// still read `running` - a resting state - and the interval closed then
		// ended nearly two minutes before the provider stopped billing. The engine
		// contract is that the call resolves when the stop has finished.
		const states = ['running', 'running', 'stopping', 'stopping', 'stopped'];
		let stopAccepted = false;
		let polls = 0;
		const sandbox: DaytonaSandbox = {
			id: 'sbx-slow-stop',
			state: 'running',
			labels: {},
			toolboxProxyUrl: 'https://p/toolbox',
		};
		const { api } = fakeApi(
			{
				getSandbox: async () => {
					if (stopAccepted) {
						polls += 1;
						sandbox.state = states.shift() ?? 'stopped';
					}
					return sandbox;
				},
				stop: async () => {
					stopAccepted = true;
				},
			},
			[sandbox],
		);
		await new DaytonaEngine(api, FAST_STOP_WAIT).stopContainer('sbx-slow-stop');
		expect(sandbox.state).toBe('stopped');
		expect(polls).toBe(5);
	});

	it('fails loudly, naming the sandbox, when a stop does not finish in time', async () => {
		// Returning as if it had stopped would close the billed stretch while the
		// provider is still charging for it.
		const sandbox: DaytonaSandbox = {
			id: 'sbx-stuck',
			state: 'running',
			labels: {},
			toolboxProxyUrl: 'https://p/toolbox',
		};
		const { api } = fakeApi(
			{
				stop: async () => {
					sandbox.state = 'stopping';
				},
			},
			[sandbox],
		);
		await expect(
			new DaytonaEngine(api, { timeoutMs: 30, pollMs: 5 }).stopContainer('sbx-stuck'),
		).rejects.toThrow(/sbx-stuck did not finish its stop.*"stopping"/);
	});

	it('resolves a removal only once the sandbox is gone', async () => {
		const sandbox: DaytonaSandbox = {
			id: 'sbx-going',
			state: 'running',
			labels: {},
			toolboxProxyUrl: 'https://p/toolbox',
		};
		let polls = 0;
		const { api, sandboxes } = fakeApi(
			{
				destroy: async () => {
					sandbox.state = 'deleting';
				},
				getSandbox: async (id) => {
					polls += 1;
					if (polls === 3) sandboxes.delete(id);
					return sandboxes.get(id) ?? null;
				},
			},
			[sandbox],
		);
		await new DaytonaEngine(api, FAST_STOP_WAIT).removeContainer('sbx-going');
		expect(polls).toBe(3);
	});

	it('reports a sandbox mid-stop as transitioning, so it is not read as stopped', async () => {
		const { api } = fakeApi({}, [
			{ id: 'sbx-mid', state: 'stopping', labels: {}, toolboxProxyUrl: 'https://p/toolbox' },
			{ id: 'sbx-rest', state: 'stopped', labels: {}, toolboxProxyUrl: 'https://p/toolbox' },
		]);
		const engine = new DaytonaEngine(api);
		const mid = await engine.inspectContainer('sbx-mid');
		const rest = await engine.inspectContainer('sbx-rest');
		expect(mid?.State).toMatchObject({ Running: false, Transitioning: true });
		expect(rest?.State).toMatchObject({ Running: false, Transitioning: false });
	});

	it('does not call start on a sandbox that is already started', async () => {
		const { api, rec } = fakeApi({}, [
			{ id: 'sbx-up', state: 'running', labels: {}, toolboxProxyUrl: 'https://p/toolbox' },
		]);
		await new DaytonaEngine(api).startContainer('sbx-up');
		expect(rec.started).toEqual([]);
	});

	it('treats an unknown state as transitional, not as settled', async () => {
		// The deliberate direction of the unknown case. A new *transitional* state
		// we proceeded through would resurface as the 409 this exists to remove,
		// whereas a new *resting* state costs one bounded wait and logs itself,
		// which is how we would find out about it. Asserted as "does not return
		// immediately" - the bound itself is 180s and not worth burning in a unit
		// test.
		const sandbox: DaytonaSandbox = {
			id: 'sbx-weird',
			state: 'some_new_state',
			labels: {},
			toolboxProxyUrl: 'https://proxy.test/toolbox',
		};
		const { api } = fakeApi({ getSandbox: async () => sandbox }, [sandbox]);
		const engine = new DaytonaEngine(api);
		await expect(
			Promise.race([
				engine.stopContainer('sbx-weird').then(() => 'returned'),
				new Promise((resolve) => setTimeout(() => resolve('still waiting'), 300)),
			]),
		).resolves.toBe('still waiting');
	});
});

/** A create wait that runs out in milliseconds rather than twenty minutes. */
const FAST_CREATE_WAIT = { timeoutMs: 60, pollMs: 2, maxPollMs: 5 };

describe('DaytonaEngine waits for a new sandbox to be running', () => {
	/**
	 * A provider whose new sandbox walks through `states`, one per look, and then
	 * stays on the last. Every command records the state it found the sandbox in,
	 * because a command sent to a sandbox that is not running is the failure this
	 * guards against: the toolbox refuses it and the run names the wrong thing.
	 */
	function comingUpApi(states: string[], errorReason?: string) {
		const queue = [...states];
		const sandbox: DaytonaSandbox = {
			id: 'sbx-new',
			state: 'pending',
			labels: {},
			toolboxProxyUrl: 'https://proxy.test/toolbox',
		};
		const ranIn: string[] = [];
		let gone = false;
		const { api } = fakeApi({
			createSandbox: async () => sandbox,
			getSandbox: async () => {
				const next = queue.shift();
				if (next === 'gone') gone = true;
				else if (next) sandbox.state = next;
				if (sandbox.state === 'failed') {
					sandbox.errorReason = errorReason;
				}
				return gone ? null : sandbox;
			},
			execute: async () => {
				ranIn.push(sandbox.state);
				return ok();
			},
		});
		return { api, ranIn };
	}

	function create(api: DaytonaApi) {
		return new DaytonaEngine(
			api,
			FAST_STOP_WAIT,
			FAST_START_WAIT,
			FAST_CREATE_WAIT,
		).createContainer('c', CONFIG);
	}

	it('waits for capacity and runs nothing until the sandbox is running', async () => {
		const { api, ranIn } = comingUpApi([
			'queued',
			'queued',
			'pending',
			'assigned',
			'booting',
			'running',
		]);
		await expect(create(api)).resolves.toMatchObject({ Id: 'sbx-new' });
		expect(ranIn.length).toBeGreaterThan(0);
		expect(ranIn.every((state) => state === 'running')).toBe(true);
	});

	it('does not trust a provisional `running`, which the next read can go back on', async () => {
		const reads: Array<Partial<DaytonaSandbox>> = [
			{ state: 'pending' },
			{ state: 'running', provisional: true },
			{ state: 'pending' },
		];
		const { api } = fakeApi({
			createSandbox: async () => ({ id: 'sbx-new', state: 'pending' }),
			getSandbox: async () => ({ id: 'sbx-new', state: 'running', ...reads.shift() }),
		});
		await create(api);
		expect(reads).toEqual([]);
	});

	it('fails a create still waiting when the wait runs out, naming the state', async () => {
		const { api, ranIn } = comingUpApi(['queued']);
		await expect(create(api)).rejects.toThrow(
			/sbx-new did not come up after it was created: it was still not running .*last state "queued"/,
		);
		expect(ranIn).toEqual([]);
	});

	it("fails a create that failed, naming Daytona's reason", async () => {
		const { api, ranIn } = comingUpApi(['pending', 'failed'], 'boot_timed_out');
		await expect(create(api)).rejects.toThrow(
			/sbx-new did not come up after it was created: it failed .*"failed".*reason: boot_timed_out/,
		);
		expect(ranIn).toEqual([]);
	});

	it('fails a create whose sandbox came to rest without starting', async () => {
		const { api, ranIn } = comingUpApi(['pending', 'stopped']);
		await expect(create(api)).rejects.toThrow(/came to rest without starting .*"stopped"/);
		expect(ranIn).toEqual([]);
	});

	it('fails a create whose sandbox disappeared', async () => {
		const { api, ranIn } = comingUpApi(['pending', 'gone']);
		await expect(create(api)).rejects.toThrow(/it disappeared \(last state "gone"/);
		expect(ranIn).toEqual([]);
	});
});

/** Start confirmation that judges a start dropped in milliseconds rather than seconds. */
const FAST_START_WAIT = { dropGraceMs: 20, timeoutMs: 2_000, pollMs: 5 };

describe('DaytonaEngine confirms a start before returning', () => {
	/**
	 * A stopped sandbox whose provider honours only the starts `honoured` says
	 * yes to. A dropped start answers like an accepted one and leaves the sandbox
	 * at rest with nothing in flight.
	 */
	function startingApi(honoured: (attempt: number) => boolean) {
		const sandbox: DaytonaSandbox = {
			id: 'sbx-wake',
			state: 'stopped',
			labels: {},
			toolboxProxyUrl: 'https://p/toolbox',
		};
		let attempts = 0;
		const { api, rec } = fakeApi(
			{
				start: async (id) => {
					rec.started.push(id);
					attempts += 1;
					if (honoured(attempts)) {
						sandbox.state = 'running';
					}
				},
			},
			[sandbox],
		);
		return { api, rec, sandbox };
	}

	it('asks once when the start is honoured', async () => {
		const { api, rec } = startingApi(() => true);
		const engine = new DaytonaEngine(api, FAST_STOP_WAIT, FAST_START_WAIT);
		await engine.startContainer('sbx-wake');
		expect(rec.started).toEqual(['sbx-wake']);
		expect((await engine.inspectContainer('sbx-wake'))?.State.Running).toBe(true);
	});

	it('asks again when the provider drops a start, and resolves once it is running', async () => {
		const { api, rec } = startingApi((attempt) => attempt > 1);
		const engine = new DaytonaEngine(api, FAST_STOP_WAIT, FAST_START_WAIT);
		await engine.startContainer('sbx-wake');
		expect(rec.started).toEqual(['sbx-wake', 'sbx-wake']);
		expect((await engine.inspectContainer('sbx-wake'))?.State.Running).toBe(true);
	});

	it('fails loudly, naming the sandbox and its state, when no start is honoured', async () => {
		// Returning here is what handed a run a stopped sandbox: the caller marks
		// the container ready and the run dies seconds later, failed by the status
		// sync, with nothing in Hezo having stopped it.
		const { api, rec } = startingApi(() => false);
		const engine = new DaytonaEngine(api, FAST_STOP_WAIT, FAST_START_WAIT);
		await expect(engine.startContainer('sbx-wake')).rejects.toThrow(
			/sbx-wake did not start \(last state "stopped"\)/,
		);
		expect(rec.started).toHaveLength(DAYTONA_START_ATTEMPTS);
	});

	it('waits on a start the provider is still acting on rather than asking again', async () => {
		// The provider has recorded the start but not moved the sandbox yet. A
		// second request now would be refused.
		const sandbox: DaytonaSandbox = {
			id: 'sbx-slow',
			state: 'stopped',
			labels: {},
			toolboxProxyUrl: 'https://p/toolbox',
		};
		let pollsAfterStart = 0;
		const { api, rec } = fakeApi(
			{
				start: async (id) => {
					rec.started.push(id);
					sandbox.startPending = true;
				},
				getSandbox: async () => {
					if (sandbox.startPending) {
						pollsAfterStart += 1;
						// Well past the drop grace before the sandbox moves.
						if (pollsAfterStart > 12) {
							sandbox.state = 'running';
							sandbox.startPending = false;
						}
					}
					return sandbox;
				},
			},
			[sandbox],
		);
		await new DaytonaEngine(api, FAST_STOP_WAIT, FAST_START_WAIT).startContainer('sbx-slow');
		expect(rec.started).toEqual(['sbx-slow']);
		expect(sandbox.state).toBe('running');
	});

	it('does not trust the first `running` while the start is still pending', async () => {
		// Measured: reads alternate for up to two seconds after a start. Taken at its
		// first word, the sandbox read as down to the very next look at it.
		const reads: Array<[string, boolean]> = [
			['stopped', false],
			['assigned', true],
			['running', true],
			['assigned', true],
			['running', false],
		];
		const { api } = fakeApi(
			{
				getSandbox: async () => {
					const [state, startPending] = (reads.length > 1 && reads.shift()) || reads[0];
					return { id: 'sbx-flicker', state, startPending };
				},
			},
			[],
		);
		const engine = new DaytonaEngine(api, FAST_STOP_WAIT, FAST_START_WAIT);
		await engine.startContainer('sbx-flicker');
		expect((await engine.inspectContainer('sbx-flicker'))?.State).toMatchObject({
			Running: true,
			Transitioning: false,
		});
	});

	it('does not ask again when the sandbox fails to start, and says why', async () => {
		const sandbox: DaytonaSandbox = {
			id: 'sbx-broken',
			state: 'stopped',
			labels: {},
			toolboxProxyUrl: 'https://p/toolbox',
		};
		const { api, rec } = fakeApi(
			{
				start: async (id) => {
					rec.started.push(id);
					sandbox.state = 'failed';
					sandbox.errorReason = 'boot_timed_out';
				},
			},
			[sandbox],
		);
		await expect(
			new DaytonaEngine(api, FAST_STOP_WAIT, FAST_START_WAIT).startContainer('sbx-broken'),
		).rejects.toThrow(/sbx-broken did not start .*"failed".*boot_timed_out/);
		expect(rec.started).toEqual(['sbx-broken']);
	});

	it('does not queue again for a start that found no capacity, and says so', async () => {
		// Asking again would only wait the queue out a second time.
		const sandbox: DaytonaSandbox = { id: 'sbx-full', state: 'stopped' };
		const { api, rec } = fakeApi(
			{
				start: async (id) => {
					rec.started.push(id);
					sandbox.errorReason = 'QUEUE_TIMEOUT';
				},
			},
			[sandbox],
		);
		await expect(
			new DaytonaEngine(api, FAST_STOP_WAIT, FAST_START_WAIT).startContainer('sbx-full'),
		).rejects.toThrow(/sbx-full did not start .*QUEUE_TIMEOUT/);
		expect(rec.started).toEqual(['sbx-full']);
	});
});

/**
 * The file contract, where this backend diverged from the host implementation in
 * two ways that both failed quietly.
 */
describe('DaytonaEngine files', () => {
	const sandbox: DaytonaSandbox = {
		id: 'sbx-files',
		state: 'running',
		labels: {},
		toolboxProxyUrl: 'https://proxy.test/toolbox',
	};

	it('scrubs a non-empty directory rather than leaving it in place', async () => {
		// The per-run runtime home holds the provider credential, so `removeDir` is
		// a scrub and not tidying. The API refuses a non-empty directory without a
		// recursive flag, and the failure was swallowed as best-effort - so on this
		// backend the credential stayed on the provider's disk for the rest of the
		// container's life while the cleanup step reported success.
		const { api } = fakeApi({}, [sandbox]);
		const engine = new DaytonaEngine(api);
		const files = engine.files('sbx-files', '/run');

		await files.write('home/.config/creds.json', '{"token":"x"}', { mode: 0o600, dirMode: 0o711 });
		expect(await files.exists('home/.config/creds.json')).toBe(true);

		await files.removeDir('home');
		expect(await files.exists('home/.config/creds.json')).toBe(false);
		expect(await files.exists('home')).toBe(false);
	});

	it('creates only the directories that are missing, each with the mode asked for', async () => {
		// Creating a directory that exists resets its mode on the live API. Walking
		// from the top would have made `/workspace` untraversable to the run user.
		const made: Array<[string, number | undefined]> = [];
		const { api } = fakeApi({}, [sandbox]);
		await api.createFolder(sandbox, '/workspace', 0o755);
		const { createFolder } = api;
		api.createFolder = async (s, path, mode) => {
			made.push([path, mode]);
			await createFolder(s, path, mode);
		};
		const files = new DaytonaEngine(api).files('sbx-files', '/workspace');

		await files.write('home/.config/creds.json', 'x', { mode: 0o600, dirMode: 0o711 });
		await files.write('home/.config/more.json', 'x', { mode: 0o600, dirMode: 0o711 });
		expect(made).toEqual([
			['/workspace/home', 0o711],
			['/workspace/home/.config', 0o711],
		]);
	});

	it('answers exists for a directory instead of throwing', async () => {
		// Built on a download, a directory was a 400 rather than a "yes" - a
		// divergence from the host implementation, which simply stats the path.
		const { api } = fakeApi({}, [sandbox]);
		const engine = new DaytonaEngine(api);
		const files = engine.files('sbx-files', '/run');

		await files.mkdir('somedir');
		expect(await files.exists('somedir')).toBe(true);
		expect(await files.exists('nothing-here')).toBe(false);
	});

	it('reports a size without transferring the file, and null for a directory', async () => {
		const { api } = fakeApi({}, [sandbox]);
		const engine = new DaytonaEngine(api);
		const files = engine.files('sbx-files', '/run');

		await files.write('payload.bin', 'abcde');
		expect(await files.size('payload.bin')).toBe(5);
		await files.mkdir('adir');
		expect(await files.size('adir')).toBeNull();
		expect(await files.size('missing')).toBeNull();
	});
});

describe('DaytonaEngine byte channel (the tunnel transport)', () => {
	const OPEN = {
		Cmd: ['hezo-tunnel', '/workspace/.hezo/tunnel.json'],
		User: 'node',
		AttachStdout: true,
		AttachStderr: true,
	};

	it('holds the command until the channel is open, as the run user', async () => {
		// What a process writes before anything is attached is lost, and the tunnel
		// client announces itself in its first bytes.
		const { api, rec } = fakeApi({}, [SBX]);
		await new DaytonaEngine(api).openExecChannel('sbx-1', OPEN);
		expect(rec.channels).toHaveLength(1);
		expect(rec.channels[0].user).toBe('node');
		expect(rec.channels[0].argv.slice(0, 2)).toEqual(['sh', '-c']);
		expect(rec.channels[0].argv[2]).toContain('read -r _ && exec');
		expect(rec.channels[0].argv.slice(-2)).toEqual(OPEN.Cmd);
		expect(rec.channelWrites).toEqual([]);
	});

	it('writes only what the caller writes, once the channel is open', async () => {
		const { api, rec } = fakeApi({}, [SBX]);
		const channel = await new DaytonaEngine(api).openExecChannel('sbx-1', OPEN);
		channel.write(new Uint8Array([1, 2, 3]));
		expect(rec.channelWrites).toEqual([new Uint8Array([1, 2, 3])]);
	});

	it('reads back what the command wrote to stderr once the channel has closed', async () => {
		// The channel merges the two streams, so stderr goes to a file. It is where
		// the tunnel client says why it could not start.
		let close = () => {};
		const { api } = fakeApi(
			{
				openChannel: async (_s, command) => {
					rec.channels.push(command);
					return {
						send: () => {},
						onData: () => {},
						onClose: (handler) => {
							close = handler;
						},
						close: () => {},
					};
				},
				execute: async (_s, command) => {
					rec.commands.push(command);
					return ok('EADDRINUSE');
				},
			},
			[SBX],
		);
		const rec = { channels: [] as DaytonaCommand[], commands: [] as DaytonaCommand[] };
		const channel = await new DaytonaEngine(api).openExecChannel('sbx-1', OPEN);
		const said = new Promise<string>((resolve) => {
			channel.onStderr((chunk) => resolve(new TextDecoder().decode(chunk)));
		});
		expect(rec.commands).toEqual([]);
		close();
		expect(await said).toBe('EADDRINUSE');
		// The file read back is the one the command was told to write.
		const stderrPath = rec.commands[0].argv.at(-1);
		expect(rec.channels[0].argv).toContain(stderrPath);
	});

	it('closes the channel, which is what ends the in-container process', async () => {
		let closes = 0;
		const { api } = fakeApi(
			{
				openChannel: async () => ({
					send: () => {},
					onData: () => {},
					onClose: () => {},
					close: () => {
						closes += 1;
					},
				}),
			},
			[SBX],
		);
		(await new DaytonaEngine(api).openExecChannel('sbx-1', OPEN)).close();
		expect(closes).toBe(1);
	});
});

/**
 * A managed backend pulls its image from a registry, so an image reference only
 * a local Docker daemon can resolve is unusable there - and the combination that
 * produces one is ordinary: a dev server (which builds agent-base into the local
 * image store) switched onto a managed backend.
 */
describe('DaytonaEngine image reference', () => {
	it('refuses the local-build sentinel instead of letting the provider fail the build', async () => {
		// Left to Daytona this surfaces as a failed build against a Docker Hub
		// repository the operator never typed, several steps from the cause.
		const { api, rec } = fakeApi();
		await expect(
			new DaytonaEngine(api).createContainer('hezo-p1', {
				...CONFIG,
				Image: 'hezo/agent-base:latest',
			}),
		).rejects.toThrow(/local-build reference/);
		// And nothing was provisioned, so a refused image costs no sandbox.
		expect(rec.creates).toEqual([]);
	});

	it('names the override that fixes it', async () => {
		const { api } = fakeApi();
		const err = await new DaytonaEngine(api)
			.createContainer('hezo-p1', { ...CONFIG, Image: 'hezo/agent-base:latest' })
			.catch((e) => e);
		expect(err.message).toContain('containers.agentBaseImage');
	});

	it('accepts any published reference, including a project’s own', async () => {
		// The check is narrow on purpose: it refuses one known-unpullable value, not
		// every reference without a registry host - `node:24-slim` has no host
		// either and is a perfectly good image a project may legitimately name.
		//
		// Asserted as "was accepted and provisioned", not on the exact `FROM` text:
		// whether the ref reaches Daytona as a tag or digest-pinned depends on
		// whether the registry answered, which is a different property (covered
		// above) and not one this test should be coupled to.
		const { api, rec } = fakeApi();
		const engine = new DaytonaEngine(api);
		await engine.createContainer('hezo-p1', { ...CONFIG, Image: 'node:24-slim' });
		await engine.createContainer('hezo-p2', { ...CONFIG, Image: 'ghcr.io/acme/custom:1' });
		expect(rec.creates).toHaveLength(2);
		expect(rec.builds[0]).toContain('node');
		expect(rec.builds[1]).toContain('ghcr.io/acme/custom');
	});
});

describe('a full provider account', () => {
	const refusing = (status: number, body: unknown) =>
		new DaytonaEngine(
			fakeApi({
				createSandbox: async () => {
					throw new DaytonaApiError(`Daytona (${status})`, status, JSON.stringify(body));
				},
			}).api,
		).createContainer('c', CONFIG);

	it('explains a reached limit instead of pasting the provider JSON', async () => {
		await expect(
			refusing(429, { code: 'LIMIT_EXCEEDED', message: 'max_queued_vms reached' }),
		).rejects.toThrow(
			/cannot take another container: max_queued_vms reached\. .*provider dashboard/s,
		);
	});

	it('explains a spent balance the same way', async () => {
		await expect(refusing(402, { code: 'ORG_SUSPENDED' })).rejects.toThrow(
			/cannot take another container: ORG_SUSPENDED\./,
		);
	});

	it('leaves any other refusal alone', async () => {
		await expect(refusing(400, { code: 'BAD_REQUEST', message: 'bad limit' })).rejects.toThrow(
			/^Daytona \(400\)$/,
		);
	});
});

describe('host setup', () => {
	it('does nothing, because a managed sandbox has no host state', async () => {
		// The other half of removing startup's `instanceof DockerClient` branches:
		// every backend has to answer `prepareHost`, and "nothing to prepare" is a
		// real answer rather than a reason for the caller to check who it is talking
		// to. A sandbox is built from Dockerfile text on the provider's machines and
		// has no binds, so there is no image store or mount to touch here.
		const { api, rec } = fakeApi();
		const engine = new DaytonaEngine(api);

		await expect(engine.prepareHost({ dataDir: '/nonexistent' })).resolves.toBeUndefined();

		expect(rec.creates).toEqual([]);
		expect(rec.started).toEqual([]);
		expect(rec.destroyed).toEqual([]);
	});
});
