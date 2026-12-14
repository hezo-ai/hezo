import {
	type AdminAskGroup,
	type AdminMentionItem,
	CommentContentType,
	markdownToPreviewText,
	splitSummaryDetails,
	summaryPreviewLine,
} from '@hezo/shared';
import type { MasterKeyManager } from '../crypto/master-key';
import type { Db } from '../db/database';
import { agentDisplayNameSql } from '../lib/agent-identity';
import { signAuthorIconUrl } from '../lib/entity-icon-urls';
import { findAdminAsk, lastAdminAskIndex } from '../lib/mentions';
import { buildCursorPage, type CursorPagination, encodeCursor } from '../lib/pagination';

const SNIPPET_MAX_LEN = 180;
/**
 * Chars of the body the Markdown strip runs over. A comment body has no ceiling
 * and a listing renders many, so the scan is bounded - far above
 * `SNIPPET_MAX_LEN`, so a cut can never strand syntax inside the kept window.
 */
const SNIPPET_SCAN_LIMIT = 4000;

/**
 * A timestamp as a page cursor carries it, at the column's full precision:
 * rounded down, it would sort before the row it came from and serve that row
 * again.
 */
const cursorTimestampSql = (column: string) =>
	`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * The one line of prose an inbox row shows. Comment bodies are Markdown, so the
 * syntax is stripped: a row is a preview, not a source view, and `**bold**` read
 * literally is what the reader would otherwise see. Only the summary is shown,
 * never the collapsed technical details. A comment kind that carries
 * no `text` still has to read as something: a credential request's human-facing
 * `instructions` is that comment's whole point, so it stands in.
 */
function buildSnippet(content: unknown): string {
	if (!content || typeof content !== 'object') return '';
	const fields = content as Record<string, unknown>;
	const body = typeof fields.text === 'string' ? fields.text : fields.instructions;
	if (typeof body !== 'string') return '';
	return summaryPreviewLine(body.slice(0, SNIPPET_SCAN_LIMIT), SNIPPET_MAX_LEN);
}

// What sits between the mention that opens an ask and the ask itself: the
// separator, and the courtesy word that adds nothing on a one-line row.
const ASK_LEAD_RE = /^(?:\*\*|__)?[\s,:;.!–—-]*(?:please\s+)?/i;

/**
 * The line that says what a comment wants from the admin, rather than how the
 * comment opens: the sentence holding the ask, without the `@admin` that leads
 * it. A sentence that only introduces what follows ("@admin please confirm:")
 * runs on into what comes after it. The summary is searched before the collapsed
 * details. A comment with no such sentence - a credential request, a system
 * notice - falls back to its opening line.
 */
export function buildAskLine(content: unknown): string {
	const text = (content as { text?: unknown } | null)?.text;
	if (typeof text !== 'string') return buildSnippet(content);
	const { summary, details } = splitSummaryDetails(text);
	const part = findAdminAsk(summary) ? summary : (details ?? '');
	const ask = findAdminAsk(part);
	if (!ask) return buildSnippet(content);

	const opens = !/\w/.test(part.slice(ask.sentence.start, ask.mention.start));
	const start = opens ? ask.mention.end : ask.sentence.start;
	const trim = (from: string) => (opens ? from.replace(ASK_LEAD_RE, '') : from);
	const sentence = trim(part.slice(start, ask.sentence.end)).trim();
	const standsAlone = /\w/.test(sentence) && !/:\W*$/.test(sentence);
	const line = standsAlone ? sentence : trim(part.slice(start));

	const snippet = markdownToPreviewText(line.slice(0, SNIPPET_SCAN_LIMIT));
	if (!snippet) return buildSnippet(content);
	const cased = opens ? snippet.charAt(0).toUpperCase() + snippet.slice(1) : snippet;
	return cased.length <= SNIPPET_MAX_LEN
		? cased
		: `${cased.slice(0, SNIPPET_MAX_LEN - 1).trimEnd()}…`;
}

/** An ask line shorter than this cannot name both an action and what it acts on. */
const ASK_LINE_MIN_WORDS = 4;

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

/** Whether an ask line is too short to tell the admin what to do and to what. */
export function isUnclearAskLine(line: string): boolean {
	let words = 0;
	for (const { isWordLike } of wordSegmenter.segment(line)) {
		if (isWordLike && ++words >= ASK_LINE_MIN_WORDS) return false;
	}
	return true;
}

/** See `AdminMentionItem.mention_index`. */
function mentionIndex(content: unknown): number | null {
	const text = (content as { text?: unknown } | null)?.text;
	return typeof text === 'string' ? lastAdminAskIndex(text) : null;
}

/**
 * Who a row names as its author. A system notice has no author member, and a
 * person reading "Admin asked you" about a notice Hezo raised would look for a
 * colleague who never wrote it.
 */
function mentionAuthorName(row: {
	content_type: string;
	author_display_name: string | null;
}): string {
	if (row.author_display_name) return row.author_display_name;
	return row.content_type === CommentContentType.System ? 'Hezo' : 'Admin';
}

/**
 * The fields a notice's one-line reading needs, named rather than filtered: a row
 * on a list endpoint is bounded in width, so a payload that later gains a list or
 * a long string cannot start riding every inbox row. Anything not named here is
 * read from the comment itself, on the task.
 */
const NOTICE_SNIPPET_FIELDS = [
	'kind',
	'rounds',
	'tokens',
	'ceiling',
	'agent_slug',
	'agent_slugs',
	'scope',
	'period',
	'used_tokens',
	'limit_tokens',
	'tokens_per_cent',
	'basis',
] as const;

/**
 * A system notice's fields, for the row to read in the viewer's language through
 * the thread's own catalog sentences. The English `text` stays the snippet, which
 * is what a reader gets for a notice this does not cover.
 */
function noticeFields(contentType: string, content: unknown): Record<string, unknown> | null {
	if (contentType !== CommentContentType.System) return null;
	if (!content || typeof content !== 'object') return null;
	const source = content as Record<string, unknown>;
	const fields: Record<string, unknown> = {};
	for (const name of NOTICE_SNIPPET_FIELDS) {
		if (source[name] !== undefined) fields[name] = source[name];
	}
	return fields;
}

/** The secret being asked for, on a credential-request row only. */
function credentialName(contentType: string, content: unknown): string | null {
	if (contentType !== CommentContentType.CredentialRequest) return null;
	if (!content || typeof content !== 'object') return null;
	const name = (content as Record<string, unknown>).name;
	return typeof name === 'string' && name ? name : null;
}

interface AskRow {
	id: string;
	team_id: string;
	team_slug: string;
	task_id: string;
	task_identifier: string;
	task_title: string;
	project_slug: string;
	comment_id: string;
	comment_public_id: string;
	content_type: CommentContentType;
	content: unknown;
	author_member_id: string | null;
	author_user_id: string | null;
	author_user_icon_updated_at: string | null;
	author_avatar_spec: unknown;
	author_display_name: string | null;
	author_slug: string | null;
	created_at: string;
	read_at: string | null;
}

/** One ask with its task, comment and author. Expects the mention aliased `am`. */
const ASK_COLUMNS = `am.id, am.team_id, t.slug AS team_slug,
	am.task_id, i.identifier AS task_identifier, i.title AS task_title,
	p.slug AS project_slug,
	am.comment_id, tc.public_id AS comment_public_id,
	tc.content_type, tc.content,
	tc.author_member_id,
	tc.author_user_id,
	(SELECT ui.updated_at FROM user_icons ui WHERE ui.user_id = tc.author_user_id)
	  AS author_user_icon_updated_at,
	ma.avatar_spec AS author_avatar_spec,
	${agentDisplayNameSql('ma', 'm')} AS author_display_name,
	ma.slug AS author_slug,
	am.created_at, am.read_at`;

const ASK_JOINS = `JOIN teams t ON t.id = am.team_id
	JOIN tasks i ON i.id = am.task_id
	JOIN projects p ON p.id = i.project_id
	JOIN task_comments tc ON tc.id = am.comment_id
	LEFT JOIN members m ON m.id = tc.author_member_id
	LEFT JOIN member_agents ma ON ma.id = tc.author_member_id`;

async function toAskItem(r: AskRow, masterKeyManager: MasterKeyManager): Promise<AdminMentionItem> {
	return {
		id: r.id,
		team_id: r.team_id,
		team_slug: r.team_slug,
		task_id: r.task_id,
		task_identifier: r.task_identifier,
		task_title: r.task_title,
		project_slug: r.project_slug,
		comment_id: r.comment_id,
		comment_public_id: r.comment_public_id,
		content_type: r.content_type,
		credential_name: credentialName(r.content_type, r.content),
		snippet: buildAskLine(r.content),
		mention_index: mentionIndex(r.content),
		notice: noticeFields(r.content_type, r.content),
		author_member_id: r.author_member_id,
		author_display_name: mentionAuthorName(r),
		author_slug: r.author_slug,
		// A human author's uploaded avatar. An agent is drawn from its own
		// `avatar_spec`, and the built-in CEO/Coach portraits resolve
		// client-side from the slug.
		author_icon_url: await signAuthorIconUrl(masterKeyManager, {
			userId: r.author_user_id,
			userIconUpdatedAt: r.author_user_icon_updated_at,
		}),
		author_avatar_spec: r.author_avatar_spec,
		created_at: r.created_at,
		read_at: r.read_at,
	};
}

/**
 * When the ask a group shows was made: its newest unread one, or its newest of
 * all once everything is read. Expects the grouped mentions aliased `x`.
 */
const NEWEST_SHOWN_SQL =
	'COALESCE(max(x.created_at) FILTER (WHERE x.read_at IS NULL), max(x.created_at))';

/** Whose asks to read, and how far. */
interface AskScope {
	db: Db;
	teamId: string;
	userId: string;
	/** Only asks on this project's tasks. Omitted, every project of the team. */
	projectId?: string;
}

/**
 * A page of groups, one per task the admin was asked something on, newest first by
 * the ask each one shows.
 *
 * Grouping and counting happen in SQL, so a group's counts are true however many
 * asks the task holds. The ask a group shows is its newest unread one, or its
 * newest of all once everything is read; the comment it opens is the oldest
 * unread one by the same rule, so a reader works forward from there.
 */
export async function listAskGroups(
	scope: AskScope & {
		masterKeyManager: MasterKeyManager;
		archived?: boolean;
		/** Leave out tasks with nothing unread. */
		unreadOnly?: boolean;
	} & Pick<CursorPagination, 'limit' | 'cursor'>,
) {
	const { db, teamId, userId, projectId, masterKeyManager, archived, unreadOnly } = scope;
	const { limit, cursor } = scope;
	const rows = await db.query<
		AskRow & {
			unread_count: number;
			total_count: number;
			oldest_unread_at: string | null;
			target_comment_public_id: string;
			has_credential_request: boolean;
			cursor_at: string;
		}
	>(
		// `archived_at` is spelled as a literal predicate so each view reads its own
		// partial index.
		`WITH grouped AS (
		   SELECT x.task_id,
		          count(*) FILTER (WHERE x.read_at IS NULL)::int AS unread_count,
		          count(*)::int AS total_count,
		          min(x.created_at) FILTER (WHERE x.read_at IS NULL) AS oldest_unread_at,
		          (array_agg(x.id ORDER BY (x.read_at IS NULL) DESC, x.created_at DESC, x.id DESC))[1]
		            AS latest_id,
		          (array_agg(x.comment_id ORDER BY x.created_at, x.id)
		             FILTER (WHERE x.read_at IS NULL))[1] AS oldest_unread_comment_id,
		          bool_or(xc.content_type = '${CommentContentType.CredentialRequest}')
		            FILTER (WHERE x.read_at IS NULL) AS unread_credential,
		          ${NEWEST_SHOWN_SQL} AS newest_at
		     FROM admin_mentions x
		     JOIN task_comments xc ON xc.id = x.comment_id
		     JOIN tasks xt ON xt.id = x.task_id
		    WHERE x.team_id = $1 AND x.user_id = $2
		      AND x.archived_at IS ${archived ? 'NOT NULL' : 'NULL'}
		      AND ($3::uuid IS NULL OR xt.project_id = $3::uuid)
		    GROUP BY x.task_id
		   HAVING ($5::timestamptz IS NULL OR (${NEWEST_SHOWN_SQL}, x.task_id) < ($5::timestamptz, $6::uuid))
		      ${unreadOnly ? 'AND count(*) FILTER (WHERE x.read_at IS NULL) > 0' : ''}
		    ORDER BY ${NEWEST_SHOWN_SQL} DESC, x.task_id DESC
		    LIMIT $4
		 )
		 SELECT ${ASK_COLUMNS},
		        g.unread_count, g.total_count, g.oldest_unread_at,
		        COALESCE(otc.public_id, tc.public_id) AS target_comment_public_id,
		        COALESCE(g.unread_credential, tc.content_type = '${CommentContentType.CredentialRequest}')
		          AS has_credential_request,
		        ${cursorTimestampSql('g.newest_at')} AS cursor_at
		   FROM grouped g
		   JOIN admin_mentions am ON am.id = g.latest_id
		   ${ASK_JOINS}
		   LEFT JOIN task_comments otc ON otc.id = g.oldest_unread_comment_id
		  ORDER BY g.newest_at DESC, g.task_id DESC`,
		[teamId, userId, projectId ?? null, limit + 1, cursor?.value ?? null, cursor?.id ?? null],
	);
	const page = buildCursorPage(rows.rows, limit, (r) => encodeCursor(r.cursor_at, r.task_id));
	const data: AdminAskGroup[] = await Promise.all(
		page.data.map(async (r) => ({
			task_id: r.task_id,
			task_identifier: r.task_identifier,
			task_title: r.task_title,
			project_slug: r.project_slug,
			team_slug: r.team_slug,
			unread_count: r.unread_count,
			total_count: r.total_count,
			oldest_unread_at: r.oldest_unread_at,
			target_comment_public_id: r.target_comment_public_id,
			has_credential_request: r.has_credential_request,
			latest: await toAskItem(r, masterKeyManager),
		})),
	);
	return { data, meta: page.meta };
}

/** Unread asks, and the tasks that hold them. */
export async function countUnreadAsks({
	db,
	teamId,
	userId,
	projectId,
}: AskScope): Promise<{ task_count: number; ask_count: number }> {
	const result = await db.query<{ task_count: number; ask_count: number }>(
		`SELECT count(DISTINCT am.task_id)::int AS task_count, count(*)::int AS ask_count
		   FROM admin_mentions am
		   JOIN tasks i ON i.id = am.task_id
		  WHERE am.team_id = $1 AND am.user_id = $2
		    AND am.read_at IS NULL AND am.archived_at IS NULL
		    AND ($3::uuid IS NULL OR i.project_id = $3::uuid)`,
		[teamId, userId, projectId ?? null],
	);
	return result.rows[0] ?? { task_count: 0, ask_count: 0 };
}

/** A page of the admin's unread asks on one task, oldest first. */
export async function listTaskAsks({
	db,
	teamId,
	userId,
	taskId,
	masterKeyManager,
	limit,
	cursor,
}: AskScope & {
	taskId: string;
	masterKeyManager: MasterKeyManager;
} & Pick<CursorPagination, 'limit' | 'cursor'>) {
	const rows = await db.query<AskRow & { cursor_at: string }>(
		`SELECT ${ASK_COLUMNS},
		        ${cursorTimestampSql('am.created_at')} AS cursor_at
		   FROM admin_mentions am
		   ${ASK_JOINS}
		  WHERE am.task_id = $1 AND am.team_id = $2 AND am.user_id = $3
		    AND am.read_at IS NULL AND am.archived_at IS NULL
		    AND ($5::timestamptz IS NULL OR (am.created_at, am.id) > ($5::timestamptz, $6::uuid))
		  ORDER BY am.created_at, am.id
		  LIMIT $4`,
		[taskId, teamId, userId, limit + 1, cursor?.value ?? null, cursor?.id ?? null],
	);
	const page = buildCursorPage(rows.rows, limit, (r) => encodeCursor(r.cursor_at, r.id));
	return {
		data: await Promise.all(page.data.map((r) => toAskItem(r, masterKeyManager))),
		meta: page.meta,
	};
}
