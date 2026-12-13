import {
	AgentEffort,
	AgentRuntimeStatus,
	CAPTAIN_AGENT_SLUG,
	DEFAULT_EFFORT,
	HeartbeatRunStatus,
	HQ_PROJECT_SLUG,
	TaskPriority,
	TaskStatus,
	type TaskView,
	TERMINAL_TASK_STATUSES,
} from '@hezo/shared';
import { Link } from '@tanstack/react-router';
import { ChevronDown, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Agent } from '../../hooks/use-agents';
import type { CommentSkeleton } from '../../hooks/use-comments';
import type { ExecutionLockState } from '../../hooks/use-execution-locks';
import { usePanelPlacement } from '../../hooks/use-panel-placement';
import { useQueuedWakeups } from '../../hooks/use-queued-wakeups';
import type { TaskAsk } from '../../hooks/use-task-ask-markers';
import { type Task, useTaskAncestors, type useUpdateTask } from '../../hooks/use-tasks';
import { useI18n } from '../../lib/i18n';
import { TASK_RUN_STATUS_META } from '../../lib/status-meta';
import { useTaskViewOptions } from '../../lib/task-view-options';
import { agentDisplayName } from '../agent-identity-tooltip';
import { AgentRef } from '../agent-ref';
import { AgentStatusLabel } from '../agent-status-label';
import { TaskStatusBadge } from '../task-status-badge';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { InfoTooltip } from '../ui/info-tooltip';
import { RelativeTime } from '../ui/relative-time';
import { SegmentedControl } from '../ui/segmented-control';
import { AgentQueueSection } from './agent-queue-section';
import { ChangeParentDialog } from './change-parent-dialog';
import { SupersedeDialog } from './supersede-dialog';
import { TaskAsksSection } from './task-asks-section';

const EFFORT_LEVELS: { value: AgentEffort; label: string }[] = [
	{ value: AgentEffort.Minimal, label: 'Minimal' },
	{ value: AgentEffort.Low, label: 'Low' },
	{ value: AgentEffort.Medium, label: 'Medium' },
	{ value: AgentEffort.High, label: 'High' },
	{ value: AgentEffort.Max, label: 'Max (ultrathink)' },
];

/** The assignee dropdown's former `max-h-48`, now the placement clamp's design cap. */
const ASSIGNEE_PANEL_MAX_HEIGHT_PX = 192;

interface TaskSidebarProps {
	task: Task;
	projectId: string;
	/** Route-param task id (the lowercased identifier), for query keys. */
	taskId: string;
	agents: Agent[] | undefined;
	lock: ExecutionLockState | undefined;
	comments: CommentSkeleton[] | undefined;
	updateTask: ReturnType<typeof useUpdateTask>;
	commentEffort: AgentEffort | null;
	setCommentEffort: (v: AgentEffort | null) => void;
	scrollToBottom: () => void;
	/** The view this visit is showing, and the instance default it started from. */
	view: TaskView;
	setView: (v: TaskView) => void;
	defaultView: TaskView;
	unseenAsks: TaskAsk[];
	onAskJump: () => void;
}

