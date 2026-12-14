import { DASHBOARD_OUTCOME_LIMIT, OPEN_TASK_STATUSES, TaskStatus } from '@hezo/shared';
import { Link } from '@tanstack/react-router';
import { ChevronRight, ListTodo } from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import { type Task, useTasks } from '../../hooks/use-tasks';
import { useI18n } from '../../lib/i18n';
import { groupIntoOutcomes, IN_FLIGHT_STATUSES, type Outcome } from '../../lib/outcomes';
import { TaskRunDot } from '../task-run-dot';
import { TaskStatusBadge } from '../task-status-badge';
import { Badge } from '../ui/badge';
import { Card } from '../ui/card';

/** Tasks read in one page. Past this the oldest wait behind the task list link. */
const PAGE_SIZE = '100';

function SubTaskRow({ projectId, task }: { projectId: string; task: Task }) {
	return (
		<Link
			to="/projects/$projectId/tasks/$taskId"
			params={{ projectId, taskId: task.identifier.toLowerCase() }}
			className="flex items-center gap-2.5 border-t border-border bg-surface-2 py-1.5 pr-3 pl-9 text-[12.5px] hover:bg-surface-3"
			data-testid="dashboard-task-row"
		>
			<TaskRunDot hasActiveRun={task.has_active_run} queuedWakeup={task.queued_wakeup} />
			<span className="shrink-0 font-mono text-text-3">{task.identifier}</span>
			<span className="min-w-0 flex-1 truncate text-text-1">{task.title}</span>
			{task.status !== TaskStatus.InProgress && <TaskStatusBadge status={task.status} />}
			{task.assignee_name && (
				<span className="hidden shrink-0 text-text-3 sm:inline">{task.assignee_name}</span>
			)}
		</Link>
	);
}

function OutcomeRow({
	projectId,
	outcome,
	expanded,
	onToggle,
}: {
	projectId: string;
	outcome: Outcome<Task>;
	expanded: boolean;
	onToggle: () => void;
}) {
	const { t, plural } = useI18n();
	const childrenId = useId();
	const { root, children, asks, blocked, open } = outcome;
	return (
		<div data-testid="dashboard-outcome">
			<div className="relative flex flex-wrap items-center gap-x-2.5 gap-y-1 px-3 py-2.5 text-[13px] hover:bg-surface-2 sm:flex-nowrap">
				{children.length > 0 ? (
					<button
						type="button"
						onClick={onToggle}
						aria-expanded={expanded}
						aria-controls={childrenId}
						aria-label={t('dashboard.workInFlight.subTasks', { task: root.identifier })}
						// Above the row-wide link, with a hit area past the glyph.
						className="relative z-10 -m-1.5 shrink-0 rounded p-1.5 text-text-3 hover:text-text-1"
					>
						<ChevronRight
							className={`h-3.5 w-3.5 transition-transform motion-reduce:transition-none ${expanded ? 'rotate-90' : ''}`}
							aria-hidden="true"
						/>
					</button>
				) : (
					<span className="w-3.5 shrink-0" aria-hidden="true" />
				)}
				<TaskRunDot hasActiveRun={root.has_active_run} queuedWakeup={root.queued_wakeup} />
				<Link
					to="/projects/$projectId/tasks/$taskId"
					params={{ projectId, taskId: root.identifier.toLowerCase() }}
					className="min-w-0 flex-1 truncate font-medium text-text-1 after:absolute after:inset-0"
					data-testid="dashboard-task-row"
				>
					{root.title}
				</Link>
				{root.parent_identifier && (
					<span className="shrink-0 text-[11px] text-text-3">
						{t('dashboard.workInFlight.partOf', { task: root.parent_identifier })}
					</span>
				)}
				<span className="ml-6 flex w-full shrink-0 gap-1.5 sm:ml-0 sm:w-auto">
					{asks > 0 && <Badge color="accent">{plural('ask.count', asks)}</Badge>}
					{blocked > 0 && (
						<Badge color="danger">{plural('dashboard.workInFlight.blocked', blocked)}</Badge>
					)}
					<Badge color="neutral">{plural('dashboard.workInFlight.open', open)}</Badge>
				</span>
			</div>
			{children.length > 0 && (
				<div id={childrenId} hidden={!expanded}>
					{expanded &&
						children.map((task) => <SubTaskRow key={task.id} projectId={projectId} task={task} />)}
				</div>
			)}
		</div>
	);
}

