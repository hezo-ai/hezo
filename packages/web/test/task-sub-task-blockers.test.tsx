import { api } from '@hezo/web/lib/api';
import { waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { expectDeleteAsksFirst } from './helpers/confirm-delete';
import { renderApp } from './helpers/render';
import { seedProject, seedTask, seedWorkspace } from './helpers/seed';

afterEach(() => vi.restoreAllMocks());

type Ws = Awaited<ReturnType<typeof seedWorkspace>>;
type ApiBase = (path: string, init?: RequestInit) => Promise<Response>;

interface Seeded {
	projectSlug: string;
	parentIdentifier: string;
	/** Sub-task identifiers, in creation order. */
	subTasks: string[];
	otherBlocker: string | null;
}

/**
 * A parent with the given sub-tasks. `blockingSubTasks` are the indexes of the
 * sub-tasks that block the parent; `otherBlocker` adds a blocker that is not a
 * sub-task. `pageSize` sets the team's sub-task page size first.
 */
async function seedParent(
	apiBase: ApiBase,
	opts: {
		subTaskTitles: string[];
		blockingSubTasks: number[];
		otherBlocker?: boolean;
		pageSize?: number;
	},
): Promise<Seeded> {
	const ws: Ws = await seedWorkspace();
	if (opts.pageSize) {
		const res = await apiBase(`/api/projects/${ws.internalSlug}/team`, {
			method: 'PATCH',
			headers: ws.headers,
			body: JSON.stringify({ settings: { subtask_page_size: opts.pageSize } }),
		});
		if (!res.ok) throw new Error(`team settings patch failed: ${res.status}`);
	}
	const engineer = ws.agents.find((a) => a.slug === 'engineer') ?? ws.agents[0];
	const project = await seedProject(ws, { name: 'Blockers Project' });
	const parent = await seedTask(ws, project, { title: 'Parent Task', assignee_id: engineer.id });

	const block = async (blockerId: string) => {
		const res = await apiBase(`/api/projects/${ws.internalSlug}/tasks/${parent.id}/dependencies`, {
			method: 'POST',
			headers: ws.headers,
			body: JSON.stringify({ blocked_by_task_id: blockerId }),
		});
		if (!res.ok) throw new Error(`dependency seed failed: ${res.status}`);
	};

	const subTasks: string[] = [];
	for (const [i, title] of opts.subTaskTitles.entries()) {
		const res = await apiBase(`/api/projects/${ws.internalSlug}/tasks/${parent.id}/sub-tasks`, {
			method: 'POST',
			headers: ws.headers,
			body: JSON.stringify({ title, assignee_id: engineer.id }),
		});
		if (!res.ok) throw new Error(`sub-task create failed: ${res.status}`);
		const { data } = (await res.json()) as { data: { id: string; identifier: string } };
		subTasks.push(data.identifier);
		if (opts.blockingSubTasks.includes(i)) await block(data.id);
	}

	let otherBlocker: string | null = null;
	if (opts.otherBlocker) {
		const other = await seedTask(ws, project, { title: 'Unrelated blocker' });
		await block(other.id);
		otherBlocker = other.identifier;
	}

	return {
		projectSlug: project.slug,
		parentIdentifier: parent.identifier,
		subTasks,
		otherBlocker,
	};
}

function subTaskRow(list: HTMLElement, identifier: string): HTMLElement {
	const row = within(list)
		.getAllByTestId('sub-task-item')
		.find((el) => el.textContent?.includes(identifier));
	if (!row) throw new Error(`no sub-task row for ${identifier}`);
	return row;
}

test('a blocking sub-task is tagged in the card and not repeated under Blocked by', async () => {
	let ctx!: Seeded;
	const { findByTestId, getByTestId, queryByTestId, findByRole, router } = await renderApp({
		initialPath: '/',
		seed: async ({ apiBase }) => {
			ctx = await seedParent(apiBase, {
				subTaskTitles: ['Blocking child', 'Free child'],
				blockingSubTasks: [0],
				otherBlocker: true,
			});
		},
	});

	await router.navigate({
		to: '/projects/$projectId/tasks/$taskId',
		params: { projectId: ctx.projectSlug, taskId: ctx.parentIdentifier.toLowerCase() },
	});
	await findByRole('heading', { name: 'Parent Task' });

	const list = await findByTestId('sub-tasks-list');
	await waitFor(() => {
		expect(
			within(subTaskRow(list, ctx.subTasks[0])).queryByTestId('sub-task-blocking'),
		).not.toBeNull();
	});
	expect(within(subTaskRow(list, ctx.subTasks[1])).queryByTestId('sub-task-blocking')).toBeNull();

	// Only the blocker that is not a sub-task gets a row; the header counts both.
	const section = await findByTestId('blocked-by-section');
	const rows = within(section).getAllByTestId('blocked-by-item');
	expect(rows).toHaveLength(1);
	expect(rows[0].textContent).toContain(ctx.otherBlocker);
	expect(section.textContent).not.toContain(ctx.subTasks[0]);
	expect(getByTestId('blocked-by-count').textContent).toBe('2');
	expect(getByTestId('blocked-by-sub-tasks').textContent).toContain(
		'1 sub-task above blocks this task.',
	);
	// The card is open, so there is nothing to show.
	expect(queryByTestId('blocked-by-show-sub-tasks')).toBeNull();
});

test('with only sub-task blockers, Blocked by is one line that opens a collapsed card', async () => {
	let ctx!: Seeded;
	const { findByTestId, queryByTestId, findByRole, user, router } = await renderApp({
		initialPath: '/',
		seed: async ({ apiBase }) => {
			ctx = await seedParent(apiBase, {
				subTaskTitles: ['Child One', 'Child Two'],
				blockingSubTasks: [0, 1],
			});
		},
	});

	await router.navigate({
		to: '/projects/$projectId/tasks/$taskId',
		params: { projectId: ctx.projectSlug, taskId: ctx.parentIdentifier.toLowerCase() },
	});
	await findByRole('heading', { name: 'Parent Task' });

	const line = await findByTestId('blocked-by-sub-tasks');
	expect(line.textContent).toContain('2 sub-tasks above block this task.');
	expect(queryByTestId('blocked-by-item')).toBeNull();

	await user.click(await findByTestId('sub-tasks-toggle'));
	await waitFor(() => expect(queryByTestId('sub-tasks-list')).toBeNull());

	await user.click(await findByTestId('blocked-by-show-sub-tasks'));
	const list = await findByTestId('sub-tasks-list');
	expect(within(list).getAllByTestId('sub-task-blocking')).toHaveLength(2);
	expect(queryByTestId('blocked-by-show-sub-tasks')).toBeNull();
});

test('removing a sub-task blocker from the card asks first and keeps the sub-task', async () => {
	let ctx!: Seeded;
	const { findByTestId, getByRole, queryByTestId, findByRole, user, router } = await renderApp({
		initialPath: '/',
		seed: async ({ apiBase }) => {
			ctx = await seedParent(apiBase, {
				subTaskTitles: ['Blocking child'],
				blockingSubTasks: [0],
			});
		},
	});

	await router.navigate({
		to: '/projects/$projectId/tasks/$taskId',
		params: { projectId: ctx.projectSlug, taskId: ctx.parentIdentifier.toLowerCase() },
	});
	await findByRole('heading', { name: 'Parent Task' });
	await findByTestId('sub-task-blocking');

	const label = `Remove the dependency on ${ctx.subTasks[0]}`;
	await expectDeleteAsksFirst({
		user,
		trigger: () => getByRole('button', { name: label }),
		send: vi.spyOn(api, 'delete'),
		names: `${label}?`,
	});

	await waitFor(() => {
		expect(queryByTestId('sub-task-blocking')).toBeNull();
		expect(queryByTestId('blocked-by-section')).toBeNull();
	});
	const list = await findByTestId('sub-tasks-list');
	expect(subTaskRow(list, ctx.subTasks[0]).textContent).toContain('Blocking child');
});

test('Show more counts only the hidden sub-tasks that block the parent', async () => {
	let ctx!: Seeded;
	const { findByTestId, findByRole, router } = await renderApp({
		initialPath: '/',
		seed: async ({ apiBase }) => {
			ctx = await seedParent(apiBase, {
				subTaskTitles: ['Sub A', 'Sub B', 'Sub C', 'Sub D'],
				blockingSubTasks: [1, 3],
				pageSize: 1,
			});
		},
	});

	await router.navigate({
		to: '/projects/$projectId/tasks/$taskId',
		params: { projectId: ctx.projectSlug, taskId: ctx.parentIdentifier.toLowerCase() },
	});
	await findByRole('heading', { name: 'Parent Task' });

	await waitFor(
		async () => {
			const hint = await findByTestId('sub-tasks-hidden-blocking');
			expect(hint.textContent).toContain('2 blocking this task');
		},
		{ timeout: 10_000 },
	);
	// Sub A shows; B, C and D are hidden, and only B and D block.
	expect((await findByTestId('sub-tasks-show-more')).textContent).toContain('3 hidden');
});
