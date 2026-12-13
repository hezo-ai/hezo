import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MasterKeyManager } from '../src/crypto/master-key';
import type { Db } from '../src/db/database';
import type { Env } from '../src/lib/types';
import { safeClose } from './helpers';
import { createTestApp, createTestProject, createTestTeam, mintAgentToken } from './helpers/app';
import { callMcpTool } from './helpers/mcp-call';

// The half of the task advisories that needs the board: whether an identifier in
// a title is a real task, whether the same work is already open, and whether a
// sub-task waits on a task above it. The text rules are covered in
// packages/shared/test/task-lint.test.ts.

let app: Hono<Env>;
let db: Db;
let masterKeyManager: MasterKeyManager;
let adminToken: string;
let teamId: string;
let captainId: string;
let projectSlug: string;

interface Written {
	id: string;
	identifier: string;
	warning?: string;
	error?: string;
}

beforeAll(async () => {
	const ctx = await createTestApp();
	({ app, db, masterKeyManager } = ctx);
	adminToken = ctx.token;
	teamId = (await (await createTestTeam(db, { name: 'Quality' })).json()).data.id;
	projectSlug = (await (await createTestProject(db, teamId, { name: 'Quality' })).json()).data.slug;
	const captain = await db.query<{ id: string }>(
		`SELECT ma.id FROM member_agents ma JOIN members m ON m.id = ma.id
		  WHERE m.team_id = $1 AND ma.slug = 'captain'`,
		[teamId],
	);
	captainId = captain.rows[0].id;
});

afterAll(async () => {
	await safeClose(db);
});

/** Call a tool as the Captain, in a run on `onTask` where the tool is scoped to one. */
async function asAgent<T = Written>(tool: string, args: object, onTask?: string): Promise<T> {
	const { token } = await mintAgentToken(db, masterKeyManager, captainId, teamId, onTask);
	return (await callMcpTool(app, token, tool, { project: projectSlug, ...args })) as T;
}

function createTask(title: string, args: object = {}): Promise<Written> {
	return asAgent('create_task', {
		title,
		description: 'Done when the admin can see it working.',
		assignee_slug: 'captain',
		...args,
	});
}

describe('task quality warnings', () => {
	it('says nothing about a well-named task, and judges only what a person did not write', async () => {
		expect((await createTask('Visitors can pay by card')).warning).toBeUndefined();
		const byAdmin = (await callMcpTool(app, adminToken, 'create_task', {
			project: projectSlug,
			title: 'Fix',
			assignee_slug: 'captain',
		})) as unknown as Written;
		expect(byAdmin.error).toBeUndefined();
		expect(byAdmin.warning).toBeUndefined();
	});

	it('writes the task and still warns about a missing description and a vague title', async () => {
		const task = await createTask('Fix it', { description: undefined });
		expect(task.identifier).toBeTruthy();
		expect(task.warning).toContain('no description');
		expect(task.warning).toContain('Name the thing');
	});

	it('flags an identifier in a title only when it is a real task', async () => {
		const target = await createTask('Publish the price list');
		expect((await createTask(`Follow up on ${target.identifier}`)).warning).toContain(
			`The title names ${target.identifier}`,
		);
		expect((await createTask('Store names as UTF-8')).warning).toBeUndefined();
	});

	it('flags a title already open beside it, and not one that is closed or nested elsewhere', async () => {
		const first = await createTask('Write the launch post');
		const nested = await createTask('Write the launch post', { parent_task_id: first.identifier });
		expect(nested.warning).toBeUndefined();
		expect((await createTask('Redo: write launch post')).warning).toContain(
			`${first.identifier} is open with the same title`,
		);
		await db.query(`UPDATE tasks SET status = 'cancelled' WHERE title ILIKE '%launch post%'`);
		expect((await createTask('Write the launch post')).warning).toBeUndefined();
	});

	it('lets the rounds of a standing task share a title', async () => {
		const standing = await createTask('Keep prices current');
		await db.query(`UPDATE tasks SET rules = 'Repeats weekly.' WHERE id = $1`, [standing.id]);
		const round = { parent_task_id: standing.identifier };
		await createTask('Sweep the price list', round);
		expect((await createTask('Sweep the price list', round)).warning).toBeUndefined();
	});

	it('flags a sub-task that waits on a task above it, and not the ordinary other way round', async () => {
		const top = await createTask('Open the shop');
		const middle = await createTask('Stock the shop', { parent_task_id: top.identifier });
		const stuck = await createTask('Order the first stock', {
			parent_task_id: middle.identifier,
			blocked_by_task_ids: [top.identifier],
		});
		expect(stuck.warning).toContain(`waits on ${top.identifier}, which it sits under`);

		const parentWaits = await asAgent<{ warning?: string; error?: string }>('add_task_blocker', {
			task_id: top.identifier,
			blocked_by_task_id: middle.identifier,
		});
		expect(parentWaits.error).toBeUndefined();
		expect(parentWaits.warning).toBeUndefined();
	});

	it('flags the same deadlock when the blocker is added later', async () => {
		const top = await createTask('Open the cafe');
		const child = await createTask('Hire the cook', { parent_task_id: top.identifier });
		const edge = await asAgent<{ id: string; warning?: string }>('add_task_blocker', {
			task_id: child.identifier,
			blocked_by_task_id: top.identifier,
		});
		expect(edge.id).toBeTruthy();
		expect(edge.warning).toContain(`waits on ${top.identifier}`);
	});

	it('keys a batch per item', async () => {
		const results = await asAgent<Array<{ ok: boolean; task: Written }>>('create_tasks', {
			items: [
				{ title: 'Phase 1: menu', description: 'The menu.', assignee_slug: 'captain' },
				{ title: 'Phase 2: menu', description: 'Its photos.', assignee_slug: 'captain' },
				{ title: 'Round 2 menu', description: 'More.', assignee_slug: 'captain' },
			],
		});
		expect(results.map((r) => r.task.warning !== undefined)).toEqual([false, false, true]);
	});

	it('on an update, judges only the fields the call changed', async () => {
		const task = await createTask('Review', { description: undefined });
		const prioritised = await asAgent(
			'update_task',
			{ task_id: task.identifier, priority: 'high' },
			task.id,
		);
		expect(prioritised.error).toBeUndefined();
		expect(prioritised.warning).toBeUndefined();
		const renamed = await asAgent(
			'update_task',
			{ task_id: task.identifier, title: 'Update menu.md' },
			task.id,
		);
		expect(renamed.warning).toContain('names a file');
		expect(renamed.warning).not.toContain('no description');
	});
});
