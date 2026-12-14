import {
	ADMIN_MENTION_SLUG,
	CAPTAIN_AGENT_SLUG,
	COMMENT_TEXT_MAX_CHARS,
	CommentContentType,
	DEFAULT_TEAM_ID,
	TERMINAL_TASK_STATUSES,
	WakeupSource,
	wsRoom,
} from '@hezo/shared';
import type { Db } from '../db/database';
import { isAdminUserSql } from '../lib/admin-sql';
import { trackBackground } from '../lib/background';
import { broadcastCommentFamilyChange, broadcastRowChange } from '../lib/broadcast';
import { coachReviewNoteSql } from '../lib/coach-review';
import {
	detectUnlinkedTeammateReferences,
	extractNotifiedSlugs,
	extractPassiveMentionSlugs,
	hasSilentAdminMention,
} from '../lib/mentions';
import { withTransaction } from '../lib/sql';
import { logger } from '../logger';
import { buildAskLine } from './ask-groups';
import { insertCommentAttachments } from './asset-ownership';
import {
	ADMIN_HOLD_NOTICE_KINDS,
	adminChoiceSql,
	adminCommentSql,
	adminSpokeAtSql,
} from './no-work-backoff';
import { insertSystemComment, recordTaskLinks, TASK_COMMENT_ROW_COLUMNS } from './task-events';
import { createWakeup } from './wakeup';
import type { WebSocketManager } from './ws';

const log = logger.child('comment-wakeups');

/**
 * The teammate slugs a mention check on `teamId` may name: every agent in that
 * team plus the HQ instance agents (CEO/Coach), which act inside every team's
 * projects (mirroring the mention-wakeup scoping), excluding `selfMemberId` so a
 * self-reference never counts, plus @admin. Shared by the create_comment
 * unlinked/passive-mention warnings and the runner's handoff-delivery net.
 */
export async function resolveWarnableSlugs(
	db: Db,
	teamId: string,
	selfMemberId: string,
): Promise<string[]> {
	const roster = await db.query<{ slug: string; human_name_slug: string | null }>(
		`SELECT ma.slug, ma.human_name_slug FROM member_agents ma
		 JOIN members m ON m.id = ma.id
		 WHERE (m.team_id = $1 OR m.team_id = $2) AND ma.id <> $3`,
		[teamId, DEFAULT_TEAM_ID, selfMemberId],
	);
	// Both handles are real: a teammate can be reached by role or by name, so the
	// detectors that read this roster have to recognise either spelling.
	return [
		...roster.rows.flatMap((r) => (r.human_name_slug ? [r.slug, r.human_name_slug] : [r.slug])),
		ADMIN_MENTION_SLUG,
	];
}

/**
 * What a comment write actually DID, reported rather than inferred.
 *
 * Every heuristic in `lib/mentions.ts` guesses whether an author *meant* to ask
 * someone; this is the complementary fact, and it needs no vocabulary at all: the
 * fan-out reports who it woke, and the passive/bare references report who was
 * named without being woken. An agent that intended an ask sees an empty `woke`
 * and can fix it without any warning having to fire.
 *
 * This is the affordance human authors already have — the composer renders a live
 * "Wake:" preview (packages/web/src/components/task-detail/comment-composer.tsx)
 * — brought to the agent-facing write path.
 */
export interface CommentWakeReceipt {
	/**
	 * Teammate slugs this comment woke. `admin` appears when the @admin inbox
	 * fan-out ran; a reply-target agent appears even with no mention text.
	 */
	woke: string[];
	/**
	 * Roster teammates the comment NAMES without waking them — a passive
	 * `@@slug`, a bare/bold name in an addressing position, or an `@admin` that
	 * only reports on contacting the admin. Deliberately not
	 * every prose occurrence of a slug: a factual receipt must not claim the
	 * author "named" someone because a role word appeared in a sentence.
	 */
	named_not_woken: string[];
	/**
	 * This comment woke nobody, names a roster teammate, and sits on a task that
	 * is still open - the stranded-handoff condition, stated at the moment it is
	 * created rather than after the turn ends.
	 *
	 * `woke` and `named_not_woken` already carry the facts; what the author has
	 * to infer from them is the consequence, and the whole failure is authors not
	 * making that inference. The aggregate check in {@link detectNoWakeExits}
	 * applies the same predicate per task once the execution is over, which is
	 * too late for the run that caused it.
	 */
	strands_handoff: boolean;
	/**
	 * The one line the admin's inbox shows for this comment. Present when the
	 * comment reached that inbox, so its author can judge the line as the admin
	 * will read it.
	 */
	admin_sees?: string;
}

export interface FireCommentWakeupsParams {
	db: Db;
	taskId: string;
	teamId: string;
	commentId: string;
	content: unknown;
	contentType: string;
	authorMemberId: string | null;
	authorUserId?: string | null;
	authorApiKeyId?: string | null;
	authorRunId?: string | null;
	effort?: string | null;
	parentCommentId?: string | null;
	wsManager?: WebSocketManager;
}

