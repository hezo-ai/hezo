import { fireEvent, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { queryClient } from '../src/lib/query-client';
import { getTestContext, renderApp } from './helpers/render';
import {
	type SeededProject,
	type SeededTask,
	type SeededWorkspace,
	seedProject,
	seedTask,
	seedWorkspace,
} from './helpers/seed';

/**
 * Seed an agent-authored `@admin` comment on a task plus the resulting unread
 * `admin_mentions` row for the team's admin user (the logged-in session). Mirrors
 * the local helper in inbox-mentions.test.tsx — the mention is authored by an
 * agent, so the admin (recipient) is not excluded as the author.
 */
async function seedAgentAdminMention(
	workspace: SeededWorkspace,
	task: SeededTask,
	text: string,
): Promise<{ commentId: string; commentPublicId: string; mentionId: string; userId: string }> {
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
	if (!userId) throw new Error('seedAgentAdminMention: no admin on team');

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
		userId,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

/** A hidden tab: nothing is being read, so an ask stays unseen however long it sits on the page. */
function hideTab() {
	return vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
}

async function readAtFor(mentionId: string): Promise<string | null> {
	const { db } = getTestContext();
	const res = await db.query<{ read_at: string | null }>(
		`SELECT read_at FROM admin_mentions WHERE id = $1`,
		[mentionId],
	);
	return res.rows[0]?.read_at ?? null;
}

test('viewing a task comment marks its pending inbox notification read', async () => {
	let ctx: { projectSlug: string; taskIdentifier: string; mentionId: string };
	const { router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project: SeededProject = await seedProject(ws, { name: 'Demo' });
			const task = await seedTask(ws, project, { title: 'Needs the admin' });
			const { mentionId } = await seedAgentAdminMention(ws, task, '@admin please confirm.');
			ctx = { projectSlug: project.slug, taskIdentifier: task.identifier, mentionId };
		},
	});

	// Precondition: the notification is unread before the admin looks at the task.
	expect(await readAtFor(ctx!.mentionId)).toBeNull();

	await router.navigate({
		to: '/projects/$projectId/tasks/$taskId',
		params: { projectId: ctx!.projectSlug, taskId: ctx!.taskIdentifier.toLowerCase() },
	});

	// Seeing the comment in the thread marks the notification read (no inbox click).
	await waitFor(
		async () => {
			expect(await readAtFor(ctx!.mentionId)).not.toBeNull();
		},
		{ timeout: 10_000 },
	);
});

test('viewing one task does not mark another task’s pending notification read', async () => {
	let ctx: {
		projectSlug: string;
		viewedIdentifier: string;
		viewedMentionId: string;
		otherMentionId: string;
	};
	const { router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project: SeededProject = await seedProject(ws, { name: 'Demo' });
			const viewed = await seedTask(ws, project, { title: 'Viewed task' });
			const other = await seedTask(ws, project, { title: 'Untouched task' });
			const { mentionId: viewedMentionId } = await seedAgentAdminMention(
				ws,
				viewed,
				'@admin decision needed here.',
			);
			const { mentionId: otherMentionId } = await seedAgentAdminMention(
				ws,
				other,
				'@admin decision needed elsewhere.',
			);
			ctx = {
				projectSlug: project.slug,
				viewedIdentifier: viewed.identifier,
				viewedMentionId,
				otherMentionId,
			};
		},
	});

	await router.navigate({
		to: '/projects/$projectId/tasks/$taskId',
		params: { projectId: ctx!.projectSlug, taskId: ctx!.viewedIdentifier.toLowerCase() },
	});

	await waitFor(
		async () => {
			expect(await readAtFor(ctx!.viewedMentionId)).not.toBeNull();
		},
		{ timeout: 10_000 },
	);

	// The other task's notification — its comment was never rendered — stays unread.
	expect(await readAtFor(ctx!.otherMentionId)).toBeNull();
});

