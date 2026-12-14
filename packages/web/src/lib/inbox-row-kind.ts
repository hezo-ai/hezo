import { type AdminMentionItem, ApprovalType, CommentContentType } from '@hezo/shared';
import type { SystemContent } from '../components/comment-content';
import type { BadgeColor } from '../components/ui/badge';
import type { MessageKey } from './i18n';
import { type NoticeTextLocale, systemNoticeText } from './system-notice-text';

/**
 * The sentence that says who wants something from the admin and where, keyed by
 * the kind of comment that asked. A kind with no row of its own reads as a
 * question.
 */
const ASK_SENTENCE: Partial<Record<CommentContentType, MessageKey>> = {
	[CommentContentType.CredentialRequest]: 'ask.needsAccess',
};

export function askSentenceKey(contentType: CommentContentType): MessageKey {
	return ASK_SENTENCE[contentType] ?? 'ask.asked';
}

/**
 * What an ask wants, as one line in the viewer's language. A notice Hezo raised
 * reads through the thread's own catalog sentence, and a credential request
 * names the credential; any other ask is the comment's own words, as the server
 * trimmed them.
 */
export function askLine(
	ask: Pick<AdminMentionItem, 'snippet' | 'notice' | 'credential_name'>,
	i18n: NoticeTextLocale,
): string {
	const notice = ask.notice ? systemNoticeText(ask.notice as SystemContent, i18n) : null;
	if (notice) return notice;
	if (!ask.credential_name) return ask.snippet;
	return `${i18n.t('ask.provide', { name: ask.credential_name })} ${ask.snippet}`.trim();
}

const APPROVAL_SENTENCE: Partial<Record<string, MessageKey>> = {
	[ApprovalType.DesignatedRepoRequest]: 'needsYou.approval.repoAccess',
	[ApprovalType.PlanReview]: 'needsYou.approval.planReview',
	[ApprovalType.Hire]: 'needsYou.approval.hire',
	[ApprovalType.DeployProduction]: 'needsYou.approval.deploy',
	[ApprovalType.SkillProposal]: 'needsYou.approval.skill',
	[ApprovalType.Strategy]: 'needsYou.approval.strategy',
	[ApprovalType.ProjectCreation]: 'needsYou.approval.project',
	[ApprovalType.GoalSuggestion]: 'needsYou.approval.goal',
	[ApprovalType.TaskSuggestion]: 'needsYou.approval.task',
	[ApprovalType.RoleUpdate]: 'needsYou.approval.roleUpdate',
};

/** A short phrase for an approval that waits on the admin. */
export function approvalSentenceKey(
	approval: Parameters<typeof isAgentErrorApproval>[0],
): MessageKey {
	if (isAgentErrorApproval(approval)) return AGENT_ERROR_ROW.text;
	return APPROVAL_SENTENCE[approval.type] ?? 'needsYou.approval.other';
}

/**
 * A Strategy row the run pipeline files when it has given up on an agent - the
 * retry budget is spent, or the model provider has refused its runs for hours.
 * It is a notice, not a proposal: there is nothing to approve or deny, only a
 * failed run to open. Every surface that treats it differently from a real
 * strategy proposal asks this one question, so it lives here beside them.
 *
 * The two shapes an approval reaches a surface in disagree on where the
 * discriminator sits: the inbox carries the whole `payload`, the project
 * dashboard carries only `payload_kind` off the row. Both are accepted.
 */
export function isAgentErrorApproval(approval: {
	type: string;
	payload?: Record<string, unknown>;
	payload_kind?: string | null;
}): boolean {
	const kind = approval.payload_kind ?? approval.payload?.type;
	return approval.type === ApprovalType.Strategy && kind === 'agent_error';
}

/**
 * How a run-failure notice presents, against the type badge it would otherwise
 * borrow. Its type says `strategy` and colours purple, which reads as a proposal
 * awaiting a decision rather than an agent that has stopped.
 */
export const AGENT_ERROR_ROW: {
	label: MessageKey;
	color: BadgeColor;
	text: MessageKey;
} = {
	label: 'approval.badge.agentError',
	color: 'danger',
	text: 'approval.text.agentError',
};
