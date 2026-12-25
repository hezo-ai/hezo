/**
 * Operator-pinned settings: what a deployment fixes, and what happens when the
 * person running the instance tries to change it anyway.
 *
 * The pinning itself is the interesting half. On a managed deployment the tenant
 * is still superuser on their own instance, so a UI lock proves nothing - what
 * has to hold is that the API refuses, that the run path reads the pinned value
 * rather than the stored one, and that the stored one survives to be restored on
 * unpin.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MANAGED_MODEL_AVAILABILITIES, SandboxBackend } from '@hezo/shared';
import type { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readPolicyFile } from '../src/config/policy';
import { resetRuntimeConfig, runtimeConfig, setPolicy } from '../src/config/runtime';
import { policySchema } from '../src/config/schema';
import type { Db } from '../src/db/database';
import {
	getDefaultContainerDiskGb,
	getDefaultRamCapPerContainerGb,
	getMaxContainerMemoryGbSetting,
	getMonthlyContainerHours,
	getProjectContainerDiskGb,
	isPinned,
	MAX_CONTAINER_MEMORY_GB_KEY,
	setMonthlyContainerHours,
	setSystemMeta,
} from '../src/lib/system-meta';
import type { Env } from '../src/lib/types';
import {
	projectContainerMemoryGb,
	sumProjectContainerMemoryGb,
} from '../src/services/run-concurrency';
import {
	getSandboxBackendSetting,
	getStoredSandboxBackend,
	setStoredSandboxBackend,
} from '../src/services/sandbox/backend-store';
import { safeClose } from './helpers';
import { authHeader, createTestApp, createTestTeam, projectSlugForTeamSlug } from './helpers/app';

let app: Hono<Env>;
let db: Db;
let token: string;
let tmp: string;

/** Pin a set of settings for the duration of one case. */
function pin(
	pinned: Record<string, number | SandboxBackend>,
	managedBy = 'Acme Cloud',
	manageUrl?: string,
): void {
	setPolicy({ managedBy, manageUrl, pinned });
}

beforeAll(async () => {
	const ctx = await createTestApp();
	app = ctx.app;
	db = ctx.db;
	token = ctx.token;
	tmp = mkdtempSync(join(tmpdir(), 'hezo-policy-'));
});

afterEach(() => {
	// The policy lives in process-wide runtime config, so a case that leaves one
	// set would pin every case after it.
	resetRuntimeConfig();
});

afterAll(async () => {
	rmSync(tmp, { recursive: true, force: true });
	await safeClose(db);
});

describe('resolution', () => {
	it('reads the pinned value in place of the stored one', async () => {
		await setSystemMeta(db, MAX_CONTAINER_MEMORY_GB_KEY, '12');
		expect(await getMaxContainerMemoryGbSetting(db)).toBe(12);

		pin({ maxContainerMemoryGb: 64 });
		expect(await getMaxContainerMemoryGbSetting(db)).toBe(64);
		expect(isPinned('maxContainerMemoryGb')).toBe(true);
	});

	it('restores the stored value when the pin is lifted', async () => {
		// The honest story for an instance adopted into a managed fleet and later
		// released: pinning must never destroy what the operator chose.
		await setSystemMeta(db, MAX_CONTAINER_MEMORY_GB_KEY, '12');
		pin({ maxContainerMemoryGb: 64 });
		expect(await getMaxContainerMemoryGbSetting(db)).toBe(64);

		resetRuntimeConfig();
		expect(await getMaxContainerMemoryGbSetting(db)).toBe(12);
	});

	it('pins per key, leaving the rest to the operator', async () => {
		pin({ maxContainerMemoryGb: 64 });
		expect(isPinned('maxContainerMemoryGb')).toBe(true);
		// A deployment fixes what it bills for; disk and the RAM cap stay editable,
		// which a single "managed: true" flag could not express.
		expect(isPinned('defaultContainerDiskGb')).toBe(false);
		expect(await getDefaultContainerDiskGb(db)).toBe(5);
		expect(await getDefaultRamCapPerContainerGb(db)).toBe(2);
	});

	it('pins an hours allowance of zero as deliberately as a number', async () => {
		await setMonthlyContainerHours(db, 250);
		expect(await getMonthlyContainerHours(db)).toBe(250);
		// Zero means unlimited everywhere else a budget appears, so a deployment
		// must be able to pin "no limit" rather than only ever pinning a ceiling.
		pin({ monthlyContainerHours: 0 });
		expect(await getMonthlyContainerHours(db)).toBe(0);
	});
});

