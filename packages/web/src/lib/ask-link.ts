import type { AdminAskGroup } from '@hezo/shared';

/** Link props to the comment where the reader picks up a task's asks. */
export function askLink(group: AdminAskGroup) {
	return {
		to: '/projects/$projectId/tasks/$taskId',
		params: { projectId: group.project_slug, taskId: group.task_identifier.toLowerCase() },
		hash: `comment-${group.target_comment_public_id}`,
	} as const;
}
