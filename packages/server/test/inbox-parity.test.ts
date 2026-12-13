/**
 * The dashboard's action-items widget links straight to the inbox, so it lists
 * and counts exactly the inbox's *unread* rows - never one the inbox cannot
 * show. This holds the endpoints together against drift:
 *
 *   GET /projects/:projectId/inbox/needs-you  (dashboard widget)
 *   GET /projects/:projectId/inbox/ask-groups + /approvals  (what the inbox lists)
 *   GET /projects/:projectId/inbox/count     (the sidebar/rail badge)
 *
 * The project is seeded with an @admin ask and a credential request on one task,
 * an ask on a second task, and an approval, plus rows the inbox's unread filter
 * drops.
 */
import {
	type AdminAskGroup,
	type AdminMentionItem,
	ApprovalStatus,
	ApprovalType,
	type ProjectNeedsYou,
	TaskStatus,
} from '@hezo/shared';
import type { Hono } from 'hono';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Db } from '../src/db/database';
import type { Env } from '../src/lib/types';
import { safeClose } from './helpers';
import { authHeader, createTestApp, createTestProject, createTestTeam } from './helpers/app';

let app: Hono<Env>;
let db: Db;
let token: string;
let teamId: string;
let projectSlug: string;
let agentId: string;
let credentialCommentId: string;
let askTaskId: string;

async function seedComment(taskId: string, contentType: string, content: object): Promise<string> {
	const res = await db.query<{ id: string }>(
		`INSERT INTO task_comments (task_id, author_member_id, content_type, content)
		 VALUES ($1, $2, $3::comment_content_type, $4::jsonb)
		 RETURNING id`,
		[taskId, agentId, contentType, JSON.stringify(content)],
	);
	return res.rows[0].id;
}

beforeAll(async () => {
	const ctx = await createTestApp();
	app = ctx.app;
	db = ctx.db;
	token = ctx.token;

	const teamRes = await createTestTeam(db, { name: 'Parity Co' });
	teamId = (await teamRes.json()).data.id;

	const projectRes = await createTestProject(db, teamId, { name: 'Parity Project' });
	const project = (await projectRes.json()).data;
	projectSlug = project.slug;

	const agentRes = await app.request(`/api/projects/${projectSlug}/agents`, {
		method: 'POST',
		headers: { ...authHeader(token), 'Content-Type': 'application/json' },
		body: JSON.stringify({ title: 'Parity Runner' }),
	});
	agentId = (await agentRes.json()).data.id;

	const createTask = async (title: string): Promise<string> => {
		const res = await app.request(`/api/projects/${projectSlug}/tasks`, {
			method: 'POST',
			headers: { ...authHeader(token), 'Content-Type': 'application/json' },
			body: JSON.stringify({ title, assignee_id: agentId }),
		});
		return (await res.json()).data.id;
	};
	const taskId = await createTask('Parity work');
	askTaskId = taskId;
	const secondTaskId = await createTask('Second parity work');
	await db.query(`UPDATE tasks SET status = $1::task_status WHERE id = $2`, [
		TaskStatus.InProgress,
		taskId,
	]);

	const admin = await db.query<{ id: string }>(
		`SELECT id FROM users WHERE is_superuser = true ORDER BY created_at LIMIT 1`,
	);
	const adminUserId = admin.rows[0].id;

	// Pending approval + unread mention: in both surfaces.
	await db.query(
		`INSERT INTO approvals (team_id, type, requested_by_member_id, payload, status)
		 VALUES ($1, $2::approval_type, $3, $4::jsonb, $5::approval_status)`,
		[
			teamId,
			ApprovalType.Strategy,
			agentId,
			JSON.stringify({ action: 'update_prd', filename: 'prd.md' }),
			ApprovalStatus.Pending,
		],
	);
	const unreadComment = await seedComment(taskId, 'text', { text: '@admin sign this off' });
	await db.query(
		`INSERT INTO admin_mentions (team_id, task_id, comment_id, user_id) VALUES ($1, $2, $3, $4)`,
		[teamId, taskId, unreadComment, adminUserId],
	);

	const otherTaskAsk = await seedComment(secondTaskId, 'text', { text: '@admin which date?' });
	await db.query(
		`INSERT INTO admin_mentions (team_id, task_id, comment_id, user_id) VALUES ($1, $2, $3, $4)`,
		[teamId, secondTaskId, otherTaskAsk, adminUserId],
	);

	// A read mention and a resolved approval: in neither surface's unread set.
	const readComment = await seedComment(taskId, 'text', { text: '@admin already handled' });
	await db.query(
		`INSERT INTO admin_mentions (team_id, task_id, comment_id, user_id, read_at)
		 VALUES ($1, $2, $3, $4, now())`,
		[teamId, taskId, readComment, adminUserId],
	);
	await db.query(
		`INSERT INTO approvals (team_id, type, requested_by_member_id, payload, status, resolved_at)
		 VALUES ($1, $2::approval_type, $3, '{}'::jsonb, $4::approval_status, now())`,
		[teamId, ApprovalType.Hire, agentId, ApprovalStatus.Approved],
	);

	// An unanswered credential request, raised into the inbox the way
	// request_credential does it.
	credentialCommentId = await seedComment(taskId, 'credential_request', {
		name: 'PARITY_API_KEY',
		kind: 'api_key',
		instructions: 'Need a key from the provider dashboard.',
	});
	await db.query(
		`INSERT INTO admin_mentions (team_id, task_id, comment_id, user_id) VALUES ($1, $2, $3, $4)`,
		[teamId, taskId, credentialCommentId, adminUserId],
	);

	// One already answered: no inbox row, so it reaches neither surface.
	const fulfilled = await seedComment(taskId, 'credential_request', {
		name: 'PARITY_DONE_KEY',
		kind: 'api_key',
		instructions: 'Needed a key.',
	});
	await db.query(`UPDATE task_comments SET chosen_option = $1::jsonb WHERE id = $2`, [
		JSON.stringify({ provided: true }),
		fulfilled,
	]);
});