/**
 * Fan a comment out to everyone it addresses, and report who that was. The
 * returned slug list is built by the fan-out itself — recorded at the exact
 * points a wakeup is created — so a receipt can never drift from the delivery it
 * describes.
 */
export async function fireCommentWakeups(params: FireCommentWakeupsParams): Promise<string[]> {
	const {
		db,
		taskId,
		teamId,
		commentId,
		content,
		contentType,
		authorMemberId,
		authorUserId,
		authorApiKeyId,
		effort,
		parentCommentId,
		authorRunId,
		wsManager,
	} = params;

	if (contentType !== CommentContentType.Text) return [];

	const effortPayload = effort ? { effort } : {};
	const mentionedAgentIds = new Set<string>();
	const wakeupPromises: Array<Promise<unknown>> = [];
	// Recorded where each wakeup is actually created, never re-derived from the
	// text, so the receipt and the delivery cannot disagree.
	const woke: string[] = [];

	const personAuthored = !authorRunId && Boolean(authorUserId || authorApiKeyId);
	// Resolved before the mentions, so a reply that also @-mentions the agent it goes
	// to wakes that agent once, through the wake that carries the Coach note.
	const coachNote =
		parentCommentId && personAuthored
			? await resolveCoachNoteReply(db, taskId, parentCommentId)
			: null;

	for (const slug of extractNotifiedSlugs(content)) {
		if (slug === ADMIN_MENTION_SLUG) {
			woke.push(ADMIN_MENTION_SLUG);
			await fireAdminMention({
				db,
				teamId,
				taskId,
				commentId,
				authorUserId: authorUserId ?? null,
				wsManager,
			}).catch((e) => log.error('Failed to fan out @admin mention:', e));
			continue;
		}
		// Resolve against the task's team plus the HQ instance agents
		// (CEO/Coach), which act inside every team's projects. A same-team
		// agent wins over an HQ namesake. The wakeup carries the task's team,
		// so an instance agent runs scoped to this project — the run-team
		// split realigns it (see agent-runner).
		// A token matches either handle an agent answers to: its role slug or the
		// slug of its human name. Same-team still beats an HQ namesake, and within
		// a team the role slug wins over someone else's name - the set-time
		// uniqueness check stops that pair ever being created, so the tiebreak only
		// ever settles an HQ collision.
		const mentioned = await db.query<{ id: string }>(
			`SELECT ma.id FROM member_agents ma
			 JOIN members m ON m.id = ma.id
			 WHERE (ma.slug = $1 OR ma.human_name_slug = $1)
			   AND (m.team_id = $2 OR (m.team_id = $3 AND $2 <> $3))
			 ORDER BY (m.team_id <> $2), (ma.slug <> $1)
			 LIMIT 1`,
			[slug, teamId, DEFAULT_TEAM_ID],
		);
		if (mentioned.rows.length === 0) continue;
		const mentionedId = mentioned.rows[0].id;
		if (mentionedId === authorMemberId) continue;
		if (mentionedId === coachNote?.target?.id) continue;
		mentionedAgentIds.add(mentionedId);
		woke.push(slug);
		const idempotencyKey = `mention:${taskId}:${mentionedId}:${authorMemberId ?? 'admin'}`;
		wakeupPromises.push(
			createWakeup(
				db,
				mentionedId,
				teamId,
				WakeupSource.Mention,
				{
					source: WakeupSource.Mention,
					task_id: taskId,
					comment_id: commentId,
					...effortPayload,
				},
				idempotencyKey,
				authorRunId ?? null,
			).catch((e) => log.error('Failed to create mention wakeup:', e)),
		);
	}

	await Promise.all(wakeupPromises);

	if (coachNote && parentCommentId) {
		const target = await fireCoachNoteReplyWakeup({
			db,
			taskId,
			commentId,
			authorMemberId,
			parentCommentId,
			note: coachNote,
			alreadyWokenAgentIds: mentionedAgentIds,
			effortPayload,
		});
		if (target) {
			mentionedAgentIds.add(target.id);
			woke.push(target.slug);
		}
	}

	if (parentCommentId && !coachNote) {
		const repliedTo = await fireExplicitReplyWakeup({
			db,
			taskId,
			teamId,
			commentId,
			authorMemberId,
			parentCommentId,
			alreadyWokenAgentIds: mentionedAgentIds,
			effortPayload,
			authorRunId: authorRunId ?? null,
		});
		if (repliedTo) woke.push(repliedTo);
	}

	if (personAuthored) {
		const resumed = await resumeHeldTaskOnAdminReply({
			db,
			taskId,
			teamId,
			commentId,
			alreadyWokenAgentIds: mentionedAgentIds,
			effortPayload,
		});
		if (resumed) woke.push(resumed);
	}

	return Array.from(new Set(woke));
}

/**
 * Wake the assignee of a task the admin just answered a hold on.
 *
 * The handoff limit and the token ceiling hold a task until the admin replies,
 * and their notices say so. A reply to a system notice addresses nobody, so the
 * reply lifted the hold and nothing ran. When the admin comments on a task - or
 * answers a card on it - and a hold notice stands since their previous word, its
 * assignee is woken: a conversational wakeup no agent raised, which the admin's
 * word exempts from both holds. An ordinary admin comment wakes nobody new.
 *
 * `commentId` is the admin's comment, or the card they answered. Returns the
 * slug woken, or null.
 */
