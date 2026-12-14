import { waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import { getTestContext, renderApp } from './helpers/render';
import {
	type SeededTask,
	type SeededWorkspace,
	seedProject,
	seedTask,
	seedWorkspace,
} from './helpers/seed';

async function openOldTask(
	seedMore?: (ws: SeededWorkspace, slug: string, old: SeededTask) => Promise<void>,
) {
	const seeded = { slug: '', old: '', replacement: '' };
	const app = await renderApp({
		initialPath: '/',
		seed: async () => {
			const ws = await seedWorkspace();
			const project = await seedProject(ws, { name: 'Supersede Project' });
			const old = await seedTask(ws, project, { title: 'Plan the full rebuild' });
			const replacement = await seedTask(ws, project, { title: 'Rebuild in two steps' });
			const waiting = await seedTask(ws, project, { title: 'Order the parts' });
			await getTestContext().apiBase(
				`/api/projects/${project.slug}/tasks/${waiting.id}/dependencies`,
				{
					method: 'POST',
					headers: ws.headers,
					body: JSON.stringify({ blocked_by_task_id: old.id }),
				},
			);
			await seedMore?.(ws, project.slug, old);
			seeded.slug = project.slug;
			seeded.old = old.identifier;
			seeded.replacement = replacement.identifier;
		},
	});
	await app.router.navigate({
		to: '/projects/$projectId/tasks/$taskId',
		params: { projectId: seeded.slug, taskId: seeded.old.toLowerCase() },
	});
	await app.user.click(
		await app.findByTestId('task-supersede-button', undefined, { timeout: 10_000 }),
	);
	await app.findByTestId('confirm-dialog');
	return { ...app, seeded };
}

test('the admin picks the task that replaces this one, and both pages link to each other', async () => {
	const { seeded, user, router, findByTestId, findAllByTestId, queryByTestId } =
		await openOldTask();
	const confirm = (await findByTestId('confirm-dialog-confirm')) as HTMLButtonElement;
	expect(confirm.disabled).toBe(true);

	const all = await findAllByTestId('supersede-choice');
	expect(all.map((c) => c.textContent).join()).not.toContain('Plan the full rebuild');

	await user.type(await findByTestId('supersede-search'), 'two steps');
	await waitFor(async () => expect(await findAllByTestId('supersede-choice')).toHaveLength(1));
	await user.click(await findByTestId('supersede-choice'));
	expect((await findByTestId('supersede-effect')).textContent).toBe(
		`${seeded.old} is cancelled and keeps its comments. ` +
			`1 task that waits on it will wait on ${seeded.replacement} instead.`,
	);
	await user.click(confirm);

	const forward = await findByTestId('task-supersede-link', undefined, { timeout: 5_000 });
	expect(forward.textContent).toBe(`Superseded by ${seeded.replacement}`);
	await findByTestId('task-reopen-button');
	expect(queryByTestId('task-supersede-button')).toBeNull();

	await router.navigate({
		to: '/projects/$projectId/tasks/$taskId',
		params: { projectId: seeded.slug, taskId: seeded.replacement.toLowerCase() },
	});
	await waitFor(async () =>
		expect((await findByTestId('task-supersede-link')).textContent).toBe(
			`Supersedes ${seeded.old}`,
		),
	);
});

test('a refusal says what stands in the way and leaves the dialog open', async () => {
	const { seeded, user, findByTestId, findAllByTestId, findByRole } = await openOldTask(
		async (ws, slug, old) => {
			await getTestContext().apiBase(`/api/projects/${slug}/tasks/${old.id}/sub-tasks`, {
				method: 'POST',
				headers: ws.headers,
				body: JSON.stringify({ title: 'Measure the site', assignee_slug: 'captain' }),
			});
		},
	);
	// A sub-task cannot carry its own parent's work on, so it is not offered.
	const offered = await findAllByTestId('supersede-choice');
	expect(offered.map((c) => c.textContent).join()).not.toContain('Measure the site');
	await user.type(await findByTestId('supersede-search'), 'two steps');
	await waitFor(async () => expect(await findAllByTestId('supersede-choice')).toHaveLength(1));
	await user.click(await findByTestId('supersede-choice'));
	await user.click(await findByTestId('confirm-dialog-confirm'));
	expect((await findByRole('alert')).textContent).toBe(
		`${seeded.old} still has open sub-tasks. Close or move them first.`,
	);
	await findByTestId('confirm-dialog');
});
