import type { MouseEvent } from 'react';
import type { TaskAsk } from '../../hooks/use-task-ask-markers';
import { useI18n } from '../../lib/i18n';
import { askLine } from '../../lib/inbox-row-kind';
import { jumpToComment } from '../comment-renderers';
import { RelativeTime } from '../ui/relative-time';

/**
 * The asks still to be seen on this task, each a jump to its comment. The list
 * keeps to a few cards' height and scrolls, so the panel below it stays in
 * reach; a viewed ask leaves and the next ones move up. Nothing when none are left.
 */
export function TaskAsksSection({
	asks,
	onJump,
}: {
	asks: TaskAsk[];
	/** Runs after a jump, so the panel holding this list can get out of the way. */
	onJump: () => void;
}) {
	const i18n = useI18n();
	const { t } = i18n;
	if (asks.length === 0) return null;

	const jump = (commentPublicId: string) => (e: MouseEvent) => {
		jumpToComment(commentPublicId)(e);
		onJump();
	};

	return (
		<div data-testid="task-asks">
			<span className="mb-1 block font-medium uppercase tracking-wider text-text-3">
				{t('tasks.asks.title')} ({asks.length})
			</span>
			<ul className="scrollbar-visible flex max-h-60 flex-col gap-1 overflow-y-auto overscroll-contain">
				{asks.map(({ ask }) => (
					<li key={ask.id}>
						<button
							type="button"
							onClick={jump(ask.comment_public_id)}
							data-testid="task-asks-item"
							className="block w-full cursor-pointer rounded-md border border-accent! bg-[color-mix(in_srgb,var(--accent)_5%,var(--surface))] p-2 text-left transition-colors hover:bg-accent-soft"
						>
							<span className="font-medium text-text-1">{ask.author_display_name}</span>{' '}
							<RelativeTime iso={ask.created_at} compact alwaysRelative className="text-text-3" />
							<span className="line-clamp-3 break-words text-text-2">{askLine(ask, i18n)}</span>
						</button>
					</li>
				))}
			</ul>
		</div>
	);
}
