import { type ReactNode, useRef } from 'react';
import { useSeenOnView } from '../../hooks/use-seen-on-view';
import type { TaskAsk, TaskAskMarkers } from '../../hooks/use-task-ask-markers';
import { useI18n } from '../../lib/i18n';
import { jumpToComment } from '../comment-renderers';

interface AskRowProps {
	ask: TaskAsk;
	total: number;
	/** The comment's body is on the page, so its ask can be read. */
	ready: boolean;
	scrollParent: HTMLElement | null;
	markSeen: TaskAskMarkers['markSeen'];
	children: ReactNode;
}

/**
 * A comment that asks the admin something, with its numbered marker in a strip
 * beside it. The marker follows the comment while any of it is on screen and
 * goes once the ask is seen. The strip stays, so the text does not reflow under
 * the reader.
 */
export function AskRow({ ask, total, ready, scrollParent, markSeen, children }: AskRowProps) {
	const { t } = useI18n();
	const rowRef = useRef<HTMLDivElement>(null);
	useSeenOnView(rowRef, {
		enabled: ready && !ask.seen,
		root: scrollParent,
		onSeen: () => markSeen(ask.ask),
	});

	return (
		<div className="relative pr-10" data-testid="ask-row" data-ask-seen={ask.seen}>
			<div ref={rowRef}>{children}</div>
			{/* Stops short of the row's bottom padding, so the marker leaves with the comment. */}
			<div className="pointer-events-none absolute top-0 right-0 bottom-4 w-7">
				<button
					type="button"
					onClick={jumpToComment(ask.ask.comment_public_id)}
					disabled={ask.seen}
					aria-hidden={ask.seen}
					aria-label={t('tasks.asks.marker', { index: ask.number, total })}
					title={t('tasks.asks.marker', { index: ask.number, total })}
					data-testid="ask-marker"
					className={`sticky top-[calc(var(--container-banner-h,0px)_+_5rem)] grid h-7 w-7 place-items-center rounded-full bg-accent-solid text-[13px] font-semibold tabular-nums text-accent-solid-fg shadow-md transition-[opacity,transform] duration-300 motion-reduce:transition-none ${
						ask.seen ? 'scale-50 opacity-0' : 'pointer-events-auto cursor-pointer'
					}`}
				>
					{ask.number}
				</button>
			</div>
		</div>
	);
}
