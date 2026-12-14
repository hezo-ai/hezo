import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MasterKeyManager } from '../src/crypto/master-key';
import type { Db } from '../src/db/database';
import { waitForBackground } from '../src/lib/background';
import type { Env } from '../src/lib/types';
import { safeClose } from './helpers';
import {
	authHeader,
	createAgentRun,
	createTestApp,
	createTestProject,
	createTestTeam,
	mintAgentToken,
} from './helpers/app';
import { callMcpTool } from './helpers/mcp-call';

let app: Hono<Env>;
let db: Db;
let masterKeyManager: MasterKeyManager;
let adminToken: string;
let teamId: string;
let slug: string;
let captainId: string;
let otherSlug: string;
let otherCaptainId: string;

interface TaskRow {
	id: string;
	identifier: string;
	status: string;
	superseded_by_identifier: string | null;
	supersedes: string[];
	waiting_task_count: number;
	unread_ask_count: number;
}

async function captainOf(team: string): Promise<string> {
	const r = await db.query<{ id: string }>(
		`SELECT ma.id FROM member_agents ma JOIN members m ON m.id = ma.id
		  WHERE m.team_id = $1 AND ma.slug = 'captain'`,
		[team],
	);
	return r.rows[0].id;
}

beforeAll(async () => {
	const ctx = await createTestApp();
	({ app, db, masterKeyManager } = ctx);
	adminToken = ctx.token;
	teamId = (await (await createTestTeam(db, { name: 'Supersede' })).json()).data.id;
	slug = (await (await createTestProject(db, teamId, { name: 'Supersede' })).json()).data.slug;
	captainId = await captainOf(teamId);
	const otherTeam = (await (await createTestTeam(db, { name: 'Elsewhere' })).json()).data.id;
	otherSlug = (await (await createTestProject(db, otherTeam, { name: 'Elsewhere' })).json()).data
		.slug;
	otherCaptainId = await captainOf(otherTeam);
});

afterAll(async () => {
	await safeClose(db);
});

function request(method: string, path: string, body?: object, token = adminToken) {
	return app.request(`/api/projects/${path}`, {
		method,
		headers: { ...authHeader(token), 'Content-Type': 'application/json' },
		body: body ? JSON.stringify(body) : undefined,
	});
}

async function createTask(
	title: string,
	args: object = {},
	project = slug,
	assignee = captainId,
): Promise<TaskRow> {
	const res = await request('POST', `${project}/tasks`, { title, assignee_id: assignee, ...args });
	expect(res.status).toBe(201);
	return (await res.json()).data;
}

async function readTask(task: TaskRow): Promise<TaskRow> {
	return (await (await request('GET', `${slug}/tasks/${task.identifier}`)).json()).data;
}

async function setStatus(task: TaskRow, status: string): Promise<void> {
	expect((await request('PATCH', `${slug}/tasks/${task.id}`, { status })).status).toBe(200);
}

async function waitOn(task: TaskRow, blocker: TaskRow): Promise<void> {
	const res = await request('POST', `${slug}/tasks/${task.id}/dependencies`, {
		blocked_by_task_id: blocker.id,
	});
	expect(res.status).toBe(201);
}

async function blockersOf(task: TaskRow): Promise<string[]> {
	const r = await db.query<{ identifier: string }>(
		`SELECT b.identifier FROM task_dependencies d JOIN tasks b ON b.id = d.blocked_by_task_id
		  WHERE d.task_id = $1 ORDER BY b.number`,
		[task.id],
	);
	return r.rows.map((row) => row.identifier);
}

function supersede(task: TaskRow, by: string | undefined, token = adminToken) {
	return request('POST', `${slug}/tasks/${task.id}/supersede`, { superseded_by: by }, token);
}

async function systemNotes(task: TaskRow, kind: string): Promise<Record<string, unknown>[]> {
	const r = await db.query<{ content: Record<string, unknown> }>(
		`SELECT content FROM task_comments
		  WHERE task_id = $1 AND content_type = 'system' AND content->>'kind' = $2
		  ORDER BY created_at`,
		[task.id, kind],
	);
	return r.rows.map((row) => row.content);
}

async function wakeupsFor(task: TaskRow, reason: string): Promise<number> {
	const r = await db.query<{ count: number }>(
		`SELECT count(*)::int AS count FROM agent_wakeup_requests
		  WHERE payload->>'task_id' = $1 AND payload->>'reason' = $2 AND status <> 'deferred'`,
		[task.id, reason],
	);
	return r.rows[0].count;
}

