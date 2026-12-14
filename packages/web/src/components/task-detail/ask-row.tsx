import { type ReactNode, useRef } from 'react';
import { useSeenOnView } from '../../hooks/use-seen-on-view';
import type { TaskAsk, TaskAskMarkers } from '../../hooks/use-task-ask-markers';
import { useI18n } from '../../lib/i18n';

interface AskRowProps {
	ask: TaskAsk;
	/** The comment's body is on the page, so its ask can be read. */
	ready: boolean;
	scrollParent: HTMLElement | null;
	markSeen: TaskAskMarkers['markSeen'];
	children: ReactNode;
}

/** A comment that asks the admin something, watched until the ask has been read. */
export function AskRow({ ask, ready, scrollParent, markSeen, children }: AskRowProps) {
	const rowRef = useRef<HTMLDivElement>(null);
	useSeenOnView(rowRef, {
		enabled: ready && !ask.seen,
		root: scrollParent,
		mentionIndex: ask.ask.mention_index,
		onSeen: () => markSeen(ask.ask),
	});

	return (
		<div ref={rowRef} data-testid="ask-row" data-ask-seen={ask.seen}>
			{children}
		</div>
	);
}

/**
 * Marks a comment whose ask is still to be read. Its margin takes back the
 * height it has over a line of text, so a header is as tall with it as without.
 */
export function AskMarker() {
	const { t } = useI18n();
	return (
		<span
			role="img"
			aria-label={t('tasks.asks.marker')}
			title={t('tasks.asks.marker')}
			data-testid="ask-marker"
			className="-my-0.5 grid h-5 w-5 shrink-0 select-none place-items-center rounded-full bg-accent-solid text-[12px] font-semibold leading-none text-accent-solid-fg"
		>
			@
		</span>
	);
}
