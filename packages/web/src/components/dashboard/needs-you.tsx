import type { ProjectNeedsYou } from '@hezo/shared';
import { Link } from '@tanstack/react-router';
import { Inbox } from 'lucide-react';
import { useI18n } from '../../lib/i18n';
import { ApprovalRow, AskGroupRow } from '../needs-you-rows';
import { Card } from '../ui/card';

/**
 * What waits on the reader: the unread cards of the project inbox, so "Open inbox" lands on
 * what this just listed and an item leaves the dashboard once viewed.
 *
 * First band after the metrics because it is the one thing on the page that is blocked on a human
 * rather than simply informative.
 */
export function NeedsYou({
	projectId,
	needsYou,
}: {
	projectId: string;
	needsYou: ProjectNeedsYou | undefined;
}) {
	const { t, plural } = useI18n();

	if (!needsYou || needsYou.card_count === 0) {
		return (
			<section data-testid="dashboard-needs-you">
				<div className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-[13px]">
					<Inbox className="h-3.5 w-3.5 shrink-0 text-text-3" aria-hidden="true" />
					<span className="font-medium text-text-1">{t('dashboard.metric.needsYou')}</span>
					{needsYou && <span className="text-text-3">· {t('inbox.empty.allClear.title')}</span>}
				</div>
			</section>
		);
	}

	const { ask_groups, approvals, card_count, task_count, ask_count } = needsYou;
	const approvalCount = card_count - task_count;
	const summary = [
		task_count > 0 &&
			t('needsYou.asksOnTasks', {
				asks: plural('ask.count', ask_count),
				tasks: plural('needsYou.tasks', task_count),
			}),
		approvalCount > 0 && plural('needsYou.approvals', approvalCount),
	]
		.filter(Boolean)
		.join(' · ');

	return (
		<section data-testid="dashboard-needs-you">
			<div className="mb-2 flex flex-wrap items-center gap-2">
				<Inbox className="h-4 w-4 shrink-0 text-text-3" aria-hidden="true" />
				<h2 className="text-[12.5px] font-medium text-text-1">{t('dashboard.metric.needsYou')}</h2>
				<span className="text-[12px] tabular-nums text-text-3">{summary}</span>
				<Link
					to="/projects/$projectId/inbox"
					params={{ projectId }}
					className="ml-auto text-[11px] text-info-soft-fg hover:underline"
				>
					{t('needsYou.openInbox')}
				</Link>
			</div>
			<Card className="divide-y divide-border overflow-hidden p-0">
				{ask_groups.map((group) => (
					<AskGroupRow key={group.task_id} group={group} testId="dashboard-needs-you-row" />
				))}
				{approvals.map((approval) => (
					<ApprovalRow
						key={approval.id}
						approval={approval}
						projectSlug={projectId}
						testId="dashboard-needs-you-row"
					/>
				))}
			</Card>
		</section>
	);
}
