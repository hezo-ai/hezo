import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDataPreservationHarness, type DataPreservationHarness } from './helpers/migrate';

const TARGET = '089_ask_groups_and_supersede.sql';

/**
 * The migration adds a link from a closed task to the one that replaced it, and
 * an index over the asks nobody has viewed. Existing tasks come through with
 * their status and `updated_at` untouched and no link, and existing asks keep
 * their read state.
 */
describe('089_ask_groups_and_supersede migration', () => {
	let h: DataPreservationHarness;
	const taskIds: string[] = [];
	let before: unknown[];

	const tasks = async () =>
		(
			await h.db.query(
				`SELECT id, identifier, title, status::text AS status, updated_at::text AS updated_at
				   FROM tasks ORDER BY number`,
			)
		).rows;

	beforeAll(async () => {
		h = await createDataPreservationHarness();
		await h.applyUpToExclusive(TARGET);

		const team = await h.db.query<{ id: string }>(
			`INSERT INTO teams (name, slug) VALUES ('team-supersede', 'team-supersede') RETURNING id`,
		);
		const project = await h.db.query<{ id: string }>(
			`INSERT INTO projects (team_id, name, slug, task_prefix)
			 VALUES ($1, 'supersede', 'supersede', 'TSU') RETURNING id`,
			[team.rows[0].id],
		);
		for (const [i, status] of ['in_progress', 'cancelled'].entries()) {
			const task = await h.db.query<{ id: string }>(
				`INSERT INTO tasks (team_id, project_id, number, identifier, title, status)
				 VALUES ($1, $2, $3, $4, $5, $6::task_status) RETURNING id`,
				[team.rows[0].id, project.rows[0].id, i + 1, `TSU-${i + 1}`, `Task ${i + 1}`, status],
			);
			taskIds.push(task.rows[0].id);
		}
		const user = await h.db.query<{ id: string }>(
			`INSERT INTO users (display_name) VALUES ('Admin') RETURNING id`,
		);
		for (const readAt of [null, '2026-01-02T03:04:05Z']) {
			const comment = await h.db.query<{ id: string }>(
				`INSERT INTO task_comments (task_id, content_type, content)
				 VALUES ($1, 'text', '{"text":"@admin which one?"}'::jsonb) RETURNING id`,
				[taskIds[0]],
			);
			await h.db.query(
				`INSERT INTO admin_mentions (team_id, task_id, comment_id, user_id, read_at)
				 VALUES ($1, $2, $3, $4, $5)`,
				[team.rows[0].id, taskIds[0], comment.rows[0].id, user.rows[0].id, readAt],
			);
		}
		before = await tasks();
		await h.applyTarget(TARGET);
	});
	afterAll(() => h.close());

	it('leaves every task as it was, with no replacement', async () => {
		expect(await tasks()).toEqual(before);
		const linked = await h.db.query(`SELECT 1 FROM tasks WHERE superseded_by_task_id IS NOT NULL`);
		expect(linked.rows).toHaveLength(0);
	});

	it('keeps which asks have been viewed', async () => {
		const asks = await h.db.query<{ read: boolean }>(
			`SELECT read_at IS NOT NULL AS read FROM admin_mentions ORDER BY read_at NULLS FIRST`,
		);
		expect(asks.rows).toEqual([{ read: false }, { read: true }]);
	});

	it('refuses a task that replaces itself, and drops the link with its target', async () => {
		const [source, target] = taskIds;
		const link = (to: string) =>
			h.db.query(`UPDATE tasks SET superseded_by_task_id = $2 WHERE id = $1`, [source, to]);
		await expect(link(source)).rejects.toThrow(/tasks_not_superseded_by_itself/);

		await link(target);
		await h.db.query(`DELETE FROM tasks WHERE id = $1`, [target]);
		const row = await h.db.query<{ superseded_by_task_id: string | null }>(
			`SELECT superseded_by_task_id FROM tasks WHERE id = $1`,
			[source],
		);
		expect(row.rows).toEqual([{ superseded_by_task_id: null }]);
	});
});
