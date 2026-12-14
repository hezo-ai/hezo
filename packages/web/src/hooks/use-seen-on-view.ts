import { type RefObject, useEffect, useRef } from 'react';
import { pinnedStripPx } from '../lib/pinned-strip';

/** How long an ask's line stays on screen before it counts as seen. A fast scroll never waits this long. */
const SEEN_AFTER_MS = 800;
const SEEN_RATIO = 0.5;

/**
 * The observer reports only as one of these is crossed. Each is a fixed share of
 * the one before, so a target of any height crosses one soon after it fills half
 * the screen, however small a part of it that is.
 */
const THRESHOLD_STEP = 0.9;
const THRESHOLDS = [0, SEEN_RATIO, ...Array.from({ length: 80 }, (_, i) => THRESHOLD_STEP ** i)];

/**
 * The part of a comment a reader has to reach for its ask to count as seen: the
 * mention that opens the question, which can sit well below the comment's
 * header. Null while that mention is inside collapsed details, where nobody can
 * read it. A comment that asks without a mention - a credential request, a
 * system notice - counts as a whole.
 */
function askTarget(row: HTMLElement, mentionIndex: number | null): HTMLElement | null {
	if (mentionIndex === null) return row;
	const mentions = row.querySelectorAll<HTMLElement>('[data-admin-ask]');
	const asking = mentions[mentionIndex];
	if (asking) return asking;
	if (row.querySelector('[data-details-hidden]')) return null;
	return mentions[mentions.length - 1] ?? row;
}

/**
 * Call `onSeen` once the ask inside `rowRef` has stayed on screen, in a visible
 * tab, long enough to read. Pass `enabled: false` while the comment's body is
 * still loading, so a placeholder is never taken for the ask.
 */
export function useSeenOnView(
	rowRef: RefObject<HTMLElement | null>,
	{
		enabled,
		root,
		mentionIndex,
		onSeen,
	}: {
		enabled: boolean;
		root: HTMLElement | null;
		/** Which `@admin` in the comment holds the ask, or null when none does. */
		mentionIndex: number | null;
		onSeen: () => void;
	},
): void {
	const onSeenRef = useRef(onSeen);
	onSeenRef.current = onSeen;

	useEffect(() => {
		const row = rowRef.current;
		if (!enabled || !row || typeof IntersectionObserver === 'undefined') return;

		let target: HTMLElement | null = null;
		let onScreen = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const update = () => {
			const reading = onScreen && document.visibilityState !== 'hidden';
			if (!reading) {
				clearTimeout(timer);
				timer = undefined;
			} else if (timer === undefined) {
				timer = setTimeout(() => onSeenRef.current(), SEEN_AFTER_MS);
			}
		};

		const observer = new IntersectionObserver(
			(entries) => {
				const entry = entries[entries.length - 1];
				// A target taller than the screen can never show half of itself, so
				// filling half the screen counts as well.
				const fillsScreen =
					entry.rootBounds !== null &&
					entry.intersectionRect.height >= entry.rootBounds.height * SEEN_RATIO;
				onScreen = entry.isIntersecting && (entry.intersectionRatio >= SEEN_RATIO || fillsScreen);
				update();
			},
			{
				root,
				// A line under the pinned bars is not on screen.
				rootMargin: `-${pinnedStripPx()}px 0px 0px 0px`,
				threshold: THRESHOLDS,
			},
		);

		// The mention can be replaced while the comment is on screen: names resolve,
		// or the reader opens the collapsed details. Follow it.
		const follow = () => {
			const next = askTarget(row, mentionIndex);
			if (next === target) return;
			if (target) observer.unobserve(target);
			target = next;
			onScreen = false;
			update();
			if (next) observer.observe(next);
		};
		follow();
		const mutations = new MutationObserver(follow);
		mutations.observe(row, { childList: true, subtree: true });
		document.addEventListener('visibilitychange', update);

		return () => {
			clearTimeout(timer);
			observer.disconnect();
			mutations.disconnect();
			document.removeEventListener('visibilitychange', update);
		};
	}, [rowRef, enabled, root, mentionIndex]);
}