describe('PATCH /instance-settings', () => {
	async function patch(body: Record<string, unknown>) {
		return app.request('/api/instance-settings', {
			method: 'PATCH',
			headers: { ...authHeader(token), 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		});
	}

	it('refuses a pinned key with 409, naming who set it', async () => {
		pin({ maxContainerMemoryGb: 64 }, 'Acme Cloud');
		const res = await patch({ max_container_memory_gb: 32 });
		expect(res.status).toBe(409);
		const message = (await res.json()).error.message as string;
		// Named, not merely refused: the operator has to know where to go.
		expect(message).toContain('Acme Cloud');
		expect(message).toContain('max_container_memory_gb');
	});

	it('never silently ignores the write - the stored row is untouched', async () => {
		await setSystemMeta(db, MAX_CONTAINER_MEMORY_GB_KEY, '12');
		pin({ maxContainerMemoryGb: 64 });
		await patch({ max_container_memory_gb: 32 });

		resetRuntimeConfig();
		// A write that appeared to succeed and changed nothing would be the worst of
		// both, so the refusal must also leave no trace.
		expect(await getMaxContainerMemoryGbSetting(db)).toBe(12);
	});

	it('still accepts an unpinned sibling', async () => {
		pin({ maxContainerMemoryGb: 64 });
		const res = await patch({ default_container_disk_gb: 10 });
		expect(res.status).toBe(200);
		expect(await getDefaultContainerDiskGb(db)).toBe(10);
	});
});

/**
 * **A pinned per-container figure is a ceiling for the projects under it.** A
 * project's override replaces the instance default, so without this a deployment
 * that pins 2 GB containers would provision whatever size a project names. Less is
 * still a project's to choose.
 */
describe('a pinned per-container figure as a ceiling', () => {
	let projectId: string;
	let projectSlug: string;

	beforeAll(async () => {
		const team = await createTestTeam(db, { name: 'Ceiling Co' });
		projectSlug = await projectSlugForTeamSlug(db, (await team.json()).data.slug);
		const row = await db.query<{ id: string }>('SELECT id FROM projects WHERE slug = $1', [
			projectSlug,
		]);
		projectId = row.rows[0]!.id;
	});

	afterEach(async () => {
		await db.query(
			'UPDATE projects SET memory_limit_gib = NULL, container_disk_gb = NULL WHERE id = $1',
			[projectId],
		);
	});

	const patch = (body: Record<string, unknown>) =>
		app.request(`/api/projects/${projectSlug}`, {
			method: 'PATCH',
			headers: { ...authHeader(token), 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		});

	it('holds a larger project override down to the pinned figure', async () => {
		await db.query(
			'UPDATE projects SET memory_limit_gib = 8, container_disk_gb = 50 WHERE id = $1',
			[projectId],
		);
		pin({ defaultRamCapPerContainerGb: 2, defaultContainerDiskGb: 5 });

		expect(await projectContainerMemoryGb(db, projectId)).toBe(2);
		expect(await getProjectContainerDiskGb(db, projectId)).toBe(5);
		expect(await sumProjectContainerMemoryGb(db, [projectId, projectId])).toBe(4);
	});

	it('keeps a smaller project override', async () => {
		await db.query(
			'UPDATE projects SET memory_limit_gib = 1, container_disk_gb = 3 WHERE id = $1',
			[projectId],
		);
		pin({ defaultRamCapPerContainerGb: 2, defaultContainerDiskGb: 5 });

		expect(await projectContainerMemoryGb(db, projectId)).toBe(1);
		expect(await getProjectContainerDiskGb(db, projectId)).toBe(3);
	});

	it('leaves an unpinned instance’s overrides as they are', async () => {
		await db.query(
			'UPDATE projects SET memory_limit_gib = 8, container_disk_gb = 50 WHERE id = $1',
			[projectId],
		);

		expect(await projectContainerMemoryGb(db, projectId)).toBe(8);
		expect(await getProjectContainerDiskGb(db, projectId)).toBe(50);
	});

	it('refuses a project write above the ceiling with 409, naming who set it', async () => {
		pin({ defaultRamCapPerContainerGb: 2, defaultContainerDiskGb: 5 }, 'Acme Cloud');

		const memory = await patch({ memory_limit_gib: 4 });
		expect(memory.status).toBe(409);
		expect((await memory.json()).error.message).toBe(
			'memory_limit_gib is capped at 2 GB by Acme Cloud.',
		);
		const disk = await patch({ container_disk_gb: 20 });
		expect(disk.status).toBe(409);
		expect((await disk.json()).error.message).toBe(
			'container_disk_gb is capped at 5 GB by Acme Cloud.',
		);

		// Nothing was written by either refusal.
		const row = await db.query<{
			memory_limit_gib: number | null;
			container_disk_gb: number | null;
		}>('SELECT memory_limit_gib, container_disk_gb FROM projects WHERE id = $1', [projectId]);
		expect(row.rows[0]).toEqual({ memory_limit_gib: null, container_disk_gb: null });
	});

	it('accepts a project write at or below the ceiling, and clearing one', async () => {
		pin({ defaultRamCapPerContainerGb: 2, defaultContainerDiskGb: 5 });

		expect((await patch({ memory_limit_gib: 2, container_disk_gb: 3 })).status).toBe(200);
		expect((await patch({ memory_limit_gib: null, container_disk_gb: null })).status).toBe(200);
	});
});

describe('PATCH /container-hours', () => {
	it('refuses a pinned allowance, like every other pinned key', async () => {
		// The allowance is the setting a compute-metered deployment is most likely
		// to fix, and it has its own route - so it needs its own guard rather than
		// inheriting the instance-settings one.
		pin({ monthlyContainerHours: 100 }, 'Acme Cloud');
		const res = await app.request('/api/container-hours', {
			method: 'PATCH',
			headers: { ...authHeader(token), 'Content-Type': 'application/json' },
			body: JSON.stringify({ monthly_hours: 500 }),
		});
		expect(res.status).toBe(409);
		expect((await res.json()).error.message).toContain('Acme Cloud');
	});

	it('reports the pin on the read, so the control renders locked', async () => {
		pin({ monthlyContainerHours: 100 }, 'Acme Cloud', 'https://example.com/plan');
		const res = await app.request('/api/container-hours', { headers: authHeader(token) });
		const data = (await res.json()).data as Record<string, unknown>;
		expect(data.monthly_hours).toBe(100);
		expect(data.monthly_hours_pinned).toBe(true);
		expect(data.policy).toEqual({
			managed_by: 'Acme Cloud',
			manage_url: 'https://example.com/plan',
		});
	});

	it('reports how much of a pinned allowance was bought, beside the total', async () => {
		pin({ monthlyContainerHours: 30, purchasedContainerHours: 20 });
		const res = await app.request('/api/container-hours', { headers: authHeader(token) });
		const data = (await res.json()).data as Record<string, unknown>;
		expect(data.monthly_hours).toBe(30);
		expect(data.purchased_hours).toBe(20);
	});

	it('reports no bought hours when the deployment names none', async () => {
		pin({ monthlyContainerHours: 30 });
		const pinned = await app.request('/api/container-hours', { headers: authHeader(token) });
		expect(((await pinned.json()).data as Record<string, unknown>).purchased_hours).toBe(0);

		resetRuntimeConfig();
		const unmanaged = await app.request('/api/container-hours', { headers: authHeader(token) });
		expect(((await unmanaged.json()).data as Record<string, unknown>).purchased_hours).toBe(0);
	});
});

describe('GET /instance-settings', () => {
	async function payload() {
		const res = await app.request('/api/instance-settings', { headers: authHeader(token) });
		expect(res.status).toBe(200);
		return (await res.json()).data as Record<string, unknown>;
	}

	it('carries no policy on an ordinary instance', async () => {
		const data = await payload();
		expect(data.policy).toBeNull();
		expect(data.max_container_memory_gb_pinned).toBe(false);
		expect(data.monthly_hours_pinned).toBe(false);
	});

	it('reports a pinned hours allowance, which every page reads to offer buying more', async () => {
		pin({ monthlyContainerHours: 100 }, 'Acme Cloud', 'https://example.com/plan');
		const data = await payload();
		expect(data.monthly_hours_pinned).toBe(true);
		expect(data.max_container_memory_gb_pinned).toBe(false);
	});

	it('reports which keys are pinned, and who to ask', async () => {
		pin({ maxContainerMemoryGb: 64 }, 'Acme Cloud', 'https://example.com/plan');
		const data = await payload();
		expect(data.max_container_memory_gb_pinned).toBe(true);
		expect(data.default_container_disk_gb_pinned).toBe(false);
		expect(data.policy).toEqual({
			managed_by: 'Acme Cloud',
			manage_url: 'https://example.com/plan',
		});
	});
});

describe('the policy file', () => {
	function write(name: string, contents: string): string {
		const path = join(tmp, name);
		writeFileSync(path, contents);
		return path;
	}

	it('reads a valid file', () => {
		const path = write(
			'good.json',
			JSON.stringify({ managedBy: 'Acme Cloud', pinned: { maxContainerMemoryGb: 64 } }),
		);
		expect(readPolicyFile(path)).toEqual({
			managedBy: 'Acme Cloud',
			pinned: { maxContainerMemoryGb: 64 },
		});
	});

	it('returns null for a malformed file rather than an empty policy', () => {
		// The distinction the reload path depends on: a deployment mid-write must
		// leave the previous pins standing, not silently unpin what it bills for.
		expect(readPolicyFile(write('broken.json', '{ not json'))).toBeNull();
		expect(readPolicyFile(join(tmp, 'absent.json'))).toBeNull();
		expect(readPolicyFile(write('wrong.json', JSON.stringify({ pinned: {} })))).toBeNull();
	});

	it('rejects a manageUrl that is not https', () => {
		// Operator-authored, so a typo should be loud at parse rather than a dead
		// link discovered by whoever clicks it - and `javascript:` must never reach
		// an href at all.
		for (const manageUrl of ['http://example.com/plan', 'javascript:alert(1)']) {
			expect(() => policySchema.parse({ managedBy: 'Acme', manageUrl, pinned: {} })).toThrow();
		}
		expect(() =>
			policySchema.parse({ managedBy: 'Acme', manageUrl: 'https://example.com/plan', pinned: {} }),
		).not.toThrow();
	});

	// **An instant, with its offset.** A bare date or a local time is a start
	// that means something different on every machine reading it.
	it('pins where hours start counting as an ISO timestamp, and refuses anything else', () => {
		expect(
			policySchema.parse({
				managedBy: 'Acme',
				pinned: { containerHoursSince: '2026-10-20T14:30:00.000Z' },
			}).pinned.containerHoursSince,
		).toBe('2026-10-20T14:30:00.000Z');
		for (const containerHoursSince of ['2026-10-20', '2026-10-20T14:30:00', 'yesterday', 1]) {
			expect(() =>
				policySchema.parse({ managedBy: 'Acme', pinned: { containerHoursSince } }),
			).toThrow();
		}
	});

	// **A share of the pinned total, never an addition to it.** A split that
	// does not add up would render a per-period figure the deployment never sold.
	it('pins the bought share of the hours allowance, and refuses one that does not fit inside it', () => {
		const parse = (pinned: Record<string, unknown>) =>
			policySchema.parse({ managedBy: 'Acme', pinned }).pinned;
		expect(parse({ monthlyContainerHours: 30, purchasedContainerHours: 20 })).toEqual({
			monthlyContainerHours: 30,
			purchasedContainerHours: 20,
		});
		expect(
			parse({ monthlyContainerHours: 20, purchasedContainerHours: 20 }).purchasedContainerHours,
		).toBe(20);
		expect(
			parse({ monthlyContainerHours: 10, purchasedContainerHours: 0 }).purchasedContainerHours,
		).toBe(0);

		expect(() => parse({ monthlyContainerHours: 10, purchasedContainerHours: 11 })).toThrow(
			/purchasedContainerHours[\s\S]*more than the 10 pinned/,
		);
		expect(() => parse({ purchasedContainerHours: 5 })).toThrow(
			/purchasedContainerHours[\s\S]*not pinned/,
		);
		for (const purchasedContainerHours of [-1, 2.5, '5']) {
			expect(() => parse({ monthlyContainerHours: 10, purchasedContainerHours })).toThrow();
		}
	});

	it('refuses a policy file whose bought hours exceed the allowance, keeping the last good one', () => {
		const path = write(
			'oversold.json',
			JSON.stringify({
				managedBy: 'Acme Cloud',
				pinned: { monthlyContainerHours: 10, purchasedContainerHours: 20 },
			}),
		);
		expect(readPolicyFile(path)).toBeNull();
	});

	it('pins whether the managed model is offered, by name, and refuses any other word', () => {
		for (const managedModel of MANAGED_MODEL_AVAILABILITIES) {
			expect(policySchema.parse({ managedBy: 'Acme', pinned: { managedModel } }).pinned).toEqual({
				managedModel,
			});
		}
		for (const managedModel of ['off', 'hidden', true, '']) {
			expect(() => policySchema.parse({ managedBy: 'Acme', pinned: { managedModel } })).toThrow();
		}
	});

	it('takes the managed model’s settings, with an address only beside its key', () => {
		const parse = (managedModelSettings: unknown) =>
			policySchema.parse({ managedBy: 'Acme', pinned: {}, managedModelSettings })
				.managedModelSettings;
		const model = { model: 'vendor/model', contextTokens: 1_048_576 };
		const full = {
			...model,
			requestHeaders: { 'x-session-id': 'tenant-1' },
			requestBody: { provider: { only: ['one-host'], allow_fallbacks: false } },
			endpoint: { baseUrl: 'https://models.example/api', apiKey: 'sk-managed' },
		};
		expect(parse(model)).toEqual(model);
		expect(parse(full)).toEqual(full);

		// A model whose window nobody states is one Claude Code guesses for.
		expect(() => parse({ model: 'vendor/model' })).toThrow(/contextTokens/);
		// A key sent to an address it was not made for is handed to somebody else.
		expect(() => parse({ ...model, endpoint: { baseUrl: 'https://models.example/api' } })).toThrow(
			/apiKey/,
		);
		expect(() => parse({ ...model, endpoint: { apiKey: 'sk-managed' } })).toThrow(/baseUrl/);
		expect(() =>
			parse({ ...model, endpoint: { baseUrl: 'ftp://models.example', apiKey: 'k' } }),
		).toThrow(/http: or https:/);
		expect(() => parse({ ...model, requestHeaders: { 'x-a': 'b\nx-c: d' } })).toThrow(/line break/);
		expect(() => parse({ ...model, baseUrl: 'https://models.example/api' })).toThrow();
	});

	it('rejects an unknown pinnable key rather than ignoring it', () => {
		// `.strict()` throughout: a deployment that misspells a key must find out,
		// not discover later that the setting was never pinned.
		expect(() =>
			policySchema.parse({ managedBy: 'Acme', pinned: { maxContainerMemoryGB: 64 } }),
		).toThrow();
	});
});

describe('hot reload', () => {
	it('swaps the policy slice and leaves the rest of the config alone', () => {
		const before = runtimeConfig();
		pin({ maxContainerMemoryGb: 64 });
		const after = runtimeConfig();

		// The point of a narrow setter: a plan change must not restart the server,
		// and must not imply that the data dir or the port could change with it.
		expect(after.policy?.pinned.maxContainerMemoryGb).toBe(64);
		expect(after.dataDir).toBe(before.dataDir);
		expect(after.port).toBe(before.port);
	});
});

/**
 * The backend is the one pinnable setting that is a name rather than a number,
 * and the one whose stored value can point somewhere the host cannot provide -
 * a deployment running containers on a remote service has no local runtime, so
 * an operator switching back to it breaks every run.
 */
describe('a pinned container backend', () => {
	afterEach(() => resetRuntimeConfig());

	it("wins over the operator's stored choice", async () => {
		await setStoredSandboxBackend(db, SandboxBackend.Docker);
		expect(await getSandboxBackendSetting(db)).toBe(SandboxBackend.Docker);

		pin({ backend: SandboxBackend.Daytona });
		expect(await getSandboxBackendSetting(db)).toBe(SandboxBackend.Daytona);
		expect(isPinned('backend')).toBe(true);

		// The operator's choice survives underneath, to be restored on unpin.
		resetRuntimeConfig();
		expect(await getSandboxBackendSetting(db)).toBe(SandboxBackend.Docker);
	});

	it('refuses a switch through the API, rather than accepting and ignoring it', async () => {
		pin({ backend: SandboxBackend.Daytona });
		const res = await app.request('/api/sandbox-backend', {
			method: 'PATCH',
			headers: { ...authHeader(token), 'Content-Type': 'application/json' },
			body: JSON.stringify({ backend: SandboxBackend.Docker }),
		});
		expect(res.status).toBe(409);
		const body = (await res.json()) as { error: { message: string } };
		expect(body.error.message).toContain('Acme Cloud');

		// And the refusal was real: nothing was written.
		expect(await getStoredSandboxBackend(db)).toBe(SandboxBackend.Docker);
	});

	// Only the flag: who fixed it comes from the instance-settings payload the
	// notice already reads, and a second copy here is one more thing to disagree.
	it('tells the page it is locked', async () => {
		pin({ backend: SandboxBackend.Daytona });
		const res = await app.request('/api/sandbox-backend-info', { headers: authHeader(token) });
		expect(res.status).toBe(200);
		const { data } = (await res.json()) as { data: { backend_pinned: boolean } };
		expect(data.backend_pinned).toBe(true);

		// And the name is served, once, from where the notice looks for it.
		const settings = await app.request('/api/instance-settings', { headers: authHeader(token) });
		const banner = (await settings.json()) as { data: { policy: { managed_by: string } | null } };
		expect(banner.data.policy?.managed_by).toBe('Acme Cloud');
	});

	it('leaves an unpinned instance alone', async () => {
		const res = await app.request('/api/sandbox-backend-info', { headers: authHeader(token) });
		const { data } = (await res.json()) as { data: { backend_pinned: boolean } };
		expect(data.backend_pinned).toBe(false);
	});

	it('is validated by the policy schema like every other pinned key', () => {
		expect(() =>
			policySchema.parse({ managedBy: 'Acme', pinned: { backend: 'not-a-backend' } }),
		).toThrow();
		expect(
			policySchema.parse({ managedBy: 'Acme', pinned: { backend: 'daytona' } }).pinned.backend,
		).toBe('daytona');
	});
});
