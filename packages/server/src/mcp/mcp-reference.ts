import { HEZO_DOCS_URL, SUMMARY_DETAILS_HEADING } from '@hezo/shared';
import { LARGE_TEXT_ASSET_SIZE } from './paging';

/**
 * Generates the user-facing **MCP API reference** (`docs/reference/mcp-api.md`)
 * from the live MCP tool registry. The tool list, descriptions, and parameter
 * tables are derived 100% from code (the registered Zod schemas → JSON Schema),
 * so they cannot drift. Each tool's return shape and authorization note are not
 * formally typed anywhere — they live in handler logic — so they are authored in
 * `TOOL_DOC_META` below; `mcp-reference.test.ts` asserts that table covers
 * exactly the registered tools, so a new tool cannot ship undocumented.
 *
 * The page is written to disk by `scripts/build-mcp-reference.ts` (run as part of
 * `bun run --cwd packages/server build:docs`) and committed, because the public docs site renders the
 * committed `docs/**​/*.md` files directly.
 */

/** A tool as the generator consumes it (a `ToolDef`, or an onboarding tool). */
export interface McpReferenceTool {
	name: string;
	description: string;
	/** JSON Schema of the input parameters (object schema with properties/required). */
	schema: Record<string, unknown>;
	/** True for data-persisting tools. */
	write?: boolean;
}

interface ToolDocMeta {
	/** Section heading the tool is grouped under (must be in MCP_REFERENCE_CATEGORY_ORDER). */
	category: string;
	/** Prose description of the tool's return shape. */
	returns: string;
	/** Optional role/scope note when the tool restricts callers beyond same-team access. */
	auth?: string;
}

/** Section order on the page. Every TOOL_DOC_META.category must appear here. */
export const MCP_REFERENCE_CATEGORY_ORDER: readonly string[] = [
	'Teams',
	'Projects',
	'Tasks',
	'Goals',
	'Comments & reactions',
	'Agents & hiring',
	'Agent prompts & context',
	'Approvals',
	'Skills & search',
	'Credentials & connectors',
	'MCP connections',
	'Project docs & assets',
	'Usage',
	'Onboarding',
];

/**
 * Per-tool return shape + authorization note. Keyed by tool name; must contain
 * exactly the registered authenticated tools plus the onboarding tools (enforced
 * by `mcp-reference.test.ts`). The default authorization — caller must have
 * access to the resolved project's team — is documented once under "Conventions",
 * so `auth` is set only when a tool restricts callers further.
 */
