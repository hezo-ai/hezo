import { wsRoom } from '@hezo/shared';
import type { Db } from '../db/database';
import { broadcastRowChange } from '../lib/broadcast';
import type { WebSocketManager } from './ws';

/**
 * Archive inbox items that have been seen and were seen more than the retention
 * window ago. Mentions are seen when read; approvals are seen when resolved.
 * Returns the number of rows archived across both kinds.
 */
export async function archiveOldInboxItems(db: Db, retentionDays: number): Promise<number> {
	const days = String(retentionDays);

	const mentions = await db.query<{ id: string }>(
		`UPDATE admin_mentions SET archived_at = now()
		 WHERE archived_at IS NULL
		   AND read_at IS NOT NULL
		   AND read_at < now() - ($1 || ' days')::interval
		 RETURNING id`,
		[days],
	);

	const approvals = await db.query<{ id: string }>(
		`UPDATE approvals SET archived_at = now()
		 WHERE archived_at IS NULL
		   AND status <> 'pending'::approval_status
		   AND COALESCE(resolved_at, created_at) < now() - ($1 || ' days')::interval
		 RETURNING id`,
		[days],
	);

	return mentions.rows.length + approvals.rows.length;
}

/**
 * Archive every ask on a task that its reader has not seen. For a task whose
 * questions no longer need an answer. Returns the number archived.
 */
export async function archiveTaskMentions(db: Db, taskId: string): Promise<number> {
	const archived = await db.query<{ id: string }>(
		`UPDATE admin_mentions SET archived_at = now()
		 WHERE task_id = $1 AND read_at IS NULL AND archived_at IS NULL
		 RETURNING id`,
		[taskId],
	);
	return archived.rows.length;
}

/**
 * Put back every ask that left the inbox unseen, when its task is worked on
 * again. Asks that were seen stay where they are. Returns the number restored.
 */
export async function restoreTaskMentions(db: Db, taskId: string): Promise<number> {
	const restored = await db.query<{ id: string }>(
		`UPDATE admin_mentions SET archived_at = NULL
		 WHERE task_id = $1 AND read_at IS NULL AND archived_at IS NOT NULL
		 RETURNING id`,
		[taskId],
	);
	return restored.rows.length;
}

/** Tell open screens that several asks on one task changed at once. */
export function broadcastTaskMentions(
	wsManager: WebSocketManager | undefined,
	teamId: string,
	projectId: string,
	taskId: string,
): void {
	broadcastRowChange(wsManager, wsRoom.team(teamId), 'admin_mentions', 'UPDATE', {
		team_id: teamId,
		task_id: taskId,
		project_id: projectId,
	});
}
