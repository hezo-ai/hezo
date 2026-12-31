import { DEFAULT_TEAM_ID, TaskPriority, TaskStatus, wsRoom } from '@hezo/shared';
import type { Db } from '../db/database';
import { broadcastRowChange } from '../lib/broadcast';
import { withTransaction } from '../lib/sql';
import { allocateTaskIdentifier } from '../lib/task-identifier';
import { logger } from '../logger';
import { postAdminNotice } from './comment-wakeups';
import type { WebSocketManager } from './ws';

const log = logger.child('hq-notice');

/**
 * Open an unassigned HQ task, so no agent is woken to read it, and post the
 * notice on it for the admin. The claim runs in the same transaction, so a
 * restart cannot post the notice twice. Returns the task, or null when the claim
 * found nothing to post.
 */
export async function postOnHqTask(
	db: Db,
	wsManager: WebSocketManager | undefined,
	claim: () => Promise<boolean>,
	task: { title: string; description: string },
	content: { kind: string; text: string } & Record<string, unknown>,
): Promise<void> {
	const hq = await db.query<{ id: string }>(
		`SELECT id FROM projects WHERE team_id = $1 AND is_internal = true`,
		[DEFAULT_TEAM_ID],
	);
	const projectId = hq.rows[0]?.id;
	if (!projectId) {
		log.warn(`No HQ project to post the "${task.title}" notice on`);
		return;
	}
	const row = await withTransaction(db, async () => {
		if (!(await claim())) return null;
		const { number, identifier } = await allocateTaskIdentifier(db, projectId);
		const inserted = await db.query<Record<string, unknown> & { id: string }>(
			`INSERT INTO tasks (team_id, project_id, number, identifier, title, description,
			                    status, priority, labels)
			 VALUES ($1, $2, $3, $4, $5, $6, $7::task_status, $8::task_priority, '[]'::jsonb)
			 RETURNING *`,
			[
				DEFAULT_TEAM_ID,
				projectId,
				number,
				identifier,
				task.title,
				task.description,
				TaskStatus.Backlog,
				TaskPriority.Medium,
			],
		);
		const created = inserted.rows[0];
		await postAdminNotice({ db, teamId: DEFAULT_TEAM_ID, taskId: created.id, content, wsManager });
		return created;
	});
	if (row && wsManager) {
		broadcastRowChange(wsManager, wsRoom.team(DEFAULT_TEAM_ID), 'tasks', 'INSERT', row);
	}
}
