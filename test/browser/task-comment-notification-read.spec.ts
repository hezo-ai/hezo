// Real Chromium (testing decision tree #1 + #4): an ask counts as seen only once
// the line that asks has been on screen. Having the comment's header in view is
// not enough, and neither is a comment below the fold - happy-dom has no layout
// and its stubbed IntersectionObserver reports every mounted row as visible, so
// this precision can only be proven in the browser. The markers, the side list
// and the walk between asks are covered cheaply by
// packages/web/test/task-comment-notification-read.test.tsx.

import { expect, test } from './fixtures';
import { mcpCreateComment, seedAskableTask, waitForPageLoad } from './helpers';

type Page = import('@playwright/test').Page;

const TOP = 'TOP-MENTION-MARKER';
const BOTTOM = 'BOTTOM-MENTION-MARKER';

/** Whether the session user has yet to see the ask carrying `marker`. */
async function isUnseen(
	page: Page,
	projectSlug: string,
	taskId: string,
	token: string,
	marker: string,
): Promise<boolean> {
	const res = await page.request.get(`/api/projects/${projectSlug}/tasks/${taskId}/asks`, {
		headers: { Authorization: `Bearer ${token}` },
	});
	const asks = ((await res.json()) as { data: Array<{ snippet: string }> }).data;
	return asks.some((ask) => ask.snippet.includes(marker));
}

const scrollMainToBottom = (page: Page) =>
	page
		.locator('main')
		.first()
		.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));

// Tall enough that the first ask is above the fold, or a short scroll from it,
// and the last one, many comments later, well below it.
const SCREENS = [
	{ name: 'desktop', width: 1280, height: 900 },
	{ name: 'mobile', width: 390, height: 844 },
];