export async function resumeHeldTaskOnAdminReply(params: {
	db: Db;
	taskId: string;
	teamId: string;
	commentId: string;
	alreadyWokenAgentIds?: ReadonlySet<string>;
	effortPayload?: Record<string, unknown>;
}): Promise<string | null> {
	const {
		db,
		taskId,
		teamId,
		commentId,
		alreadyWokenAgentIds = new Set<string>(),
		effortPayload = {},
	} = params;
	const held = await db.query<{ assignee_id: string; slug: string }>(
		`SELECT t.assignee_id, ma.slug
		   FROM task_comments c
		   JOIN tasks t ON t.id = c.task_id
		   JOIN member_agents ma ON ma.id = t.assignee_id
		  WHERE c.id = $1
		    AND (${adminCommentSql('c', 't.team_id')} OR ${adminChoiceSql('c', 't.team_id')})
		    AND EXISTS (
		      SELECT 1 FROM task_comments n
		       WHERE n.task_id = t.id
		         AND n.content_type = $2::comment_content_type
		         AND n.content->>'kind' = ANY($3::text[])
		         AND n.created_at <= COALESCE(c.chosen_at, c.created_at)
		         AND n.created_at > COALESCE(
		               ${adminSpokeAtSql('t.id', 'COALESCE(c.chosen_at, c.created_at)')}, '-infinity'))`,
		[commentId, CommentContentType.System, [...ADMIN_HOLD_NOTICE_KINDS]],
	);
	const target = held.rows[0];
	if (!target || alreadyWokenAgentIds.has(target.assignee_id)) return null;
	await createWakeup(
		db,
		target.assignee_id,
		teamId,
		WakeupSource.Comment,
		{ source: WakeupSource.Comment, task_id: taskId, comment_id: commentId, ...effortPayload },
		`resume:${taskId}:${commentId}`,
		null,
	);
	return target.slug;
}

/**
 * Complete a receipt: pair the slugs the fan-out actually woke with the roster
 * teammates the same text names but does NOT wake. Purely structural — no ask
 * heuristic runs here, so the receipt stays true whatever the prose looks like.
 *
 * Takes the roster rather than resolving it, so a caller that already holds one
 * (every comment-write path does, for the mention advisories) adds no DB round
 * trip to produce the receipt.
 */
export function buildWakeReceipt(
	content: unknown,
	woke: string[],
	roster: string[],
	/** The task's status, when the caller already holds it. Omitted → the receipt
	 *  reports `strands_handoff: false`, since it cannot know the task is open. */
	taskStatus?: string | null,
): CommentWakeReceipt {
	const known = new Set(roster.map((s) => s.toLowerCase()));
	const wokeSet = new Set(woke.map((s) => s.toLowerCase()));
	const named = new Set<string>();
	// A passive `@@slug` is an explicit "name them, don't wake them"; a bare/bold
	// name in an addressing position is the same intent written by accident.
	for (const slug of extractPassiveMentionSlugs(content)) {
		if (known.has(slug) && !wokeSet.has(slug)) named.add(slug);
	}
	for (const slug of detectUnlinkedTeammateReferences(content, roster)) {
		if (!wokeSet.has(slug)) named.add(slug);
	}
	// Judged before the silent `@admin` joins the list: a sentence that says the
	// admin was not contacted hands nothing over.
	const namesSomeone = named.size > 0;
	if (hasSilentAdminMention(content)) named.add(ADMIN_MENTION_SLUG);
	return {
		woke: Array.from(wokeSet),
		named_not_woken: Array.from(named),
		strands_handoff:
			wokeSet.size === 0 &&
			namesSomeone &&
			taskStatus != null &&
			!(TERMINAL_TASK_STATUSES as readonly string[]).includes(taskStatus),
	};
}

/**
 * {@link buildWakeReceipt}, reading the task's status only when it can change
 * the answer - `strands_handoff` needs it solely in the case where the comment
 * woke nobody AND named someone, so the common comment costs no extra round
 * trip. A failed read degrades to `false` rather than failing the write, which
 * has already been persisted.
 */
export async function buildWakeReceiptForTask(
	db: Db,
	taskId: string,
	content: unknown,
	woke: string[],
	roster: string[],
): Promise<CommentWakeReceipt> {
	const receipt = buildWakeReceipt(content, woke, roster);
	if (receipt.woke.includes(ADMIN_MENTION_SLUG)) {
		receipt.admin_sees = buildAskLine(typeof content === 'string' ? { text: content } : content);
	}
	if (receipt.woke.length > 0 || receipt.named_not_woken.length === 0) return receipt;
	const r = await db
		.query<{ status: string }>('SELECT status::text AS status FROM tasks WHERE id = $1', [taskId])
		.catch(() => null);
	return buildWakeReceipt(content, woke, roster, r?.rows[0]?.status ?? null);
}

