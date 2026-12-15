// Decision-tree points 1-2: the status column swaps its pill for a dot below
// `md` (viewport-conditional), and the point of the swap is the width the title
// column gains - only a real layout pass can measure either.

import { expect, test } from './fixtures';
import {
	authenticate,
	createProjectAndClearPlanning,
	uniqueName,
	waitForPageLoad,
} from './helpers';

// Touch input: a tap on the dot must show its status, which a hover cannot test.
test.use({ hasTouch: true });

test.describe('Task list status column - mobile (390px)', () => {
	test('a phone shows a status dot, not the pill, and the title gets the width', async ({
		page,
		sharedWorkspace,
	}) => {
		const { token } = sharedWorkspace;
		const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

		const projectRes = await createProjectAndClearPlanning(page, '', token, {
			name: uniqueName('Status Dot'),
			description: 'E2E status dot.',
		});
		const project = ((await projectRes.json()) as { data: { id: string; slug: string } }).data;

		// Disable the Captain so it cannot move the seeded task off the status set here.
		const agentsRes = await page.request.get(`/api/projects/${project.slug}/agents`, { headers });
		const agents = ((await agentsRes.json()) as { data: Array<{ id: string; slug: string }> }).data;
		const captain = agents.find((a) => a.slug === 'captain') ?? agents[0];
		await page.request.post(`/api/projects/${project.slug}/agents/${captain.id}/disable`, {
			headers,
		});

		const taskRes = await page.request.post(`/api/projects/${project.slug}/tasks`, {
			headers,
			data: {
				project_id: project.id,
				title: 'A task title long enough that it has to be cut short on a phone screen',
				assignee_id: captain.id,
			},
		});
		expect(taskRes.ok()).toBeTruthy();
		const task = ((await taskRes.json()) as { data: { id: string; identifier: string } }).data;
		const patchRes = await page.request.patch(`/api/projects/${project.slug}/tasks/${task.id}`, {
			headers,
			data: { status: 'in_progress' },
		});
		expect(patchRes.ok()).toBeTruthy();

		await authenticate(page);
		await page.goto(`/projects/${project.slug}/tasks`);
		await waitForPageLoad(page);

		const row = page.getByRole('row').filter({
			has: page.getByTestId('task-identifier').getByText(task.identifier, { exact: true }),
		});
		const dot = row.getByTestId('task-status-dot');
		await expect(dot).toBeVisible({ timeout: 20_000 });
		await expect(dot).toHaveAttribute('aria-label', 'In Progress');
		await expect(row.getByTestId('task-status-badge')).toBeHidden();

		// The status cell shrinks to its header, so the title cell takes most of the row.
		const statusCell = row.getByRole('cell').filter({ has: page.getByTestId('task-status-dot') });
		const titleCell = row.getByRole('cell').filter({ hasText: 'A task title long enough' });
		const statusBox = await statusCell.boundingBox();
		const titleBox = await titleCell.boundingBox();
		expect(statusBox).not.toBeNull();
		expect(titleBox).not.toBeNull();
		expect(statusBox!.width).toBeLessThan(80);
		expect(titleBox!.width).toBeGreaterThan(200);

		// A tap shows the status name and keeps the row from opening the task.
		const listUrl = page.url();
		await dot.tap();
		await expect(page.getByRole('tooltip')).toHaveText('In Progress');
		expect(page.url()).toBe(listUrl);
		// A second tap hides it again.
		await dot.tap();
		await expect(page.getByRole('tooltip')).toHaveCount(0);

		// From `md` up the pill comes back and the dot goes.
		await page.setViewportSize({ width: 1280, height: 844 });
		await expect(row.getByTestId('task-status-badge')).toBeVisible();
		await expect(row.getByTestId('task-status-badge')).toHaveText('In Progress');
		await expect(dot).toBeHidden();
	});
});