test.describe('Inbox notification read-on-view', () => {
	for (const { name, ...viewport } of SCREENS) {
		test(`an ask is seen only once its own line is on screen, not its comment - ${name}`, async ({
			sharedPage: page,
			sharedWorkspace,
		}) => {
			test.setTimeout(90_000);
			await page.setViewportSize(viewport);
			const { token } = sharedWorkspace;

			const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
			const { project, task, apiKey } = await seedAskableTask(page, token, 'Read on view');

			// Top @admin comment — near the top, visible on load.
			await mcpCreateComment(page, apiKey, project.slug, task.id, `@admin ${TOP} please confirm.`);
			// Filler so the second mention sits well below the fold.
			const BATCH = 10;
			const COUNT = 30;
			for (let start = 0; start < COUNT; start += BATCH) {
				const batch = Array.from({ length: Math.min(BATCH, COUNT - start) }, (_, i) => start + i);
				await Promise.all(
					batch.map((i) =>
						page.request.post(`/api/projects/${project.slug}/tasks/${task.id}/comments`, {
							headers,
							data: {
								content_type: 'text',
								content: { text: `filler ${i}. ${'lorem ipsum '.repeat(8)}` },
							},
						}),
					),
				);
			}
			// Bottom @admin comment — below the fold, and taller than the screen, with the
			// ask on its last line.
			const report = Array.from({ length: 40 }, (_, i) => `Finding ${i}.`).join('\n\n');
			await mcpCreateComment(
				page,
				apiKey,
				project.slug,
				task.id,
				`${report}\n\n@admin ${BOTTOM} please confirm.`,
			);

			const unseen = (marker: string) => isUnseen(page, project.slug, task.id, token, marker);
			expect(await unseen(TOP)).toBe(true);
			expect(await unseen(BOTTOM)).toBe(true);

			// The inbox holds both asks on one card, with an accent strip on its left edge. A
			// plain border utility loses to the stylesheet's own border colour, which only a
			// browser can show.
			await page.goto(`/projects/${project.slug}/inbox`);
			const inboxCard = page.getByTestId('ask-group-card');
			await expect(inboxCard).toHaveCount(1, { timeout: 20_000 });
			await expect(inboxCard.getByTestId('ask-group-count')).toHaveText('2 mentions');
			const plain = await inboxCard.evaluate((el) => getComputedStyle(el).borderTopColor);
			await expect(inboxCard).not.toHaveCSS('border-left-color', plain);

			await page.goto(`/projects/${project.slug}/tasks/${task.identifier.toLowerCase()}`);
			await waitForPageLoad(page);
			// The thread loads at the top by default; pin it there so the assertion isn't
			// racing any late scroll.
			await page
				.locator('main')
				.first()
				.evaluate((el) => el.scrollTo({ top: 0 }));

			// The ask on screen is seen; the one below the fold is not.
			await expect.poll(() => unseen(TOP), { timeout: 20_000 }).toBe(false);
			expect(await unseen(BOTTOM)).toBe(true);

			// "Next" lands on the top of the long comment. Its header and marker are on
			// screen and its ask is not, so it stays unseen well past the time a read takes.
			const next = page.getByTestId('ask-next');
			await expect(next).toContainText('1 mention');
			await next.click();
			const row = page.locator('[data-testid="ask-row"]', { hasText: 'Finding 0.' });
			await expect(row.getByText('Finding 0.')).toBeInViewport({ timeout: 10_000 });
			const marker = row.getByTestId('ask-marker');
			await expect(marker).toBeInViewport();
			await expect(marker).toHaveText('@');
			await page.waitForTimeout(2500);
			expect(await unseen(BOTTOM)).toBe(true);

			// The marker follows the time in the comment's header, above its text, and leaves
			// the copy button clear.
			const pin = (await marker.boundingBox())!;
			const copy = (await row.getByTestId('comment-copy').boundingBox())!;
			const body = (await row.getByText('Finding 0.').boundingBox())!;
			expect(pin.x + pin.width).toBeLessThanOrEqual(copy.x);
			expect(pin.y + pin.height).toBeLessThanOrEqual(body.y);

			// "Next" follows the comment count on the same line, inside the screen.
			const count = (await page.getByTestId('thread-comment-count').boundingBox())!;
			const chip = (await next.boundingBox())!;
			expect(chip.x).toBeGreaterThan(count.x + count.width);
			expect(chip.y).toBeLessThan(count.y + count.height);
			expect(chip.x + chip.width).toBeLessThanOrEqual(viewport.width);

			// Scroll the line itself into view → seen. Re-scroll each poll so Virtuoso's
			// post-mount height growth can't leave it short of the viewport.
			const sizeBefore = (await row.boundingBox())!;
			await expect
				.poll(
					async () => {
						await scrollMainToBottom(page);
						return unseen(BOTTOM);
					},
					{ timeout: 20_000, intervals: [1500, 1500, 2000, 2000] },
				)
				.toBe(false);
			await expect(next).toHaveCount(0);
			// The marker goes and the comment keeps its size, so nothing moves under the reader.
			await expect(row).toHaveAttribute('data-ask-seen', 'true');
			await expect(marker).toHaveCount(0);
			const sizeAfter = (await row.boundingBox())!;
			expect(sizeAfter.width).toBe(sizeBefore.width);
			expect(sizeAfter.height).toBe(sizeBefore.height);
		});
	}

	test('the side list of asks keeps to a capped height and scrolls to the rest', async ({
		sharedPage: page,
		sharedWorkspace,
	}) => {
		await page.setViewportSize({ width: 1280, height: 900 });
		const { token } = sharedWorkspace;
		const { project, task, apiKey } = await seedAskableTask(page, token, 'Many asks');
		for (let i = 1; i <= 8; i++) {
			await mcpCreateComment(page, apiKey, project.slug, task.id, `@admin decide point ${i}.`);
		}

		// A hidden tab reads nothing, so every ask stays on the list.
		await page.addInitScript(() => {
			Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' });
		});
		await page.goto(`/projects/${project.slug}/tasks/${task.identifier.toLowerCase()}`);
		await waitForPageLoad(page);

		const items = page.getByTestId('task-asks-item');
		await expect(items).toHaveCount(8);
		const list = page.getByTestId('task-asks').locator('ul');
		const { shown, full } = await list.evaluate((el) => ({
			shown: el.clientHeight,
			full: el.scrollHeight,
		}));
		expect(full).toBeGreaterThan(shown);
		await expect(items.last()).not.toBeInViewport();
		await items.last().scrollIntoViewIfNeeded();
		await expect(items.last()).toBeInViewport();

		// The cards are outlined in the accent, which a plain border utility would lose to
		// the stylesheet's own border colour.
		const plain = await list.evaluate((el) => getComputedStyle(el).borderTopColor);
		await expect(items.last()).not.toHaveCSS('border-top-color', plain);
	});

	test('a question in closed technical details is never seen, and is seen once they open', async ({
		sharedPage: page,
		sharedWorkspace,
	}) => {
		await page.setViewportSize({ width: 1280, height: 900 });
		const { token } = sharedWorkspace;
		const { project, task, apiKey } = await seedAskableTask(page, token, 'Ask in details');
		const log = Array.from({ length: 40 }, (_, i) => `Log line ${i}.`).join('\n\n');
		await mcpCreateComment(
			page,
			apiKey,
			project.slug,
			task.id,
			`The research is filed.\n\n## Technical details\n\n${log}\n\n@admin ${BOTTOM} pick a logo.`,
		);
		const unseen = () => isUnseen(page, project.slug, task.id, token, BOTTOM);

		await page.goto(`/projects/${project.slug}/tasks/${task.identifier.toLowerCase()}`);
		await waitForPageLoad(page);
		// The details open by themselves, and their long log keeps the question below the fold.
		const toggle = page.getByTestId('technical-details-toggle');
		await expect(toggle).toHaveAttribute('aria-expanded', 'true', { timeout: 20_000 });
		await toggle.click();
		await expect(toggle).toBeInViewport();
		await page.waitForTimeout(2500);
		expect(await unseen()).toBe(true);

		await toggle.click();
		await expect
			.poll(
				async () => {
					await scrollMainToBottom(page);
					return unseen();
				},
				{ timeout: 20_000, intervals: [1500, 1500, 2000, 2000] },
			)
			.toBe(false);
	});
});