export const TOOL_DOC_META: Record<string, ToolDocMeta> = {
	// Teams
	list_teams: {
		category: 'Teams',
		returns:
			'Team rows (`id`, `name`, `slug`, `description`, …) ordered by name. Paged: returns `{ items, next_cursor, has_more }` - follow `next_cursor` until `has_more` is false. An API key, the instance CEO, and an agent run with cross-team scope get every team; an ordinary agent run gets only its own team; a board user gets the teams they belong to (all teams for a superuser).',
	},
	get_team: {
		category: 'Teams',
		returns: 'The single team row backing the resolved project, or `null` if none.',
	},
	create_team: {
		category: 'Teams',
		returns: 'The created team row.',
		auth: 'Superuser only.',
	},

	// Projects
	list_projects: {
		category: 'Projects',
		returns:
			'Project rows (`id`, `team_id`, `name`, `slug`, `task_prefix`, `is_internal`, `created_at`, `updated_at`) ordered by name. Paged: returns `{ items, next_cursor, has_more }` - follow `next_cursor` until `has_more` is false. `description` comes back as an excerpt (default 500 chars) with `description_truncated`/`description_length` companions; raise or lower it with `excerpt_chars`.',
		auth: 'An API key, CEO cross-team access, or a superuser returns every project; a board user gets the projects on their teams; an agent run gets its own project.',
	},
	create_project: {
		category: 'Projects',
		returns:
			"The new project row plus `team_slug`, `planning_task_id`, `planning_task_identifier`, the initial CEO team-setup task (`setup_task_id`, `setup_task_identifier`) - the project's first task - and the CEO's starter task-suggestions task (`suggestions_task_id`, `suggestions_task_identifier`), which waits on setup. The planning task waits on both. The setup task is created unassigned and does NOT auto-run on this path - draft its description then call `start_team_setup`. Returns `{ error }` if validation fails or the name is already used by a project, naming that project.",
		auth: 'CEO only - call after the admin has explicitly approved the scope and team type.',
	},
	start_team_setup: {
		category: 'Projects',
		returns:
			'`{ started: true, task_id, task_identifier }` after assigning the project’s open coherence/setup task to the CEO and waking them to run it. Returns `{ error }` if there is no open setup task for the project or a run is already active on it.',
		auth: 'CEO only - for a project the CEO created via `create_project`; author the coherence task description first.',
	},
	list_team_templates: {
		category: 'Projects',
		returns:
			'Local templates (`id`, `name`, `description`, `is_builtin`, `agent_types[]` where each entry has `slug`, `name`, `role_description`). Paged: returns `{ items, next_cursor, has_more }` - follow `next_cursor` until `has_more` is false. Only the built-in Blank template and custom saved templates appear here - the default specialist rosters live in the marketplace (`get_marketplace_team`).',
	},
	list_marketplace_teams: {
		category: 'Projects',
		returns:
			'Marketplace teams available to this instance, each with `slug`, `name`, `description`, `summary`, `version`, and `roster_count`. Paged: returns `{ items, next_cursor, has_more }` - follow `next_cursor` until `has_more` is false. Search keywords are omitted. Fetch one team’s full roster and prompts with `get_marketplace_team`.',
		auth: 'CEO or a team Captain.',
	},
	get_marketplace_team: {
		category: 'Projects',
		returns:
			'The marketplace team’s `slug`, `name`, `version`, `changelog[]`, `captain` (`system_prompt`, `team_context`), and `roster[]` (each with `slug`, `title`, `reports_to_slug`, `role_description`, `summary`, `team_context`, `system_prompt`). Returns `{ error }` if the slug is unknown.',
		auth: 'CEO or a team Captain.',
	},
	apply_marketplace_team: {
		category: 'Projects',
		returns:
			'`{ added, refreshed, skipped, captain_updated, version }` - the roster slugs added, refreshed in place (with `refresh_existing`), and skipped. Provisions members directly (no approval flow). Returns `{ error }` if the slug is unknown.',
		auth: 'CEO only - use only for a team the admin already chose; reconcile the merged roster afterwards.',
	},
	apply_marketplace_agent: {
		category: 'Projects',
		returns:
			'`{ role, added, skipped, reports_to, reports_to_fell_back, version }` for the single role provisioned. `skipped` is true when the team already had that slug. `reports_to_fell_back` is true when the role’s own manager is not on this team, so the line was wired to the Captain as a placeholder. Returns `{ error }` if the team slug or role slug is unknown.',
		auth: 'CEO only - use only for a role the admin already chose; fit the role’s prompt and reporting line to the existing roster afterwards.',
	},
	update_project_progress: {
		category: 'Projects',
		returns:
			'`{ summary, updated_at }` after replacing the project progress summary shown at the top of the project dashboard. Returns `{ error }` if the project is HQ/internal (which has no progress summary) or the call is not from within an agent run.',
		auth: 'Captain only, and only from within a progress-update agent run.',
	},

	// Tasks
	list_tasks: {
		category: 'Tasks',
		returns:
			'Task rows ordered newest-first, each including `project_name`. Paged: returns `{ items, next_cursor, has_more }` - follow `next_cursor` until `has_more` is false. `description` and `rules` come back as excerpts (default 500 chars) plus `_truncated`/`_length` companions, and a long description with a technical-details section comes back as its summary with `description_details_omitted: true`; read a task in full with `get_task`.',
	},
	get_task: {
		category: 'Tasks',
		returns:
			'The task row plus `blockers[]` (upstream) and `dependents[]` (downstream); each entry has `dependency_id`, `id`, `identifier`, `title`, `status`. Returns `null` if the task is not found.',
	},
	create_task: {
		category: 'Tasks',
		returns:
			'The created task row. For an agent it may carry an advisory `warning` string: a description that is missing or backticks a Hezo reference (an `assets/<path>` is flagged even before that asset exists), a title that is long, vague, or names a task or a file, an open task beside it with the same title, or a blocker the task sits under. The task is created either way. Returns `{ error }` on a validation failure.',
		auth: 'An agent caller may only assign to itself or a direct subordinate; sub-task depth is capped at 3.',
	},
	create_tasks: {
		category: 'Tasks',
		returns:
			'An array of per-item results: `{ ok: true, index, task }` or `{ ok: false, index, error }`. Items are created in order; a per-item failure does not abort the rest. `blocked_by_task_ids` may reference an earlier item with a `#<index>` token.',
		auth: 'Same as `create_task`; up to 50 items per call.',
	},
	update_task: {
		category: 'Tasks',
		returns:
			'The updated task row (may carry the same advisory `warning` as `create_task`, over the fields this call changed), `{ unchanged: true }` when no fields changed, `null` if not found, or `{ error }` on a validation failure.',
		auth: '`done` is the final completed state; marking a task `done` wakes Coach to review it (except a team-coherence review) but the task stays `done`. `cancelled` is for abandoned work. Agents cannot set `done` while an @admin mention on the task is unanswered by a human; human admins are exempt. Only the admin can re-open a completed (`done`/`cancelled`) task. An agent run is scoped to its own task and may reassign only to itself or a direct subordinate. A run on the task blocks a reassignment only when it belongs to some other agent: an agent can always hand off a task it is running, and a task can always move to whichever agent is already running it. A `parent_task_id` change is rejected when the new parent is in a different project, is the task itself or one of its own sub-tasks, would push the moved sub-tree past the depth cap of 3, or is already done or cancelled while the task being moved is still open. Moving a task out of its former parent wakes that parent when it was the last open sub-task, exactly as closing it would.',
	},
	add_task_blocker: {
		category: 'Tasks',
		returns:
			'The dependency row (`id`, `task_id`, `blocked_by_task_id`, `created_at`), with an advisory `warning` when the task now waits on one it sits under, so neither could finish. Returns `{ error }` for a self-block, an existing dependency, a missing task, or a cycle.',
	},
	remove_task_blocker: {
		category: 'Tasks',
		returns:
			'`{ removed: true }`, or `{ error }` if the dependency or blocker is not found. Clearing the last open blocker wakes the downstream assignee.',
	},
	list_task_runs: {
		category: 'Tasks',
		returns:
			"Run rows for the task, newest-first: `id`, `status`, `exit_code`, `started_at`, `finished_at`, `invocation_command`, `log_length` (characters), plus `agent_title`/`agent_slug`. Paged: returns `{ items, next_cursor, has_more }` - follow `next_cursor` until `has_more` is false. Metadata only - fetch a run's log with `get_run_log`.",
	},
	get_run_log: {
		category: 'Tasks',
		returns:
			"`{ id, status, exit_code, task_id, log, length, truncated }` for one run. By default `log` is the **tail** of the container log capped at `excerpt_chars` (default 12000), and `truncated` flags dropped earlier output. Pass `offset` (start at 0) to read forward from the beginning instead: the result then also carries `offset`, `returned_chars`, and `next_offset`, and you page until `next_offset` is null. The tail default cannot reach the start of a long log, so use `offset` for a run that failed during setup, clone, or install. Returns `{ error }` for a malformed `run_id` or a run outside the resolved project's team.",
	},

	// Goals
	list_goals: {
		category: 'Goals',
		returns:
			"An array of the project's goal rows, each with `project_name`/`project_slug` and an embedded `history[]` of recent progress snapshots (`{ t, percent, health }`). Archived goals are excluded unless `include_archived` is true.",
	},
	suggest_goal: {
		category: 'Goals',
		returns:
			'`{ approval_id, status: "pending", payload }`. Files a goal *suggestion* the admin must approve - no goal exists until then. On approval the real goal is created and appears on the Goals page. Surfaces as an Approve/Deny card on the `task_id` thread (when given) and on the project Goals page. Returns `{ error }` if the caller is not the Captain/CEO, the project is HQ/internal, or the inputs are invalid.',
		auth: 'Captain (its own team) or CEO (any team via `project`), and only from within an agent run.',
	},
	suggest_task: {
		category: 'Tasks',
		returns:
			"`{ approval_id, status: \"pending\", payload }`. Files a task *suggestion* as an Approve/Deny card on the CEO's open task-suggestions task and in the inbox - no task exists until the admin approves. On approval the task is created for the project's Captain; while the project's planning task is open, the new task is blocked by it. A repeating suggestion lets the admin pick daily, weekly, monthly or just once on the card. Returns `{ error }` if the caller is not the CEO, the project is HQ, `task_id` is not the project's open task-suggestions task, the task already has 8 suggestions, the title matches an open task or pending suggestion, or the cadence breaks the rule for the kind.",
		auth: 'The CEO only.',
	},
	start_task_suggestions: {
		category: 'Tasks',
		returns:
			"`{ task_id, task_identifier, created }`. Opens the CEO's task-suggestions task on the project (assigned to the CEO, which starts at once), or returns the open one with `created: false`. Returns `{ error }` on HQ or when the caller may not ask. Twin of `POST /projects/:projectId/task-suggestions`.",
		auth: 'A superuser admin or an API key; among agents, the CEO only.',
	},
	update_goal_progress: {
		category: 'Goals',
		returns:
			'The updated goal row (with the new `progress_percent`, `health`, `status_blurb`, and a refreshed `last_checked_at`). Appends a point to the goal’s progress history keyed to the calling run. It may carry an advisory `warning` string, e.g. when the blurb names a GitHub pull request, issue or commit without linking it. Returns `{ error }` if the goal is not in the project or the inputs are invalid.',
		auth: 'Captain only, and only from within a progress-update agent run (the run records the history point).',
	},

	// Comments & reactions
	list_comments: {
		category: 'Comments & reactions',
		returns:
			'Comment rows newest-first, each with `id`, `public_id`, `task_id`, `author_member_id`, `author_api_key_id`, `parent_comment_id`, `content_type`, `content`, `chosen_option`, `created_at`, `author_type`, `author_name`, `reactions[]`, and `attachments[]`. A `run` row carries `run_status` as well (`queued`, `running`, `succeeded`, `failed`, `cancelled` or `timed_out`, or null when the run no longer exists) - the row is written when the run starts, so its `content` cannot say how the run ended. `categories_applied` echoes which kinds of row the page holds: `conversation` (what people and agents wrote, plus anything awaiting a person), `events` (status, assignee, title and parent changes, task links, run-failure notices) and `runs` (one marker per agent execution). The default is `["conversation","events"]`, leaving run markers out - they are the bulk of a long thread, and `list_task_runs` reports the same executions with their outcome attached. Pass `since` with an ISO-8601 timestamp to read only what is newer. Paged: returns `{ items, next_cursor, has_more }` - follow `next_cursor` until `has_more` is false. `before` still walks back from a comment you already know. Text comments come back truncated at `excerpt_chars` (default 2000, ceiling 4000), with `text_truncated`/`text_length` companions and a `text_paging_hint` naming the follow-up call; `excerpt_chars_applied` reports the width actually used, narrowed when a page of `limit` rows could not otherwise fit the result cap. The excerpt is written into `content.text`, the same field a whole comment uses, so check `text_truncated` before treating what you got as the entire comment; read the full body with `get_comment`. A truncated comment that has a technical-details section comes back as its summary, with `details_omitted: true`.',
	},
	get_comment: {
		category: 'Comments & reactions',
		returns:
			'One comment row in the same shape `list_comments` returns (plus `task_identifier`), with the body served whole rather than excerpted. For a text comment the result also carries a byte window - `offset`, `returned_bytes`, `total_bytes`, `next_offset`, `truncated` - and the windowed text sits in `content.text`; when `truncated` is true, call again with `offset` set to `next_offset` until `next_offset` is null. Structured comments (system/option/task_link) are returned whole with no window. Accepts either the comment UUID or its `public_id`. Returns `{ error }` if no such comment exists in the project.',
		auth: "Scoped to the caller's project: a comment is only readable through the project whose team owns its task, the same boundary `list_comments` enforces.",
	},
	create_comment: {
		category: 'Comments & reactions',
		returns:
			"An acknowledgement of the created comment (`id`, `public_id`, `task_id`, `parent_comment_id`, `author_member_id`, `created_at`, `content_length`, and the `attachment_ids` it carries) - never the text you sent - always with a `wake` receipt and optionally with an advisory `warning` string. `wake.woke` lists the teammate slugs the comment actually notified (an active `@slug`, `admin` for the admin inbox fan-out, or the reply target); `wake.named_not_woken` lists roster teammates the text names without notifying them - a passive `@@slug`, a bare or bold name, or an `@admin` that only reports on contacting the admin; `wake.admin_sees` is the one line the admin's inbox shows, when the comment reached it. Returns `{ error }`, with nothing posted, if `parent_comment_id` does not belong to the task, the text is over the length cap in the tool description, there are more attachment ids than the cap there allows, or an attachment id is malformed, archived or from another project. Setting `parent_comment_id` wakes the parent comment's author.",
	},
	update_comment: {
		category: 'Comments & reactions',
		returns:
			'An acknowledgement of the updated comment (same shape as `create_comment`), always with a `wake` receipt and optionally with an advisory `warning` string. Returns `{ error }` if the comment is not a text comment the caller authored during the current run, or the new text is over the `create_comment` length cap. Re-runs create-time side effects (mention/reply wakeups, task links) idempotently, so only references the edit newly introduces notify anyone.',
		auth: 'An agent editing a text comment its own current run authored. Comments from earlier runs, other agents, or humans are not editable.',
	},
	add_reaction: {
		category: 'Comments & reactions',
		returns:
			'`{ comment_id, kind, reactions[] }`, or `{ error }` if the comment is invalid. Reacting does not wake the comment author.',
	},
	remove_reaction: {
		category: 'Comments & reactions',
		returns: '`{ comment_id, kind, reactions[] }`, or `{ error }` if the reaction is not found.',
	},

	// Agents & hiring
	list_agents: {
		category: 'Agents & hiring',
		returns:
			'Agent rows (`id`, `agent_type_id`, `title`, `slug`, `daily_budget_tokens`, `weekly_budget_tokens`, `monthly_budget_tokens`, `runtime_status`, `admin_status`) ordered by title, each with `reports_to` (manager member ID, null when unset) plus `reports_to_slug`/`reports_to_title`. `reports_to` is the structural line that gates delegation, so it is the field to audit for orphans and cycles - not an agent’s team_context prose, which is a rendered description that can itself be stale. Paged: returns `{ items, next_cursor, has_more }` - follow `next_cursor` until `has_more` is false.',
	},
	create_hire_proposal: {
		category: 'Agents & hiring',
		returns:
			'`{ approval_id, status, payload }` for the new pending hire approval, or `{ error }` if the spec is rejected (missing title, invalid effort/budget, reserved or duplicate slug, or an unknown `task_id`).',
		auth: 'A team Captain (for its own team) or the CEO (for any team - pass `project`, including HQ). The proposal surfaces as a pending approval for the admin.',
	},
	update_hire_proposal: {
		category: 'Agents & hiring',
		returns:
			'The updated approval row, or `{ error }` if no field changed or the approval is invalid.',
		auth: "Captain only; the approval must be a pending hire request on the Captain's team.",
	},
	set_agent_status: {
		category: 'Agents & hiring',
		returns:
			'`{ updated: true, agent_id, slug, admin_status }`, or `{ error }`. Disabling unassigns the agent from every open task; the change is reversible.',
		auth: "The team's Captain or the CEO. The Captain, CEO, and Coach roles cannot be disabled with this tool.",
	},
	prepare_repos: {
		category: 'Projects',
		returns:
			"`{ branch, repos: [{ name, repo, path, designated, ready, error?, notes, instructions? }] }`: one entry per requested repository, with the task worktree's path on the task branch and the repository's own instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`) found at its root. `{ branch, pending: true, message }` when preparing takes longer than 90 seconds: call again to wait for it. `{ error }` outside a task run, when the project has no linked repository, or for a name that is not linked. Read-only for Hezo records, but it clones, fetches and checks out in the run's container.",
		auth: 'Available only within an agent run on a task (requires a run identity).',
	},
	report_no_work: {
		category: 'Agents & hiring',
		returns:
			'`{ ok: true }`, or `{ error }` outside an agent run. Records the run as an intentional no-op so it is not flagged as a failed empty run.',
		auth: 'Available only within an agent run (requires a run identity).',
	},

	// Agent prompts & context
	update_chat_memory: {
		category: 'Agent prompts & context',
		returns:
			"`{ written: true, updated_at }`, or `{ error }` when `conversation` is not a group room the caller participates in. Overwrites the calling agent's long-term chat memory wholesale (no append) - or, with `conversation`, that group room's shared memory. Member memory keeps revision history; room memory does not.",
		auth: "An agent updating its own memory, or the shared memory of a group room it participates in (its own team's only).",
	},
	get_agent_system_prompt: {
		category: 'Agent prompts & context',
		returns:
			'`{ title, slug, system_prompt, offset, returned_bytes, total_bytes, next_offset, truncated }`, or `{ error }` if the agent is not in the team. By default `{{…}}` placeholders are resolved; pass `placeholders: false` for the raw stored template. A prompt larger than the cap comes back as a byte window - page it with `offset` until `next_offset` is null.',
		auth: 'Any agent or the admin in the same team.',
	},
	get_agent_system_prompts: {
		category: 'Agent prompts & context',
		returns:
			'`{ items, start_index, returned, total, next_index }`, where `items` are per-item results: `{ index, ok: true, title, slug, system_prompt }` or `{ index, ok: false, agent_id, error }`. Up to 50 items per call; each `mode` is `placeholders` (default), `preview`, or `raw`. Only the prompts that fit under the cap are returned - when `next_index` is non-null, call again with the same `items` and `start_index` set to it, and repeat until it is null. A single prompt too large on its own comes back truncated with `truncated: true` rather than stalling the cursor.',
		auth: 'Any agent or the admin in the same team.',
	},
	update_agent_system_prompt: {
		category: 'Agent prompts & context',
		returns:
			'`{ applied: true, document_id }`, or `{ error }` if denied, if the agent is not in the team, or if the prompt would hold more than 20 Learned Rules and more than it held before. A revision snapshot is stored so the admin can restore previous versions.',
		auth: "The CEO, the Coach, or the team's Captain.",
	},
	update_agent_system_prompts: {
		category: 'Agent prompts & context',
		returns:
			'Batch form - `{ results, applied_count }`, where `results` is a per-item array (`{ index, agent_id, slug, ok: true, document_id }` or `{ index, agent_id, ok: false, error }`). An item over the Learned Rules cap fails on its own. Each applied change stores its own revision. Up to 50 updates per call; prefer this over calling update_agent_system_prompt in a loop.',
		auth: "The CEO, the Coach, or the team's Captain.",
	},
	get_project_custom_prompt: {
		category: 'Agent prompts & context',
		returns:
			"`{ content, length, updated_at }` - the project's Custom Prompt (the project-wide instruction block injected verbatim into every agent's system prompt in the project). `content` is empty when none is set yet.",
	},
	update_project_custom_prompt: {
		category: 'Agent prompts & context',
		returns:
			'`{ applied: true, document_id, length }`, or `{ error }` if denied. Replaces the project Custom Prompt wholesale - prefer edit_project_custom_prompt to change part of it, so a rewrite cannot drop guidance you meant to keep. A revision snapshot is stored so the admin can restore previous versions.',
		auth: "The CEO, the Coach, or the team's Captain.",
	},
	edit_project_custom_prompt: {
		category: 'Agent prompts & context',
		returns:
			'`{ edited: true, document_id, replacements, length, hunk }` - `hunk` is the applied change with surrounding context and `length` the new size, so you can confirm what landed without reading the Custom Prompt back. Returns `{ error }` if there is no Custom Prompt yet (author the first version with update_project_custom_prompt), or if `old_string` is absent, unchanged, or matches more than one place without `replace_all` - the ambiguous case is refused rather than guessing which match you meant. Prefer this over update_project_custom_prompt for any change to existing guidance: the argument scales with the edit rather than the whole prompt, so a rewrite cannot silently drop a convention. Records a revision, exactly as a full replace does.',
		auth: "The CEO, the Coach, or the team's Captain.",
	},
	set_agent_name: {
		category: 'Agent prompts & context',
		returns:
			'`{ updated: true, name }` where `name` is the stored name or null when cleared, or `{ error }` (name taken, reserved, malformed, a name-only role, or agent not in team).',
		auth: 'The Captain of that team, or the CEO.',
	},
	generate_agent_avatar: {
		category: 'Agent prompts & context',
		returns: '`{ updated: true }`, or `{ error }` (agent not in team).',
		auth: 'The Captain of that team, or the CEO.',
	},
	set_agent_summary: {
		category: 'Agent prompts & context',
		returns:
			'`{ updated: true }`, or `{ error }` (summary empty, over 1000 chars, or agent not in team).',
		auth: 'Any agent or the admin in the same team (the Captain is the expected caller; agents may self-summarise).',
	},
	set_team_summary: {
		category: 'Agent prompts & context',
		returns: '`{ updated: true }`, or `{ error }` (summary empty or over 4000 chars).',
		auth: "The team's Captain only.",
	},
	set_agent_team_context: {
		category: 'Agent prompts & context',
		returns:
			'`{ updated: true }`, or `{ error }` (content empty, over 6000 chars, or agent not in team).',
		auth: "The team's Captain only.",
	},
	get_agent_team_context: {
		category: 'Agent prompts & context',
		returns: '`{ title, slug, team_context }`, or `{ error }` if the agent is not in the team.',
		auth: 'Any agent or the admin in the same team.',
	},
	get_agent_team_contexts: {
		category: 'Agent prompts & context',
		returns:
			'`{ items, start_index, returned, total, next_index }`, where `items` are per-item results: `{ index, ok: true, agent_id, title, slug, team_context }` or `{ index, ok: false, agent_id, error }`. Up to 50 items per call. Only the contexts that fit under the cap are returned - when `next_index` is non-null, call again with the same `items` and `start_index` set to it, and repeat until it is null.',
		auth: 'Any agent or the admin in the same team.',
	},
	set_agent_team_contexts: {
		category: 'Agent prompts & context',
		returns:
			'`{ items, updated, total }`, where `items` are per-item results: `{ index, agent_id, slug, ok: true }` or `{ index, agent_id, ok: false, error }`. A bad agent_id fails only its own item; the rest of the batch still applies.',
		auth: "The team's Captain only.",
	},
	set_agent_summaries: {
		category: 'Agent prompts & context',
		returns:
			'`{ items, updated, total }`, where `items` are per-item results: `{ index, agent_id, slug, ok: true }` or `{ index, agent_id, ok: false, error }`. A bad agent_id fails only its own item; the rest of the batch still applies.',
		auth: 'Any agent or the admin in the same team (the Captain is the expected caller).',
	},
	set_agent_reports_to: {
		category: 'Agents & hiring',
		returns:
			'`{ applied: true, agent, reports_to }` (`reports_to` is null when cleared), or `{ error }` if the agent/manager is not in the team, the target is the Captain/CEO/Coach (whose reporting lines are fixed), the manager is the agent itself, or the link would create a reporting cycle.',
		auth: "The team's Captain, or an HQ instance agent (CEO/Coach) acting in the team.",
	},

	// Approvals
	list_approvals: {
		category: 'Approvals',
		returns:
			'Pending approval rows (`id`, `team_id`, `type`, `status`, `requested_by_member_id`, `resolution_note`, `resolved_at`, `created_at`, `payload`) newest-first. Paged: returns `{ items, next_cursor, has_more }` - follow `next_cursor` until `has_more` is false. Long string fields inside `payload` come back truncated at `excerpt_chars` (default 500) with `_truncated`/`_length` companions.',
	},
	resolve_approval: {
		category: 'Approvals',
		returns: 'The updated approval row, or `{ error }` if not found or denied.',
		auth: "Authorized against the approval's own team/project; an agent run must be scoped to act on it.",
	},

	// Skills & search
	list_skills: {
		category: 'Skills & search',
		returns:
			'Skill rows (`id`, `name`, `slug`, `description`, `tags`, `created_at`, `updated_at`) ordered by name. Paged: returns `{ items, next_cursor, has_more }` - follow `next_cursor` until `has_more` is false. Pass `tags` (comma-separated) to filter. A project skill shadows a global one of the same slug.',
	},
	get_skill: {
		category: 'Skills & search',
		returns: 'The full skill row (including `content`), or `{ error }` if not found.',
	},
	create_skill: {
		category: 'Skills & search',
		returns:
			'`{ skill_id, slug, created: true }`. Upserts by `slug` and writes a skill revision; `description` is derived from the body when omitted.',
	},
	propose_skill: {
		category: 'Skills & search',
		returns:
			'`{ approval_id, status }` - creates a skill-proposal approval that writes the skill when approved.',
	},
	full_text_search: {
		category: 'Skills & search',
		returns:
			'`{ results, count }` - full-text (keyword + stemming) matches ranked by relevance across skills, tasks, project docs, comments, and assets. A bare task number or full identifier resolves directly to that task, ranked first. An asset result carries `assetFilename` (its library path) and `assetContentType`; pass the path to read_project_asset. Assets match on any segment of their path, and textual ones on their content as well.',
	},

	// Credentials & connectors
	request_credential: {
		category: 'Credentials & connectors',
		returns:
			'`{ placeholder, comment_id, status: "pending", reused }`. The agent never sees the value; it embeds `placeholder` (`__HEZO_SECRET_<NAME>__`) and the egress proxy substitutes the real value. Returns `{ error }` for an invalid name, or for an HTTP-auth kind requested without `allowed_hosts`. Idempotent on `name`.',
	},
	register_connector: {
		category: 'Credentials & connectors',
		returns:
			'`{ connector_id, status, name, display_name, comment_id?, reused }`. `status` is `active` (OAuth already complete) or `pending` (a connect_required comment is posted for the human). Idempotent. Pass `access: "read"` when the task only needs to look things up: every write method the server advertises is disabled once the human connects it, and the connect card says so before they authorize. The request narrows only - it never widens access, and it is skipped entirely if the human has already chosen which methods are enabled.',
	},
	fetch_skill_file: {
		category: 'Credentials & connectors',
		returns:
			'`{ skill_id, slug, source_url, size_bytes, reused }`, or `{ error }` (invalid URL, non-HTTP(S), over 256 KB, or fetch failure). Stored as an auto-load global skill; idempotent on the derived slug.',
	},

	// MCP connections
	list_connectors: {
		category: 'MCP connections',
		returns:
			'An array of connector rows with a derived `oauth_status` (`active` | `degraded` | `pending` | `failed` | `revoked` | `none`) and, for an OAuth-backed connector that is `active` or `degraded`, `rest_auth` = `{ placeholder, allowed_hosts, scopes }` (else `null`). `active` covers both a credentialed connector that is connected and an uncredentialed hosted server Hezo has probed and found answering with no credential; `pending` covers both a connect the human has not completed and a hosted server no probe has yet proved public. `degraded` means the connector was connected and its stored token has stopped working - a human must reconnect it, so report it rather than retrying around it. `none` means the row is not a hosted MCP server at all (a local stdio server, or an `api` REST connector), so it has no OAuth story to report. Other fields include `id`, `name`, `display_name`, `kind`, `config`, `project_id`, `oauth_account_label`, `install_status`, `install_error`, `skill_id`, `created_by_task_id`, `activated_at`, `revoked_at`, `auth_error`, plus the probe evidence behind a hosted row: `probed_at` (when Hezo last checked the server, `null` if never) and `probe_error` (`auth_required` when the server demanded a credential Hezo does not have, `unreachable` when it did not answer, `null` when it completed the MCP handshake). A connector whose auth rides a `__HEZO_SECRET_<NAME>__` header is exempt from needing that evidence: the egress proxy substitutes the value at request time, which a server-side probe cannot reproduce. A hosted MCP connector whose methods have been listed also carries `method_access` = `{ mode: "all" | "restricted", enabled, total, disabled_write }` (else `null`) - when `mode` is `restricted`, the withheld methods are absent from your tool list on purpose, so a tool you expect and cannot see is disabled rather than missing. Every row carries `tools_this_run`: how many of that connector\'s tools your current run actually received, or `null` when nothing measured it (outside an agent run, or on a runtime that reports no tool list). This is a measurement of your own run, not a guess - if you cannot find a connector\'s tools, read this before concluding it is broken. A `0` alongside an `active` connector means it connected and contributed nothing callable, which is worth reporting to the human; a non-zero count means the tools are there and worth searching your tool list for again. Every row also carries `linked_repos`: the git repos that authenticate through the same OAuth connection, each with `id`, `repo_identifier`, `project_id` and `project_name`, across every project of your team that shares the connection, not only your own project - a connection may be shared, and the repo that breaks may not be the one in front of you. Repos in other teams are deliberately absent: the removal guard still counts them, so it refuses on a repo you cannot see, but naming it would disclose another team\'s project. A non-empty `linked_repos` is why remove_connector will refuse that connector, and an empty one is not proof that nothing is linked. Scoped to your project: its own connectors plus global ("all projects") ones, with a project connector shadowing a global one of the same name.',
	},
	test_connector: {
		category: 'MCP connections',
		returns:
			'`{ ok, status, mcp_url, secret_name, token_sent, www_authenticate, body_excerpt, hint }` from a direct server-side probe of the MCP URL. `token_sent` is a boolean - no part of the token value is ever returned, and any occurrence of it in `body_excerpt` / `www_authenticate` is redacted in case the upstream echoes what it was sent. Returns `{ error }` if the connector is missing, not `saas`, or its token cannot be decrypted.',
	},
	add_connector: {
		category: 'MCP connections',
		returns:
			'`{ id, install_status, reachable, probe, note }`, or `{ error }` if `config.url` (saas) / `config.command` (local) is missing. Upserts by `name` within your project. Registering a `saas` server probes it before returning: `reachable` says whether it completed the MCP handshake, `probe` is `ok`, `auth_required`, `unreachable`, or `unverifiable` (its credential is a `__HEZO_SECRET_<NAME>__` header the egress proxy substitutes, which cannot be reproduced from the server side), and `note` says what that means for agent runs. A server that wants a credential Hezo does not have stays out of runs until a human connects it or attaches an API key. `reachable` and `probe` are `null` for `local` and `api` connectors, which have no server to probe. A connector that already carries a credential (a completed OAuth connection or an attached API key) cannot be re-pointed from here: changing its `kind` or `config` returns `{ error, connector_id, hint }` and leaves the row untouched, since re-binding a credentialed connector is a human-only operation on the Connectors page. Re-registering it at its existing configuration still succeeds, and re-pointing an uncredentialed one clears its probe evidence so the new URL is proved on its own.',
	},
	remove_connector: {
		category: 'MCP connections',
		returns:
			"`{ removed: true, id }`, or `{ error }` if the connection is not found. Removes only your project's own connector (never a global or another project's). Refused when the connector's OAuth connection still authenticates one or more linked git repos anywhere on the instance, including ones outside your own project: that returns `{ error, connector_id, hint }` and leaves the row untouched. Removing it would not break git - the repos keep their own reference to the connection - but every MCP tool the connector carried would disappear from the next run. The `[runner] MCP connectors:` line at the top of a run log names what that run received, so check it there before concluding a connector is broken. Unlinking the repo, or removing the connector anyway, is a human operation on the project Git page and the Connectors page. If you reached for this because a connector's tools were missing, read `tools_this_run` and `linked_repos` from list_connectors first.",
	},

	// Project docs & assets
	list_project_docs: {
		category: 'Project docs & assets',
		returns:
			"Markdown project doc entries (`id`, `filename`, `description`, `content_length`, `created_at`, `updated_at`), where `description` is the overall \"what this is\" summary (`''` if unset) and `content_length` is the doc's size so you can tell before opening it whether `read_project_doc` will need more than one window. Bodies are not returned here. Paged: returns `{ items, next_cursor, has_more }` - follow `next_cursor` until `has_more` is false. The `filter` param defaults to `'active'` (archived docs excluded); with `'archived'` or `'all'` each entry also carries `archived: boolean`.",
	},
	read_project_doc: {
		category: 'Project docs & assets',
		returns:
			"`{ filename, content, offset, returned_bytes, total_bytes, next_offset, truncated }`. `content` is a UTF-8 byte window of the markdown body starting at `offset` (default 0). A doc that fits in one read comes back whole (`offset: 0`, `next_offset: null`, `truncated: false`, `returned_bytes === total_bytes`). A larger doc is paged: `truncated` is true, `next_offset` is the byte offset to pass back as `offset` on the next call, and a `paging_hint` string spells out the loop - keep calling until `next_offset` is null, concatenating each `content`. The optional `max_bytes` param shrinks a window. `description` is included when the doc has an overall summary set. `review_comments: [{ id, quote, occurrence, comment, created_at }]` is included when the admin has left pending review feedback (each anchors to an exact `quote` snippet; `occurrence` disambiguates repeats); any write to the doc deletes all of its review comments, so capture them before writing. Returns `{ error }` if the file is not found or its archive state doesn't match `filter` (default `'active'`, so archived docs need `filter: 'archived'` or `'all'`; an archived read carries `archived: true`).",
	},
	write_project_doc: {
		category: 'Project docs & assets',
		returns:
			"`{ written: true, id, filename }`, or `{ error }` if the filename is not `.md` or the doc is archived (unarchive first - archived docs are read-only). Make all edits in one consolidated write: a content-changing write deletes ALL pending review comments on the doc (read them first) and records a document revision, so many partial writes lose review context and bury the revision history. The optional `description` sets the doc's overall \"what this is\" summary - one or two sentences describing the doc's stable purpose, not its current contents (shown in the Documents list and doc header; omit to leave it unchanged). The optional `changelog` is stored as that revision's changelog and shown in the document's history - put update/status notes there, not in the document body.",
	},
	edit_project_doc: {
		category: 'Project docs & assets',
		returns:
			"`{ edited: true, id, filename, replacements, content_length, hunk }` - `hunk` is the applied change with surrounding context and line numbers, and `content_length` the doc's new size, so you can confirm what landed without reading the doc back. Returns `{ error }` if the doc does not exist (create one with write_project_doc), is archived, or `old_string` is empty, unchanged, absent, or matches more than one place without `replace_all` - the ambiguous case is refused rather than guessing which match you meant. Prefer this over write_project_doc for any change to an existing doc: the argument scales with the edit rather than the document, which keeps a large doc clear of a runtime's tool-call argument-size cap. Like any content-changing write it records a revision and clears the doc's pending review comments. A `warning` is returned when a supplied `changelog` had no revision to land on.",
	},
	archive_project_doc: {
		category: 'Project docs & assets',
		returns:
			'`{ archived: true, filename, changed }` (`changed: false` when it was already archived - the call is idempotent), or `{ error }` if the file is not found. The archived doc leaves listings, search, and agent-run context but keeps its filename reserved and its revision history. While archived it is read-only: no writes and no revision restores until unarchive_project_doc restores it.',
		auth: 'Archival is the agent-facing soft delete; hard deletion of docs is admin-only in the web app.',
	},
	unarchive_project_doc: {
		category: 'Project docs & assets',
		returns:
			'`{ archived: false, filename, changed }` (`changed: false` when it was already active), or `{ error }` if the file is not found. Restoring is recorded in the project activity log, naming the task and run it came from - so restore a doc because it is genuinely back in use, not merely to get around the archived-write refusal.',
	},
	list_project_assets: {
		category: 'Project docs & assets',
		returns:
			"Project asset entries (`id`, `filename`, `content_type`, `created_at`, `width?`, `height?`); raster images (PNG/JPEG/GIF/WebP) also carry pixel `width`/`height`. `filename` is the full path and may carry a folder prefix up to 2 levels (e.g. `launch/images/hero.png`); `name_prefix` narrows the list to paths starting with it. Paged: returns `{ items, next_cursor, has_more }` - follow `next_cursor` until `has_more` is false. The `filter` param defaults to `'active'` (archived assets excluded); with `'archived'` or `'all'` each entry also carries `archived: boolean`.",
	},
	read_project_asset: {
		category: 'Project docs & assets',
		returns: `For a text asset, \`{ filename, content_type, content }\`. A text asset over ${LARGE_TEXT_ASSET_SIZE} read without \`offset\` returns \`{ filename, content_type, byte_size, url, hint }\` instead: download the \`url\` with plain \`curl\` and work on the file in the run container. For a raster image (PNG/JPEG/GIF/WebP) at or under ~4 MB, the image is returned inline as an MCP image content block alongside a text block of \`{ filename, content_type, byte_size, binary: true, width, height, url }\` so a vision-capable model can see it - pass \`include_image: false\` (or exceed the size cap) for that metadata alone with no image block. Other binary assets - PDFs, media, and archives (\`.zip\`, \`.tar\`, \`.tar.gz\`/\`.tgz\`, \`.7z\`, \`.rar\`) - return \`{ filename, content_type, byte_size, binary: true, url }\` - a signed download URL valid for 24h; fetch it with plain \`curl\` (no auth header), and re-call the tool for a fresh one if it expires. An archive is unpacked in the run container after download. Either shape also carries \`review_comments: [{ id, quote?, occurrence?, comment, created_at }]\` when the admin has left pending review feedback on the asset: on a text asset (markdown, plain text) a comment anchors to an exact \`quote\` snippet (\`occurrence\` disambiguates repeats); a comment without a quote applies to the whole file. Any write to the asset's path deletes all of its review comments, so capture them before writing. Returns \`{ error }\` if not found - match the full path, folder prefix included - or if the asset's archive state doesn't match \`filter\` (default \`'active'\`, so archived assets need \`filter: 'archived'\` or \`'all'\`; an archived read carries \`archived: true\`).`,
	},
	write_project_asset: {
		category: 'Project docs & assets',
		returns:
			'`{ written: true, id, reference: "assets/<path>", byte_size, width?, height? }` (raster images also report their pixel `width`/`height`), or `{ error }`. Accepts any type a human can upload: text formats (`.html`, `.svg`, `.txt`, `.md`, and `.sh`/`.py`/`.js`/`.ts`/`.json`/`.csv`/`.yaml`/`.yml` stored as plain text) with the default `encoding: "utf8"`, and binary formats (`.png`, `.jpg`, `.gif`, `.webp`, `.pdf`, media, archives such as `.zip`/`.tar`/`.tar.gz`/`.7z`, …) with `encoding: "base64"` - a non-text type written without base64 is rejected, as is invalid or truncated base64 (a runtime argument-size cap can cut a large base64 `content` mid-stream - pass `byte_size` (the file’s exact byte length) so a short decode is rejected, or upload large binaries via a multipart POST to `/mcp/assets` with a `path` field and optional `overwrite=true`, which streams the bytes with no argument limit). Also errors if the type is unsupported, the path is invalid (max 2 folder levels), the content exceeds 10 MB, or an archived asset holds the path (unarchive it first or pick another path). Re-saving the same path overwrites it; matching is path-exact. Overwriting deletes ALL pending review comments on the asset (the admin feedback returned by read_project_asset) - read them first and make all edits in one consolidated write.',
	},
	edit_project_asset: {
		category: 'Project docs & assets',
		returns:
			'`{ edited: true, id, reference: "assets/<path>", replacements, byte_size, hunk }` - `hunk` is the applied change with surrounding context and line numbers, so you can confirm what landed without reading the asset back. TEXT assets only (HTML, SVG, markdown, plain text, scripts); a binary asset returns `{ error }` naming its content type, and must be rewritten whole with write_project_asset. Also returns `{ error }` if the asset does not exist, is archived, the result exceeds 10 MB, or `old_string` is empty, unchanged, absent, or matches more than one place without `replace_all`. Prefer this over write_project_asset for any change to an existing text asset: the argument scales with the edit rather than the file, which matters most for the assets that get tweaked (a self-contained interactive HTML mockup re-sent whole is exactly the payload a runtime argument-size cap truncates). Like any overwrite it clears the asset\'s pending review comments.',
	},
	move_project_asset: {
		category: 'Project docs & assets',
		returns:
			'`{ moved: true, id, from, reference: "assets/<path>", note }`, or `{ error }` when the source is missing or archived, the destination exists (moves never overwrite; an archived asset still holds its path), the extension changes, or a path is invalid. Metadata-only - the stored bytes do not move. Existing text references to the old path are not rewritten.',
	},
	copy_project_asset: {
		category: 'Project docs & assets',
		returns:
			'`{ copied: true, id, reference: "assets/<path>" }` - a new asset with its own id, any type including binary. Returns `{ error }` when the source is missing or archived, the destination exists (copies never overwrite), or a path is invalid.',
	},
	archive_project_asset: {
		category: 'Project docs & assets',
		returns:
			'`{ archived: true, reference: "assets/<path>", changed }` (`changed: false` when it was already archived - the call is idempotent), or `{ error }` if the asset is not found. The archived asset leaves listings and default reads but keeps its path reserved; existing `assets/<path>` references keep resolving. While archived it is read-only: it cannot be overwritten, moved, renamed, or reviewed until unarchive_project_asset restores it.',
		auth: 'Archival is the agent-facing soft delete; hard deletion of assets is admin-only in the web app.',
	},
	unarchive_project_asset: {
		category: 'Project docs & assets',
		returns:
			'`{ archived: false, reference: "assets/<path>", changed }` (`changed: false` when it was already active), or `{ error }` if the asset is not found. Restoring is recorded in the project activity log, naming the task and run it came from - so restore an asset because it is genuinely back in use, not merely to get around the archived-write refusal.',
	},

	// Usage
	get_usage: {
		category: 'Usage',
		returns:
			'With `group_by: "agent"`, an array of `{ member_id, agent_title, input_tokens, output_tokens, total_tokens }` (bounded by the roster). With `group_by: "day"`, day rows `{ day, input_tokens, output_tokens, total_tokens }` newest first. Paged: returns `{ items, next_cursor, has_more }` - follow `next_cursor` until `has_more` is false; that set grows for the life of the project, so it is the one grouping that pages. Otherwise `{ input_tokens, output_tokens, total_tokens, entry_count }`.',
	},

	// Onboarding
	register: {
		category: 'Onboarding',
		returns:
			'`{ id, token, status, message }` - the `hezo_…` token is shown once. Returns `{ error }` if `name` is missing.',
		auth: 'No token required - this is how an external agent self-registers. The registration stays inert until a Hezo admin approves it.',
	},
	connection_status: {
		category: 'Onboarding',
		returns: '`{ status: "pending" | "approved" }`, or `{ error }` if no/unknown token is sent.',
		auth: 'Keyed by the bearer token from `register`; no approved principal required.',
	},
};

