import { waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import { getTestContext, renderApp } from './helpers/render';
import {
	type SeededProject,
	type SeededTask,
	type SeededWorkspace,
	seedComment,
	seedProject,
	seedTask,
	seedWorkspace,
} from './helpers/seed';

async function markMentionRead(mentionId: string): Promise<void> {
	const { db } = getTestContext();
	await db.query('UPDATE admin_mentions SET read_at = now() WHERE id = $1', [mentionId]);
}

async function markMentionArchived(mentionId: string): Promise<void> {
	const { db } = getTestContext();
	await db.query('UPDATE admin_mentions SET archived_at = now() WHERE id = $1', [mentionId]);
}

async function seedAgentAdminMention(
	workspace: SeededWorkspace,
	task: SeededTask,
	text: string,
): Promise<{ commentId: string; commentPublicId: string; mentionId: string }> {
	const { db } = getTestContext();

	const architect = workspace.agents.find((a) => a.slug === 'architect');
	if (!architect) throw new Error('seedAgentAdminMention: architect agent missing');

	const userRow = await db.query<{ user_id: string }>(
		`SELECT mu.user_id FROM member_users mu
		 JOIN members m ON m.id = mu.id
		 WHERE m.team_id = $1 AND mu.role = 'admin'
		 LIMIT 1`,
		[workspace.team.id],
	);
	const userId = userRow.rows[0]?.user_id;
	if (!userId) throw new Error('seedAgentAdminMention: no the admin on team');

	const commentRow = await db.query<{ id: string; public_id: string }>(
		`INSERT INTO task_comments (task_id, author_member_id, content_type, content)
		 VALUES ($1, $2, 'text'::comment_content_type, $3::jsonb)
		 RETURNING id, public_id`,
		[task.id, architect.id, JSON.stringify({ text })],
	);
	const commentId = commentRow.rows[0].id;

	const mentionRow = await db.query<{ id: string }>(
		`INSERT INTO admin_mentions (team_id, task_id, comment_id, user_id)
		 VALUES ($1, $2, $3, $4)
		 RETURNING id`,
		[workspace.team.id, task.id, commentId, userId],
	);

	return {
		commentId,
		commentPublicId: commentRow.rows[0].public_id,
		mentionId: mentionRow.rows[0].id,
	};
}

/** A notice Hezo raised for the admin: a system comment with no author, plus its inbox row. */
async function seedNoticeMention(
	workspace: SeededWorkspace,
	task: SeededTask,
	content: Record<string, unknown>,
): Promise<void> {
	const { db } = getTestContext();
	const userRow = await db.query<{ user_id: string }>(
		`SELECT mu.user_id FROM member_users mu
		 JOIN members m ON m.id = mu.id
		 WHERE m.team_id = $1 AND mu.role = 'admin'
		 LIMIT 1`,
		[workspace.team.id],
	);
	const commentRow = await db.query<{ id: string }>(
		`INSERT INTO task_comments (task_id, content_type, content)
		 VALUES ($1, 'system'::comment_content_type, $2::jsonb)
		 RETURNING id`,
		[task.id, JSON.stringify(content)],
	);
	await db.query(
		`INSERT INTO admin_mentions (team_id, task_id, comment_id, user_id) VALUES ($1, $2, $3, $4)`,
		[workspace.team.id, task.id, commentRow.rows[0].id, userRow.rows[0].user_id],
	);
}

test("a notice Hezo raised reads through the thread's catalog sentence, not the server's English", async () => {
	let projectSlug = '';
	const { findByTestId, queryByText, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Demo' });
			const task = await seedTask(ws, project, { title: 'A runaway task' });
			await seedNoticeMention(ws, task, {
				kind: 'task_token_ceiling',
				tokens: 123_456_789,
				ceiling: 100_000_000,
				text: 'Server-side English fallback.',
			});
			projectSlug = project.slug;
		},
	});

	await router.navigate({ to: '/projects/$projectId/inbox', params: { projectId: projectSlug } });

	const card = await findByTestId('ask-group-card', undefined, { timeout: 10_000 });
	await waitFor(() =>
		expect(card.textContent).toContain(
			'Agents have used 123,456,789 tokens on this task since the admin last replied, past its limit of 100,000,000.',
		),
	);
	expect(queryByText(/Server-side English fallback/)).toBeNull();
});