test('each ask marks its comment header, with a place in the side list, and a stop on "Next"', async () => {
	let ctx: { projectSlug: string; taskIdentifier: string; asks: string[]; mentionIds: string[] };
	const { findAllByTestId, findByTestId, queryAllByTestId, queryByTestId, router, user } =
		await renderApp({
			initialPath: '/',
			seed: async () => {
				const ws = await seedWorkspace();
				const project: SeededProject = await seedProject(ws, { name: 'Demo' });
				const task = await seedTask(ws, project, { title: 'Two asks' });
				const first = await seedAgentAdminMention(ws, task, '@admin which region?');
				const second = await seedAgentAdminMention(ws, task, '@admin which plan?');
				ctx = {
					projectSlug: project.slug,
					taskIdentifier: task.identifier,
					asks: [first.commentPublicId, second.commentPublicId],
					mentionIds: [first.mentionId, second.mentionId],
				};
			},
		});
	const tab = hideTab();

	await router.navigate({
		to: '/projects/$projectId/tasks/$taskId',
		params: { projectId: ctx!.projectSlug, taskId: ctx!.taskIdentifier.toLowerCase() },
	});

	const markers = await findAllByTestId('ask-marker', undefined, { timeout: 10_000 });
	expect(markers.map((m) => m.textContent)).toEqual(['@', '@']);
	expect(markers[0].getAttribute('aria-label')).toBe('Needs you');
	// Straight after the time, ahead of the header's own buttons.
	expect(markers[0].previousElementSibling?.textContent).toContain('ago');
	const items = await findAllByTestId('task-asks-item');
	expect(items).toHaveLength(2);
	expect(items[0].textContent).toContain('Which region?');

	const highlighted = () =>
		document.querySelector('[data-comment-highlighted="true"]')?.id.replace('comment-', '');
	const next = await findByTestId('ask-next');
	expect(next.textContent).toContain('2 mentions');
	// In order, then round to the first again.
	for (const expected of [ctx!.asks[0], ctx!.asks[1], ctx!.asks[0]]) {
		await user.click(next);
		await waitFor(() => expect(highlighted()).toBe(expected));
	}

	// Back in view, both are read: the markers go, and so do the chip and the list.
	tab.mockRestore();
	fireEvent(document, new Event('visibilitychange'));
	await waitFor(() => expect(queryByTestId('ask-next')).toBeNull(), { timeout: 10_000 });
	expect(queryByTestId('task-asks')).toBeNull();
	expect(queryAllByTestId('ask-marker')).toHaveLength(0);
	const rows = await findAllByTestId('ask-row');
	expect(rows.map((r) => r.getAttribute('data-ask-seen'))).toEqual(['true', 'true']);
	await waitFor(async () => {
		for (const id of ctx!.mentionIds) expect(await readAtFor(id)).not.toBeNull();
	});
});

test('an ask seen elsewhere clears its marker and leaves the other one', async () => {
	let ctx: { projectSlug: string; taskIdentifier: string; firstMentionId: string };
	const { findAllByTestId, findByTestId, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project: SeededProject = await seedProject(ws, { name: 'Demo' });
			const task = await seedTask(ws, project, { title: 'Two asks' });
			const first = await seedAgentAdminMention(ws, task, '@admin which region?');
			await seedAgentAdminMention(ws, task, '@admin which plan?');
			ctx = {
				projectSlug: project.slug,
				taskIdentifier: task.identifier,
				firstMentionId: first.mentionId,
			};
		},
	});
	hideTab();

	await router.navigate({
		to: '/projects/$projectId/tasks/$taskId',
		params: { projectId: ctx!.projectSlug, taskId: ctx!.taskIdentifier.toLowerCase() },
	});
	expect(await findAllByTestId('ask-marker', undefined, { timeout: 10_000 })).toHaveLength(2);

	await getTestContext().db.query('UPDATE admin_mentions SET read_at = now() WHERE id = $1', [
		ctx!.firstMentionId,
	]);
	await queryClient.invalidateQueries();

	await waitFor(async () => expect(await findAllByTestId('task-asks-item')).toHaveLength(1));
	expect((await findByTestId('task-asks-item')).textContent).toContain('Which plan?');
	expect(await findAllByTestId('ask-marker')).toHaveLength(1);
	const rows = await findAllByTestId('ask-row');
	expect(rows.map((r) => r.getAttribute('data-ask-seen'))).toEqual(['true', 'false']);
});

