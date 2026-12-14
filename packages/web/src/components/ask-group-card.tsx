import type { AdminAskGroup } from '@hezo/shared';
import { Link } from '@tanstack/react-router';
import { agentAvatarUrl } from '../lib/agent-avatar';
import { askLink } from '../lib/ask-link';
import { formatDateTime, formatRelativeTime } from '../lib/format-date';
import { Trans, useI18n } from '../lib/i18n';
import { askLine, askSentenceKey } from '../lib/inbox-row-kind';
import { Avatar, getInitials } from './ui/avatar';
import { Badge } from './ui/badge';

/** How long ago an ask was made. Always an age, never a date: the wait is the point. */
function Age({ iso }: { iso: string }) {
	return (
		<time dateTime={iso} title={formatDateTime(iso)}>
			{formatRelativeTime(iso, { alwaysRelative: true })}
		</time>
	);
}

/**
 * Everything one task has asked the admin, as one inbox card: how many asks
 * wait, for how long, and the newest in its own words. The card is a link and
 * nothing more. An ask is read by viewing it on the task, so opening the card
 * marks nothing.
 */
export function AskGroupCard({
	group,
	showTeam = false,
	archived = false,
}: {
	group: AdminAskGroup;
	showTeam?: boolean;
	/** Out of the inbox, where nothing waits on the reader however little they saw. */
	archived?: boolean;
}) {
	const i18n = useI18n();
	const { t, plural } = i18n;
	const { latest } = group;
	const unread = !archived && group.unread_count > 0;
	// The stylesheet's unlayered border colour outranks every plain border
	// utility, so the strip has to be marked important to show at all.
	const stateClass = unread
		? 'border-l-accent! bg-accent-soft shadow-sm'
		: 'border-l-transparent! opacity-65 hover:opacity-100';

	return (
		<Link
			{...askLink(group)}
			className={`block w-full rounded-md border border-l-4 border-border p-4 transition-colors hover:bg-surface-2 ${stateClass}`}
			data-testid="ask-group-card"
			data-unread={unread}
		>
			<div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs text-text-2">
				{/* Unread reads visually as the highlighted row; a screen reader has
				    no row highlight, so it gets the word. Not the filter's own
				    "Unread" - one label per row would put that text on the page a
				    dozen times over. */}
				{unread && <span className="sr-only">{t('inbox.row.unread')}</span>}
				<Badge
					color={unread ? 'accent' : 'neutral'}
					variant={unread ? 'solid' : 'tint'}
					testId="ask-group-count"
				>
					{plural('ask.count', unread ? group.unread_count : group.total_count)}
				</Badge>
				{group.has_credential_request && <Badge color="warning">{t('ask.accessTag')}</Badge>}
				{showTeam && <span>{group.team_slug}</span>}
				<span data-testid="ask-group-age">
					{unread && group.unread_count > 1 && group.oldest_unread_at ? (
						<Trans
							k="ask.ages"
							vars={{
								oldest: <Age iso={group.oldest_unread_at} />,
								latest: <Age iso={latest.created_at} />,
							}}
						/>
					) : (
						<Age iso={latest.created_at} />
					)}
				</span>
			</div>
			<div className="mb-1 flex items-center gap-1.5 text-xs text-text-1">
				<Avatar
					size="sm"
					initials={getInitials(latest.author_display_name)}
					imageUrl={
						latest.author_icon_url ??
						agentAvatarUrl({ slug: latest.author_slug, avatar_spec: latest.author_avatar_spec })
					}
				/>
				<span className="min-w-0">
					<Trans
						k={askSentenceKey(latest.content_type)}
						vars={{
							who: <span className="font-semibold">{latest.author_display_name}</span>,
							task: (
								<span className="font-medium text-accent-soft-fg">{group.task_identifier}</span>
							),
						}}
					/>
				</span>
			</div>
			<p className="line-clamp-3 break-words text-sm text-text-1">
				{askLine(latest, i18n) || group.task_title}
			</p>
		</Link>
	);
}