test('an inbox card names who asked, on which task, and the ask itself', async () => {
	let ctx: { projectSlug: string; taskIdentifier: string };
	const { findByTestId, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Demo' });
			const task = await seedTask(ws, project, { title: 'A admin-decision task' });
			await seedAgentAdminMention(ws, task, '@admin — should we ship the new auth flow?');
			ctx = { projectSlug: project.slug, taskIdentifier: task.identifier };
		},
	});

	await router.navigate({
		to: '/projects/$projectId/inbox',
		params: { projectId: ctx!.projectSlug },
	});

	const card = await findByTestId('ask-group-card', undefined, { timeout: 10_000 });
	expect(card.textContent).toContain(`Architect asked you on ${ctx!.taskIdentifier}`);
	expect(card.textContent).toMatch(/should we ship the new auth flow/i);
});

test('an inbox card shows the asking agent’s generated avatar next to their name', async () => {
	let ctx: { projectSlug: string };
	const { findByTestId, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Demo' });
			const task = await seedTask(ws, project, { title: 'Avatar inbox task' });
			await seedAgentAdminMention(ws, task, '@admin who owns the migration?');
			ctx = { projectSlug: project.slug };
		},
	});

	await router.navigate({
		to: '/projects/$projectId/inbox',
		params: { projectId: ctx!.projectSlug },
	});

	const card = await findByTestId('ask-group-card', undefined, { timeout: 10_000 });
	const img = card.querySelector<HTMLImageElement>('img');
	expect(img).not.toBeNull();
	// An agent has no uploaded image; its face is the sprite drawn from the spec
	// the row carries, inlined as an SVG data URI.
	expect(img?.getAttribute('src') ?? '').toContain('data:image/svg+xml');
});

test('opening a card goes to the task and marks nothing read', async () => {
	let ctx: {
		projectSlug: string;
		taskId: string;
		taskIdentifier: string;
		mentionId: string;
	};
	const helpers = await renderApp({
		initialPath: '/',
		seed: async (testCtx) => {
			const ws = await seedWorkspace();
			const project: SeededProject = await seedProject(ws, { name: 'Demo' });
			const task = await seedTask(ws, project, { title: 'Click-to-read task' });
			const { mentionId } = await seedAgentAdminMention(ws, task, '@admin please weigh in here.');
			ctx = {
				taskId: task.id,
				taskIdentifier: task.identifier,
				projectSlug: project.slug,
				mentionId,
			};
			testCtx; // satisfy lint
		},
	});

	await helpers.router.navigate({
		to: '/projects/$projectId/inbox',
		params: { projectId: ctx!.projectSlug },
	});

	const card = await helpers.findByTestId('ask-group-card', undefined, { timeout: 10_000 });
	await helpers.user.click(card);

	// Component test runs against an in-memory router; the navigate call from the
	// click should have routed to the task page. The router may redirect to the
	// project-scoped task URL — that's fine, we just want to confirm it landed on
	// a task page for the right identifier.
	await new Promise((r) => setTimeout(r, 0));
	const path = helpers.router.state.location.pathname;
	expect(path.startsWith(`/projects/${ctx!.projectSlug}/`)).toBe(true);
	expect(path).toContain('/tasks/');
	expect(path.toLowerCase()).toContain(ctx!.taskIdentifier.toLowerCase());

	// Opening the card is not viewing the ask: that happens in the thread, once
	// its line has been on screen. Nothing is read yet.
	const { db } = getTestContext();
	const row = await db.query<{ read_at: string | null }>(
		'SELECT read_at FROM admin_mentions WHERE id = $1',
		[ctx!.mentionId],
	);
	expect(row.rows[0]?.read_at).toBeNull();
});