export function TaskSidebar({
	task,
	projectId,
	taskId,
	agents,
	lock,
	comments,
	updateTask,
	commentEffort,
	setCommentEffort,
	scrollToBottom,
	view,
	setView,
	defaultView,
	unseenAsks,
	onAskJump,
}: TaskSidebarProps) {
	const { t } = useI18n();
	const viewOptions = useTaskViewOptions();
	const [assigneeOpen, setAssigneeOpen] = useState(false);
	const [closeOpen, setCloseOpen] = useState(false);
	const [reopenOpen, setReopenOpen] = useState(false);
	const [changeParentOpen, setChangeParentOpen] = useState(false);
	const [supersedeOpen, setSupersedeOpen] = useState(false);
	const assigneeRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!assigneeOpen) return;
		function onPointerDown(e: PointerEvent) {
			if (assigneeRef.current && !assigneeRef.current.contains(e.target as Node)) {
				setAssigneeOpen(false);
			}
		}
		document.addEventListener('pointerdown', onPointerDown);
		return () => document.removeEventListener('pointerdown', onPointerDown);
	}, [assigneeOpen]);

	const { data: queued } = useQueuedWakeups(projectId, task.id);

	// The task row carries `parent_task_id` as a UUID; the ancestor chain is what
	// gives us the identifier to render and link. The breadcrumb already requests
	// it against the same key, so react-query serves both from one fetch. Keyed by
	// the route-param taskId, not task.id.
	const { data: ancestors } = useTaskAncestors(projectId, taskId);
	const parentIdentifier = task.parent_task_id
		? (ancestors?.[ancestors.length - 1]?.identifier ?? null)
		: null;

	const assignedAgent = agents?.find((a) => a.id === task.assignee_id);
	const effectiveDefaultEffort: AgentEffort =
		assignedAgent?.slug === CAPTAIN_AGENT_SLUG
			? AgentEffort.Max
			: (assignedAgent?.default_effort ?? DEFAULT_EFFORT);
	const isInternalProject = task.project_slug === HQ_PROJECT_SLUG;
	const assigneeOptions = agents
		?.filter((a) => a.admin_status !== 'disabled')
		.filter((a) => !isInternalProject || a.slug === CAPTAIN_AGENT_SLUG);

	const {
		panelRef: assigneePanelRef,
		side: assigneeSide,
		sideClassName: assigneeSideClass,
		style: assigneePanelStyle,
	} = usePanelPlacement<HTMLDivElement>(assigneeRef, {
		open: assigneeOpen,
		preferredMaxHeight: ASSIGNEE_PANEL_MAX_HEIGHT_PX,
		deps: [assigneeOptions],
	});

	// Reassignment is blocked whenever the task carries any non-terminal run —
	// that mirrors the server for a human caller, which 409s on a queued run just
	// as it does on a running one, and on any agent's run rather than only the
	// assignee's. (The server exempts an *agent* caller's own run and the incoming
	// assignee's, so an agent can hand off a task it is running; neither exemption
	// can fire for a human, who has no member id on the call.) The pill, though,
	// labels *the assignee*, so it stays Idle unless the active run is theirs, and
	// distinguishes a run that is executing from one still waiting.
	const activeRun = task.active_run ?? null;
	const assigneeOwnsRun = activeRun !== null && activeRun.member_id === task.assignee_id;
	const assigneeRunBadge = assigneeOwnsRun ? TASK_RUN_STATUS_META[activeRun.status] : undefined;
	const assigneeLock = !activeRun
		? null
		: !assigneeOwnsRun
			? {
					content: 'Cannot change assignee while another agent has a run on this task',
					label: 'Assignee locked: another agent is running',
				}
			: activeRun.status === HeartbeatRunStatus.Queued
				? {
						content: `Cannot change assignee while a run is queued on this task${
							activeRun.queued_reason ? ` - ${activeRun.queued_reason}` : ''
						}`,
						label: 'Assignee locked: run queued',
					}
				: {
						content: 'Cannot change assignee while an agent is running on this task',
						label: 'Assignee locked: agent is running',
					};

	return (
		<>
			<div
				data-testid="task-sidebar"
				// Sticky offset = container-banner height (clears the sticky status banner
				// when present) + the project layout's lg:py-6 (1.5rem) padding. Mirroring
				// the padding keeps the breathing room above the sidebar when it sticks;
				// without it the sidebar slides flush against the app header on scroll.
				className="flex flex-col gap-4 text-xs lg:sticky lg:top-[calc(var(--container-banner-h,0px)_+_1.5rem)] lg:self-start"
			>
				<TaskAsksSection asks={unseenAsks} onJump={onAskJump} />

				<AgentQueueSection
					projectId={projectId}
					taskId={task.id}
					agents={agents}
					locks={lock?.locks ?? []}
					comments={comments ?? []}
					wakeups={queued?.wakeups ?? []}
					dispatch={queued?.dispatch}
				/>

				<div data-testid="task-view-control">
					<span className="text-text-3 block mb-1 uppercase tracking-wider font-medium">
						{t('taskView.label')}
					</span>
					<SegmentedControl
						options={viewOptions}
						value={view}
						onChange={setView}
						label={t('taskView.label')}
						collapseToIcons
						testId="task-view-segmented"
					/>
					{view !== defaultView && (
						<span
							className="mt-1.5 flex items-start gap-1 text-[10.5px] leading-snug text-text-3"
							data-testid="task-view-temporary"
						>
							<RotateCcw className="w-3 h-3 shrink-0 mt-px" aria-hidden="true" />
							{t('taskView.resetsOnReload')}
						</span>
					)}
				</div>

				<div>
					<span className="text-text-3 block mb-1 uppercase tracking-wider font-medium">
						Status
					</span>
					<TaskStatusBadge status={task.status} testId="task-status" />
				</div>

				<div>
					<span className="text-text-3 block mb-1 uppercase tracking-wider font-medium">
						Priority
					</span>
					<select
						value={task.priority}
						onChange={(e) => updateTask.mutate({ priority: e.target.value })}
						className="w-full rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs text-text-1 outline-none"
					>
						{[TaskPriority.Low, TaskPriority.Medium, TaskPriority.High, TaskPriority.Urgent].map(
							(p) => (
								<option key={p} value={p}>
									{p}
								</option>
							),
						)}
					</select>
				</div>

				<div ref={assigneeRef} className="relative" data-testid="task-assignee">
					<span className="text-text-3 block mb-1 uppercase tracking-wider font-medium">
						Assignee
					</span>
					{assigneeLock ? (
						<div className="flex items-center gap-1 w-full text-[13px] text-text-1 px-1 py-0.5">
							{assignedAgent ? (
								<AgentRef
									agent={assignedAgent}
									projectId={projectId}
									link
									className="flex flex-1 min-w-0 items-center hover:text-info-soft-fg transition-colors"
									testId="task-assignee-link"
								>
									<AgentStatusLabel
										name={agentDisplayName(assignedAgent)}
										runtimeStatus={AgentRuntimeStatus.Idle}
										badge={assigneeRunBadge}
										className="min-w-0"
									/>
								</AgentRef>
							) : (
								<AgentStatusLabel
									name="-"
									runtimeStatus={AgentRuntimeStatus.Idle}
									badge={assigneeRunBadge}
									className="flex-1 min-w-0"
								/>
							)}
							<InfoTooltip content={assigneeLock.content} label={assigneeLock.label} />
						</div>
					) : (
						<>
							<div className="flex items-center gap-1 w-full text-[13px] text-text-1 px-1 py-0.5">
								{assignedAgent ? (
									<AgentRef
										agent={assignedAgent}
										projectId={projectId}
										link
										className="flex flex-1 min-w-0 items-center hover:text-info-soft-fg transition-colors"
										testId="task-assignee-link"
									>
										<AgentStatusLabel
											name={agentDisplayName(assignedAgent)}
											runtimeStatus={AgentRuntimeStatus.Idle}
											className="min-w-0"
										/>
									</AgentRef>
								) : (
									<span className="flex flex-1 min-w-0 items-center">
										<AgentStatusLabel
											name="-"
											runtimeStatus={AgentRuntimeStatus.Idle}
											className="min-w-0"
										/>
									</span>
								)}
								<button
									type="button"
									onClick={() => setAssigneeOpen((o) => !o)}
									aria-label="Change assignee"
									className="shrink-0 rounded-md hover:bg-surface-2 p-1 transition-colors"
								>
									<ChevronDown
										className={`w-3.5 h-3.5 text-text-3 transition-transform ${assigneeOpen ? 'rotate-180' : ''}`}
									/>
								</button>
							</div>
							{assigneeOpen && (
								<div
									ref={assigneePanelRef}
									className={`absolute left-0 right-0 z-20 ${assigneeSideClass} rounded-md border border-border bg-surface shadow-md overflow-y-auto`}
									style={assigneePanelStyle}
									data-placement={assigneeSide}
								>
									{assigneeOptions?.map((a) => (
										// The whole option is the hover target, not just the name inside
										// it - a name is a few characters wide in a full-width row, so
										// pointing at the row would otherwise land on padding and show
										// nothing. Opens to the side so the card clears the list rather
										// than covering the option above it.
										<AgentRef key={a.id} agent={a} asChild side="left">
											<button
												type="button"
												onClick={() => {
													updateTask.mutate({ assignee_id: a.id });
													setAssigneeOpen(false);
												}}
												className={`flex items-center w-full px-2.5 py-1.5 text-xs text-left hover:bg-surface-2 transition-colors ${
													a.id === task.assignee_id ? 'bg-surface-2 font-medium' : ''
												}`}
											>
												<AgentStatusLabel
													name={agentDisplayName(a)}
													runtimeStatus={AgentRuntimeStatus.Idle}
												/>
											</button>
										</AgentRef>
									))}
								</div>
							)}
						</>
					)}
				</div>

				<div>
					<span className="text-text-3 block mb-1 uppercase tracking-wider font-medium">
						Parent
					</span>
					<div className="flex items-center gap-2 flex-wrap">
						{parentIdentifier ? (
							<Link
								to="/projects/$projectId/tasks/$taskId"
								params={{ projectId, taskId: parentIdentifier.toLowerCase() }}
								className="text-[13px] text-text-1 hover:text-info-soft-fg transition-colors"
								data-testid="task-parent-link"
							>
								{parentIdentifier}
							</Link>
						) : (
							<span className="text-[13px] text-text-1" data-testid="task-parent-none">
								None
							</span>
						)}
						<button
							type="button"
							onClick={() => setChangeParentOpen(true)}
							className="text-[11px] text-text-3 hover:text-text-1 border border-border rounded px-1.5 py-0.5 transition-colors"
							data-testid="task-parent-change"
						>
							Change
						</button>
					</div>
				</div>

				<div>
					<span className="text-text-3 block mb-1 uppercase tracking-wider font-medium">
						Project
					</span>
					{task.project_name && task.project_slug ? (
						<Link
							to="/projects/$projectId/dashboard"
							params={{ projectId: task.project_slug }}
							className="text-[13px] text-text-1 hover:text-info-soft-fg transition-colors"
						>
							{task.project_name}
						</Link>
					) : (
						<span className="text-[13px] text-text-1">-</span>
					)}
				</div>

				<div>
					<span className="text-text-3 block mb-1 uppercase tracking-wider font-medium">
						Created
					</span>
					<RelativeTime iso={task.created_at} alwaysRelative className="text-[13px] text-text-1" />
				</div>

				<div>
					<span className="text-text-3 block mb-1 uppercase tracking-wider font-medium">
						Effort
					</span>
					<select
						value={commentEffort ?? effectiveDefaultEffort}
						onChange={(e) => setCommentEffort(e.target.value as AgentEffort)}
						className="w-full rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs text-text-1 outline-none"
						aria-label="Reasoning effort for the agent run triggered by this comment"
					>
						{EFFORT_LEVELS.map(({ value, label }) => (
							<option key={value} value={value}>
								{label}
								{value === effectiveDefaultEffort ? ' (default)' : ''}
							</option>
						))}
					</select>
				</div>

				<div className="mt-auto pt-4 border-t border-border space-y-2">
					{(TERMINAL_TASK_STATUSES as readonly string[]).includes(task.status) && (
						<Button
							variant="secondary"
							size="sm"
							className="w-full"
							onClick={() => setReopenOpen(true)}
							data-testid="task-reopen-button"
						>
							Re-open task
						</Button>
					)}
					{!(TERMINAL_TASK_STATUSES as readonly string[]).includes(task.status) && (
						<>
							<Button
								variant="secondary"
								size="sm"
								className="w-full"
								onClick={() => setSupersedeOpen(true)}
								data-testid="task-supersede-button"
							>
								{t('tasks.supersede.action')}
							</Button>
							<Button
								variant="danger-text"
								size="sm"
								className="w-full"
								onClick={() => setCloseOpen(true)}
								data-testid="task-close-button"
							>
								Cancel task
							</Button>
						</>
					)}
				</div>
			</div>

			<ConfirmDialog
				open={closeOpen}
				onOpenChange={setCloseOpen}
				title="Cancel this task?"
				description="The task will be marked as cancelled. Use this for work that's being abandoned rather than completed."
				confirmLabel="Cancel task"
				// Without this the dismiss button falls back to t('common.cancel') -
				// "Cancel" sitting next to "Cancel task", where neither button
				// clearly means "don't do it".
				cancelLabel="Keep task"
				variant="danger"
				loading={updateTask.isPending}
				onConfirm={async () => {
					await updateTask.mutateAsync({ status: TaskStatus.Cancelled });
					scrollToBottom();
				}}
			/>

			<ConfirmDialog
				open={reopenOpen}
				onOpenChange={setReopenOpen}
				title="Re-open this task?"
				description="Status will be set back to backlog."
				confirmLabel="Re-open"
				loading={updateTask.isPending}
				onConfirm={async () => {
					await updateTask.mutateAsync({ status: TaskStatus.Backlog });
					scrollToBottom();
				}}
			/>

			<SupersedeDialog
				open={supersedeOpen}
				onOpenChange={setSupersedeOpen}
				projectId={projectId}
				task={task}
				onSuperseded={scrollToBottom}
			/>

			<ChangeParentDialog
				open={changeParentOpen}
				onOpenChange={setChangeParentOpen}
				projectId={projectId}
				task={task}
				currentParentIdentifier={parentIdentifier}
				updateTask={updateTask}
			/>
		</>
	);
}
