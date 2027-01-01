import type { Db } from '../../../db/database';
import { logger } from '../../../logger';
import { postOnHqTask } from '../../hq-notice';
import type { WebSocketManager } from '../../ws';
import { removePoolMember } from '../pool-db';

const log = logger.child('daytona-v0');

/** The system comment kind listing the v0 containers that hold unpushed commits. */
export const DAYTONA_V0_WORK_COMMENT_KIND = 'daytona_v0_work';

/** Daytona v0 named sandboxes with a bare UUID. No other backend's container id has that shape. */
const V0_CONTAINER_ID = '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$';

/** A branch whose only copy is in a v0 container. `repo` and `branch` are null when unknown. */
interface StrandedBranch {
	container_id: string;
	project: string;
	repo: string | null;
	branch: string | null;
}

/**
 * Drop the containers an instance left on Daytona v0, and tell the admin about
 * the ones holding commits that were never pushed.
 *
 * v2 does not know a v0 sandbox, so the pool would find each one gone and drop
 * its row, and with it the only record that work was left inside. The rows go
 * here instead, in the transaction that posts the notice, which is also what
 * makes it a one-time notice. Once they are gone this is one indexed read that
 * finds nothing.
 */
export async function postDaytonaV0ContainersNotice(
	db: Db,
	wsManager: WebSocketManager | undefined,
): Promise<void> {
	const members = await db.query<{ container_id: string }>(
		`SELECT container_id FROM container_pool_members WHERE container_id ~ $1`,
		[V0_CONTAINER_ID],
	);
	if (members.rows.length === 0) return;
	const ids = members.rows.map((m) => m.container_id);
	const stranded = await db.query<StrandedBranch>(
		`SELECT s.container_id, p.name AS project, s.repo_name AS repo, s.branch
		   FROM container_stranded_work s
		   JOIN container_pool_members m ON m.container_id = s.container_id
		   JOIN projects p ON p.id = m.project_id
		  WHERE s.container_id = ANY($1::text[])
		  ORDER BY p.name, s.container_id, s.repo_name, s.branch`,
		[ids],
	);
	const dropAll = async () => {
		for (const id of ids) await removePoolMember(db, id);
	};
	log.info(
		`${ids.length} container(s) were left on Daytona v0, which this release no longer uses - dropped`,
	);
	if (stranded.rows.length === 0) return dropAll();

	const lines = stranded.rows.map((s) =>
		s.branch
			? `${s.project}: ${s.repo} ${s.branch} (${s.container_id})`
			: `${s.project} (${s.container_id})`,
	);
	await postOnHqTask(
		db,
		wsManager,
		async () => {
			await dropAll();
			return true;
		},
		{
			title: 'Recover unpushed work from Daytona v0',
			description:
				'Hezo now runs containers on Daytona v2, and can no longer reach the ones on Daytona v0. The notice below lists the v0 containers holding commits that were never pushed. Recover them at app.daytona.io before Daytona v0 shuts down and deletes them, then close this task.',
		},
		{
			kind: DAYTONA_V0_WORK_COMMENT_KIND,
			branches: stranded.rows,
			text: `Hezo now runs containers on Daytona v2, and can no longer reach the ones on Daytona v0. These v0 containers hold the only copy of commits that were never pushed. Recover them at app.daytona.io before Daytona v0 shuts down:\n${lines.join('\n')}`,
		},
	);
}
