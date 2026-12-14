// Both dashboards lead with what needs the admin and a link to an inbox, so they
// list exactly that inbox's *unread* cards - never one it cannot show, and never
// one the admin has already viewed. Each spec seeds the same three shapes (a
// pending approval, and an unread @admin mention and an unanswered credential
// request that share a task, so a card) and checks the dashboard, the inbox, and
// what viewing the asks does to each. Component tier: no layout, viewport or
// WebSocket behaviour involved.

import { ApprovalType } from '@hezo/shared';
import { waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import { getTestContext, renderApp } from './helpers/render';
import {
	type SeededProject,
	type SeededTask,
	type SeededWorkspace,
	seedProject,
	seedTask,
	seedWorkspace,
} from './helpers/seed';

const CREDENTIAL_NAME = 'PARITY_API_KEY';

async function adminUserId(ws: SeededWorkspace): Promise<string> {
	const { db } = getTestContext();
	const row = await db.query<{ user_id: string }>(
		`SELECT mu.user_id FROM member_users mu
		 JOIN members m ON m.id = mu.id
		 WHERE m.team_id = $1 AND mu.role = 'admin' LIMIT 1`,
		[ws.team.id],
	);
	const userId = row.rows[0]?.user_id;
	if (!userId) throw new Error('no admin user on team');
	return userId;
}

async function seedApproval(ws: SeededWorkspace, project: SeededProject): Promise<void> {
	const { db } = getTestContext();
	const captain = ws.agents.find((a) => a.slug === 'captain') ?? ws.agents[0];
	await db.query(
		`INSERT INTO approvals (team_id, type, status, payload, requested_by_member_id)
		 VALUES ($1, $2::approval_type, 'pending'::approval_status, $3::jsonb, $4)`,
		[ws.team.id, ApprovalType.PlanReview, JSON.stringify({ project_id: project.id }), captain.id],
	);
}

/** Post a comment and raise the inbox row for it, as the server does. */
async function seedInboxComment(
	ws: SeededWorkspace,
	task: SeededTask,
	contentType: 'text' | 'credential_request',
	content: object,
): Promise<void> {
	const { db } = getTestContext();
	const author = ws.agents.find((a) => a.slug === 'architect') ?? ws.agents[0];
	const comment = await db.query<{ id: string }>(
		`INSERT INTO task_comments (task_id, author_member_id, content_type, content)
		 VALUES ($1, $2, $3::comment_content_type, $4::jsonb) RETURNING id`,
		[task.id, author.id, contentType, JSON.stringify(content)],
	);
	await db.query(
		`INSERT INTO admin_mentions (team_id, task_id, comment_id, user_id) VALUES ($1, $2, $3, $4)`,
		[ws.team.id, task.id, comment.rows[0].id, await adminUserId(ws)],
	);
}

async function seedAllThree(): Promise<{ slug: string }> {
	const ws = await seedWorkspace();
	const project = await seedProject(ws, { name: 'Parity Project' });
	const task = await seedTask(ws, project, { title: 'Parity work' });
	await seedApproval(ws, project);
	await seedInboxComment(ws, task, 'text', { text: '@admin please confirm the rollout window.' });
	await seedInboxComment(ws, task, 'credential_request', {
		name: CREDENTIAL_NAME,
		kind: 'api_key',
		instructions: 'Paste the key from the provider dashboard.',
	});
	return { slug: project.slug };
}

test('the project dashboard lists exactly the unread cards its inbox shows', async () => {
	const ref = { slug: '' };
	const { findByTestId, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			ref.slug = (await seedAllThree()).slug;
		},
	});

	await router.navigate({
		to: '/projects/$projectId/dashboard',
		params: { projectId: ref.slug },
	});

	const section = await findByTestId('dashboard-needs-you', undefined, {
		timeout: 20_000,
	});
	await waitFor(() => expect(section.textContent).toContain('2 mentions on 1 task · 1 approval'));
	expect(section.querySelectorAll('[data-testid="dashboard-needs-you-row"]')).toHaveLength(2);
	expect(section.textContent).toContain('drafted a plan to review');
	expect(section.textContent).toContain('Parity work');
	// The task's newest ask speaks for it, and reads as what it asks for.
	expect(section.textContent).toContain(`Provide ${CREDENTIAL_NAME}`);

	await router.navigate({
		to: '/projects/$projectId/inbox',
		params: { projectId: ref.slug },
	});

	await findByTestId('approval-card', undefined, { timeout: 20_000 });
	await waitFor(() => {
		expect(document.body.querySelectorAll('[data-testid="approval-card"]')).toHaveLength(1);
		expect(document.body.querySelectorAll('[data-testid="ask-group-card"]')).toHaveLength(1);
	});
	expect(document.body.textContent).toContain(`Provide ${CREDENTIAL_NAME}`);
	expect(document.body.textContent).toContain('needs you to provide access');
});

