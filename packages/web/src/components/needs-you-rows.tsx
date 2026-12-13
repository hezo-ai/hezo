import type { AdminAskGroup, ProjectDashboardApproval } from '@hezo/shared';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { askLink } from '../lib/ask-link';
import { useI18n } from '../lib/i18n';
import { approvalSentenceKey, askLine, isAgentErrorApproval } from '../lib/inbox-row-kind';
import { Badge } from './ui/badge';
import { RelativeTime } from './ui/relative-time';

/**
 * One thing that waits on the admin, as both home pages list it: what kind it
 * is, what it concerns, and how long it has waited. The row itself is the link.
 */
const ROW_CLASS =
	'grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-3 py-2.5 text-[13px] hover:bg-surface-2 sm:grid-cols-[84px_minmax(0,1fr)_auto]';

function RowBody({
	tag,
	children,
	detail,
	projectSlug,
	since,
}: {
	tag: ReactNode;
	children: ReactNode;
	detail?: string;
	/** Named only where rows from several projects share one list. */
	projectSlug?: string;
	since: string;
}) {
	return (
		<>
			<span className="justify-self-start">{tag}</span>
			<span className="truncate text-text-1">{children}</span>
			<span className="font-mono text-[11px] text-text-3">
				{projectSlug && `${projectSlug} · `}
				<RelativeTime iso={since} compact alwaysRelative />
			</span>
			{detail && (
				<span className="col-span-2 col-start-1 truncate text-[12px] text-text-2 sm:col-span-1 sm:col-start-2">
					{detail}
				</span>
			)}
		</>
	);
}

/** A task with asks the admin has not viewed. It opens the oldest of them. */
export function AskGroupRow({
	group,
	showProject = false,
	testId,
}: {
	group: AdminAskGroup;
	showProject?: boolean;
	testId: string;
}) {
	const i18n = useI18n();
	const { t, plural } = i18n;
	const line = askLine(group.latest, i18n);
	return (
		<Link {...askLink(group)} className={ROW_CLASS} data-testid={testId}>
			<RowBody
				tag={<Badge color="accent">{plural('ask.count', group.unread_count)}</Badge>}
				detail={line && t('needsYou.askLine', { who: group.latest.author_display_name, ask: line })}
				projectSlug={showProject ? group.project_slug : undefined}
				since={group.oldest_unread_at ?? group.latest.created_at}
			>
				<span className="mr-2 font-mono text-[12px] text-text-3">{group.task_identifier}</span>
				{group.task_title}
			</RowBody>
		</Link>
	);
}

/**
 * A pending approval. It opens the inbox, where it is resolved - except a
 * run-failure notice, which has nothing to approve and opens the run that
 * stopped.
 */
export function ApprovalRow({
	approval,
	projectSlug,
	showProject = false,
	testId,
}: {
	approval: Omit<ProjectDashboardApproval, 'payload_kind'> & {
		payload_kind?: string | null;
		payload?: Record<string, unknown>;
	};
	/** Null when the approval names no project; it then opens the global inbox. */
	projectSlug: string | null;
	showProject?: boolean;
	testId: string;
}) {
	const { t } = useI18n();
	const taskId = approval.payload_task_identifier;
	const runComment = approval.payload_run_comment_public_id;
	const body = (
		<RowBody
			tag={<Badge color="info">{t('needsYou.approvalTag')}</Badge>}
			projectSlug={showProject ? (projectSlug ?? undefined) : undefined}
			since={approval.created_at}
		>
			{t(approvalSentenceKey(approval), {
				who: approval.requested_by_name ?? t('needsYou.anAgent'),
			})}
		</RowBody>
	);
	const rowProps = { className: ROW_CLASS, 'data-testid': testId };
	if (!projectSlug) {
		return (
			<Link to="/home/inbox" {...rowProps}>
				{body}
			</Link>
		);
	}
	if (isAgentErrorApproval(approval) && taskId) {
		return (
			<Link
				to="/projects/$projectId/tasks/$taskId"
				params={{ projectId: projectSlug, taskId: taskId.toLowerCase() }}
				{...(runComment ? { hash: `comment-${runComment}` } : {})}
				{...rowProps}
			>
				{body}
			</Link>
		);
	}
	return (
		<Link to="/projects/$projectId/inbox" params={{ projectId: projectSlug }} {...rowProps}>
			{body}
		</Link>
	);
}