/**
 * The work in flight: every task in progress or blocked, folded under the
 * top-level task it belongs to with the open tasks around it, so the list reads as
 * outcomes rather than steps. The outcomes that need a person come first.
 */
export function WorkInFlight({
	projectId,
	blockedCount,
}: {
	projectId: string;
	blockedCount: number;
}) {
	const { t, plural } = useI18n();
	const page = { sort: 'updated_at:desc', per_page: PAGE_SIZE };
	const { data } = useTasks(projectId, { ...page, status: IN_FLIGHT_STATUSES.join(',') });
	// The tasks around them, which say where a sub-task belongs and how much of an
	// outcome is left. Read apart, so a long backlog cannot crowd out work in flight.
	const { data: open } = useTasks(projectId, { ...page, status: OPEN_TASK_STATUSES.join(',') });
	const outcomes = useMemo(() => {
		const tasks = [...(data?.data ?? []), ...(open?.data ?? [])];
		return groupIntoOutcomes([...new Map(tasks.map((task) => [task.id, task])).values()]);
	}, [data, open]);
	const loaded = data !== undefined && open !== undefined;
	const hasMore =
		outcomes.length > DASHBOARD_OUTCOME_LIMIT || (data?.meta.total ?? 0) > (data?.data.length ?? 0);

	// The outcome that leads the list when it first loads starts open. Remembered,
	// so a live re-order moves rows without opening or closing any.
	const firstRef = useRef<string | null>(null);
	if (loaded) firstRef.current ??= outcomes[0]?.root.id ?? null;
	const [toggled, setToggled] = useState<Record<string, boolean>>({});
	const isExpanded = (id: string) => toggled[id] ?? id === firstRef.current;

	return (
		<section data-testid="dashboard-work-in-flight">
			<div className="mb-2 flex flex-wrap items-center gap-2">
				<ListTodo className="h-4 w-4 shrink-0 text-text-3" aria-hidden="true" />
				<h2 className="text-[12.5px] font-medium text-text-1">
					{t('dashboard.workInFlight.heading')}
				</h2>
				{loaded && outcomes.length > 0 && (
					<span className="text-[12px] text-text-3">
						{plural('dashboard.workInFlight.outcomes', outcomes.length)}
						{blockedCount > 0 && ` · ${plural('dashboard.workInFlight.blocked', blockedCount)}`}
					</span>
				)}
				<Link
					to="/projects/$projectId/tasks"
					params={{ projectId }}
					className="ml-auto text-[11px] text-info-soft-fg hover:underline"
				>
					{t('dashboard.workInFlight.viewTasks')}
				</Link>
			</div>
			{!loaded ? null : outcomes.length === 0 ? (
				<Card className="flex min-h-[88px] items-center justify-center px-4 py-3">
					<div className="text-center">
						<h3 className="text-sm font-medium text-text-1">
							{t('dashboard.workInFlight.emptyTitle')}
						</h3>
						<p className="mt-1 text-sm text-text-2">{t('dashboard.workInFlight.emptyHint')}</p>
					</div>
				</Card>
			) : (
				<Card className="divide-y divide-border overflow-hidden p-0">
					{outcomes.slice(0, DASHBOARD_OUTCOME_LIMIT).map((outcome) => {
						const { id } = outcome.root;
						return (
							<OutcomeRow
								key={id}
								projectId={projectId}
								outcome={outcome}
								expanded={isExpanded(id)}
								onToggle={() => setToggled((prev) => ({ ...prev, [id]: !isExpanded(id) }))}
							/>
						);
					})}
					{hasMore && (
						<Link
							to="/projects/$projectId/tasks"
							params={{ projectId }}
							data-testid="dashboard-work-in-flight-more"
							className="block bg-surface-2 px-3 py-2 text-[11.5px] text-info-soft-fg hover:bg-surface-3"
						>
							{t('dashboard.workInFlight.more')}
						</Link>
					)}
				</Card>
			)}
		</section>
	);
}