/** One comment considered by {@link detectNoWakeExits}. */
export interface NoWakeExitComment {
	task_id: string;
	content: unknown;
	parent_comment_id: string | null;
}

/** A task an execution left open having notified nobody while naming someone. */
export interface NoWakeExitFinding {
	taskId: string;
	identifier: string;
	/** Roster teammates named in a form that notifies no one. */
	named: string[];
}

/**
 * The structural no-wake exit check, shared by the task runner and the CEO chat.
 *
 * Every other gate in this area classifies TEXT, so each new phrasing that
 * strands a handoff needs new vocabulary. This one asks a question the system can
 * answer from its own state: did an execution end having woken NOBODY on a task
 * it left open, after naming a teammate in a form that notifies no one? That
 * combination is what a stranded handoff IS, whatever words carried it.
 *
 * It is also the only check that looks at what an execution achieved in
 * AGGREGATE - the runner's delivery net inspects only a final message, and
 * `create_comment`'s receipt only one comment at a time, so a passively-addressed
 * ask posted as a comment lives exactly in the gap between them.
 *
 * The aggregate is PER TASK, not per execution: judged execution-wide, a run that
 * woke someone on its own task could strand a handoff on another one and still
 * pass clean. Terminal tasks are skipped - nobody is expected to act next on a
 * closed task.
 *
 * `extraOutward` carries outward-facing text that belongs to a task without being
 * a comment on it (the runner's final message, on the run's own task). Its keys
 * also force those tasks to be judged even with no comment posted, which is how
 * a handoff that never left the final message is caught.
 *
 * Detection only: the caller decides where a finding is reported, and no caller
 * fabricates a wake from it. Use {@link formatNoWakeExitWarning} for the wording.
 */
export async function detectNoWakeExits(
	db: Db,
	input: {
		/** The acting agent, excluded from its own roster so a self-reference never counts. */
		selfMemberId: string;
		comments: readonly NoWakeExitComment[];
		extraOutward?: ReadonlyMap<string, readonly string[]>;
		/**
		 * The run being judged. Teammates it notified structurally - an assignment,
		 * a reassignment, a blocker it cleared - are credited RUN-WIDE and dropped
		 * from every task's `named` set: those wakes land on the recipient's own
		 * task, never on the one being judged here, so a task-scoped credit could
		 * never see them. Absent for a chat turn, which has no run.
		 */
		runId?: string | null;
	},
): Promise<NoWakeExitFinding[]> {
	const byTask = new Map<string, NoWakeExitComment[]>();
	for (const row of input.comments) {
		const bucket = byTask.get(row.task_id);
		if (bucket) bucket.push(row);
		else byTask.set(row.task_id, [row]);
	}
	for (const taskId of input.extraOutward?.keys() ?? []) {
		if (!byTask.has(taskId)) byTask.set(taskId, []);
	}
	if (byTask.size === 0) return [];

	// One read for every touched task rather than one per task, and it carries
	// team_id so a cross-team comment is warned against the right roster (an HQ
	// agent acting inside another team's project).
	const touched = await db.query<{
		id: string;
		identifier: string;
		team_id: string;
		status: string;
	}>(
		`SELECT id, identifier, team_id, status::text AS status
		 FROM tasks WHERE id = ANY($1)`,
		[Array.from(byTask.keys())],
	);

	const structurallyNotified = input.runId
		? await resolveRunStructuralWakes(db, input.runId)
		: new Set<string>();

	// Memoized per team — one call in the ordinary single-team case.
	const rosterByTeam = new Map<string, string[]>();
	const rosterFor = async (teamId: string): Promise<string[]> => {
		const cached = rosterByTeam.get(teamId);
		if (cached) return cached;
		const resolved = await resolveWarnableSlugs(db, teamId, input.selfMemberId);
		rosterByTeam.set(teamId, resolved);
		return resolved;
	};

	const findings: NoWakeExitFinding[] = [];
	for (const row of touched.rows) {
		if ((TERMINAL_TASK_STATUSES as readonly string[]).includes(row.status)) continue;
		const comments = byTask.get(row.id) ?? [];
		// A wake ON THIS TASK is an active `@`-mention or a reply (which wakes the
		// parent author). Deliberately stays per task: judged run-wide, a run that
		// woke someone here could strand a handoff on another task and pass clean.
		// A wake the run wired structurally is credited separately, below, because
		// it lands on the recipient's task rather than this one.
		const wokeSomeone = comments.some(
			(c) => extractNotifiedSlugs(c.content).length > 0 || c.parent_comment_id !== null,
		);
		if (wokeSomeone) continue;
		const outward: unknown[] = comments.map((c) => c.content);
		outward.push(...(input.extraOutward?.get(row.id) ?? []));
		const roster = await rosterFor(row.team_id);
		const named = new Set<string>();
		for (const text of outward) {
			for (const slug of extractPassiveMentionSlugs(text)) {
				if (roster.includes(slug)) named.add(slug);
			}
			for (const slug of detectUnlinkedTeammateReferences(text, roster)) named.add(slug);
		}
		// Someone this run already notified is not stranded, however the text names
		// them. Per teammate, not per task: routing work to them elsewhere answers
		// the question this check asks, which is whether anyone was left waiting.
		for (const slug of structurallyNotified) named.delete(slug);
		if (named.size === 0) continue;
		findings.push({ taskId: row.id, identifier: row.identifier, named: Array.from(named) });
	}
	return findings;
}