test('each needs-you row is a whole-row link to the item it names', async () => {
	const ref = { slug: '' };
	const { findByTestId, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			ref.slug = (await seedAllThree()).slug;
		},
	});

	await router.navigate({
		to: '/projects/$projectId/dashboard',
		params: { projectId: ref.slug },
	});

	const section = await findByTestId('dashboard-needs-you', undefined, {
		timeout: 20_000,
	});
	await waitFor(() => expect(section.textContent).toContain('2 mentions on 1 task · 1 approval'));

	const rows = [
		...section.querySelectorAll<HTMLAnchorElement>('[data-testid="dashboard-needs-you-row"]'),
	];
	expect(rows).toHaveLength(2);
	// The row *is* the control - clicking anywhere on it navigates - so it must
	// be the anchor itself and must carry no nested one to swallow the click.
	for (const row of rows) {
		expect(row.tagName).toBe('A');
		expect(row.querySelector('a')).toBeNull();
	}

	// The approval opens the inbox where it is resolved; the task opens on the
	// comment holding its oldest unread ask.
	const hrefs = rows.map((row) => row.getAttribute('href') ?? '');
	expect(hrefs.filter((h) => h.endsWith(`/projects/${ref.slug}/inbox`))).toHaveLength(1);
	expect(hrefs.filter((h) => /\/tasks\/[a-z0-9]+-\d+#comment-/i.test(h))).toHaveLength(1);
});

test('viewing the asks on the task drops it from the dashboard', async () => {
	const ref = { slug: '' };
	const { findByTestId, router, user } = await renderApp({
		initialPath: '/',
		seed: async () => {
			ref.slug = (await seedAllThree()).slug;
		},
	});

	// Warm the dashboard's cache first, so the assertion below turns on the read
	// mutation invalidating it rather than on a first fetch happening to be late.
	await router.navigate({
		to: '/projects/$projectId/dashboard',
		params: { projectId: ref.slug },
	});
	const warm = await findByTestId('dashboard-needs-you', undefined, { timeout: 20_000 });
	await waitFor(() => expect(warm.textContent).toContain('2 mentions on 1 task · 1 approval'));

	const row = [
		...warm.querySelectorAll<HTMLAnchorElement>('[data-testid="dashboard-needs-you-row"]'),
	].find((el) => el.textContent?.includes('Parity work'));
	await user.click(row as HTMLAnchorElement);
	await waitFor(
		async () => {
			const unread = await getTestContext().db.query(
				'SELECT 1 FROM admin_mentions WHERE read_at IS NULL',
			);
			expect(unread.rows).toHaveLength(0);
		},
		{ timeout: 10_000 },
	);

	await router.navigate({
		to: '/projects/$projectId/dashboard',
		params: { projectId: ref.slug },
	});

	const section = await findByTestId('dashboard-needs-you', undefined, {
		timeout: 20_000,
	});
	// Viewed, so off the list — only the approval remains.
	await waitFor(() => {
		expect(section.textContent).toContain('1 approval');
		expect(section.textContent).not.toContain('Parity work');
	});

	// Still in the inbox, under All rather than Unread.
	await router.navigate({
		to: '/projects/$projectId/inbox',
		params: { projectId: ref.slug },
	});
	const all = await waitFor(() => {
		const pill = [...document.body.querySelectorAll('button')].find(
			(b) => b.textContent?.trim() === 'All',
		);
		if (!pill) throw new Error('All filter not rendered yet');
		return pill;
	});
	await user.click(all);
	await waitFor(() => expect(document.body.textContent).toContain(CREDENTIAL_NAME));
});

