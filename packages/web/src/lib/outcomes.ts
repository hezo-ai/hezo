import { TaskStatus } from '@hezo/shared';
import type { Task } from '../hooks/use-tasks';
import { type NestedTask, nestTasksForDisplay } from './nest-tasks-for-display';

type OutcomeTask = Pick<
	Task,
	'id' | 'parent_task_id' | 'status' | 'unread_ask_count' | 'updated_at'
>;

/** The statuses of work that has started and not finished. */
export const IN_FLIGHT_STATUSES: readonly TaskStatus[] = [
	TaskStatus.InProgress,
	TaskStatus.Blocked,
];

/** A top-level task and the open sub-tasks under it. */
export interface Outcome<T extends OutcomeTask> {
	root: T;
	children: NestedTask<T>[];
	/** Tasks in the outcome, the top-level one included. */
	open: number;
	blocked: number;
	asks: number;
	lastActivity: string;
}

/**
 * Fold a flat list of open tasks into outcomes, the ones that need a person
 * first: most unseen asks, then most blocked tasks, then most recent activity.
 * An outcome with nothing in flight is left out: that work has not started. A
 * sub-task whose parent is not in the list stands as an outcome of its own.
 */
export function groupIntoOutcomes<T extends OutcomeTask>(tasks: T[]): Outcome<T>[] {
	const outcomes: Outcome<T>[] = [];
	for (const task of nestTasksForDisplay(tasks)) {
		if (task.depth === 0) {
			outcomes.push({
				root: task,
				children: [],
				open: 0,
				blocked: 0,
				asks: 0,
				lastActivity: task.updated_at,
			});
		}
		const outcome = outcomes[outcomes.length - 1];
		if (task.depth > 0) outcome.children.push(task);
		outcome.open += 1;
		if (task.status === TaskStatus.Blocked) outcome.blocked += 1;
		outcome.asks += task.unread_ask_count;
		if (task.updated_at > outcome.lastActivity) outcome.lastActivity = task.updated_at;
	}
	const inFlight = (task: T) => (IN_FLIGHT_STATUSES as readonly string[]).includes(task.status);
	return outcomes
		.filter((o) => inFlight(o.root) || o.children.some(inFlight))
		.sort(
			(a, b) =>
				b.asks - a.asks || b.blocked - a.blocked || b.lastActivity.localeCompare(a.lastActivity),
		);
}