/**
 * Teammate handles this run notified by routing work to them rather than by
 * writing to a thread - an assignment, a reassignment, a blocker it cleared - in
 * either spelling, lowercased to match what the detectors produce.
 *
 * Mention and reply wakes are excluded even though they carry the same run id.
 * Those land on the task whose thread carried them, where `wokeSomeone` already
 * judges them per task; crediting them run-wide would let an @-mention on one
 * task excuse a handoff stranded on another, which is the hole the per-task
 * scoping exists to close.
 *
 * No status filter, deliberately. A `deferred` row is a wake parked behind a
 * blocker that fires the moment it clears - the `blocked_by` routing the shared
 * instructions name - and `coalesced`/`completed` already reached the agent.
 */
async function resolveRunStructuralWakes(db: Db, runId: string): Promise<Set<string>> {
	const r = await db.query<{ slug: string; human_name_slug: string | null }>(
		`SELECT DISTINCT ma.slug, ma.human_name_slug
		 FROM agent_wakeup_requests w
		 JOIN member_agents ma ON ma.id = w.member_id
		 WHERE w.created_by_run_id = $1
		   AND w.source <> ALL($2::wakeup_source[])`,
		[runId, [WakeupSource.Mention, WakeupSource.Reply]],
	);
	const out = new Set<string>();
	for (const row of r.rows) {
		out.add(row.slug.toLowerCase());
		if (row.human_name_slug) out.add(row.human_name_slug.toLowerCase());
	}
	return out;
}

/**
 * The warning wording for a {@link detectNoWakeExits} finding. One template, so a
 * fix reaches the run log and the chat thread alike; `subject` names the
 * execution that fell short ("this run", "This chat turn").
 */
export function formatNoWakeExitWarning(finding: NoWakeExitFinding, subject: string): string {
	const namedList = finding.named.map((s) => `**${s}**`).join(', ');
	const fixes = finding.named.map((s) => `@${s}`).join(', ');
	return (
		`${subject} woke no one on ${finding.identifier}. It named ${namedList} there ` +
		`without an active @-mention and left ${finding.identifier} open, so whoever acts ` +
		`next was never notified. If you were handing the work over, post a comment with an ` +
		`active mention (${fixes}); if you were only referring to them, no action is needed.`
	);
}

/** The refusal an agent or API caller sees for a comment over the cap. */
export function commentTooLongError(length: number): string {
	return (
		`Comment text is ${length} characters; the limit is ${COMMENT_TEXT_MAX_CHARS}. ` +
		'Nothing was posted. Upload long content as a file and attach it with attachment_ids instead of pasting it into the comment.'
	);
}

/**
 * Fit text the system posts on an agent's behalf under the comment cap.
 *
 * Only the runner's handoff-delivery path uses this: it delivers a final
 * message the agent never posted, so refusing it would lose the answer. The
 * cut keeps the start, says where the rest is, and re-appends any mention the
 * delivery exists to carry, since a mention past the cut would wake nobody.
 */
export function fitCommentForDelivery(text: string, keepMentions: readonly string[] = []): string {
	if (text.length <= COMMENT_TEXT_MAX_CHARS) return text;
	const mentions = keepMentions.map((slug) => `@${slug}`).join(' ');
	const note = `\n\n[Cut to fit the comment limit. The full message is in this run's log.]${mentions ? ` ${mentions}` : ''}`;
	return text.slice(0, COMMENT_TEXT_MAX_CHARS - note.length) + note;
}

/**
 * What a comment write hands back: enough to cite, reply to or edit the comment,
 * never the text the caller just sent.
 */
export function commentWriteAck(row: Record<string, unknown>): Record<string, unknown> {
	const content = row.content as { text?: unknown } | string | null | undefined;
	const text =
		typeof content === 'string' ? content : typeof content?.text === 'string' ? content.text : '';
	return {
		id: row.id,
		public_id: row.public_id,
		task_id: row.task_id,
		parent_comment_id: row.parent_comment_id ?? null,
		author_member_id: row.author_member_id ?? null,
		created_at: row.created_at,
		content_length: text.length,
	};
}

/** Who wrote a comment. A person has a user or an API key; an agent run has its member and run. */
export interface CommentAuthor {
	memberId: string | null;
	userId?: string | null;
	apiKeyId?: string | null;
	/** The run that wrote it, for an agent's comment. */
	runId?: string | null;
}

export interface PostCommentParams {
	db: Db;
	wsManager?: WebSocketManager;
	teamId: string;
	projectId: string;
	taskId: string;
	author: CommentAuthor;
	parentCommentId?: string | null;
	/** Text unless given; any kind a person or agent may write (not system or run). */
	contentType?: CommentContentType;
	content: Record<string, unknown>;
	effort?: string | null;
	/** Asset ids already checked with `checkProjectAssetIds`, linked in the comment's transaction. */
	attachmentIds?: readonly string[];
}