async function openAskingTask(text: string) {
	let ctx!: { projectSlug: string; taskIdentifier: string; mentionId: string };
	const app = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Demo' });
			const task = await seedTask(ws, project, { title: 'One ask' });
			const { mentionId } = await seedAgentAdminMention(ws, task, text);
			ctx = { projectSlug: project.slug, taskIdentifier: task.identifier, mentionId };
		},
	});
	const tab = hideTab();
	await app.router.navigate({
		to: '/projects/$projectId/tasks/$taskId',
		params: { projectId: ctx.projectSlug, taskId: ctx.taskIdentifier.toLowerCase() },
	});
	await app.findByTestId('ask-marker', undefined, { timeout: 10_000 });
	return { ...app, ...ctx, tab };
}

test('a question inside the technical details opens them, and is not marked while they are closed', async () => {
	const { findByTestId, user, mentionId, tab } = await openAskingTask(
		'The research is filed.\n\n## Technical details\n\n@admin please pick the red or the blue logo.',
	);
	const toggle = await findByTestId('technical-details-toggle', undefined, { timeout: 10_000 });
	expect(toggle.getAttribute('aria-expanded')).toBe('true');
	expect((await findByTestId('technical-details')).textContent).toContain('red or the blue logo');
	expect((await findByTestId('task-asks-item')).textContent).toContain('Pick the red or the blue');

	await user.click(toggle);
	tab.mockRestore();
	fireEvent(document, new Event('visibilitychange'));
	await new Promise((resolve) => setTimeout(resolve, 2_000));
	expect(await readAtFor(mentionId)).toBeNull();

	await user.click(toggle);
	await waitFor(async () => expect(await readAtFor(mentionId)).not.toBeNull(), { timeout: 10_000 });
});

test('a failed "seen" does not ask the server again at once', async () => {
	const { mentionId, tab } = await openAskingTask('@admin which plan?');
	const realFetch = globalThis.fetch;
	let attempts = 0;
	vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		if (!url.includes(`/inbox/mentions/${mentionId}/read`)) return realFetch(input, init);
		attempts += 1;
		return Promise.resolve(new Response('{}', { status: 500 }));
	});
	tab.mockRestore();
	fireEvent(document, new Event('visibilitychange'));
	await waitFor(() => expect(attempts).toBe(1), { timeout: 10_000 });
	await new Promise((resolve) => setTimeout(resolve, 3_000));
	expect(attempts).toBe(1);
});

test('a notice that asks the admin stays out of the folded events', async () => {
	let ctx!: { projectSlug: string; taskIdentifier: string };
	const { findByTestId, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Demo' });
			const task = await seedTask(ws, project, { title: 'A stuck handoff' });
			const { commentId } = await seedAgentAdminMention(ws, task, 'placeholder');
			await getTestContext().db.query(
				`UPDATE task_comments SET content_type = 'system', author_member_id = NULL,
				        content = $2::jsonb WHERE id = $1`,
				[
					commentId,
					JSON.stringify({
						kind: 'handoff_limit',
						agents: ['captain', 'architect'],
						text: 'Two agents handed this task back and forth.',
					}),
				],
			);
			ctx = { projectSlug: project.slug, taskIdentifier: task.identifier };
		},
	});
	hideTab();
	await router.navigate({
		to: '/projects/$projectId/tasks/$taskId',
		params: { projectId: ctx.projectSlug, taskId: ctx.taskIdentifier.toLowerCase() },
	});
	const marker = await findByTestId('ask-marker', undefined, { timeout: 10_000 });
	expect(marker.closest('[data-testid="ask-row"]')?.textContent).toContain('ago');
});
