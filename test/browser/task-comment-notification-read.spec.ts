// Real Chromium (testing decision tree #1 + #4): an ask counts as seen only once
// the line that asks has been on screen. Having the comment's header in view is
// not enough, and neither is a comment below the fold - happy-dom has no layout
// and its stubbed IntersectionObserver reports every mounted row as visible, so
// this precision can only be proven in the browser. The markers, the side list
// and the walk between asks are covered cheaply by
// packages/web/test/task-comment-notification-read.test.tsx.

import { expect, test } from './fixtures';
import { createProjectAndClearPlanning, uniqueName, waitForPageLoad } from './helpers';

type Page = import('@playwright/test').Page;

const TOP = 'TOP-MENTION-MARKER';
const BOTTOM = 'BOTTOM-MENTION-MARKER';

/** Mint an active (admin-minted) API key; returns its one-time raw token. */
async function mintApiKey(page: Page, token: string): Promise<string> {
	const res = await page.request.post('/api/api-keys', {
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
		data: { name: uniqueName('inbox-seed') },
	});
	if (!res.ok()) throw new Error(`mintApiKey failed — ${res.status()} ${await res.text()}`);
	return ((await res.json()) as { data: { key: string } }).data.key;
}

/**
 * Post a comment through the MCP surface as the API key. The key authors as its
 * own identity (not the session user), so an `@admin` mention is NOT excluded by
 * author and reaches the logged-in superuser's inbox — the only HTTP path that
 * seeds a self-mention for the session user.
 */
async function mcpCreateComment(
	page: Page,
	apiKey: string,
	projectSlug: string,
	taskId: string,
	content: string,
): Promise<void> {
	const res = await page.request.post('/mcp', {
		headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
		data: {
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: {
				name: 'create_comment',
				arguments: { project: projectSlug, task_id: taskId, content },
			},
		},
	});
	if (!res.ok()) throw new Error(`mcpCreateComment failed — ${res.status()} ${await res.text()}`);
	const body = (await res.json()) as {
		error?: unknown;
		result?: { isError?: boolean; content?: Array<{ text?: string }> };
	};
	if (body.error) throw new Error(`create_comment JSON-RPC error: ${JSON.stringify(body.error)}`);
	if (body.result?.isError) {
		throw new Error(`create_comment tool error: ${JSON.stringify(body.result.content)}`);
	}
}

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

			const projRes = await createProjectAndClearPlanning(page, '', token, {
				name: uniqueName('Inbox ReadOnView'),
				description: 'Read-on-view spec.',
			});
			const project = ((await projRes.json()) as { data: { id: string; slug: string } }).data;

			const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
			const agentsRes = await page.request.get(`/api/projects/${project.slug}/agents`, { headers });
			const agents = ((await agentsRes.json()) as { data: Array<{ id: string; slug: string }> })
				.data;
			const assigneeId = (agents.find((a) => a.slug === 'captain') ?? agents[0]).id;
			const taskRes = await page.request.post(`/api/projects/${project.slug}/tasks`, {
				headers,
				data: { project_id: project.id, title: 'Read-on-view task', assignee_id: assigneeId },
			});
			const task = ((await taskRes.json()) as { data: { id: string; identifier: string } }).data;

			const apiKey = await mintApiKey(page, token);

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

			// The inbox holds both asks on one card, whose strip is drawn in the same
			// accent as its task number. A plain border utility loses to the stylesheet's own
			// border colour, which only a browser can show.
			await page.goto(`/projects/${project.slug}/inbox`);
			const inboxCard = page.getByTestId('ask-group-card');
			await expect(inboxCard).toHaveCount(1);
			await expect(inboxCard.getByTestId('ask-group-count')).toHaveText('2 asks');
			const accent = await inboxCard
				.getByText(task.identifier, { exact: true })
				.evaluate((el) => getComputedStyle(el).color);
			await expect(inboxCard).toHaveCSS('border-left-color', accent);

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
			await expect(next).toContainText('1 ask');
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
		const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
		const projRes = await createProjectAndClearPlanning(page, '', token, {
			name: uniqueName('Inbox AskList'),
			description: 'Ask list spec.',
		});
		const project = ((await projRes.json()) as { data: { id: string; slug: string } }).data;
		const agentsRes = await page.request.get(`/api/projects/${project.slug}/agents`, { headers });
		const agents = ((await agentsRes.json()) as { data: Array<{ id: string }> }).data;
		const taskRes = await page.request.post(`/api/projects/${project.slug}/tasks`, {
			headers,
			data: { project_id: project.id, title: 'Many asks', assignee_id: agents[0].id },
		});
		const task = ((await taskRes.json()) as { data: { id: string; identifier: string } }).data;
		const apiKey = await mintApiKey(page, token);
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
});
