import {
	buildThreadItems,
	findGroupKeyForRow,
	HeartbeatRunStatus,
	isWorkingThreadRow,
	runCancelOffersRetry,
	type TaskView,
	type ThreadFoldContext,
} from '@hezo/shared';
import { useLocation } from '@tanstack/react-router';
import { ArrowRight } from 'lucide-react';
import {
	Fragment,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { useAgentLookup } from '../../hooks/use-agent-lookup';
import {
	type Comment,
	type CommentSkeleton,
	ensureCommentBodies,
	skeletonNeedsBody,
	useCommentSkeletons,
} from '../../hooks/use-comments';
import type { TaskAskMarkers } from '../../hooks/use-task-ask-markers';
import type { Task } from '../../hooks/use-tasks';
import { useI18n } from '../../lib/i18n';
import { pinnedStripPx } from '../../lib/pinned-strip';
import { jumpToComment } from '../comment-renderers';
import { CommentRow } from './comment-row';
import { EventGroupRow } from './event-group-row';

/** How long the thread must stop scrolling before we load the bodies now on
 *  screen. A fast fling never pauses this long, so it fetches nothing. */
const DWELL_MS = 170;

type HashScrollTarget = { commentId: string | null; highlightId: string | null };

/**
 * Resolve a '#'-prefixed hash to a comment in the loaded thread.
 * `#comment-<id>` targets that comment (and highlights it); `#setup-repo`
 * targets the unresolved setup-repo action card. `commentId` is null when the
 * hash points at nothing here - no jump hash, or the row hasn't loaded yet.
 *
 * Deliberately a comment id rather than a row index: in the Conversation view
 * the rendered rows are the *folded* model, so an index into the raw thread
 * would address a different row (or none at all).
 */
function resolveHashTarget(hash: string, comments: CommentSkeleton[]): HashScrollTarget {
	if (hash.startsWith('#comment-')) {
		const targetId = hash.slice('#comment-'.length);
		// Match by public_id (the canonical anchor) first, but also accept a raw
		// UUID so legacy/internal jump hashes still resolve. Normalize the
		// highlight id back to the matched comment's public_id, which is what the
		// DOM anchor uses.
		const match = comments.find((c) => c.public_id === targetId || c.id === targetId);
		return { commentId: match?.id ?? null, highlightId: match?.public_id ?? null };
	}
	if (hash === '#setup-repo') {
		const match = comments.find((c) => {
			if (c.content_type !== 'action') return false;
			const content = typeof c.content === 'object' ? (c.content as { kind?: string }) : null;
			return content?.kind === 'setup_repo' && !c.chosen_option;
		});
		return { commentId: match?.id ?? null, highlightId: null };
	}
	return { commentId: null, highlightId: null };
}

interface CommentsSectionProps {
	task: Task;
	projectId: string;
	taskId: string;
	taskProjectSlug: string;
	scrollParent: HTMLElement | null;
	onStartReply: (comment: Comment) => void;
	/** Which rows the reader sees. Detailed renders every row, as it always has. */
	view: TaskView;
	askMarkers: TaskAskMarkers;
}

/**
 * Virtualized comments list. Manages its own task-switch scroll reset and
 * the hash-scroll logic that drives `#comment-<id>` / `#setup-repo` deep
 * links. `customScrollParent` MUST stay wired to the route's `<main>`
 * element — Virtuoso's default window-scroll mode returns 0 for
 * scrollHeight under happy-dom and disables the scroll-to-bottom button.
 */
export function CommentsSection({
	task,
	projectId,
	taskId,
	taskProjectSlug,
	scrollParent,
	onStartReply,
	view,
	askMarkers,
}: CommentsSectionProps) {
	const { t, plural } = useI18n();
	const { data: comments } = useCommentSkeletons(projectId, taskId);
	const skeletonById = useMemo(() => {
		const m = new Map<string, CommentSkeleton>();
		for (const c of comments ?? []) m.set(c.id, c);
		return m;
	}, [comments]);

	// --- Lazy body loading on scroll-dwell ---
	// The feed renders placeholders for every row up front; a row's body is fetched
	// (batched by id) only once the thread *settles* on it. During a fast scroll the
	// settle timer keeps resetting and never fires, so flinging past a section loads
	// nothing — bodies load when the user stops or scrolls slowly enough to read.
	const isScrollingRef = useRef(false);
	const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const skeletonByIdRef = useRef(skeletonById);
	skeletonByIdRef.current = skeletonById;
	const loadVisibleBodies = useCallback(() => {
		const ids: string[] = [];
		for (const commentId of visibleCommentsRef.current) {
			const c = skeletonByIdRef.current.get(commentId);
			if (c && skeletonNeedsBody(c)) ids.push(commentId);
		}
		if (ids.length) ensureCommentBodies(projectId, taskId, ids);
	}, [projectId, taskId]);
	// Debounce a load so a burst of intersection callbacks coalesces into one flush.
	const scheduleBodyFlush = useCallback(() => {
		if (isScrollingRef.current) return;
		if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
		flushTimerRef.current = setTimeout(loadVisibleBodies, 60);
	}, [loadVisibleBodies]);
	const scheduleBodyFlushRef = useRef(scheduleBodyFlush);
	scheduleBodyFlushRef.current = scheduleBodyFlush;

	// One IntersectionObserver over the thread's scroll parent says which rows are
	// on screen: Virtuoso's overscan mounts rows before they're visible, so
	// mounting alone must not load a body - only real viewport intersection.
	const observerRef = useRef<IntersectionObserver | null>(null);
	const mountedRowsRef = useRef<Map<string, HTMLElement>>(new Map());
	const visibleCommentsRef = useRef<Set<string>>(new Set());
	const observeCommentRow = useCallback((el: HTMLDivElement | null) => {
		if (!el) return;
		const commentId = el.dataset.commentId;
		if (!commentId) return;
		mountedRowsRef.current.set(commentId, el);
		observerRef.current?.observe(el);
		return () => {
			observerRef.current?.unobserve(el);
			mountedRowsRef.current.delete(commentId);
			visibleCommentsRef.current.delete(commentId);
		};
	}, []);
	useEffect(() => {
		if (typeof IntersectionObserver === 'undefined') return;
		const io = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					const commentId = (entry.target as HTMLElement).dataset.commentId;
					if (!commentId) continue;
					if (entry.isIntersecting) {
						visibleCommentsRef.current.add(commentId);
					} else {
						visibleCommentsRef.current.delete(commentId);
					}
				}
				// The visible set changed; load the on-screen bodies once bursts settle
				// (skipped mid-scroll, so a fling loads nothing).
				scheduleBodyFlushRef.current();
			},
			{ root: scrollParent ?? null },
		);
		observerRef.current = io;
		// Observe rows that mounted before the observer existed (first paint, or a
		// scroll-parent swap once <main> resolves).
		for (const el of mountedRowsRef.current.values()) io.observe(el);
		return () => {
			io.disconnect();
			observerRef.current = null;
			visibleCommentsRef.current.clear();
		};
	}, [scrollParent]);

	// Scroll-dwell gate. While the parent is actively scrolling we suppress body
	// loads; DWELL_MS after the last scroll event we mark it settled and load the
	// rows that ended up on screen. A continuous fast fling never pauses long
	// enough to fire, so it fetches nothing until the user stops.
	useEffect(() => {
		if (!scrollParent) return;
		const onScroll = () => {
			isScrollingRef.current = true;
			if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
			if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
			settleTimerRef.current = setTimeout(() => {
				isScrollingRef.current = false;
				loadVisibleBodies();
			}, DWELL_MS);
		};
		scrollParent.addEventListener('scroll', onScroll, { passive: true });
		return () => {
			scrollParent.removeEventListener('scroll', onScroll);
			if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
			if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
		};
	}, [scrollParent, loadVisibleBodies]);

	// Resolve agent comment authors to the full roster entry, so the avatar + name
	// link to the agent's page and carry the identity hover card. Reads the
	// already-cached team roster; cross-team authors (CEO / Coach) aren't in it
	// and stay unlinked.
	const { byMemberId: agentsByMemberId } = useAgentLookup(projectId);
	// The run_id whose failed run-entry comment may show a Retry button: the most
	// recent run referenced in the thread, and only when no run is currently
	// active or queued. Run comments (any outcome) and run_failed comments both
	// carry a run_id; comments arrive oldest-first, so the last match is the
	// newest run. Older failed runs — superseded by a later run, or any run while
	// one is active/queued — resolve to a different id (or null) and hide their
	// Retry button.
	const retryableRunId = useMemo<string | null>(() => {
		if (task.has_active_run) return null;
		let latest: string | null = null;
		for (const c of comments ?? []) {
			const content =
				c.content && typeof c.content === 'object'
					? (c.content as { run_id?: string; kind?: string })
					: null;
			const runId = content?.run_id;
			if (!runId) continue;
			if (
				c.content_type === 'run' ||
				(c.content_type === 'system' && content?.kind === 'run_failed')
			)
				latest = runId;
		}
		return latest;
	}, [comments, task.has_active_run]);
	// The rows a reader actually sees. In Conversation, contiguous foldable rows
	// collapse into groups; in Detailed every row comes back on its own, so the
	// two views are one feed rather than two.
	// `retryableRunId` is only the *candidate* - the newest run in the thread. The
	// Retry button also needs that run to have failed, which the row itself
	// checks against its own status. The fold rule has no per-run status, so it
	// asks the task instead: the last finished run's outcome is exactly the
	// missing half. Without it a *succeeded* latest run would sit unfolded
	// offering nothing to act on.
	const lastRunFailed =
		task.last_run_status === HeartbeatRunStatus.Failed ||
		task.last_run_status === HeartbeatRunStatus.TimedOut ||
		(task.last_run_status === HeartbeatRunStatus.Cancelled &&
			runCancelOffersRetry(task.last_run_cancel_reason));
	// Every ask met this visit, seen ones too: folding a notice away the moment it
	// is read would take it from under the reader.
	const askingRowIds = useMemo(
		() => new Set(askMarkers.asks.map((a) => a.ask.comment_id)),
		[askMarkers.asks],
	);
	const foldCtx = useMemo<ThreadFoldContext>(
		() => ({
			activeRunId: task.active_run?.id ?? null,
			retryableRunId: lastRunFailed ? retryableRunId : null,
			askingRowIds,
		}),
		[task.active_run?.id, lastRunFailed, retryableRunId, askingRowIds],
	);
	const items = useMemo(
		() => buildThreadItems(comments ?? [], view, foldCtx),
		[comments, view, foldCtx],
	);
	// Group keys are derived from their first row's id, so an expanded group keeps
	// its state across a refetch and as later events join it.
	const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
	const toggleGroup = useCallback((key: string) => {
		setExpandedGroups((prev) => {
			const next = new Set(prev);
			if (!next.delete(key)) next.add(key);
			return next;
		});
	}, []);

	const virtuosoRef = useRef<VirtuosoHandle>(null);
	const listContainerRef = useRef<HTMLDivElement>(null);
	const [highlightedCommentId, setHighlightedCommentId] = useState<string | null>(null);
	const lastResetTaskIdRef = useRef<string | null>(null);
	// Deep-link scroll. `hashTarget` is the '#'-prefixed hash we want to scroll
	// to, written from two sources (router navigations + raw window hash changes)
	// so it stays correct under both browser and memory history. It drives the
	// executor effect; `lastScrolledHashRef` records what we last scrolled to so a
	// WebSocket comments refetch can't yank the viewport back. `jumpRef` holds the
	// jump under way, so a refetch that lands in the middle of it resumes it.
	const routerHash = useLocation({ select: (l) => l.hash });
	const [hashTarget, setHashTarget] = useState<string>(() =>
		typeof window !== 'undefined' ? window.location.hash : '',
	);
	const lastScrolledHashRef = useRef<string | null>(null);
	const jumpRef = useRef<{
		hash: string;
		attempt: number;
		landedStreak: number;
		nextAt: number;
	} | null>(null);

	useLayoutEffect(() => {
		if (!scrollParent) return;
		if (lastResetTaskIdRef.current === taskId) return;
		const hash = typeof window !== 'undefined' ? window.location.hash : '';
		const hasJumpHash = hash.startsWith('#comment-') || hash === '#setup-repo';
		if (!hasJumpHash) scrollParent.scrollTop = 0;
		lastResetTaskIdRef.current = taskId;
	}, [taskId, scrollParent]);

	// Router navigations carry the deep-link hash here — `navigate({ hash })` from
	// the mention card, approval modal, and run-detail link. Reading it off the
	// router (rather than `window.location`) makes it reactive in both browser and
	// memory history, so it fires on a fresh cross-page mount and on same-task
	// re-navigation alike. `location.hash` has no leading '#'.
	useEffect(() => {
		if (routerHash) setHashTarget(`#${routerHash}`);
	}, [routerHash]);

	// The in-page `jumpToComment` helper changes the hash with a raw `pushState`
	// plus a dispatched `hashchange` (bypassing the router); browser back/forward
	// fires `popstate`. Catch both so those jumps still drive the executor.
	useEffect(() => {
		if (typeof window === 'undefined') return;
		// An explicit jump always moves, even to the comment the last one landed on.
		const onHashChange = () => {
			lastScrolledHashRef.current = null;
			setHashTarget(window.location.hash);
		};
		window.addEventListener('hashchange', onHashChange);
		window.addEventListener('popstate', onHashChange);
		return () => {
			window.removeEventListener('hashchange', onHashChange);
			window.removeEventListener('popstate', onHashChange);
		};
	}, []);

	// Execute the deep-link scroll once we have a hash target AND comments are
	// loaded AND Virtuoso has its scroll parent. Re-runs as rows stream in
	// (`comments`) and when the hash changes (`hashTarget`). Decoupling the
	// intent (hashTarget) from execution is what makes this survive a fresh
	// cross-page mount, StrictMode's double-invoke, comment caching, and refetch.
	useEffect(() => {
		if (!comments || comments.length === 0) return;
		if (!scrollParent) return;
		if (typeof window === 'undefined') return;

		const { commentId, highlightId } = resolveHashTarget(hashTarget, comments);
		// Nothing to jump to, or we already handled this exact hash. The dedupe
		// guard stops a WebSocket comments refetch (fresh array reference, same
		// consumed hash) from re-yanking the viewport while the user reads.
		if (!commentId || lastScrolledHashRef.current === hashTarget) return;

		// A deep link can land inside a folded group, whose rows are not in the DOM
		// while it is collapsed. Expand it first and let this effect re-run - the
		// hash is not marked consumed yet, so the scroll happens on the next pass
		// with the target mounted.
		const groupKey = findGroupKeyForRow(items, commentId);
		if (groupKey && !expandedGroups.has(groupKey)) {
			toggleGroup(groupKey);
			return;
		}

		// Index into the rendered rows: the row itself, or the group holding it.
		const idx = items.findIndex((item) =>
			item.kind === 'row' ? item.row.id === commentId : item.key === groupKey,
		);
		if (idx < 0) return;

		// A deep link jumps straight to a row the user hasn't dwelled on, so load its
		// body eagerly — otherwise the placeholder→body height change lands mid-anchor
		// and shifts the target out from under the viewport.
		const target = comments.find((c) => c.id === commentId);
		if (target && skeletonNeedsBody(target)) ensureCommentBodies(projectId, taskId, [target.id]);

		const consumedHash = hashTarget;
		const timers: ReturnType<typeof setTimeout>[] = [];
		// Headroom left above the landed comment: matches the rows' scroll margin,
		// which `scrollIntoView({ block: 'start' })` honours, and the wake-the-list
		// pre-scroll below.
		const headroom = pinnedStripPx();
		let settled = false;

		// The live DOM node we're aiming at: the highlighted comment, or the
		// unresolved setup-repo card for `#setup-repo` (which has no highlight).
		const targetEl = (): HTMLElement | null =>
			highlightId
				? document.getElementById(`comment-${highlightId}`)
				: (listContainerRef.current?.querySelector<HTMLElement>('[data-setup-repo-anchor]') ??
					null);

		// Stop re-anchoring and consume the hash. Runs once — on natural settle or
		// the moment the user takes over scrolling. Aborting the signal removes the
		// input listeners; stripping the hash keeps a reload from re-jumping. The
		// `__root` shell no longer resets scroll on a hash-only change, so this
		// replaceState can't bounce the viewport to the top.
		const inputAbort = new AbortController();
		const finish = () => {
			if (settled) return;
			settled = true;
			for (const t of timers) clearTimeout(t);
			inputAbort.abort();
			lastScrolledHashRef.current = consumedHash;
			jumpRef.current = null;
			if (window.location.hash === consumedHash) {
				window.history.replaceState(null, '', window.location.pathname + window.location.search);
			}
			// The jump is spent. Clearing it is what lets the same comment be the next
			// target too - a state that already holds the hash would not change.
			setHashTarget((prev) => (prev === consumedHash ? '' : prev));
		};

		// Never fight the user: the first real scroll *intent* aborts the
		// re-anchor loop. Listen for input events (wheel / touch / scroll keys),
		// NOT `scroll` — our own programmatic scrolls and Virtuoso's height
		// adjustments fire `scroll` too and must not self-abort.
		const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' ']);
		const isEditable = (t: EventTarget | null): boolean =>
			t instanceof HTMLElement &&
			(t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA');
		scrollParent.addEventListener('wheel', finish, { passive: true, signal: inputAbort.signal });
		scrollParent.addEventListener('touchmove', finish, {
			passive: true,
			signal: inputAbort.signal,
		});
		window.addEventListener(
			'keydown',
			(e) => {
				if (!isEditable(e.target) && SCROLL_KEYS.has(e.key)) finish();
			},
			{ signal: inputAbort.signal },
		);

		// Virtuoso with `customScrollParent` only mounts items once its container
		// intersects the parent's viewport. On a fresh task page the comments list
		// starts far below the fold, so its IntersectionObserver never fires, no
		// row exists in the DOM, and `scrollToIndex` has nothing to land on. Scroll
		// the list container into view first to wake it and start mounting rows. A
		// jump being resumed has already done this.
		const scrollDelays = [16, 150, 400, 800, 1500];
		if (jumpRef.current?.hash !== consumedHash) {
			jumpRef.current = {
				hash: consumedHash,
				attempt: 0,
				landedStreak: 0,
				nextAt: performance.now() + scrollDelays[0],
			};
		}
		const jump = jumpRef.current;
		if (jump.attempt === 0 && listContainerRef.current) {
			const listTop = listContainerRef.current.getBoundingClientRect().top;
			const parentTop = scrollParent.getBoundingClientRect().top;
			const offset = scrollParent.scrollTop + listTop - parentTop;
			scrollParent.scrollTo({ top: Math.max(0, offset - headroom), behavior: 'auto' });
		}

		// Re-anchor the target to the TOP of the viewport (not centred), absorbing
		// post-mount height growth (LazyMount run comments, async log bodies) that
		// would otherwise leave a single scroll short. Each tick mounts the row via
		// Virtuoso (`align: 'start'`), then fine-tunes against its real rendered
		// position; the row's scroll margin provides the headroom. The loop self-
		// terminates once the row has held its spot for two consecutive ticks, or
		// when the budget runs out — so it doesn't keep yanking the viewport.
		//
		// Comments change under a jump: bodies load, rows stream in, and StrictMode
		// runs setup -> cleanup -> setup. Each re-run of this effect cancels the
		// pending tick, so the loop's progress lives in `jump` and the next setup
		// picks it up where it stopped, at the time the tick was due. Only settling
		// marks the hash consumed.
		const schedule = () => {
			timers.push(setTimeout(step, Math.max(0, jump.nextAt - performance.now())));
		};
		const step = () => {
			if (settled) return;
			// Virtuoso finishes this scroll on later frames, after the fine-tuning below,
			// so it is given the same headroom: both must aim at one position.
			virtuosoRef.current?.scrollToIndex({ index: idx, align: 'start', offset: -headroom });
			const el = targetEl();
			el?.scrollIntoView({ block: 'start', behavior: 'auto' });

			const top = el
				? el.getBoundingClientRect().top - scrollParent.getBoundingClientRect().top
				: null;
			jump.landedStreak = top !== null && Math.abs(top - headroom) <= 8 ? jump.landedStreak + 1 : 0;
			jump.attempt += 1;

			if (jump.landedStreak >= 2 || jump.attempt >= scrollDelays.length) {
				finish();
				return;
			}
			jump.nextAt = performance.now() + scrollDelays[jump.attempt];
			schedule();
		};
		schedule();

		if (highlightId) setHighlightedCommentId(highlightId);

		return () => {
			inputAbort.abort();
			for (const t of timers) clearTimeout(t);
		};
	}, [comments, scrollParent, hashTarget, projectId, taskId, items, expandedGroups, toggleGroup]);

	// Fade the deep-link highlight a couple seconds after it lands. Keyed on the
	// highlighted id (not the scroll timers) so a comments refetch mid-scroll
	// can't cancel the fade and strand the ring on screen.
	useEffect(() => {
		if (!highlightedCommentId) return;
		const t = setTimeout(() => setHighlightedCommentId(null), 5000);
		return () => clearTimeout(t);
	}, [highlightedCommentId]);

	// "Next" walks the asks in order from the last one jumped to, then starts over.
	const lastJumpedAskRef = useRef(-1);
	useEffect(() => {
		if (!highlightedCommentId) return;
		const landed = askMarkers.asks.findIndex(
			(a) => a.ask.comment_public_id === highlightedCommentId,
		);
		if (landed >= 0) lastJumpedAskRef.current = landed;
	}, [highlightedCommentId, askMarkers.asks]);
	// "Next" goes away with the last ask. Keyboard focus that was on it moves to the
	// heading beside it rather than being lost.
	const headingRef = useRef<HTMLHeadingElement>(null);
	const nextHadFocusRef = useRef(false);
	const asksLeft = askMarkers.unseen.length;
	useLayoutEffect(() => {
		if (asksLeft > 0 || !nextHadFocusRef.current) return;
		nextHadFocusRef.current = false;
		headingRef.current?.focus({ preventScroll: true });
	}, [asksLeft]);

	const jumpToNextAsk = (e: React.MouseEvent) => {
		const { asks, unseen } = askMarkers;
		const next = asks.find((a, i) => i > lastJumpedAskRef.current && !a.seen) ?? unseen[0];
		if (next) jumpToComment(next.ask.comment_public_id)(e);
	};

	const renderComment = (c: CommentSkeleton) => (
		<CommentRow
			ask={askMarkers.byCommentId.get(c.id)}
			markAskSeen={askMarkers.markSeen}
			scrollParent={scrollParent}
			comment={c}
			comments={comments ?? []}
			projectId={projectId}
			taskProjectSlug={taskProjectSlug}
			taskId={taskId}
			retryableRunId={retryableRunId}
			isHighlighted={highlightedCommentId === c.public_id}
			agentsByMemberId={agentsByMemberId}
			observeCommentRow={observeCommentRow}
			onStartReply={onStartReply}
			working={isWorkingThreadRow(c, foldCtx)}
		/>
	);

	// The badge counts what it says it counts: the rows on screen, with the folded
	// ones tallied beside it. Counting here rather than in the route is what keeps
	// the two numbers and the feed reading from one row model.
	const visibleCount = items.filter((i) => i.kind === 'row').length;
	const foldedCount = (comments?.length ?? 0) - visibleCount;

	return (
		<div ref={listContainerRef} className="mb-4" data-testid="comments-list">
			{/* Pinned under the breadcrumb while this visit has asks to walk, so "Next"
			    stays in reach down a long thread. */}
			<div
				className={`mb-2 flex items-center gap-1.5 py-1 ${
					askMarkers.asks.length > 0
						? 'sticky top-[calc(var(--container-banner-h,0px)_+_2.5rem)] z-[5] bg-bg'
						: ''
				}`}
			>
				<h3
					ref={headingRef}
					tabIndex={-1}
					className="shrink-0 text-[13px] text-text-1 font-medium outline-none"
				>
					Comments
				</h3>
				<span
					className="shrink-0 bg-surface-2 px-[7px] py-px rounded-full text-[11px] text-text-2"
					data-testid="thread-comment-count"
				>
					{visibleCount}
				</span>
				{foldedCount > 0 && (
					<span
						className="min-w-0 truncate text-[11px] text-text-3"
						data-testid="thread-folded-count"
					>
						{`+ ${plural('thread.group.events', foldedCount)}`}
					</span>
				)}
				{askMarkers.asks.length > 0 && (
					<span className="sr-only" role="status">
						{plural('ask.count', asksLeft)}
					</span>
				)}
				{asksLeft > 0 && (
					<button
						type="button"
						onClick={jumpToNextAsk}
						onFocus={() => {
							nextHadFocusRef.current = true;
						}}
						onBlur={(e) => {
							// Taken off the page it blurs too; only a move elsewhere counts.
							if (e.relatedTarget) nextHadFocusRef.current = false;
						}}
						data-testid="ask-next"
						className="ml-1.5 inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-accent-soft px-3 py-1 text-[12px] font-medium text-accent-soft-fg hover:underline"
					>
						<span className="tabular-nums">{plural('ask.count', asksLeft)}</span>
						<span aria-hidden="true">·</span>
						{t('tasks.asks.next')}
						<ArrowRight className="h-3 w-3" aria-hidden="true" />
					</button>
				)}
			</div>
			{scrollParent && (
				<Virtuoso
					ref={virtuosoRef}
					customScrollParent={scrollParent}
					data={items}
					computeItemKey={(_, item) => item.key}
					defaultItemHeight={120}
					increaseViewportBy={{ top: 600, bottom: 600 }}
					itemContent={(_, item) =>
						item.kind === 'row' ? (
							renderComment(item.row)
						) : (
							<EventGroupRow
								summary={item.summary}
								expanded={expandedGroups.has(item.key)}
								onToggle={() => toggleGroup(item.key)}
							>
								{item.rows.map((row) => (
									<Fragment key={row.id}>{renderComment(row)}</Fragment>
								))}
							</EventGroupRow>
						)
					}
				/>
			)}
		</div>
	);
}
