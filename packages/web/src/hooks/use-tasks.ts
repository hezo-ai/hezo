import {
	type HeartbeatRunStatus,
	resolveTaskSectionsOpen,
	type TaskSection,
	type TaskSectionsOpen,
} from '@hezo/shared';
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { api } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { queryClient } from '../lib/query-client';
import { queryKeys } from '../lib/query-keys';
import { useOptimisticMutation, useSimpleOptimisticUpdate } from './use-optimistic-mutation';
import { toast } from './use-toast';

export interface QueuedWakeup {
	/** `project_at_capacity` is the pre-rename legacy value, kept for the upgrade window. */
	reason:
		| 'task_busy'
		| 'instance_at_capacity'
		| 'project_at_capacity'
		| 'agent_running'
		| 'credential_busy'
		| 'hours_exhausted'
		| 'run_never_started'
		| 'provider_at_capacity'
		| 'provider_usage_limit'
		| 'provider_allowance_pace';
	since: string;
	blocker_task_id: string | null;
	blocker_identifier: string | null;
	blocker_project_slug: string | null;
}

export interface ActiveRun {
	/** The run's id, so the thread can tell which of its run rows is the live one. */
	id: string;
	status: typeof HeartbeatRunStatus.Running | typeof HeartbeatRunStatus.Queued;
	/** The agent the run belongs to — not necessarily the task's assignee. */
	member_id: string;
	/** Why the run is still waiting, when the server recorded a reason. */
	queued_reason: string | null;
}

export interface Task {
	id: string;
	team_id: string;
	project_id: string | null;
	identifier: string;
	number: number;
	title: string;
	description: string | null;
	status: string;
	priority: string;
	assignee_id: string | null;
	assignee_name: string | null;
	/** Agent slug for an agent assignee (null for human assignees / unassigned). */
	assignee_slug: string | null;
	assignee_type: 'agent' | 'user' | null;
	has_active_run: boolean;
	/**
	 * The task's current non-terminal run, when there is one. `has_active_run` is
	 * the same fact as a boolean; this carries the detail needed to tell an
	 * executing run apart from one still waiting to start, and to know whose run
	 * it is (any agent's run on the task blocks reassignment, not just the
	 * assignee's). Only the single-task endpoint returns it — list rows get the
	 * boolean alone, hence optional rather than nullable.
	 */
	active_run?: ActiveRun | null;
	/** Number of agent runs that have started on this task (excludes queued). */
	run_count: number;
	/** Summed wall-clock duration of finished runs, in seconds. */
	total_duration_seconds: number;
	/** Tokens the task's runs used: input, cached input included, plus output. */
	total_tokens: number;
	/** Asks on the task the viewing admin has not seen yet. List rows only. */
	unread_ask_count: number;
	/**
	 * The task is parked on the admin: an unread inbox row for the viewing admin, or
	 * an ask comment (hire, goal, repo-setup card, credential request) nobody has
	 * answered. This is the list's second ordering tier, below active runs. List rows
	 * only, like `unread_ask_count`.
	 */
	admin_action_pending: boolean;
	last_run_status: 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | null;
	/** Why the last run was cancelled, when it was. See `RunCancelReason`. */
	last_run_cancel_reason: string | null;
	/** Capped server-side; the run detail read serves the whole value. */
	last_run_error: string | null;
	/** Id of the last completed run — the target of a manual retry. */
	last_run_id: string | null;
	last_run_comment_id: string | null;
	/** Deep-link slug for the last run's comment (`#comment-<public_id>`). */
	last_run_comment_public_id: string | null;
	queued_wakeup: QueuedWakeup | null;
	parent_task_id: string | null;
	/** The parent's `PREFIX-n` handle. List rows only. */
	parent_identifier?: string | null;
	labels: string[];
	progress_summary: string | null;
	rules: string | null;
	/**
	 * Which of the task page's folding cards are open on this task, shared by
	 * everyone who opens it. Holds only the cards someone has toggled; read it
	 * through `useTaskSections`, which fills in the defaults. Only the
	 * single-task endpoint returns it, hence optional.
	 */
	sections_open?: TaskSectionsOpen;
	/** The task that took this one's work over. Single-task endpoint only, as are the next two. */
	superseded_by_identifier?: string | null;
	/** The tasks this one took over from. */
	supersedes?: string[];
	/** Open tasks that wait on this one. */
	waiting_task_count?: number;
	project_name: string | null;
	project_slug: string | null;
	comment_count: number;
	created_at: string;
	updated_at: string;
}