/**
 * Write a comment on a task and run every side effect a comment has - the one
 * path for a person's REST comment, an agent's `create_comment`, and the runner's
 * delivery of a stranded final message, so the three cannot drift. The comment
 * and its files land in one transaction, before anyone is woken, so a teammate
 * woken by it always finds its attachments. Then the realtime broadcasts, the
 * mention, @admin, reply and held-task wakeups, and the task links its text
 * names. Returns the inserted row (it carries `public_id`, not `search_tsv`)
 * alongside the slugs the fan-out actually woke, so a caller can report what the
 * write delivered instead of inferring it. Pair `woke` with a roster through
 * {@link buildWakeReceipt} for the full receipt.
 */
export async function postComment(params: PostCommentParams): Promise<{
	row: { id: string; public_id: string } & Record<string, unknown>;
	woke: string[];
}> {
	const {
		db,
		wsManager,
		teamId,
		projectId,
		taskId,
		author,
		parentCommentId = null,
		contentType = CommentContentType.Text,
		content,
		effort,
		attachmentIds = [],
	} = params;

	const row = await withTransaction(db, async () => {
		const r = await db.query<{ id: string; public_id: string } & Record<string, unknown>>(
			`INSERT INTO task_comments (task_id, author_member_id, author_api_key_id, author_user_id,
			                            parent_comment_id, content_type, content, created_by_run_id)
			 VALUES ($1, $2, $3, $4, $5, $6::comment_content_type, $7::jsonb, $8)
			 RETURNING ${TASK_COMMENT_ROW_COLUMNS}`,
			[
				taskId,
				author.memberId,
				author.apiKeyId ?? null,
				author.userId ?? null,
				parentCommentId,
				contentType,
				JSON.stringify(content),
				author.runId ?? null,
			],
		);
		await insertCommentAttachments(db, r.rows[0].id, attachmentIds);
		return r.rows[0];
	});
	// Realtime: notify open task pages. task_comments has no project_id column, so
	// the helper injects it for the web client's slug resolution.
	broadcastCommentFamilyChange(wsManager, teamId, projectId, 'task_comments', 'INSERT', row);
	if (attachmentIds.length > 0) {
		broadcastCommentFamilyChange(wsManager, teamId, projectId, 'comment_attachments', 'INSERT', {
			comment_id: row.id,
			asset_ids: attachmentIds,
		});
	}
	const woke = await fireCommentWakeups({
		db,
		taskId,
		teamId,
		commentId: row.id,
		content,
		contentType,
		authorMemberId: author.memberId,
		authorUserId: author.userId ?? null,
		authorApiKeyId: author.apiKeyId ?? null,
		authorRunId: author.runId ?? null,
		effort,
		parentCommentId,
		wsManager,
	});
	const text = typeof content.text === 'string' ? content.text : '';
	if (text) {
		trackBackground(
			recordTaskLinks(
				db,
				teamId,
				taskId,
				text,
				author.memberId,
				author.apiKeyId ?? null,
				wsManager,
				{ kind: 'comment', commentPublicId: row.public_id },
			).catch((e) => log.error('Failed to record task links from comment:', e)),
		);
	}
	return { row, woke };
}

/** Payload key naming the Coach review note a person's reply answered. */
export const COACH_NOTE_ID_PAYLOAD_KEY = 'coach_note_id';

interface CoachNoteReply {
	teamId: string;
	/** The assigned agent, else the team's Captain; null when the team has neither. */
	target: { id: string; slug: string } | null;
}

/**
 * A person's reply to a Coach review note goes to the work, not to the Coach.
 *
 * The note is about how the task is going; whatever the person decides in
 * answer is for the agent doing the task to act on. So the reply wakes the task's
 * assigned agent, or the team's Captain when no agent is assigned, and the Coach
 * only when the reply @-mentions it. Agents' own replies keep the ordinary reply
 * wake, because an agent answering the Coach is talking to the Coach.
 *
 * The caller resolves the target before it handles the reply's @-mentions, so a
 * mention of that agent folds into this wake and its handoff still quotes the
 * note. A parent that is not a Coach review note falls through to the ordinary
 * reply wake. The team's `wake_mentioner_on_reply` switch does not apply: it batches agents'
 * replies to their mentioner, and this wake is neither.
 */
