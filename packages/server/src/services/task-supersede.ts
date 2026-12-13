import { type AuditActorType, TaskStatus, TERMINAL_TASK_STATUSES, wsRoom } from '@hezo/shared';
import type { Db } from '../db/database';
import type { DomainEventBus } from '../events/bus';
import { broadcastRowChange } from '../lib/broadcast';
import { reconcileBlockedStatus, wakeIfReady, wouldCreateCycle } from '../lib/dependencies';
import { assertChildrenAllClosed } from '../lib/task-relationships';
import { logger } from '../logger';
import { archiveTaskMentions } from './inbox-archive';
import type { TerminateRunDeps } from './run-termination';
import {
	emitTaskUpdateEvents,
	insertSystemComment,
	type TaskUpdateMutationRow,
	taskUpdateMutationSql,
} from './task-events';
import { isClosedStatus, runTaskStatusEffects, type TaskActor } from './task-status-effects';

const log = logger.child('supersede');

export class SupersedeError extends Error {
	constructor(
		readonly code: 'NOT_FOUND' | 'INVALID_REQUEST',
		message: string,
	) {
		super(message);
	}
}

interface TaskEnd {
	id: string;
	identifier: string;
	status: string;
	project_id: string;
	project_slug: string;
}

/** A task that waited on the superseded one. */
interface WaitingTask {
	id: string;
	identifier: string;
}

async function lockEnds(db: Db, teamId: string, ids: string[]): Promise<Map<string, TaskEnd>> {
	// Locked in one order whichever way round the two are named, so a pair of
	// opposite requests queues instead of deadlocking.
	const r = await db.query<TaskEnd>(
		`SELECT t.id, t.identifier, t.status::text AS status, t.project_id, p.slug AS project_slug
		   FROM tasks t JOIN projects p ON p.id = t.project_id
		  WHERE t.id = ANY($1::uuid[]) AND t.team_id = $2
		  ORDER BY t.id
		    FOR UPDATE OF t`,
		[ids, teamId],
	);
	return new Map(r.rows.map((row) => [row.id, row]));
}

/** Every task nested under `taskId`, at any depth. */
async function tasksUnder(db: Db, taskId: string): Promise<Set<string>> {
	const r = await db.query<{ id: string }>(
		`WITH RECURSIVE below AS (
		   SELECT id FROM tasks WHERE parent_task_id = $1
		   UNION
		   SELECT t.id FROM tasks t JOIN below b ON t.parent_task_id = b.id
		 )
		 SELECT id FROM below`,
		[taskId],
	);
	return new Set(r.rows.map((row) => row.id));
}

/**
 * Point every open task that waits on `fromId` at `toId` instead. Cancelling
 * `fromId` would otherwise release them before the work that replaces it is
 * done. A task `toId` cannot finish before - it waits on that task itself, or
 * that task is nested under it - is let go rather than deadlocked, and returned
 * apart.
 */
async function moveWaitingTasks(
	db: Db,
	fromId: string,
	toId: string,
): Promise<{ moved: WaitingTask[]; released: WaitingTask[] }> {
	const waiting = await db.query<WaitingTask>(
		`DELETE FROM task_dependencies d
		  USING tasks t
		  WHERE d.blocked_by_task_id = $1 AND t.id = d.task_id AND t.status <> ALL($2::task_status[])
		 RETURNING t.id, t.identifier`,
		[fromId, TERMINAL_TASK_STATUSES],
	);
	const moved: WaitingTask[] = [];
	const released: WaitingTask[] = [];
	if (waiting.rows.length === 0) return { moved, released };
	const nested = await tasksUnder(db, toId);
	// One at a time: each new edge can be what makes the next one a loop.
	for (const task of waiting.rows) {
		if (nested.has(task.id) || (await wouldCreateCycle(db, task.id, toId))) {
			released.push(task);
			continue;
		}
		await db.query(
			`INSERT INTO task_dependencies (task_id, blocked_by_task_id) VALUES ($1, $2)
			 ON CONFLICT DO NOTHING`,
			[task.id, toId],
		);
		moved.push(task);
	}
	return { moved, released };
}

/** The English the comment carries for a reader with no renderer of its own. */
function supersededText(by: string, moved: string[], released: string[]): string {
	return [
		`Superseded by ${by}. Continue the work there.`,
		moved.length > 0 && `Now waiting on ${by} instead: ${moved.join(', ')}.`,
		released.length > 0 &&
			`No longer waiting, because ${by} cannot finish first: ${released.join(', ')}.`,
	]
		.filter(Boolean)
		.join(' ');
}

