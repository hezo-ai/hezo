import type { AdminMentionItem } from '@hezo/shared';
import { useCallback, useMemo, useRef, useState } from 'react';
import { useMarkAskRead, useTaskAsks } from './use-ask-groups';

/** How long a failed "seen" waits before the ask may be marked again. Doubles each time it fails. */
const RETRY_AFTER_MS = 5_000;
const MAX_RETRY_AFTER_MS = 5 * 60_000;

/** One ask on the open task, as the reader meets it during this visit. */
export interface TaskAsk {
	ask: AdminMentionItem;
	seen: boolean;
}

export interface TaskAskMarkers {
	/** Every ask met this visit, seen ones included, oldest first. Viewing one moves none. */
	asks: TaskAsk[];
	unseen: TaskAsk[];
	byCommentId: Map<string, TaskAsk>;
	markSeen: (ask: AdminMentionItem) => void;
}

/**
 * The asks a reader has to get through on one task. An ask that was unseen when
 * the visit began keeps its place in the order until the visit ends, so walking
 * them one by one neither skips nor repeats as they are viewed.
 *
 * Call it from a component that remounts per task, which is what ends a visit.
 */
export function useTaskAskMarkers(projectSlug: string, taskId: string): TaskAskMarkers {
	const { data, isFetchedAfterMount } = useTaskAsks(projectSlug, taskId);
	const { mutate } = useMarkAskRead();
	const [met, setMet] = useState<AdminMentionItem[]>([]);
	const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
	const failuresRef = useRef(new Map<string, number>());

	// A cached list can still hold asks an earlier visit viewed, and would mark
	// them, so marking waits for this visit's own read.
	const current = isFetchedAfterMount ? data : undefined;
	const arrived = (current ?? []).filter((ask) => !met.some((m) => m.id === ask.id));
	if (arrived.length > 0) setMet([...met, ...arrived]);

	const markSeen = useCallback(
		(ask: AdminMentionItem) => {
			setSeen((prev) => new Set(prev).add(ask.id));
			mutate(
				{ projectSlug: ask.project_slug, askId: ask.id },
				{
					onError: () => {
						const failures = failuresRef.current.get(ask.id) ?? 0;
						failuresRef.current.set(ask.id, failures + 1);
						// The reader has seen it, so the mark stays off until it is worth
						// asking the server again.
						setTimeout(
							() =>
								setSeen((prev) => {
									const next = new Set(prev);
									next.delete(ask.id);
									return next;
								}),
							Math.min(RETRY_AFTER_MS * 2 ** failures, MAX_RETRY_AFTER_MS),
						);
					},
				},
			);
		},
		[mutate],
	);

	return useMemo(() => {
		// Gone from the server's list means viewed somewhere else.
		const unread = new Set((current ?? []).map((ask) => ask.id));
		const asks = met.map((ask) => ({
			ask,
			seen: seen.has(ask.id) || !unread.has(ask.id),
		}));
		return {
			asks,
			unseen: asks.filter((a) => !a.seen),
			byCommentId: new Map(asks.map((a) => [a.ask.comment_id, a])),
			markSeen,
		};
	}, [met, seen, current, markSeen]);
}