async function resolveCoachNoteReply(
	db: Db,
	taskId: string,
	parentCommentId: string,
): Promise<CoachNoteReply | null> {
	const r = await db.query<{
		team_id: string;
		target_id: string | null;
		target_slug: string | null;
	}>(
		`SELECT t.team_id, target.id AS target_id, target.slug AS target_slug
		   FROM task_comments p
		   JOIN tasks t ON t.id = p.task_id
		   LEFT JOIN LATERAL (
		     -- The assigned agent, else the team's Captain.
		     SELECT ma.id, ma.slug FROM member_agents ma
		       JOIN members m ON m.id = ma.id
		      WHERE ma.id = t.assignee_id OR (m.team_id = t.team_id AND ma.slug = $3)
		      ORDER BY (ma.id = t.assignee_id) DESC
		      LIMIT 1
		   ) target ON true
		  WHERE p.id = $1 AND p.task_id = $2
		    AND ${coachReviewNoteSql('p', 't.assignee_id')}`,
		[parentCommentId, taskId, CAPTAIN_AGENT_SLUG],
	);
	const row = r.rows[0];
	if (!row) return null;
	return {
		teamId: row.team_id,
		target: row.target_id && row.target_slug ? { id: row.target_id, slug: row.target_slug } : null,
	};
}

/** Wake the agent a Coach note reply goes to. Returns it, or null when nobody was woken. */
async function fireCoachNoteReplyWakeup(ctx: {
	db: Db;
	taskId: string;
	commentId: string;
	authorMemberId: string | null;
	parentCommentId: string;
	note: CoachNoteReply;
	alreadyWokenAgentIds: ReadonlySet<string>;
	effortPayload: Record<string, unknown>;
}): Promise<{ id: string; slug: string } | null> {
	const { db, taskId, commentId, parentCommentId, note } = ctx;
	const target = note.target;
	if (!target || target.id === ctx.authorMemberId || ctx.alreadyWokenAgentIds.has(target.id)) {
		return null;
	}
	try {
		await createWakeup(
			db,
			target.id,
			note.teamId,
			WakeupSource.Comment,
			{
				source: WakeupSource.Comment,
				task_id: taskId,
				comment_id: commentId,
				[COACH_NOTE_ID_PAYLOAD_KEY]: parentCommentId,
				...ctx.effortPayload,
			},
			`coach-note-reply:${parentCommentId}:${commentId}`,
			null,
		);
		return target;
	} catch (e) {
		log.error('Failed to create Coach note reply wakeup:', e);
		return null;
	}
}

interface ReplyWakeupCtx {
	db: Db;
	taskId: string;
	teamId: string;
	commentId: string;
	authorMemberId: string | null;
	parentCommentId: string;
	alreadyWokenAgentIds: Set<string>;
	effortPayload: Record<string, unknown>;
	/** The run that authored the reply, so its own exit check can see this wake. */
	authorRunId: string | null;
}

/** Returns the slug of the agent woken by the reply, or null if none was. */
async function fireExplicitReplyWakeup(ctx: ReplyWakeupCtx): Promise<string | null> {
	const {
		db,
		taskId,
		teamId,
		commentId,
		authorMemberId,
		parentCommentId,
		alreadyWokenAgentIds,
		effortPayload,
		authorRunId,
	} = ctx;

	const settings = await db.query<{ wake: boolean | null }>(
		`SELECT COALESCE((settings->>'wake_mentioner_on_reply')::boolean, true) AS wake
		 FROM teams WHERE id = $1`,
		[teamId],
	);
	if (settings.rows.length === 0 || settings.rows[0].wake === false) return null;

	const parent = await db.query<{ author_member_id: string | null }>(
		'SELECT author_member_id FROM task_comments WHERE id = $1',
		[parentCommentId],
	);
	const originalAuthorId = parent.rows[0]?.author_member_id ?? null;
	if (!originalAuthorId) return null;
	if (originalAuthorId === authorMemberId) return null;
	if (alreadyWokenAgentIds.has(originalAuthorId)) return null;

	// The slug doubles as the receipt entry, so a reply-only wake (no mention text
	// anywhere) is still reported to the author as a real delivery.
	const isAgent = await db.query<{ slug: string }>('SELECT slug FROM member_agents WHERE id = $1', [
		originalAuthorId,
	]);
	if (isAgent.rows.length === 0) return null;

	const idempotencyKey = `reply:${parentCommentId}:${commentId}`;
	try {
		await createWakeup(
			db,
			originalAuthorId,
			teamId,
			WakeupSource.Reply,
			{
				source: WakeupSource.Reply,
				task_id: taskId,
				comment_id: commentId,
				triggering_comment_id: parentCommentId,
				responder_member_id: authorMemberId,
				...effortPayload,
			},
			idempotencyKey,
			authorRunId,
		);
		return isAgent.rows[0].slug;
	} catch (e) {
		log.error('Failed to create reply wakeup:', e);
		return null;
	}
}

export interface FireAdminMentionParams {
	db: Db;
	teamId: string;
	taskId: string;
	commentId: string;
	authorUserId: string | null;
	wsManager?: WebSocketManager;
}

/**
 * Fan an actionable comment out to the humans who can act on it: unread
 * `admin_mentions` rows for the team's admin users ∪ all superusers (deduped),
 * raising the inbox badge. Exported for flows that must reach an admin without
 * literal `@admin` text in a comment body (e.g. asset-deletion requests).
 */
export async function fireAdminMention(params: FireAdminMentionParams): Promise<void> {
	const { teamId, wsManager } = params;
	broadcastAdminMentions(wsManager, teamId, await insertAdminMentions(params));
}

