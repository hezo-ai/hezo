import {
	ApprovalStatus,
	ApprovalType,
	AuthType,
	type ProjectDashboardApproval,
	type ProjectNeedsYou,
	wsRoom,
} from '@hezo/shared';
import { Hono } from 'hono';
import { agentDisplayNameSql } from '../lib/agent-identity';
import { broadcastChange } from '../lib/broadcast';
import { parseCursorPagination } from '../lib/pagination';
import { resolveTaskId } from '../lib/resolve';
import { err, ok } from '../lib/response';
import type { Env } from '../lib/types';
import { countUnreadAsks, listAskGroups, listTaskAsks } from '../services/ask-groups';

export const inboxRoutes = new Hono<Env>();

/**
 * The inbox's ask cards: one per task, the one asked about last first. Approvals are their own
 * feed and their own cards.
 */
inboxRoutes.get('/projects/:projectId/inbox/ask-groups', async (c) => {
	const auth = c.get('auth');
	if (auth.type !== AuthType.Admin) {
		return err(c, 'FORBIDDEN', 'Only the admin have an inbox', 403);
	}
	const { limit, cursor, invalidCursor } = parseCursorPagination(c);
	if (invalidCursor) return err(c, 'INVALID_REQUEST', 'Malformed cursor', 400);
	const page = await listAskGroups({
		db: c.get('db'),
		teamId: c.get('teamId') as string,
		userId: auth.userId,
		masterKeyManager: c.get('masterKeyManager'),
		archived: c.req.query('archived') === 'true',
		limit,
		cursor,
	});
	return c.json(page);
});

/** One task's unread asks for the viewing admin, oldest first: what the thread marks. */
inboxRoutes.get('/projects/:projectId/tasks/:taskId/asks', async (c) => {
	const teamId = c.get('teamId') as string;
	const auth = c.get('auth');
	if (auth.type !== AuthType.Admin) {
		return err(c, 'FORBIDDEN', 'Only the admin have an inbox', 403);
	}
	const { limit, cursor, invalidCursor } = parseCursorPagination(c);
	if (invalidCursor) return err(c, 'INVALID_REQUEST', 'Malformed cursor', 400);
	const db = c.get('db');
	const taskId = await resolveTaskId(db, teamId, c.req.param('taskId'));
	if (!taskId) return err(c, 'NOT_FOUND', 'Task not found', 404);
	const page = await listTaskAsks({
		db,
		teamId,
		userId: auth.userId,
		taskId,
		masterKeyManager: c.get('masterKeyManager'),
		limit,
		cursor,
	});
	return c.json(page);
});

/** The badge: the number of unread cards the inbox shows, not the asks inside them. */
inboxRoutes.get('/projects/:projectId/inbox/count', async (c) => {
	const teamId = c.get('teamId') as string;
	const auth = c.get('auth');
	if (auth.type !== AuthType.Admin) {
		return err(c, 'FORBIDDEN', 'Only the admin have an inbox', 403);
	}

	const db = c.get('db');
	const result = await db.query<{ unread: number }>(
		`SELECT (
		          (SELECT count(DISTINCT task_id) FROM admin_mentions
		           WHERE team_id = $1 AND user_id = $2
		             AND read_at IS NULL AND archived_at IS NULL)
		        + (SELECT count(*) FROM approvals
		           WHERE team_id = $1 AND status = $3::approval_status
		             AND archived_at IS NULL)
		        )::int AS unread`,
		[teamId, auth.userId, ApprovalStatus.Pending],
	);

	return ok(c, { unread: result.rows[0]?.unread ?? 0 });
});

inboxRoutes.post('/projects/:projectId/inbox/mentions/:mentionId/read', async (c) => {
	const teamId = c.get('teamId') as string;
	const auth = c.get('auth');
	if (auth.type !== AuthType.Admin) {
		return err(c, 'FORBIDDEN', 'Only the admin have an inbox', 403);
	}

	const mentionId = c.req.param('mentionId');
	const db = c.get('db');

	const updated = await db.query<{ id: string; team_id: string; read_at: string }>(
		`UPDATE admin_mentions
		 SET read_at = COALESCE(read_at, now())
		 WHERE id = $1 AND team_id = $2 AND user_id = $3
		 RETURNING id, team_id, read_at`,
		[mentionId, teamId, auth.userId],
	);

	if (updated.rows.length === 0) {
		return err(c, 'NOT_FOUND', 'Mention not found', 404);
	}

	broadcastChange(c, wsRoom.team(teamId), 'admin_mentions', 'UPDATE', {
		id: updated.rows[0].id,
		team_id: teamId,
		user_id: auth.userId,
		read_at: updated.rows[0].read_at,
	});

	return ok(c, { id: updated.rows[0].id, read_at: updated.rows[0].read_at });
});