describe('superseding a task', () => {
	it('cancels the task, links the pair, and says so on both threads', async () => {
		const old = await createTask('Plan the full rebuild');
		const replacement = await createTask('Rebuild in two steps');

		expect((await supersede(old, replacement.identifier)).status).toBe(200);

		const after = await readTask(old);
		expect(after.status).toBe('cancelled');
		expect(after.superseded_by_identifier).toBe(replacement.identifier);
		const target = await readTask(replacement);
		expect(target.status).toBe('backlog');
		expect(target.supersedes).toEqual([old.identifier]);

		expect(await systemNotes(old, 'superseded_by')).toMatchObject([
			{
				task_identifier: replacement.identifier,
				moved: [],
				released: [],
				text: `Superseded by ${replacement.identifier}. Continue the work there.`,
			},
		]);
		expect(await systemNotes(replacement, 'supersedes')).toMatchObject([
			{ task_identifier: old.identifier, text: `Supersedes ${old.identifier}.` },
		]);
		expect(await systemNotes(old, 'status_change')).toMatchObject([{ to: 'cancelled' }]);
	});

	it('keeps waiting tasks blocked, on the replacement', async () => {
		const old = await createTask('Choose a supplier');
		const replacement = await createTask('Choose two suppliers');
		const waiting = await createTask('Place the order');
		const finished = await createTask('Write the brief');
		await waitOn(waiting, old);
		await waitOn(finished, old);
		await setStatus(finished, 'done');
		expect((await readTask(old)).waiting_task_count).toBe(1);

		expect((await supersede(old, replacement.id)).status).toBe(200);

		expect(await blockersOf(waiting)).toEqual([replacement.identifier]);
		expect((await readTask(waiting)).status).toBe('blocked');
		expect(await wakeupsFor(waiting, 'unblocked')).toBe(0);
		expect(await blockersOf(finished)).toEqual([old.identifier]);
		expect(await systemNotes(old, 'superseded_by')).toMatchObject([
			{ moved: [waiting.identifier], released: [] },
		]);

		await setStatus(replacement, 'cancelled');
		expect((await readTask(waiting)).status).toBe('backlog');
	});

	it('leaves one wait when a task already waited on both', async () => {
		const old = await createTask('Draft the terms');
		const replacement = await createTask('Draft the new terms');
		const waiting = await createTask('Publish the terms');
		await waitOn(waiting, old);
		await waitOn(waiting, replacement);
		expect((await supersede(old, replacement.id)).status).toBe(200);
		expect(await blockersOf(waiting)).toEqual([replacement.identifier]);
	});

	it('lets a task go when the replacement could never finish before it', async () => {
		const old = await createTask('Map the old routes');
		const replacement = await createTask('Map every route');
		const before = await createTask('List the routes');
		const under = await createTask('Map the checkout', { parent_task_id: replacement.id });
		await waitOn(replacement, before);
		for (const task of [replacement, before, under]) await waitOn(task, old);

		expect((await supersede(old, replacement.id)).status).toBe(200);

		expect(await blockersOf(replacement)).toEqual([before.identifier]);
		expect(await blockersOf(before)).toEqual([]);
		expect(await blockersOf(under)).toEqual([]);
		expect((await readTask(before)).status).toBe('backlog');
		expect(await wakeupsFor(before, 'unblocked')).toBe(1);
		const [note] = await systemNotes(old, 'superseded_by');
		expect(note.moved).toEqual([]);
		expect([...(note.released as string[])].sort()).toEqual(
			[before, under].map((t) => t.identifier).sort(),
		);
	});

	it('lets a task go when the replacement waits for its parent to finish', async () => {
		const old = await createTask('Choose the printer');
		const replacement = await createTask('Choose a local printer');
		const parent = await createTask('Make the booklet');
		const child = await createTask('Print the booklet', { parent_task_id: parent.id });
		await waitOn(replacement, parent);
		await waitOn(child, old);

		expect((await supersede(old, replacement.id)).status).toBe(200);

		expect(await blockersOf(child)).toEqual([]);
		expect(await blockersOf(replacement)).toEqual([parent.identifier]);
		const [note] = await systemNotes(old, 'superseded_by');
		expect(note.released).toEqual([child.identifier]);
	});

	it('stops the run in progress and wakes the parent', async () => {
		const parent = await createTask('Launch the shop');
		const old = await createTask('Build the old checkout', { parent_task_id: parent.id });
		const replacement = await createTask('Build the checkout');
		const runId = await createAgentRun(db, captainId, teamId, old.id);

		expect((await supersede(old, replacement.id)).status).toBe(200);
		await waitForBackground();

		const run = await db.query<{ status: string }>(
			'SELECT status FROM heartbeat_runs WHERE id = $1',
			[runId],
		);
		expect(run.rows[0].status).toBe('cancelled');
		expect(await wakeupsFor(parent, 'children_closed')).toBe(1);
	});

	it('takes the unseen asks out of the inbox, and leaves the seen ones', async () => {
		const old = await createTask('Pick the colours');
		const replacement = await createTask('Pick the whole palette');
		const { token } = await mintAgentToken(db, masterKeyManager, captainId, teamId, old.id);
		for (const text of ['@admin please pick the first colour.', '@admin please pick the second.']) {
			const posted = await callMcpTool(app, token, 'create_comment', {
				project: slug,
				task_id: old.id,
				content: text,
			});
			expect(posted).toMatchObject({ task_id: old.id });
		}
		await db.query(
			`UPDATE admin_mentions SET read_at = now()
			  WHERE id = (SELECT id FROM admin_mentions WHERE task_id = $1 ORDER BY created_at LIMIT 1)`,
			[old.id],
		);

		expect((await supersede(old, replacement.id)).status).toBe(200);

		const left = await db.query<{ read: boolean; archived: boolean }>(
			`SELECT read_at IS NOT NULL AS read, archived_at IS NOT NULL AS archived
			   FROM admin_mentions WHERE task_id = $1 ORDER BY created_at`,
			[old.id],
		);
		expect(left.rows).toEqual([
			{ read: true, archived: false },
			{ read: false, archived: true },
		]);
		const groups = await (await request('GET', `${slug}/inbox/ask-groups`)).json();
		const unread = groups.data.filter(
			(g: { task_id: string; unread_count: number }) => g.task_id === old.id && g.unread_count > 0,
		);
		expect(unread).toEqual([]);
	});

	it('drops the link when the task is re-opened', async () => {
		const old = await createTask('Write the guide');
		const replacement = await createTask('Write the handbook');
		expect((await supersede(old, replacement.id)).status).toBe(200);
		await setStatus(old, 'in_progress');
		expect((await readTask(old)).superseded_by_identifier).toBeNull();
		expect((await readTask(replacement)).supersedes).toEqual([]);
	});

	it('brings the unseen asks back when the task is re-opened', async () => {
		const old = await createTask('Choose the venue');
		const replacement = await createTask('Choose the venue and the date');
		const { token } = await mintAgentToken(db, masterKeyManager, captainId, teamId, old.id);
		await callMcpTool(app, token, 'create_comment', {
			project: slug,
			task_id: old.id,
			content: '@admin please pick the hall or the garden.',
		});
		const asks = async () =>
			(await (await request('GET', `${slug}/tasks/${old.id}/asks`)).json()).data.length;
		expect(await asks()).toBe(1);
		expect((await supersede(old, replacement.id)).status).toBe(200);
		expect(await asks()).toBe(0);
		await setStatus(old, 'in_progress');
		expect(await asks()).toBe(1);
	});

	it('moves a task that the replacement only once waited on', async () => {
		const old = await createTask('Draft the menu');
		const replacement = await createTask('Draft the full menu');
		const finished = await createTask('List the dishes');
		const waiting = await createTask('Print the menu');
		await waitOn(replacement, finished);
		await waitOn(finished, waiting);
		await waitOn(waiting, old);
		await db.query(`UPDATE tasks SET status = 'done' WHERE id = $1`, [finished.id]);
		expect((await supersede(old, replacement.id)).status).toBe(200);
		expect(await blockersOf(waiting)).toEqual([replacement.identifier]);
	});

	it('refuses an empty request body', async () => {
		const old = await createTask('Order the flowers');
		const response = await app.request(`/api/projects/${slug}/tasks/${old.id}/supersede`, {
			method: 'POST',
			headers: { ...authHeader(adminToken), 'Content-Type': 'application/json' },
			body: 'null',
		});
		expect(response.status).toBe(400);
	});

	it('refuses a replacement that cannot carry the work on, and changes nothing', async () => {
		const old = await createTask('Tidy the store room');
		const closed = await createTask('Tidy one shelf');
		await setStatus(closed, 'done');
		const elsewhere = await createTask('Tidy another shop', {}, otherSlug, otherCaptainId);

		const refusals: Array<[string | undefined, number, string]> = [
			[old.id, 400, 'cannot supersede itself'],
			[closed.id, 400, `${closed.identifier} is done`],
			[elsewhere.id, 404, 'not a task in this project'],
			['ZZZ-999', 404, 'not a task in this project'],
			[undefined, 400, 'superseded_by is required'],
		];
		for (const [by, status, message] of refusals) {
			const res = await supersede(old, by);
			expect(res.status, message).toBe(status);
			expect((await res.json()).error.message).toContain(message);
		}
		expect((await readTask(old)).status).toBe('backlog');
	});

	it('refuses a task that is closed, has open sub-tasks, or is not the admin’s to close', async () => {
		const replacement = await createTask('Run the spring sale');
		const closed = await createTask('Run the winter sale');
		await setStatus(closed, 'cancelled');
		expect((await supersede(closed, replacement.id)).status).toBe(400);

		const parent = await createTask('Run the autumn sale');
		const child = await createTask('Print the autumn posters', { parent_task_id: parent.id });
		const refused = await supersede(parent, replacement.id);
		expect(refused.status).toBe(400);
		expect((await refused.json()).error.message).toContain(
			`Cannot supersede this task — sub-task still open: ${child.identifier}`,
		);

		const { token } = await mintAgentToken(db, masterKeyManager, captainId, teamId, parent.id);
		// Agents work through tools, and none of those supersedes a task.
		expect((await supersede(child, replacement.id, token)).status).toBe(401);
		expect((await readTask(child)).status).toBe('backlog');
	});
});