type AdminMentionRow = Record<string, unknown>;

/**
 * Put a comment in the inbox of every admin of the team - its admins and every
 * superuser, the one definition `isAdminUserSql` gives. Teams created by the
 * CEO's create_project have no human members at all, so without the superuser
 * leg an @admin ask on them would fan out to nobody and vanish silently. The
 * author is left out: nobody is asked for what they asked for themselves.
 */
async function insertAdminMentions(params: FireAdminMentionParams): Promise<AdminMentionRow[]> {
	const { db, teamId, taskId, commentId, authorUserId } = params;
	// Driven off the two indexed sources rather than a scan of `users`: the team's
	// own admins, plus every superuser. `isAdminUserSql` stays the definition of
	// what an admin is; this only says where to look for them.
	const inserted = await db.query<AdminMentionRow>(
		`INSERT INTO admin_mentions (team_id, task_id, comment_id, user_id)
		 SELECT $1::uuid, $2::uuid, $3::uuid, u.id
		   FROM users u
		  WHERE u.id IN (
		          SELECT mu.user_id FROM member_users mu
		            JOIN members m ON m.id = mu.id
		           WHERE m.team_id = $1::uuid
		          UNION
		          SELECT su.id FROM users su WHERE su.is_superuser = true)
		    AND ${isAdminUserSql('u.id', '$1::uuid')}
		    AND u.id IS DISTINCT FROM $4::uuid
		 ON CONFLICT (comment_id, user_id) DO NOTHING
		 RETURNING *`,
		[teamId, taskId, commentId, authorUserId],
	);
	return inserted.rows;
}

function broadcastAdminMentions(
	wsManager: WebSocketManager | undefined,
	teamId: string,
	rows: AdminMentionRow[],
	action: 'INSERT' | 'DELETE' = 'INSERT',
): void {
	if (!wsManager) return;
	for (const row of rows) {
		broadcastRowChange(wsManager, wsRoom.team(teamId), 'admin_mentions', action, row);
	}
}

/** Take a comment out of every inbox that has not shown it yet. */
export async function withdrawAdminMentions(
	db: Db,
	commentId: string,
	teamId: string,
	wsManager: WebSocketManager | undefined,
): Promise<void> {
	const withdrawn = await db.query<AdminMentionRow>(
		'DELETE FROM admin_mentions WHERE comment_id = $1 AND read_at IS NULL RETURNING *',
		[commentId],
	);
	broadcastAdminMentions(wsManager, teamId, withdrawn.rows, 'DELETE');
}

export interface PostAdminNoticeParams {
	db: Db;
	teamId: string;
	taskId: string;
	/**
	 * The system comment's content. `kind` picks the renderer; `text` is the
	 * fallback every system comment carries for a surface with no renderer.
	 */
	content: { kind: string; text: string } & Record<string, unknown>;
	wsManager?: WebSocketManager;
	/**
	 * Post only when no notice of this kind stands on the task after this instant
	 * (null: none ever). Omitted, the notice is always posted.
	 */
	unlessPostedSince?: Date | null;
}

/**
 * Post a system comment that needs a person to act, and put it in the admin inbox.
 *
 * A notice that only says a person should decide reaches nobody. The inbox row
 * is what raises the badge, and it is what `outstandingAdminAskExistsSql` reads
 * as a task waiting on a person, so the comment and its inbox rows are written
 * in one transaction: a notice without its row would read as notified and never
 * reach the inbox.
 *
 * With `unlessPostedSince`, the check and the insert run under a transaction
 * lock on the task and kind. Two dispatches can hold one task at once, and a
 * check made outside the insert let both post. The lock covers two statements on
 * one row family, so it holds nothing else back.
 *
 * Returns the comment id, or null when an earlier notice already stands.
 */
export async function postAdminNotice(params: PostAdminNoticeParams): Promise<string | null> {
	const { db, teamId, taskId, content, wsManager, unlessPostedSince } = params;
	const posted = await withTransaction(db, async () => {
		if (unlessPostedSince !== undefined) {
			await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
				`admin-notice:${taskId}:${content.kind}`,
			]);
			const standing = await db.query(
				`SELECT 1 FROM task_comments
				  WHERE task_id = $1
				    AND content_type = $2::comment_content_type
				    AND content->>'kind' = $3
				    AND created_at > COALESCE($4::timestamptz, '-infinity')
				  LIMIT 1`,
				[taskId, CommentContentType.System, content.kind, unlessPostedSince],
			);
			if (standing.rows.length > 0) return null;
		}
		const row = await insertSystemComment(db, { taskId, content });
		const mentions = await insertAdminMentions({
			db,
			teamId,
			taskId,
			commentId: row.id,
			authorUserId: null,
		});
		return { row, mentions };
	});
	if (!posted) return null;
	if (wsManager) {
		broadcastRowChange(wsManager, wsRoom.team(teamId), 'task_comments', 'INSERT', posted.row);
	}
	broadcastAdminMentions(wsManager, teamId, posted.mentions);
	return posted.row.id;
}
