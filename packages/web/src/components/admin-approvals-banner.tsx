import { Link } from '@tanstack/react-router';
import { ChevronRight, Inbox } from 'lucide-react';
import { useInboxUnreadCount } from '../hooks/use-inbox-count';
import { useI18n } from '../lib/i18n';

/**
 * Persistent banner at the top of the task list with the number of cards waiting in the admin's
 * inbox - the same count the rail badge shows. Clicking navigates to the Inbox where items are
 * resolved. Renders nothing when nothing waits, which also hides it for a user who has no inbox.
 */
export function AdminApprovalsBanner({ projectId }: { projectId: string }) {
	const { t, plural } = useI18n();
	const { data } = useInboxUnreadCount(projectId);
	const total = data?.unread ?? 0;

	if (total === 0) return null;

	return (
		<Link
			to="/projects/$projectId/inbox"
			params={{ projectId }}
			data-testid="admin-approvals-banner"
			className="mb-4 flex items-center gap-2 rounded-md bg-inverse/10 px-4 py-2 text-[13px] font-medium text-text-1 hover:bg-inverse/15 transition-colors"
		>
			<Inbox className="w-3.5 h-3.5 shrink-0" />
			<span className="min-w-0 truncate">{plural('inbox.attention', total)}</span>
			<span className="ml-auto flex items-center gap-1 shrink-0">
				<span className="hidden sm:inline">{t('needsYou.openInbox')}</span>
				<ChevronRight className="w-3.5 h-3.5" />
			</span>
		</Link>
	);
}
