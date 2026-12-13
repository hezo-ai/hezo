import {
	duplicateTitleKey,
	type LintableTask,
	lintTask,
	TERMINAL_TASK_STATUSES,
	titleTaskReferences,
} from '@hezo/shared';
import type { Db } from '../db/database';

/** Open siblings compared by title. Past this the oldest go unchecked, which costs only advice. */
const DUPLICATE_SCAN_LIMIT = 500;

/** How a standing task's `rules` state its schedule. Its rounds share a title by design. */
const STANDING_RULES_RE = String.raw`\m(standing|repeats?|recurring|daily|weekly|monthly|every)\M`;

interface WrittenTask {
	id: string;
	project_id: string;
	parent_task_id: string | null;
}

/**
 * A sub-task that waits on a task above it. The parent cannot be done while the
 * sub-task is open, and the sub-task does not start until the parent is, so
 * neither ever moves. The other way round, a parent waiting on its sub-task, is
 * ordinary.
 */
export async function ancestorBlockerWarning(db: Db, taskId: string): Promise<string | null> {
	const r = await db.query<{ identifier: string }>(
		`WITH RECURSIVE above AS (
		   SELECT parent_task_id AS id FROM tasks WHERE id = $1
		   UNION
		   SELECT t.parent_task_id FROM tasks t JOIN above a ON a.id = t.id
		 )
		 SELECT b.identifier
		   FROM above a
		   JOIN task_dependencies d ON d.blocked_by_task_id = a.id AND d.task_id = $1
		   JOIN tasks b ON b.id = a.id
		  WHERE b.status <> ALL($2::task_status[])
		  LIMIT 1`,
		[taskId, TERMINAL_TASK_STATUSES],
	);
	const blocker = r.rows[0]?.identifier;
	if (!blocker) return null;
	return (
		`This task waits on ${blocker}, which it sits under. ${blocker} cannot be done while this ` +
		'task is open, so neither will ever start. Remove the blocker with remove_task_blocker, or ' +
		'move this task out from under it.'
	);
}

async function titleReferenceWarning(
	db: Db,
	task: WrittenTask,
	title: string,
): Promise<string | null> {
	const named = titleTaskReferences(title);
	if (named.length === 0) return null;
	const r = await db.query<{ identifier: string }>(
		`SELECT identifier FROM tasks
		  WHERE team_id = (SELECT team_id FROM tasks WHERE id = $1) AND identifier = ANY($2::text[])
		  ORDER BY identifier`,
		[task.id, named],
	);
	if (r.rows.length === 0) return null;
	const found = r.rows.map((row) => row.identifier).join(', ');
	return `The title names ${found}. Say what the work is, and link ${found} from the description.`;
}

async function duplicateTitleWarning(
	db: Db,
	task: WrittenTask,
	title: string,
): Promise<string | null> {
	const key = duplicateTitleKey(title);
	if (!key) return null;
	const siblings = await db.query<{ identifier: string; title: string }>(
		`SELECT t.identifier, t.title
		   FROM tasks t
		   LEFT JOIN tasks p ON p.id = t.parent_task_id
		  WHERE t.project_id = $1
		    AND t.parent_task_id IS NOT DISTINCT FROM $2::uuid
		    AND t.id <> $3
		    AND t.status <> ALL($4::task_status[])
		    AND COALESCE(p.rules, '') !~* $5
		  ORDER BY t.updated_at DESC
		  LIMIT ${DUPLICATE_SCAN_LIMIT}`,
		[task.project_id, task.parent_task_id, task.id, TERMINAL_TASK_STATUSES, STANDING_RULES_RE],
	);
	const twin = siblings.rows.find((row) => duplicateTitleKey(row.title) === key);
	if (!twin) return null;
	return (
		`${twin.identifier} is open with the same title. If it is the same work, continue it there ` +
		'and cancel this one; if not, make the titles tell them apart.'
	);
}

/**
 * Advice on a task an agent just wrote: how it reads, and whether it repeats or
 * deadlocks work already on the board. `written` carries only the fields the
 * call set. Never a reason to refuse the write.
 */
export async function taskQualityWarnings(
	db: Db,
	task: WrittenTask,
	written: LintableTask & { placed: boolean },
): Promise<string[]> {
	const { title, placed } = written;
	const fromBoard = await Promise.all([
		title === undefined ? null : titleReferenceWarning(db, task, title),
		title === undefined ? null : duplicateTitleWarning(db, task, title),
		placed ? ancestorBlockerWarning(db, task.id) : null,
	]);
	return [...lintTask(written), ...fromBoard.filter((w): w is string => w !== null)];
}