test('several asks on one task share a card that counts them and opens the oldest unread', async () => {
	let ctx: { projectSlug: string; oldestUnread: string };
	const { findAllByTestId, findByTestId, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const { db } = getTestContext();
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Demo' });
			const task = await seedTask(ws, project, { title: 'Chatty task' });
			const seeded = [];
			for (const [i, text] of ['seen already', 'older open ask', 'newest open ask'].entries()) {
				const ask = await seedAgentAdminMention(ws, task, `@admin ${text}?`);
				await db.query(
					`UPDATE admin_mentions SET created_at = now() - ($2 || ' days')::interval WHERE id = $1`,
					[ask.mentionId, String(3 - i)],
				);
				seeded.push(ask);
			}
			await markMentionRead(seeded[0].mentionId);
			ctx = { projectSlug: project.slug, oldestUnread: seeded[1].commentPublicId };
		},
	});

	await router.navigate({
		to: '/projects/$projectId/inbox',
		params: { projectId: ctx!.projectSlug },
	});

	const cards = await findAllByTestId('ask-group-card', undefined, { timeout: 10_000 });
	expect(cards).toHaveLength(1);
	expect((await findByTestId('ask-group-count')).textContent).toBe('2 mentions');
	expect((await findByTestId('ask-group-age')).textContent).toBe(
		'Oldest 2 days ago · Latest 1 day ago',
	);
	expect(cards[0].textContent).toContain('Newest open ask');
	expect(cards[0].textContent).not.toMatch(/older open ask/i);
	expect(cards[0].textContent).not.toContain('Chatty task');
	expect(cards[0].getAttribute('href')).toContain(`#comment-${ctx!.oldestUnread}`);
});

test('clicking a mention deep-links to and highlights the source comment', async () => {
	let ctx: { projectSlug: string; commentPublicId: string };
	const { findByTestId, user, router } = await renderApp({
		initialPath: '/',
		// Run under StrictMode so the mount→cleanup→mount double-invoke that used
		// to wipe the one-shot scroll is exercised — the highlight must survive it.
		strictMode: true,
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Deep Link' });
			const task = await seedTask(ws, project, { title: 'Deep-link target task' });
			// Seed the mention's comment first (comments sort created_at ASC) so it
			// sits at the top and Virtuoso mounts it under happy-dom; the trailing
			// comments make it a real multi-row thread rather than a single row.
			const { commentPublicId } = await seedAgentAdminMention(
				ws,
				task,
				'@admin please review the source comment.',
			);
			for (let i = 0; i < 4; i++) await seedComment(ws, task, `follow-up comment ${i}`);
			ctx = { projectSlug: project.slug, commentPublicId };
		},
	});

	await router.navigate({
		to: '/projects/$projectId/inbox',
		params: { projectId: ctx!.projectSlug },
	});

	const card = await findByTestId('ask-group-card', undefined, { timeout: 10_000 });
	await user.click(card);

	// The click runs navigate({ hash: 'comment-<id>' }). The redesigned
	// CommentsSection reads that hash off the router (reactive under the memory
	// history the harness uses) and flags the resolved row via
	// data-comment-highlighted — the signal the deep-link landed on the right
	// comment instead of dumping the user at the top of the page.
	// The feed loads comment bodies lazily; a deep-link eagerly fetches its target's
	// body, so wait for both the highlight AND the body text to land on the row.
	const highlighted = await waitFor(
		() => {
			const el = document.querySelector(
				`#comment-${ctx!.commentPublicId}[data-comment-highlighted="true"]`,
			);
			if (!el) throw new Error('source comment not highlighted yet');
			if (!el.textContent?.includes('please review the source comment')) {
				throw new Error('source comment body not loaded yet');
			}
			return el as HTMLElement;
		},
		{ timeout: 10_000 },
	);
	expect(highlighted.textContent).toContain('please review the source comment');
});

