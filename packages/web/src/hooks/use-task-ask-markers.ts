import type { AdminMentionItem } from '@hezo/shared';
import { useCallback, useMemo, useState } from 'react';
import { useMarkAskRead, useTaskAsks } from './use-ask-groups';

/** One ask on the open task, as the reader meets it during this visit. */
export interface TaskAsk {
	ask: AdminMentionItem;
	/** Its place among the visit's asks, counted from one. Never renumbered. */
	number: number;
	seen: boolean;
}

export interface TaskAskMarkers {
	/** Every ask met this visit, seen ones included, oldest first. */
	asks: TaskAsk[];
	unseen: TaskAsk[];
	byCommentId: Map<string, TaskAsk>;
	markSeen: (ask: AdminMentionItem) => void;
}

/**
 * The asks a reader has to get through on one task. An ask that was unseen when
 * the visit began keeps its number, and its space in the thread, until the visit
 * ends: viewing one must not renumber the rest or reflow the text being read.
 *
 * Call it from a component that remounts per task, which is what ends a visit.
 */
export function useTaskAskMarkers(projectSlug: string, taskId: string): TaskAskMarkers {
	const { data, isFetchedAfterMount } = useTaskAsks(projectSlug, taskId);
	const { mutate } = useMarkAskRead();
	const [met, setMet] = useState<AdminMentionItem[]>([]);
	const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());

	// A cached list can still hold asks an earlier visit viewed, and would number
	// them, so numbering waits for this visit's own read.
	const current = isFetchedAfterMount ? data : undefined;
	const arrived = (current ?? []).filter((ask) => !met.some((m) => m.id === ask.id));
	if (arrived.length > 0) setMet([...met, ...arrived]);

	const markSeen = useCallback(
		(ask: AdminMentionItem) => {
			setSeen((prev) => new Set(prev).add(ask.id));
			mutate(
				{ projectSlug: ask.project_slug, askId: ask.id },
				{
					onError: () =>
						setSeen((prev) => {
							const next = new Set(prev);
							next.delete(ask.id);
							return next;
						}),
				},
			);
		},
		[mutate],
	);

	return useMemo(() => {
		// Gone from the server's list means viewed somewhere else.
		const unread = new Set((current ?? []).map((ask) => ask.id));
		const asks = met.map((ask, i) => ({
			ask,
			number: i + 1,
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