inboxRoutes.post('/projects/:projectId/inbox/mentions/read-all', async (c) => {
	const teamId = c.get('teamId') as string;
	const auth = c.get('auth');
	if (auth.type !== AuthType.Admin) {
		return err(c, 'FORBIDDEN', 'Only the admin have an inbox', 403);
	}

	const db = c.get('db');
	const updated = await db.query<{ id: string }>(
		`UPDATE admin_mentions
		 SET read_at = now()
		 WHERE team_id = $1 AND user_id = $2 AND read_at IS NULL
		 RETURNING id`,
		[teamId, auth.userId],
	);

	broadcastChange(c, wsRoom.team(teamId), 'admin_mentions', 'UPDATE', {
		team_id: teamId,
		user_id: auth.userId,
		bulk: true,
	});

	return ok(c, { marked_read: updated.rows.length });
});

/** Rows of each kind the dashboard can draw before it defers to the inbox. */
const NEEDS_YOU_LIMIT = 6;

/** A pending approval that belongs to the project, or to the whole team. */
const PROJECT_APPROVAL_WHERE = `a.team_id = $1
	AND a.status = $2::approval_status
	AND a.archived_at IS NULL
	AND (
	  (a.payload->>'project_id')::uuid = $3
	  OR pi.project_id = $3
	  OR (a.payload->>'project_id' IS NULL AND a.payload->>'task_id' IS NULL)
	  OR a.type = $4::approval_type
	)`;

/**
 * What waits on the admin in this project, for the dashboard: tasks with unread
 * asks, pending approvals, and the true counts behind both capped lists.
 *
 * This is exactly the project inbox's *unread* set - the dashboard's "Open inbox"
 * link has to land on the very cards it just listed, and viewing an ask drops it
 * from here while the inbox keeps it under Read. A surface the inbox cannot
 * render must not be listed or counted here. `inbox-parity.test.ts` holds the two
 * together.
 */
inboxRoutes.get('/projects/:projectId/inbox/needs-you', async (c) => {
	const teamId = c.get('teamId') as string;
	const projectId = c.get('projectId') as string;
	const auth = c.get('auth');
	if (auth.type !== AuthType.Admin) {
		const nothing: ProjectNeedsYou = {
			ask_groups: [],
			approvals: [],
			card_count: 0,
			task_count: 0,
			ask_count: 0,
		};
		return ok(c, nothing);
	}

	const db = c.get('db');
	const scope = { db, teamId, projectId, userId: auth.userId };
	const approvalParams = [teamId, ApprovalStatus.Pending, projectId, ApprovalType.Hire];

	const [askGroups, asks, approvals, approvalCount] = await Promise.all([
		listAskGroups({
			...scope,
			masterKeyManager: c.get('masterKeyManager'),
			unreadOnly: true,
			limit: NEEDS_YOU_LIMIT,
			cursor: null,
		}),
		countUnreadAsks(scope),
		db.query<ProjectDashboardApproval>(
			`SELECT a.id, a.type, a.created_at,
			        ${agentDisplayNameSql('ma', 'm')} AS requested_by_name,
			        pi.identifier AS payload_task_identifier,
			        a.payload->>'type' AS payload_kind,
			        prc.public_id AS payload_run_comment_public_id
			 FROM approvals a
			 LEFT JOIN members m ON m.id = a.requested_by_member_id
			 LEFT JOIN member_agents ma ON ma.id = a.requested_by_member_id
			 LEFT JOIN tasks pi ON pi.id = (a.payload->>'task_id')::uuid
			 -- The run's entry in the task thread, so a failure notice can link to
			 -- the run rather than the top of the task. Same join the approvals
			 -- route carries; the two queries state the same fact.
			 LEFT JOIN task_comments prc ON prc.task_id = pi.id
			   AND prc.content_type = 'run'
			   AND prc.content->>'run_id' = a.payload->>'run_id'
			 WHERE ${PROJECT_APPROVAL_WHERE}
			 ORDER BY a.created_at DESC
			 LIMIT $5`,
			[...approvalParams, NEEDS_YOU_LIMIT],
		),
		db.query<{ count: number }>(
			`SELECT count(*)::int AS count
			 FROM approvals a
			 LEFT JOIN tasks pi ON pi.id = (a.payload->>'task_id')::uuid
			 WHERE ${PROJECT_APPROVAL_WHERE}`,
			approvalParams,
		),
	]);

	const body: ProjectNeedsYou = {
		ask_groups: askGroups.data,
		approvals: approvals.rows,
		card_count: asks.task_count + (approvalCount.rows[0]?.count ?? 0),
		...asks,
	};
	return ok(c, body);
});
