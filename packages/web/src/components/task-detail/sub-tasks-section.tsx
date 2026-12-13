import { Link } from '@tanstack/react-router';
import { Ban, ChevronDown, Plus } from 'lucide-react';
import { useState } from 'react';
import { useSubTasks, useTaskBlockers } from '../../hooks/use-tasks';
import { DEFAULT_SUBTASK_PAGE_SIZE, useTeam } from '../../hooks/use-teams';
import { useI18n } from '../../lib/i18n';
import { CreateTaskDialog } from '../create-task-dialog';
import { TaskRunDot } from '../task-run-dot';
import { TaskStatusBadge } from '../task-status-badge';
import { RemoveDependencyButton } from './remove-dependency-button';

interface SubTasksSectionProps {
	projectId: string;
	/** The parent's UUID. */
	parentTaskId: string;
	/** The parent's route-param slug, which keys its dependency query. */
	parentTaskSlug: string;
	/** Parent's display identifier (e.g. "OPS-12"), shown in the create dialog title. */
	parentIdentifier: string;
	taskProjectSlug: string;
	/** Whether the card is open: the task's saved state (see `useTaskSections`). */
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

/**
 * Collapsible "Sub-tasks" card: a list of direct children with status
 * badges plus an "Add" button that opens the tailored create-task dialog
 * (parent fixed, assignee required). Paginated client-side by the team's
 * `subtask_page_size` setting so very busy parents don't blow up the layout.
 * Whether it is open is saved on the task, so it is controlled by the caller.
 * A sub-task that blocks the parent carries a "Blocking" tag and its own remove
 * button here, and is left out of the "Blocked by" list below, so no task is
 * drawn twice.
 */
export function SubTasksSection({
	projectId,
	parentTaskId,
	parentTaskSlug,
	parentIdentifier,
	taskProjectSlug,
	open: subTasksOpen,
	onOpenChange,
}: SubTasksSectionProps) {
	const { data: team } = useTeam(projectId);
	const subTaskPageSize = Math.max(
		1,
		team?.settings?.subtask_page_size ?? DEFAULT_SUBTASK_PAGE_SIZE,
	);
	const { data: subTasks } = useSubTasks(projectId, parentTaskId);
	const blockers = useTaskBlockers(projectId, parentTaskSlug, parentTaskId);
	const { t, plural } = useI18n();
	const [createOpen, setCreateOpen] = useState(false);
	const [subTasksShownState, setSubTasksShownState] = useState<{
		taskId: string;
		count: number;
	} | null>(null);
	const subTasksShown =
		subTasksShownState && subTasksShownState.taskId === parentTaskId
			? subTasksShownState.count
			: subTaskPageSize;
	const hiddenBlocking =
		subTasks?.data.slice(subTasksShown).filter((s) => blockers?.subTasks.has(s.id)).length ?? 0;

	return (
		<div
			className="mb-5 rounded-md border border-border overflow-hidden"
			data-testid="sub-tasks-card"
		>
			<div className="flex items-center px-3 py-2 bg-surface-3">
				<button
					type="button"
					onClick={() => onOpenChange(!subTasksOpen)}
					className="flex items-center gap-2 flex-1 text-left cursor-pointer"
					data-testid="sub-tasks-toggle"
					aria-expanded={subTasksOpen}
				>
					<ChevronDown
						className={`w-3.5 h-3.5 text-text-3 transition-transform ${
							subTasksOpen ? '' : '-rotate-90'
						}`}
					/>
					<span className="text-xs font-medium text-text-2">{t('tasks.subTasks.title')}</span>
					<span className="bg-surface-2 px-[7px] py-px rounded-full text-[11px] text-text-2">
						{subTasks?.data.length ?? 0}
					</span>
				</button>
				<button
					type="button"
					onClick={() => {
						onOpenChange(true);
						setCreateOpen(true);
					}}
					className="text-[11px] text-text-3 hover:text-text-1 flex items-center gap-1 cursor-pointer"
					data-testid="sub-tasks-add"
				>
					<Plus className="w-3 h-3" /> {t('tasks.subTasks.add')}
				</button>
			</div>
			{subTasksOpen && (
				<div
					className="px-3 py-2.5 flex flex-col gap-1.5 border-t border-border"
					data-testid="sub-tasks-list"
				>
					{(subTasks?.data.length ?? 0) === 0 && (
						<span className="text-[13px] text-text-2">{t('tasks.subTasks.empty')}</span>
					)}
					{subTasks?.data.slice(0, subTasksShown).map((s) => {
						const blocking = blockers?.subTasks.get(s.id);
						return (
							<div key={s.id} className="flex items-center gap-2">
								<Link
									to="/projects/$projectId/tasks/$taskId"
									params={{
										projectId: s.project_slug ?? taskProjectSlug,
										taskId: s.identifier.toLowerCase(),
									}}
									className="flex items-center gap-2 text-[13px] hover:bg-surface-2 rounded px-2 py-1 flex-1 min-w-0"
									data-testid="sub-task-item"
								>
									<TaskStatusBadge status={s.status} className="shrink-0" />
									<TaskRunDot hasActiveRun={s.has_active_run} queuedWakeup={s.queued_wakeup} />
									<span className="font-mono text-xs text-text-2 shrink-0 whitespace-nowrap">
										{s.identifier}
									</span>
									<span className="truncate min-w-0">{s.title}</span>
									{blocking && (
										<span
											className="ml-auto shrink-0 inline-flex items-center gap-1 rounded-full bg-surface-2 px-[7px] py-px text-[11px] text-text-2"
											title={t('tasks.subTasks.blockingHint')}
											data-testid="sub-task-blocking"
										>
											<Ban className="w-3 h-3" aria-hidden="true" />
											<span className="sr-only sm:not-sr-only">{t('tasks.subTasks.blocking')}</span>
										</span>
									)}
								</Link>
								{blocking && (
									<RemoveDependencyButton
										projectId={projectId}
										taskId={parentTaskSlug}
										dependency={blocking}
									/>
								)}
							</div>
						);
					})}
					{subTasks && subTasks.data.length > subTasksShown && (
						<div className="flex justify-center pt-2 mt-0.5 border-t border-border-subtle">
							<button
								type="button"
								onClick={() =>
									setSubTasksShownState({
										taskId: parentTaskId,
										count: subTasksShown + subTaskPageSize,
									})
								}
								className="inline-flex items-center gap-1.5 text-[12px] text-text-3 hover:text-text-1 px-3 py-1 rounded-md hover:bg-surface-2 transition-colors cursor-pointer"
								data-testid="sub-tasks-show-more"
							>
								<ChevronDown className="w-3 h-3" />
								{t('tasks.subTasks.showMore')}
								<span className="text-text-3">
									· {plural('tasks.subTasks.hidden', subTasks.data.length - subTasksShown)}
								</span>
								{hiddenBlocking > 0 && (
									<span className="text-text-3" data-testid="sub-tasks-hidden-blocking">
										· {plural('tasks.subTasks.hiddenBlocking', hiddenBlocking)}
									</span>
								)}
							</button>
						</div>
					)}
				</div>
			)}
			<CreateTaskDialog
				projectId={projectId}
				parentTaskId={parentTaskId}
				parentIdentifier={parentIdentifier}
				open={createOpen}
				onOpenChange={setCreateOpen}
			/>
		</div>
	);
}
