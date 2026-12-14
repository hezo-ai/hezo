// Nothing that shows a question to the admin may be wider than a phone. German is
// the longest of the interface languages, and 320px the narrowest screen in use.
// happy-dom has no layout, so only a real browser can measure either.

import { expect, test } from './fixtures';
import { mcpCreateComment, seedAskableTask, waitForPageLoad } from './helpers';

type Page = import('@playwright/test').Page;

const NARROWEST = { width: 320, height: 720 };

async function expectNoSidewaysScroll(page: Page) {
	const overflow = await page.evaluate(() => {
		const main = document.querySelector('main') ?? document.documentElement;
		return Math.max(
			main.scrollWidth - main.clientWidth,
			document.documentElement.scrollWidth - document.documentElement.clientWidth,
		);
	});
	expect(overflow).toBeLessThanOrEqual(1);
}

test('asks fit the narrowest phone in German, from the home page to the task', async ({
	sharedPage: page,
	sharedWorkspace,
}) => {
	test.setTimeout(90_000);
	await page.setViewportSize(NARROWEST);
	const { project, task, apiKey } = await seedAskableTask(
		page,
		sharedWorkspace.token,
		'Choose the supplier for the packaging of the spring collection',
	);
	for (const question of ['which supplier do we sign with?', 'which colour do we print first?']) {
		await mcpCreateComment(page, apiKey, project.slug, task.id, `@admin ${question}`);
	}
	// A hidden tab reads nothing, so the asks stay for every page visited.
	await page.addInitScript(() => {
		Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' });
	});
	await page.route('**/api/status', async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		const status = body.data ?? body;
		status.locale = { ...status.locale, language: 'de' };
		status.localeConfigured = true;
		await route.fulfill({ response, json: body });
	});

	await page.goto(`/projects/${project.slug}/dashboard`);
	await waitForPageLoad(page);
	await expect(page.locator('html')).toHaveAttribute('lang', 'de');
	await expect(page.getByTestId('dashboard-needs-you')).toContainText(task.identifier, {
		timeout: 20_000,
	});
	await expectNoSidewaysScroll(page);

	await page.goto(`/projects/${project.slug}/inbox`);
	await waitForPageLoad(page);
	const card = page.getByTestId('ask-group-card');
	await expect(card).toHaveCount(1, { timeout: 20_000 });
	const cardBox = (await card.boundingBox())!;
	expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(NARROWEST.width);
	await expectNoSidewaysScroll(page);

	await page.goto(`/projects/${project.slug}/tasks/${task.identifier.toLowerCase()}`);
	await waitForPageLoad(page);
	await expect(page.getByTestId('ask-next')).toBeVisible({ timeout: 20_000 });
	await expectNoSidewaysScroll(page);

	await page.getByTestId('task-sidebar-toggle').click();
	await page.getByTestId('task-supersede-button').click();
	const dialog = page.getByTestId('confirm-dialog');
	await expect(dialog).toBeVisible();
	const dialogBox = (await dialog.boundingBox())!;
	expect(dialogBox.x).toBeGreaterThanOrEqual(0);
	expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(NARROWEST.width);
	await expect(page.getByTestId('confirm-dialog-confirm')).toBeInViewport();
});