test('the global dashboard lists exactly the unread cards the global inbox shows', async () => {
	const { findByTestId, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			await seedAllThree();
		},
	});

	await router.navigate({ to: '/home' });

	const section = await findByTestId('home-needs-you', undefined, { timeout: 20_000 });
	await waitFor(() => expect(section.textContent).toContain('Needs you · 2'));
	expect(section.querySelectorAll('[data-testid="home-needs-you-row"]')).toHaveLength(2);
	expect(section.textContent).toContain(`Provide ${CREDENTIAL_NAME}`);

	await router.navigate({ to: '/home/inbox' });

	await findByTestId('approval-card', undefined, { timeout: 20_000 });
	await waitFor(() => {
		expect(document.body.querySelectorAll('[data-testid="approval-card"]')).toHaveLength(1);
		expect(document.body.querySelectorAll('[data-testid="ask-group-card"]')).toHaveLength(1);
	});
	expect(document.body.textContent).toContain(`Provide ${CREDENTIAL_NAME}`);
});

// A run-failure notice is a `strategy` approval carrying an `agent_error`
// payload. Read by type alone it would announce a strategy decision and send
// the reader to the inbox they are already looking at; all three surfaces have
// to name it for what it is and point at the run that stopped.
test('a run-failure notice reads as a failure and opens the run on both dashboards', async () => {
	const RUN_ID = 'abcd0000-0000-0000-0000-0000000000ff';
	const ref = { slug: '', identifier: '', runCommentPublicId: '' };
	const { findByTestId, router } = await renderApp({
		initialPath: '/',
		seed: async () => {
			const { db } = getTestContext();
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Notice Project' });
			const task = await seedTask(ws, project, { title: 'Refused work' });
			const captain = ws.agents.find((a) => a.slug === 'captain') ?? ws.agents[0];
			ref.slug = project.slug;
			ref.identifier = task.identifier.toLowerCase();

			const runComment = await db.query<{ public_id: string }>(
				`INSERT INTO task_comments (task_id, author_member_id, content_type, content)
				 VALUES ($1, $2, 'run', $3::jsonb)
				 RETURNING public_id`,
				[task.id, captain.id, JSON.stringify({ run_id: RUN_ID, agent_id: captain.id })],
			);
			ref.runCommentPublicId = runComment.rows[0].public_id;

			await db.query(
				`INSERT INTO approvals (team_id, type, status, payload, requested_by_member_id)
				 VALUES ($1, $2::approval_type, 'pending'::approval_status, $3::jsonb, $4)`,
				[
					ws.team.id,
					ApprovalType.Strategy,
					JSON.stringify({
						type: 'agent_error',
						member_id: captain.id,
						run_id: RUN_ID,
						task_id: task.id,
						message: 'The provider has been refusing this agent runs.',
					}),
					captain.id,
				],
			);
		},
	});

	const expectedHref = `/projects/${ref.slug}/tasks/${ref.identifier}#comment-${ref.runCommentPublicId}`;

	await router.navigate({
		to: '/projects/$projectId/dashboard',
		params: { projectId: ref.slug },
	});
	const section = await findByTestId('dashboard-needs-you', undefined, { timeout: 20_000 });
	await waitFor(() => expect(section.textContent).toContain('hit an error'));
	expect(section.textContent).not.toContain('strategy decision');
	const row = section.querySelector<HTMLAnchorElement>('[data-testid="dashboard-needs-you-row"]');
	expect(row?.tagName).toBe('A');
	expect(row?.querySelector('a')).toBeNull();
	expect(row?.getAttribute('href')).toBe(expectedHref);

	await router.navigate({ to: '/home' });
	const homeRow = await findByTestId('home-needs-you-row', undefined, { timeout: 20_000 });
	await waitFor(() => expect(homeRow.textContent).toContain('hit an error'));
	expect(homeRow.textContent).not.toContain('strategy decision');
	expect(homeRow.getAttribute('href')).toBe(expectedHref);
});
