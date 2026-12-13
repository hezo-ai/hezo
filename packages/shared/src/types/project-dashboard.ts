import type { AdminAskGroup } from './common.js';

/**
 * Outcomes the dashboard's work-in-flight list shows before it defers to the
 * task list. Chosen together with the goals card's slots: the two lists are what
 * the left and right columns are measured by, so they set where each one ends.
 */
export const DASHBOARD_OUTCOME_LIMIT = 6;
/**
 * Slots in the goals card. With more goals than this the last slot becomes a "+N more" link,
 * so the card's height is the same whether a project has four goals or forty.
 */
export const DASHBOARD_GOAL_SLOTS = 4;

/** A pending approval, as the dashboard lists it. */
export interface ProjectDashboardApproval {
	id: string;
	type: string;
	created_at: string;
	requested_by_name: string | null;
	payload_task_identifier: string | null;
	/**
	 * The payload's own discriminator. A run-failure notice is a `strategy` row
	 * carrying `agent_error`, so `type` alone cannot tell a notice from a
	 * proposal - and the two read nothing alike to a person.
	 */
	payload_kind: string | null;
	/** Anchor for the failed run's entry in the task thread, when it has one. */
	payload_run_comment_public_id: string | null;
}

/**
 * What waits on the admin in one project. These are the cards the project inbox
 * shows as unread, so the dashboard's "Open inbox" link lands on what it just
 * listed, and an item leaves the dashboard once viewed. The two lists are
 * capped; the counts are not.
 */
export interface ProjectNeedsYou {
	ask_groups: AdminAskGroup[];
	approvals: ProjectDashboardApproval[];
	/** Cards: tasks with an unread ask, plus pending approvals. */
	card_count: number;
	/** Tasks with an unread ask. */
	task_count: number;
	/** Unread asks across those tasks. */
	ask_count: number;
}