export interface TaskFilters {
	status?: string;
	priority?: string;
	project_id?: string;
	assignee_id?: string;
	parent_task_id?: string;
	search?: string;
	sort?: string;
	page?: string;
	per_page?: string;
}

export function useTasks(
	projectId: string,
	filters?: TaskFilters,
	/** `keepPrevious` holds the last rows on screen while a new filter loads. */
	options?: { enabled?: boolean; keepPrevious?: boolean },
) {
	return useQuery({
		queryKey: queryKeys.projects.tasksFiltered(projectId, filters),
		queryFn: async () => {
			const params: Record<string, string | undefined> = { ...filters };
			return api.getPaginated<Task>(`/api/projects/${projectId}/tasks`, params);
		},
		enabled: options?.enabled ?? true,
		placeholderData: options?.keepPrevious ? keepPreviousData : undefined,
	});
}

/**
 * Infinite (page-accumulating) variant of {@link useTasks} for the main task
 * list. Pages are fetched via offset pagination and concatenated client-side as
 * the user scrolls. Keyed separately from `tasksFiltered` so the pinned
 * in-progress query (which uses `useTasks`) stays independent; both share the
 * `projects.tasks(slug)` prefix, so mutation/WebSocket invalidation still reaches
 * this query.
 */
export function useInfiniteTasks(
	projectId: string,
	filters?: Omit<TaskFilters, 'page' | 'per_page'>,
	options?: { enabled?: boolean; perPage?: number },
) {
	const perPage = options?.perPage ?? 50;
	return useInfiniteQuery({
		queryKey: queryKeys.projects.tasksInfinite(projectId, {
			...filters,
			per_page: String(perPage),
		}),
		initialPageParam: 1,
		queryFn: ({ pageParam }) => {
			const params: Record<string, string | undefined> = {
				...filters,
				page: String(pageParam),
				per_page: String(perPage),
			};
			return api.getPaginated<Task>(`/api/projects/${projectId}/tasks`, params);
		},
		getNextPageParam: (lastPage) => {
			const { page, per_page, total } = lastPage.meta;
			return page * per_page < total ? page + 1 : undefined;
		},
		enabled: options?.enabled ?? true,
	});
}

export function useTask(projectId: string, taskId: string) {
	return useQuery({
		queryKey: queryKeys.projects.task(projectId, taskId),
		queryFn: () => api.get<Task>(`/api/projects/${projectId}/tasks/${taskId}`),
	});
}

export interface TaskMentionData {
	identifier: string;
	title: string;
	project_slug: string;
	status: string;
}

export function useTaskMentions(projectId: string, candidates: string[]) {
	const key = useMemo(
		() => [...new Set(candidates.map((s) => s.toLowerCase()))].sort(),
		[candidates],
	);
	return useQuery({
		queryKey: queryKeys.projects.tasksResolve(projectId, key),
		queryFn: () =>
			api.post<TaskMentionData[]>(`/api/projects/${projectId}/tasks/resolve`, {
				identifiers: key,
			}),
		enabled: !!projectId && key.length > 0,
		staleTime: 60_000,
	});
}

export function useCreateTask(projectId: string) {
	return useMutation({
		mutationFn: (data: {
			project_id?: string;
			title: string;
			description?: string;
			assignee_id?: string;
			priority?: string;
			labels?: string[];
		}) => api.post<Task>(`/api/projects/${projectId}/tasks`, data),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: queryKeys.projects.tasks(projectId) }),
	});
}

/**
 * Ask the CEO for task suggestions on a project: opens the CEO's suggestions
 * task, or returns the open one. Response-driven: the caller goes to the task
 * the server names.
 */
