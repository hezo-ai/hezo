import { Link } from '@tanstack/react-router';
import { type TaskDependency, useTaskBlockers } from '../../hooks/use-tasks';
import { useI18n } from '../../lib/i18n';
import { TaskRunDot } from '../task-run-dot';
import { TaskStatusBadge } from '../task-status-badge';
import { RemoveDependencyButton } from './remove-dependency-button';

interface DependenciesSectionProps {
	projectId: string;
	/** Route-param slug of the task, which keys its dependency query. */
	taskId: string;
	/** The task's UUID, which keys its sub-task query. */
	taskUuid: string;
	/** Whether the sub-task card above is open. */
	subTasksOpen: boolean;
	onShowSubTasks: () => void;
}

/**
 * "Blocked by" - every task this one is waiting on. The header counts all of
 * them; the rows are only the blockers that are not sub-tasks, because the
 * sub-task card already tags its blocking rows. Those are summed up in one line,
 * with a button to open the card when it is collapsed. Hidden when the task has
 * no dependencies; the route file unconditionally renders this component and
 * lets it decide.
 */
export function DependenciesSection({
	projectId,
	taskId,
	taskUuid,
	subTasksOpen,
	onShowSubTasks,
}: DependenciesSectionProps) {
	const blockers = useTaskBlockers(projectId, taskId, taskUuid);
	const { t, plural } = useI18n();

	if (!blockers || blockers.total === 0) return null;

	return (
		<div className="mb-5" data-testid="blocked-by-section">
			<h3 className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-text-2 mb-2">
				{t('tasks.blockedBy.title')}
				<span
					className="bg-surface-2 px-[7px] py-px rounded-full text-[11px] normal-case tracking-normal"
					data-testid="blocked-by-count"
				>
					{blockers.total}
				</span>
			</h3>
			<div className="flex flex-col gap-1">
				{blockers.others.map((d: TaskDependency) => (
					<div key={d.id} className="flex items-center gap-2">
						<Link
							to="/projects/$projectId/tasks/$taskId"
							params={{
								projectId: d.blocked_by_project_slug,
								taskId: d.blocked_by_identifier.toLowerCase(),
							}}
							className="flex items-center gap-2 text-[13px] hover:bg-surface-2 rounded px-2 py-1 flex-1 min-w-0"
							data-testid="blocked-by-item"
						>
							<TaskStatusBadge status={d.blocked_by_status} className="shrink-0" />
							<TaskRunDot
								hasActiveRun={d.blocked_by_has_active_run}
								queuedWakeup={d.blocked_by_queued_wakeup}
							/>
							<span className="font-mono text-xs text-text-2 shrink-0 whitespace-nowrap">
								{d.blocked_by_identifier}
							</span>
							<span className="truncate min-w-0">{d.blocked_by_title}</span>
						</Link>
						<RemoveDependencyButton projectId={projectId} taskId={taskId} dependency={d} />
					</div>
				))}
				{blockers.subTasks.size > 0 && (
					<div
						className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1 text-[13px] text-text-2"
						data-testid="blocked-by-sub-tasks"
					>
						<span>{plural('tasks.blockedBy.subTasks', blockers.subTasks.size)}</span>
						{!subTasksOpen && (
							<button
								type="button"
								onClick={onShowSubTasks}
								className="text-text-3 hover:text-text-1 underline underline-offset-2 cursor-pointer"
								data-testid="blocked-by-show-sub-tasks"
							>
								{t('tasks.blockedBy.showSubTasks')}
							</button>
						)}
					</div>
				)}
			</div>
		</div>
	);
}
