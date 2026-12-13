import { TaskStatus, TERMINAL_TASK_STATUSES } from '@hezo/shared';
import { trackBackground } from '../lib/background';
import { logger } from '../logger';
import {
	cancelCoachWorkForTask,
	type TerminateRunDeps,
	terminateRunsForTask,
} from './run-termination';
import { triggerStatusAutomations } from './task-automation';

const log = logger.child('task-status');

export interface TaskActor {
	memberId: string | null;
	apiKeyId: string | null;
}

/** Whether a status ends a task's work. */
export function isClosedStatus(status: string): boolean {
	return (TERMINAL_TASK_STATUSES as readonly string[]).includes(status);
}

/**
 * Everything that follows a person changing a task's status: the thread entry
 * and the wakeups it causes, then the runs the new status makes pointless. Call
 * it once the change is committed. A failure here is logged and never undoes the
 * change.
 */
export async function runTaskStatusEffects(
	deps: TerminateRunDeps & { dataDir: string | null | undefined },
	change: { teamId: string; taskId: string; from: string; to: string; actor: TaskActor },
): Promise<void> {
	const { db, wsManager, dataDir } = deps;
	const { teamId, taskId, from, to, actor } = change;
	if (from === to) return;

	try {
		await triggerStatusAutomations(
			db,
			teamId,
			taskId,
			from,
			to,
			actor.memberId,
			actor.apiKeyId,
			wsManager,
			dataDir,
			// A person's change has no run behind it, so the wakeups it causes carry none.
			null,
		);
	} catch (e) {
		log.error('Failed to trigger status automations:', e);
	}

	if (to === TaskStatus.Cancelled) {
		trackBackground(
			terminateRunsForTask(deps, taskId, `Task ${to}`, actor.memberId).catch((e) =>
				log.error('Failed to terminate runs on task cancel:', e),
			),
		);
	}

	// Re-opening a closed task makes any pending Coach review moot: retire its
	// queued wakeups and terminate any Coach run.
	if (isClosedStatus(from) && !isClosedStatus(to)) {
		trackBackground(
			cancelCoachWorkForTask(deps, teamId, taskId, actor.memberId).catch((e) =>
				log.error('Failed to cancel Coach work on task re-open:', e),
			),
		);
	}
}