test('inbox shows read mentions as history and highlights unread ones', async () => {
	let ctx: { projectSlug: string };
	const { findAllByTestId, findByText, user, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Demo' });
			const unreadTask = await seedTask(ws, project, { title: 'Unread task' });
			const readTask = await seedTask(ws, project, { title: 'Read task' });
			await seedAgentAdminMention(ws, unreadTask, '@admin fresh decision needed.');
			const { mentionId } = await seedAgentAdminMention(ws, readTask, '@admin already handled.');
			await markMentionRead(mentionId);
			ctx = { projectSlug: project.slug };
		},
	});

	await router.navigate({
		to: '/projects/$projectId/inbox',
		params: { projectId: ctx!.projectSlug },
	});

	// The inbox defaults to the Unread filter; switch to All to see read + unread together.
	await user.click(await findByText('All'));
	await waitFor(async () => expect((await findAllByTestId('ask-group-card')).length).toBe(2), {
		timeout: 10_000,
	});
	const cards = await findAllByTestId('ask-group-card');
	const flags = cards.map((c) => c.getAttribute('data-unread')).sort();
	expect(flags).toEqual(['false', 'true']);
});

test('read/unread filter and keyword search narrow the inbox', async () => {
	let ctx: { projectSlug: string };
	const { findAllByTestId, findByText, findByLabelText, user, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Demo' });
			const unreadTask = await seedTask(ws, project, { title: 'Apple task' });
			const readTask = await seedTask(ws, project, { title: 'Banana task' });
			await seedAgentAdminMention(ws, unreadTask, '@admin apple decision.');
			const { mentionId } = await seedAgentAdminMention(ws, readTask, '@admin banana decision.');
			await markMentionRead(mentionId);
			ctx = { projectSlug: project.slug };
		},
	});

	await router.navigate({
		to: '/projects/$projectId/inbox',
		params: { projectId: ctx!.projectSlug },
	});

	// The inbox defaults to Unread; switch to All to establish the 2-card baseline.
	await user.click(await findByText('All'));
	await waitFor(async () => expect((await findAllByTestId('ask-group-card')).length).toBe(2), {
		timeout: 10_000,
	});

	// Unread filter keeps only the unread card.
	await user.click(await findByText('Unread'));
	await waitFor(async () => {
		const cards = await findAllByTestId('ask-group-card');
		expect(cards.length).toBe(1);
		expect(cards[0].getAttribute('data-unread')).toBe('true');
	});

	// Read filter keeps only the read card.
	await user.click(await findByText('Read'));
	await waitFor(async () => {
		const cards = await findAllByTestId('ask-group-card');
		expect(cards.length).toBe(1);
		expect(cards[0].getAttribute('data-unread')).toBe('false');
	});

	// Back to all, then keyword search narrows to the matching ticket.
	await user.click(await findByText('All'));
	await waitFor(async () => expect((await findAllByTestId('ask-group-card')).length).toBe(2));
	const searchBox = await findByLabelText('Search inbox');
	await user.type(searchBox, 'banana');
	await waitFor(async () => {
		const cards = await findAllByTestId('ask-group-card');
		expect(cards.length).toBe(1);
		expect(cards[0].getAttribute('data-unread')).toBe('false');
	});
});

test('archived mentions are hidden by default and shown under the Archived filter', async () => {
	let ctx: { projectSlug: string };
	const { findAllByTestId, findByText, user, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Demo' });
			const activeTask = await seedTask(ws, project, { title: 'Active task' });
			const archivedTask = await seedTask(ws, project, { title: 'Archived task' });
			const active = await seedAgentAdminMention(ws, activeTask, '@admin active decision.');
			await markMentionRead(active.mentionId);
			const archived = await seedAgentAdminMention(ws, archivedTask, '@admin old decision.');
			await markMentionArchived(archived.mentionId);
			ctx = { projectSlug: project.slug };
		},
	});

	await router.navigate({
		to: '/projects/$projectId/inbox',
		params: { projectId: ctx!.projectSlug },
	});

	// The All filter shows only the active (non-archived) mention; the archived one is hidden.
	await user.click(await findByText('All'));
	await findByText(/active decision/i, undefined, { timeout: 10_000 });
	await waitFor(async () => expect((await findAllByTestId('ask-group-card')).length).toBe(1));

	// The Archived filter reveals the archived mention and hides the active one.
	await user.click(await findByText('Archived'));
	await findByText(/old decision/i, undefined, { timeout: 10_000 });
	await waitFor(async () => expect((await findAllByTestId('ask-group-card')).length).toBe(1));
	// An ask put away before anyone saw it waits on nobody, so it is not drawn as unread.
	expect((await findAllByTestId('ask-group-card'))[0].getAttribute('data-unread')).toBe('false');
});

