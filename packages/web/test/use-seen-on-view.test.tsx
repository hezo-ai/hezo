// @vitest-environment happy-dom
// The arithmetic of "has this ask been on screen": an IntersectionObserver calls
// back only as a threshold is crossed, so a target many screens tall is seen
// only if one of them falls where it fills half the screen. The observer here
// keeps that one rule of the real thing; that the right element is watched, in a
// real layout, is proven by test/browser/task-comment-notification-read.spec.ts.

import { act, cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSeenOnView } from '../src/hooks/use-seen-on-view';

const SCREEN = 800;
/** Comfortably past the time an ask has to stay on screen. */
const LONG_ENOUGH_MS = 5000;

let scrollTo: (shown: number, height: number) => void;

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal(
		'IntersectionObserver',
		class {
			constructor(
				callback: (entries: Partial<IntersectionObserverEntry>[]) => void,
				{ threshold }: { threshold: number[] },
			) {
				let crossed = -1;
				scrollTo = (shown, height) => {
					const ratio = shown / height;
					const now = shown > 0 ? threshold.filter((t) => t <= ratio).length : 0;
					if (now === crossed) return;
					crossed = now;
					callback([
						{
							isIntersecting: shown > 0,
							intersectionRatio: ratio,
							intersectionRect: { height: shown } as DOMRectReadOnly,
							rootBounds: { height: SCREEN } as DOMRectReadOnly,
						},
					]);
				};
			}
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function Ask({ onSeen }: { onSeen: () => void }) {
	const ref = useRef<HTMLDivElement>(null);
	useSeenOnView(ref, { enabled: true, root: null, onSeen });
	return <div ref={ref}>An ask with no mention on show</div>;
}

/** Scroll an ask up from below the screen until `shown` pixels of it are on screen. */
function scrollIntoView(height: number, shown: number) {
	act(() => {
		for (let px = 0; px <= shown; px += 5) scrollTo(px, height);
		vi.advanceTimersByTime(LONG_ENOUGH_MS);
	});
}

describe('useSeenOnView', () => {
	it.each([1, 4, 12, 100])('an ask %i screens tall is seen once it fills the screen', (screens) => {
		const onSeen = vi.fn();
		render(<Ask onSeen={onSeen} />);
		scrollIntoView(screens * SCREEN, SCREEN);
		expect(onSeen).toHaveBeenCalledTimes(1);
	});

	it.each([1, 4, 12, 100])('an ask %i screens tall is not seen by its top edge', (screens) => {
		const onSeen = vi.fn();
		render(<Ask onSeen={onSeen} />);
		scrollIntoView(screens * SCREEN, SCREEN * 0.4);
		expect(onSeen).not.toHaveBeenCalled();
	});
});