export function useStartTaskSuggestions(projectId: string) {
	return useMutation({
		mutationFn: () =>
			api.post<{ task_id: string; task_identifier: string; created: boolean }>(
				`/api/projects/${projectId}/task-suggestions`,
				{},
			),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: queryKeys.projects.tasks(projectId) }),
	});
}

interface UpdateTaskVars {
	title?: string;
	description?: string;
	status?: string;
	priority?: string;
	assignee_id?: string | null;
	labels?: string[];
	// No `progress_summary`: agents own it, and the REST route rejects a human write.
	rules?: string | null;
	/** A task identifier or UUID to nest under; null promotes to top level. */
	parent_task_id?: string | null;
}

export function useUpdateTask(projectId: string, taskId: string) {
	// Status flips only after the server confirms (children-closed and outstanding-activity
	// assertions run server-side, plus status changes trigger automations we can't predict),
	// so it's omitted from the optimistic apply and picked up by the response merge.
	//
	// parent_task_id gets the same treatment, and needs it more: we send an
	// identifier but the column holds a UUID, so an optimistic apply would put
	// "BE-2" where every reader expects a UUID until the response landed. The
	// server also rejects moves we cannot fully predict here (cycle, sub-tree
	// depth, a closed destination).
	return useSimpleOptimisticUpdate<Task, UpdateTaskVars>(
		`/api/projects/${projectId}/tasks/${taskId}`,
		queryKeys.projects.task(projectId, taskId),
		{
			omitOptimistic: ['status', 'parent_task_id'],
			invalidateOnSettled: [queryKeys.projects.tasks(projectId)],
			errorMessage: 'Failed to update task',
		},
	);
}

/** Close a task in favour of another open one, named by its identifier. */
export function useSupersedeTask(projectId: string, taskId: string) {
	return useMutation({
		mutationFn: (replacement: string) =>
			api.post<Task>(`/api/projects/${projectId}/tasks/${taskId}/supersede`, {
				superseded_by: replacement,
			}),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: queryKeys.projects.tasks(projectId) }),
	});
}

/**
 * The open/folded state of the task page's folding cards, saved on the task.
 * `open` is the saved state over the defaults; `setOpen` flips one card at once
 * and saves it, rolling back with a toast if the server refuses. A call that
 * would not change the card sends nothing.
 */
export function useTaskSections(
	projectId: string,
	taskId: string,
	stored: TaskSectionsOpen | undefined,
): {
	open: Record<TaskSection, boolean>;
	setOpen: (section: TaskSection, open: boolean) => void;
} {
	const { t } = useI18n();
	const open = useMemo(() => resolveTaskSectionsOpen(stored), [stored]);
	const mutation = useOptimisticMutation<
		TaskSectionsOpen,
		{ sections_open: TaskSectionsOpen },
		Task
	>({
		mutationFn: (patch) =>
			api.patch<{ sections_open: TaskSectionsOpen }>(
				`/api/projects/${projectId}/tasks/${taskId}/view-settings`,
				{ sections_open: patch },
			),
		queryKey: queryKeys.projects.task(projectId, taskId),
		applyOptimistic: (current, patch) =>
			current ? { ...current, sections_open: { ...current.sections_open, ...patch } } : current,
		// Merge rather than replace: a second card toggled while this save was in
		// flight is already in the cache and may not be in this response yet.
		mergeResponse: (current, response) =>
			current
				? { ...current, sections_open: { ...current.sections_open, ...response.sections_open } }
				: current,
		errorMessage: t('tasks.sections.saveFailed'),
	});
	const { mutate } = mutation;
	const setOpen = useCallback(
		(section: TaskSection, next: boolean) => {
			if (open[section] === next) return;
			mutate({ [section]: next });
		},
		[open, mutate],
	);
	return { open, setOpen };
}

export interface TaskAncestor {
	id: string;
	identifier: string;
	title: string;
}

export function useTaskAncestors(projectId: string, taskId: string | undefined) {
	return useQuery({
		queryKey: queryKeys.projects.taskAncestors(projectId, taskId),
		queryFn: () => api.get<TaskAncestor[]>(`/api/projects/${projectId}/tasks/${taskId}/ancestors`),
		enabled: !!projectId && !!taskId,
	});
}