test('mark all as read clears every unread mention', async () => {
	let ctx: { projectSlug: string; mentionIds: string[] };
	const { findAllByTestId, findByText, getByText, queryByTestId, user, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Demo' });
			const t1 = await seedTask(ws, project, { title: 'First task' });
			const t2 = await seedTask(ws, project, { title: 'Second task' });
			const m1 = await seedAgentAdminMention(ws, t1, '@admin first decision.');
			const m2 = await seedAgentAdminMention(ws, t2, '@admin second decision.');
			ctx = { projectSlug: project.slug, mentionIds: [m1.mentionId, m2.mentionId] };
		},
	});

	await router.navigate({
		to: '/projects/$projectId/inbox',
		params: { projectId: ctx!.projectSlug },
	});

	// Defaults to the Unread filter — both mentions are present.
	await waitFor(async () => expect((await findAllByTestId('ask-group-card')).length).toBe(2), {
		timeout: 10_000,
	});

	await user.click(getByText('Mark all as read'));

	// Unread view empties out once the mutation lands and the list refetches.
	await waitFor(() => expect(queryByTestId('ask-group-card')).toBeNull(), { timeout: 10_000 });

	// Both rows persisted read_at server-side.
	const { db } = getTestContext();
	const rows = await db.query<{ read_at: string | null }>(
		'SELECT read_at FROM admin_mentions WHERE id = ANY($1)',
		[ctx!.mentionIds],
	);
	expect(rows.rows.length).toBe(2);
	expect(rows.rows.every((r) => r.read_at !== null)).toBe(true);

	// The read mentions are still visible under the Read filter.
	await user.click(await findByText('Read'));
	await waitFor(async () => expect((await findAllByTestId('ask-group-card')).length).toBe(2), {
		timeout: 10_000,
	});
});

test('mark all as read is disabled when there are no unread mentions', async () => {
	let ctx: { projectSlug: string };
	const { findByText, getByText, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Demo' });
			const task = await seedTask(ws, project, { title: 'Handled task' });
			const { mentionId } = await seedAgentAdminMention(ws, task, '@admin already handled.');
			await markMentionRead(mentionId);
			ctx = { projectSlug: project.slug };
		},
	});

	await router.navigate({
		to: '/projects/$projectId/inbox',
		params: { projectId: ctx!.projectSlug },
	});

	// Switch to All so the read mention is on screen and the list has loaded.
	await findByText('All');
	const button = getByText('Mark all as read').closest('button');
	expect(button).not.toBeNull();
	expect((button as HTMLButtonElement).disabled).toBe(true);
});

test('mark all as read only shows on the Unread tab', async () => {
	let ctx: { projectSlug: string };
	const { findByText, queryByText, user, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Demo' });
			const task = await seedTask(ws, project, { title: 'Unread task' });
			await seedAgentAdminMention(ws, task, '@admin fresh decision needed.');
			ctx = { projectSlug: project.slug };
		},
	});

	await router.navigate({
		to: '/projects/$projectId/inbox',
		params: { projectId: ctx!.projectSlug },
	});

	// Defaults to the Unread tab — the button is present.
	await findByText('Mark all as read');

	// It disappears on every other tab.
	for (const tab of ['Read', 'All', 'Archived']) {
		await user.click(await findByText(tab));
		await waitFor(() => expect(queryByText('Mark all as read')).toBeNull());
	}

	// …and returns on Unread.
	await user.click(await findByText('Unread'));
	await findByText('Mark all as read');
});

test('header inbox icon shows the global unread count badge', async () => {
	const { findByTestId } = await renderApp({
		initialPath: '/home',
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Demo' });
			const t1 = await seedTask(ws, project, { title: 'Decision one' });
			const t2 = await seedTask(ws, project, { title: 'Decision two' });
			await seedAgentAdminMention(ws, t1, '@admin decision one.');
			await seedAgentAdminMention(ws, t2, '@admin decision two.');
		},
	});

	const badge = await findByTestId('app-header-inbox-badge', undefined, { timeout: 10_000 });
	await waitFor(() => expect(badge.textContent).toContain('2'));
});