/**
 * Close a task in favour of another open one in the same project. The
 * superseded task is cancelled, keeps its thread, and points at its
 * replacement; whatever waited on it waits on the replacement, and asks nobody
 * has seen yet leave the inbox with it.
 */
export async function supersedeTask(
	deps: TerminateRunDeps & {
		dataDir: string | null | undefined;
		events: DomainEventBus | undefined;
	},
	request: {
		teamId: string;
		taskId: string;
		replacementId: string;
		actor: TaskActor & { type: AuditActorType };
	},
): Promise<TaskUpdateMutationRow['after']> {
	const { db, wsManager, events } = deps;
	const { teamId, taskId, replacementId, actor } = request;
	if (taskId === replacementId) {
		throw new SupersedeError('INVALID_REQUEST', 'A task cannot supersede itself');
	}

	const { task, replacement, before, after, waits, archived } = await db.transaction(async () => {
		const ends = await lockEnds(db, teamId, [taskId, replacementId]);
		const task = ends.get(taskId);
		const replacement = ends.get(replacementId);
		if (!task) throw new SupersedeError('NOT_FOUND', 'Task not found');
		if (!replacement || replacement.project_id !== task.project_id) {
			throw new SupersedeError('NOT_FOUND', 'The replacement is not a task in this project');
		}
		if (isClosedStatus(task.status)) {
			throw new SupersedeError('INVALID_REQUEST', `${task.identifier} is already ${task.status}`);
		}
		if (isClosedStatus(replacement.status)) {
			throw new SupersedeError(
				'INVALID_REQUEST',
				`${replacement.identifier} is ${replacement.status}. Pick an open task to continue the work.`,
			);
		}
		const children = await assertChildrenAllClosed(db, teamId, taskId, 'supersede this task');
		if (!children.ok) throw new SupersedeError('INVALID_REQUEST', children.message);

		const waits = await moveWaitingTasks(db, taskId, replacementId);
		const updated = await db.query<TaskUpdateMutationRow>(
			taskUpdateMutationSql(['status = $1::task_status', 'superseded_by_task_id = $2'], 3),
			[TaskStatus.Cancelled, replacementId, taskId],
		);
		return {
			task,
			replacement,
			...updated.rows[0],
			waits,
			archived: await archiveTaskMentions(db, taskId),
		};
	});

	const moved = waits.moved.map((t) => t.identifier);
	const released = waits.released.map((t) => t.identifier);
	const author = { actorMemberId: actor.memberId, actorApiKeyId: actor.apiKeyId };
	const broadcast = { wsManager, teamId };
	try {
		await insertSystemComment(
			db,
			{
				...author,
				taskId,
				content: {
					kind: 'superseded_by',
					task_identifier: replacement.identifier,
					project_slug: replacement.project_slug,
					moved,
					released,
					text: supersededText(replacement.identifier, moved, released),
				},
			},
			broadcast,
		);
		await insertSystemComment(
			db,
			{
				...author,
				taskId: replacementId,
				content: {
					kind: 'supersedes',
					task_identifier: task.identifier,
					project_slug: task.project_slug,
					text: `Supersedes ${task.identifier}.`,
				},
			},
			broadcast,
		);
	} catch (e) {
		log.error('Failed to record a supersede on its threads:', e);
	}

	await runTaskStatusEffects(deps, {
		teamId,
		taskId,
		from: before.status,
		to: after.status,
		actor,
	});
	// The tasks that moved still wait, on the replacement. The ones let go may not.
	for (const { id } of waits.released) {
		try {
			await reconcileBlockedStatus(db, teamId, id, actor.memberId, wsManager);
			await wakeIfReady(db, id);
		} catch (e) {
			log.error('Failed to release a task from a superseded blocker:', e);
		}
	}

	try {
		await emitTaskUpdateEvents(
			db,
			events,
			{
				teamId,
				projectId: task.project_id,
				actorType: actor.type,
				actorMemberId: actor.memberId,
				actorApiKeyId: actor.apiKeyId,
				taskId,
			},
			before,
			after,
		);
	} catch (e) {
		log.error('Failed to emit task update events:', e);
	}

	const room = wsRoom.team(teamId);
	broadcastRowChange(wsManager, room, 'tasks', 'UPDATE', after);
	if (archived > 0) {
		broadcastRowChange(wsManager, room, 'admin_mentions', 'UPDATE', {
			team_id: teamId,
			task_id: taskId,
			project_id: task.project_id,
		});
	}
	return after;
}