afterAll(async () => {
	await safeClose(db);
});

async function get<T>(path: string): Promise<T> {
	const res = await app.request(`/api/projects/${projectSlug}${path}`, {
		headers: authHeader(token),
	});
	expect(res.status).toBe(200);
	return (await res.json()).data as T;
}

const pendingApprovals = () =>
	get<Array<{ id: string }>>('/approvals?status=pending&archived=false');

it('the dashboard lists exactly the cards the inbox shows as unread', async () => {
	const needsYou = await get<ProjectNeedsYou>('/inbox/needs-you');
	const inbox = await get<AdminAskGroup[]>('/inbox/ask-groups');

	expect(needsYou.ask_groups).toHaveLength(2);
	// Whole objects: the same ask, count and target on both surfaces.
	expect(needsYou.ask_groups).toEqual(inbox.filter((g) => g.unread_count > 0));
	expect(needsYou.approvals.map((a) => a.id)).toEqual((await pendingApprovals()).map((a) => a.id));
});

it('every count is of cards, and agrees with the cards listed', async () => {
	const needsYou = await get<ProjectNeedsYou>('/inbox/needs-you');
	const count = await get<{ unread: number }>('/inbox/count');
	const unread = (await get<AdminAskGroup[]>('/inbox/ask-groups')).filter(
		(g) => g.unread_count > 0,
	);

	expect(needsYou.card_count).toBe(unread.length + (await pendingApprovals()).length);
	expect(needsYou.card_count).toBe(count.unread);
	expect(needsYou.task_count).toBe(unread.length);
	// Two asks share the first task: one card, both counted as asks.
	expect(needsYou.ask_count).toBe(3);
	expect(unread.reduce((sum, g) => sum + g.unread_count, 0)).toBe(needsYou.ask_count);
});

it('a credential request heads its card, carrying its secret name', async () => {
	const inbox = await get<AdminAskGroup[]>('/inbox/ask-groups');
	const group = inbox.find((g) => g.task_id === askTaskId);
	expect(group?.has_credential_request).toBe(true);
	expect(group?.latest.credential_name).toBe('PARITY_API_KEY');
	// The instructions stand in for the snippet a text comment would have.
	expect(group?.latest.snippet).toContain('Need a key');
	// An answered request raised no inbox row: nothing is being asked for.
	expect(JSON.stringify(inbox)).not.toContain('PARITY_DONE_KEY');
});

it('viewing one ask lowers its card, and viewing the last one clears it', async () => {
	const asks = () => get<AdminMentionItem[]>(`/tasks/${askTaskId}/asks`);
	const read = async (id: string) => {
		const res = await app.request(`/api/projects/${projectSlug}/inbox/mentions/${id}/read`, {
			method: 'POST',
			headers: { ...authHeader(token), 'Content-Type': 'application/json' },
		});
		expect(res.status).toBe(200);
	};
	const card = async () =>
		(await get<AdminAskGroup[]>('/inbox/ask-groups')).find((g) => g.task_id === askTaskId);

	const before = await get<ProjectNeedsYou>('/inbox/needs-you');
	const [first, second] = await asks();
	// Oldest first, and only the unread ones.
	expect(first.snippet).toBe('Sign this off');
	expect(second.comment_id).toBe(credentialCommentId);
	expect(await asks()).toHaveLength(2);

	await read(second.id);
	const lowered = await card();
	expect(lowered?.unread_count).toBe(1);
	expect(lowered?.latest.id).toBe(first.id);
	expect(lowered?.has_credential_request).toBe(false);
	expect((await get<ProjectNeedsYou>('/inbox/needs-you')).card_count).toBe(before.card_count);

	await read(first.id);
	expect(await asks()).toEqual([]);
	const after = await get<ProjectNeedsYou>('/inbox/needs-you');
	expect(after.ask_groups.some((g) => g.task_id === askTaskId)).toBe(false);
	expect(after.card_count).toBe(before.card_count - 1);
	expect(after.card_count).toBe((await get<{ unread: number }>('/inbox/count')).unread);

	// Still in the inbox, under Read - and the request itself is untouched.
	const kept = await card();
	expect(kept?.unread_count).toBe(0);
	expect(kept?.total_count).toBe(3);
	expect(kept?.target_comment_public_id).toBe(kept?.latest.comment_public_id);
	const stillPending = await db.query<{ count: number }>(
		`SELECT count(*)::int AS count FROM task_comments WHERE id = $1 AND chosen_option IS NULL`,
		[credentialCommentId],
	);
	expect(stillPending.rows[0].count).toBe(1);
});