export function useCreateSubTask(projectId: string, parentTaskId: string) {
	return useMutation({
		mutationFn: (data: {
			title: string;
			description?: string;
			assignee_id?: string;
			priority?: string;
		}) => api.post<Task>(`/api/projects/${projectId}/tasks/${parentTaskId}/sub-tasks`, data),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: queryKeys.projects.tasks(projectId) }),
	});
}

export interface TaskDependency {
	id: string;
	task_id: string;
	blocked_by_task_id: string;
	blocked_by_identifier: string;
	blocked_by_title: string;
	blocked_by_status: string;
	blocked_by_project_slug: string;
	blocked_by_has_active_run: boolean;
	blocked_by_queued_wakeup: QueuedWakeup | null;
}

export function useTaskDependencies(projectId: string, taskId: string) {
	return useQuery({
		queryKey: queryKeys.projects.taskDependencies(projectId, taskId),
		queryFn: () =>
			api.get<TaskDependency[]>(`/api/projects/${projectId}/tasks/${taskId}/dependencies`),
	});
}

/** How many direct children the task page fetches; the card pages through them client-side. */
export const SUB_TASK_FETCH_LIMIT = 200;

/** The direct children of a task, as the task page lists them. `parentTaskId` is the UUID. */
export function useSubTasks(projectId: string, parentTaskId: string) {
	return useTasks(
		projectId,
		parentTaskId
			? { parent_task_id: parentTaskId, per_page: String(SUB_TASK_FETCH_LIMIT) }
			: undefined,
		{ enabled: !!parentTaskId },
	);
}

export interface TaskBlockers {
	/** Blockers that are listed in this task's sub-task card, keyed by the sub-task's id. */
	subTasks: ReadonlyMap<string, TaskDependency>;
	/** Every other blocker, which only the "Blocked by" section shows. */
	others: TaskDependency[];
	/** Every blocker, of either kind. */
	total: number;
}

/**
 * The task's blockers, split by whether the sub-task card already lists them,
 * so each blocking task is drawn once: tagged in the card, or under "Blocked by".
 * A blocker counts as a sub-task only when the card's own fetch holds it, so one
 * past that fetch still has a row. `undefined` until both queries have answered.
 */
export function useTaskBlockers(
	projectId: string,
	taskSlug: string,
	taskUuid: string,
): TaskBlockers | undefined {
	const { data: deps } = useTaskDependencies(projectId, taskSlug);
	const { data: subTasks } = useSubTasks(projectId, taskUuid);
	return useMemo(() => {
		if (!deps || !subTasks) return undefined;
		const subTaskIds = new Set(subTasks.data.map((s) => s.id));
		const bySubTask = new Map<string, TaskDependency>();
		const others: TaskDependency[] = [];
		for (const d of deps) {
			if (subTaskIds.has(d.blocked_by_task_id)) bySubTask.set(d.blocked_by_task_id, d);
			else others.push(d);
		}
		return { subTasks: bySubTask, others, total: deps.length };
	}, [deps, subTasks]);
}

export function useAddDependency(projectId: string, taskId: string) {
	return useMutation({
		mutationFn: (blockedByTaskId: string) =>
			api.post(`/api/projects/${projectId}/tasks/${taskId}/dependencies`, {
				blocked_by_task_id: blockedByTaskId,
			}),
		onSuccess: () =>
			queryClient.invalidateQueries({
				queryKey: queryKeys.projects.taskDependencies(projectId, taskId),
			}),
		onError: () => toast.error('Failed to add dependency'),
	});
}

export function useRemoveDependency(projectId: string, taskId: string) {
	return useMutation({
		mutationFn: (depId: string) =>
			api.delete(`/api/projects/${projectId}/tasks/${taskId}/dependencies/${depId}`),
		onSuccess: () =>
			queryClient.invalidateQueries({
				queryKey: queryKeys.projects.taskDependencies(projectId, taskId),
			}),
	});
}
