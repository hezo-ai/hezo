import type { AdminAskGroup, AdminMentionItem, ProjectNeedsYou } from '@hezo/shared';
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { api, nextCursorPageParam } from '../lib/api';
import { queryClient } from '../lib/query-client';
import { queryKeys } from '../lib/query-keys';

/** Rows fetched per request. Most lists of asks fit in one. */
const ASKS_PAGE = 200;

/**
 * A list of asks read to its end. The inbox searches, sorts and filters its cards
 * here, and the thread numbers its asks, so both need the whole list.
 */
async function fetchAllPages<TItem>(
	path: string,
	params: Record<string, string> = {},
): Promise<TItem[]> {
	const items: TItem[] = [];
	let cursor: string | undefined;
	do {
		const page = await api.getCursorPaginated<TItem>(path, {
			...params,
			limit: String(ASKS_PAGE),
			cursor,
		});
		items.push(...page.data);
		cursor = nextCursorPageParam(page);
	} while (cursor);
	return items;
}

/** One card per task that has asked the admin something, across the given projects. */
export function useAskGroups(projectSlugs: string[], { archived = false } = {}) {
	return useQueries({
		queries: projectSlugs.map((slug) => ({
			queryKey: queryKeys.projects.askGroupsFiltered(slug, { archived }),
			queryFn: () =>
				fetchAllPages<AdminAskGroup>(`/api/projects/${slug}/inbox/ask-groups`, {
					archived: String(archived),
				}),
			staleTime: 0,
		})),
		combine: (results) => ({
			data: results.flatMap((r) => r.data ?? []),
			isLoading: results.some((r) => r.isLoading),
		}),
	});
}

/** The asks on one task the admin has not viewed yet, oldest first. */
export function useTaskAsks(projectSlug: string, taskId: string) {
	return useQuery({
		queryKey: queryKeys.projects.taskAsks(projectSlug, taskId),
		queryFn: () =>
			fetchAllPages<AdminMentionItem>(`/api/projects/${projectSlug}/tasks/${taskId}/asks`),
		// Each visit numbers the asks it begins with, so it reads them afresh.
		staleTime: 0,
	});
}

/** What waits on the admin in one project: the unread cards of its inbox. */
export function useNeedsYou(projectId: string) {
	return useQuery({
		queryKey: queryKeys.projects.needsYou(projectId),
		queryFn: () => api.get<ProjectNeedsYou>(`/api/projects/${projectId}/inbox/needs-you`),
		enabled: !!projectId,
	});
}

/**
 * Every view of a project's asks, settled by the mutation itself rather than by
 * the socket frame that follows it. Task rows carry an ask count too; they are
 * only marked stale, because refetching an open thread for it would be wasted.
 */
function invalidateAsks(projectSlug: string) {
	queryClient.invalidateQueries({ queryKey: queryKeys.projects.askGroups(projectSlug) });
	queryClient.invalidateQueries({ queryKey: queryKeys.projects.inboxCount(projectSlug) });
	queryClient.invalidateQueries({ queryKey: queryKeys.projects.needsYou(projectSlug) });
	queryClient.invalidateQueries({
		queryKey: queryKeys.projects.tasks(projectSlug),
		refetchType: 'none',
	});
}

export function useMarkAskRead() {
	return useMutation({
		mutationFn: ({ projectSlug, askId }: { projectSlug: string; askId: string }) =>
			api.post<{ id: string; read_at: string }>(
				`/api/projects/${projectSlug}/inbox/mentions/${askId}/read`,
				{},
			),
		onSettled: (_data, _err, { projectSlug }) => invalidateAsks(projectSlug),
	});
}

export function useMarkAllAsksRead() {
	return useMutation({
		mutationFn: (projectSlug: string) =>
			api.post<{ marked_read: number }>(`/api/projects/${projectSlug}/inbox/mentions/read-all`, {}),
		onSettled: (_data, _err, projectSlug) => invalidateAsks(projectSlug),
	});
}
