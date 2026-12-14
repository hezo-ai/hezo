import { type AdminAskGroup, SUMMARY_DETAILS_HEADING } from '@hezo/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signAgentJwt } from '../src/middleware/auth';
import { buildAskLine } from '../src/services/ask-groups';
import { authHeader, createAgentRun, createTestTeam, projectSlugFor } from './helpers/app';
import { createTestContext, destroyTestContext, type ServerTestContext } from './helpers/context';

/**
 * Coverage suite for packages/server/src/routes/inbox.ts: the admin-only
 * guard on every endpoint, the ask cards (grouping, counts, the line each shows,
 * archived filter), the unread count (cards + pending approvals), and the
 * read / read-all state transitions.
 */

let ctx: ServerTestContext;
let teamId: string;
let projectSlug: string;
let projectId: string;
let adminUserId: string;
let captainId: string;
let taskId: string;
let agentToken: string;

const LONG_TEXT = `mention ${'x'.repeat(300)}`;

async function insertComment(text: unknown): Promise<string> {
	const content = typeof text === 'string' ? JSON.stringify({ text }) : JSON.stringify(text ?? {});
	const res = await ctx.db.query<{ id: string }>(
		`INSERT INTO task_comments (task_id, author_member_id, content_type, content)
		 VALUES ($1, $2, 'text'::comment_content_type, $3::jsonb) RETURNING id`,
		[taskId, captainId, content],
	);
	return res.rows[0].id;
}