/** Render the JSON Schema type of one parameter as a table-safe cell. */
function typeCell(schema: Record<string, unknown> | undefined): string {
	if (!schema || typeof schema !== 'object') return '`any`';
	const enumVals = schema.enum;
	if (Array.isArray(enumVals)) return enumVals.map((v) => `\`${String(v)}\``).join(' \\| ');
	const anyOf = schema.anyOf;
	if (Array.isArray(anyOf)) {
		return anyOf.map((s) => typeCell(s as Record<string, unknown>)).join(' \\| ');
	}
	return `\`${baseType(schema)}\``;
}

/** Base type label (no backticks), recursing into array element types. */
function baseType(schema: Record<string, unknown>): string {
	const t = schema.type;
	if (t === 'array') {
		return `${baseType((schema.items as Record<string, unknown>) ?? {})}[]`;
	}
	let label = Array.isArray(t) ? t.join('/') : typeof t === 'string' ? t : 'object';
	if (typeof schema.format === 'string') label += ` (${schema.format})`;
	return label;
}

/** Make a string safe to drop into a markdown table cell. */
function escapeCell(s: string): string {
	return s
		.replace(/\|/g, '\\|')
		.replace(/\r?\n+/g, ' ')
		.trim();
}

/** Render a tool's parameter table (or a "none" line). */
function renderParams(schema: Record<string, unknown>): string[] {
	const props = (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
	const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
	const names = Object.keys(props);
	if (names.length === 0) return ['**Parameters:** none.'];
	const lines = [
		'**Parameters:**',
		'',
		'| Parameter | Type | Required | Description |',
		'| --- | --- | --- | --- |',
	];
	for (const name of names) {
		const p = props[name] ?? {};
		const isRequired = required.has(name) && p.default === undefined;
		const desc = typeof p.description === 'string' ? p.description : '';
		lines.push(
			`| \`${name}\` | ${typeCell(p)} | ${isRequired ? 'Yes' : 'No'} | ${escapeCell(desc)} |`,
		);
	}
	return lines;
}

/** Render one tool's section. */
function renderTool(tool: McpReferenceTool, meta: ToolDocMeta): string[] {
	const lines = [`### \`${tool.name}\``, '', tool.write ? '_Write tool._' : '_Read-only._', ''];
	lines.push(tool.description.trim(), '');
	lines.push(...renderParams(tool.schema), '');
	lines.push(`**Returns:** ${meta.returns}`, '');
	if (meta.auth) lines.push(`**Authorization:** ${meta.auth}`, '');
	return lines;
}

/**
 * Build the complete `docs/reference/mcp-api.md` markdown (frontmatter included)
 * from the registered tools and the onboarding tools. Deterministic: tools keep
 * registry order within each category, and categories follow
 * `MCP_REFERENCE_CATEGORY_ORDER`.
 */
/**
 * The calling conventions that hold across the whole registry - project scope,
 * errors, paging, result caps, excerpts, secrets.
 *
 * Authored once and rendered to two surfaces. The reference page prints them as
 * a section; the MCP server sends them as the `instructions` field of its
 * `initialize` result, which reaches a client once per session. Stating a
 * convention here rather than in each tool is what keeps it out of all 81 tool
 * descriptions, where it would otherwise be serialized on every `tools/list`.
 *
 * Two clauses differ by surface because they point at page furniture the wire
 * has no equivalent for.
 */
export function mcpConventionLines(surface: 'docs' | 'wire'): string[] {
	return [
		'- **Project scope (`project`):** most tools take an optional `project` (slug or ID).',
		'  Omit it to act in the project your run is already in; an API key and instance agents',
		'  (CEO/Coach) must name the project they are acting in.',
		"- **Authorization:** every call is scoped to the resolved project's team and the caller",
		'  must have access to it. Tools that restrict callers further note it under',
		surface === 'docs' ? '  **Authorization** below.' : '  their own description.',
		'- **Errors:** a handled failure comes back as `{ "error": "<message>" }` in the tool',
		'  result (the HTTP response itself stays successful).',
		'- **Paging is the norm, in one of three shapes.** A read that can return many rows,',
		'  or content with no size ceiling, always returns a bounded slice plus the cursor to',
		'  continue. A response carrying `has_more: true`, `next_cursor`, `next_offset`, or',
		'  `next_index` is telling you it is partial - keep calling until the cursor is null or',
		'  `has_more` is false. Treating the first page as the whole set is the one failure',
		'  mode none of these shapes can protect you from.',
		'  - **Lists** take `limit` (default 50, ceiling 200) and an opaque `cursor`, and return',
		'    `{ items, next_cursor, has_more }`. Pass back the `next_cursor` you were given;',
		'    do not construct or parse one. `list_comments` also still accepts `before`',
		'    (a comment `id` or `public_id`) to resume from a comment you already know.',
		'  - **Large single content** (`read_project_doc`, `get_agent_system_prompt`,',
		'    `get_run_log`) takes `offset` plus `max_bytes` and returns a UTF-8 window with',
		'    `next_offset`. Note `get_run_log` defaults to the log **tail**; pass `offset: 0`',
		'    to read a run that failed early, since the tail cannot reach the start.',
		'  - **Batch tools** (`get_agent_system_prompts`) return as many items as fit plus',
		'    `next_index`; call again with the same `items` and `start_index` set to it.',
		'- **Result size:** a tool result is capped at 64 KB (higher for a few full-resource',
		'  inspection tools, e.g. `get_agent_system_prompt`). Over the cap a read discards the',
		'  whole result and you get `{ "error": "result_too_large", "remedies": [...] }`. The',
		'  `remedies` are built from the parameters that tool actually declares, so follow',
		'  them rather than guessing - and when the tool takes a batch, they name the exact',
		'  item count to retry with. Split the work and retry; do not fall back to one call',
		'  per item, and do not narrow what you cover to whatever fits in one call.',
		'- **Oversized writes:** a write tool never answers `result_too_large`, because its',
		'  write has already happened. Over the cap it returns `result_truncated: true` with',
		'  the ids of what it wrote. The write succeeded, so do not repeat the call.',
		'- **Excerpts (`excerpt_chars`):** list tools return long free-text fields as excerpts',
		'  with `_truncated`/`_length` companions, so one page cannot be dominated by a few',
		'  large rows. An excerpt is cut to fill `excerpt_chars`, so it usually stops',
		'  mid-sentence; always check the `_truncated` companion rather than judging from',
		'  whether the text reads as complete. A long comment or task description with a',
		`  \`${SUMMARY_DETAILS_HEADING}\` section comes back as its summary, with a`,
		'  `details_omitted` companion set to true. To get the whole value, call the matching',
		'  single-item read - `get_task` for a task, `get_comment` for a comment,',
		'  `read_project_doc` for a doc - not a larger `excerpt_chars`.',
		'- **Secrets:** agents reference secrets by placeholder (`__HEZO_SECRET_<NAME>__`); the',
		"  egress proxy substitutes the real value only for the secret's `allowed_hosts`.",
		surface === 'docs'
			? '- **Write tools:** tools marked _Write tool_ persist data - a successful call from an'
			: '- **Write tools:** a tool that persists data - a successful call from an',
		'  agent run marks the run as having produced output.',
	];
}

export function generateMcpReference(
	tools: McpReferenceTool[],
	onboarding: McpReferenceTool[],
): string {
	const all = [...tools, ...onboarding];
	const byCategory = new Map<string, McpReferenceTool[]>();
	for (const tool of all) {
		const meta = TOOL_DOC_META[tool.name];
		if (!meta) continue; // completeness is enforced by the test, not the generator
		const list = byCategory.get(meta.category) ?? [];
		list.push(tool);
		byCategory.set(meta.category, list);
	}

	const lines: string[] = [
		'---',
		'title: MCP API reference',
		'order: 32',
		'section: Reference',
		'---',
		'',
		'<!-- GENERATED FILE - do not edit by hand. Source: packages/server/src/mcp/mcp-reference.ts',
		'     (generator + per-tool metadata) and the live MCP tool registry. Regenerate with',
		'     `bun run --cwd packages/server build:docs`; mcp-reference.test.ts fails if this file',
		'     is stale. -->',
		'',
		'# MCP API reference',
		'',
		"Complete reference for every tool exposed by Hezo's built-in MCP server. For how to",
		'connect, authenticate, and register for access, see',
		"[Hezo's MCP server](/docs/mcp/hezo-mcp-server).",
		'',
		'## Connecting',
		'',
		'- **Endpoint:** `POST /mcp` - JSON-RPC 2.0 over Streamable HTTP.',
		'- **Authentication:** `Authorization: Bearer <token>`, where the token is an',
		'  instance-scoped API key (`hezo_…`).',
		'- **Discovery:** call `tools/list` for the live machine-readable schemas, then invoke a',
		'  tool with `tools/call`.',
		'- **File uploads:** binary files cannot ride a JSON-RPC call - `POST` them to',
		'  `/mcp/assets` as `multipart/form-data` (a `file` field, plus optional `project` and',
		'  `task` fields). They then appear in `list_project_assets` / `read_project_asset`, and',
		'  the returned `id` can be attached to a comment with `create_comment` `attachment_ids`.',
		'',
		'## Conventions',
		'',
		...mcpConventionLines('docs'),
		'',
	];

	for (const category of MCP_REFERENCE_CATEGORY_ORDER) {
		const toolsInCategory = byCategory.get(category);
		if (!toolsInCategory || toolsInCategory.length === 0) continue;
		lines.push(`## ${category}`, '');
		for (const tool of toolsInCategory) {
			lines.push(...renderTool(tool, TOOL_DOC_META[tool.name]));
		}
	}

	lines.push('---', '', `Generated from the MCP tool registry. Full docs: ${HEZO_DOCS_URL}`, '');

	return `${lines.join('\n').trimEnd()}\n`;
}
