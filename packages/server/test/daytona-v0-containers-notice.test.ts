import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/database';
import {
	DAYTONA_V0_WORK_COMMENT_KIND,
	postDaytonaV0ContainersNotice,
} from '../src/services/sandbox/daytona/v0-containers-notice';
import { safeClose } from './helpers';
import { createTestApp } from './helpers/app';

let db: Db;
let projectId: string;
let projectName: string;

const V0_A = '0f8fad5b-d9cb-469f-a165-70867728950e';
const V0_B = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
/** A Docker id and a Daytona v2 one. Neither is v0's to drop. */
const KEPT = ['3f4e8d1c2b7a'.padEnd(64, '0'), 'sb_01JGXK7M2Q'];

beforeAll(async () => {
	({ db } = await createTestApp());
	const project = await db.query<{ id: string; name: string }>(
		'SELECT id, name FROM projects ORDER BY created_at LIMIT 1',
	);
	projectId = project.rows[0].id;
	projectName = project.rows[0].name;
});

afterEach(async () => {
	await db.query('DELETE FROM container_pool_members');
	await db.query('DELETE FROM container_stranded_work');
	await db.query(`DELETE FROM task_comments WHERE content->>'kind' = $1`, [
		DAYTONA_V0_WORK_COMMENT_KIND,
	]);
});

afterAll(async () => {
	await safeClose(db);
});

async function seed(ids: string[]) {
	for (const id of ids) {
		await db.query(
			`INSERT INTO container_pool_members (project_id, container_id, state)
			 VALUES ($1, $2, 'suspended')`,
			[projectId, id],
		);
	}
}

const pooled = async () =>
	(
		await db.query<{ container_id: string }>(
			'SELECT container_id FROM container_pool_members ORDER BY container_id',
		)
	).rows.map((r) => r.container_id);

const notices = async () =>
	(
		await db.query<{ content: Record<string, unknown>; assignee_id: string | null }>(
			`SELECT tc.content, t.assignee_id FROM task_comments tc JOIN tasks t ON t.id = tc.task_id
			  WHERE tc.content->>'kind' = $1`,
			[DAYTONA_V0_WORK_COMMENT_KIND],
		)
	).rows;

describe('postDaytonaV0ContainersNotice', () => {
	it('lists every unpushed branch left on v0, once, and drops those containers', async () => {
		await seed([V0_A, V0_B, ...KEPT]);
		await db.query(
			`INSERT INTO container_stranded_work (container_id, repo_name, branch)
			 VALUES ($1, 'api', 'hezo/T-1'), ($2, NULL, NULL)`,
			[V0_A, V0_B],
		);

		await postDaytonaV0ContainersNotice(db, undefined);
		// A second boot finds nothing left on v0 and says nothing.
		await postDaytonaV0ContainersNotice(db, undefined);

		const rows = await notices();
		expect(rows).toHaveLength(1);
		// Unassigned, so no agent is woken to read it.
		expect(rows[0].assignee_id).toBeNull();
		expect(rows[0].content.branches).toEqual(
			expect.arrayContaining([
				{ container_id: V0_A, project: projectName, repo: 'api', branch: 'hezo/T-1' },
				{ container_id: V0_B, project: projectName, repo: null, branch: null },
			]),
		);
		expect(rows[0].content.text).toContain(`${projectName}: api hezo/T-1 (${V0_A})`);
		expect(rows[0].content.text).toContain(`${projectName} (${V0_B})`);
		expect(await pooled()).toEqual([...KEPT].sort());
	});

	it('drops v0 containers holding nothing without posting anything', async () => {
		await seed([V0_A, ...KEPT]);
		await postDaytonaV0ContainersNotice(db, undefined);
		expect(await notices()).toEqual([]);
		expect(await pooled()).toEqual([...KEPT].sort());
	});

	it('leaves an instance with no v0 container alone, stranded work included', async () => {
		await seed(KEPT);
		await db.query(
			`INSERT INTO container_stranded_work (container_id, repo_name, branch)
			 VALUES ($1, 'api', 'hezo/T-2')`,
			[KEPT[0]],
		);
		await postDaytonaV0ContainersNotice(db, undefined);
		expect(await notices()).toEqual([]);
		const kept = await db.query('SELECT 1 FROM container_stranded_work');
		expect(kept.rows).toHaveLength(1);
	});
});