async function insertMention(
	commentId: string,
	opts: { archived?: boolean; read?: boolean } = {},
): Promise<string> {
	const res = await ctx.db.query<{ id: string }>(
		`INSERT INTO admin_mentions (team_id, task_id, comment_id, user_id, read_at, archived_at)
		 VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
		[
			teamId,
			taskId,
			commentId,
			adminUserId,
			opts.read ? new Date().toISOString() : null,
			opts.archived ? new Date().toISOString() : null,
		],
	);
	return res.rows[0].id;
}

beforeAll(async () => {
	ctx = await createTestContext();

	const teamRes = await createTestTeam(ctx.db, { name: 'Inbox Coverage Co' });
	teamId = (await teamRes.json()).data.id;
	projectSlug = await projectSlugFor(ctx.db, teamId);
	const projectRow = await ctx.db.query<{ id: string }>('SELECT id FROM projects WHERE slug = $1', [
		projectSlug,
	]);
	projectId = projectRow.rows[0].id;

	const admin = await ctx.db.query<{ id: string }>(
		'SELECT id FROM users WHERE is_superuser = true ORDER BY created_at LIMIT 1',
	);
	adminUserId = admin.rows[0].id;

	const captain = await ctx.db.query<{ id: string }>(
		`SELECT ma.id FROM member_agents ma JOIN members m ON m.id = ma.id
		 WHERE m.team_id = $1 AND ma.slug = 'captain'`,
		[teamId],
	);
	captainId = captain.rows[0].id;

	const meta = await ctx.db.query<{ task_prefix: string; number: number }>(
		`SELECT p.task_prefix, next_project_task_number(p.id) AS number
		 FROM projects p WHERE p.id = $1`,
		[projectId],
	);
	const task = await ctx.db.query<{ id: string }>(
		`INSERT INTO tasks (team_id, project_id, number, identifier, title, status, priority, labels)
		 VALUES ($1, $2, $3, $4, 'Inbox target task', 'backlog'::task_status, 'medium'::task_priority, '[]'::jsonb)
		 RETURNING id`,
		[teamId, projectId, meta.rows[0].number, `${meta.rows[0].task_prefix}-${meta.rows[0].number}`],
	);
	taskId = task.rows[0].id;

	const runId = await createAgentRun(ctx.db, captainId, teamId);
	agentToken = await signAgentJwt(ctx.masterKeyManager, captainId, teamId, runId, projectId, false);
});

afterAll(async () => {
	await destroyTestContext(ctx);
});

describe('admin-only guard', () => {
	it('refuses agent run tokens on every inbox endpoint', async () => {
		const requests: Array<[string, string]> = [
			['GET', `/api/projects/${projectSlug}/inbox/ask-groups`],
			['GET', `/api/projects/${projectSlug}/inbox/count`],
			['GET', `/api/projects/${projectSlug}/tasks/${taskId}/asks`],
			[
				'POST',
				`/api/projects/${projectSlug}/inbox/mentions/00000000-0000-4000-8000-000000000000/read`,
			],
			['POST', `/api/projects/${projectSlug}/inbox/mentions/read-all`],
		];
		for (const [method, path] of requests) {
			const res = await ctx.app.request(path, { method, headers: authHeader(agentToken) });
			expect(res.status).toBe(401);
			expect((await res.json()).error.code).toBe('UNAUTHORIZED');
		}
	});
});

describe('GET /inbox/ask-groups', () => {
	const groups = async (query = '') => {
		const res = await ctx.app.request(`/api/projects/${projectSlug}/inbox/ask-groups${query}`, {
			headers: authHeader(ctx.token),
		});
		expect(res.status).toBe(200);
		return (await res.json()).data as AdminAskGroup[];
	};

	it('folds a task into one card that shows the newest ask and opens the oldest', async () => {
		const oldest = await insertMention(await insertComment('@admin pick a date'));
		await insertMention(await insertComment(LONG_TEXT));
		const newest = await insertMention(await insertComment('@admin which of the two?'));
		await ctx.db.query(
			`UPDATE admin_mentions SET created_at = now() - interval '2 days' WHERE id = $1`,
			[oldest],
		);

		const [group, ...others] = await groups();
		expect(others).toEqual([]);
		expect(group).toMatchObject({
			task_title: 'Inbox target task',
			project_slug: projectSlug,
			unread_count: 3,
			total_count: 3,
			has_credential_request: false,
			latest: {
				id: newest,
				snippet: 'Which of the two?',
				author_display_name: 'Captain',
				author_slug: 'captain',
				read_at: null,
			},
		});
		const anchor = await ctx.db.query<{ public_id: string; created_at: string }>(
			`SELECT tc.public_id, am.created_at FROM admin_mentions am
			 JOIN task_comments tc ON tc.id = am.comment_id WHERE am.id = $1`,
			[oldest],
		);
		expect(group.target_comment_public_id).toBe(anchor.rows[0].public_id);
		expect(new Date(group.oldest_unread_at ?? 0).getTime()).toBe(
			new Date(anchor.rows[0].created_at).getTime(),
		);
	});

	it('counts every ask on a task, past the number of cards a read returns', async () => {
		const before = (await groups())[0].unread_count;
		const extra = 220;
		await ctx.db.query(
			`WITH c AS (
			   INSERT INTO task_comments (task_id, author_member_id, content_type, content)
			   SELECT $1, $2, 'text'::comment_content_type, '{"text":"@admin bulk?"}'::jsonb
			     FROM generate_series(1, $3) RETURNING id
			 )
			 INSERT INTO admin_mentions (team_id, task_id, comment_id, user_id)
			 SELECT $4, $1, c.id, $5 FROM c`,
			[taskId, captainId, extra, teamId, adminUserId],
		);
		const listed = await groups();
		expect(listed).toHaveLength(1);
		expect(listed[0].unread_count).toBe(before + extra);
	});

	it('pages through every card, each once, read and unread alike', async () => {
		const others = await ctx.db.query<{ id: string }>(
			`WITH src AS (SELECT * FROM tasks WHERE id = $1), t AS (
			   INSERT INTO tasks (team_id, project_id, number, identifier, title, assignee_id)
			   SELECT src.team_id, src.project_id, 9000 + n, 'PAGE-' || n, 'Paged task ' || n, src.assignee_id
			     FROM src, generate_series(1, 5) n RETURNING id
			 ), c AS (
			   INSERT INTO task_comments (task_id, author_member_id, content_type, content)
			   SELECT t.id, $2, 'text'::comment_content_type, '{"text":"@admin paged?"}'::jsonb
			     FROM t RETURNING id, task_id
			 )
			 INSERT INTO admin_mentions (team_id, task_id, comment_id, user_id, created_at, read_at)
			 SELECT $3, c.task_id, c.id, $4, '2026-01-01T00:00:00.000123Z',
			        CASE WHEN row_number() OVER () % 2 = 0 THEN now() END
			   FROM c RETURNING task_id AS id`,
			[taskId, captainId, teamId, adminUserId],
		);
		const read = async (query: string) =>
			ctx.app.request(`/api/projects/${projectSlug}/inbox/ask-groups?${query}`, {
				headers: authHeader(ctx.token),
			});
		const seen: string[] = [];
		let cursor: string | null = '';
		for (let page = 0; cursor !== null && page < 10; page++) {
			const res = await read(`limit=2&cursor=${encodeURIComponent(cursor)}`);
			const body: { data: AdminAskGroup[]; meta: { next_cursor: string | null } } =
				await res.json();
			seen.push(...body.data.map((g) => g.task_id));
			cursor = body.meta.next_cursor;
		}
		expect(seen).toHaveLength(6);
		expect(new Set(seen)).toEqual(new Set([taskId, ...others.rows.map((r) => r.id)]));
		expect((await read('cursor=nonsense')).status).toBe(400);
		await ctx.db.query('DELETE FROM tasks WHERE id = ANY($1::uuid[])', [
			others.rows.map((r) => r.id),
		]);
	});

	it('orders cards by the ask each one shows, not by one already seen', async () => {
		const other = await ctx.db.query<{ id: string }>(
			`WITH src AS (SELECT * FROM tasks WHERE id = $1)
			 INSERT INTO tasks (team_id, project_id, number, identifier, title, assignee_id)
			 SELECT team_id, project_id, 9100, 'ORDER-1', 'Seen since', assignee_id FROM src
			 RETURNING id`,
			[taskId],
		);
		const asks = await ctx.db.query<{ id: string }>(
			`WITH c AS (
			   INSERT INTO task_comments (task_id, author_member_id, content_type, content)
			   SELECT $1, $2, 'text'::comment_content_type, '{"text":"@admin order?"}'::jsonb
			     FROM generate_series(1, 2) RETURNING id
			 )
			 INSERT INTO admin_mentions (team_id, task_id, comment_id, user_id, created_at, read_at)
			 SELECT $3, $1, c.id, $4,
			        CASE WHEN n = 1 THEN now() - interval '3 days' ELSE now() + interval '1 hour' END,
			        CASE WHEN n = 2 THEN now() END
			   FROM (SELECT id, row_number() OVER () AS n FROM c) c RETURNING id`,
			[other.rows[0].id, captainId, teamId, adminUserId],
		);
		expect(asks.rows).toHaveLength(2);
		expect((await groups()).map((g) => g.task_id)).toEqual([taskId, other.rows[0].id]);
		await ctx.db.query('DELETE FROM tasks WHERE id = $1', [other.rows[0].id]);
	});

	it('archived=true groups only archived asks', async () => {
		await insertMention(await insertComment('archived mention'), { archived: true, read: true });
		const archived = await groups('?archived=true');
		expect(archived).toHaveLength(1);
		expect(archived[0]).toMatchObject({ unread_count: 0, total_count: 1 });
		expect(archived[0].latest.snippet).toBe('archived mention');
		expect((await groups())[0].latest.snippet).not.toBe('archived mention');
	});
});

describe('GET /tasks/:taskId/asks', () => {
	it('404s for a task that does not exist', async () => {
		const res = await ctx.app.request(`/api/projects/${projectSlug}/tasks/NOPE-99999/asks`, {
			headers: authHeader(ctx.token),
		});
		expect(res.status).toBe(404);
	});

	it('pages through every unread ask, each once, however close together they were made', async () => {
		await ctx.db.query('DELETE FROM admin_mentions');
		// Some share an instant and the rest are microseconds apart, so a cursor
		// that lost precision would repeat or skip some.
		for (let i = 0; i < 7; i++) {
			const id = await insertMention(await insertComment(`@admin ask ${i}`));
			await ctx.db.query(
				`UPDATE admin_mentions
				    SET created_at = '2026-01-01T00:00:00.123Z'::timestamptz + $2 * interval '1 microsecond'
				  WHERE id = $1`,
				[id, Math.floor(i / 2)],
			);
		}
		const read = async (query: string) => {
			const res = await ctx.app.request(
				`/api/projects/${projectSlug}/tasks/${taskId}/asks?${query}`,
				{ headers: authHeader(ctx.token) },
			);
			return { status: res.status, body: await res.json() };
		};
		const seen: string[] = [];
		let cursor: string | null = '';
		for (let page = 0; cursor !== null && page < 10; page++) {
			const { body } = await read(`limit=2&cursor=${encodeURIComponent(cursor)}`);
			seen.push(...body.data.map((ask: { id: string }) => ask.id));
			cursor = body.meta.next_cursor;
			expect(body.meta.has_more).toBe(cursor !== null);
		}
		const all = (await read('limit=50')).body.data.map((ask: { id: string }) => ask.id);
		expect(all).toHaveLength(7);
		expect(seen).toEqual(all);
		expect((await read('cursor=nonsense')).status).toBe(400);
	});
});

describe('buildAskLine', () => {
	it.each([
		['@admin please confirm the 20 December start date.', 'Confirm the 20 December start date.'],
		['The shortlist is ready.\n\n@admin - which two first?', 'Which two first?'],
		['**@admin** approve the **conditional** verdict.', 'Approve the conditional verdict.'],
		['Could @admin confirm the date? Then we start.', 'Could @admin confirm the date?'],
		// A line that only introduces the list runs on into it.
		['@admin please confirm:\n- the date\n- the venue', 'Confirm: • the date • the venue'],
		// A mention with nothing after it leaves the comment to say what is wanted.
		['Work is blocked on the date.\n\n@admin', 'Work is blocked on the date. @admin'],
		['No mention here at all.', 'No mention here at all.'],
	])('%j reads as %j', (text, line) => {
		expect(buildAskLine({ text })).toBe(line);
	});

	it('strips markdown so the line reads as prose, not source', () => {
		expect(
			buildAskLine({
				text: '**Captain review: PASS.**\n\nThe submission satisfies:\n\n- ZNTL uses the [Aug 17 offering](/x)\n- `verify_totals` passes',
			}),
		).toBe(
			'Captain review: PASS. The submission satisfies: • ZNTL uses the Aug 17 offering • verify_totals passes',
		);
	});

	it('shows a question that sits in the technical details, and never the rest of them', () => {
		expect(
			buildAskLine({
				text: `The account expired.\n\n${SUMMARY_DETAILS_HEADING}\n\n@admin reconnect it.`,
			}),
		).toBe('Reconnect it.');
		expect(
			buildAskLine({
				text: `@admin renew the account.\n\n${SUMMARY_DETAILS_HEADING}\n\n@admin the log is long.`,
			}),
		).toBe('Renew the account.');
		expect(
			buildAskLine({ text: `The account expired.\n\n${SUMMARY_DETAILS_HEADING}\n\nA log.` }),
		).toBe('The account expired.');
	});

	it('does not stop at an abbreviation, and passes over a line that only copies the admin in', () => {
		expect(buildAskLine({ text: '@admin choose e.g. red or blue. Thanks.' })).toBe(
			'Choose e.g. red or blue.',
		);
		expect(buildAskLine({ text: 'cc @admin\n\n@admin approve the budget.' })).toBe(
			'Approve the budget.',
		);
	});

	it('cuts a long ask with an ellipsis, and reads a body without text as empty', () => {
		const line = buildAskLine({ text: LONG_TEXT });
		expect(line.length).toBeLessThanOrEqual(180);
		expect(line).toMatch(/…$/);
		expect(buildAskLine({ text: `@admin ${'word '.repeat(90)}?` })).toHaveLength(180);
		expect(buildAskLine({ not_text: true })).toBe('');
		expect(buildAskLine(null)).toBe('');
		expect(buildAskLine({ instructions: 'Paste the key.' })).toBe('Paste the key.');
	});
});

describe('GET /inbox/count', () => {
	it('counts tasks with an unread ask plus pending approvals', async () => {
		const before = await ctx.app.request(`/api/projects/${projectSlug}/inbox/count`, {
			headers: authHeader(ctx.token),
		});
		expect(before.status).toBe(200);
		const baseline = (await before.json()).data.unread as number;

		// Another unread ask on a task already counted and a read one add nothing; a
		// pending approval adds one.
		await insertMention(await insertComment('@admin one more?'));
		const readComment = await insertComment('already read');
		await insertMention(readComment, { read: true });
		await ctx.db.query(
			`INSERT INTO approvals (team_id, type, status, payload)
			 VALUES ($1, 'hire'::approval_type, 'pending'::approval_status, '{}'::jsonb)`,
			[teamId],
		);

		const after = await ctx.app.request(`/api/projects/${projectSlug}/inbox/count`, {
			headers: authHeader(ctx.token),
		});
		expect((await after.json()).data.unread).toBe(baseline + 1);
	});
});

describe('POST /inbox/mentions/:mentionId/read', () => {
	it('404s for an unknown mention', async () => {
		const res = await ctx.app.request(
			`/api/projects/${projectSlug}/inbox/mentions/00000000-0000-4000-8000-000000000000/read`,
			{ method: 'POST', headers: authHeader(ctx.token) },
		);
		expect(res.status).toBe(404);
	});

	it('marks a mention read and keeps the original timestamp on repeat', async () => {
		const comment = await insertComment('to be read');
		const mentionId = await insertMention(comment);

		const res = await ctx.app.request(
			`/api/projects/${projectSlug}/inbox/mentions/${mentionId}/read`,
			{ method: 'POST', headers: authHeader(ctx.token) },
		);
		expect(res.status).toBe(200);
		const first = (await res.json()).data;
		expect(first.id).toBe(mentionId);
		expect(first.read_at).not.toBeNull();

		// COALESCE keeps the first read_at on a second call.
		const again = await ctx.app.request(
			`/api/projects/${projectSlug}/inbox/mentions/${mentionId}/read`,
			{ method: 'POST', headers: authHeader(ctx.token) },
		);
		expect(again.status).toBe(200);
		expect((await again.json()).data.read_at).toBe(first.read_at);
	});
});

describe('POST /inbox/mentions/read-all', () => {
	it('marks every unread mention read and reports the count', async () => {
		const unreadBefore = await ctx.db.query<{ c: number }>(
			`SELECT count(*)::int AS c FROM admin_mentions
			 WHERE team_id = $1 AND user_id = $2 AND read_at IS NULL`,
			[teamId, adminUserId],
		);
		expect(unreadBefore.rows[0].c).toBeGreaterThan(0);

		const res = await ctx.app.request(`/api/projects/${projectSlug}/inbox/mentions/read-all`, {
			method: 'POST',
			headers: authHeader(ctx.token),
		});
		expect(res.status).toBe(200);
		expect((await res.json()).data.marked_read).toBe(unreadBefore.rows[0].c);

		const unreadAfter = await ctx.db.query<{ c: number }>(
			`SELECT count(*)::int AS c FROM admin_mentions
			 WHERE team_id = $1 AND user_id = $2 AND read_at IS NULL`,
			[teamId, adminUserId],
		);
		expect(unreadAfter.rows[0].c).toBe(0);

		// A second call is a no-op.
		const again = await ctx.app.request(`/api/projects/${projectSlug}/inbox/mentions/read-all`, {
			method: 'POST',
			headers: authHeader(ctx.token),
		});
		expect((await again.json()).data.marked_read).toBe(0);
	});
});
