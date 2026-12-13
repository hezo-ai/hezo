import { COACH_AGENT_SLUG, CommentContentType, DEFAULT_TEAM_ID } from '@hezo/shared';

/**
 * SQL predicate: comment `c` is a Coach review note - a text comment the HQ
 * Coach wrote on a task it is not assigned to. Such a note is about how the task
 * is going, not part of the work, so the dashboard draws it apart, agents read it
 * flagged, and a person's reply to it goes to the agent doing the task rather than
 * back to the Coach.
 *
 * `assigneeExpr` is the task's `assignee_id` as an SQL expression.
 */
export function coachReviewNoteSql(c: string, assigneeExpr: string): string {
	return `(${c}.content_type = '${CommentContentType.Text}'
	  AND ${c}.author_member_id IS DISTINCT FROM ${assigneeExpr}
	  AND EXISTS (
	    SELECT 1 FROM member_agents crn_ma
	      JOIN members crn_m ON crn_m.id = crn_ma.id
	     WHERE crn_ma.id = ${c}.author_member_id
	       AND crn_ma.slug = '${COACH_AGENT_SLUG}'
	       AND crn_m.team_id = '${DEFAULT_TEAM_ID}'))`;
}
