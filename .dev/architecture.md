# Hezo Architecture

The single design reference for Hezo. It describes what the system **does** and how
the pieces fit together — verified against the code in this repo, not a wish-list.

It deliberately **summarizes** rather than reproduces: there is no endpoint-by-endpoint
REST reference and no column-by-column schema here. For the authoritative shapes, read
the code (`packages/shared/src/types/common.ts` for every enum, the route modules under
`packages/server/src/routes/`, the migrations under `packages/server/migrations/`).

- Contributor setup (prerequisites, dev server, test commands) lives in
  [`../.github/CONTRIBUTING.md`](../.github/CONTRIBUTING.md).
- Agent-authoring conventions, testing tiers, and the rules every change must follow
  live in [`../AGENTS.md`](../AGENTS.md). This document gives the *architectural* view;
  `AGENTS.md` gives the *rules*. Where they overlap, `AGENTS.md` is authoritative for
  "how to write code here" and this doc cross-references it instead of duplicating.

When the code changes, change this doc to match — describe the current state, never a
changelog.

---

## 1. System overview & product model

Hezo is a **self-hosted web application that orchestrates teams of AI agents**. Each
agent plays a defined role (Captain, Engineer, Architect, …) and runs as a headless CLI
process inside the project's Docker container. Humans sit on top as **board members**,
steering strategy, approving decisions, and managing budgets. The primary surface is a
**task tracker**: agents receive work as tickets, report progress in threaded comments,
and surface options/previews/approvals to the board.

Hezo ships as a **single self-contained binary** — no external database, no cloud
account. One instance hosts multiple teams with full data isolation.

**What Hezo is:** an org-chart and governance layer for agents; a task tracker where
agents do the work; a cost-control system with per-agent and per-project budgets; an
observability layer with full tool-call tracing.

**What Hezo is not:** a chatbot (agents have jobs, not chat windows), an agent framework
(it orchestrates agents, it doesn't build them), a workflow builder, or a prompt
manager (agents bring their own models and runtimes).

---

## 2. Tech stack & monorepo layout

| Layer | Choice |
|---|---|
| Server | Hono (TypeScript) on the **Bun** runtime |
| Binary | `bun build --compile` → one cross-platform executable |
| Database | Behind the `Db` interface (`src/db/database.ts`): **PGlite** (embedded Postgres, in-process, persisted to `~/.hezo/pgdata`) by default, or **external Postgres 14+** via `--database-url`/`database.url` (node-postgres pool) |
| Frontend | React 19 + TanStack Router + TanStack Query, Tailwind + Radix UI; bundled into the binary |
| Realtime | WebSocket row-change events → client invalidates React Query keys |
| Agent interface | MCP (Streamable HTTP) at `POST /mcp` via `@modelcontextprotocol/sdk` |
| Crypto | AES-256-GCM at rest; master key held in memory only |
| Containers | Docker Engine API or a managed sandbox service, behind one `ContainerEngine` seam — a pool per project, one run per container, started on demand and retired per member a few seconds after its run releases it unless a job in the project is ready to take it (a live assistant chat holds one member for 2 minutes), or sooner when another project needs the memory |

**Monorepo** — Bun workspaces + Turborepo. **Four** packages plus a root `agents/`
tree:

```
packages/
├── server/   # Hono + PGlite + MCP backend; compiles to the binary (embeds web)
├── web/      # React frontend, bundled into the server binary at build time
├── shared/   # Shared enums, types, crypto, budget math, mention parsing (@hezo/shared)
└── ui/       # The primitives more than one app draws with (@hezo/ui)
agents/       # Agent system-prompt markdown — the source of truth for seeded roles
```

- **`packages/shared`** (`@hezo/shared`) is the home of every cross-cutting enum and
  type (`src/types/common.ts`), the provider→runtime maps, BIP39/HKDF crypto helpers,
  budget math, and mention parsing. Add new status/type values here first —
  no raw status strings in `server`/`web` (see `AGENTS.md` › Conventions).
- **`packages/ui`** (`@hezo/ui`) holds the primitives a second app draws with — the
  dialog and confirmation, the button, input, textarea, toggle and password field, the
  badges and callout, card, breadcrumb, data table, tooltips, selects, segmented control,
  filter pills, avatar, brand mark, theme menu, and the shortcut binding and keycap behind
  them. Source-only, with an `exports` map, so a consumer transpiles it the way `web`
  already transpiles its own `.tsx`. **Three rules keep it importable**: no copy is
  resolved inside it (every user-visible string is a prop with an English default, and
  `web`'s `components/ui/` wrappers supply the translated one); no class string reads a
  raw `var(--token)` — `bg-overlay`, never `bg-[var(--overlay)]`, because the raw
  property is undefined wherever a consumer namespaces its own and the backdrop then
  goes transparent with nothing in the markup to say so; and nothing here imports a
  router, a store or a fetch layer. What a consumer must define is the `@theme` colour
  surface those classes name, plus `text-eyebrow`, and **its stylesheet must name this
  package as a Tailwind source** — the scan root stops at the consuming app, so without
  that every utility used only by a primitive is missing from the stylesheet and the
  component renders unstyled with nothing to say so. `web` declares it in `index.css`
  and `test/stylesheet-sources.test.ts` holds it there.
  **A tone reaches the screen twice, from one table.** `tone.ts` holds the `Tone`
  union and the tint/solid/dot class pairs, and exports them: `Badge` draws a tone as a
  pill, `Callout` as a block of prose (deriving `role="alert"` for the destructive tone
  and `role="status"` otherwise, which a hand-rolled tinted `<div>` carries neither of),
  and a consumer composing a third shape reads the same rows rather than restating them.
  **Its props types are part of the contract.** Every component exports its own
  `*Props`, because `ComponentProps<typeof X>` erases the parameter of a generic — a
  consumer cannot wrap `DataTable`, `SegmentedControl` or `FilterPills` type-safely
  without them.
  **Three things a consumer supplies, each failing loudly rather than guessing**:
  `ThemeProvider` takes a required `storageKey`, since a default would be a name every
  app on one origin shares (`web` passes `THEME_STORAGE_KEY` from `lib/theme.tsx`, which
  the pre-paint script in `index.html` duplicates under the guard in
  `test/theme-first-paint.test.tsx`); `TooltipProvider` is mounted once near the root,
  because the cross-tooltip delay grouping lives on it and one provider per tooltip is
  no grouping at all; and `Logo` takes its `src`, `alt` and wordmark, since the package
  ships no image and a baked-in path resolves against whichever app is serving.
  **Density is the consumer's choice, made once.** A consumer wanting 44px touch targets
  sets `data-density="touch"` on `<html>` (there, so portalled dialogs and menus are
  covered); every stacked control - the buttons `ConfirmDialog` renders for it included -
  takes a 44px floor through the `in-data-[density=touch]:` variant, and an isolated
  control (a close button, a menu trigger, a switch) is 44px in every density through the
  pseudo-element `density.ts` exports. `web` does not opt in. There is no `pointer-coarse`
  branch: one attribute, one variant.
  **A component stays in `web` when it names a Hezo concept** — an actor, a budget, an
  archived asset — or when its copy is a paragraph rather than a word: a sentence with a
  node in it goes through the catalog whole, which a label prop cannot do. That is why
  `device-code-steps` and `expandable-text` did not move, and why `tabs` did not (it
  binds to the router).
  **It runs its own tier** (`packages/ui/test/`, `bun run test --package ui`, one CI
  job), rendering every primitive with no provider of any kind. That is the property the
  package exists to have, and the web suite — which always supplies a catalog and a
  router — is structurally unable to check it.
- **`packages/server`** imports from `shared` and embeds `web` at build time.
- **`agents/`** holds role prose by team (`app-dev/`, `blank/`, `influencer/`, `investment/`), the two
  instance roles (`_instance/ceo.md`, `_instance/coach.md`), and reusable `_partials/`.
  The build bakes only `blank/` + `_instance/` into `agents-bundle.json` (the DB seed reads
  them at startup); marketplace team dirs (those with a `team.json`) are compiled into
  committed `marketplace/teams/*.json` and **excluded from the binary** (see § Team
  marketplace). See `AGENTS.md` › Layout for which layer (`SHARED_INSTRUCTIONS`, a
  `_partial`, or a role `.md`) new guidance belongs in.

---

## 3. Data model (distilled)

PGlite holds ~64 tables. They group by domain; the load-bearing **design decisions**
matter more than the column lists.

**Identity & membership.** A unified **`members`** base table is the single identity for
every team participant, discriminated by `member_type` (`agent` | `user`). `members.id`
*is* the agent/user-in-team id — every assignee/author/actor FK points at it, no
secondary keys. Two extension tables hang off it: `member_agents` (system prompt,
runtime/effort, budgets, heartbeat, org chart, `touches_code`, optional
`model_override_*`, plus identity — `human_name`/`human_name_slug`/`gender`/`avatar_spec`,
see § Agent identity) and `member_users` (role, `role_title`, `permissions_text`,
`project_ids`). Global human identity lives in `users` + `user_auth_methods` (OAuth
login links — no password, no email column).

### Teams, projects & repos

**Teams, templates, projects.** `teams` is the tenant; a **project owns exactly one
team** (`projects.team_id → teams.id`, `UNIQUE` — the 1:1 invariant in § 4). `agent_types`
is a first-class catalog of role templates (built-in + custom); `team_templates` +
`team_template_agent_types` define team "recipes" (which roles, the org chart via
`reports_to_slug`, per-template config overrides). `projects` carries `task_prefix`,
container config, dev ports, the designated repo, `is_internal` (only HQ), and a nullable
`archived_at` soft-delete stamp (NULL = active). Archiving a project (superuser-only
`POST /projects/:id/archive`, from the settings page) sets `archived_at`, cancels in-flight
runs, and **tears its containers down** — `teardownContainer(..., { removeWorkspace: false })`,
the same path project deletion takes minus the workspace, which survives so unarchiving finds
the repo clone and any unpushed commits intact. It deliberately does not merely *stop* the
container: a stopped container is a `suspended` pool member, which is a resume rung on the
pool ladder, so the next wakeup brought it straight back and in the meantime it sat on the
global Containers page unreapable (the orphan sweep counts a suspended member as referenced,
and `planIdleShutdown` keeps one warm member per project by design). Retirement is therefore
enforced on both sides: every dispatch query filters `archived_at`
(`activateAgent`'s task select and its `payload.task_id` path, `tryDispatchProgressUpdate`,
and the startup self-heal / restart / mount-repair passes), and `acquireRunContainer` +
`ensureProjectContainerRunning` throw `ProjectArchivedError` as the last line rather than
silently provisioning. `JobManager.retireArchivedProjectContainers` runs once at startup to
tear down containers left behind by an instance that archived under the old behaviour.
`CONTAINER_LISTING_SQL` is deliberately *not* filtered by `archived_at` — an archived project
drops off the Containers page because it holds no container, not because the page hides one
that still costs memory. The `GET /projects` index filters to active by default
(`?filter=active|archived|all`, mirroring the docs/assets soft-delete), so an archived project
drops out of the left rail while keeping its tasks/history. Unarchiving
(`POST /projects/:id/unarchive`) clears the stamp and restores rail visibility; there is no
container to restart by then, and the next run provisions a fresh one.

**Rail order.** `projects.display_order` (INTEGER NOT NULL) is the operator's own ordering
of the project rail, ascending — 1 is the topmost avatar. Every project listing sorts
`display_order ASC, created_at DESC`; the tiebreak preserves the newest-first behaviour the
rail had before the column existed (migration 042 backfilled positions in exactly that
order, so upgrading is a visual no-op). `project-create.ts` inserts at
`MIN(display_order) - 1` so a new project still lands on top without renumbering anything;
values drift negative and self-heal, because a reorder renumbers the whole visible list
back to 1..N. Reordering is `PUT /project-display-order` with the full ordered id list —
a *collection*-level route (it spans projects across many teams, so it takes
`requireSuperuser` rather than `requireProjectAccessMiddleware`, and lives outside the
`/projects/…` tree because Hono's `/projects/:projectId/*` pattern also matches
`/projects/<word>`). It renumbers in one `unnest … WITH ORDINALITY` statement, rejects
archived/internal/unknown ids with a 400, and signals `broadcastProjectsChanged` on the
global `projects:global` room (no row data — the index is authorized per caller) so every
open shell re-orders live. The MCP `list_projects` tool is deliberately unaffected and
keeps its alphabetical `ORDER BY p.name`.

**Repos.** `repos` stores a GitHub `owner/repo` identifier; the segment after the owner
is the display label, worktree directory name, and `@mention` handle. The **first** repo
linked to a project becomes its immutable `designated_repo_id` (`ON DELETE RESTRICT` +
a 409 `DESIGNATED_REPO_IMMUTABLE` guard). Adding a repo is **asynchronous**: `POST
/repos` validates GitHub-side access (or creates the repo upstream), inserts the row
with `setup_status = 'pending'` and its `can_push` verdict, and returns immediately; the slow half — container up,
in-container clone, first-repo designation + approval finalize — runs in a tracked
background task (`services/repo-provisioning.ts`) and settles the row to
`ready`/`failed` (`setup_error` records why), broadcast to the team room as a `repos`
UPDATE. Failures never delete the row: designation is still deferred until a checkout
exists (the gate never half-opens), and POSTing the same repo again reclaims a
`failed` row back to `pending` and re-runs setup (a live `pending` duplicate 409s
`REPO_SETUP_IN_PROGRESS`; a `ready` duplicate 409s `REPO_NAME_TAKEN`). Rows still
`pending` at boot were lost with the previous process — `JobManager.reconcileOnStartup`
parks them `failed` so they surface as retryable instead of spinning forever.

**Push access (`repos.can_push`).** A 200 from `GET /repos/:owner/:repo` proves only
*read* — a read-only collaborator gets one, and so does anyone on a public repo — so
`validateRepoAccess` (`services/github.ts`) also reads `permissions.push` off that same
response and `repos.can_push` records it (`true`/`false`/`NULL` = unknown, never assumed
true). `refreshRepoPushAccess` (`services/repo-push-access.ts`) re-checks it wherever the
server already holds the connection token — `performRepoSetup` (link, retry, reclone) and
the admin `git-state` panel — so an access change made on GitHub after linking is picked
up. Only a definitive answer overwrites the stored one (`permissions.push` on a 200, or a
hard 403/404); a locked vault, a network failure, or a 5xx leaves it untouched rather than
demoting a writable repo to read-only. `can_push === false` never blocks the link (a
read-only reference repo is legitimate) — it surfaces as a "No write access" badge in the
Git settings page and as a per-repo read-only note in the agent's Repository prompt block
(`buildRepositoryBlock`). Nothing about a run is per-repo scoped — one account-level SSH
key and one account-wide OAuth token serve every linked repo — so this column is the only
place a genuine per-repo write restriction is represented.

### Tasks & threads

**Tasks & threads.** `tasks` are Linear-style tickets with a frozen `identifier`
(`<task_prefix>-<n>`, e.g. `IN-42`), a required `assignee_id → members.id`, `rules`, and
an agent-maintained `progress_summary`. `progress_summary` is agent-only on the write side:
`PATCH /api/projects/:projectId/tasks/:taskId` 403s a non-agent caller carrying the field,
and the web task view renders that card read-only. It is the agent's own account of its
work, handed back to the next run in full, so a human rewrite would silently change what
that run believes it did; humans redirect through a comment or `rules` instead.
Numbering is atomic via `project_task_counters`.
`task_view_settings` (one row per task, `ON DELETE CASCADE`) holds which task-page cards are
open, shared by everyone who opens the task: `sections_open` JSONB keyed by `TASK_SECTIONS`,
with a missing row or key meaning `TASK_SECTION_DEFAULT_OPEN`. It is a separate table because
`trg_tasks_updated` stamps `tasks.updated_at` on any update of the row, and `updated_at` is read
as activity (list order, the Captain progress due check, the Coach missed-review sweep, the
open-task list in agent prompts). The single-task GET joins it; `PATCH
…/tasks/:taskId/view-settings` merges into it and skips the write when nothing changes. People
only: no audit entry, no broadcast, no MCP twin.
`task_dependencies` is the many-to-many blocking graph (`UNIQUE`, no self-blocks).
`task_comments` is **polymorphic** over a `content_type` enum + `content` JSONB — `text`,
`system` (timeline entries like `status_change`/`title_change`/`description_change`/`task_link`),
`run` (auto-written when the run is created, inside `createHeartbeatRun`'s transaction, so its
`content` records who is about to run and never how the run ended), `preview`, `action`,
`connect_required`, `credential_request`. Each comment carries a `public_id` slug for
`#comment-<id>` deep-links. A `task_link` entry records **where** in the source task the
mention was written: `source_kind` (`description` | `comment`) plus, for a comment,
`source_comment_public_id` - the anchor the renderer links to, so following a link lands on
the sentence that created the relationship rather than only on its task. Rows written before
the origin was tracked carry neither field and render as description-sourced ones do. The
dedupe stays keyed on `source_task_id` alone, so a target records one entry per related task
(first mention wins) regardless of origin. A human-authored comment keeps `author_member_id` null by
convention but records **which** human in `author_user_id` (nullable FK to `users`), so the
author's uploaded avatar (`user_icons`) resolves alongside their comments; the comments feed
returns a signed `author_icon_url` per row for a human author (else null → initials), and an
`author_avatar_spec` for an agent one, whose sprite is drawn client-side. The feed computes one
more field it does not store: `attachRunStatuses` annotates each `run` row with the run's real
`heartbeat_runs.status` as `run_status`, which is how the collapsed-group chip counts failures.
Inferring them from the sibling `run_failed` notices instead undercounts, because `postFailurePing`
stops writing those after three consecutive failures and never writes one for a cancelled run. `comment_reactions` holds
emoji reactions, keyed by a non-null `member_id` (unlike a comment's nullable
`author_member_id`, which lets an admin author as a null-member "Admin"). Because a reaction needs a real member, a human acting in
a team they can access but aren't a member of resolves to their **HQ (default-team)**
membership (`resolveReactorMemberId`) — the same cross-team identity HQ agents use to act in
other teams' projects — so a superuser can react anywhere, not only in HQ or teams they created.
Title and description edits are recorded on the thread from **both** update paths
(`recordTitleChange` / `recordDescriptionChange` in `services/task-events.ts`), so an agent's
edit leaves the same entry a human's does. A `description_change` payload carries a capped
preview of each end plus the full lengths, never the bodies: the comments skeleton route and
the MCP `list_comments` tool both return a system comment's `content` whole, so a stored body
would ride into every comment fetch and every agent prompt for the life of the task. The
matching `task.updated` audit event omits both ends for the same reason.
Both update paths lock the task row before applying mutation policies and feed atomically captured
before-and-after rows through one event producer.
For direct edits, it emits only real changes to title, description, status, priority, assignee,
progress summary, rules, branch, runtime, and parent. Description, progress-summary, and rules
bodies stay off the audit row; assignee names and parent identifiers are resolved into labels for
the Activity view. Internal task transitions outside these update surfaces need their own event
producer.
Marking a task `done` is gated in both update paths (REST PATCH and MCP `update_task`,
shared helpers in `lib/task-relationships.ts`): every sub-task terminal, no outstanding
pinged-agent activity by others (active runs, pending mention/comment/reply wakeups), and —
for **agent callers only** — no active `@admin` mention on the task lacking a later human
`text` comment or a later card on the task a person answered (`personChoiceSql`, the same
test the heartbeat park check uses, or whose approval an API key decided; an unanswered ask holds the task in a non-terminal status
until a human replies on the task, answers a card on it, or closes it themselves; reading the
mention does not count).
`cancelled` is deliberately ungated.

**Summary and technical details.** A comment body and a task description are one text field
read by two audiences. Text above one marker line (`SUMMARY_DETAILS_HEADING`, `## Technical
details`, matched case-insensitively, outside code fences, first match only) is the summary a
person reads; text below it is the technical details, mainly for agents. Text without the
marker is all summary, so older content and human writing render whole; nothing is
backfilled and no column carries the split. `splitSummaryDetails` in `@hezo/shared`
(`documents/summary-details.ts`) is the one parser: the web renderer folds the details under a
toggle, every preview line (inbox snippet, search lead, approvals, reply target, progress
candidates) takes the summary, and the agent list reads (`list_comments`, `list_tasks`, the
run prompt's Recent Comments rows) return a text that fits the excerpt budget whole and cut a
longer one with a marker to its summary, flagged `details_omitted` (`description_details_omitted`
on a task) with the full length, pointing at `get_comment`/`get_task` for the rest. The comment
placeholder's `text_length` is the summary's length, found by a bounded SQL scan that is only a
size hint. The reads that are themselves instructions
stay whole: the waking comment, a reply's original, `get_comment`, `get_task`, and the run's
own description. Agent writes get advisory warnings from `summaryDetailsWarnings` (long text
with no details, an overlong or empty summary, a near-miss marker, an active mention only below
the marker) and are never rejected - plain language cannot be checked structurally, so the
writing rule in `SHARED_INSTRUCTIONS` carries that half. Server-written task bodies are built
with `joinSummaryDetails`. Every agent-facing statement of the marker interpolates the constant
except the humanizer skill, which is static and has a drift test.

**Task hierarchy is mutable.** `tasks.parent_task_id` is a nullable self-FK
(`ON DELETE SET NULL`, `idx_tasks_parent`) and can be changed after creation through the
same two update paths (REST PATCH and MCP `update_task`) that own every other field: a
value nests, an explicit `null` (or `''` over MCP) promotes to top level, an absent key
leaves it alone. Both surfaces call one shared guard, `resolveParentAssignment` in
`lib/task-relationships.ts`, which resolves the identifier-or-UUID and then rejects a
self-parent, a parent inside the moving task's own sub-tree (the only parent-cycle guard
in the system — `wouldCreateCycle` covers the *dependency* graph only), a parent in a
different project, a move that would breach the depth cap, and nesting an **open** task
under a terminal parent (which would break the invariant `assertChildrenAllClosed`
protects, leaving live work invisible under a reviewed, closed parent).
The depth rule is `depth(newParent) + 1 + height(movingSubtree) <= MAX_SUB_TASK_DEPTH`,
measured in one round trip by `measureParentPlacement` — two recursive CTEs walking up from
the proposed parent and down from the mover, each `team_id`-filtered (because `resolveTaskId`
passes any well-formed UUID through unvalidated) and depth-capped. `assertChildDepthAllowed`
is now a thin caller of that rule with `movingHeight` 0, which is exactly the create-path
behaviour it had before. A successful move records a `parent_change` system comment
(`recordParentChange`) and, when the mover was the former parent's last open sub-task, fires
that parent's `children_closed` wakeup via `wakeTaskIfChildrenClosed` — the same gate a close
would have cleared. The terminal-parent rule is deliberately **not** applied on the create
path, where filing a follow-up sub-task under a closed parent remains legal.

**Superseding.** `POST /projects/:projectId/tasks/:taskId/supersede` (admin only, no tool twin)
closes a task in favour of another open one in the same project. `supersedeTask`
(`services/task-supersede.ts`) locks both rows in id order, refuses itself, a closed end, another
project or open sub-tasks, then in one transaction cancels the task, sets
`tasks.superseded_by_task_id`, archives its unseen `admin_mentions` (`archiveTaskMentions`), and
**moves every open task that waits on it to the replacement**: a plain cancel would release them
before the work that replaces it is done. A task the replacement itself needs finished first,
through any chain of open blockers and sub-tasks, is released instead of deadlocked, and the
`superseded_by` comment names it. Each refusal a person can act on has its own code
(`TASK_CLOSED`, `REPLACEMENT_CLOSED`, `OPEN_SUB_TASKS`), which the dialog translates. The replacement gets a `supersedes` comment and no wakeup. The
link belongs to a cancelled task only: `supersededLinkSets` clears it on any other status write, so
re-opening a task drops it, and `restoreTaskMentions` puts its archived unseen asks back in the inbox.
What follows a person's status change (automations, run termination,
Coach retirement) is `runTaskStatusEffects` (`services/task-status-effects.ts`), shared with the
REST PATCH.

### Goals & progress

**Goals.** `goals` are per-project objectives the Captain tracks (`project_id NOT NULL`;
the `is_internal` HQ project has none, enforced in the service). Each carries a SMART
`title`, a `measurement`, its `actions`, a `target_date`, a `check_frequency` enum (`daily`/`weekly`/`monthly`,
default daily), an admin-set `archived_at` (NULL = active; there is **no** achieved status),
and the Captain-maintained snapshot — `progress_percent` (0–100), a `goal_health` enum
(`pending`/`on_track`/`at_risk`/`off_track`), a `status_blurb`, and `last_checked_at`. The
Captain refreshes these on its heartbeat via a **progress-update run** (below). A goal is
**due** (`getDueGoals`) when its cadence has elapsed since `last_checked_at` (or it was never
checked), or on every heartbeat once its `target_date` has passed *while progress is below
100%* — at 100% the deadline override relaxes back to the cadence, and re-arms if progress
later regresses. Hitting 100% never retires a goal from checking: progress can drop back
below 100 and goals can be never-ending (measured continuously), so an active goal stays on
its cadence forever — only archiving stops checks. `goal_run_updates`
is the per-run progress history (one row per goal touched by a run, snapshotting
percent/health/blurb) — the source of each goal's progress chart and the project-wide progress-update
list on the project dashboard. `tasks.goal_id` optionally links a ticket to the goal it advances
(traceability only; it does **not** gate or alter how the task runs), and `tasks.created_by_run_id`
/ `task_comments.created_by_run_id` attribute a ticket or comment to the run that produced it, and
`agent_wakeup_requests.created_by_run_id` a wakeup to the run that raised it, including the
follow-up timer `chainNextTaskWakeup` queues after a run finishes. A coalesced wakeup names the
latest run folded into it, which the no-wake-exit check needs to credit that run.
Together these back the goal detail page's per-goal **run activity** feed (`listGoalRunActivity`):
the progress-update runs that estimated *that* goal, created tickets linked to it, or commented on its
linked tickets. During a progress-update run the Captain may comment on an in-flight ticket instead of
filing a new one, and it can never re-open a terminal ticket (blocked in both the REST and MCP
update paths — only the admin can).

**Progress summary (independent of goals).** The Captain maintains one narrative on `projects`:
`progress_summary` (markdown blurb, deliberately naming no ticket identifiers) plus
`progress_summary_updated_at`, written by one `update_project_progress` MCP call. It renders as the
second band of the project dashboard, not a page of its own.

`buildProgressActivityCandidates` (`services/project-activity.ts`) supplies the run's raw material:
a deterministic, index-served scan of what was actioned, created and closed since the Captain last
looked, rendered into the prompt. It is prompt scaffolding only — nothing is stored or rendered from
it, and the Captain writes one summary from it rather than reproducing it. The
`projects.progress_activity` column (migration 049) is the vestige of an earlier design that stored
the Captain's per-ticket lines and rendered them as three columns; it is no longer read or written,
and is left in place rather than dropped because migrations here are data-preserving. What replaced it
was the dashboard's own lists, which link live tickets rather than a snapshot.

In the web app the dashboard is `/projects/$projectId/dashboard` (the project index redirects to it)
and **Goals is a top-level sibling** at `/projects/$projectId/goals` and `/goals/$goalId`, sitting
directly under Inbox in the project menu. There is no Progress route and no redirect for one. Goals
being top-level is also what lets the sidebar's "no goals yet" dot ride the Goals row itself: nested
under a parent it could not, because a sub-item only renders once its parent's route is active.

The dashboard reads as four bands - the metric strip, what needs the admin (full width), two columns
(work in flight, summary and active agents on the left; goals and usage on the right), then the
heartbeat history (`components/dashboard/`). Every metric tile is a `Link` to the
page that owns its number (inbox, agents, tasks, goals, budget); HQ drops the goals and spend tiles,
which are also the two pages HQ's sidebar hides, so no tile points at a page a project lacks. **Work in flight lists outcomes, not tasks**: `groupIntoOutcomes` (`lib/outcomes.ts`) nests the
open tasks under their topmost listed task, keeps the outcomes with a task in progress or blocked,
and gives each its own open, blocked and unseen-ask counts. In-flight and open tasks are two reads, so a
long backlog cannot crowd out work in flight. A task whose parent is not in the list names that parent and claims
nothing about its status, because the parent may only be in the backlog. Its two capped lists are sized
against each other by `DASHBOARD_OUTCOME_LIMIT` (6) and `DASHBOARD_GOAL_SLOTS` (4) in `@hezo/shared`, so
the columns bottom out level; the goals card ranks by `sortGoalsByTriage` (worst health first) since
a capped list should spend its slots on what needs a decision. The active-agents strip keeps its
height when idle, because agents run in bursts and a collapsing band would shift the page every time
a run started. There is no widget reordering: `projects.dashboard_widget_order` is retained but
unread, and `@dnd-kit` is no longer a dependency.
The *selection* half is deterministic and stays in SQL — `buildProgressActivityCandidates` builds
the candidate lists handed to the run prompt: actioned ranks open tickets by
`GREATEST(tasks.updated_at, latest run on the ticket)` (a progress-update run carries
`task_id IS NULL`, so it structurally cannot lift a ticket into its own report), created is
`created_at DESC`, and closed resolves each candidate's real close time from the latest
`status_change → done` system comment (handling re-opens, cascade closes via
`content.triggered_by_actor_id`, and a missing comment by falling back to `updated_at`);
`cancelled` is excluded from the page entirely. Migration 049 adds the column plus the partial
indexes each candidate window needs.

### Secrets, OAuth & connectors

**Secrets, OAuth, connectors.** `secrets` stores AES-256-GCM ciphertext gated by
`allowed_hosts` (§ 7). `oauth_connections` records connected GitHub/SaaS accounts; their
tokens *ride the `secrets` table* (no token column). `mcp_connections` is the catalog of
connectors — SaaS/local MCP servers injected into runs, plus direct-REST `api`
connectors that carry no MCP server (§ 9). `secrets` is **instance-global**
(`secrets.name` globally unique). `oauth_connections` and `mcp_connections` are
**scoped by project** via a nullable `project_id` (FK → `projects`, `ON DELETE CASCADE`):
a non-NULL value makes the row private to that project (so two projects can connect
*separate* GitHub/SaaS accounts), while `project_id NULL` is the global "all projects"
scope (the instance-admin surface and pre-existing rows). Uniqueness is per-scope via
partial indexes — `(provider, provider_account_id)` / `(name)` where `project_id IS NULL`,
and `(project_id, …)` where non-NULL. A run resolves the connectors/identity for **its
task's project**: the project's own rows plus global ones, a project row shadowing a global
of the same name. `team_ssh_keys` is separate — one Ed25519 key **per team**
(`UNIQUE(team_id)`, and therefore per project given the 1:1), encrypted on the team row,
never in the vault (§ 8).

### Runs, wakeups & sessions

**Runs, wakeups, sessions.** `agent_wakeup_requests` is the trigger queue, with
idempotency keys and `coalesced_count` merging (§ 5). `heartbeat_runs` is one row per
execution (status, timing, tokens, cost, captured logs, `wakeup_id` provenance, the
success-gate flags `produced_output`/`reported_no_work`). A `kind` enum distinguishes a
normal `task` run from the two **task-less** kinds (`task_id IS NULL`): a `progress_update` run
(the Captain's goal assessment) and a `retrospective` run (the Coach's pass over one project's
recent shape). Both reuse the full run lifecycle but skip the task comment and status flip, and
cannot prepare a repo (`prepare_repos` needs a task), and both launch through `JobManager.launchTaskLessRun`, which holds every gate below the
choice of subject — busy, capacity and budget checks, the runtime-status flip, the project-run
lock, and the release on each exit. **They do not depend on goals**: a run is due on the Captain's
heartbeat when a goal is due (`getDueGoals`) *or* when the summary has gone stale and a task
has moved since (`JobManager.isProgressSnapshotDue`, over `PROGRESS_REFRESH_INTERVAL_HOURS`). Its
anchor is `COALESCE(GREATEST(progress_summary_updated_at, last progress-update run), created_at)`:
the **run** term is what stops a run that ended without calling `update_project_progress` from
leaving the page stale and re-dispatching every heartbeat, and `created_at` is a fallback (not a
third `GREATEST` argument) so a new project runs its planning task first while a recently-created
project with a genuinely stale page still qualifies. The activity term keeps dormant projects from
being woken to rewrite an identical summary. Neither being true yields
`reason: 'not_due'`. The run prompt (`buildProgressUpdatePrompt`) is correspondingly
progress-first: the summary rewrite plus the tickets it is written from always, and a due-goal
section only when `ctx.goals` is non-empty. A run can also be triggered on demand from the dashboard's
**Run now** button (`POST /projects/:projectId/progress/run-now` →
`JobManager.dispatchProgressUpdateNow`), which passes `manual` to skip the due-check entirely —
pressing the button always runs. If **Run now** hits a *transient* conflict — the Captain is already running, the
instance is at its active-container limit, or a launch race — the run is
**queued** rather than erroring (the task-level `/run-now` and `/retry` handlers in
`routes/queued-wakeups.ts` answer the same way, off their shared `DISPATCH_OUTCOMES` table:
`markWakeupSkipped` leaves the row `queued`, so every reason but `blocked` and `not_queued`
is a wait the wakeup cron clears, and reporting it as a 409 told the reader their run had
failed while it was on its way): a task-less `agent_wakeup_requests` row tagged
`payload.trigger='progress_update_now'` (deduped per Captain by `createProgressUpdateWakeup`, so
"Run now" is idempotent) that the 5s dispatcher retries until the Captain frees up. This trigger tag
also makes such a wakeup guard against fall-through: when it is finally dispatched, `activateAgent`
runs *only* the progress update — it never lets the Captain pick up ordinary task work — and completes
the wakeup as a no-op if nothing is due by then. A queued run is listed/cancelled through
`GET`/`POST /projects/:projectId/progress/queued-run[/:wakeupId/cancel]` (scheduled heartbeat checks
carry no trigger tag, so they are never surfaced or cancellable here). The isolation is
two-way: `createProgressUpdateWakeup` never coalesces onto a heartbeat wakeup, and
`createWakeup`'s generic coalescing skips marker-carrying (`payload.trigger`) rows — so a
scheduled heartbeat firing while a manual run is queued gets its own row instead of
claiming (and then mis-dispatching) the queued manual run. **The Coach's retrospective.** Every `RETROSPECTIVE_INTERVAL_HOURS`, per project, the Coach reads
the structural shape of the last `RETROSPECTIVE_WINDOW_DAYS` and judges whether the team is
converging. It exists because the pathology it looks for is invisible per task: a project can spend
a week's tokens on a loop while every individual task reviews clean. `selectDueRetrospectiveProject`
is the plural analogue of `isProgressSnapshotDue` — the Captain is handed its team and asks whether
that one project is due, while the Coach is an instance singleton and must *choose*. Same two
conditions: the anchor (the team's last retrospective run) is older than the interval, **and**
something has run since. Activity is measured on `heartbeat_runs`, not `tasks.updated_at`, because
the pathology is runs. Anchoring on the run row rather than on whether the run reported anything is
what makes a pass that finds a healthy project cost one run rather than one per heartbeat forever.
Oldest anchor first, one project per pass, internal and archived projects excluded.

**Role-doc sync.** An agent's live prompt is a `documents` row of type
`agent_system_prompt`, copied out of `agent_types.system_prompt_template` once at hire time
and never refreshed - the agent's learned rules and the admin's edits accumulate there, so a
rewrite would destroy both. The boot seed keeps the *catalog* row current from this repo's
role docs, but nothing carried that forward, so **every role-doc change reached new
instances and no existing one** - hardest for the CEO and Coach, hired on an instance's
first boot and never hired again.

`services/role-prompt-sync.ts` closes that. The base is the role text the agent last
adopted. An accepted card records the role text it offered as `payload.template`, and that
is the base from then on. Before any accept it is the role doc as it stood at hire time,
which is exact and free: `document_revisions` holds content as it was *before* each change
and `insertDocument` records none, so the first revision is the original and a document with
no revisions is its own original. A card accepted before `template` existed is recovered
from its `target_hash`: today's role text when the hashes match, else the prefix of its
`content` ending at a line break whose hash matches. Measuring against the hire-time text
after an accept read every later boot as an edit and filed the same role again; the base is
what stops that. An accepted card counts only if its `content` reached the prompt (it is the
live text, or a revision holds it): the release before this marked a card accepted even when
its write failed. `spliceRolePrompt(base, current, target)` then separates the release's text
from everyone else's: `current === base` takes the new role whole, `current.startsWith(base)`
reproduces the appendix byte for byte (agents are instructed to append only, so this is the
designed case, not a heuristic), and anything else is a conflict offering the new role plus
the learned rules. The outcome values are `RoleUpdateOutcome` in `@hezo/shared`. Scoped to `is_builtin` agent
types - a hire, a marketplace role and a template snapshot all carry a `custom` type whose
template records what was provisioned, not what the release ships.

Nothing is written without a person accepting. `fileRolePromptUpdates` runs after the seed
in `runSeed` and files one `ApprovalType.RoleUpdate` per agent. A standing offer is
*rewritten* when its hash, content or outcome changes rather than joined by a second, and a
**declined** row is the memory - keyed on the version refused, so the next improvement is
still offered. A standing card for an agent that already runs its role is withdrawn: closed
as approved with `payload.auto_closed`, no handler run, and never read as a base; the inbox
labels it "Already up to date". The card's sentence is the web catalog's, chosen by
`outcome`. The inbox list drops `ROLE_UPDATE_PREVIEW_FIELDS` (both prompts) from each role
update; `GET /api/approvals/:approvalId` returns the whole card plus the agent's live prompt, which the preview diffs against the offer, and `lost_lines`
(`editedLinesLost`): the lines of that live prompt in neither the base nor the offer. The
preview's warning follows `lost_lines` rather than the card's `outcome`, because an edit made
after the card was filed is lost on Apply too. Apply re-reads the single card first and
refuses to resolve when the live prompt or the offered `content` differs from what the
preview drew; the check is in the client, so a change landing between that read and the
resolve is not caught. No agent run decides a role update: the REST route refuses agent
tokens, and `resolve_approval` refuses any agent auth for this type, the cross-project CEO
included. The card offers no inline
answer: Apply update and Keep current live only in the preview.
`approval-handlers/role-update.ts` writes the content the card carried (not a fresh splice:
the admin approved a specific text) through `upsertDocument`, which records a revision, so
the existing rollback undoes it. A write that throws or is refused (an archived prompt)
raises `ApprovalSideEffectError` and the card waits again: an accepted card is what later
boots read as the agent's role text, so one accepted with nothing written would never be
offered again.

`services/project-retrospective.ts` computes the signals — the deterministic half — and the Coach
judges them; the block is composed by the server into the run prompt (`buildRetrospectivePrompt`)
rather than exposed as a tool, so the run economics stay out of every other agent's hands (the same
boundary `routes/agent-hours.ts` draws). **Every rule of the pass is in that builder rather than in
`coach.md`**, and deliberately: a role doc is copied into an agent's stored prompt document once, at
hire time, and no path refreshes it afterwards (the boot seed rewrites `agent_types`, which only new
hires read). The Coach is hired on an instance's first boot, so a rule written into its role doc
reaches new instances and no existing one — while the dispatch needing that rule ships to every
instance with the binary. This also settles the collision with
`_partials/common/coach-summary-comment.md`, whose passive-reference rule an upgraded instance still
carries unscoped: the builder states the exception explicitly rather than relying on prose the
stored prompt may predate. It carries `task_burn` ordered by **tokens, never runs** (a
task that runs constantly and costs little is a standing task doing its job), `fan_out`,
`title_clusters`, `assets`, `asset_repeats`, and `already_flagged`. Each arm is row-capped by a
module constant and each free-text field goes through `excerpt()`, so the block cannot grow with the
project; `PROMPT_SECTION_CEILINGS.retrospectiveSignals` is the backstop under those caps.
De-duplication is structural: `already_flagged` is derived from `task_comments.created_by_run_id`
joined to runs of `kind = 'retrospective'`, so no label or column records it. **Run now** is
`POST /projects/:projectId/retrospective/run-now` → `JobManager.dispatchRetrospectiveNow`.

A finding is one `create_comment` carrying an active `@admin`, which is both the task comment and
the Inbox notice (`fireCommentWakeups` → `fireAdminMention`). Because a Coach-authored `@admin` is
not the assignee's own ask, `parkedOnAdminAsk` does not park anything for it — the
`retrospectiveHoldActive` suppression below does.

**The Coach's missed-review sweep.** A task closing wakes the Coach with the task named
(`COACH_REVIEW_TRIGGER`), except a team coherence review, and that wakeup can be lost. Nothing else picks the task up afterwards:
the Coach is never an assignee, so the assignment-based selection every other agent uses cannot see
it. On the Coach's heartbeat, `selectMissedReviewTask` finds a recently closed task with no run by
the Coach against it and synthesizes the same trigger, so the recovered run is the run the lost
wakeup would have produced. It is bounded to recent closes; unbounded, the first heartbeat after it
ships walks every task the instance ever completed.

Token usage is flushed to the
row *during* the run (alongside the log), so a run the server kills mid-flight still
reports the tokens/cost it burned instead of `0`; `usage_partial` flags such a snapshot
until a clean completion supersedes it. `agent_task_sessions` persists
per-task session state for compaction across heartbeats. `chat_sessions` /
`chat_conversations` / `chat_messages` back the live realtime chat (today the CEO
chat) — generically named so the schema is first-class for a chat with any agent:
a conversation carries `member_id` (the agent) + `team_id` + `project_id`, a session
the same, and a message an `author_member_id` (the responding agent). `chat_message_attachments`
links files sent through the chatbox to their message (stored under `uploads/chat/` in
the owning project's asset library - HQ's for the CEO stream, the project's own for a
DM or group room), and `chat_memories` holds automatically-maintained long-term
memory in exactly one scope per row (`chat_memories_one_scope`): `member_id` for an
agent's DM memory (§ 4), `conversation_id` for a group room's shared memory.
Migration 076 adds the team-chat columns: `chat_conversations.last_message_id`
(denormalized so unread badges never count rows), the `chat_conversation_reads`
per-(user, conversation) watermark table behind server-side unread,
`chat_messages.suggested_replies` (up to three short one-tap replies an agent reply
offers, parsed from a structured trailer and stored beside the clean body), the
`budget_exceeded` / `capacity_wait` / `task_created` / `task_completed` /
`task_blocked` system-row kinds, and the group-room DDL: the recreated
`chat_conversation_kind` enum gains `'group'` (recreate, not `ADD VALUE` — the new
value is used in the same transaction), `member_id` goes nullable for groups only
(`chat_conversations_member_scope`), `is_general` marks each project's built-in room
(partial unique index, one per project), and `chat_conversation_participants` holds
room membership.

### Chat conversations & channels

**One live web stream per member, one home surface per conversation.** The CEO's web
chat is a **single continuous DM** (decision: single-stream): the "default" web
conversation resolves to the member's most recently active open web thread
(`ORDER BY last_activity_at DESC`), there is no thread-creation route
(`POST /api/chat/conversations` is gone), and migration 076 closed all but the most
recently active open web thread per member — older ones stay fully readable as
**History**. Every conversation still has exactly **one home surface**: the web stream,
a Telegram DM, a topic in the operator's designated Topics supergroup, a Slack DM, a
Slack channel, a Discord DM, a Discord channel — each its own `chat_conversations` row.
There is **no mirroring**: nothing started on one surface ever creates or posts into a
conversation on another. The row's `channel` + `external_thread_id` **is the inbound
routing key** — `findConversationByOrigin(channel, externalThreadId)` resolves an open
conversation or a new one is created (so closing a conversation from the web and DMing
again starts a fresh one; there is no bindings table). **The web view is the hub**:
`listConversations` returns **all** kinds with their `channel` + `kind`, so the dock's
room switcher lists every conversation from every surface, badged by origin — assistant
conversations fully interactive, coworker conversations read-only
(`POST /api/chat/messages` 409s on them, as it does on any closed thread — `CLOSED`,
naming the continuing task when there is one).

**Group rooms are mention-driven, and only the operator summons turns.** A
`kind='group'` conversation has no `member_id`; its roster is
`chat_conversation_participants`, validated on create/edit against the project team's
enabled agents (team scoping structurally excludes CEO/Coach). The built-in General
room is provisioned lazily by the room-list read and its membership synced to the
roster there — no hire/fire hook, upgrade-safe, and every statement no-ops when
nothing changed. A send resolves its responders server-side
(`resolveGroupResponders`): active `@slug` mentions (`extractActiveAgentMentionSlugs`,
the sole extractor) intersected with the enabled participants, mention order, capped
at `GROUP_TURN_MENTION_CAP` (3); with no mention, the conversational locus — the last
agent whose completed reply is in the room; with neither, no turn fires and the
client shows a local nudge off the empty `pending_member_ids`. The queue runs
sequentially (`runGroupQueue`), each entry an ordinary worker turn under the acting
agent's identity — own budget gate, `chat-turn` pool claim, cost rows, no-wake check
— with `author_member_id` + a denormalized `author_label` on the reply. The queue's
identity is its preemption token: a newer operator message installs a new queue (DM
semantics — newest wins), and `ChatGroupPendingTurns` broadcasts render the
cancellable pending strip (`cancel-turn` flips an unstarted entry). Replies never
summon teammates — an agent reply naming one only grows a client-side "Ask @x" chip
that drafts the mention for the operator to send. Group compaction targets the
room's `chat_memories.conversation_id` row via `update_chat_memory`'s `conversation`
argument (participant-validated; no revision history — the revisions surface is
per-member), and the eviction gate checks the ROOM row advanced, so a compaction
that wrote the wrong scope evicts nothing. Message-level convert
(`POST …/chat/conversations/:id/convert`, and `convert-message` on the CEO stream
with an explicit target project authorized against the target team) files one
message as a task — assignee defaulting to the DM partner, the Captain in a room —
stamps `origin_chat_conversation_id`, and drops the created receipt; the
conversation survives.

**Convert-to-task is gone; breadcrumbs replaced it.** Whole-thread convert-and-close
(`POST /api/chat/conversations/:id/convert-to-task`) was removed with single-stream:
the CEO files tasks mid-conversation instead, and the server posts breadcrumb system
rows (`task_created` from `create_task`/`create_tasks` via the task's
`origin_chat_conversation_id`, `task_completed` / `task_blocked` from the status
automations) into the originating conversation. Rows converted under the old model keep
their record: `converted_task_id` (FK to `tasks`, `ON DELETE SET NULL`) + `closed_at`
mark a readable History entry whose meta message and banner link the task. The system row
carries `system_kind = 'converted_task'` (`chat_messages.system_kind`, migration 058; the
CHECK list is widened by 067 for `connector_refused`, the chat's twin of a task run's connector
refusal warning, by 068 for `credential_wait`, the twin of a waiting run's
`[runner] Waiting for …` line, and by 076 for the budget/capacity/breadcrumb kinds): which
marker a system row is has to be a property of the **message**, since the chatbox would otherwise
choose by the thread's `converted_task_id` and render a handoff warning written before the
conversion as the converted-task link. Converted
threads **stay listed**: the web listing takes `include_closed=true`, with a joined
`converted_task {identifier, title, project_slug}` reference for the History marker,
locked-composer banner and the meta message's link; deleting the task demotes the
thread to ordinarily-closed. Lifecycle changes (close, auto-title) broadcast
`ChatConversationUpdated` with the changed fields. The chat routes deliberately have
**no MCP twins** — chat is a human-only surface; agents create tasks via `create_task`.
Delivery is **reply-where-asked**: `finalize` delivers a completed reply to the **turn's
origin surface** (`ConversationContext.channel`, captured per turn) — a web-composed turn
into a Telegram-DM thread answers on web only, a Telegram message answers in Telegram —
via the manager's `ChannelHooks.deliver` → the registry adapter. Close parity is scoped
to the origin surface only: `closeConversation` calls the adapter's optional
`closeThread` for its own external thread (e.g. archiving the designated supergroup's
topic), and the platform→app direction runs via `parseClose` →
`closeConversationByExternalThread`. The `chat_sessions` row stays a **single
per-member singleton** — a thread is only message-grouping + rolling window + memory
scope, and each turn is a stateless one-shot `docker exec` into a pool container
claimed for just that turn, reading a per-turn prompt file — so N threads are N
independent turns anchored to the one session row.

**Tool activity is broadcast as progress.** Alongside the text deltas, the turn broadcasts
`ChatMessageToolActivity {messageId, tool}` for each tool the parser reports, and the chatbox
renders the latest one beside the typing dots (`displayToolName` strips the `mcp__<server>__`
namespace). It is never accumulated into the message and never stored, so it neither rides the
prompt window nor survives a reload. Without it the dots have no visible cause: the runtimes emit
**whole assistant messages rather than token deltas**, so a turn that calls a tool after writing
its text — or is simply tearing the CLI down — looks exactly like a finished one that has not
settled yet, which is what made the post-reply wait read as the chat being stuck.

**Nothing is held between turns.** Every chat turn — the CEO's exactly like a worker
DM's — claims a pool container as a `'chat-turn'` for the duration of one exec and
releases it after; the host-side half (`allocateHostSide`: ssh agent socket, egress
proxy, tunnel, per-turn env and exec command) is built for that turn and given back in
`teardownTurn`. Those allocations are keyed by a per-turn id, never by the shared
`chat_sessions` row id: the session is a per-member singleton and a member can run two
turns at once (the CEO in two conversations, an agent in a DM and a group room, a
turn's upkeep overlapping the next turn), so a session-keyed allocation would let the
second turn destroy the first one's live socket and proxy. There is therefore no pinned member, no session health check, no
suspend/resume parking and no teardown-on-container-loss: a container that dies or is
reclaimed between turns costs nothing (the next turn simply claims another), and one
that dies mid-turn fails that turn's bubble like any exec error. The `chat_sessions`
row is the only thing that persists — the per-member singleton the turn's JWT
validates against — and boot repair (`reconcileDatabaseOnStartup`) crashes any row
left `starting`/`running`/`suspended` by a previous process, `suspended` included
because the release that parked rows there is gone and a leftover would wedge the
singleton. `suspended` is deliberately **not** accepted by `authMiddleware`.

**A composer's focus warms the pool.** `POST /projects/:id/chat/prewarm` runs
`prewarmChatContainer` in the background: an ordinary `chat-turn` acquire, released
immediately, so what it leaves is an idle member the next turn takes off the ladder's
first rung. It is guarded per project by its own lock registry (a prewarm is held
across a whole acquire, which takes the lifecycle lock itself) and declines outright
when the project already holds an idle, suspended or busy member, since each of those
already serves the next turn without a cold provision. The lane guarantees a chat turn
a *slot* and `planSurplusIdleRetirement` keeps a project's last member resumable, so
the case this exists for is the remaining one: a project holding nothing, where the
turn would otherwise pay image resolve, clone and install with a person watching.
Every refusal - full budget, spent allowance, archived project - is a silent no-op,
because the send that follows raises capacity and hours in the conversation itself.
HQ routes here like any project, so the CEO room warms through the same path.

**A turn's provider is resolved when it runs.** `buildTurnSession` calls
`resolveInvocationSelection` (the one copy of the precedence: the agent's
`model_override_*`, else the instance default) and bakes the result into that turn's
env and exec command only — so an operator moving the instance default reaches the
very next turn, with no fingerprint comparison, no `restart()` and nothing to retire.
`runSendTurn` also resolves once before creating the reply row, so "no credential
configured" surfaces as the send's error rather than a silently failed bubble.

Long-term memory (`chat_memories`) stays **per-agent** (shared across a member's
assistant threads); compaction serialises at the member level so concurrent threads never
clobber the shared memory row. External channels (Telegram, Slack, Discord) are built on
a **channel-adapter registry** (`services/chat-channels/`): a `ChatChannelAdapter` owns
everything platform-specific (inbound parse, outbound deliver, optional thread close,
transport lifecycle, group-mode capabilities), and the manager/routes resolve a channel
only through the registry — a new app is one adapter file. Inbound arrives two ways: a
**webhook** channel (Telegram) at the generic public route `POST
/webhooks/chat/:channel/:secret` (mounted before bearer auth; per-channel shared-secret,
constant-time compared), which dispatches `parseGroupMention` → `parseInbound` →
`parseClose` → `observeMessage` in that order; a **socket-transport** adapter (Slack
Socket Mode, the Discord gateway) has no webhook — its transport pushes parsed events
through the `InboundEventSink` wired at startup (`buildInboundEventSink` → the same
ingest functions the webhook route calls). DMs flow through `ingestInboundEvent`, which
enforces the **identity allowlist** (`chat_identity_links` maps `(channel,
external_user_id)` → a Hezo user; unlinked senders are ignored/prompted to link) before
routing to `ChatSessionManager.sendTurn`. Per-channel bot config lives in
`chat_channel_configs` (fully generic — the bot token is a `secrets`-vault reference, all
channel-specific settings in `metadata` jsonb; a channel needing a **second** secret
stores its vault name in metadata, e.g. Slack's `app_token_secret` → `SLACK_APP_TOKEN`).
**Bot tokens are decrypted in-process by trusted server code and outbound bot API calls
go direct** (`api.telegram.org`, `slack.com`, `discord.com`, …), NOT through the agent
egress proxy — the `__HEZO_SECRET__`/proxy mechanism is for agent *runs*, whose threat
model differs from the server authenticating its own calls.

**Group/coworker mode (`kind = 'coworker'`).** Every chat app can support two integration
modes, discriminated by `chat_conversations.kind`: **assistant** (DM mode — allowlist-gated,
fully interactive from the web) and **coworker** — the CEO invited into an external group
channel (a Slack channel, a Telegram group, a Discord channel) as a teammate. A
group-capable adapter implements the optional capability trio `parseGroupMention` /
`supportsGroupMode` / `fetchThreadContext` (history access is **mandatory** for group mode
— a coworker without channel context is pointless), and mentions flow through a **second
ingest path**, `ingestGroupMentionEvent` (`chat-channels/ingest-group.ts`) — never through
`ingestInboundEvent`. Coworker semantics, all keyed off `kind` in `ChatSessionManager`:
**channel invite is the authorization** (no identity-link gate; a link only enriches
attribution); the thread is **read-only in the web view** (listed under "Team channels",
composer disabled, REST 409 — the write surface is the platform itself, where the
ephemeral channel context lives); concurrent turns **queue instead of interrupting** (two
mentions = two answers; an aborted partial would post nothing to the platform); prompts
swap in a group-chat guide, label transcript lines with the platform sender
(`chat_messages.author_label`), omit the operator's long-term memory, and carry the
adapter-fetched platform history plus any reply-quote as an **ephemeral `injectedContext`
prompt section** (fetched history first, inline quote last) that is never persisted as a
message; and coworker threads **never compact or auto-title** (a bounded replay window
caps the prompt instead — compaction would fold group chatter into the operator's shared
memory). Per-adapter history strategy and transport: **Slack** (`chat-channels/slack.ts` +
`slack-socket.ts`) fetches `conversations.history`/`replies` on demand and runs both modes
over **Socket Mode** — a zero-dependency WHATWG-WebSocket client (`apps.connections.open`
mints single-use tickets; envelopes are acked before dispatch; Slack-initiated
`disconnect` refreshes reconnect with backoff; a rejected app token stops the client);
Slack **load-balances events across an app's open Socket Mode connections**, so no
cross-instance ownership lease is needed. **Telegram** (`chat-channels/telegram.ts`) has
**no history API**, so context comes from **passive accumulation**: the webhook route
hands unclaimed group messages to `observeMessage` → `chat_observed_messages`, a bounded
rolling buffer (~200/chat, deduped on message id, pruned per chat, topic-scoped reads,
ordered by an arrival counter rather than `created_at` - that column is the transaction
clock, and a burst of messages shares one value, so the prune used to choose arbitrarily
among tied rows and could drop a message newer than one it kept),
and `fetchThreadContext` reads it back — requires BotFather privacy mode off; mention =
`@botusername` or a reply to the bot; `parseInbound` accepts only private DMs and the
designated Topics supergroup, so team-group chatter can never leak into the DM path.
**Discord** (`chat-channels/discord.ts` + `discord-gateway.ts`) fetches `GET
/channels/{id}/messages` on demand and connects over the **Discord gateway** — a
zero-dependency client speaking HELLO/IDENTIFY/RESUME with sequence-tracked heartbeats
and the `MESSAGE_CONTENT` intent. The gateway is **true fanout** (every open connection
receives every event, unlike Slack's load-balancing), so the adapter holds a
**single-instance ownership lease** (`metadata.gateway_owner` `{id, ts}`, 90s TTL,
renewed from the heartbeat timer, compare-and-swap on the config row) and stands the
client down if another holder takes it — the guard against double-answering when two
server instances share a database. Discord threads carry their own `channel_id`, so they
become separate conversations with no extra handling.

### Costs, budgets & container hours

**Usage & budgets.** `usage_entries` is the immutable per-run and per-chat-turn token ledger:
`input_tokens` (cache included) and `output_tokens`, attributed to the member, task, project
and the AI provider config that did the work - **never** team-scoped. Budgets count its sum,
input plus output, for **every** run whatever its credential; Hezo holds no price list, so
nothing depends on a rate it would have to guess. The old dollar path is gone with migration
081: `model_pricing`, the pricing service and refresher, the `billed`/notional split, every
`*_cents` column, and `jobs.pricingRefreshCron` (a config file still setting it is refused at
startup by `REJECTED_KEYS`). It had two faults the token path cannot have: a subscription run
was recorded as notional and reached no budget, and a model missing from the price list
priced to $0, so an instance could spend a provider allowance with every budget reading zero.

**The split behind a total is persisted.** Every parser normalizes its runtime's buckets to
`TokenBuckets`, and `toRunUsage` (`agent-stream-parser.ts`) is the single place that turns those
into an `AgentRunUsage`: it carries the buckets on `usage.buckets` and derives `inputTokens` as
their sum. Both halves land on `heartbeat_runs` - `cache_read_tokens` / `cache_creation_tokens`
alongside `input_tokens` - on the mid-run flush as well as at completion. **Watch the two
conventions:** `heartbeat_runs.input_tokens` and the `[done]` line carry the TOTAL including
cache, while `TokenBuckets.inputTokens` is the UNCACHED remainder. `heartbeat_runs.model`
records the model that did the work. Budgets are **windowed and computed on demand**: limits
live as `daily_/weekly_/monthly_budget_tokens` on `member_agents` and `projects` (0 = unlimited;
there is **no team budget**), and usage is summed from `usage_entries` over UTC calendar windows
through `services/budget.ts` - no counter, no reset event (§ 5). The windows truncate with the
`utcWindowStartSql` (`lib/sql.ts`), which truncates the UTC wall clock and reads it back as
UTC, so the session time zone never shifts them and no server above the supported PostgreSQL
floor is required; every
sum is bounded below by `USAGE_WINDOW_FLOOR_SQL`: the start of the longer window, or the
`budget_usage_counted_from` instant 081 records, whichever is later. Budgets count usage from the
upgrade on; earlier usage stays in the ledger for the charts. The dispatch gate
(`checkOverBudget`) reads an entity's limits first and skips the sums when all three are 0. The REST read is `/usage` and its
tool twin `get_usage`; the grouped shapes are bounded by the roster or page by day, and the
ungrouped read returns totals over every entry plus one keyset page of the entries themselves.
A run killed mid-flight never
reaches the completion record, so `reconcileOnStartup` counts its surviving token snapshot on
reboot (shared `recordRunUsageAndEnforce`). A run drained at shutdown is handed back rather than
failed, and `finalizeRequeue` records what it used, flagged partial, before the work returns
to the queue. A budget pause posts a `budget_paused` notice through `postAdminNotice` on the
run's task, or its project's planning task (`PLANNING_TASK_LABEL`) for a task-less run, on the
task's own team, once per agent, scope and window: `member_agents.budget_notice_keys` records
the window each scope's last notice covered, claimed by a conditional UPDATE, so the CEO's and
the Coach's project-scoped pause, which the resume sweep lifts and the next dispatch sets
again, tells the admin once - and an agent that trips its own budget in between does not erase
the record of the project's.

**Migration 081 converts, it never resets.** It prices the instance's last 30 days of runs
from `model_pricing` with a frozen copy of the service's lookup (exact, normalized, then
segment-aligned prefix), converts every non-zero dollar budget (agents, projects, custom agent
types, team-type overrides, and the budgets inside hire approvals and their cards) at that
tokens-per-cent rate, falling back to one million tokens per dollar with no priced history, and
raises each converted trio to the window floors (a frozen copy of the shared rules), so
rounding each window alone never leaves one the editor refuses. Hire proposal budgets are
converted in JS: an agent wrote them, so a string, a boolean or an absurd number becomes
unlimited and is listed, rather than failing the cast and blocking startup. It rebuilds
`usage_entries` from finished `heartbeat_runs` (reconciliation records a run left running) and
from `chat_messages` for the history, records `budget_usage_counted_from`, adds
`task_comments.chosen_by_user_id`, and records the conversions in `system_meta`, each line with
its scope and the project or team type that tells two lines with one name apart. The first boot
posts them as one `budget_conversion` notice on an unassigned HQ task, deleting the record in
the same transaction. Built-in agent types are re-seeded every boot, so their token defaults
come from `seed.ts`, not from the conversion: every one is 0, since the per-run and per-task
ceilings bound runaway work. Every budget write runs `budgetWriteError`
(`lib/budget-validation.ts`): a `*_budget_cents` field is refused by name
(`retiredBudgetFieldError`), and the trio a write leaves, merged over the stored one, must be
whole, non-negative and coherent. The hire paths reach it through `prepareHireProposal` and
`prepareHirePayloadPatch`, so the admin's REST edit and the Captain's `update_hire_proposal`
check a revision as the create path checks a proposal. The MCP SDK strips an undeclared
argument before the handler, so the hire tools declare the retired fields
(`retiredBudgetArgs`) for the refusal to see them. The marketplace parser accepts a retired
field only at 0, the value it is still published with.

**A run and a task each have a token ceiling.** `RUN_TOKEN_CEILING` (30M, `agent-runner.ts`)
stops a run the way the tool-call ceiling does, off the usage the run has reported so far: the
parser's running usage, checked on every chunk, or for a runtime whose stream carries none until
its end (Codex, Grok, Kimi Code) its usage file, read through the adapter's
`offStreamUsage.read` every `OFF_STREAM_USAGE_POLL_MS` (60 s). It never stops a run once the
parser's `hasEnded()` is true: the terminal event is where an end-reporting runtime first reports
usage, and the work is done by then. Claude Code's running usage is counted once per message id,
since the CLI restates a message's usage on every content-block event. `TASK_TOKEN_CEILING` (100M, `no-work-backoff.ts`) is a
dispatch suppression: the tokens of every run on the task since the admin last spoke
(`adminSpokeAtSql`), held for every agent until the admin speaks, with one `task_token_ceiling`
notice per hold. **A run stopped for its size holds its task too.** `stopRunForSize` aborts the
run with the ceiling as the abort reason, and the run's awaited final write records it as
`heartbeat_runs.stop_reason` (`token_ceiling` or `tool_call_ceiling`), so any dispatch after the
run returns sees it. `runSizeStopHold` - the third hard stop in `dispatchSuppression`, read from the same
`loadTaskSpend` round trip - holds the task for every agent until the admin speaks or starts a run
(a Retry or Run now, read through `adminTriggeredSql`), with one `run_size_stop` notice. A stop of
that admin-started run counts, and holds the task again. Without it the ceiling bounded a run and nothing else: the next heartbeat
or mention restarted the same oversized work, and on production three runs spent 72M after a
stopped 31M one.

**What else bounds a single run is `runs.maxToolCalls` (default 600), plus wall-clock
`run_timeout_min`.** Tool calls because they are what grows the tokens: every tool result stays in the conversation and is re-sent on the next call, so a run's
token spend grows with the square of its length, and past a few hundred calls a run is mostly
re-reading its own context. Enforced in `onChunk` off `parser.getToolCallTotal()` - the runner,
not the MCP tool wrapper, because the tally counts *every* tool the runtime reports including
the shell, and the shell is how a run refused an MCP call carries on anyway. Crossing it aborts
with `tool_call_ceiling` and finalizes **`failed`**, never `timed_out`: `timed_out` queues a
same-task continuation, which would resume the exact run shape the ceiling exists to stop.
Every runtime's parser carries a tally, so there is no backend the ceiling silently skips.

**And what bounds a *task* is the attempt count**, since a ceiling or a timeout on its own just
produces the next attempt. See the dispatch suppressions.

**Container hours are metered separately from tokens, and answer the other bill.**
`container_uptime_entries` (migration 071) records **one row per running stretch**, not
per container lifetime: a managed backend bills a started sandbox for vCPU + RAM + disk
and a stopped one for reserved disk only, so a suspend/resume cycle is two rows with a
free gap between them. **Every write of `container_pool_members.state` moves the interval,
through one funnel** - `syncUptimeForState` in `pool-db.ts`, calling
`services/sandbox/uptime-ledger.ts` - so the ledger cannot drift from the lifecycle it
records, the same reasoning that puts the wake receipt inside `fireCommentWakeups`.

The funnel replaced per-writer calls, and the reason it exists is what those calls got
wrong: they had been added to the two **cold** writers (provision, resume) and not to the
three **warm** ones (`claimPoolMember`, `releasePoolMember`, `reclaimBusyPoolMembers`).
The warm three are the only writers an ordinary run touches, so a container that reached a
running state without an interval could never acquire one and billed nothing for the rest
of its life - while still reporting its full allocation in the run log, since that reads
the member row. On a backend whose sandboxes outlive a Hezo restart, that was the normal
case rather than an edge one. The warm writers open only on a row their own `RETURNING`
says moved, so a container the pool believes is stopped is never billed - the one
direction cost accounting may not fail in. `reconcilePoolMembers` carries the repair for a
member that is already running and already unbilled (`ensurePoolMemberUptimeOpen`), riding
the liveness round trip it already makes and starting the bill at `now()` rather than at an
invented start; `markPoolMemberRunning` covers the two paths that start a container in
place and would otherwise tell only `projects`. Forgetting the whole pool at once
(`clearAllPoolMembers`, used by the backend switch) closes every open interval first,
because dropping the member rows alone strands them open and an open interval bills to
`now()` for ever.

**An interval covers the whole time the backend bills**, because a managed backend bills
creating, starting and stopping at the running rate. It opens at the instant the create,
start or resume request is sent - `upSince`, backdated, since the id only exists once the
engine answers - and closes only once the engine's stop or removal call resolves, which the
`ContainerEngine` contract says happens when the backend has *finished* (the Daytona adapter
polls until the sandbox reads stopped or gone, bounded by `STOP_WAIT_TIMEOUT_MS`, and throws
on timeout rather than returning). A create is metered before it has an id through a
**provisional row keyed by the container's name** (`provisioning:<name>`), re-keyed when the
create answers; a create that failed is settled by looking the name up (none: the row is
dropped, nothing billed; one: the row moves to it and closes when it is removed). `error`
leaves the interval open - a failed or interrupted provision is still a container on the
backend - and the liveness reconcile closes it once the engine reports the container at rest
(`ContainerInfo.State.Transitioning` false) or gone. The same reconcile settles intervals no
member accounts for (`settleUnaccountedUptime`: a provisional row a restart orphaned, a
removal that never confirmed), skipping any container whose call this process still has in
flight; the orphan sweep closes the interval of every container it removes, adopting a
provisional row by name first. An open never starts before the container's previous interval
ended (`GREATEST` against its latest `ended_at`, indexed by migration 085), so a resume asked
for while a stop was finishing cannot bill the overlap twice. `end_reason` separates an ordinary stop from a
cross-project eviction (`ContainerUptimeEndReason.Suspended`, passed down from
`executeRetirementPlan`), which is the only contention signal the series can show. A
unique partial index on `(container_id) WHERE ended_at IS NULL` makes open and close
idempotent on every path that reaches them, which is what lets the repair pass and the warm
writers call open unconditionally.

Reads (`services/container-hours.ts`) **clip each interval to each window** rather than
attributing it to the bucket it started in - `agent-hours.ts` attributes by start, which
is harmless for a run measured in minutes and wrong for a month boundary on a figure that
gets invoiced. Overlapping intervals are summed, deliberately: two containers up for one
hour is two container-hours. **The clip expression guards `alias.id IS NULL` and that guard
is load-bearing on a LEFT JOIN** - without it `COALESCE(ended_at, now())` reads a missing
row as still running and `GREATEST` swallows the NULL start, so a bucket in which nothing
ran bills a full bucket of uptime. Enforcement is an hours allowance
(`monthly_container_hours` in `system_meta`, 0 = unlimited) read through
`hoursQuotaExhausted` in `run-concurrency.ts`. **A spent allowance is a hard stop, in two
halves.** The gates refuse every run, ahead of the memory check since reclaiming a
neighbour's idle container frees GB and never hours, and ahead of the spare-container
exemption: a warm container stays up for as long as work keeps reaching it, so serving
runs on one carried a busy project hours past its cap. The same answer gates the acquire
ladder itself for every workload, chat included (`PoolHoursExhaustedError` on any
decision, reuse of a warm member too). The gates alone still leave work in flight and
idle containers in their grace, so the idle-stop tick's spent-hours pass
(`JobManager.enforceSpentHours`) aborts every run in flight with `hours_exhausted`, which
hands the work back like a shutdown (`RUN_ABORT_HANDBACK` in `agent-runner.ts`), stops
every chat turn through `ChatSessionManager.stopTurnsForSpentHours`, and retires every
idle member at once whatever kept it warm. The cap read short-circuits before the ledger
is scanned, so an instance with no cap pays nothing on the dispatch path.

**The allowance is measured over a window, which is the calendar month only by
default.** `policy.pinned.containerHoursAnchorDay` moves it to the day a control plane
bills on, and both bounds come from `containerHoursWindow` in `@hezo/shared` so the clamp
— an anchor on the 31st, in a month that has no 31st — is written once. **The gate and
the meter must read the same window, and once did not**: the admission path moved onto the
anchor while `containerHoursTotals` stayed on `date_trunc('month')`, so a tenant anchored
on the 20th was refused a container while the Hours tab's bar read a third full. The
totals now carry `window_start` and `window_end` beside the sums, and a test asserts the
two reads agree rather than asserting a figure. **`policy.pinned.containerHoursSince` holds a
window's start back to an instant**, never its end: a control plane billing from the
moment someone bought pins that moment, so the first window does not count the hours spent
earlier on the day of purchase. Both reads take it through the same `@hezo/shared` helpers.
**`policy.pinned.purchasedContainerHours` is a share of the pinned allowance, never an
addition to it**: the hours a control plane sold as one-off packs, which carry over until
spent. Admission never reads it, since the cap is the total either way; it reaches only
`GET /api/container-hours` as `purchased_hours`, so HQ's Hours tab can say how much of the
allowance comes back each month. The schema refuses it without a pinned
`monthlyContainerHours`, or above it. The instance does not draw packs down; the plane
re-pins both figures when the month turns. User-facing text calls the window a month even
when it is anchored, and says the date it started.

**A project's hours budget sits inside the allowance and is checked by the token gate.**
`projects.daily_/weekly_/monthly_budget_container_seconds` (migration 086, 0 = unlimited,
`CHECK >= 0`) cap how long one project's containers may be up. Daily and weekly are the UTC
day and ISO week, as for tokens; **monthly is the container-hours window**
(`currentContainerHoursWindow`, the allowance's own anchor and `since`), so a project's month
and the pool it draws from always name the same days. `checkOverBudget` checks agent tokens,
then project tokens, then project hours, so every path that already stops for a token budget
- the pre-run gate in `activateAgent`, task-less dispatch, Run now, the reactive pause after a
run, the worker and group chat gates, and the resume sweep - stops for hours too, with
`OverBudgetBlock.resource` saying which. The pause keeps `out_of_project_budget` (no enum
change) and its notice is recorded under its own scope key (`project-hours:<id>:<period>`),
so a project running out of tokens and of hours in one window tells the admin both. The sum
(`projectBudgetWindowSeconds`) reuses the clip expression and is bounded by
`ended_at IS NULL OR ended_at > <earliest window start>`, which
`idx_container_uptime_project_end (project_id, ended_at)` serves; like the token gate it reads
the limits first and never scans the ledger for a project with none. It checks **before** a
run or a turn, so running work finishes and concurrent starts can pass a limit by what is
already up, exactly as the token budget can. **Only a superuser sets it**
(`PATCH /api/projects/:projectId/container-hours`; the general project PATCH refuses the
fields by name): the hours are one pool, and a project admin raising their own limit would be
taking hours from the others. The write reads, merges and updates in one transaction whose
read locks the row (`FOR UPDATE`), so two overlapping saves of different windows keep both:
the transaction alone would not on a pooled Postgres, where two read-committed reads see the
same row. HQ is refused, since it draws on the allowance directly. The
floors are the token floors, from the unit-free `windowViolations`/`normalizeWindowsUp` in
`@hezo/shared`. A limit reserves nothing: `GET /api/container-hours` reports the projects'
monthly limits summed (`project_limits`) so HQ's Hours tab can say when they promise more than
the allowance holds. Wherever a project's budget card is drawn (`hoursBudgetShown`: a metered
backend, or any limit set), it replaces the Hours tab's summary tiles, since both show the
same three windows; the card carries the tiles' captions under each window. The control plane needs nothing new: it still meters the whole ledger,
and the ledger, its columns and its clip expression are unchanged.

### Docs, skills & assets

**Docs, skills, assets.** `documents` is one table backing three Markdown kinds by
`type` (`project_doc`, `team_preferences`, `agent_system_prompt`), each with partial
unique scoping and full revision history in `document_revisions`. Project docs additionally
carry a `description` (a short overall "what this is" summary, one or two sentences, migration 037) surfaced in the Documents
list/header, in `list_project_docs` / `read_project_doc`, and — in place of the long-unused
`title` column — in the `{{project_docs_context}}` run manifest; agents set it via
`write_project_doc`, admins via the doc PUT, both threaded through `upsertDocument` with a
`COALESCE` so an omitted value leaves the existing description untouched (a description-only
edit records no revision). `read_project_doc` returns the body in UTF-8 byte windows via
the shared `windowContent` helper (see **MCP paging** below), so an agent pages a doc of
any size instead of hitting `result_too_large`; `list_project_docs` reads through
`listDocumentSummaries`, which returns each doc's `content_length` as a size hint rather
than its body, so rendering a file listing no longer detoasts every doc in the project.
The `team_preferences`
document is the project's **Custom Prompt** — a per-team instruction block injected verbatim
into every in-project agent's prompt via `{{team_preferences_context}}`; it is edited from the
web **Settings → Custom Prompt** page (`PATCH /api/projects/:projectId/custom-prompt`) and, for
agents, via the `get_project_custom_prompt` / `update_project_custom_prompt` MCP tools (the write
tool gated to the CEO, Coach, or the project's Captain). The REST path and the MCP tool names are
kept in parallel (`custom-prompt` ↔ `..._project_custom_prompt`) per the naming-parity rule in
AGENTS.md; only the underlying `DocumentType.TeamPreferences` and `{{team_preferences_context}}`
keep their historical names.
`review_comments` (renamed from `document_review_comments` in migration 025) holds the
admin's review feedback on **exactly one target per row** — a project doc (`document_id`)
or an asset (`asset_id`), enforced by CHECK. Doc rows keep their original shape: each
anchors a `comment` to an exact `quote` + `occurrence` (nth match) over the document's
rendered text stream, plus the `doc_updated_at` it was authored against (creates carry
the client's `updated_at` and 409 on mismatch). Asset rows carry `asset_sha256` (the
content hash at authoring time — the asset-side stale token) and follow a per-type anchor
rule (`isTextReviewableAssetMime` in `@hezo/shared`): **text assets** (markdown,
`text/plain`) anchor with `quote`/`occurrence` exactly like docs; **every other type**
(images, SVG, HTML, PDF, audio, …) takes un-anchored whole-asset comments (`quote` NULL).
Region (rect) anchors for visual types are deliberately future work: the sketch is
normalized `[0,1]` rect columns on `review_comments` plus a pointer-capture drawing
overlay, with the caveat that HTML assets render in a sandboxed opaque-origin iframe the
parent can't read scroll/height from, so HTML rects would need a fixed design-frame
render (e.g. 1280×2560). Review comments are **version-scoped**: any content-changing
doc write — admin PUT, agent `write_project_doc`, or a revision restore — deletes all of
that doc's comments inside the same transaction (`services/documents.ts`), and any
`write_project_asset` overwrite deletes the asset's comments inside the upsert's
transaction (`upsertProjectAsset` in `lib/asset-name.ts` — mandatory there, since the
overwrite swaps the asset row's **id** and would otherwise trip the FK; hard deletes
cascade via `ON DELETE CASCADE`). So anchors can never go stale; a no-op doc save keeps
them, while an asset overwrite always wipes (the id swaps even for identical bytes).
Agents read them via `read_project_doc` / `read_project_asset` (returned alongside the
content); admin CRUD is REST-only (`services/review-comments.ts`), docs addressed by
filename (`/docs/:filename/review-comments`), assets by **asset UUID**
(`/assets/:assetId/review-comments` — asset paths contain `/`, and the id doubles as a
stale token; archived assets 403 mutations while GET stays readable). Broadcasts keep
per-target WS family names (`document_review_comments` / `asset_review_comments`) so
each side prefix-invalidates only its own query keys. The web renders doc highlights as
`<mark>` marks with margin icons on the three doc view surfaces (preview route,
task-sidebar panel, Documents tab view mode) via a rehype plugin
(`packages/web/src/lib/rehype-review-highlights.ts`); the shared interaction core
(selection pill, hover-line ghost, margin icons, editor) is extracted into
`ReviewSurface` (`packages/web/src/components/document-review/review-surface.tsx`), which
the asset viewer reuses for text assets (markdown through the same rehype plugin, plain
text through `PlainTextWithHighlights`, a CSV through `CsvTable`). The three highlight
painters share one resolver, `claimQuoteRanges`, and the two non-markdown ones share
`ReviewTextSegments`; a CSV's stream is its cells concatenated in document order, which the
table keeps byte-identical to the DOM by emitting no text of its own. Those two surfaces also
**autolink**: `findLinkRanges` (`packages/web/src/lib/autolink.ts`) finds `http(s)://`, `www.`,
`mailto:` and bare-email runs - and only those four, so no other scheme can be emitted from
file content - and `segmentsForSlice` splits the stream on link and review boundaries together,
so a quote overlapping a URL still resolves. Links are found **per CSV cell** and shifted into
the stream afterwards, because the stream concatenates cells with no separator; the anchors
carry only the segment's own text, so the DOM stream is unchanged and anchoring is unaffected.
Markdown reaches the same reading through remark-gfm's autolink literals. Those same three surfaces each carry
`DocumentDownloadMenu` (`packages/web/src/components/document-download-menu.tsx`) — a
client-side save of the already-loaded content as Markdown (verbatim) or plain text
(`markdownToPlainText`), no server round-trip; the two preview surfaces render it in the
compact `variant="icon"` form that matches their icon-only header clusters. Each project-doc revision carries a
**changelog** (`change_summary`): the web PUT forwards `change_summary` and the MCP
`write_project_doc` tool takes an optional `changelog`, both stored on the revision recorded for
the *prior* content; `restoreRevision` writes `Restored content from revision N`. The single-doc
GET returns `created_at` + a resolved `last_updated_by_name`/`last_updated_by_type`, feeding a
structured **metadata banner** on the Documents page (created/updated + last editor — no
more run-on metadata paragraph; a conservative display-only strip hides any legacy leading metadata
block from the rendered body). Project docs are **archivable**
(the soft delete — `archived_at`/`archived_by_member_id`, `setDocumentArchived`, which
records no revision and leaves `last_updated_by_member_id` untouched; see the assets paragraph below for the full archival contract shared by
docs and assets, incl. the Active/Archived/All web filter and the MCP `filter` key). A **revision-history dialog** shows each version's changelog
rendered like a task comment; `buildDocVersionHistory`
(`packages/web/src/lib/doc-version-history.ts`) pairs each version's content with the changelog
that *produced* it (a one-step shift, since revisions snapshot prior content), so the current
head's changelog is the newest revision's `change_summary`. Selecting an older revision renders it
read-only with the review layer suppressed — review comments exist only for the latest content —
under a "viewing revision N" banner. Restore stays admin-only (REST refuses agent run tokens, § 10; no
MCP restore tool). `skills` is the reusable-know-how reference store
(manifest-injected into runs, full-text-searchable) with `skill_revisions` history. One skill
is **virtual**: the read-only `connector-recipes` skill is rendered from the bundled connector
registry, not a DB row, and its slug is reserved on every mutation surface (§ 9). Each skill is
**scoped** by a nullable `skills.project_id` (mirrors `mcp_connections`, migration 024): **NULL =
global** (shared with every project), a **non-NULL project id = private to that project**. Slug
uniqueness is partitioned into two partial unique indexes (`(slug) WHERE project_id IS NULL` +
`(project_id, slug) WHERE project_id IS NOT NULL`), so the same slug can exist once globally and
once per project, and a project skill **shadows** a global one of the same slug within that project.
Run-time reads (the `{{skills_context}}` manifest, `list_skills`/`get_skill`, full-text search,
mention resolution) return the run's project skills plus globals, de-duped so the project's copy
wins. Skills authored during a run (`create_skill`/`fetch_skill_file`/`propose_skill`) carry a
`scope` the agent chooses (`global`|`project`), defaulting to **project**. Hezo also ships a
**default global-skills library**: the top-level `skills/` dir (one `<slug>.md` per skill, flat;
`ATTRIBUTION.md` documents upstream licenses and is excluded) is bundled into the binary as
`skills-bundle.json` (`build:skills`, same embed pattern as agents/docs). A **fresh instance**
installs the whole catalog automatically: `installDefaultSkillsIfFreshInstance` runs at startup
just before `seedDefaultTeam` and installs when HQ (`DEFAULT_TEAM_ID`) doesn't exist yet (i.e.
first boot), a no-op on every later boot. An **existing instance upgrading is NOT auto-seeded** —
16 global skills must not materialize unasked — so the admin installs them from `/settings/skills`:
`GET /api/skills/defaults` returns the **missing** and the **outdated** defaults, and the page
shows a button per non-empty set, each opening a confirmation listing the names;
`POST /api/skills/defaults/install` (optional `slugs[]` for the confirmed subset) inserts them.
(The startup path is the only auto-install trigger; test harnesses call `seedDefaultTeam` directly
and never install defaults, keeping fixtures clean.) Both sets come from one pass
(`listDefaultSkillStatus`, `db/default-skills.ts`; `listMissingDefaultSkills` is the thin wrapper
callers kept). "Missing" =
a bundled default whose slug is not currently a global skill **and** carries no per-slug
`system_meta` marker (`default_skill_shipped_hash:<slug>`, set to the content sha256 on install).
The marker means "handled here", so a default the operator installed and later deleted is never
re-offered, and a user-authored skill already occupying the slug is never clobbered
(`INSERT … ON CONFLICT (slug) WHERE project_id IS NULL DO NOTHING`).

**"Outdated"** is the same marker read the other way: a default with a row *and* a marker whose
value differs from the hash the catalog now ships, meaning the body moved on in a Hezo release
after this instance installed it. Editing `skills/<slug>.md` otherwise reaches new instances only.
The row's own `content_hash` says whose copy it is: equal to the marker, the operator never
touched it; different, they edited it, and the entry is flagged `locally_edited` so the page offers
it through a **separate** confirmation that says their version is being replaced. A row whose hash
already equals the shipped hash is excluded either way, so nothing writes a row that has not
changed. `POST /api/skills/defaults/refresh` (optional `slugs[]`) rewrites each row inside its own
transaction, re-reading it first and skipping it if it changed since the status pass, snapshots the
prior content through `recordSkillRevisionIfChanged` so the operator can roll back from the skill's
revision history, and moves the marker to the new hash. A deleted default has no row, so it is
neither missing nor outdated - removal still wins over every later release. Installed rows are ordinary
editable skills (`readonly: false`, `created_by_member_id` null) — unlike the virtual
`connector-recipes`. The admin manages the
whole catalog and re-scopes rows at `/settings/skills` (id-addressed `/api/skills` routes); a
per-project page (`/projects/:projectId/skills`, any project member) lists that project's skills
plus globals and edits/removes only the project's own. `assets` + `task_attachments`/`comment_attachments` handle
uploaded files (blobs in the configured **asset store** keyed by `projectId/assetId` — see
§ Asset storage below — served over HMAC-signed URLs with
`nosniff` and a basename-only download filename); agents can also author assets
directly with `write_project_asset` — text formats (HTML, SVG, plain text/scripts, and markdown
such as a blog post; script extensions like `.sh`/`.py`/`.js` store as inert `text/plain`) with
the default `utf8` encoding, and **binary** formats (any type a human can upload: PNG/JPEG/GIF/WebP,
PDF, media, and archives — zip/tar/gzip/7z/rar) by passing `encoding: 'base64'` with the file's bytes
base64-encoded in `content`. The
allowlist is the shared attachment allowlist (`isAllowedAttachmentMime`), a non-text type without
base64 is rejected, and the 10 MB cap applies to the decoded bytes. **Archives are opaque**: nothing
server-side ever unpacks one, so there is no decompression surface — an agent that needs the contents
downloads the blob through its signed URL and unpacks it inside its own container (`unzip`, `tar` and
`7z` are pre-baked in the agent image; `.rar` needs a runtime install). Two shared rules follow from
that opacity: an archive extension is **authoritative** over the uploader-declared content type
(`ATTACHMENT_EXTENSION_AUTHORITATIVE_MIME` in `resolveAttachmentContentType` — browsers spell one
archive format several ways, e.g. a `.zip` arrives as `application/x-zip-compressed` on Windows
Chrome/Edge, so deferring to the extension is both more robust and strictly narrower than honoring
the declaration), and an archive is never served inline (`isArchiveAssetMime` is the second reason
`assetContentDisposition` returns `attachment`, alongside the script-bearing
`ASSET_INLINE_UNSAFE_MIME`). The web's
**asset viewer** (`/projects/:slug/assets/view?file=<path>`, route file
`assets_.view.tsx`) is the canonical in-app link target for an asset — grid cards, asset
mentions (`assetPath` in `@hezo/shared`), comment-attachment thumbs, and chat attachment
chips all navigate there; raw view stays reachable via its "Open raw" toolbar button, and a
"Download" toolbar button saves any asset to disk — it links the signed serve URL with
`&download=1`, which makes `GET /api/assets/:id` send `Content-Disposition: attachment`
(via `assetContentDisposition(contentType, forceDownload)`) regardless of the asset's default
inline/attachment disposition. It
is a split-pane page (`ResizableSplit`): the left pane renders the content per type
(markdown with a rich preview + view-source toggle, a `.csv` as a table behind the same
toggle - detected by extension, since CSV is stored as `text/plain`, parsed by
`packages/web/src/lib/csv.ts` and capped at `CSV_PREVIEW_ROW_LIMIT` rows - plain text in a
highlighted `<pre>`, images/SVG via `<img>`, HTML in the sandboxed iframe, everything else a
metadata card). Grid cards preview the same content in miniature (`MarkdownThumbnail`,
`CsvThumbnail`), each falling back to the type glyph; a card thumbnail fetches the whole
body, so `CsvThumbnail` skips anything over its byte cap rather than pulling a dataset export
down once per card
and the thin right pane lists the asset's review comments (see `review_comments` above) —
a resizable sticky column at `lg+`, a chevron-toggled slide-in drawer below (the task
page's side-panel pattern). **Folders are implicit
path prefixes** inside `assets.original_filename` (up to 2 levels, e.g. `launch/hero.png`) —
no folder table, `UNIQUE(project_id, original_filename)` keys the full path, and blobs never
move on a rename. Task-thread attachment uploads (`POST …/tasks/:taskId/assets`) auto-file
under `uploads/<task-identifier>` (`taskUploadsFolder` in `@hezo/shared`: the task identifier
e.g. `IN-42` sanitized to one segment, so the folder stays stable across renames), while direct
library uploads land in the folder the uploader chose. **Assets are full-text searchable** (migration 055), and they are the one searchable entity
whose content SQL cannot reach: the bytes live in the asset store, so unlike `documents`,
`tasks`, `task_comments` and `skills` — whose `search_tsv` reads a sibling column — an
asset's text has to be extracted at write time. `assets.search_text` holds it (NULL for a
binary type, `''` for a text asset that yielded nothing), capped at
`ASSET_SEARCH_TEXT_MAX_BYTES` (256 KB) by `lib/asset-search-text.ts`, which also strips NUL
and other C0 controls, drops a UTF-8 BOM, drops any non-whitespace run over 128 chars, and
reduces `text/html`/`image/svg+xml` to their visible text. Those scrubs are load-bearing
rather than cosmetic: `search_tsv` is a GENERATED column computed inside the INSERT, so a
NUL (rejected by Postgres `text`) or a lexeme over 2 KB fails the **asset write**, not just
the search. `InsertAssetInput.searchText` is deliberately **required**, so a new write path
cannot silently skip indexing; the extraction itself sits inside `storeUploadedAsset`
(`routes/assets.ts`, reusing the one `arrayBuffer()` it already takes for raster dimensions)
and `storeAssetBlob` (`mcp/tools.ts`, covering `write_project_asset` + `edit_project_asset`),
while `copy_project_asset` carries the source row's column across. `move_project_asset` and
the folder PATCH need no code at all — they touch `original_filename`, which the generated
column re-derives. `search_tsv` indexes the filename at weight A **twice, raw and
regexp-normalized**, because Postgres' parser emits `launch/hero-image.png` as a single
`file` lexeme (so `hero`/`image`/`png` would all miss) while the ASCII-only normalization
alone would destroy a non-ASCII name (`résumé-final.pdf` → `r sum final pdf`); `search_text`
follows at weight B. There is **no backfill**: an asset written before 055 is filename-
searchable immediately (the ADD COLUMN rewrite computes its tsvector) and gains content
search the next time it is saved. `search_text` is a plain column, so it travels in logical
backups and a restore stays searchable without re-reading blobs; it must never enter a list
projection (`routes-assets-branches.test.ts` guards it — the assets list route is
unpaginated). Reorganization: `move_project_asset`/`copy_project_asset` (MCP) and
`PATCH /api/projects/:id/assets/:assetId` (the web Move dialog, human-only) reorganize
metadata only, erroring on destination collision. **Archival is the agent-facing soft
delete** (docs and assets both carry `archived_at` + `archived_by_member_id`, migration
016): agents call `archive_project_doc`/`archive_project_asset` (reversible via the
`unarchive_*` twins, idempotent, no approval), humans archive via
`PATCH …/docs/:filename { archived }` / `PATCH …/assets/:assetId { archived }`. An archived
row keeps its slug/path reserved (uploads colliding with it auto-suffix) and existing
references keep resolving (mentions/resolve, signed asset serving), but every *discovery*
surface is active-only: the web pages default to an Active filter (Active/Archived/All is
client-side; the REST lists return `archived_at` for all rows), the MCP doc/asset list+read
tools take a `filter` key defaulting to `'active'` (`'archived'`/`'all'` opt in), full-text
search, doc autocomplete, and the `{{project_docs_context}}` run manifest all exclude
archived rows. **An archived row is frozen, not merely hidden**, and that rule lives in the
two upsert helpers rather than at each call site: `upsertProjectAsset` (`lib/asset-name.ts`)
and `upsertDocument` (`services/documents.ts`) each re-read `archived_at` **inside** the
transaction that does the write and return a `status: 'archived'` discriminant instead of
writing, so there is no check-then-write race and a new caller inherits the refusal (this
is what closed the approved-`update_prd` handler and `restoreRevision`, which previously had
no check at all). Callers map that status to their own surface error — 409 `ASSET_ARCHIVED`
/ 409 `CONFLICT` on REST, an "unarchive it first" string on MCP — and the asset write paths keep a
cheap pre-flight (`archivedAssetHolderId`) so a 10 MB blob (possibly an S3 PUT) isn't spent
on a doomed call. Beyond content writes, `PATCH …/assets/:assetId
{ folder }` refuses an archived asset (409 `ASSET_ARCHIVED`, matching `move_project_asset`,
whose client-side counterpart is the hidden Move action on archived cards),
`move_project_asset`/`copy_project_asset` refuse an archived source, asset review mutations
403, and `read_project_asset`'s width/height self-heal reports the parsed dimensions but
skips the `UPDATE` on an archived row. **Hard deletion is human/admin-only** (both DELETE routes are REST,
which refuses agent run tokens, § 10; in the UI Delete only appears on archived items — a deliberate two-step).
The legacy `request_asset_deletion` tool is gone, but its resolve endpoint
(`POST …/comments/:commentId/resolve-asset-deletion`, REST only) and comment renderer
remain so pending `asset_deletion_request` cards from older instances stay resolvable —
approve deletes rows + blobs server-side, deny keeps everything, both wake the requester
(`asset_deletion_resolved`). `asset.created`, `asset.archived`, `asset.deletion_requested`,
and `asset.deleted` domain events feed the audit log, and doc archival emits its own
`document.archived` (**not** `document.updated`, which would render identically to a content
edit). Both archival events carry `archived: boolean` plus `taskId`/`runId`, mapped into
`audit_log.details` as `archived`/`task_id`/`run_id` — no new `AuditAction` (existing archive
rows are already `updated`, and `details.archived` is the discriminator), so no migration:
`action`/`entity_type` are plain `TEXT` and `details` is `JSONB`. `task_id` also feeds the
audit-log route's existing join onto `tasks`, so an agent's archive/restore deep-links to its
task for free. `packages/web/src/lib/audit-format.ts` reads the flag to render
"Archived"/"Restored" (previously every asset row read "Uploaded", including archives and
deletes). Asset row-changes broadcast on the team room so the Assets page
live-refreshes. `project_icons`
(1:1 with `projects`, `ON DELETE CASCADE`) holds an optional per-project icon image —
unlike assets the **bytes live in the DB** (a `BYTEA` column) in a dedicated table so the
hot `projects.*` list query never pulls the blob; it is rendered on every surface that draws
a project avatar — the project rail (including the pinned HQ entry, which falls back to a
globe glyph when HQ has no icon) and the home dashboard's Active cards and Other rows — and
served from a public HMAC-signed read route (`GET /api/projects/:projectId/icon`, the `sig`
query param is the credential since an `<img>` carries no bearer token). The serialized
project carries a freshly-signed `icon_url` (null when unset); the client normalizes any
picked image to a square PNG ≤512×512 before upload (`PUT`/`DELETE` on the same path).
`user_icons` (1:1 with `users`, today just the admin) reuses the same mechanism for the
admin's own avatar — a dedicated `BYTEA` table, a freshly-signed `icon_url` threaded onto
the serialized user row, and a public HMAC-signed read route (`GET /api/users/:userId/icon`).
The signing/verification is generalized in `lib/entity-icon-urls.ts` (a `basePath` +
per-entity `keyPurpose`), which also owns `signAuthorIconUrl` — the shared resolver every
*feed* uses to turn a row's author/requester into a signed avatar URL. It resolves **only**
a human actor; an agent has no uploaded image at all (see § Agent identity), so the feeds
ship its `avatar_spec` alongside and the sprite is drawn client-side. Best-effort, so a
signing failure yields null and the row degrades to initials rather than failing the
request. The client control is `components/icon-upload-section.tsx`, used for project icons
and for user icons on the global Settings → Users page (superuser-gated). No MCP tool —
icon upload is a human-only UI action.

### Agent identity: names and avatars

An agent has a **role** (`member_agents.title`, the permanent thing it does) and,
optionally, a **human name** (`human_name`) that the UI shows in its place. No built-in
team ships one - naming an agent is an admin action - so by default every surface reads
the role. `human_name_slug` makes
that name a second mention handle, so `@max` and `@engineer` both resolve to the same
agent; the fan-out (`fireCommentWakeups`) matches `slug OR human_name_slug`, preferring the
same team over HQ and a role slug over someone's name. URLs keep the canonical role slug, so
links are stable across a rename. Uniqueness spans the agent's team ∪ HQ — exactly a
mention's reach — and is enforced in-transaction by `lib/agent-identity.ts` rather than by
an index, since no single index expresses that scope. The Captain, CEO and Coach are
name-only by policy (`isNameOnlyRole`), not by schema: the column exists for every agent, so
enabling names for them later is a one-line change.

Avatars are **generated, never uploaded**. `avatar_spec` is a small JSONB
`{seed, gender, style}` that `@hezo/shared`'s `pixel-avatar.ts` renders deterministically to
an inline SVG — the same spec always yields the same 24×24 sprite, so a face costs a few
dozen bytes and no storage, and re-renders crisply at any size. `style` comes from the role
(`styleForRole`) and `gender` from the authored value or `inferGender`; only the seed is
ever caller-chosen, so a client cannot dress an agent as a Captain. Regenerating shows three
candidate seeds and stores the picked one. The **CEO and Coach** keep a **built-in portrait**
(a committed image under `packages/web/public/avatars/`), so the client resolves an agent's
avatar as `defaultAvatarForSlug(slug) ?? pixelAvatarDataUri(avatar_spec)`; humans still fall
back to initials. Every agent-avatar surface (org chart, agent header, roster, sidebar,
budget rows, agent-authored comments, and the admin inbox) applies this resolution.

Both name and avatar are **team data**: a marketplace roster entry carries
`human_name`/`gender`/`avatar_spec`, so provisioning a team (or adding one of its roles)
gives every project the same teammate, and `exportTeamBundle` writes a project's current
identities back out. Every built-in team ships `human_name: null` (the field stays for a
published third-party team that wants names); `gender` is still authored, because it drives
the avatar's feature set and there is no name left to infer it from. They sit inside the
team's content hash, so a shipped identity change bumps the version like any other content
change — but `refreshRosterAgent` never overwrites them, so a project that named an agent
keeps its own.

One helper spells what an agent is *called* on each side: `agentDisplayName()` on the
client (`components/agent-identity-tooltip.tsx`) and `agentDisplayNameSql()` on the server
(`lib/agent-identity.ts`), the latter emitting the whole `COALESCE` so a projection cannot
invent its own fallback order. Every `*_name` projection reads it; fields named `*_title`
keep reading the role, as do the agent-facing feeds (`services/project-activity.ts`,
`resolveActorName` in `services/task-events.ts`, and the run-prompt author labels), because
`SHARED_INSTRUCTIONS` has an agent match its own role title. In the UI a single component,
`components/agent-ref.tsx`, renders the label and its hover card, resolving the agent from
the already-cached roster via `hooks/use-agent-lookup.ts`.

**Governance & misc.** `approvals` (polymorphic board decisions), `audit_log`
(append-only, project + instance scopes — `project_id` set scopes a row to one project,
NULL marks an instance-level action; never updated/deleted by the app),
`api_keys` (instance-scoped MCP credential, sha256-hashed `hezo_` prefix, `status`
pending/approved — admin-minted keys are born approved, self-registered ones await admin
approval), `invites`, `admin_mentions` (board inbox — one row per recipient for each
active `@admin` text comment; recipients are the task team's `role='admin'` member_users
plus **all superusers** — CEO-created teams have no human members, so the superuser leg is
what guarantees delivery — author excluded, deduped by `(comment_id, user_id)`; `read_at`
marks an item seen, set by a mark-all or once the line that asks has been on screen in its
task thread - opening an inbox card sets nothing),
`instance_user_roles`, `notification_preferences`. `plugins`/`plugin_state`/`plugin_jobs`
are scaffolding for a future plugin runtime — present but not yet exercised.

**Actor attribution (human vs API key).** Every recorded admin action carries who took it so
the UI can flag human vs automated. `audit_actor_type` is `admin | agent | system | api_key`;
alongside the existing `actor_member_id` / `author_member_id` foreign keys, `audit_log`,
`task_comments`, and `document_revisions` each carry a parallel nullable `actor_api_key_id` /
`author_api_key_id` FK (at most one of the two is set per row). `resolveActor` maps an
`ApiKey` principal to the `api_key` actor type + id, threaded through task events, the audit
observer, and the document service. The web surfaces (task activity feed, audit-log table,
document revision history) render a small badge via the shared `ActorBadge` — a person icon
for a human admin, a bot icon for an API key (tooltip naming it). Roster agents and `system`
actors are not badged; inline `@admin` mentions in comment bodies are rendered plainly (not an
action).

> The migrations are the source of truth for the live schema. Tables an older draft of
> the docs mentioned — `connected_platforms`, `secret_grants`, `slack_connections` — do
> **not** exist; OAuth is `oauth_connections`, and secret access is gated by
> `allowed_hosts`, not per-agent grants.

---

## 4. Project / team / agent model

Hezo is **project-centric**: a project is the primary unit and **owns exactly one team**
(its agent roster). The relationship is **1:1**, enforced by `UNIQUE(projects.team_id)` —
a team backs exactly one project. Conceptually "teams belong to projects." Everything is
addressed by **project slug** (`/api/projects/:projectId/...`); a team is reached *through*
its project. There is no team-addressed API for project work, and no per-team "internal"
project.

**HQ — the one cross-project team.** A single instance-level team, **HQ** (slug
`default`), owns the only `is_internal` project. It hosts two instance-level singletons:

- **CEO** — runs all coordination. **New-project planning** happens in the CEO chat
  (HQ-scoped, pre-project). Per-team **setup/coherence review**, **hiring**, and
  **retiring** concern a specific project-team and live in *that team's own project*,
  CEO-actioned. **Hiring** has two entry points, both ending as a pending `hire` approval
  the admin approves (and may modify first via `PATCH /approvals/:id`, which reuses the
  hire form pre-filled from the proposal): the admin's hire form
  (`POST /projects/:projectId/agents/onboard`, which also opens a CEO-assigned onboarding
  ticket), or a Captain/CEO filing one directly with the `create_hire_proposal` MCP
  tool — the Captain for its own team, the CEO for any team (it passes `project`,
  including HQ). The Captain refines an admin-started draft
  with `update_hire_proposal`; both tools share the validation/insert helpers in
  `services/hire-proposal.ts`. A hire captures **`reports_to`** (the manager's slug,
  validated against the team) so the materialized agent gets its structural reporting
  line — without it an agent has no manager and the assignment-hierarchy guard
  (`assertSubordinateAssignee`) blocks delegation to/from it. A hire also captures
  **`heartbeat_interval_min`**, and no hire may inherit a cadence nobody chose:
  `create_hire_proposal` declares it **required** (an agent cannot omit it), and the web
  hire form ships no prefill with submit gated until the admin picks one. The prompt half
  is the "ask the admin for the heartbeat cadence" obligation in
  `_partials/captain/hire-workflow.md`, mirrored as a clause in `_instance/ceo.md`.
  `prepareHireProposal` keeps the `DEFAULT_HEARTBEAT_INTERVAL_MIN` fallback deliberately:
  it is shared with `POST /agents/onboard` and the bootstrap branch, where a caller that
  omits the field is legitimate, so enforcement sits at the MCP boundary instead. Every
  write path (both hire tools, `prepareHireProposal`, `PATCH /approvals/:id`) rejects a
  value below `HEARTBEAT_INTERVAL_FLOOR_MIN`, since `NEXT_HEARTBEAT_AT_SQL` would clamp it
  and store a cadence the agent never ticks at. Approval materialises the
  agent via the hire approval handler (resolving the manager slug → member id). An
  existing agent's manager is set/changed with the **`set_agent_reports_to`** MCP tool
  (Captain or HQ coordinator; rejects self-reports and cycles) — the structural analogue
  of the descriptive `team_context` blob. Three roles have **structurally-fixed reporting
  lines that cannot be changed** (`hasFixedReportsTo` / `FIXED_REPORTS_TO_SLUGS` in
  `@hezo/shared`): the Captain always reports to the CEO, and the CEO and Coach report to
  the admin (no agent). The lock is enforced on every write path — the REST
  `PATCH /projects/:projectId/agents/:agentId` handler and the `set_agent_reports_to`
  tool both reject a re-point of these roles, and the settings UI disables the field. Each proposal is also mirrored as a `hire_proposal` action comment on the
  linked ticket (`services/hire-proposal-comment.ts`), which flips to hired/denied on
  resolution and re-wakes the requester; the approval no longer auto-closes the ticket —
  the requester (the CEO) closes it once setup is complete. That wake is
  **`approval_resolved`** (`services/proposal-comment.ts`, shared with the goal-suggestion
  twin), and the source is the load-bearing half: on the generic `automation` source the
  dispatch suppressions were entitled to discard it, and did, on exactly the state an agent
  parked on its own proposal is in — so an approved hire sat with nobody acting on it until
  the requester's next scheduled heartbeat, 12 hours out at the default cadence. A proposal
  filed with no `task_id` still wakes nobody: there is no ticket to render or resume against. Retiring/reinstating an agent runs through the `setAgentAdminStatus`
  service, shared by the `set_agent_status` MCP tool (gated to the team's Captain or an HQ
  coordinator) and the REST disable/enable routes (admin web UI). The **instance singletons
  (CEO/Coach) cannot be disabled through any path** — the MCP tool rejects it and the REST
  `POST .../agents/:agentId/disable` route returns `403` for their slugs (`INSTANCE_AGENT_SLUGS`),
  since the whole instance depends on them for cross-project coordination and review. A
  team's Captain is likewise protected from agent-initiated disabling, but an admin may
  still retire one from the web UI. On a new team the CEO's initial coherence/setup pass **blocks** the Captain's
  planning task. It **auto-runs** on the direct (form) creation path; on the CEO-assisted
  path the CEO authors the concrete setup plan into it and then starts it with
  `start_team_setup` (see Creation flows). That initial pass (reasons `initial`/`template_applied`)
  is the CEO's; **reactive** coherence reviews thereafter — triggered by a roster change on the
  established team: a hire, a removal, a `reports_to` change, or an enable/disable — are enqueued to that
  team's own **Captain** (`enqueueTeamCoherenceReviewTask` picks the assignee by reason, falling
  back to the CEO for HQ, which has no Captain). Coalescing and the change-summary section are unchanged.
  The generated body carries `ACTIVE_ADMIN_MENTION_RULE` (`services/description-tasks.ts`, shared by
  every server-written task body): the pass asks the admin things - a removal to confirm, a heartbeat cadence
  before a hire - and a comment that merely *says* it wants confirmation raises no `admin_mentions`
  row, so it reaches no inbox and the setup waits on an answer nobody was asked for.
  **A newly created agent's work is gated on the review that onboarded it.** Every path that
  *creates* agents — the hire approval handler, both `routes/agents.ts` create/onboard paths,
  fresh-project provisioning, and both `team-template-apply` paths — goes through
  `enqueueSetupReviewForNewAgents` (`services/description-tasks.ts`) instead of enqueuing
  directly: it files (or coalesces onto) the review as before, then stamps its id onto
  `member_agents.setup_review_task_id` for the agents that just joined (`null` slugs means the
  whole roster, the fresh-project case). `createTask` reads `pendingSetupReviewBlockerId` for the
  assignee and, while that review is non-terminal, inserts an ordinary `task_dependencies` edge —
  so the task lands `blocked`, `shouldDeferWakeupForBlockers` parks its assignment wakeup, and
  closing the review unblocks and wakes through the existing `recomputeDownstreamReadiness`
  cascade. Two stamp guards: `setup_review_task_id IS NULL` (stamped once, so a later review never
  re-gates an established agent) and skipping the review's own assignee (no agent is ever gated on
  a review it owns). The pointer is never cleared — it stops gating on its own once the review is
  terminal, and remains the record of which review onboarded the agent. The *reactive* enqueue
  sites (prompt/Custom Prompt/role/`reports_to`/enable-disable changes) create no agents and stamp
  nothing.
- **Coach** — reviews completed tickets across **every** project to improve agent system
  prompts; woken on any task completion, sweeping on its heartbeat for a close whose wakeup was
  lost, and running a periodic retrospective over one project at a time.

The **HQ container** is warmed as early as possible after boot: once the master key is
unlocked (provisioning needs secrets/egress), `JobManager.ensureHqContainerRunning` runs
after the container-restart reconcile pass and brings HQ up via
`ensureProjectContainerRunning` (no-op if already running, start-in-place if stopped,
provision if missing) — fire-and-forget so a slow image pull doesn't delay startup. This is
unconditional because the standard restart pass deliberately leaves `stopped` projects
alone, whereas HQ — home of the always-on CEO/Coach — should run whenever the instance does.
The live CEO chat (`chat-session-manager.ts`) also provisions it on demand as a fallback. Turns
are **serialized** (a `turnLock` chain) so concurrent sends can't each spawn a turn — a newer
message interrupts the in-flight reply (kept as `interrupted`) and only the latest streams. No
turn survives a process restart, so `ChatSessionManager.reconcileDatabaseOnStartup` clears
orphaned non-terminal `chat_messages` (deletes empty `streaming`/`pending` placeholders,
marks partial ones `interrupted`) — an abandoned turn never lingers as a stuck "thinking" bubble.

**Chatbox message queue (client-side) + the batched turn it flushes.** The composer stays usable
while a reply streams. Enter (or a tap of the send button) **queues** into a per-thread list held
in `useChat` — client state only, never a `chat_messages` row, so a reload drops it; that is the
deliberate trade against a `queued` status + migration. A queued message renders as a dashed
bubble at the tail of the thread and can be removed until dispatch. When the thread goes idle
(reply complete, failed, *or* interrupted, so nothing is stranded by a bad turn) the whole queue
flushes as **one** `POST /api/chat/messages` carrying an ordered `messages: [{text,
attachment_ids}]` batch. `sendTurn`'s `messages` param inserts each as its own complete user row
(own bubble, own attachments, all broadcast) and then runs a **single** assistant turn, whose
prompt therefore sees every queued message — N separate turns would yield N replies, the first
answering stale context. The route (`parseMessageBatch`) accepts the single-message shape too, so
external channel ingest is unchanged; `MAX_BATCH_MESSAGES` caps a batch at 20. **Interrupting is
the deliberate path**: holding the send button past `LONG_PRESS_MS` (`use-long-press.ts`), or
⌘/Ctrl+Enter, posts immediately, and the existing interrupt above does the rest server-side. The
queue's own **Send now** dispatches the whole queue through the same batched send the idle flush
uses, so it interrupts the same way. All three are only offered while a reply is actually running
(`streaming && !sending`) — during the pre-flight window there is no turn to abort, so the
control queues and says so. Interrupting is stop-and-restart on every runtime: the abort ends the
in-container CLI by its exec scope marker, the container goes back to the pool, and the next turn
is a fresh exec. No runtime takes input into a running turn.

**Automatic, agent-driven chat memory.** Each turn's prompt carries the agent's **long-term
memory** (`chat_memories`, one markdown row per member, with prior content kept in
`chat_memory_revisions`) plus the full
**active window** — the non-compacted `chat_messages`, which *is* the short-term memory. The
window is bounded by a byte cap (`max_chat_history_size`, default 40 KB, in `system_meta`,
operator-set under Settings → Chatbox). When a reply settles and the window exceeds the cap,
`runCompaction` runs a **headless exec** (no `chat_message`, no broadcast) that hands the agent
its current memory plus the whole window and asks it to fold the durable points into memory via
the `update_chat_memory` MCP tool — the agent does the summarization, there is **no server-side
LLM call**. Eviction is gated on the agent actually advancing its memory: only then does the
server mark all but the latest few messages (`CHAT_WINDOW_RETAIN_MESSAGES`) `compacted_at`,
resetting the window to a short tail (a no-op or aborted run loses nothing). Compaction runs in
the background and is preempted by a new user turn (it shares the per-session prompt file), so the
chat is never blocked. The `GET /api/chat/conversation` chatbox view and each turn's transcript
filter `compacted_at IS NULL`, so scrolling up tops out at the window boundary. On a successful
compaction the server broadcasts `ChatCompacted` on the `chat:global` room; every open chatbox
refetches and drops the evicted messages live, rendering a "chat compacted" marker (driven by the
response's `compacted_count`) where the oldest messages were. The store generalizes to any
chat-enabled agent; the operator can review and edit it on the agent's **Chat history** tab
(`GET/PUT /api/projects/:projectId/agents/:agentId/chat-memory`).

**Automatic thread titling.** A web thread is created **untitled** (`chat_conversations.title`
NULL — there is no hardcoded "Main" default) and rendered as a "New thread" placeholder. On an
untitled thread, `runTitleGeneration` is kicked off **as soon as the first operator message lands,
in parallel with the reply** (not chained after it), so the label flips from "New thread" while the
CEO is still typing. It runs a **headless exec** (like compaction — no `chat_message`, no reply
broadcast) that hands the agent the active window and **captures a short title from its stdout**
(`buildTitlePrompt` → `sanitizeChatTitle`); the agent does the naming, there is **no server-side
LLM call**. It titles from the operator's first message alone — it doesn't wait for a settled
assistant reply — off its **own prompt file** (the `title` slot in `turnPrompt`) so it never
contends with the reply's exec. It persists idempotently (`UPDATE … SET title WHERE title IS NULL`,
so a manual/already-set title is never clobbered) and broadcasts `ChatConversationUpdated` on the
`chat:global` room, so every open thread switcher/sidebar refetches and updates its label live. One
title run is in flight per thread at a time (`ConversationRuntime.titling`); a new turn or a close
preempts it (`titlingAbort`) and — while still untitled — the next turn re-kicks it.

**Chat usage is metered like a run's.** Every chat exec — the reply turn, compaction, the
auto-title run — records its parser usage in `usage_entries` via `recordUsage` (member = the
session's agent, project = its project, `task_id` NULL, descriptions `Chat turn` /
`Chat memory compaction` / `Chat auto-title`), broadcast to the team room so the Budget page
refreshes live. `sendTurn` gates **before** the turn: the operator's message persists first
(a refusal never eats what they typed), then `checkOverBudget` on the session's member +
project refuses with a `budget_exceeded` system row; an exhausted container-hours allowance
surfacing from the acquire (`PoolHoursExhaustedError`) maps to the same row, while a full
memory budget (`PoolCapacityError`) **parks** the turn instead — a `capacity_wait` system
row, then background acquire retries on the runner's 5s cadence until a container frees or
the park deadline fails the turn. The budget check fails open on infrastructure errors: a
broken gate must not brick the operator's control surface.

HQ also exposes the standard **assets library**, alongside its Team & Budget page (the
Team and Hours tabs, and no Tokens tab, since HQ has no project token budget; only Settings stays hidden on the internal project). Files the CEO produces for the operator
in the live chat (a quick mockup, demo, or export) are saved via `write_project_asset` and
linked back as `assets/<filename>`, so they are durable and openable over a signed URL rather
than stranded as loose files in the container's `/workspace`. The CEO scopes such a
deliverable (and any `write_project_doc` markdown) to **the project the work belongs to**,
falling back to HQ only for work tied to no project; its long-term chat memory also keeps a
rough running summary of those off-project conversations, since they live nowhere else once the
chat window scrolls.

**Project teams** are provisioned either from a DB team-type template (default **Blank** =
Captain only) or directly from a **marketplace team** (`app-dev` = Captain + 9
worker roles). Templates/marketplace teams never include the CEO/Coach. Roster prose lives
in `agents/<template>/`, the instance roles in `agents/_instance/`, shared snippets in
`agents/_partials/`; the default specialist rosters ship from the **marketplace** (below),
not the binary.

**Cross-team execution (the run-team split).** CEO/Coach are HQ members but act inside
other teams' projects. A run is scoped to the **task's project team** ("run team") — JWT,
`HEZO_TEAM_ID`, MCP, skills, git identity, container — while the agent's **system prompt**
loads from its **home** team (HQ). For an ordinary agent the two coincide. The CEO's run
keeps that scope as its default and may also name any other project, wherever its task
lives (`runReachesEveryProject`); every other agent has that reach only in HQ. Reach is not
authority to decide: a team-wide approval is settled from HQ or the CEO's chat, never from
a run inside a project. Auth needs no
membership check: the agent JWT is validated against the `heartbeat_runs` row
`(run_id, member_id, team_id)`, so an HQ member legitimately operates run-team-scoped.

**Creation flows (two, both superuser).** Both share one service —
`createProjectWithTeam` in `services/project-create.ts` — which resolves the team-type
template, stands up the team + roster, creates the project, seeds the initial CEO
coherence/setup task (it takes the first identifier), then the CEO's starter suggestions task
(`enqueueTaskSuggestionsTask` in `services/description-tasks.ts`: label `task-suggestions`,
assigned to the CEO, inserted `blocked` on setup with no wake, so closing setup wakes it), then
the Captain's planning task (inserted `blocked`, with dependency rows on both, in one
transaction), wakes the Captain (dispatch parks the wake until both close), and provisions the
container. The suggestions task is filed only beside a setup task, so the e2e skip flag drops
both. Its server-written body (`buildTaskSuggestionsBody`) has the CEO read the board, file
the tasks recorded under `## Agreed with the admin` with `create_task` blocked on planning,
then file `suggest_task` cards (§ 4 › Task suggestions); approved cards are blocked on the
open planning task, so the Captain plans with them on the board and they start after it.
`POST /api/projects` and `create_project` return `suggestions_task_id`/`_identifier`. Whether that
coherence task **auto-runs** is the one behavioural difference between the two paths
(`suppressCoherenceAutoStart`): the direct path assigns it to the CEO and wakes them
immediately; the CEO-assisted path leaves it **unassigned and un-woken**.
1. **Direct** — `POST /api/projects`: runs `createProjectWithTeam` in one step. No
   approval gate. The coherence/setup task **auto-runs** (assigned to the CEO and woken).
   The 201 response carries `setup_task_id`/`setup_task_identifier` alongside the planning
   pair, and the web dialog (`CreateProjectWithTeamDialog.handleCreateNow`) lands the
   operator on the project's **task list** rather than a single task: neither task is
   running or waiting on the admin, so both fall past the list's two ordering tiers (§ 11 ›
   Task list ordering) into the default `work_order` sort (unblocked before blocked, then
   priority, then number), which puts the setup task on top with the blocked planning task
   below it. No deep link is needed and the landing stays correct when no setup task was
   created.
2. **CEO-assisted** — in the CEO chat. There is no route and no task: the admin plans the
   project with the CEO in its HQ chat stream, and **nothing is created up front - no team,
   no project, no approval**. The New Project form's **Plan with the CEO** composes the form
   (name, description, the chosen team if any, a note that a plan is attached) into the
   admin's first chat message from catalog sentences (`composePlanWithCeoMessage`), uploads
   the plan as a `.md` chat attachment, posts the turn through the shared `postChatTurn`
   (`hooks/use-chat.ts`) and opens the dock on the CEO room. No team is required: proposing
   one is the CEO's job. When the admin gives the go-ahead in the chat, the CEO calls the
   `create_project` MCP tool, which runs the same `createProjectWithTeam`. On this path the
   coherence/setup task does **not** auto-run: it is created unassigned, `create_project`
   returns its `setup_task_identifier`, and the CEO authors the concrete setup (the specific
   hires, prompt rewrites, reporting structure agreed in the chat) into it with
   `update_task`, then calls the **`start_team_setup`** MCP tool to assign it to itself and
   begin the run. There is no longer a `project_creation` approval row (the enum value is
   retained for historical rows only).
   - **Upgrade.** An earlier release ran this path as an HQ task labelled `project-intake`
     (`POST /api/project-intakes`). An open one on an upgraded instance stays an ordinary HQ
     task; nothing reads the label. `create_project` no longer takes `intake_task_id`, and
     the zod object behind every tool drops an unknown key, so a CEO still following an old
     intake body creates the project and closes that task itself. The intake task was also the
     retry key; `create_project` now refuses a name a user-facing project already uses
     (case- and space-insensitive) and names that project, so a retry after a lost result
     finds the project it made instead of building a second team.
3. **Seeded** - a hosted instance's signup brief (`seed.project`) is sent as the admin's
   first chat message once a model is connected, never turned into a task (§ *Hosted first
   run*). From then on it is the CEO-assisted path above.

Both accept a `source_team_id` (mutually exclusive with `template_id`): the chosen team
is snapshotted into a fresh, permanent team-type template and the new team provisioned
from it, so cloning a team also seeds a reusable type. HQ is rejected as a source. `POST
/api/projects` also accepts a **`marketplace_slug`** (mutually exclusive with the other
two): the fetched marketplace def provisions the roster directly (see below). The CEO's
`create_project` tool is wired with `ContainerDeps` (threaded through
`initMcpServer`/`registerTools`) so a project it creates gets its container provisioned.

### Team marketplace

The default team templates ship from a **marketplace** — a `marketplace/` folder committed
to this repo — rather than being baked into the binary, so a running instance picks up
improved default teams from GitHub **without a binary upgrade**. Each team is one
self-contained, committed JSON (`marketplace/teams/<slug>.json`): team metadata + `version`
(unsigned int) + `changelog` + the full roster, where each role carries its partial-resolved
`system_prompt` (with `{{…}}` intact, no `SHARED_INSTRUCTIONS`), plus a top-level `captain`
override. `marketplace/index.json` is the catalog listing.

- **Authoring → build.** Prompt bodies stay authored as `agents/<team>/*.md`; the structured
  roster + team metadata live in a hand-authored `agents/<team>/team.json` manifest.
  `build:marketplace` (`scripts/build-marketplace-teams.ts`, run by `bun run dev` and by
  authors) resolves partials, validates required prompt vars, computes a content hash over the
  meaningful content (excluding version/changelog/keywords), **auto-increments `version`** on a
  hash change, and writes the committed JSONs. `build:teams` bundles them into the gitignored,
  embedded `teams-bundle.json`. Pure logic in `services/marketplace-build.ts`; guarded by
  `marketplace-build.test.ts` (determinism + a stale-source drift check).
- **Discovery keywords.** Each team carries a `keywords` list — the words and short phrases
  someone would type when they want that team ("website", "saas", "todo list") — authored in
  `team.json`, normalized by the build (`normalizeKeywords`, lowercased + de-duplicated,
  bounded by `MAX_TEAM_KEYWORDS`/`MAX_TEAM_KEYWORD_LENGTH`), and carried through to both the
  team def and `index.json`. They exist so the New Project picker's recall is a property of
  the **team's data**, not of the matcher: a team can be made findable for a new phrasing by
  editing its manifest, and a team published from outside this repo ships its own vocabulary.
  Hezo generates the list at bundle time for a publisher (today: hand-authored for the three
  default teams). Keywords are **excluded from the content hash** — the team's `version` drives
  the reconcile that re-runs hiring against every project already on that team, and retuning
  search terms must not trigger that. Instances always fetch the live catalog, so improved
  keywords take effect on the next fetch regardless of version.
- **Ranking (client-side).** There is no server suggestion endpoint. The New Project dialog
  ranks the catalog it already has (`packages/web/src/lib/team-suggestions.ts`) against the
  typed name + description: both sides are normalized to stemmed terms by
  `@hezo/shared`'s `extractTerms`/`stemTerm` (whole-word, never substring — so "app" matches
  "App Team" and not the "approval" in another team's blurb), and each distinct query term
  scores the **best** field it lands in — keywords 4, name 3, description 2, summary 1. The
  normalizer lives in `@hezo/shared` because both sides need it: the web ranker on the query
  side, the server on the authoring side when it generates a published team's keywords.
- **Runtime load.** `services/marketplace.ts` resolves the catalog from, in order: the repo
  folder in dev (`HEZO_MARKETPLACE_DIR`, or the source-tree `marketplace/`), GitHub raw on
  `main` (cached ~1h; the untrusted boundary — every def is zod-validated with a
  `schema_version` guard), then the embedded bundle (offline fallback). Served read-only at
  `GET /api/marketplace/teams[/:slug]`.
- **Provisioning (no persisted rows).** Marketplace teams are **never** stored as
  `team_templates`/`agent_types` rows — only Blank stays seeded. `applyMarketplaceTeamToTeam`
  (`team-template-apply.ts`) provisions the Captain via the builtin path (with the def's
  override) and the rest of the roster as **inline agents** (`member_agents.agent_type_id`
  null, like hires) via the shared `insertRosterAgents` core, storing each prompt as an
  `agent_system_prompt` document. A marketplace team ships **only** its roster + prompts — no
  skills, MCP servers, or MPP config (those are configured per project, not bundled with the
  team). A marketplace team is one
  selectable source in the standard create-project dialog (alongside Blank, custom saved types,
  and copy-an-existing-team); the marketplace "Launch new project" action opens that same dialog
  preselected. Both create paths carry the choice: **direct** (`POST /api/projects
  {marketplace_slug}`) and **CEO-assisted** (Plan with the CEO names the team and its slug in
  the admin's first chat message → the CEO's baseline → the CEO's `create_project` tool takes a
  `marketplace_slug`).
  The "copy an existing team" snapshot path (`snapshotTeamAsTemplate`) materializes custom
  `agent_types` for those inline roles so cloning still works.
- **Add to an existing project (CEO-driven).** `POST /api/projects/:projectId/marketplace-team`
  kicks off one CEO task that calls the **`apply_marketplace_team`** MCP tool (direct add, no
  approval — the admin already opted in) and reconciles the merged roster. When the project was
  created from the same team, the CEO recognizes it as a **version update**: `refresh_existing`
  refreshes the existing roles' prose + prompts in place (via `get_marketplace_team` + selective
  `update_agent_system_prompt` where roles carry local customizations) instead of adding
  duplicates. Because instances always fetch the live catalog, a new team `version` reaches them
  automatically.
- **Adding only SOME of the roster.** The same route takes an optional `roles: string[]`. Omitted →
  the whole-team path above. Present → each slug is resolved against `teamDef.roster` (404 on the
  first unknown; an explicit `[]` is a 400, never "all"), and resolving against `roster` is also what
  rejects `captain` and the other `RESERVED_ROSTER_SLUGS` — the Captain lives in the separate
  `captain` override and every project already has one. It enqueues `enqueueAddMarketplaceRolesTask`
  (`marketplace-add-team.ts`, label `add-marketplace-roles`; both enqueues share `enqueueCeoTask`),
  whose body has the CEO call the **`apply_marketplace_agent`** MCP tool once per role →
  `applyMarketplaceRoleToTeam` (`team-template-apply.ts`). Two deliberate differences from the
  whole-team provisioning path: the def's **Captain override is never applied** (borrowing worker
  roles must not rewrite the target team's Captain), and the reporting line **falls back to the
  Captain** when the role's own manager is absent — `insertRosterAgents` otherwise leaves
  `reports_to` null, which a subset add hits constantly (the App Team `engineer` reports to
  `architect`). The tool returns `reports_to_fell_back` so the CEO re-points it. The task body is the
  substance: these prompts/`team_context` were authored for a roster that is not coming with them and
  @-mention agents that may not exist in the target, so reconciliation is mandatory, and the CEO is
  explicitly licensed to stop and `@admin` when a role does not clearly belong (an allowed stop — the
  reply re-wakes it), adding the clear roles and asking about the rest.
- **Marketplace as a hiring source.** `list_marketplace_teams` (catalog discovery, CEO or Captain)
  plus the relaxed `get_marketplace_team` let a hiring conversation reach for a proven, fully-written
  role instead of authoring one from scratch. Guidance lives in `agents/_partials/captain/hire-workflow.md`
  (a partial, since only the seeded Captain/CEO file hires — runtime hires never do) and
  `agents/_instance/ceo.md` § Roster changes. Both `apply_marketplace_*` tools are in
  `write: true` on its registration, so a run that only provisions is not recorded as a no-op.
- **Export a live team as a bundle.** `GET /api/projects/:projectId/team-bundle`
  (`services/team-bundle-export.ts`, `exportTeamBundle`) serializes a project's current team
  into a self-contained `MarketplaceTeamDef` — the inverse of `applyMarketplaceTeamToTeam`. It
  reads the team's `member_agents` + their `agent_system_prompt` documents, emits the Captain as
  the top-level `captain` override and the rest as `roster` (reserved slugs / cross-team instance
  agents excluded; each `reports_to` mapped back to the Captain, a roster slug, or null), derives
  discovery `keywords` from the team's text (`generateTeamKeywords` in `@hezo/shared` — readable
  words, not stems, since only the built-in teams carry a hand-authored list), and stamps
  `version: 1` + a fresh `content_hash` (via `computeContentHash`, reused from the build). It
  ships **only** roster + prompts — never skills, MCP servers, secrets, or project config. The
  Team page's **Export team** button (beside Hire agent) fetches it and downloads the JSON
  client-side; a user submits that file to the Hezo authors on GitHub, whose `build:marketplace`
  re-derives the hash/version/validation when it lands in the repo. Read-only, project-access
  gated. (Parallels a future `get_team_bundle` MCP tool if one is added.)
- **Shipped teams.** Three: **App Team** (`app-dev`, the full app-building roster),
  **Social Media Marketing** (`influencer` — brand-strategist, trend-researcher, content-writer,
  media-producer, content-editor, distribution-manager), and **Investment Portfolio**
  (`investment` — market-researcher, equity-analyst, catalyst-monitor, risk-verifier,
  report-writer). Slugs are stable ids and keep their historical names. The
  Social-Media-Marketing/Investment-Portfolio Captains run a structured onboarding
  Q&A on their planning task and **suggest goals** (below); the Social Media Marketing team
  gates outbound content on admin approval (prompt-level, toggled via team preferences), and
  the Investment Portfolio team maintains a living per-stock research folder in the assets
  library (a 13-section deep-dive document with revision history, plus stored filings)
  monitored ~daily, with every analysis passing the risk-verifier before presentation.

**Goal suggestions.** The Captain/CEO can propose goals the admin approves, reusing the
approvals machinery. `suggest_goal` (MCP, Captain/CEO-only) files a pending `goal_suggestion`
approval (`approval_type` enum extended by `038_goal_suggestion_approval.sql`) plus a
`goal_suggestion` action comment on the task; approving it runs `goalSuggestionHandler`
(`approval-handlers/goal-suggestion.ts`), which creates the real `goals` row via `createGoal`
and flips the comment. Pending suggestions surface on the task thread and the project Goals page
(`GET /projects/:projectId/goals/suggestions`), each with inline Approve/Deny.

**Task suggestions.** The CEO proposes tasks the same way. `suggest_task` (MCP, CEO-only)
files a pending `task_suggestion` approval (`083_task_suggestion_approval.sql`) plus a
`task_suggestion` action comment in one transaction, and only on the project's open
`task-suggestions` task (`services/task-suggestion.ts`). It is the only writer: the generic
`POST /projects/:projectId/approvals` refuses the type. The payload carries a `kind` and two cadences:
`suggested_cadence` is the CEO's and never changes, `cadence` is the admin's current choice.
`TASK_SUGGESTION_KIND_RULES` (`@hezo/shared`) says per kind whether a cadence is forbidden,
required or optional; `validateSuggestedCadence` enforces it in the tool and
`validateCadenceChoice` in `PATCH /approvals/:approvalId`, which edits only the cadence and only
on a card with a `suggested_cadence` (daily, weekly, monthly or `once`), and only while the row is
still pending (an edit racing a decision gets 409); the payload and the card snapshot change in one
transaction and are announced after it commits. The tool refuses HQ, a ninth card on one task
(`MAX_TASK_SUGGESTIONS_PER_TASK`, counted from the task's comments), and a title matching an open
task or a pending suggestion; `fileTaskSuggestion` runs those checks and the insert under a keyed
lock per suggestions task, so parallel calls cannot pass them together, and re-checks the task is
open under the same row lock `update_task` takes to close it, so a filing and a close take turns. An agent cannot move the
suggestions task to done or cancelled (either releases planning) while any suggestion filed on it
is pending (`assertNoPendingTaskSuggestions`,
read from the approvals rather than the cards, so a card that failed to flip cannot hold it), since
one answered card already satisfies the `@admin` done check. That check counts only a card
answered after the ask, so the task body has the CEO post its `@admin` summary before filing any
card, and name the admin passively (`@@admin`) when it has nothing to suggest; either other order
leaves an ask no card can answer. Approving runs `taskSuggestionHandler`
(`approval-handlers/task-suggestion.ts`). It first checks that a person or an API key decided
(`resolved_by_user_id`/`_api_key_id`; an agent, the CEO included, can neither approve nor deny a
card, on either branch, and the approval stays pending) and
that the payload's project and suggestions task belong to the approval's team and that the team's
Captain is enabled (a disabled agent is never woken), and credits the
task to the approving admin member or API key; when that check or `createTask` refuses, it
throws `ApprovalSideEffectError`, and `resolveApproval` puts the approval back to pending and
answers `SIDE_EFFECT_FAILED` (409), so the card never reads as approved with no task. Otherwise
it runs `createTask` for the team's Captain, with the
standing-task `rules` from `TASK_SUGGESTION_CADENCE_RULES` for a repeating choice (none for
`once`), blocked by the project's open `planning` task when there is one, so dispatch parks the
Captain's wake until planning closes. Either decision flips the card (`created_task_identifier`,
`blocked_by_identifier`) and wakes the CEO on `task_suggestion_resolved`. The card snapshot
stores the kind as `suggestion_kind`, because `kind` is the action-comment discriminator.
On an existing project, `POST /projects/:projectId/task-suggestions` (admin-equivalent) and its
twin tool `start_task_suggestions` (admin or API key; among agents, the CEO) share
`startTaskSuggestions` (`services/description-tasks.ts`): it refuses HQ and files an `on_demand`
suggestions task that starts at once, or returns the open one (201 vs 200, `created`). The lookup
and the insert run under a per-team keyed lock, so two requests at once file one task. The web
"Suggest tasks" button (`components/suggest-tasks-button.tsx`, superusers only, hidden on HQ)
calls the route and opens the task.

Key source: `services/teams.ts` (`seedDefaultTeam`), `team-template-apply.ts`
(`ensureInstanceCeo`/`ensureInstanceCoach`), `services/internal-intake.ts` (coordination
context), `services/agent-runner.ts` + `services/job-manager.ts` (the run-team split and
instance-agent task selection).

---

## 5. Agent execution & run lifecycle

**Startup backend gate.** Every run executes in a container, and a backend that cannot be
reached is fatal — for local Docker exactly as for a managed provider. The check lives in
`openSandboxBackend` (`services/sandbox/open.ts`), which is the single place a
`ContainerEngine` is constructed: it pings with a bounded 2s/4s backoff and then throws
`SandboxBackendError`, which `index.ts` prints verbatim before recording a startup-failure
breadcrumb and exiting non-zero. Docker's message comes from `services/docker-preflight.ts`,
which checks for a `docker` binary on PATH to tell *not installed* from
*installed-but-stopped* and prints the matching guidance (install link / start command),
plus a pointer to `--sandbox-backend` as the alternative to a local daemon.
`HEZO_SKIP_DOCKER` (the same flag that swaps in the in-process fake docker for dev/tests)
bypasses it by taking the fake branch in `startup()` before the backend is opened.

*Not installed* additionally throws the narrower `DockerNotInstalledError`, which on Windows
routes the fatal exit through a native dialog first: launched from Explorer the binary owns its
console window, so `process.exit(1)` destroys the window the guidance was just printed to.
`lib/docker-desktop-prompt.ts` drives a WinForms message box from `powershell.exe`, the answer
carried back as the exit code since stdio is ignored. The copy is `SANDBOX_RATIONALE` verbatim -
"install Docker" alone reads as an arbitrary dependency - and OK opens
`ms-windows-store://pdp/?productid=XP8CBJ40XLBWKX` through the existing `openBrowser` launcher.
The wait holds the process open so the dialog stays on screen, bounded at 120s because nothing
in `browserAvailable` proves a human is present and an unbounded wait on a service account is an
invisible hang. Gated on Windows + `config.open` + `browserAvailable`, so `--no-open`, CI, SSH
and containers never see it. *Installed-but-stopped* is deliberately excluded: the fix there is
to start the runtime already on the machine, not to install another.

**Any Docker-compatible runtime qualifies, and the socket is resolved rather than assumed.**
The client speaks the Engine API over a Unix socket (Bun `fetch({unix})` for one-shot calls,
`node:http` `socketPath` for streams), so `tcp://`/`npipe://`/`ssh://` endpoints are
structurally unsupported and are reported as such rather than silently ignored.
`services/docker-socket.ts` resolves it, most-explicit first: `--docker-socket` /
`containers.dockerSocket` -> `DOCKER_HOST` -> the docker CLI's **current context** (read straight
from `${DOCKER_CONFIG:-~/.docker}/config.json` + `contexts/meta/<sha256(name)>/meta.json`,
no subprocess, `DOCKER_CONTEXT` winning) -> the well-known path per supported runtime
(`/var/run/docker.sock`, `~/.docker/run`, `~/.colima/<profile>`, `~/.rd`, `~/.orbstack/run`,
`~/.lima/<instance>/sock`, `$XDG_RUNTIME_DIR`). An explicit endpoint is used *alone*, so a
typo fails loudly. Podman is deliberately not auto-discovered (unverified exec-streaming /
host-gateway behaviour); it is reachable only via an explicit override. The filesystem reads
are injected (`DockerSocketFs`), so the whole resolver unit-tests without a real FS.

The Docker branch of `openSandboxBackend` pings each candidate in order (2s each - it may
walk several), records the first that answers via `setResolvedDockerSocket`, and logs which
one it was; `DockerClient` reads that path through a **getter, not a constructor snapshot**,
so every client converges on the same socket however early it was built. Resolution lives
there rather than in `index.ts` for the same reason the ping does: an instance running on a
managed backend has no local daemon to find, and walking Colima's and OrbStack's socket
paths to tell it so would be noise at best. The failure message names every socket tried
plus the start command for each runtime it recognised.

**Host setup runs through the seam, not a branch.** `ContainerEngine.prepareHost({ dataDir })`
is asked of whichever backend is in use, and what it does is that backend's
business: `DockerClient` extracts the embedded agent-base build context, prunes stale bundled
images, refreshes the published tag and probes its bind mounts, while `DaytonaEngine`
implements it as an explicit no-op - a sandbox is built from Dockerfile text on the provider's
machines and has no host image store or binds to touch. Doing that work inline behind an
`initialEngine instanceof DockerClient` branch is forbidden twice over: it is the
capability-branch-above-a-seam the design rejects, and callers hold the backend holder's
**proxy**, against which `instanceof` is always false, so such a branch is silently dead code.

**It rides with an engine becoming current, and the holder owns that.** `SandboxBackendHolder`
carries the data directory and calls `prepareHost` from `swap()`, so the deferred open's
unlock and a runtime backend switch both prepare the incoming engine without asking. Sitting
at each call site instead means every site that makes an engine current has to remember, and a
site that forgets leaves its destination with no extracted build context, no bundled-image
prune and no bind-mount probe. Startup is the one caller that still asks explicitly
(`holder.prepareHost()`, the path that constructs the holder rather than swapping into it)
and the one that skips it while the open is deferred -
a lifecycle question, "is a backend current yet?", not the capability question the seam
forbids.

**Container mount preflight.** `services/mount-preflight.ts` runs backgrounded from
`DockerClient.prepareHost` - it is a question about bind mounts of a *host* path, which a
managed backend has none of, so asking it there would boot a throwaway container on a paid
provider to answer something that cannot apply. Agents work
on a bind mount of the data dir (workspace / worktrees / previews), and a VM-backed runtime
only shares the host paths it was configured with - Colima shares `$HOME` **read-only** by
default - so an otherwise healthy daemon can leave every run failing on its first write. The
probe mounts a scratch dir from the data dir into a throwaway container, has it read a
host-written sentinel and write back, and checks host-side that the write landed: missing
sentinel (or a write the host never sees) -> `not-mounted`, sentinel visible but write
refused -> `read-only`. Logged at `error` with the runtime-specific fix but **non-fatal** -
exiting would take down the UI the operator needs. Opt out with `containers.skipMountCheck`.

**A vault-backed credential defers the open to unlock, and only then.** The provider API
key lives in the `secrets` vault, encrypted with the master key, which is memory-only. A
new process starts locked by default. A supervised in-app update hands the key to the new
process in memory, while a deliberate one-shot `--master-key` or `HEZO_MASTER_KEY`
invocation supplies it at launch. A reboot, crash, or direct service restart without either
input cannot read the credential until the operator uses the browser unlock gate. Making
that locked path fatal would abort startup: a stored key reads back as "no API key is
configured" and a launch-supplied `containers.daytona.apiKey` throws "the instance is
locked" from `storeDaytonaApiKey`. Deferring the backend keeps all three paths workable
without asking an operator to persist the master key.

So `resolveStartupBackend` returns `deferred` when (and only when) the backend needs a
credential, none is in hand, the vault is locked, and `hasDaytonaApiKey` says one is on
file — an existence check, so it never decrypts.

**"Needs a credential" is asked of the backend's kind, never its name.**
`SANDBOX_BACKEND_KIND` (`@hezo/shared`) classifies every backend as `local` or `remote` and
`sandboxBackendNeedsApiKey` derives the requirement from it: a remote service is reached
over the internet behind an account, a local daemon is a socket on the host. Four sites used
to spell this `=== SandboxBackend.Daytona` / `!== SandboxBackend.Docker` — the deferral here,
the launch-key warning beside it, the switch route's `CREDENTIAL_REQUIRED` guard, and the web
switcher's key field — so a second provider would have inherited "needs no key" at all four
with nothing failing to compile. The `Record<SandboxBackend, …>` makes adding a backend a
compile error until it declares its kind. Naming a provider is still right for *which*
credential (`--daytona-api-key`, the vault entry, `DaytonaClient`); it is never right for
*whether* one is needed. `startup()` then holds a **pending
engine** (`sandbox/pending.ts`: a `Proxy` whose every member throws `SandboxBackendError`
naming the unlock) and `masterKeyManager.onUnlock` runs
`completeSandboxBackendOnUnlock`, which opens for real and `holder.swap`s it in (preparing its
host as part of that swap, since startup could not: it held the pending engine, which has no
host) ahead of
`startUnlockedServices`, so the job manager, the chat manager and the HQ warm-up each start
against a real engine and never observe the deferral. Nothing is lost by waiting: those
consumers already start on that same unlock, because a locked instance cannot run an agent
whichever backend it is on. The launch-supplied key that could not be written is flushed to
the vault there too, guarded on an actual change so a boot does not leave a dead tuple.

The two cases this deliberately does **not** cover are the ones that must stay loud. A
provider selected with no credential anywhere is a misconfiguration that unlocking cannot
fix, so it still aborts startup. And a deferred open that fails leaves the pending engine
in place rather than falling back to Docker, so every container operation reports it.

There is deliberately **no** earlier gate at the top of `index.ts`: before the database is
open only the *launch flag* is readable, while the **stored** setting is what actually selects
the backend (`resolveStartupBackend`), so such a gate exits 1 with Docker install guidance for
a backend the instance would never use. Behind backend resolution the check also serves the
**runtime switch**: `switchSandboxBackend` destroys every container before swapping, so a
destination that cannot be reached has to be caught before anything is torn down.

### The container-engine seam

Everything that touches a container goes through **`ContainerEngine`**
(`services/sandbox/types.ts`) — the exact set of operations Hezo needs from whatever runs
its agent containers. `DockerClient` (`services/docker.ts`) implements it against the local
daemon; `DaytonaEngine` (`services/sandbox/daytona/`) implements it against a third-party
sandbox service. No caller above the seam knows which is in use.

Three shared pieces sit alongside it so the two implementations cannot drift:

- **`sandbox/endpoints.ts`** — `RunEndpoints` states the container-to-host addresses (MCP,
  assets, egress proxy, ssh-agent) once. They previously rode seven separate hardcoded
  `host.docker.internal` literals, so they broke together and could only be changed together.
- **`sandbox/files.ts`** — `SandboxFiles` is the async, relative-path-only interface every
  run-artifact read *and write* goes through: the prompt file, the per-run runtime home
  (`settings.json`, subscription credentials), the tunnel config, and the read-backs (the
  runtimes' off-stream usage files, push errors, rotated subscription auth). Paths that
  would escape the run root are rejected, and the walk never follows symlinks. `removeDir`
  is part of it because the per-run home holds the provider credential, so removing it is a
  scrub rather than tidying.

  It is reached as **`ContainerEngine.files(containerId, containerRoot)`**, rooted on the
  *container* path - identical on both backends by rule; only how it is reached differs.
  Nothing above the seam may touch `node:fs` for a run artefact: a host-only file path is
  one that works everywhere except production on a managed backend.

  `readBytes`/`writeBytes` are the raw-byte pair, added for the recovery bundle (§ Agent
  runtime, Recovery bundles) - a git bundle is binary, and a UTF-8 `read` silently replaces
  every invalid sequence, so a bundle moved through the text pair would arrive corrupted and
  only fail later at `git fetch`. Both backends already moved bytes underneath; the decode
  was applied at the very edge. `size` exists so a caller can decide whether it is willing
  to buffer a file *before* `readBytes` buffers it - asking by reading and measuring
  afterwards is the check happening after the damage.
  - **Daytona** implements it over the toolbox file API. Every endpoint was measured
    against the live service and several do not behave as the spec reads: `files/folder`
    answers **201**; `files/find` matches file **content** rather than names, so
    `findByName` walks the directory listing instead of using an endpoint that looks right
    and silently finds nothing; and a `DELETE` of a **non-empty directory** is refused with
    a 400 unless `recursive=true` is passed, deleting nothing. That last one is why
    `removeDir` passes the flag and treats a path still present afterwards as an error
    rather than a shrug: its caller is the per-run scrub of the runtime home, so a delete
    that quietly did nothing left the provider credential on the provider's disk for the
    rest of the container's life. `exists` and `size` go through `files/info`, which
    answers for a directory as well as a file - built on a download, a directory was a 400
    rather than a "yes". An upload lands `0644` owned by root whatever the caller
    asked, so the mode contract (`0600` on a credential, `0711` on the directories above it
    so the deprivileged run user can traverse without listing) is re-applied explicitly.
  - **Docker** implements it over the daemon's `PUT`/`GET /containers/{id}/archive`
    endpoints, **not** the bind mount - a host fast path would be exercised by every local
    test while the real path shipped unexercised, and it would break a daemon reached over
    TCP or running rootless in its own namespace. That needs tar, owned outright in
    `sandbox/tar.ts` rather than pulled in, since one regular file per call is a 512-byte
    header plus padding. Two facts there are only findable against a real daemon, which is
    why `test/bun/sandbox-files-docker.bun.test.ts` exists: the checksum field is **six**
    octal digits, a NUL and a space (the seven-digit shape every other numeric field uses
    puts the NUL over the last digit), and the JSON request helper silently
    `JSON.stringify`d the archive until `requestBinary` was split out.
  - **The fake engine models the bind mount** rather than an in-memory store, resolving a
    container path to the project's real workspace. That is what a local daemon actually
    does, so a test that stages through the seam still reads the bytes off disk.
- **`sandbox/handle.ts`** — `SandboxHandle.exec()` collapses the
  `execCreate`/`execStart`/`execInspect` triad into one call returning the exit code with
  the output, and expresses privilege as **`elevated: boolean`** rather than a username.
  A username is an instruction only Docker can follow: third-party providers set a user at
  sandbox creation and ignore a per-exec one, and their *default* identity differs, so each
  backend renders the intent its own way. Docker maps `elevated` onto `User: root` vs the
  detected run user; Daytona already execs as root, so it renders the unelevated case as
  `runuser -u <user> --` — deprivileging, the inverse render.
- **`sandbox/proc-scripts.ts`** — the `/proc` scan and kill scripts, plus the `df` disk
  measurement behind `ContainerEngine.diskUsedBytes`. They are plain POSIX shell and nothing
  in them is runtime-specific, only the transport that carries them, so both engines run the
  identical script rather than each reimplementing the scan. Every value interpolated into
  one is validated first (`ENV_MARKER_VALUE_RE` for markers, a path character class for
  `df`), which is what makes the unquoted interpolation safe.

  Disk is measured with `df` rather than `du`: the question is how close a container is to
  filling up, which `df` answers from the superblock in constant time, where `du` would walk
  every `node_modules` in every worktree - exactly the trees that make the number
  interesting. It runs at the end of every task run on a project with linked repos
  (`RunRepoSession.measureDisk`), after any worktree GC that run's prep did, so the
  figure reflects disk that is actually unavailable rather than what a reclaim was about to free, and it lands in
  `container_pool_members.disk_used_bytes`. `null` (an unreadable measurement) leaves the
  previous figure alone; reporting an unmeasurable container as empty would defeat the
  pool's recycle rung, which had no input at all before this and so could never fire.

**The Daytona adapter** is four files and absorbs four API differences entirely within
itself: create also *starts* the sandbox (so `startContainer` is a no-op on one already
running); there is no per-exec user; there is no image store, because a custom image
arrives as **Dockerfile text** Daytona builds and caches by a hash of that text (which is
why the image reference must be **digest-pinned** — a tag-pinned `FROM` is byte-identical
forever, so the cache never invalidates and the sandbox serves a stale toolchain
indefinitely); and stdout and stderr arrive **merged**, with the response's `stdout`/
`stderr` fields always null. The stream split is load-bearing upstream — the agent
stream-json parser routes on it, and a git exec parses stdout for shas while git writes
progress to stderr — so the adapter recovers it by redirecting stderr to a per-exec file
and draining it with a bounded `tail -c`. On the streaming path that means stderr arrives
as one chunk at the end rather than interleaved: the honest cost of a provider that merges
the two.

**A start is confirmed, not assumed.** `startContainer` resolves only once the sandbox reads
`started`, because the pool hands a resumed container to a run the moment it returns. Measured
against the live API, one stop-then-start in four answered `200` and never moved the sandbox:
it stayed `stopped` with `desiredState: stopped` for the whole two minutes it was watched, the
run began on a stopped sandbox, and the status sync failed it ten seconds later. The adapter
waits for `started`; a sandbox still moving, or still wanting `started`, is waited on (a second
start mid-transition answers 409), while one back at rest with nothing in flight after a short
grace counts as a dropped start and is asked again, up to `DAYTONA_START_ATTEMPTS`. A start
never honoured, or one that lands in a failed state, rejects with an error naming the sandbox
and its state rather than returning as if it had started.

**A create is confirmed the same way.** `createContainer` resolves only once the new sandbox
reads `started`; the first command after it goes through the toolbox, which answers `404
SANDBOX_NOT_FOUND` for a sandbox that is not running, so a create that went on from a build
state failed its run naming a 404 instead of the build. A failed build, a sandbox that comes
to rest without starting or vanishes, and a wait past `CREATE_WAIT_TIMEOUT_MS` each reject
naming the sandbox, its last state and Daytona's `errorReason`, with nothing run in it. The
bound is long because the first create from a new agent image waits while Daytona builds that
image, which measured 7.6 to 8.3 minutes on the hosted fleet the day a release moved the
image; the poll starts at half a second and backs off to five. The digest lookup, the pinned
reference and the build text live in `@hezo/shared` (`image-ref.ts`), so a hosted control
plane can render the same build text and have Daytona prepare the image before an instance
asks for it.

**A transient gateway failure is retried inside the client, not surfaced.** Daytona's front
door answers a bare nginx `502 Bad Gateway` from time to time, and the first non-2xx used to
be final at every call site — so one blip during a create settle (which polls twice a second
for the length of a build), a resume, or a run's exec killed the whole operation, while the
container sync, the one caller that did catch it, made the problem look cosmetic. Every
non-streaming call now goes through a single attempt loop that owns the auth header, a
**per-attempt** timeout (a shared signal is already counting down when the second attempt
starts) and a bounded jittered backoff on `408/429/502/503/504` or a transport-level
rejection. It deliberately does not interpret the result: "not ok" means something different
at each endpoint, so the response is handed back and the caller raises its own named error on
give-up, exactly as before there was a retry. An abort is never retried in either of its
forms — a caller cancelling is a decision, and re-sending after a timeout would stack whole
control timeouts past the deadline the waiter is measuring against.

What may be re-sent is decided by the method (`GET`/`HEAD`/`DELETE`), which keeps the
billable `POST /sandbox` and the command-starting `POST …/exec` out by construction. One
endpoint overrides that on measured behaviour: `executeStreaming`'s session create *is*
retried, because the session id is minted on Hezo's side, so a re-send carries the same id —
and the live API answers `409 CONFLICT` while leaving the session fully usable (its exec, log
stream and command record all still work). The conflict is therefore the success case. That
is worth having because the session create is the first call of the exec every agent run, git
operation and chat turn goes through. Teardown rests on the mirror-image fact: a repeat
`DELETE` of a session answers `404`, which is already the desired end state. Both are pinned
in the live suite rather than assumed, since if either stops holding the retry has to go.

**A gateway error page is not command output.** The log-follow stream is the one place a
retry cannot help, because the failure is not an exception: a 502 carries a perfectly good
HTML body, and the reader decoded it and handed it to the caller as the command's own stdout
— `<html><head><title>502 Bad Gateway</title>` in an agent's run log — and then reported a
clean exit, since the stream ends normally and the exit code comes from a separate call. The
status is now checked before the body is touched, with a transient one feeding the reconnect
counter that already exists rather than a second mechanism. The exit-code fetch is checked
the same way: `json()` on an HTML page throws a bare `SyntaxError` naming neither the
provider nor the status, and any shape that *did* parse would take the `?? 0` and report a
failed command as a clean one.

Per-sandbox memory comes from Daytona's OTEL metrics endpoint as a windowed query rather
than a live gauge; an absent or empty series reports as **null**, which the caller already
treats as "no reading this tick" (reporting zero would read as a sandbox using no memory
and defeat cap enforcement). There is no container log stream, and nothing useful in one:
PID 1 is `sleep infinity`, so the content the UI shows is provisioning and lifecycle output
Hezo produces itself.

**Volumes are an object store, not a filesystem** - re-measured against the live API with a
volume-scoped key (`GET`/`POST /volumes` both 200, so the scopes are not the blocker they
were once assumed to be), mounting one at `/mnt/vault` on a running sandbox:

| Operation | Result |
|---|---|
| `mount` type | `mountpoint-s3 … type fuse (rw,nosuid,nodev,noatime,default_permissions,allow_other)` |
| create a new file, read it back | ✅ |
| copy a finished file in (the bundle transport) | ✅ |
| `mkdir` / `rmdir` | ✅ |
| append to or modify an existing file | ❌ `Operation not permitted` |
| `rename` | ❌ `Function not implemented` |
| `chmod` | ❌ `Operation not permitted` - every file stays `0666` owned by `nobody` |
| `git init --bare` | ❌ `could not write config file …: Function not implemented` |

Two things about *how* this is measured bind any re-measurement. **Exit codes lie on this
mount**: chaining `cmd && echo ok` reports append, rename, chmod and `git init --bare` as all
succeeding and every one of them is false, the failures appearing only when the data is read
back - so assert on read-back, never on the exit status. And **writes are not always
immediately visible**: a file written and `cat`ed in the same breath can read as absent.

This is what makes the whole-file bundle the only workable shape on a volume, and why the
recovery vault does not use one (§ Agent runtime, Recovery bundles).

**Measured end to end against the live API**, driving the real `DaytonaEngine` (not a fake)
through provision, the exec triad, elevation, streaming, files, disk, suspend/resume, the
marker kill and teardown. Four findings are worth carrying:

- **Concurrent pool size on Daytona is bounded by the org's total *disk* quota, not by
  Hezo's memory budget.** A create past the quota fails with `400 Total disk limit
  exceeded`, and Hezo's admission check (`projectMemoryFitsBudget`) models memory only, so
  on a disk-constrained account it will keep admitting runs the provider then refuses; the
  failure surfaces as a provisioning error on the project, flagged by the error banner. What the
  operator *can* do about it is the per-container disk allocation, which is now a setting
  (`default_container_disk_gb`, default 5 GB) with a per-project override
  (`projects.container_disk_gb`) rather than the flat 10 GB the adapter used to hardcode.
  **A pinned default is a ceiling on both overrides** (`projectContainerFigure`): a project
  may ask for less, a write above it answers 409 naming the deployer, and an override already
  above it is held to it wherever the figure is read -
  so `quota_disk_gb / allocation` is a number they control. The pool's recycle threshold is
  derived from the same figure (`poolDiskCeilingBytes`) and recorded per member
  (`container_pool_members.disk_ceiling_bytes`) at provision, so a container is always
  judged against the disk it actually has rather than against whatever the setting says
  later. `container_pool_members.memory_bytes` is the same fact for memory - see
  § Container pool.
- **The label index lags create by ~1-3 s.** A sandbox queried by label immediately after
  `createContainer` is not returned; it appears within about three seconds. The orphan
  reaper's direction of failure is therefore the safe one - a lagging sandbox is simply
  absent from `owned`, so it is a *missed* reap caught on the next pass, never a wrongful
  destroy (`reapOrphanedSandboxes` destroys `owned − live`, never `live − owned`).
- **`containerStats` reads the sandbox's own cgroup, not the provider's telemetry API.**
  That endpoint answers `403 Telemetry endpoints are disabled when Analytics API is
  configured` on an ordinary account - an org configuration rather than a missing scope -
  so memory-cap enforcement did not operate on this backend at all, and the provider's OOM
  kill was the only thing bounding a run. It also reported whatever the collector had
  named rather than the working set the Docker engine reports, so one threshold meant two
  things depending on the backend. `buildMemoryUsageScript` + `parseCgroupMemory`
  (`sandbox/proc-scripts.ts`) replace it over the ordinary exec transport, exactly as
  `buildDiskUsageScript` already did for disk.
- **A digest-pinned `agent-base` is pullable anonymously**, so Daytona builds it with no
  registry credential - the `buildInfo` Dockerfile is `FROM …@sha256:…` and nothing else.

**The tunnel needs a network that permits WebSocket upgrades**, and driven end to end from
one a whole agent run works on Daytona: run logs streaming over the WebSocket, suspend/resume
preserving the filesystem, the pool serving concurrent runs one-per-container, the wall-clock
kill leaving no marked process behind, and deleting the project destroying every sandbox it
owned. Where upgrades are blocked none of that is reachable - a property of such a network,
not of the adapter, since every HTTP path (control plane, exec, streaming logs, files) works
through the same one.

Two further quota facts were measured, and both bear on the pool:

- **A *suspended* sandbox still holds its full memory and disk quota.** `planIdleShutdown`
  keeps one suspended container per project on the reasoning that retention is nearly free.
  It is not free here: stopping a sandbox releases nothing, so an idle project holds a whole
  concurrency slot indefinitely, and on a tier allowing three sandboxes, three idle projects
  consume the entire org quota and no run can start. Daytona's own refusal names the state
  that *does* release it - **archive** - which Hezo never uses (`autoArchiveInterval` defaults
  to 7 days and `archived` already maps to `exited`). **Known gap**: the suspend rung wants a
  provider-side notion of "suspended" the adapter chooses, rather than one shape for both.
- **Memory is a separate provider cap from disk, and binds first at this container size.** The
  tier measured allowed 10 GiB total memory and 30 GiB total disk - three sandboxes either
  way at 3 GiB/10 GiB each. Hezo's budget knows neither, so a budget set to 24 GB admits
  twelve containers the provider refuses on the fourth. The workaround noted above (size the
  budget against `quota_disk_gb / 10`) therefore needs to be the *minimum* of the disk and
  memory derivations. Note the budget and the provider now agree on the **per-container**
  figure at least: the caller states the project's ceiling and the Docker adapter alone adds
  its cgroup headroom, so a managed sandbox is allocated exactly what the budget charges for
  it (rounded up to the provider's whole-GB unit).

**Digest resolution** (`sandbox/image-ref.ts`) is the generic OCI registry manifest lookup
that makes the pin possible: a HEAD on the manifest, exchanging a `WWW-Authenticate: Bearer`
challenge for an anonymous pull token when the registry asks for one, reading the digest off
the `Docker-Content-Digest` header. It caches with a TTL and a cap, and **falls back to the
tag** rather than failing when the registry cannot be reached - an offline instance, a
private registry, or a locally-built tag that exists in no registry at all would otherwise
be unable to start a container over a cache-freshness concern. The fallback logs what it
costs, because the failure it re-admits is otherwise invisible.

**The loopback ports are drawn from below the kernel's ephemeral range.**
`TUNNEL_PORT_BASE` is 19080 with a range of 300 (`sandbox/endpoints.ts`), allocated as
adjacent triples per container (`tunnel/ports.ts`) because a container carries several
tunnels at once - a run, a chat turn, a provisioning git op - each with its own host-side
egress and ssh allocation behind it. The range must stay under **32768**, the floor of
Linux's default `net.ipv4.ip_local_port_range` (32768-60999, which a fresh network namespace
inherits as its own default): a range inside it - this used to start at 47080 - can be
claimed as the *source* port of an outbound connection the container makes, and the client's
later `bind()` then fails. It presented as "the tunnel client did not bind its ports within
Nms", intermittently and more often on a busy container, reading as an infrastructure flake
rather than a port conflict.

**`startRunTunnel` does not return until the endpoints work.** Opening the channel only
*starts* the client; it is a process that still has to boot and bind three loopback ports, and
on Daytona they appear ~1s later (the sandbox execs a shell, then `runuser`, then node). A run
hands those endpoints straight to the coding CLI, which dials them immediately - and a CLI that
gets `ECONNREFUSED` on the MCP endpoint marks that server failed **for the whole session**
rather than retrying, so the agent runs to completion with no Hezo tools and the run reads as
the agent having done nothing (`tools=25` instead of `tools=97` in the session line was the
tell). So the tunnel polls the container until all three ports listen, reading `/proc/net/tcp`
(always present, unlike `ss`/`netstat`, which a custom `docker_base_image` need not carry) and
matching loopback specifically. It **fails the run** if they never do: without the tunnel the
container cannot reach MCP, the egress proxy or the ssh-agent, so proceeding would produce
exactly the silent no-op it exists to prevent. The wait lives in the shared tunnel code, not in
either adapter - the race is Docker's too, just narrower.

**And the readiness poll is only the start of the run.** A tunnel that bound and then died
produced exactly the same toolless run, and for a long time nothing could observe it:
`RunTunnel` was `{endpoints, close()}`, the channel's close handler tore the multiplexer down
and told no one, and the container stayed *alive* - so no `container_*` transition fired
either. A real CEO run on Daytona burned a full max-effort budget that way and was recorded as
"produced no output", which reads as a lazy model rather than a dead transport. Two guards now
cover the rest of the run:

- **`RunTunnel.onClosed(cb)`** fires when the tunnel dies unrequested - the exec channel
  dropping, or the multiplexer tearing itself down on a framing error - and never for a
  caller's own `close()`, since every run ends that way. The runner aborts on it with the
  named reason **`tunnel_lost`** (a derived `AbortController`, so the caller keeps ownership
  of its own signal) and the chat manager tears the session down, because a session that has
  lost its tunnel would answer every later turn from the model alone.
- **The runtime's own MCP report.** Claude Code states each configured server's connection
  status in the `system`/`init` event - the first event the parser already reads for
  `tools=N`. `agent-stream-parser` records a Hezo server reported as **failed** there as the
  run's terminal error, naming the tunnel, and the session line carries
  `mcp: hezo=<status>` so a log read after the fact answers the question `tools=25` only
  hinted at.

  **The report can only ever rule a server out, never in.** Measured against Claude Code
  2.1.220: MCP servers connect *asynchronously, after* `init` is emitted, so a healthy run
  reports `pending` there and lists its built-ins only (the CLI ships a `WaitForMcpServers`
  tool for an agent to block on), and nothing restates the status later. Whether a run sees
  `pending` or `connected` is therefore a race. So only the known failure statuses
  (`failed` / `error` / `needs-auth`) are terminal; `pending`, an absent `mcp_servers`
  array, and any status the CLI has not emitted before are all read as "not known", with
  the tunnel guard above as the backstop. Reading anything-but-`connected` as a failure -
  the first cut of this check - would have failed every Claude Code run on that CLI, and
  the live agent-CLI conformance suite is what caught it.

  **The status does not say whether the tools arrived, so the count does.** `connected`
  means the session came up, not that the server's tools reached the model, and that gap
  is what made "connector X's tools are missing" unfalsifiable from a run log: the banner
  read healthy either way. The session line therefore carries a per-server tool count next
  to each status - `mcp: hezo=connected(73) typefully=connected(27)` - counted from the
  `mcp__<server>__<tool>` namespace the injector builds. Counting matches against the
  server names the event itself reports rather than splitting on `__`, so a connector whose
  own name contains the separator still counts correctly. A server reporting `connected`
  while contributing **zero** tools gets its own `[runner]` warning, because that is the
  shape of every way the tools can fail to arrive (a list the runtime deferred behind its
  own search tool, an empty catalogue, an allowlist that withheld everything) and none of
  them show up in the status. The `tools` array is typed loosely by the CLI and Hezo had
  only ever needed its length, so both plausible element shapes are accepted and anything
  else is skipped; when no name parses, the counts are omitted entirely rather than
  printing a misleading zero for every server.

  **The same counts reach the agent, not just the log.** The parser keeps them
  (`getMcpToolCounts()`), the runner persists them once at `init` onto
  `heartbeat_runs.mcp_tool_counts` (migration 056; a mid-run write, since a run that dies
  later should still leave behind what it was given), and `list_connectors` returns
  `tools_this_run` per connector - resolved from the caller's own `auth.runId`. NULL means
  nothing measured it, which is the honest reading outside an agent run and on every runtime
  but Claude Code; it stays distinct from a recorded zero, because only the zero is
  actionable. This exists because a prose rule could not do the job: an agent reported a
  connector as toolless, nothing could confirm or refute it, and the claim then propagated
  through its progress summary across several runs. The first real measurement -
  `typefully=connected(25)` on a DeepSeek run - showed the tools had been there all along.
  Before assuming a connector is broken, read this field.

  **Offered is not called, and `tool_call_counts` records the second**
  (migration 073). The same parser tallies every tool the run actually invoked, keyed by the
  name the runtime puts on the wire (`mcp__hezo__create_comment`, `Bash`), exposed as
  `getToolCallCounts()`. The tally is per parser instance, never module-level, or concurrent
  runs would pool their calls.

  Unlike `mcp_tool_counts` this is written **once at the end**, folded into
  `updateHeartbeatRun`'s terminal `UPDATE` as a `COALESCE`d bind rather than given a write of
  its own: the tally only completes when the stream does, and updating per call would leave a
  dead tuple behind every tool the agent used. The abort path persists it too - the calls a
  run made before it died are still the truth about what it reached for.

  `formatToolUse` takes the tally as a required argument, so recording and rendering cannot
  separate; a runtime added without wiring it is a compile error rather than a silent zero.
  **All six runtimes report**, which is what lets the per-run tool-call ceiling apply
  uniformly instead of silently skipping a backend. Grok and Antigravity were the two that
  did not: Grok's calls arrive as `tool_call` (its parser dropped the type, and its field
  names are probed in both spellings because upstream ships two engine generations), and
  Antigravity's arrive as a `step_update` with `step_type: "tool"` - counted on the `DONE`
  or `ERROR` state only, since a step goes ACTIVE then one of those and counting both doubles
  every call. agy routes every MCP call through one `call_mcp_tool` tool, so its parser names
  the call `mcp__<server>__<tool>` from the step's `ServerName`/`ToolName`. NULL
  still means "not instrumented" and stays distinct from a recorded zero, so a run that
  genuinely called nothing reads as that.

  This exists to answer whether a tool earns the context its schema occupies on every
  request. Hezo's own surface measures 82 tools at ~136 KB, 71.4% of it prose, and a real
  instance carries ~337 tools across six MCP servers - so which of them are ever called is
  the figure any decision to defer a tool has to be made against, and nothing recorded it.

The runner also orders these: a signal kill outranks a captured terminal error, which in
turn outranks "produced no output" on the run row - each is the cause of the one below it,
and reporting the symptom first sends the reader after the wrong thing. A process a signal
destroyed reports nothing at all, so without the top rung a run killed by the kernel OOM
killer recorded a *blank* error: the two lower candidates are gated on a clean exit, and a
killed CLI emits no terminal event. `signalFromExitCode`/`describeSignalExit`
(`lib/exit-code.ts`) decode the shell's `128 + N` convention, and a SIGKILL additionally
names the container's memory cap so the sentence carries its own remedy. Demoting the
terminal error costs the log nothing, because both of its writers already push their own
line into the stream as they detect it. Stranded commits stay above all three: they are the
only time-sensitive item, at the accepted cost that a run that committed and was then
killed leaves the signal to the exit-code column.

Beneath every one of them sits an unconditional backstop, and it is the rung that makes the
run row's `error` non-nullable in practice. Each candidate above is conditional: two are
gated on a clean exit, one on a signal, and the captured terminal error on the runtime
having reported something the parser recognised. A CLI that exits non-zero having said
nothing intelligible matched none of them, so the row kept `status='failed'`, a real
`exit_code`, and a NULL reason - the board showed a bare "failed" and the log stopped at the
`$` invocation echo. The backstop names the one fact such a run always carries, its exit
code, and by doing so also repairs the `run_failed` task comment, which reads `run.error`
and had nothing to print. It is deliberately last: it speaks only when nothing better can.

Reaching that rung less often is a parser concern, not a runner one. `getTerminalError()`
is what carries a runtime's own explanation onto the row, and a parser that returns null
there sends every failure to the backstop. Claude Code, Grok and Kimi always reported one;
Codex, Antigravity and the generic (OpenCode) parser computed the text, rendered it to the log
and threw it away, which is why a rejected provider credential on those runtimes surfaced as
a bare exit code. All six now retain it, classified through `classifyRuntimeError` so a 401
or 402 reads as an actionable sentence rather than the upstream's own wording.

The messages themselves are nested inconsistently across runtimes, so `extractErrorMessage`
probes three shapes: a bare string, a flat `{ message }`, and OpenCode's
`{ name, data: { message, statusCode } }`. It folds the class name and HTTP status into the
text it returns, because the status is frequently the only part a classifier can act on -
OpenRouter answers a rejected key with `User not found.`, which names no auth problem at
all. Nothing else on the error is read: that nested form also carries the whole upstream
response header set, which must never reach a log line.

**The tunnel is the only way a container reaches Hezo**, on every backend, with no gate and
no second path. `RunEndpoints` always names container loopback, where the in-container
client listens; `host.docker.internal` survives only for an operator-configured local model
provider, which is a host address the *agent* dials rather than a route back into Hezo. An
earlier draft shipped this behind `HEZO_TUNNEL=1`, off by default, so Docker kept its
existing direct path — that was removed: a gate that leaves the new mechanism off means the
old path is still the real one, and the shape local dev and CI exercise is then not the
shape production runs (§ *One mechanism, no silent fallbacks* in AGENTS.md). The CEO chat
takes the tunnel too.

**The Docker hijack is spoken over a raw socket, not `http.request`'s `'upgrade'`.** The
hijacked exec socket was the one piece written from Docker's API documentation rather than
from something observed, and running it against a live daemon showed it could not have
worked in production at all. `'upgrade'` is the documented event and is correct on Node;
**Bun never emits it** for Docker's hijack. Bun emits `'response'` with status **101**,
routes the framed exec bytes onto the response stream, and ignores writes to `res.socket`,
so stdin never reaches the exec - both measured. Since Bun is the production runtime, every
attach rejected with "attach failed (101)", 101 being the success status. A hijack is just
"send a request, then own the socket", so `hijackExec` now speaks the request over a plain
`node:net` socket: one code path, identical on both runtimes, accepting 200 as well as 101
(some daemon versions answer that for a non-TTY attach). The socket is handed back
**paused** so bytes arriving alongside the headers can be `unshift`ed without loss, which
makes the explicit `resume()` in `openExecChannel` load-bearing rather than tidy - a `data`
listener does not auto-resume an explicitly-paused stream, and without it the channel
connects, the client binds its listeners, and no frame is ever delivered.
`test/bun/sandbox-tunnel-docker.bun.test.ts` runs the real client in the real image over a
real hijacked exec and asserts a request made *inside* the container reaches a host server,
which is the claim no pipe-based or fake-engine test can make.

**The byte channel a tunnel would ride on differs per backend - measured.** The plan for
reaching Hezo from a remote container (one exec with stdin attached, carrying a multiplexed
tunnel) assumed every backend has Docker's `AttachStdin`. Daytona does not: its exec ignores
an `input`/`stdin`/`stdinData` field entirely, and a command that reads stdin sees immediate
EOF. What it has instead is a **PTY session over WebSocket** -
`POST /process/pty {id}` then `wss://…/process/pty/{id}/connect` with the bearer token -
verified end to end as a real bidirectional byte channel (writes reach the shell, output
comes back). The consequence for the seam is that the *transport* is per-backend while the
framing and multiplexing above it stay shared - the plan's "one transport for both backends"
holds for the protocol, not for the channel underneath it.

**Four things on that channel would each desynchronise the framing on byte one**, and all four
are absorbed in `openPty` (measured against the live API):

1. the opening `{"status":"connected","type":"control"}` JSON frame, which is not shell output;
2. the PTY's **echo of `stty raw -echo`** - sent to turn echo off, and echoed back because echo
   is still on, so the decoder reads `stty` as a type and stream id and `raw ` as a
   1918990112-byte length and the mux closes the channel before any payload exists;
3. bash's **bracketed-paste sequences** (`ESC[?2004h` / `ESC[?2004l`), emitted around every
   command it accepts **even with echo off** - so raw mode does not remove them;
4. the shell **prompt** printed when the launched command exits.

So the launch is folded into `openPty` as one line - `stty raw -echo`, print a per-session
sentinel, then **`exec`** the command - and nothing reaches the caller until that sentinel.
`exec` replaces the shell, which removes (3) and (4) structurally rather than filtering them.
The sentinel is emitted from **two halves** (`printf '%s%s' 'a' 'b'`) so the still-echoed command
line does not contain it: printed whole, the sync fires on the echoed copy and forwards the real
one, moving the corruption one step later instead of removing it.

**Closing the socket does not end the session or kill what runs on it** - measured: a process
launched on a PTY was still listening after the WebSocket closed and the session still read
`active`. Only `DELETE /process/pty/{id}` terminates it, so that is what `close()` does. On
Docker the equivalent close kills the exec, so without it this leaks a process per channel on
Daytona alone - and for the tunnel that is not cosmetic, since the client holds the run's three
loopback ports and a pooled container serves many runs in sequence: the next run's client dies
with `EADDRINUSE` and that run loses MCP, egress and the ssh-agent entirely.

**That delete runs on the host's close path, so a server that dies first cannot perform it**,
and two things now cover the gap rather than assuming it away. The port allocator
(`allocateFreeTunnelPorts`) **probes the container** for a triple that is actually free instead
of trusting its in-process map - which is authoritative for tunnels this process opened and
empty at startup, exactly when a container reclaimed from a previous life is most likely to
carry an abandoned client. And `JobManager.sweepStaleTunnelClients`, a startup reconcile pass,
SIGKILLs every tunnel client in every container this instance owns: at reconcile the process
holds no tunnel, so any client alive in one of its containers is by definition stale. That
reasoning is what makes it a startup pass rather than a cron - during normal operation a
container legitimately carries several tunnels at once and they are indistinguishable from
inside. It became reachable when containers started outliving the process (§ orphan sweep);
before that a restart abandoned the container too, so the orphan went with it.

**Above the transport, the framing layer syncs too, and the two are not redundant.** The
client emits a NUL-delimited `TUNNEL_PREAMBLE` before its first frame and the decoder
discards everything up to it. That lives in the shared protocol rather than in an adapter
deliberately: `openPty`'s sentinel removes noise that is specific to a PTY, while the
preamble is a property of the protocol and holds on any transport - a channel that *is*
clean (Docker's hijack) simply syncs on the first bytes it sends. It also carries a version, so an older in-container
client is refused by name instead of surfacing as an unknown frame type.

**Readiness is a separate, single mechanism**, and it is not the preamble. The client emits
the preamble after binding, so it arrives at roughly the right moment - but roughly is the
objection: `waitForTunnelListeners` polls the container for the three loopback sockets
actually listening, which is the fact rather than a proxy for it, and fails the run on
timeout. Opening the channel only *starts* the client, and a coding CLI that gets
`ECONNREFUSED` on the MCP endpoint marks that server failed for the whole session rather
than retrying - so returning early produced exactly the silent no-op run this exists to
prevent.

Raw mode is enough for the bytes themselves: measured, all 256 byte values survive a 64 KiB
payload intact, NUL and XON/XOFF included, so nothing has to be escaped.

**The message *size* is a different limit, and it is the adapter's to keep.** The far end of
this WebSocket is a terminal, whose input queue is 4 KiB, and a larger single message closes
the channel rather than being split. The framing layer's payload cap is 64 KiB on every
backend, so a catalogue-sized reply crossing host-to-container killed the tunnel outright:
measured, an agent run died ~150ms after Hezo answered `tools/list`, i.e. while the response
was on its way back - the client kept its ports, the host's mux was gone, and the run spent
its whole budget with a server it had been told was connected and no tools from it.
`openPty` therefore splits every write to `PTY_MAX_SEND_BYTES` and paces it against the
socket's `bufferedAmount`, with all writes serialised through one chain so a framed protocol
cannot interleave. The split itself is `chunkPtyPayload` in `daytona/command.ts`, pure and
unit-tested; the cap lives in the adapter because it is this provider's terminal, not a
property of the framing.

**Both directions fail closed and stay bounded.** A throw anywhere in the mux's frame
dispatch - not just in the decode - tears the tunnel down, because the alternative is worse
than closing: the dispatch runs on a promise queue, so an escaping rejection silently stops
all further reads and leaves a tunnel that is wedged rather than closed. Flow control is a
credit window in both directions; a stream starts at zero credit and the peer's opening
`WINDOW` is authoritative, since seeding a default *and* accepting the grant counts one
allowance twice and ignores a host configured with a different window.

**Network isolation is the provider's, not ours - measured.** Daytona interposes an Envoy
proxy in front of all sandbox egress: a raw TCP connect to `169.254.169.254`, to an RFC1918
address, and to a public address all succeed and all answer `server: envoy`, so there is no
cloud metadata service behind link-local to reach and no other tenant behind the private
ranges. Hezo therefore sets **no** `networkAllowList`. It could not express one in any case:
the field is capped at **10 networks**, while "the public internet minus the private ranges"
is 51 CIDRs, so an attempt to send it fails the create outright - which would have broken
every remote run rather than hardening it. What protects a secret remains that the secret
only ever exists on the Hezo side.

### The container pool & memory budget

**Pool members are reconciled against the engine, because nothing else revisits them.** The
acquire path repairs a stale member on two rungs - `reuse` verifies the container still runs,
`resume` drops it if the start throws - but both only fire for a member the ladder actually
*picks*, and it never picks a `busy` one. A run that died without releasing its row therefore
left a member nothing ever looked at again, and since `getActiveContainers` counts
`creating`/`idle`/`busy` towards the memory budget, each orphan permanently consumed capacity
until every run in the project failed admission with "no container available". So
`reconcilePoolMembers` runs from the `container-sync` job and drops members whose container the
engine no longer knows. It drops **only on a definite answer**: `inspectContainer` returns null
for a container the engine does not know and *throws* for anything else, and a throw means
"could not determine" and changes nothing - deleting on an unanswerable check would lose the
record of a live container and orphan it on the backend. A grace period keeps a just-created
container from being judged early, and a per-pass bound keeps a large pool from turning one tick
into a fan-out of round trips. On top of both, each member is asked about at most once per
liveness interval: the age floor only skips a member that changed *recently*, so a member idle
for hours is past it forever and would otherwise be inspected on every tick of a 1 Hz cron - a
control-plane round trip per container per second. This matters more on a managed backend than
locally, because there a container disappearing is normal rather than anomalous - the provider
stops, archives and reaps sandboxes on its own schedule, and enforces quota by refusing or
removing them.

**A state that charges the budget needs something that ends it.** The reconcile pass answers
"is this container still there", and two members used to be charged indefinitely because
nothing ever asked a different question about them.

- **`creating`.** A provision writes its member the moment the engine returns an id and
  promotes it minutes later, after the CA install, the run-user probe and the whole clone.
  That call cannot outlive the process, so at boot any `creating` row belongs to a provision
  nobody is running: `failInterruptedProvisions` moves the lot to `error`, beside the `busy`
  reclaim that has always run there. For the case boot cannot see - the process stays up and
  the provisioning call wedges anyway - `reconcilePoolMembers` carries a ceiling
  (`PROVISION_WEDGED_AFTER_MS`) and fails a member that has been coming up longer than any
  cold start takes. **That verdict is taken ahead of the engine round trip**, which is the one
  deliberate exception to the definite-answer rule above: a throw ends the loop early, so
  asked in the other order the shape most likely to strand a provision - an unreachable
  backend - would also be the one that could never be cleared. It is safe at any age because a
  provision that completes anyway upserts itself back to `idle`. Before this, a wedged
  `creating` row was reachable by nothing at all: the ladder skips it, both idle passes filter
  on `idle`, cross-project reclaim filters on `idle`, and every branch of the reconcile pass
  walked past it - while `getActiveContainers` charged it in full and the uptime ledger billed
  it around the clock. The only cure was an operator pressing Remove.
- **`busy` after the run has ended.** The reconcile pass deliberately leaves a claim for its
  run to return, because releasing one under a live run hands its container to whoever asks
  next. That is right while the run is live, and left nothing to act once it was not:
  `runAgent`'s teardown is the only other release, and it never fires for a run this process is
  no longer executing. `handleContainerTransition` therefore calls `releaseClaimIfRunGone`
  **after** `failProjectRuns`, and the release is conditioned in SQL on no `running` row still
  naming the container - so a live run keeps its claim exactly as before, and one that has
  ended stops costing a container until the next restart.

**A container found stopped-but-present is a suspended member, not a lost one**, and this is
the case a managed backend produces routinely: Daytona's `autoStopInterval` reclaims a sandbox
that has seen no toolbox traffic for ten minutes, which is exactly what an idle pool member
looks like. Hezo's own idle pass narrows the window but does not close it - the surplus pass
retires a working project's idle members on their own clock (below), but a member inside that
window can still be reclaimed by the provider first. The member's writable layer is intact, so the repair is to record `suspended`
and let the ladder resume it in place (about a second) rather than discard the row and pay to
build a replacement while the sandbox lingers as an orphan. Three places converge on this:
`syncContainerStatus`'s running→stopped branch, the memory-limit auto-stop, and the `reuse`
rung of `acquireRunContainer`, which for the same reason now distinguishes *gone* (drop the
row) from *stopped* (suspend it) from *unanswerable* (change nothing).

**A dead container ends the runs it was carrying, and no others.** `ContainerTransition` names
the container, and both halves of the response are scoped to it: `failProjectRuns(…,
containerId)` for the rows, and `JobManager.cancelLiveRunsForContainer` for the in-process
execs. They must agree, or a run reads `failed` while its exec still streams. **A live run
that has claimed no container is not on the dead one**, so the in-memory half leaves it
alone: it is parked - on the credential lock or on capacity - holding nothing, and its row is
still `queued`, which the DB half never touches (a `running` row always carries its
container, stamped by `markHeartbeatRunRunning`; the DB half's `container_id IS NULL` arm
exists for rows recorded before 049 and nothing else). Taking unclaimed runs there kills a run
merely waiting for a credential whenever the surplus-idle pass suspends its project's *spare*
container: on a managed backend the stop takes seconds, the status sync sees the engine say
stopped while the row still says running, and the transition sweeps the waiter in on the null
arm. That sync-versus-graceful-stop race can still produce a transition, and it is harmless for
the reason above: nothing live is on an idle container. Handling a container's death by *project* is the shared-fate blast radius the pool
exists to remove - by project, an idle member being auto-stopped kills a run executing in a
healthy sibling container. Two sources emit transitions in this one shape:
`syncAllContainerStatuses` answers for the container `projects.container_id` names, and
`reconcilePoolMembers` answers for every other member, which that sync cannot see at all.

**The reason a run records says who stopped its container** (`ContainerExitReason`,
`@hezo/shared`, stored as the run's whole `error`). `container_stopped` is Hezo's own stop: an
idle or reclaim suspend, an operator removal, a teardown. Those paths write the new state and
fail the container's runs themselves, while both liveness passes leave a container alone whose
stop or removal is in flight, so a transition to *stopped* that the passes report is a stop
nothing in Hezo asked for, and its runs record `container_lost`. A container found in error
(it failed, was removed behind Hezo's back, or was stopped for its memory) records
`container_error`. **Only `container_lost` spends a strike of the lost-run budget**
(`CONTAINER_EXIT_SPENDS_LOST_RUN_STRIKE`, `spendLostRunStrike`): the run never got a fair
attempt, so the task is re-dispatched through `retryOrEscalateLostRun` and escalates to an
Inbox approval once `MAX_RETRIES` is spent. Exactly one side spends it. A run this process
drives is aborted with the reason and its runner spends the strike (the same verdict a lost
output stream gets); a failed row no driver holds is spent by the transition handler.
`container_error` keeps its own one-shot recovery, queued by `requeueContainerKilledRuns` when
the container next comes up, and `container_stopped` is never retried. The web shows each
reason as a sentence (`runErrorText`) and keeps the code in the run's full error block.

**The memory budget is instance-wide, so no project may sit on a share of it that it is not
using.** Two mechanisms enforce that, and both exist because a container is pinned to its
project for life - `container_pool_members.project_id` is set once at provision and nothing
reassigns it, since the container is built around that project's `/workspace` bind mount,
clone and git identity. Unused memory therefore cannot be handed over; the container has to go
and a fresh one be built.

- **Surplus idle retirement** (`planSurplusIdleRetirement`, run by `JobManager` after the
  whole-project pass). `findIdleContainerCandidates` asks a project-shaped question - "has
  everything here gone quiet?" - and a project running two tasks alongside two idle
  containers never answers yes, so those two were charged to the budget in full for as long
  as the project kept working and no other project could reach them. That is a permanently
  wedged instance, not a slow one. `findStaleIdleMembers` asks the member-shaped question
  instead, clocked on `last_released_at` (made total and indexed by migration 053; the old
  clock was `projects.container_last_started_at`, so starting any container reset the timer
  for every idle sibling). It fires for **every** project. The warm-start floor lives in the
  planner, where it is a property of the plan rather than of which pass ran: one member is
  held back and suspended only when nothing else - a busy, suspended or pinned member, or an
  idle one the plan leaves running - could serve the project's next run. Two exclusions are
  in the scan itself, both bounded so neither can hold a member for long: every member of a
  project with a job **ready to dispatch right now** (`READY_WORK_SQL`: a queued run not
  parked for capacity or hours, or a queued wakeup the dispatcher has not refused - a
  handed-back one, `run_never_started` or `server_shutdown`, still counts), and the **one**
  idle member per project a chat is holding (`CHAT_HELD_MEMBERS_SQL`: the member a chat turn
  or the composer's prewarm released most recently, inside `CHAT_IDLE_TIMEOUT_MIN`, stamped
  on `container_pool_members.chat_released_at` by migration 085).
  The same per-project body (`JobManager.retireIdleMembersOfProject`) runs at **release
  time**: once a run's completion bookkeeping is done and the dispatcher kicked, the job
  manager arms a per-project timer of `CONTAINER_RELEASE_GRACE_SEC`, and when it fires the
  project's members are re-read under its lifecycle lock and retired only if still idle past
  the grace with nothing ready. A claim in the meantime moved the member out of `idle` (the
  claim's compare-and-set decides the race); a claim and release restarted its clock. The
  once-a-minute sweep runs the same body for every project with a member past its grace, as
  the backstop for a release whose timer never fired.
- **Cross-project reclaim** (`planCrossProjectReclaim`, the `reclaim` rung of
  `selectPoolMember`). Closes the gap in between: rather than queue behind memory a
  neighbour is demonstrably not using, a blocked acquire retires enough of other projects'
  idle members to cover its shortfall. All-or-nothing (freeing part of the shortfall helps
  nobody and has destroyed a warm container to do it), only as much as the shortfall,
  hoarder-first then longest-idle, and floored on two clocks:
  `CONTAINER_RECLAIM_MIN_IDLE_SEC` so a project mid-burst is not stripped of a container it
  is about to reuse, and `CONTAINER_RECLAIM_MIN_AGE_SEC` so a container the instance only
  just paid a cold provision for is not retired to fund another cold provision elsewhere.

- **Dormant retirement** (`retireDormantContainers`, riding the same cron one clock further
  out). The two passes above filter on `idle`, and both are right to: a `suspended` member is
  charged nothing, so retiring one frees nothing the budget can measure, and
  `planSurplusIdleRetirement` deliberately *keeps* one because it is the cheapest warm start
  the pool has - about a second through the resume rung against minutes for a clone. The
  consequence was that the last container of a project which went quiet was held for ever, by
  design, with nothing able to end it. What that costs is invisible from inside the budget: a
  container is pinned to its project for life, so a dormant one is memory nobody else can
  reach, and on a managed backend it holds **disk quota** - the constraint that actually
  bounds the fleet there (§ Daytona), and the one `projectMemoryFitsBudget` does not model.
  So `CONTAINER_DORMANT_RETIRE_MIN` disposes of it after a week of silence, which is long
  enough that a project pausing for a weekend keeps its warm start and short enough that a
  retired project stops holding provider quota indefinitely. Work that reached no durable
  remote is excluded by the query, exactly as both planners exclude it, and so is the chat's
  pinned member; the clock is `last_released_at`, which `idx_container_pool_members_idle`
  already indexes. **This is the one pass that destroys rather than frees**, and it qualifies
  under the never-sweep-the-user's-data rule because a container's contents are already
  declared non-durable at the point an operator removes one: what goes is a clone and an
  installed toolchain, rebuilt on demand.

**The gate counts as headroom exactly what the planner would actually retire.** The dispatch
gate admits a run on the strength of another project's reclaimable idle memory, and
`planCrossProjectReclaim` is what has to make good on it - so `getActiveContainers` applies
*both* reclaim floors, not just the idle one. Applying only `CONTAINER_RECLAIM_MIN_IDLE_SEC`,
the gate counted a container the planner then refused on age: the run was admitted, found
nothing to reclaim, failed on `PoolCapacityError`, parked and requeued under the same
at-capacity label an operator was already staring at. Two formulas answering one question is
the bug; the floors belong in one place.

**A spare container or a pending start exempts memory, never hours.**
`JobManager.isContainerCapacityBlocked` checks hours first, ahead of both exemptions and
the memory arithmetic. A start already *in flight* is a new container coming up, since
each admitted dispatch takes its own pending slot. A spare container is already up, but
it stays up only for as long as work keeps reaching it. Either exemption gave an
operator's monthly cap a way past it, and no amount of reclaiming buys an hour back, so a
run parked on hours would never clear.

**The stale-tunnel sweep asks before it executes.** A tunnel client is a process, so a
container that is not running has none. Sweeping by label alone meant an exec against every
stopped sandbox, which a managed backend refuses - a `SANDBOX_NOT_RUNNING` warning per
stopped container on every boot, from a pass with nothing to do. It inspects first and skips
anything not running, which costs one round trip on a startup pass that already made one per
container and saves the call it replaces.

**The Containers page reports the budget rather than inviting the reader to derive it.**
`GET /api/containers` returns the list *and* `getActiveContainers`'s own `usedMemoryGb` /
`budgetGb`, and each row carries `counts_toward_budget`. Both exist because the page's
Memory column is an *allocation* - what the container was built with, which a stopped
container keeps reporting - so summing the visible column produces a number the gate never
sees, and an operator reconciling "at its active-container limit" against a page of
apparently-free containers had no way to find the three rows that were charged. The
per-row predicate is {@link containerCountsTowardBudget} in `@hezo/shared`; the gate's copy
is a SQL `WHERE` clause and cannot call it, so a test sums the listing's charged rows and
pins the total against `usedMemoryGb`. That test is the only thing keeping the two honest.

**Every path that brings a container up is gated, not just the ladder.**
`ensureProjectContainerRunning` refuses over budget (`refuseStartOverBudget`), and so do the
two paths that provision without it - creating a project, and the startup pass replacing a
container the engine has lost. It used to be checked by one of its four callers, leaving repo
setup, the HQ warm-up and the startup restart to charge a full allocation against a budget that
had already refused it; `markPoolMemberRunning` moves a member from `suspended` (uncharged) to
`idle` (charged) with no arithmetic of its own, and a container started that way is
indistinguishable from one the ladder admitted. A container the engine *already* reports as
running is exempt, because it costs nothing new - and so is the ladder's own provision rung,
which has already decided, having reclaimed the memory it is about to use. The per-project and
instance-wide cap validators compare against the **task** budget (`taskContainerMemoryBudgetGb`)
for the same reason: against the configured total they accepted a cap between the two, which
saved cleanly and was then refused by every dispatch.
  Between them they stop two starved projects reclaiming from each other in a loop. A
  candidate is **suspended rather than destroyed** whenever taking it would leave its
  project with nothing resumable, as well as when it holds unpushed commits: both free
  identical budget memory, since a suspended member is not counted, so destroying buys the
  requester nothing and costs the victim a full cold provision. Bounded at one suspended
  member per project by construction.

**Both dispatch gates count reclaimable memory as headroom, and must.** The gate runs *before*
the pool, so leaving it out meant the run was skipped as `InstanceAtCapacity` and the reclaim
rung never ran - dead code behind a closed door. `getActiveContainers` returns
`reclaimableMemoryGbByProject`, read through `reclaimableForOthers`; keyed by project because
the figure is only meaningful relative to who is asking, and a project's own idle members reach
it through the reuse rung instead. `JobManager.isContainerCapacityBlocked` and
`isContainerCapacityBlockedInDb` are a deliberate pair and must not drift.

**Reclaim runs outside the requester's lifecycle lock.** `withContainerLifecycleLock` is keyed
per project, and reclaim takes the *victims'* locks - so a requester holding its own while
doing that is exactly the cycle two simultaneously-starved projects need to deadlock. Hence
`acquireRunContainer` takes the lock **per attempt** rather than around its loop: the `reclaim`
decision returns out of the locked section, reclaim runs between attempts under a single
process-wide `reclaimLock`, and the loop re-decides against what was actually freed. The
process-wide serialisation is the other half - two requesters reading the same idle containers
as their headroom would each retire enough for themselves and take twice what either needed.

**A member is reusable only if it was built to the cap it would be built to now.** The cap
is a memory *guarantee* the run is sized, budgeted and enforced against, and no backend can
resize a container in place - so `selectPoolMember` compares each non-`busy` member's
recorded allocation (`container_pool_members.memory_bytes`, written at provision from the
same `memoryCeilingBytes` the engine was handed) against the project's current effective cap
and returns `{ kind: 'recycle', members }` ahead of every reuse rung. The caller destroys
them through `executeRetirementPlan`, so the members leave the pool and the budget at once
and the backend's removal finishes after the project's lifecycle lock is released, and
re-decides. **A member holding unpushed commits is never recycled** - destroying it loses the
only copy, the rule both idle planners keep - and never handed to a run either: the ladder
passes over it, and the idle passes suspend it.

Recorded rather than re-derived, for the reason migration 051 already gives for
`disk_ceiling_bytes`: the container really does only have what it was created with. Before
this the cap was a figure the pool asserted and could never check, so raising a project's
cap left its existing container in service at the old allocation while the run's sizing, the
instance budget, the enforcement threshold, the exit-137 message and the Containers page all
read the new one - a project set to 6 GB running in a 2 GB sandbox, with nothing saying so.

Four details are load-bearing. **Both directions recycle**: a smaller container fails the run
it was handed, and a larger one keeps a managed account paying for memory the operator has
given back. **`NULL` is a mismatch** - an adopted container (`adoptUnpooledContainer` states
no allocation, because it genuinely has none) or one predating the column cannot be shown to
cover the cap. **Destroyed, not merely skipped**: a member the ladder refuses still counts
toward `getActiveContainers`'s `usedMemoryGb` until it is gone, so passing over it would
leave the replacement failing `fitsBudget` and queue the run behind a container nothing will
ever use. Every mismatched member comes back in one decision so a pool larger than
`MAX_ACQUIRE_ATTEMPTS` cannot outlast the retry loop, and a **busy** member is never recycled
- it is replaced the next time it comes up for acquisition, the first moment that costs no
run. **The chat repeats the check** in `reusableChatMember`, because its pin is resolved
above the ladder; otherwise it would be the one workload left in a container built for a cap
nobody set any more.

Everything that reads a container's size reads the recorded column rather than the setting.
`getActiveContainers` sums `memory_bytes` (falling back to the cap only where none was
recorded), so between a cap being lowered and its containers being recycled the budget still
charges what those containers actually hold - charging the new figure under-counts, which is
the direction that over-subscribes the host. `CONTAINER_LISTING_SQL` selects the same column,
so the Containers page reports what each container holds rather than what the setting says -
the old figure until the swap happens, which is the truth and is the point.

**An unrecorded allocation is learned from the container, never from the setting.** A member
with `memory_bytes IS NULL` reads as unknown-sized everywhere - a dash in the Containers
page's Memory column, and a recycle on the next acquire. That is correct while nothing knows
the answer, but the backend does: `ContainerInfo.HostConfig.MemoryBytes` reports the ceiling
the container was provisioned to cover, and `reconcilePoolMembers` writes it through
`recordPoolMemberMemoryIfUnknown` on the `inspectContainer` round trip it was already making
(≤50 members a pass, ≤1 inspect per member per 15s). Deriving the figure from the current cap
is the one thing that stays forbidden - it writes a confident wrong answer for exactly the
containers the column exists to catch - but reading it off the container is not a derivation.
The write only ever fills a gap (`memory_bytes IS NULL` is in the predicate): the recorded
figure is the guarantee that was *requested*, while a backend whose unit is coarser reports
the larger amount it rounded up to, so letting a reading replace a known value would claim a
container was built to a cap nobody set. A backend that cannot say leaves the member NULL,
and it keeps being recycled - the right answer for a container nothing can size.

**Capacity is a memory budget, and it reserves for the chat container up front.**
`max_container_memory_gb` bounds the total memory **every** container may hold at once, and
`taskContainerMemoryBudgetGb` takes one container's worth off it for the chat; what is left
is what *task run* containers may hold, summed from what each one actually asked for (`projects.memory_limit_gib`, else the
instance default). It replaced a container **count** (migration 050): a count bounds memory
only while every container is the same size, and the per-project override exists precisely
so they are not - one project raising its cap to 4 GB took one "slot" but twice the memory
of the 2 GB containers the host was sized for. There is deliberately no derived container
count anywhere, not even for display: how many fit depends on the mix of their sizes.

Chat containers are **metered, not exempt**: a chat turn's claim is an ordinary busy
member that counts in `usedMemoryGb`, burns the monthly hours allowance and bills like
any other uptime. What chat gets instead is a **lane**: task runs admit only up to
`budgetGb` (the configured total less one container's worth,
`taskContainerMemoryBudgetGb`) while the `'chat-turn'` workload admits against the full
`totalBudgetGb`. The gap is the floating chat lane - a queued task run is invisible and
harmless while a queued chat turn is a person watching a spinner, so however busy the
tasks are, one container's worth of budget is always reachable by chat and never by
them. Holding the lane back from task admission rather than excluding chat from the
count keeps task-run capacity a **stable** number (opening the chat never silently
shrinks the fleet mid-flight) and makes chat usage visible where every other usage is:
the Hours tab, the memory arithmetic, `usage_entries`.

**The lane is taken at the point of use, not baked into the default.** Subtracting a
container's worth inside `computeDefaultMaxContainerMemoryGb` holds a lane only for an
*automatic* budget, so an operator who sets the number by hand would get none at all. The
auto default therefore returns the whole usable total (floored at
`minTotalContainerMemoryGb`, two caps, so it can never compute a total that admits
nothing) and `getActiveContainers` derives the task ceiling from whatever the effective
total is, returning both figures (`budgetGb`, `totalBudgetGb`). The default flat budget
(`DEFAULT_MAX_CONTAINER_MEMORY_GB`, managed backends and unreadable hosts) is 12 GB: six
2 GB containers - up to five task runs, with the sixth container's worth floating as
the chat lane. The **hours** allowance is enforced in the acquire ladder for every
workload alike (`PoolHoursExhaustedError`, a `PoolCapacityError` subclass so
capacity-parking callers behave unmodified): every decision is refused when the month's
allowance is spent, reuse of a warm member included, matching the dispatch gate.

**Every chat turn takes its container through the same ladder a run does**, with
`acquireRunContainer(..., 'chat-turn')` - CEO and worker alike. The workload changes
admission only (the full total rather than the task ceiling); the hold is exactly a
task run's: claimed busy for one exec, released after. There is no pinned member and
no per-workload rung - `runChatTurn` claims, builds the host side, runs the turn, does
the post-reply upkeep (auto-title for an untitled CEO thread, then compaction) in the
still-held container, and gives everything back.

**One turn pipeline** (`runChatTurn`): the CEO's turns and a worker DM's share the
`TurnSession` shape, so `runTurn`, compaction, prompt composition, the credential lock,
the no-wake check (per acting member) and cost recording never ask which kind they
serve. What differs rides on `kind`: the CEO resolves the docs-embedded prompt with a
cross-project/cross-team JWT; a worker gets the chat-slim prompt and a 24h JWT with `cross_project/cross_team` false,
asserted at mint against team membership + `admin_status = 'enabled'`. Between turns
only the `chat_sessions` row survives (one non-terminal row per member, the singleton
index). The DM stream is one open web conversation per (member, project), created
lazily; compaction runs while the turn's container is still held, under the shared
member-memory lock; a DM has no auto-title (it is named by its agent). Worker prompts
resolve on the
**chat diet** (`ctx.chatSlim` in the template resolver): the slim
`CHAT_SHARED_INSTRUCTIONS` replaces the ~80 KB task-run block, the run manifest, the
repository block and the container-environment block are dropped, and Project
State/Team/Teammates stay; effort is the agent's configured default via `resolveEffort`
for every agent, the CEO included (seeded at max, like the Captain; no override forces it). Boundary events for a project DM fan to `chat:team:<teamUuid>`
(gated `canAccessTeam`, resolved through the manager's per-conversation scope map) instead
of `chat:global`, which stays HQ/CEO-only; deltas stream only on the per-conversation room
either way. That team copy is list-shaped - `content` sliced to
`CHAT_MESSAGE_PREVIEW_CHARS` - and carries `preview: true` to say so, because the same
`WsMessageType` then arrives in two payload shapes. A conversation view reads ids off a
`preview` frame and never its text: a room's first message creates the conversation, so it
is broadcast while the dock has joined the team room alone, and rows dedupe on first write
(completion overwrites), so a slice applied in that window would stick for the life of the
thread. `use-chat` refetches instead, and only when the row is absent.

**The DM route surface** lives under `/api/projects/:projectId/chat/*` behind
`requireProjectAccessMiddleware`, and every query still binds `project_id` AND `team_id` in
its WHERE - the params are resolved, never trusted. `GET .../chat/conversations` is the
roster-shaped DM list (one row per enabled agent, the conversation when one exists, a
140-char preview of the newest message, and the caller's unread bit); `GET/POST
.../chat/agents/:agentSlug/{conversation,messages}` mirror the CEO read/send shapes;
`POST .../chat/assets` stores uploads in that project's own library. The legacy
`/api/chat/*` routes are constrained to HQ conversations (`team_id = DEFAULT_TEAM_ID` on
every explicit-id resolution), so an HQ authorization can no longer reach a project DM
from the global surface. None of these routes have MCP twins. **Server-side unread** is
the `chat_conversation_reads` watermark: `POST /api/chat/conversations/:id/read` (global,
authorized against the conversation's own team, admin callers only) upserts
`last_read_message_id` only on real change and only to a message of that conversation;
unread = the conversation's denormalized `last_message_id` differs from the watermark and
the newest message is not the user's own - never a COUNT. **Suggested quick replies**
ride a structured trailer (`[[suggest: a | b]]`, `parseSuggestedReplies` in
`@hezo/shared`): parsed at message-complete, stripped from the stored body and the
external-channel delivery, validated (max 3, each <=80 chars, malformed = dropped whole)
and stored on `chat_messages.suggested_replies`, carried live on the complete event.
**Task<->chat breadcrumbs** (`services/chat-breadcrumbs.ts`): the MCP `create_task` /
`create_tasks` handlers stamp a task filed by a chat turn with the acting conversation
(resolved structurally - the streaming reply under the caller's session) and drop a
`task_created` receipt there; `triggerStatusAutomations` posts `task_completed` /
`task_blocked` receipts back to that conversation, so the REST close and the MCP
update_task path both emit them.

Routing it through the ladder is the whole point. Reading `projects.container_id` directly
names the most recently provisioned or resumed container - under a pool, possibly one mid-run
- so pinning that and executing turns on it puts two workloads on one memory cap, exactly the
shared-fate failure the pool exists to remove, reached from the one direction the pool was not
guarding. Resume has the mirror problem: compared against `ensureProjectContainerRunning`'s
answer, a healthy parked session reads as "the container was replaced" once task runs have
moved the project's named container.

**The backend is a setting, not launch configuration.** It used to be chosen once at
startup and fixed for the process; it is now switchable from Settings -> Containers, with
the CLI flag seeding only a fresh instance and the stored choice winning thereafter.
`SandboxBackendHolder` (`services/sandbox/holder.ts`) exists because of what that changes:
every consumer used to capture the concrete engine (`c.set('docker')`, the JobManager's
deps, the chat manager, the process sweeper), and a captured reference would keep driving
the backend the operator just left - a run provisioned there looks entirely normal. Startup
builds one `ContainerEngine` proxy and hands *that* out, so re-pointing the holder changes
what every call site talks to without any of them knowing. The delegation is an explicit
object rather than a `Proxy` so a method added to the interface is a build error rather than
a runtime `TypeError`.

`switchSandboxBackend` runs **preflight -> destroy -> swap**, and the order is the design.
Preflight first (opening the destination *is* the preflight, so there is one definition of
"usable") because a half-completed switch loses every container *and* lands on an
unreachable backend. Destroy before the swap because afterwards those ids belong to a
backend nothing will ever ask again - the pool, the orphan sweep and every lifecycle call go
through the *current* engine, so a survivor is unreachable by the very things that clean up,
and on a paid provider that is a bill with no surface in the product. Containers are
enumerated from the engine **by label** rather than from the database, so one the database
lost track of goes too. In-flight runs die with their containers through the normal
container-death path; the route reports the counts up front so the confirmation names them.
This is still not failover: the holder swaps *which* backend is current, never picks a
second because the first is down, and an unreachable stored backend still aborts startup.
The provider key lives in the secrets vault with `allowed_hosts` empty and substitution off
- it is Hezo's own control-plane credential and must never be reachable from a run.

**The budget derives from host memory only where the containers are the host's to feed.**
`ContainerEngine.containerHostMemory()` answers with the memory its containers are drawn
from, or `null` when they are not drawn from this machine at all; `DockerClient` returns the
host's RAM + swap and `DaytonaEngine` returns `null`, and the budget then falls back to
`DEFAULT_MAX_CONTAINER_MEMORY_GB` (6). Deriving a managed fleet from `os.totalmem()` sizes it
by the wrong computer, and wrongly in both directions - a 2 GB VPS computes a budget that fits
no container and never dispatches, a 128 GB workstation authorises 127 GB of the provider's
hardware. It is deliberately a **resource** on the seam rather than a provider name: the
capacity model needs exactly one fact ("is this RAM mine to spend"), and asking it that way
keeps every provider conditional on the adapter's side of the interface. `GET
/api/instance-settings` reports `host_total_ram_bytes`/`host_total_swap_bytes` as `null` on
such a backend, so the settings page renders what the budget was actually computed from
rather than an arithmetic that had no part in it.

The trade-off a budget accepts is that a large container waits for enough budget rather
than for any free slot, so smaller runs can overtake it. That is a delay and not
starvation, because `projectMemoryFitsBudget` refuses a per-container cap larger than the
whole budget where it is *set* - both on `PATCH /api/projects/:id` and on the instance
default - rather than letting such a run queue forever with nothing naming the cause.

The budget is total **virtual** memory: swap counts at full weight, which is deliberate for
the local backend. An agent container is idle between execs, so its cold pages really can
live on disk, and a host with swap configured genuinely fits more containers than its RAM
alone - the reference host below fits nothing but the reserves without its swap. (A managed
backend does no memory arithmetic at all; its cap is a spend guard.) This lowers the
computed default on small hosts: the documented 1.92 GiB + 6 GiB reference host goes from 4
to 2, and that drop is entirely the two reserves - the host itself, and the chat container
the old formula pretended did not exist - not a discount on its swap. Instances that have
explicitly set the value keep it; only the computed default moves.

### Orphans, teardown & backend switching

**The orphan sweep** (`sandbox/orphan-reaper.ts`, run every 10 minutes by `JobManager`)
destroys containers this instance created that Hezo no longer references anywhere. Boot
fails every in-flight run and never reattaches, so a crash, a hard kill or a lost provider
response strands containers with no owner - harmless on local Docker, but billed for as long
as nobody looks on a managed backend, which fails as a cost rather than as an error and so
needs a sweep rather than an alert. Every container Hezo creates carries a `hezo.instance`
label naming the instance, and the sweep queries on it: several Hezo instances can share one
provider account, so a broader query would destroy another instance's live sandboxes. The
pass is bounded and states what it deferred, since a silently-truncated sweep reads as
"everything was cleaned up" when it was not.

**That label's value outlives the database.** `getOrCreateInstanceId` keeps the id in
`<dataDir>/instance-id` and only falls back to `system_meta` for an instance that predates the
file (which it then adopts, rather than minting - minting there would orphan that instance's
live containers on its first boot after upgrading). It has to outlive the database because
`--reset` renames `pgdata` aside: a DB-resident id was minted afresh on the next boot, every
container the previous life created kept the *old* label, and the sweep - which queries the new
one - could never see them again. On Daytona they then held their disk against the account
quota indefinitely, and six of them is a 30 GB plan full, which surfaces as the *next* provision
being refused rather than as anything pointing at the leak.

**The sweep also runs once during `reconcileOnStartup`, destroying on the first sighting.**
Every other startup pass is DB-driven - it starts from a project row and looks outward - so a
container the database has forgotten is invisible to all of them, which is exactly what a reset
leaves. The second-sighting rule is skipped there because the window it guards (a container
created but not yet recorded) cannot be open before any run has started, and because keeping it
would defeat the sweep for this case entirely: the suspicion set is in memory, so an instance
restarting more often than the cron's cadence never reaches a second pass. It is gated on this
process holding the data dir's lock, which is embedded-only; an external-database deployment,
where two servers can share an instance id, keeps the conservative path.

**Anything that destroys scopes on `hezo.instance`.** The other two labels (`hezo.team`,
`hezo.project`, all three in `sandbox/labels.ts`) are descriptive: every container of every
instance carries them, so a query on either reaches across instances. Backend switching used to
tear down by the bare key `hezo.project`, and on Daytona a bare key has no server-side
equivalent - the adapter lists the whole account and filters client-side - so switching backends
destroyed another instance's live sandboxes.

The live set (`listReferencedContainerIds`) is the union of **both** representations of a
container - the project row and the pool member - across **every** pool state. A pooled
project owns several containers at once while `projects.container_id` names only the most
recently provisioned or resumed one, so a set built from projects alone reads a busy run's
container, an idle member a task has affinity with and a member pinned for unpushed
commits as unreferenced. `suspended` matters most: that is the state a container
the pool means to resume sits in, and destroying one loses its filesystem.

The sweep reads it through `containersInUse` (`job-manager.ts`), which adds the containers
live guided sign-ins hold (`subscriptionLoginService.heldContainerIds`). No table names a
sign-in container, and a sign-in can stay open across two sweeps, so without them the second
sighting destroys a container an operator is signing in through. Once the sign-in settles its
container drops out of the set, and one a crash stranded is collected like any other orphan.

**Project-wide teardown covers the whole pool too, for the same reason.**
`teardownContainer` (project deletion, archive) removes every `container_pool_members` row of
the project plus whatever `projects.container_id` names, not the named container alone: a
pooled project owns several at once, and removing one member of three leaves the rest running,
still reachable by the allocation ladder and still charged against the memory budget. The
member row is dropped even when the engine call fails or `--keep-old-containers` spares the
container itself, so a row can never point at a container the project no longer owns.

**Operator-driven removal is per container, not per project.** `destroyContainer` (the global
Containers page's Remove, `DELETE /api/containers/:containerId`) captures the container's log
onto its member row, removes it from the engine, drops the member row, clears
`projects.container_id` when it named that container, and fails the run it was serving - scoped
to that container, so a sibling run in another container of the same project is untouched.
Removing a **busy** container is allowed and is in fact the main reason to reach for it: the run
dies through the ordinary container-death path, exactly as it would have if the container had
crashed. There is no Rebuild and no per-container Start/Stop. Rebuild meant "replace this
project's containers", which stopped corresponding to anything once a project could hold
several - the operator was looking at one container and the button acted on all of them - and
the pool provisions a replacement on the next run that needs one, which is the path every other
container already takes.

**A container joins the pool as `creating` the moment the engine returns an id**, not once
provisioning finishes - the same instant its provisioning log stream opens, and before
`startContainer`. Both facts about a container that the global Containers page reads (the
member row and `projects.container_id`) used to be written at the *end*, so for the whole
expensive stretch - starting, the MTU pin, the CA, the MCP installs - a real
container existed, was streaming its log to a room keyed on its own id, and was listed
nowhere: on a fresh instance the operator saw "Starting the HQ container..." beside an empty
list, with no row to reach the log from. `creating` is safe to write early because
`loadPoolMembers` drops every state outside the ladder, so a half-built container can never
be handed to a run; the `idle` upsert at the end of provisioning is what makes it allocatable.
A provision that fails *after* the container exists leaves the member as `error` with the
reason on it (`setPoolMemberState` + `setPoolMemberOutcome`), so it lists as Failed and Remove
is the fix - rather than a container left running on the engine that nothing references and
nobody can see.

**Before that id exists there is still a row**, a third arm of the listing's union keyed on
`provisioningContainerKey(projectId)` = `provisioning:<uuid>` (`@hezo/shared`). Registering the
member early closed the *back* half of the blank window; the front half - workspace prep, image
resolution, and on a managed backend the sandbox build, which is the longest part of a cold
start - has no engine id to key on at all, so the page "View container" sends the operator to
was still empty exactly when they went looking. The placeholder is suppressed the moment a real
`creating` member appears, so one provision is never two rows. It is deliberately **not** an
engine id: `isProvisioningPlaceholder` is how both sides tell them apart, so
`DELETE /api/containers/:id` refuses it with `CONTAINER_PROVISIONING` (409) - checked on the id
alone, ahead of the lookup, since the answer does not depend on the provision still being in
that window - and the detail page renders neither the id nor Remove.

**A dropped output stream resumes rather than killing the run.** A run's entire stdout
arrives over one long-lived connection - a `follow=true` log stream on Daytona, a hijacked
attach socket on Docker - held open for the whole command, so it sits idle whenever the agent
is thinking or waiting on a tool call, and both ends sever it: a gateway in front of the
provider reaps idle connections, and Bun's own `fetch` enforces a ~5 minute idle timeout that
per-request options cannot disable (`.dev/bun-issues.md`). **The wait for response headers is
idle time too** - measured, Daytona withholds them until the command's first byte of output,
so a CLI slow to start burns the budget before a single byte exists - which is why the `fetch`
sits inside the retry rather than in front of it. Daytona's adapter reopens the stream and discards the bytes it already
delivered, counted at line granularity so the skip can never cut a multi-byte character. That
client-side skip is the only exact resume available: measured against the live API, the logs
endpoint accepts `?offset`, `?from`, `?since`, `?tail` and a `Range:` header and **silently
ignores every one**, and a reopened follow stream replays from the first byte - so a naive
reconnect would double-count token usage and re-emit the final assistant message. Bounded,
because each reconnect re-sends the whole log. When the reconnects are exhausted, or the log
turns out to have been truncated under us, it raises `ExecStreamLostError` - which
`agent-runner` routes into the same bounded retry the orphan detector uses
(`retryOrEscalateLostRun`), because the infrastructure losing a run is not the agent failing
it.

A container is destroyed only on its **second consecutive sighting**. Provisioning still has a
window where a container exists on the engine and is recorded nowhere yet - `createContainer`
has returned an id and the member INSERT has not committed - and one caught there is
indistinguishable from an orphan. Registering at create narrows that window from the whole of
setup to a single statement, but does not close it: no ordering of the two reads can, and no
engine exposes a creation time to age it out with, so the sweep carries its suspicions to the
next tick instead: whatever was mid-provision has since been recorded, while a real orphan is
still there. The cost is one extra billing period, against the alternative of destroying a
container that is running someone's work; the number held back for confirmation is logged so
the delay is visible.

Work reaches an agent through the **wakeup → job-manager → agent-runner** pipeline.

### Wakeups & dispatch

**Wakeups.** Every trigger is an `agent_wakeup_requests` row. Sources: `heartbeat`
(scheduled fallback tick), `timer` (recovery: orphan detector, retry), `assignment`,
`mention`, `reply`, `comment` (a system-posted comment wake; user comments wake agents
only by actively `@`-mentioning them, never implicitly, except the two `comment` wakes below),
`credential_provided` (a human supplied a requested credential), `on_demand`, `automation`.

**A person's reply to a Coach review note goes to the work.** A Coach review note is a text
comment the HQ Coach wrote on a task it is not assigned to (`coachReviewNoteSql`,
`lib/coach-review.ts`, the one definition). It is about how the task is going, so a reply to it
from a person (a user or an API key, no authoring run) wakes the task's assigned agent, or the
team's Captain when no agent is assigned, as a `comment` wakeup carrying `coach_note_id`; the
run's handoff quotes the reply and the note it answers. The Coach is woken only by an `@coach`
in the reply. An agent's reply to the note keeps the ordinary `reply` wake to the Coach, and the
team's `wake_mentioner_on_reply` switch does not apply to this path. The comment read routes and
`list_comments`/`get_comment` return `coach_review` on each row, the dashboard draws those rows
apart, and the run prompt's thread block labels them `Coach review`. The other implicit `comment`
wake is `resumeHeldTaskOnAdminReply`, below.
Event-based triggers wake agents immediately; scheduled heartbeats are the idle-agent
fallback. A scheduled heartbeat that fires but finds no actionable task is a no-op that
still **advances `last_heartbeat_at`** (the same field a completed run stamps), so the
scheduler throttles the next tick a full interval out instead of re-selecting the agent
every cron tick — a `NULL` `last_heartbeat_at` is perpetually "due". Duplicate wakeups for
the same agent dedupe via `idempotency_key` and **coalesce** (`coalesced_count`), merging
context instead of spawning redundant runs. The agents API derives (does not store) each
agent's `next_heartbeat_at` as `last_heartbeat_at + max(heartbeat_interval_min, floor)` —
null when the agent is off the schedule (disabled or budget-paused) — sharing the floor
constant with the scheduler (`services/heartbeat-schedule.ts`) so the web UI's live
countdown matches the enforced cadence. Alongside it the API derives `has_actionable_work`
(mirrors the scheduler's task selection: a non-terminal, unblocked assigned task); when
false the next heartbeat would no-op, so the UI shows a dash rather than a countdown.

**The no-work backoff, and why the cadence needs one.** The configured interval is honoured
by exactly two code paths - `processScheduledHeartbeats` and `chainNextTaskWakeup`. Every
other source dispatches on arrival, which is correct for a mention and wrong for a system
event: a daily agent could be re-run every few minutes by `automation` wakeups while the UI
counted down 23 hours to its next heartbeat. `report_no_work` made that visible - the
verdict was recorded on the run row and never read again, so each system wakeup bought a
container, a model call and a bill to re-derive "nothing to do".

`noWorkCooldownActive` (`services/no-work-backoff.ts`) applies that verdict at dispatch. It
sits in `activateAgent` **after task resolution** - the one point every source passes through
holding a concrete task, so a new source cannot forget it. It suppresses when all three hold:
the agent's most recent *finished* run on this task ended `reported_no_work`; that run
finished within `max(heartbeat_interval_min, floor)` (so the backoff expires exactly when a
scheduled heartbeat would have come round anyway); and no `task_comments` row has landed
since, excluding ones that run authored. Comments are the signal rather than `tasks.updated_at`
because every mutation that could give the agent work - status, assignee, title, unblock -
writes one through `task-events.ts`, whereas `updated_at` is bumped by the run's own
in-progress flip and would report "changed" on the quietest run. **Answering a choice card
writes no row** - it sets `chosen_option` on the card already there - so `chosen_at`
(stamped by a trigger, migration 074) is read alongside `created_at`; without it the one
event that most conclusively ends a wait was the one event neither suppression could see.
**Which wakeups are exempt** is decided once per dispatch by `dispatchSuppressionExempt` and
passed to every predicate. An operator override (`payload.triggered_by`, stamped by Run now and
Retry on whatever source the row has) is exempt, and so are `on_demand`, `credential_provided`,
`asset_deletion_resolved` and `approval_resolved`: each is a person asking for something the
last pass could not have served. A conversational wakeup (`mention`, `comment`, `reply`) is
exempt only when no agent run raised it (`created_by_run_id IS NULL`) or when a person has
spoken on the task since this agent last ran there (an `author_user_id` comment, or a
`chosen_at`). A coalesce keeps the first agent's attribution through later triggers, so an
attributed row may still carry a person's words and the thread settles it. Before this rule an
agent's mention skipped every hold, which is how two agents kept one task going for a day
under a retrospective hold. The exemption has two halves (`SuppressionExemption`): `byPerson`,
above, skips the soft holds; `byAdmin` skips the two hard stops (the handoff limit and the task
token ceiling) and holds only for the admin's own input - their Run now or Retry
(`adminTriggeredSql`: a null actor member, meaning a superuser or an API key, or a team admin's
membership), or a comment or card answer by the admin since this agent last ran. A teammate who
is not an admin answers the soft holds, never the hard stops, because the notice asked the admin. A suppressed wakeup is marked `completed` with
`last_skipped_reason = no_work_cooldown` - answered, not re-queued to ask again, and not left
dangling in `claimed`. The skip is logged at `warn` for every source but `heartbeat` and
`timer`: on those two it is the backoff working, on anything else it means something asked
for this agent and got nothing, and the row leaves the queued list as it goes.

**The parked-on-admin suppression.** `noWorkCooldownActive` covers only the case where the
agent *said* it had nothing to do. The commoner one is an agent that asked a human something
and stopped - which the stop judge explicitly allows and `SHARED_INSTRUCTIONS` tells the agent
not to re-engage, but which nothing stopped the *scheduler* dispatching onto. An unanswered
`@admin` question therefore bought a full run every heartbeat until it was answered or the
task closed. `parkedOnAdminAsk` (same module) applies the second verdict at the same point,
suppressing when both hold: an ask still stands on the thread - a comment that raised an
`admin_mentions` row, or an unanswered choice card (`chosen_option IS NULL`), spelled through
`outstandingAdminAskExistsSql` in `lib/task-sort.ts` so migration 059's partial index still
applies - and nobody but this agent has commented since, `chosen_at` counting as the admin
speaking whoever authored the card. The agent's own later comments are excluded: chasing its
own question is not an answer to it. Unlike the no-work backoff it is
**unbounded in time**, because a question addressed to a person goes stale only when they
answer; a person's answer is an exempt wakeup whatever form it takes, a teammate's comment
lifts the park by itself, and `on_demand` ("Run now") is the operator's override. Over-suppression is accepted: any `@admin` in a comment
parks the task, including one inside a routine status update. It is marked `completed` with
`last_skipped_reason = parked_on_admin`. Kept a sibling predicate rather than folded into the
same query because migration 061's frozen comment names `noWorkCooldownActive` and that file,
so neither can be renamed to cover both.

**The attempts-exhausted suppression.** The third applied after task resolution.
`attemptsExhaustedOnTask` (`services/no-work-backoff.ts`) counts this agent's unproductive
endings on this task - `failed`, `timed_out`, and `cancelled` with `handed_back`/`abandoned` -
inside a rolling 24 hours, and stops dispatch at six. **Only a `succeeded` run resets the
count**, and that is the whole point: counting *consecutive* timeouts was the original shape,
and a `cancelled` give-up (a capacity park, a credential wait, a provider refusal) broke the
streak and handed the task a fresh allowance, so a task alternating between the two never hit
any cap. One task ran 31 times in 17 hours that way, nine of them burning a full hour of
provider allowance before the wall clock killed them.

It lives here, beside the other two, rather than in `queueTimeoutContinuation`, because that
continuation is one wakeup source out of ten - the same task is also woken by `heartbeat`,
`assignment` and `automation`, none of which passed through it. The continuation now calls the
same predicate, so there is one count rather than two that can disagree. A run a *person*
terminated is deliberately excluded, so pressing Terminate twice cannot park their own task.
Marked `completed` with `last_skipped_reason = attempts_exhausted`, and unlike its siblings it
is never logged quietly: parking a task is a standing state, not a backoff that lifts on a
clock, so it also files an Inbox notice through `fileExhaustedAttemptsApproval`, which clears
itself on the next successful run.

**The retrospective hold.** The fourth applied after task resolution, and the one that gives a
retrospective finding teeth. A finding is an `@admin` the Coach wrote, and `parkedOnAdminAsk` reads
only the *assignee's* own ask - so without this a finding would raise an Inbox row, suppress
nothing, and watch the loop it named run for another week. `retrospectiveHoldActive`
(`services/no-work-backoff.ts`) holds while a comment authored by a `retrospective` run stands on
the task with no `author_user_id` comment after it. The author's run kind is the whole condition:
no label, no column, nothing another path must remember to set. Like the attempts bound it is never
logged quietly - parking a task is a standing state - and an exempt wakeup gets through, so a
person's mention or reply, or "Run now", always does. A teammate's mention does not. Marked with
`last_skipped_reason = retrospective_hold`.

**The handoff limit.** The fifth applied after task resolution, and the one that bounds a loop of
*successful* runs, which every other bound misses because each keys on a failure signal.
`loadTaskSpend` + `handoffHold` (`services/no-work-backoff.ts`) read the task's newest runs through
`idx_runs_task_started` and counts, by distinct wakeup, the consecutive ones whose wakeup is
conversational, has `created_by_run_id` set and carries no admin `triggered_by`. A handed-back
run is skipped; the count restarts at a run anything else started and whenever the admin speaks
(`adminSpokeAtSql`). At `HANDOFF_ROUND_LIMIT` (8) the task is held for every agent and every
source the admin has not answered until the admin speaks, since `parkedOnAdminAsk` lifts on the
other agent's reply and a teammate who is not an admin was not the one asked. A held dispatch
posts a `handoff_limit` system comment through `postAdminNotice` with `unlessPostedSince` (the
newest round's start), naming the agents, the rounds and their tokens: the check and the insert
run under a transaction lock on the task and kind, and the comment and its inbox rows commit
together, so concurrent dispatches post one notice and a notice never stands without its inbox
row. Notices go on the task's team, not the agent's (the CEO and the Coach wake in HQ). Never
logged quietly. Marked with `last_skipped_reason = handoff_rounds_exhausted`.

**Who the admin is, and who acted.** `isAdminUserSql` (`lib/admin-sql.ts`) is the one
definition: a superuser, or a member of the team whose role is admin. `fireAdminMention` sends
to exactly those users, and the holds' speaker predicates (`no-work-backoff.ts`) count a comment
by one of them or by an API key (admin-equivalent), and a card whose `chosen_by_user_id` is one.
A card answered before this release carries `chosen_at` and no answerer, and the release that
wrote it counted every such answer as a person's word, so anything before the
`choice_attribution_from` instant migration 081 records still reads that way - otherwise an
upgrade would re-hold a task its admin had already released. The same holds for an operator
stamp of the old `{member_id, name}` shape, which only a wakeup queued across the upgrade can
carry. An admin's word - a comment, or a card they answer - also wakes the held task's assignee
(`resumeHeldTaskOnAdminReply`), because a reply to a system notice addresses nobody.
Every path that settles a card or an approval records who did: the card-answering routes stamp
`chosen_by_user_id`, `resolveApproval` stamps `approvals.resolved_by_user_id`/`_api_key_id`, and
the wakeup it raises carries `decided_by`; operator controls stamp `triggered_by.user_id` or
`api_key_id` (`actingPersonFromAuth`). An agent or the system acting leaves them null, so an
approval an agent resolved, or a card the system settled, lifts no hold that waits on a person.
`dispatchSuppressionExempt` judges an override by `triggered_by`, a decision by `decided_by`,
and a conversational wakeup, or a decision row an agent's mention was folded into, by whether
a person (the admin, for the hard stops) spoke since the agent's last run that was not handed
back. The Coach's review of a finished task (`COACH_REVIEW_TRIGGER`) skips every hold.

**The admin's reply resumes a held task.** A reply to a system notice addresses nobody, so
`fireCommentWakeups` checks a comment by the admin (or an API key) against the task's hold
notices (`ADMIN_HOLD_NOTICE_KINDS`): when one is newer than the admin's previous reply, the
assignee is woken with the reply as a conversational wakeup no agent raised, which that reply
exempts from both hard stops.

**A heartbeat passes over a held task.** Heartbeat selection considers up to
`HEARTBEAT_TASK_CANDIDATES` (3) of the agent's tasks in priority order and runs the first that
is not held, posting each held one's notice on the way, so one held task does not stall the
agent's other work. A wakeup naming a task still sees only that task. `activateAgent` returns
the hold it met, so `dispatchWakeupNow` reports a Run now that a hold refused as `held` rather
than as a run.

**The provider-refusal hold.** The last suppression, and the only one applied *before*
the claim rather than after task resolution. A handback after a provider refusal writes
`not_before` on the wakeup (`settleWakeupForRun`), and the scan excludes the row through
`WAKEUP_HOLD_ELAPSED_SQL` (`services/wakeup.ts`) until that time passes; the claim clears it.
Capacity, overload and rate limits hold for `PROVIDER_CAPACITY_COOLDOWN_MIN` (5); a spent
usage allowance holds until the credential's own hold lapses (see **The usage hold** below).
It is in the SQL rather than as a `continue` in the dispatch loop because that scan takes
the ten **oldest** queued wakeups: a held row is by then an old row, so filtering after the
fact would let a handful of them fill the window every tick and starve newer work for as
long as the outage lasted. Nothing is written per tick: the row is simply not selected, no
unchanged row is rewritten, and the wakeup stays `queued` with its reason set so the task
keeps its queued badge throughout. A handback with no clock of its own writes `not_before =
NULL`, so capacity work never inherits an earlier usage hold. Unlike the three above it has
**no exempt sources** - a human's mention or reply cannot change the provider's clock, so
dispatching for one would be refused again. `dispatchWakeupNow` selects by id and does not
apply it, which is the operator's override; when such a Run now meets a busy task,
`markWakeupSkipped` keeps the row's `provider_usage_limit` reason so it stays in the paced
release. The scheduled heartbeat claims the wakeup it created by id, and leaves alone a queued
row it coalesced onto that is still waiting out its hold.

**The container-start fan-out.** `provisionContainer` ends by nudging the project's agents
(`wakeAgentsWithPendingWork`) so work queued while the container was still coming up starts
without waiting for a heartbeat. That is right for a provision
nobody is waiting on - startup self-heal, project creation - and wrong for one the run path
asked for: `acquireRunContainer`'s pool ladder provisions on its `create` rung, so a run is
already starting and will do the work, and waking bills a second run that on a cold pool
provisions again and wakes again, sustaining itself at container-start cadence whatever the
agent's heartbeat says. The policy is therefore the caller's to state (`ProvisionWakePolicy`),
since only the caller knows whether a run is in flight.

Two things keep the fan-out honest wherever it does fire. It **names the task** on each wakeup:
a task-less payload slips past every dedup guard in the dispatch path - `shouldDeferWakeupForBlockers`
returns early without one, `processWakeups`' busy/capacity pre-checks are all inside
`if (wakeupTaskId)`, and `chainNextTaskWakeup` reads `payload->>'task_id'` - so it queued a run per
container start regardless of what was already in flight. And it **skips agents already covered**
by a queued or claimed wakeup for that task, rather than leaning on `createWakeup`'s coalescing,
which merges payloads and would overwrite a more specific sibling's `reason` (the container-recovery
wakeup queued moments earlier in the same provision is exactly that case). The payload carries
`reason`, not `trigger`: `trigger` marks a wakeup with its own dispatch path, and `createWakeup`
refuses to coalesce onto one, so the marker both blocked coalescing and left the run list showing a
bare "Automation" for a wakeup that can now name itself.

**Dispatch.** `JobManager` runs a ~1 Hz cron that also does container sync, container
health, and orphan recovery. Container sync separates its two costs: liveness
(`inspectContainer`) runs every pass, while the working-set **memory sample**
(`containerStats`, the expensive call, and issued with `one-shot=true` so the daemon
answers from its current sample instead of waiting for the next collector tick) runs on a
~15s per-project interval — a container's memory does not move meaningfully inside a
second, and the serial per-project fan-out shared a socket with the live exec streams.
Projects are swept with bounded concurrency, and the status write is conditional
(`IS DISTINCT FROM`), so an unchanged project costs no row rewrite. `guarded()` still
drops a tick whose predecessor is in flight, but now **says so** (rate-limited): a
silently-skipped tick is stale state with no signal. Per project-concurrency-limited, it:
loads queued wakeups →
runs the **pre-run budget gate** (`activateAgent`; over-budget skips the run with no
`heartbeat_runs` row and pauses the agent) → claims the wakeup → invokes the runner →
absorbs sibling queued wakeups for the same task → marks the run terminal → reconciles
task blockers (waking dependents when the last blocker clears) → fires task automations.
Instance agents (CEO/Coach) select work across *all* teams here.

### Run-state recovery: stranded, parked, handed back

**Stranded-run recovery.** A `heartbeat_runs` row is inserted `queued` and only flips to
`running` (stamping `started_at`) once a credential is resolved and the credential lock
held, so both states can strand — and while either persists the run counts as *active*,
which blocks reassignment on its task by anyone other than the run's own agent or the agent
being assigned to (`lib/reassign-guard.ts`), and reads as live agent activity in the UI. Those
two exemptions are why the guard is not the one-run-per-task check: keying it on the task
alone made it a deadlock, because an agent JWT only authenticates while its own run row is
`running`, so a calling agent's own run always matched and no agent could ever hand off the
task it was running. Run concurrency stays in `isTaskBusyInDb`. The ~30 s
orphan pass (`services/orphan-detector.ts`) therefore reaps both, each aged against the only
clock it has: a `running` row against `started_at` (30 s safety window), a `queued` row
against `created_at` (the 120 s grace window, which spans the whole not-yet-started phase).
Both arms are guarded by the in-process live-run registry — the run id is registered the
moment the row is inserted, so a run whose host-side driver still owns it (waiting on the
credential lock or on container capacity, say) is skipped and only a row whose driver has
vanished is failed. Both of those waits are bounded and finalize themselves, so a driver
that still owns a row is one that will settle it. The two
kinds are distinguished by their recorded `error` (`Never started: …` vs
`Orphaned: nothing was driving this run any more …`) and, for the never-started arm, by
`heartbeat_runs.cancel_reason`. That column is the structural half: `cancelled` covers both
somebody choosing to stop a run (`operator_terminated`, `work_withdrawn`) and the instance
giving up on one (`handed_back`, `abandoned`), and only `abandoned` leaves work owed with
nothing carrying it. Behaviour hangs off `RUN_CANCEL_BEHAVIOUR` (`@hezo/shared`) rather than
a status test at each reader, so the Retry button appears on exactly that one case. Deriving
it from the `error` prose was the alternative, and `requeueContainerKilledRuns` already does
that (`WHERE error = 'container_error'`) - a control signal built on a sentence, in an area
whose sentences get reworded.

**The two arms no longer share an escalation ladder.** A never-started run spent no strike,
so gating it on the process-loss budget was a defect: `retryOrEscalateLostRun` reads
`process_loss_retry_count` for its ceiling, `createHeartbeatRun` inherits that count down an
orphan-retry lineage, and the never-started arm never incremented it - an inherited 2 turned
every later never-start into a permanent dead end that filed one approval (guarded
`NOT EXISTS` per member) and queued nothing again. `handBackNeverStartedWork` is its own
bounded ladder: hand the original wakeup back (free, unbounded, the dispatcher owns the
work), else mint one replacement naming the task, else abandon. The replacement carries the
**original wakeup's `source`**, because `timer` is in `GATED_WAKEUP_SOURCES` and is not
exempt from the no-work backoff while `mention` is neither - the old fallback silently
downgraded a teammate's direct ask into a wakeup the dependency gate could park
indefinitely.

**The second rung's bound only exists because two halves travel together**: it increments
`process_loss_retry_count` *and* names its lineage under `previous_failure.run_id`, the one
key `RUN_LINEAGE_SOURCES` gives `inheritsLossBudget`. Spending the strike while naming
`previous_run_id`, which does not inherit, hands every replacement a count of zero from
`createHeartbeatRun`, lands the increment on a terminal row nothing reads again, and leaves
the ceiling unreachable through its own lineage however many times the chain laps. A test
that hand-sets the counter cannot see that; `the never-started chain actually climbs, lap by
lap` drives real laps and asserts the count reaching the ceiling. The first rung stays
unbounded by design - the wakeup is intact and the dispatcher owns it - which is what `main`
did too. Neither verdict claims a process check - there is none to make, since a run's work
happens inside a container and liveness is the in-process registry alone. The reap `UPDATE` is
guarded on a non-terminal status, so a row that settled between the scan and the write keeps
the cause its own writer recorded rather than being overwritten with the generic one.

**The reap writes twice, and the order is the point.** The first write claims the row and
records the **verdict** alone - what was observed, true whatever happens next. The work is
then settled, and a second write appends the **outcome** and `cancel_reason` before the
broadcast fires, so an open run page receives the final text. Composing both at once is what
let a row assert "so it was returned to the queue" for a handback that had not been
attempted yet and could still fail, which made a stranded ask indistinguishable from a
served one. The sentences live in two `Record` tables in `orphan-detector.ts`, so a new
outcome is a compile error until someone writes its copy. `abandoned` is additionally the
only outcome that posts to the thread (`recordRunAbandoned`), because it is the only one a
reader has to act on.
`healStaleRunState` is the inverse pass and deliberately counts `queued` as active, so it
repairs the *surroundings* (execution locks, agent `runtime_status`, claimed wakeups) but
never the run row itself.

**Capacity park.** The `queued` states that are *not* stranded are the waits a run sits in on
purpose: container capacity, and — when a credential opts into serialising (dormant today) —
the provider credential. When the pool
ladder can only queue (`PoolCapacityError`), `runAgent`
does not return: it stamps `queued_reason` — `CAPACITY_PARK_QUEUED_REASON`
(`services/run-concurrency.ts`) for the memory wait, `QueuedRunReason.HoursSpent` where the
verdict says the hours allowance is what is spent — and re-tries the ladder on a short poll, up to a ceiling of
its own that is deliberately shorter than the agent's `run_timeout_min` — running to that
deadline would finalize the run `timed_out`, trading one errored row for another. Waiting
*inside* `runAgent` is the whole mechanism: the run id is only in the live-run registry
while that call is in flight, so the orphan pass leaves the row alone for exactly as long as
a driver owns it, and the run resumes on the same row rather than being replaced by a second
one. Returning instead left the row unowned — blocking the retry of its own wakeup through
`isTaskBusyInDb`, then being reaped 120 s later as a run that never started, and counting
toward the lost-run escalation. Past the ceiling the row is finalized `Cancelled` (never
`Failed` — a full instance is not the agent failing) and the wakeup is re-queued. Two
consequences elsewhere: the idle-stop scan's ready set excludes a parked run
(`READY_WORK_SQL`), since it holds no container and is waiting on the very reclaim that
scan feeds; and the run reads honestly while parked, the run comment and run detail page
both rendering "Queued - waiting for container capacity" from `queued_reason`.

**The two waits are stamped apart, and the exclusion covers both.** Memory clears when a
neighbour hands a container back; hours clear when the window turns or the allowance grows.
Sharing one reason told an operator whose allowance was spent to wait for a container while
every container sat idle. `PARKED_HOLDING_NOTHING` (`@hezo/shared`) is the set that holds no
container, `READY_WORK_SQL` builds its predicate from that set rather than naming a
member — with an explicit `IS NULL` arm, since `<> ALL` yields NULL for an ordinary queued
run and would drop it out of the ready set — and the web's reason table gains a row per
member, so a reason added upstream is a compile error until somebody writes its explanation.
Where the explanation ends in advice to change a limit, an instance carrying a `policy`
gets a variant ending somewhere its reader can actually go; the branch is on *having* a
policy, never on whose.

**Provider refusal.** The fourth handback cause, and the only one that *did* start the CLI.
When a runtime's stream reports a `Transient` failure - the model at capacity, a rate limit,
a spent subscription allowance - the run is handed back through `finalizeRequeue` rather than
finalized `Failed`, carrying `provider_at_capacity` or `provider_usage_limit` and the
`not_before` the dispatch hold above reads. The classification reads phrasing and is the
*least* trusted of six conditions; the other five are structural, and together they mean a
false positive cannot discard work. Chiefly the token gate: the run must have spent nothing
(`in + out === 0`, read through the same expression the row write uses so the two cannot
drift), written nothing (`produced_output`, `reported_no_work`), hold no unpushed commits -
those exist in exactly one container, which the handback is about to release - and have died
to no signal. A run that burned 50k tokens before a mid-stream 503 fails normally and keeps
its usage. The same preconditions are what stop an agent's *own* HTTP tool call returning 503
from triggering this, since a runtime's error arm renders those too.

A capacity or rate-limit refusal has no lap ceiling - it clears on the provider's clock, not
on an attempt count - so the bound is on how long the work has been owed instead, measured from the wakeup's
`created_at`, which a handback does not reset. Past `PROVIDER_REFUSAL_GIVEUP_MIN` (120)
`runAgent` stops absorbing: the run falls through to its ordinary terminal failure, so the
Errored view and the failure ping both fire, and `fileProviderRefusalApproval` files the same
shape of Inbox record the two lost-run give-up paths use, sharing their one-per-stuck-agent
dedupe and differing only in the message - "failed 3 consecutive times" would send the reader
after the agent when the fault is upstream. The web renders every such `agent_error` record
as a notice, not a proposal, and the card *is* the control: clicking it resolves the row
through the ordinary resolve route and navigates to `#comment-<run entry>` on the task, never
Approve/Deny, since neither had any side effect for this payload and both read as a decision
the reader was not being asked to make. The approvals route supplies both halves of that
destination - `payload_task_project_slug` off the task's own project (a route param resolves
against `projects.slug`, and `team_slug` is a different string that resolves against nothing)
and `payload_run_comment_public_id` off the `run` comment carrying `payload.run_id`. A notice
whose run left no task, and so has nothing to open, keeps the Dismiss button instead - it is
the only shape that still carries one. The record's other half
is `clearAgentErrorApprovalsOnRecovery`, called from `runAgent` on every succeeded run: it
resolves the member's pending `agent_error` rows through `resolveApproval` and the approvals
broadcast, exactly as a human Dismiss does, so a recovered agent does not leave a stale notice
behind. It spends only a SELECT when nothing is pending. A synthetic on-demand wakeup is created at
dispatch, so the ceiling never bites a manual run: that hands back once and lets the operator
see it queued.

**The usage hold.** A spent subscription allowance belongs to the credential, so it is held
there: `ai_provider_configs.usage_limited_until`. Holding only the wakeup let every agent and
task on a shared subscription discover the same limit on its own, each claiming a container
and syncing repos to be refused, on a fixed cooldown that ignored the reset time the provider
states - one Codex outage produced over 1,200 refused runs in three and a half days, and the
two-hour give-up turned each lap into a failure followed by a fresh wakeup. Now:

- **The refusal records the hold.** `providerRefusalHandback` calls
  `holdCredentialForUsageLimit` with the verdict's `retryAt`, which a runtime's own parser or
  the matched family can fill (`parseCodexRetryAt` reads Codex's "try again at" suffix; the
  agent image sets no zone, so Codex prints UTC, and the minute is rounded up because Codex
  drops seconds). **A key's daily spending limit is a spent allowance too**: its row in
  `RUNTIME_ERROR_FAMILIES` comes ahead of `credit`, whose `402` and wording it would otherwise
  match, and `dailyLimitResetAt` fills `retryAt` with the reset the refusal states, or the next
  00:00 UTC for the refusal sent while some of the limit is left, which states none. A limit
  that never resets ("total limit") stays a `credit` refusal.
  With no stated time the hold is `USAGE_HOLD_UNSTATED_MIN` (30); every hold is floored at
  `USAGE_HOLD_FLOOR_MIN` (5) so a stated time already past cannot release the queue at
  dispatch rate. The refusal that starts a hold files one `fileProviderUsageLimitNotice`, and
  a usage refusal never reaches the two-hour give-up. Every usage-limit verdict holds, through
  `holdForUsageLimit` in `runAgent`: a refusal with zero tokens is handed back, and one after
  the run spent tokens or wrote something fails on its merits but holds the credential all the
  same, so the runs already queued behind it meet the hold rather than each being refused.
- **Runs check it before the run row exists.** `runAgent` resolves its credential
  (`resolveRunCredential`, shared with chat) before `createHeartbeatRun`, and `usageHoldWait`
  hands a held run back with no row, container or provider call. Judged on the database
  clock, the same one the wakeup scan reads, so server clock drift cannot release a wakeup
  the hold then sends back. A lapsed hold lets one run through as a probe: it moves the hold
  forward by `USAGE_HOLD_PROBE_MIN` (10) in the same statement, so the others wait behind it.
- **A waiter on a serialized credential rechecks after the lock.** A hold written while it
  waited - by the holder it queued behind being refused - hands it back before a container
  is claimed. Compared against the hold read before the wait, so the probe's own window does
  not hold the probe.
- **A turn lifts it.** A run that started under a hold (the probe, or one a person asked
  for) and got a turn, and was not itself refused for usage, calls `liftUsageHold`, which clears the column and releases the
  wakeups held on that credential through `releaseUsageHeldWakeups`. The handback records the
  credential (`agent_wakeup_requests.held_config_id`, migration 081, cleared on claim), so a
  wakeup held on another credential stays held. The release is paced: oldest first,
  `USAGE_HOLD_RELEASE_SPACING_SEC` (30) apart, so if the allowance is not really back the
  first refusal renews the hold and the wakeups still waiting meet it before claiming a
  container. A wakeup handed back before 081 has no credential and is released by any lift.
  Replacing the credential through the PATCH route clears the hold in
  `updateAiProviderConfig` and releases the same way. The spacing slows the restart; the
  allowance pace below bounds what follows it.
- **A person bypasses it.** A run whose wakeup payload carries `triggered_by` (Run now,
  Retry) or that has no wakeup (a manual run) skips both checks; its outcome lifts or renews
  the hold.

**The allowance pace.** A hold answers "is the allowance spent?"; nothing about a run, a task
or an agent bounds how fast an instance spends a refilled one, and a week's Codex allowance
went in fifteen hours (`.dev/codex-allowance-burn-2026-09-24.md`). The pace bounds it per
credential, in the provider's own unit:

- **The provider's figure, not Hezo's tokens.** Codex writes the percent used, the window's
  length and its reset on every `token_count` event (`rate_limits`), and the rollout parser
  keeps the newest report of the longest window. Claude Code states its windows on its stream
  as a `rate_limit_event` (`rate_limit_info.unifiedWindows.seven_day`, a fraction used and a
  unix-seconds reset, an internal shape of the CLI's read defensively). Either way the report
  rides on `AgentRunUsage.allowance`, and the runner stores each change on the credential
  through `recordCredentialAllowance` (`allowance_*` columns, migration 082) from the stream,
  the 60 s usage poll and the end-of-run recovery. Tokens could not
  do this: the allowance's price per token moves with the model, and its size has moved week to
  week.
- **The line.** `allowancePace` (`@hezo/shared`) allows `share x (days elapsed + 1)` percent,
  capped at `100 - ALLOWANCE_PACE_RESERVE_PERCENT` so a person's run always has room. The share
  is the admin's per-credential setting (`allowance_daily_share_percent`), or the window spread
  evenly. One day's share is there from the window's first minute, and an unspent share carries
  forward. Windows under a day are left to the hold.
- **The gate.** Right after the hold check, before any row or container, `allowancePaceWait`
  hands a non-person run on a credential ahead of its line back with
  `WakeupSkipReason.ProviderAllowancePace` and `held_config_id`, waiting until the line catches
  up or `ALLOWANCE_PACE_RECHECK_MIN` (30), whichever is sooner. The recheck is what picks up a
  reset, a manual refill or a raised share without a release path of its own. A person's run is
  not paced, and its report moves the line for everyone.
- **One notice per window.** The first paced run files `fileAllowancePaceNotice`, claimed per
  credential and reset time in `system_meta` in the same statement, so it is filed once.
- **The admin sets the share.** The credential's Edit dialog (`AllowancePacingField`) writes
  `allowance_daily_share_percent` through `PATCH /api/ai-providers/:configId`, validated by the
  same `validateAllowanceDailyShare` the dialog uses; the list and the dialog show the week
  through `allowancePace`. Replacing the credential clears the stored window, which may belong
  to another account, and keeps the share.
- **Beside budgets, not in them.** Budgets count Hezo's own tokens per agent and project over
  UTC windows and pause the agent; the pace reads the provider's figure per credential and
  delays work. Both gates run, the budget at claim and the pace in `runAgent`, and neither
  reads the other's data.

**Credential wait — two separate properties.** A credential raises two independent
questions, and collapsing them was a bug the measurements caught. **Does the CLI rewrite its
credential file mid-run** (`credentialFileRewrittenByCli`, `@hezo/shared` — Codex, whose
ChatGPT auth rotates its refresh token)? Then the value the CLI leaves is read back and
stored. **Must its runs queue one at a time** (`credentialSerializesRuns`, reading
`CREDENTIAL_SERIALIZATION_RULES`)? Codex proves these differ: it rewrites its file, yet
concurrent runs are safe — its refresh token stays usable across a wide reuse window
(measured), so the read-back is made concurrency-safe with a compare-and-set rather than by
serialising whole runs.

`CREDENTIAL_SERIALIZATION_RULES` **ships empty — no credential serialises today.** The whole
serialisation mechanism below stays wired behind that table so a future CLI that genuinely
cannot run twice at once opts in with one rule (`{provider?, runtime?, authMethod?}`,
wildcarding omitted fields); it is exercised only through `setCredentialSerializationRulesForTest`.
Everything from here to *The CEO chat* describes what happens **when a rule matches**.

**When a credential serialises**, its runs queue on the credential row's id through
`lib/keyed-lock`, taken *before* the container. The lock is held for the whole run, because
the CLI rewrites the token file whenever it likes and the rotated value is read back during
teardown - so a waiter queues behind a complete run, not behind a token read.

Two properties follow from that. The wait is **bounded** and gives up through the same
`finalizeRequeue`, because an unbounded promise chain gives a waiter no way to leave: a holder
that never returns parks every later run on that credential permanently, and nothing - not the
orphan pass, not the run timeout, not an operator Terminate - recovers it short of a restart.
**Its ceiling is `credentialWaitMaxMs`, not the capacity park's.**
The two look alike and are not the same judgement: the park waits for a container slot the
idle-reclaim cron frees, so it resolves in seconds and giving up early costs nothing, while
this queues behind a *whole other run* bounded by that run's `run_timeout_min` (60 minutes
by default) - at the park's 180 s a waiter on a rotating credential gives up, re-queues,
redispatches 5 s later and gives up again until the holder finishes, a thrash loop that never
converges. So it is derived from the waiting run's own timeout with headroom (80%, capped
at 15 minutes) - headroom because running to `run_timeout_min` itself lets `launchTask`'s
wall-clock timer finalize the run `timed_out`, trading one errored row for another, which is
the same reason the park does not use it raw. **Deliberately unfloored**: flooring it at the
park's 180 s inverts that invariant for any `run_timeout_min` of 3 or less (settable to 1),
where a 180 s wait outlives a 60 s timer. And the cap is not
cosmetic - a dispatch with no spare container takes a `pendingContainerStarts` reservation
*before* `launchTask` and holds it until the run settles, so every minute of this wait is a
minute of instance memory budget charged for a container that has not been asked for. FIFO on the
lock is the correct model among runs; giving up early only randomises who goes next. The one
exception is below, and it is not a run.

And it is taken **before** the pool ladder is asked, because a waiter that already holds a
container pins memory the pool counts as used and cannot reclaim, for the entire wait. That
container then sits idle while its own run waits, long enough for a managed backend's idle
timer to stop it underneath, so the run failed on the first call it made once it finally
woke. A waiter now holds nothing - and, holding nothing, is on no container a death can be
attributed to (§ *A dead container ends the runs it was carrying*).

**The holder is a record, not a name.** The lock family's owner is a `CredentialLockHolder`
- a label plus, for a task run, the `RunLink` to its page (project slug, agent slug, run id)
- and `describeCredentialHolder` renders it once for every surface: a run's `[runner] Waiting
for … to finish with this credential.` line and the CEO chat's notice both carry the holder
as a markdown link (`formatRunLink`, `@hezo/shared`), which the log viewer and the chat
widget turn into a link to that run through `splitRunLinks` / `RunLinkedText`. The raw log
and the database row read as-is. The chat, holding it, is `the CEO chat` with no link.

**The read-back is compare-and-set, and runs whether or not the credential serialises.** A
file-rewriting CLI (Codex) rotates its token on any run, and two parallel runs can each
rotate the same starting token to a different valid successor. So `persistRotatedSubscriptionAuth`
(`services/runtime-home.ts`, beside the `buildSubscriptionMount` that put the file there)
advances the store only from the value this execution started on, through
`casUpdateAiProviderCredential` (`SELECT … FOR UPDATE`, decrypt-compare, write): a run that
finished on a now-superseded token drops its write rather than moving the store back to a
sibling. The chat, whose mount was written at session start, rewrites the mounted file from
the store each turn when the value moved (`refreshSubscriptionMount`) and moves its own
snapshot along, so the CAS compares against what the exec actually ran on. This keeps the
stored token current as parallel runs rotate it, with no lock — which is why a Codex
subscription needs no host-side pre-run refresh and no serialisation to stay alive.

**The CEO chat runs the same read-back**, per exec: a chat turn drives the same coding CLI,
so on a file-rewriting credential each of the three execs a session makes (turn, compaction,
titling) can rotate it, and each syncs-then-reads-back the same way. **When the credential
also serialises** (dormant today) the chat additionally takes the lock per exec — per-exec
because a long-lived session holding it would starve task runs — with the run's own cap
(`CREDENTIAL_WAIT_CAP_MS`) and **priority**: a person is behind the exec, so it queues ahead
of runs merely parked on the lock and waits on the holder alone, never preempting it. The
reply turn then posts a `credential_wait` row naming the holder the moment it starts waiting,
the operator can stop the turn, and a turn that gives up records the same holder-naming reason
on its message (`WsChatMessageComplete.error`); titling and compaction log a busy credential
as a warning rather than an error.

`queued_reason` is cleared when the row flips to `running`, so it describes a wait in
progress rather than trailing onto the terminal row as though it were the outcome.
`markHeartbeatRunRunning` reports whether its `queued`-guarded `UPDATE` applied, and a run
whose row was ended while it waited stops there instead of executing against it.

The registry is in-memory, so it protects a park only for as long as the process lives.
`CAPACITY_PARK_MAX_MS` (180 s) deliberately exceeds `STALE_STATE_GRACE_SECONDS` (120 s), so
a restart mid-park hands every parked row straight to the orphan pass with no driver to
vouch for it - and a restart is exactly when the pool is cold and capacity tightest, so the
two coincide rather than being independent. That pairing is only tolerable because the
orphan pass's verdict for a run that never started is itself non-destructive: it finalizes
the row `Cancelled`, hands the *original* wakeup back to the queue (`claimed` → `queued`)
and spends no strike of the lost-run escalation, so the
work is redispatched rather than lost or reported as a failure the operator must act on.
**A clean shutdown hands the work back too, and has to - nothing downstream can.** The
drain (`drainRunningRuns`) aborts every in-flight run with `server_shutdown`. Every recovery
predicate in the codebase - `reconcileDatabaseOnStartup`, `detectOrphanedRuns`,
`healStaleRunState`, `requeueContainerKilledRuns` - looks for a run left `running` or
`queued`, so finalizing the row `Failed` on that abort drops the work outright where a *hard
crash* would have recovered it. The abort routes through `finalizeRequeue` at all three points
a shutdown can land (the phase checkpoints, the exec
rejection, the setup window), so the wakeup returns to `queued` while the process is still
up and the 5 s cron dispatches it when Hezo is next running. The boot pass still covers the
crash and the drain-deadline overrun, which are the cases that genuinely leave a row
non-terminal. `RUN_LOST_TO_SHUTDOWN_ERROR` is a clause rather than a sentence for this
reason: `finalizeRequeue` adds what became of the work and `recordHandbackOutcome` adds
where to find it, so no writer asserts an outcome it has not yet attempted. A spent
container-hours allowance hands back the same way: the spent-hours pass aborts with
`hours_exhausted`, and `RUN_ABORT_HANDBACK` maps each handback reason to its row message
and its `WakeupSkipReason`, so the wakeup waits on the hours gate rather than being ready.

The handback itself is one seam, `settleWakeupForRun` (`services/wakeup.ts`), shared with
`JobManager.onAgentComplete`: the two answered the same question separately, which is how
the sweeper's `claimed` guard ended up missing from the completion path and how both ended
up stamping `instance_at_capacity` on handbacks that had nothing to do with capacity. The
seam reports `handback_failed` rather than a bare boolean, and **both callers act on it**:
each records the outcome on the run row through `recordHandbackOutcome`
(`services/run-handback.ts`) only once the answer is in, mapping a failed handback to
`abandoned` plus a thread notice - stamping `handed_back` before attempting the handback
reproduces the defect on whichever path skips it. That recorder is also where
first-writer-wins lives: it declines to write over a `cancel_reason`
somebody else already set, so a human's Terminate is never relabelled as something the
instance did. A never-started handback is stamped `run_never_started` and the
credential give-up `credential_busy`; `READY_WORK_SQL` counts a skipped wakeup as ready only
for the two handback reasons (`run_never_started`, `server_shutdown`), so a mislabelled
handback has the idle pass retire the container out from under work that was about to run.
The `running` arm is unchanged and still `Failed` - a process that vanished mid-flight did
lose work. `capacity-park-grace` in `orphan-detector.test.ts` pins the constant
relationship so neither can be moved without meeting the assumption. The run's `error`
carries the tail of its own log, so the detail page says *why* it never started rather than
only that it did not.

### Running the agent: exec, logs & tool pairing

**Run.** `agent-runner.ts` builds the run context (provider/runtime resolution, MCP
descriptors, egress proxy, ssh-agent socket, container env), starts a `heartbeat_runs`
row, and drives a streaming `docker exec` of the runtime CLI. The long-lived Docker streams
— the exec attach and the container log follow — run over `node:http` against the Docker
unix socket rather than Bun's `fetch`: Bun's fetch enforces a hardcoded ~5-minute idle
timeout (oven-sh/bun#5930) that severed any run whose CLI stayed quiet that long (e.g.
inside a long tool call), failing it with "The operation timed out."; one-shot daemon calls
stay on fetch. Before that exec it
**live-verifies the container against Docker** (`syncContainerStatus`) instead of trusting
the cached `container_status`: a container pruned externally or lost to a Docker restart is
reconciled (status flipped, `container_id` nulled, project update broadcast) and the run
fails fast with a clear message rather than tripping over a raw 404 mid-exec. It captures
interleaved stdout/stderr (recorded in full, `[stderr]`-prefixed, with a 10 MB
**The log opens by naming the container the run was given.** The moment `acquireRunContainer`
returns, the runner writes one `[runner]` line carrying the full engine id and the two figures
the member row records - `Container <id> · 4 GB RAM · 4 GB disk`, built by
`formatContainerMetaLogLine` in `@hezo/shared`. It is the *first* line on a warm reuse and the
second on a cold start, since `Starting the project container…` is emitted before the id
exists. It lives in the log rather than being rendered from the run row because
`container_pool_members` is destroyed with its container while the log is not, so the log is
what still answers this months later - the same reason `heartbeat_runs.container_id` carries
no FK. The viewer parses it (`parse-agent-log.ts`, matched with the shared
`parseContainerMetaLogLine`) into a `runner` block and renders the id as a link to
`/settings/containers/$containerId`, shortened to twelve characters the way the Containers list
shortens it. Runner lines are a block type rather than falling through to the prose branch
because that branch coalesces consecutive lines into one markdown document, where a single
newline is a softbreak - so every runner line used to render as a clause appended to whatever
the agent had last said.

**A tool call and its result are paired by ORDER, not by id.** The persisted log is
line-based text, so the structure the Formatted view renders is re-derived client-side:
`parse-agent-log.ts` opens a `[tool]` line as a `pending` block and only flips it to
success/error when a `[tool-result]`/`[tool-error]` line arrives, shifting a FIFO queue of
pending calls. Claude Code's `tool_use_id` is on the wire but is deliberately not carried
into the log - Claude emits N parallel calls then their N results in the same order, so
order is sufficient. **The obligation that buys is on the parser: every `[tool]` line a
runtime emits must be followed by its result line, and a runtime that learns a call's
outcome in the same event emits both from that event.** A call left without one does not
merely render pending forever - it stays queued and swallows the *next* call's result, so
every tool after it reports somebody else's outcome. This is what the Codex `mcp_tool_call`
branch got wrong: it rendered the call and dropped the `status`/`result`/`error` the item
carried alongside it. A `command_execution` with no command string is dropped whole for the
same reason - its result would have no call to belong to.

**Only Claude Code reports a tool count.** Its `system`/`init` event lists the tools, so its
session line carries `tools=N`. Codex's `thread.started` carries only a thread id and
Antigravity's `init` names no count, so their session lines omit the token entirely and the
viewer hides the count rather than printing a zero nobody measured. Codex names no model
anywhere in its stream either, so - exactly as for OpenCode - `createAgentStreamParser`
seeds its parser with the run's own model as a floor, without which no Codex run could say
which model did its work. A model named on the stream still wins. The file recovery does the
same for a rollout too large to read whole: its tokens come from the tail, and its model from
a separate `readHead` of the start, where a single-turn run names it once.

The exec transport itself
**retains nothing**: `execStart` with an `onChunk` callback forwards each frame and returns
an empty `ExecResult`, because a run's raw stream-json output (every tool result in full)
is strictly larger than the capped rendered log and was, held alongside it, the largest
single consumer of server memory. Anything derived from the raw stream is computed
incrementally in the callback. Framing for both the exec stream and the container-log
follower is decoded by the shared `DockerFrameDecoder` (`services/docker-frames.ts`),
which reads at an offset rather than reallocating the pending buffer per socket read, and
decodes per stream with `TextDecoder({stream:true})` so a codepoint straddling a frame
boundary is not corrupted. Persistence is via the debounced flusher
(`services/log-stream-broker.ts`) persists only the text appended since the last successful
flush as an INSERT into `heartbeat_run_log_chunks` (`db/run-log-chunks.ts`), serialized
per stream so overlapping flushes can never duplicate a delta, with the running token/cost
snapshot updated on `heartbeat_runs` in **the same statement** — a data-modifying CTE, not
a transaction: both drivers serialize every transaction block process-wide, so at ten
concurrent runs the old three-statement block put ~20 globally-serialized transactions a
second in front of every user request, and a single statement is already atomic, which is
all the exactly-once delta contract needs. Readers concatenate the
chunks (`string_agg` ordered by `seq`) back into the API's `log_text` field — but only
where the whole log is actually wanted. The paginated runs list ships `log_length` instead
(`per_page` reaches 200, so a page carrying full logs could materialize gigabytes), and
every caller that wants an excerpt — `get_run_log`, a task's latest-run view, the orphan
detector's failure tail — uses `readRunLogTail`, which walks back from the newest chunk
until the budget is covered rather than aggregating the whole log and slicing it. INSERT-only
writes replaced the old whole-blob `UPDATE heartbeat_runs.log_text` pattern, whose per-flush
dead TOAST copies were the dominant source of database bloat. The delta itself is read by
character **offset** (`CappedLogBuffer.sliceFrom`), never by building the whole log and
slicing it: the buffer grows toward its 10 MB cap and the flusher runs twice a second per
run, so materializing it per flush was O(total) work on a fixed cadence — the in-memory
twin of the write amplification the chunk table fixed.

The same stream broadcasts live over the `project-runs:<projectId>` WebSocket room from the
in-memory buffer, **coalesced**: consecutive lines on one stream accumulate for ~100ms (or
until a burst ceiling) and go out as a single frame whose text is newline-joined. The client
already splits an incoming payload on `\n`, so this needs no protocol change; only
same-stream lines merge, so stdout/stderr ordering is preserved. A newly-subscribing client
is replayed a **line-aligned tail** of the buffer rather than the whole thing (`replay` runs
for every live stream in the room, so a project with ten concurrent runs would otherwise push
ten full logs into one socket on tab open); the pending batch is drained first, since the
snapshot replaces the client's buffer and a line arriving after it would render twice. The
full log stays available from the REST run endpoint, which is what the run view seeds from -
and a cut snapshot is flagged `trimmed`, because "replaces the client's buffer" and "seeds
from REST" are in direct conflict otherwise: a view that loaded the whole log and then joined
the room would have it replaced by its own last 256 KB and render "earlier output trimmed -
open the run to see the full log" on the one view holding the rest. `useLogStream` drops a
`trimmed` replace-snapshot when it is already holding lines; a client with nothing buffered
still applies it, since a trimmed log beats no log.
Sockets carry a `backpressureLimit` with `closeOnBackpressureLimit`, so a client that falls
irrecoverably behind is dropped and recovers through the existing reconnect-and-resubscribe
path instead of growing an unbounded send queue.

### Prompt composition

**System prompt composition.** The agent's stored template (its `agent_system_prompt`
document, loaded from its **home** team) holds the **role body alone**. `services/template-resolver.ts`
composes the rest around it per run, in three stages.

First it wraps the body, *before* any substitution runs, so the wrapper's own tokens go
through the same single pass an authored one does:

- **The identity block, prepended** (`buildIdentityBlock`). The agent's title, its team's
  name, the team's description and its manager's display name — the only route the team
  description has into a prompt at all. Its values are inlined rather than emitted as
  tokens, since the block already holds the rows a second substitution pass would re-query.
  Skipped **whole** when the body names `{{team_name}}` or `{{reports_to}}`: an author who
  placed either wrote their own opening line, and a second one above it would contradict
  it. Skipped for the instance singletons (CEO, Coach) too — they roam across every team,
  so "the &lt;title&gt; at &lt;team&gt;" would name whichever team the run is scoped to and read as
  their home.
- **The live-context block, appended** (`buildLiveContextBlock`). `{{current_date}}`,
  `{{skills_context}}`, `{{team_preferences_context}}`, `{{project_docs_context}}`, emitted
  as tokens because the substitution pass owns the queries that build each manifest. Each
  line is skipped **on its own** when the body already names it, so a body placing the
  skills manifest mid-prose still gets the other three appended and never a second skills
  manifest.

Both add only what the template does not already carry, checked with the same literal
`includes('{{token}}')` the substitution pass uses. That is what makes the change a pure
superset: a prompt written before the composition existed resolves to exactly the bytes it
always did.

Second it substitutes every `{{…}}` with live DB values — `{{team_name}}`, `{{reports_to}}`
(wired to the instance CEO for a Captain via `linkTeamCaptainToInstanceCeo`),
`{{skills_context}}`, `{{project_docs_context}}`, `{{team_preferences_context}}`,
`{{current_date}}`, `{{team_description}}`, and the CEO-only `{{projects_context}}`.
Retired placeholders are stripped rather than substituted so they can never leak as literal
text: `{{kb_context}}`, `{{requester_context}}`, and `{{team_context}}` — that last one
because `buildTeamContextBlock` appends the org chart on every run whether or not a template
asks, so substituting the token as well printed it twice.

Third it appends the Run Context / Repository / Project State / Your Team / Teammates
blocks, `SHARED_INSTRUCTIONS`, and the **Container Environment** block.

That last one tells the agent which container service it is running on and what that
service's network will carry, from `SANDBOX_AGENT_ENVIRONMENTS`
(`services/sandbox/agent-environment.ts`) — a `Record<SandboxBackend, …>`, so adding a
backend is a compile error until it states its egress. It exists because an agent cannot
distinguish "this command is wrong" from "this container's egress will not carry that
protocol" and has no way to find out: on Daytona `ssh` fails on every port (22 dropped; 443
admits the connection then resets it once the payload is not TLS), which reads as the remote
host refusing its key, so it retries. It sits beside `SHARED_INSTRUCTIONS` for the same
reach — every agent, every run, including runtime hires — but is *resolved per run*, since
the backend is an operator setting; the resolver reads the **stored** backend
(`getStoredSandboxBackend`) rather than taking the engine, which is the same answer the
holder would give and leaves every caller's signature unchanged.
The **Repository** block names the designated repo *and every other linked repo*, giving each
additional one its on-disk worktree path (`/worktrees/<task>/<repo>`, a sibling of the working
directory), and directs agents to read connected repos from disk (`ls`/`Read`/`grep`) rather
than fetch their files through the `github` MCP `get_file_contents` API — which is slower, costs
tokens per file, and returns GitHub's default branch instead of the ref checked out for the run.
**No substitution variable is required, on any authoring surface.** The hire proposal
create/edit (`prepareHireProposal`, `PATCH /approvals`), direct agent create + `PATCH /agents`,
and the `create_hire_proposal` / `update_agent_system_prompt` MCP tools each accept a body
that names none, because the composition above supplies the agent's identity and live
context whatever the body says. `SYSTEM_PROMPT_TEMPLATE_VARS` (`@hezo/shared`) is what
remains: six optional tokens, described once for the web editor's reference strip, its `{{`
insertion lookup, and the agent-facing tool docs. Placing one is only ever a way to put that
value at a chosen point in the author's own prose, which suppresses the composed copy of it.
Style is still enforced (`authoredPromptError`) on every one of those surfaces.

**Who may edit prompts & the Custom Prompt.** `update_agent_system_prompt` (editing an existing
agent's stored prompt) is authorized for the **Coach**, the team's **Captain**, and the **CEO**: the
CEO and Coach are recognized from any scope (including their cross-team chat/HQ session) via
`isHqInstanceAgent`, and the Captain via `canCoordinateTeam` — the same set that may write the project
Custom Prompt with `update_project_custom_prompt`. `update_agent_system_prompts` (plural) applies
several prompt edits in one call for the same callers. **Coherence review on roster change only.**
A team-coherence review (`enqueueTeamCoherenceReviewTask`) is filed only for a roster change:
team setup, a template apply, a hire, a removal, a `reports_to` change, or an enable/disable
(`TeamCoherenceReviewReason`). An edit to an agent's system prompt or role description, or to the
project Custom Prompt, files none, whoever makes it (MCP singular/batch or REST): on a real
instance those per-edit reviews were about a fifth of all tasks filed and produced nothing. A
roster change passes a `changeSummary` that is
recorded on the ticket under a "Changes that triggered this review" section (accumulated across
coalesced changes). The one exception is a change made by a run working that team's coherence
review (`byRunId` names the calling run): it is part of the review, so it is neither recorded on
the ticket nor re-wakes its assignee, which would otherwise review its own edits in a loop. A
review filed by an agent's run records that run as the ticket's `created_by_run_id`, and each
wakeup it raises names the run too. A finished coherence review does not wake the Coach, and the
missed-review sweep skips it too.

**Learned Rules cap.** Both prompt tools refuse a write that leaves more than `MAX_LEARNED_RULES`
(20) top-level bullets under the heading, unless it holds no more than the prompt held before, so
an overfull section can be trimmed in steps. The admin's REST edit is not capped.

**Run logs to MCP.** A run's log (concatenated from its chunks, still a `log_text` string on the
wire) is readable through the read-only `list_task_runs` (per-task run metadata) and `get_run_log`
(one run's log tail, capped by `excerpt_chars`) MCP tools, team-scoped
like any other resource. The Coach's post-task review prompt (`buildCoachReviewPrompt`) injects a
compact **Agent Runs** summary alongside the comment history and directs the Coach to pull a specific
run's log when the comments don't explain a struggle.

**Task prompt.** After the system prompt, `buildTaskPrompt` (`agent-runner.ts`) appends the
run's task block: the current task's identifier/title/priority/status, plus its `rules`,
`description`, and `progress_summary`. Under the status, `taskUsageLine` states **This task so far**: its started runs, their
tokens and the current agent-to-agent handoff count (`loadTaskUsageSoFar`, the chain query the
handoff limit reads), so the `SHARED_INSTRUCTIONS` rule to stop a task that has cost more than it
is worth has a number to read. Once the admin has replied it also states the part **since the
admin last replied** (`adminSpokeAtSql`: a comment by an admin or an API key, or a card the
admin answered), which is the part the rule weighs, so an admin's "carry on" is not asked again next run. The block also carries the ticket's **lineage** in both
directions: upward from `loadSpawnedFromTask` (a `**Parent ticket:**` line, and a
`**Spawned from:**` provenance line when a run on a different ticket created this one), and
downward from `loadOpenSubTasks` — an `**Open sub-tasks**` list naming each non-terminal child
with its assignee and status. The downward half exists so a manager can see what it has already
delegated: `SHARED_INSTRUCTIONS` tells it to route fresh feedback to an in-flight sub-task
rather than absorbing the deliverable, and without the list that rule depends on the agent
remembering its own earlier fan-out. It also injects the **latest 3 comments** inline (the
comment that woke the run tagged) as a head-start, while the `SHARED_INSTRUCTIONS` "read the
thread before you act" rule still directs the agent to `list_comments` for the full thread
before acting, since instructions posted after a task is created routinely change it. A
comment-sourced wakeup additionally renders a handoff quoting the triggering comment:
`## Mention Handoff` (`mention`), `## Reply Received` (`reply`, which quotes **two** bodies —
the reply and the comment it answers, which can be older than the head-start window reaches), or
`## New Comment on Your Task` (the opt-in assignee `comment` wake). A body a handoff has quoted
is back-referenced rather than repeated in the thread block. The Coach's `task_done` review takes
a wider window of the same thread (both share `loadCommentHistory`/`renderCommentHistory`).

**The task-scoped half of every run prompt is budgeted** — `PROMPT_BUDGET_CHARS` in
`services/prompt-budget.ts`, spent in priority order through one `PromptBudget`, with a ceiling
per section. **The ceilings shape a normal prompt; the budget exists only so the sections cannot
sum past it**, which is the failure mode capping each field individually does not prevent — the
total stays an arithmetic coincidence that reopens whenever a section is added, and two were.
Every cut section states its source length and names the tool call that serves the rest
(`get_comment`, `get_task`, `list_comments`, `list_task_runs`), so a bound is a size hint rather
than a silent drop. `RUNTIME_PROMPT_MAX_CHARS` (`@hezo/shared`) records what a CLI itself refuses
— Codex enforces 1 MiB client-side, on every provider — and `assertPromptAcceptable` fails the run
by name against it. That check is a **backstop, not the bound**: with the budget in place it
should never fire, and if it does, a section escaped the budget.

### Workspaces, worktrees & git

**Containers & worktrees.** One container per project, **run on demand**: the container is
not required to be up between runs. `runAgent` establishes it at the start of every run via
`ensureProjectContainerRunning` (running → reuse; stopped → start in place; missing/stale row →
provision), chat turns claim through the same ladder, and a released container is retired
`CONTAINER_RELEASE_GRACE_SEC` (`@hezo/shared`, **10 seconds**) after its run's completion
bookkeeping unless a job in the project is ready to take it — so a quiet instance runs zero
containers. The grace is a **constant, not a setting** (migration 050 drops the old
`container_idle_timeout_min` key), and it is a backstop rather than an idle allowance: by the
time it starts, whatever follow-up the run caused is already a queued wakeup or run, which
holds the container structurally; the grace covers only a dispatcher kick coalesced into the
next wakeup-cron tick. Stopping and restarting costs more than the wait on a managed backend,
where a stop bills until it finishes (measured at 20 s to 1.7 min) and the start after it
bills too. There is no always-on escape hatch — a container that never stops bills forever on
a managed backend. The whole-project pass (`findIdleContainerCandidates`, the
`container-idle-stop` cron at 1/min) treats a project as busy while it has a running run, a
job in `READY_WORK_SQL`, or a chat-held member; `projects.container_last_started_at` floors
the check so a fresh start is not stopped inside its first grace.

**A live chat holds one member for its own, longer pause** — `CHAT_IDLE_TIMEOUT_MIN`
(`@hezo/shared`, **2 minutes**), measured from the chat turn's release
(`chat_released_at`), not from the turn's start, so a long reply does not use up the pause.
Between runs the gap is mechanical; between chat messages it is a person reading a reply, so
retiring at the grace would stop the container an open chatbox is about to reuse. Only the
member the chat released last is held; every other idle member of the project retires like a
task container. A turn actually executing needs no carve-out — its claim holds the member
`busy`, which no retirement plan touches.

**Retirement does not hold the lifecycle lock for the engine call.** `executeRetirementPlan`
takes each member out of the pool's hands under the lock — `beginPoolMemberStop` marks a
member `suspended` without closing its interval, a destroyed member's row is deleted
(`forgetPoolMember`) — and finishes the stop or removal in the background, closing the
interval once the engine confirms. `lifecycleCallsInFlight` (`containers.ts`) records those
calls: a resume of a member still stopping waits for the stop first, and the liveness
reconcile leaves alone a container whose call is in flight. A stop that fails or times out
leaves the interval open and logs which container and where to look; the reconcile closes it
when the engine reports the container at rest, or hands a container found still running back
to `idle` for the passes to retire again. The 1 Hz status sync leaves alone a container whose
call is in flight, and reads a container that is not running but still `Transitioning` as
unchanged, so neither ends a billed stretch or records a stop before the backend has
finished. The liveness reconcile pages through the pool by container id with a cursor that
carries across passes (`listPoolMembersForReconcile`), so every member is checked in turn
however many long-quiet suspended members there are. A resume whose start fails drops the
member only when the engine reports the container gone; a container that is there but will
not start fails the acquire with the engine's error. Operator removal and project teardown
remove without a stop first (a forced removal takes a running container down on every
backend), and close the billed stretch only when the removal was confirmed.

**Work outside a run holds its container.** A repo clone, a repo reset and an MCP install
work in the project's named container without a claim, often beside a run, so they take a
hold instead (`holdProjectContainer`, which also brings the container up, or
`holdRunningContainer`, which refuses a container a retirement has already taken).
`executeRetirementPlan` skips a held container, which covers every pass at once; a later pass
retires it once the hold is released. Release-time retirement also waits while a run
dispatched in the project has not yet claimed a container (`activeProjectRuns` exceeding the
live runs that hold one), so a run about to take a warm member never pays for its stop and
start. A claim clears the member's chat-release stamp.

Every lifecycle *decision* — ensure-running
and the cron's check-then-stop (which re-verifies the predicate plus the scheduler's in-memory
run/pending refcounts under the lock) — serializes per project through
`withContainerLifecycleLock` (`services/containers.ts`), so a start and a stop can never
interleave: worst case is a wasted stop/start cycle, never a failed run. Concurrency is bounded
by one **global container memory budget** (`max_container_memory_gb` in `system_meta`; when unset,
the default is computed from host memory as `(RAM + swap) - HOST_RESERVED_MEMORY_GB` —
the 1GiB reserve keeps the OS, Hezo's own process and the embedded database off the containers'
budget, since none of them live inside one; the chat lane is held back from *task admission*
at the point of use, not baked into this total): dispatch passes a run whose project has a
container free to take it (no new
container needed) and queues one whose next container would not fit the budget
(`WakeupSkipReason.InstanceAtCapacity`, retried by the 5s dispatcher; an in-memory
`pendingContainerStarts` refcount covers the window before the new member reaches the DB).
Whether a dispatch takes such a slot is read off the **same** gate verdict that admitted it
(`CapacityVerdict.hasSpareContainer`), not re-derived from `projects.container_status`: those
answered the same question only while a project had one container, and with a pool a project
whose named container reads Running but whose members are all busy still needs a new one - so
the old test held no slot for a container it was about to create, and two such dispatches
could fit themselves into the same headroom. Dispatch
drains FIFO by `created_at` with no per-project fair-share — a deep backlog in one project
consumes freed slots first; that scheduler is the hook if this ever needs fairness. The chat
path skips this dispatch gate and admits in the acquire ladder instead, against the full
total rather than the task ceiling - the held-back lane is what keeps that admission from
queueing behind busy agents, who must not lock the operator out of the control surface. Both
knobs (memory budget, per-container RAM cap) live on the global Settings → Containers
page (`GET/PATCH /api/instance-settings`; `PATCH {max_container_memory_gb: null}` resets to the
computed default), which also hosts the backend switcher. The project's
`<dataDir>/teams/<teamId>/projects/<projectId>/workspace/` (id-keyed, never slugs) bind-mounts
to `/workspace`, with one subdirectory per linked repo. A task's `git worktree` for a repo lives at
`/worktrees/<task-identifier>/<repo-name>` on branch `hezo/<task-identifier>`, persisted
across runs and torn down when the task reaches a terminal status (`done`/`cancelled`). That
teardown (`removeTaskWorktrees`, a host-side `rmSync`) fires from `triggerStatusAutomations`,
so it runs for **both** close paths — a human close via `PATCH /tasks` and an agent close via
the MCP `update_task` tool — leaving no orphaned worktrees behind either way. Committed work
survives on the pushed `hezo/<task-identifier>` branch ref; the harmless dangling git metadata
is swept lazily on the next repo prep or by the manual "Prune worktrees" admin action.
The working dir is the task root, `/worktrees/<task-identifier>` (`/workspace` for a task-less
run or a project with no linked repo).

**A run prepares no repo before its agent starts.** The agent calls `prepare_repos` when it
needs code. The call reaches the run's `RunRepoSession` (`services/run-repos.ts`), found by run
id in an in-process registry the runner fills before exec and empties in cleanup, and runs the
prep pipeline under `withRepoStoreLock`: clone sync for the named repos only, push hook,
empty-remote seed, fetch, default fast-forward, recovery-bundle restore, `git worktree add`,
clearing that worktree's push-error record, recovery replay, catch-up merge, then the pre-run
head and finished-worktree GC (held back while another run shares the clone, below). It returns
each repo's path, any warning (`notes`, e.g. a catch-up merge that stopped) and the repo's own
instruction files at its root (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`): a CLI loads those only
when it starts inside the repo, and the run starts in the task folder. A repeat call for a
prepared repo does no git work; a repo that fails is reported to the agent and retried on its
next call, and never fails the run. A folder at a worktree path whose `.git` is a directory
(a clone or `git init` the agent made itself) is refused rather than adopted, since Hezo
neither pushes from nor scans it; finalize warns about one, and about a `.git` at the task
root. Container provisioning
clones nothing: a container gets a repo's clone the first time a run on it prepares that repo
(linking or recloning a repo clones only that repo into a held container, under the same lock).
The prep executor carries its own `gitop-` scope id, never the run id - the agent CLI is
stamped with the run id, so a prep op's marker kill on a timeout would otherwise kill the
running agent. It also runs git bare, never under its own `hezo-run-with-bridge`: the agent
CLI's runner already serves the run's socket, and a second runner on that path (socat
`unlink-early`, then its exit trap) deletes it and leaves every later commit unable to sign.
Remote git needs no socket (HTTPS through the egress proxy); `SSH_AUTH_SOCK` points at the
agent's live socket, so a catch-up merge commit signs too. A reused worktree whose
`rev-parse --git-dir` probe fails is deleted only on git's own "not a git repository" - a
transport error leaves it, since it may hold the agent's uncommitted edits. A call answers
`pending` after 90 s (`PREPARE_REPLY_WAIT_MS`), under the server's 120 s idle cut: the prep
keeps running and the agent's next call waits for it. Finalize awaits any
prep still in flight, then scans the task's worktrees: every one prepared this run, and a
worktree an earlier run left only when this run touched it (a dirty tree, or a commit on the
branch dated from the run's start - there is no pre-run head). An agent that works in a
leftover worktree without preparing it still has its unpushed commits found, and the
container stays pinned; an untouched leftover is skipped, since it was never fetched this run
and its stale tracking refs would report, and pin for, work an earlier run accounted for. A
leftover worktree never had the stored recovery bundle restored into it, so its scan may
neither save a bundle (it could replace a newer one) nor release one (it could drop the only
copy); only clones prepared this run touch the vault. A leftover's push-error record is not
reported, since this run did not clear it. The stray-doc check
also reads doc-named files at the task root, the working directory.

**Git work serializes per clone store, not per project** (`withRepoStoreLock`,
`lib/git-lock.ts`; the store from `repoStoreFor`, `services/sandbox/repo-store.ts`). A backend
whose kind shares one workspace across a project's containers (`sandboxBackendSharesProjectWorkspace`
in `@hezo/shared`, true for `local`) keys it on the project; one where each container has its
own disk keys it on the container, so fresh containers of one project clone in parallel. A
slow prep still answers `pending` after 90 s.

**The lock covers prep, never an agent's own git work**, so on a shared store another run's
agent may be committing in the clone while this run prepares. Two rules follow.

- **On a shared store, Hezo's own git never starts git's automatic gc.** Every git command
  a run's repo session issues there, prep and the finalize scans alike, carries
  `GIT_AUTO_GC_OFF` (`gc.auto=0`, `maintenance.auto=false`): `fetch`, `merge` and `commit`
  otherwise start git's own background gc, which packs refs (contending for the ref locks a
  commit takes) and prunes objects. It is decided by the store's kind, not by which runs are
  active, because a run can start after any check for it. Hezo never runs `git gc` itself;
  the clone is still collected by the agents' own commits and fetches, which start git's
  automatic gc as usual. Git keeps every object newer than two weeks, which is what keeps
  that safe for in-progress commits.
- **The finished-worktree sweep waits while another run shares the clone.** Prep asks right
  before the sweep, not when it began (a fetch can take a minute), which other runs share
  the store (`otherRunsSharingStore`, `sandbox/repo-store.ts`): every queued or running run in
  the project (`runInProjectSql`, task-less runs included), the caller left out. A
  per-container store answers none without a query: it serves one run at a time, its small
  disk makes the sweep mandatory, and git's automatic gc stays on there. On a busy local
  project the sweep waits for a prep with no other run active; the cost is host disk, and
  task close already deletes the task's folder. A run that starts between that check and the
  sweep is safe, since the sweep never reclaims a task with an active run.

What prep still does beside another run is safe for it: the `git worktree prune` in its own
worktree setup drops only registrations whose folder is gone, and `fetch --prune` never
touches `refs/heads/*`.

**The pool records a task on a container only when the container holds its worktree.** A
claim records nothing; the run's release names the task when `RunRepoSession.holdsTaskWorktree`
(a repo prepared this run, or a leftover worktree finalize found). A comment reply or a Coach
review that prepared nothing leaves the container's affinity as it was, so the task's next
coding run is still routed to the container with its worktree built.

**Finished task folders go at the end of every task run** (`removeFinishedTaskFolders`,
`sandbox/worktree-gc.ts`, through the file seam so it works on every backend, bounded per
pass): the whole `/worktrees/<identifier>` of a terminal or deleted task, scratch files and an
agent's own clones included. A task with a queued or running run is never reclaimable, by this
sweep or the worktree GC (`resolveReclaimableTasks`), so a run on a closed task in another
container sharing `/worktrees` keeps its folder.

Because Docker Desktop bind-mount propagation can lag right after a container reprovision (a
path the host just `mkdirSync`'d briefly stats as missing inside the container), the runner
hardens worktree prep against a transient `ENOENT`: it (i) confirms the `/worktrees/<task>`
root is visible in-container with a bounded `mkdir -p && test -d` readiness check
(`ensureContainerDirReady`, `services/container-user.ts`) before building any worktree, and
(ii) retries `git worktree add` a few times when it fails with a transient mount-propagation
signature — "could not open … for writing: No such file or directory"
(`ensureTaskWorktreeWithRetry` + `isTransientMountError`, `git.ts`); genuine git failures
(`not a git repository`, merge/auth errors, the `not cloned` marker) fall through and fail
fast. Relatedly, the startup stale-mount repair (`repairStaleContainerMounts`, which rebuilds a
container whose bind mounts went stale across a server restart) probes **both** `/workspace`
reachability and `/worktrees` writability (a create+remove probe) in `verifyContainerWorkspace`,
so a stale `/worktrees` is caught too — without this, a run could dispatch into a container whose
`/worktrees` mount was not yet usable and fail worktree prep on the first attempt.

**All git runs in the container — the host runs none.** Hezo's only prerequisite is Docker;
there is no host `git`. Every repo/worktree operation (clone, fetch, `worktree add`, …) runs
via `docker exec` in the project container (which ships Debian's packaged git), driven from TypeScript on
the server through a `GitExecutor` seam (`services/git-executor.ts`): `ContainerGitExecutor`
in production, `HostGitExecutor` (host `execFile`) in unit tests. `git.ts` functions take the
executor plus a `{ containerPath, files }` pair per location: git commands use the container
path, and every file question - is this cloned, seed a README, install the post-commit hook,
read the push-error log, discard a stale worktree - goes through the `SandboxFiles` rooted
there. The `files` handle comes from `GitExecutor.files()`, because "run git in this
container" and "read that container's files" are one question and two separately-threaded
handles could address different containers.

That pair used to be `{ hostPath, containerPath }`, with `node:fs` checks against the
bind-mounted host path. It answered correctly only while the container was local: on a
managed backend the clone lives in the sandbox and the host path names an empty directory,
so repo-linked runs failed with `repo is not cloned` for a repo that was cloned, and repo
sync's clone-vs-adopt decision flipped depending on which pool rung a run landed on. `git.ts`
imports no `node:fs` at all now, which is what stops the assumption returning. The one
deliberate exception is `removeRepoFromWorkspace`/`removeTaskWorktrees`, which still reclaim
host disk only - that leaves a managed backend's copy in place until the end-of-run folder
sweep above removes it, through the seam, on the next task run in that container.
**Git transport is HTTPS, on every backend** (`buildGitRemoteUrl`):
`https://x-access-token:__HEZO_SECRET_<NAME>__@github.com/owner/repo.git`, where the
credential is the GitHub connection's access-token secret as a **placeholder** the egress
proxy substitutes at request time — so the red line holds and nothing decrypts a token into
a run. It was SSH (`git@github.com:owner/repo.git`, later pinned to `ssh.github.com:443`),
which cannot work on a managed sandbox at all: measured on Daytona, port 22 is dropped and
443 admits the connection then resets it once the payload is not TLS
(`kex_exchange_identification`, 20/20), and neither `domainAllowList` (matches TLS SNI,
which SSH lacks) nor `networkAllowList` (GitHub's own CIDRs) lifts it. One transport
everywhere rather than a per-backend branch, so dev and CI exercise what production runs.

Git base64s a URL credential into `Authorization: Basic`, so `substituteRequest` decodes
that header, substitutes inside and re-encodes (`applyToAuthorization`) — a literal scan
finds nothing there, and every clone would otherwise ship the raw placeholder as its
password. The proxy's cheap pre-flight scan (`headersContainProbe`), which decides whether
substitution runs at all, therefore decodes the same way: both call
`headerValueCarriesPlaceholder`/`decodeBasicCredential` so they cannot disagree. A literal
gate in front of a decoding substitution leaves `applyToAuthorization` correct and
unreachable, which is exactly how it shipped. `codeload.github.com` is in the GitHub
capability's `allowedHosts` because it serves the packfiles; without it the ref
advertisement succeeds and the transfer is refused.

**Every in-container git op that talks to a remote carries the run's proxy env**
(`HTTP(S)_PROXY`/`NO_PROXY`, from the shared `buildEgressProxyEnv`), because that is the only
way the placeholder in its remote URL ever becomes a credential. Git reads those variables the
way any HTTP client does, so nothing git-specific carries a clone to the proxy - and nothing
supplies them implicitly either: `ContainerGitExecutor` takes them through its `baseEnv`, so
each caller passes them. Run prep gets them from the run's own allocation (`RunRepoSession`);
provisioning gets them from `withProvisionBridge`. A caller that omits them does not fail
loudly - the clone connects direct, ships `__HEZO_SECRET_<NAME>__` as its Basic password, and
the remote reports a bad token, which points at the credential rather than at the routing.

Remote ops (`needsNetwork`, formerly `needsSsh`) carry git's own HTTP timeouts
(`http.lowSpeedLimit`/`lowSpeedTime`) and still run under `hezo-run-with-bridge`, which is
what scopes the process tree for the marker kill. Cloning outside a run (container provision,
repo link) uses a short-lived `withProvisionBridge`, which allocates the same pair an agent run
does - the ssh-agent socket **and** an egress proxy - points the tunnel's `ssh` and `proxy`
targets at them, and derives the tunnel's split-routing policy from the vault via
`buildTunnelHostPolicy(db, [])` (no descriptors: provisioning loads no connectors). Only `mcp`
stays unrouted, since a provisioning op has no MCP identity. The egress leg is mandatory and
missing one throws rather than standing up a tunnel with nowhere to route. Each exec also carries a per-op timeout
(fetch 60s, clone 120s)
and, for prep, the run's own abort signal — both abort the `docker exec` stream, so a hung
transport can no longer block the run (or the clone-store git lock) until it is killed by
hand. The abort actually tears the exec down because the streaming Docker transport removes
its abort handler on the *response* stream's end, never on the `ClientRequest`'s `close`
(which Bun emits prematurely, mid-body) — otherwise the timeout would fire against a handler
that had already been detached.

### Container hardening & host ownership

**Container hardening.** Each project container is created with a hardened `HostConfig`
(`provisionContainer`): a memory ceiling (`Memory`=`MemorySwap`= the per-project
`memory_limit_gib` override when set, else the instance-wide
`default_ram_cap_per_container_gb`, default 2 GB) as a hard backstop *behind*
the sync-loop stats poller that stays the graceful early-stop at the configured ceiling;
`PidsLimit` (4096) as a fork-bomb guard; `Init: true` so a real init reaps zombies under the
`sleep infinity` PID 1; and `CapDrop: ['ALL']` with a minimal add-back
(`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETUID`, `SETGID`, `KILL`, `AUDIT_WRITE`, plus the
conditional `NET_ADMIN` for MTU pinning). Two hardenings are **deliberately omitted**:
`no-new-privileges` (would break the run-user's passwordless-sudo setuid path that runtime
`apt`/`npx` installs depend on) and `userns-remap` (daemon-global — it would remap every other
container on the host and break the bind-mount ownership model below). The kernel remains the
isolation boundary within a host; the tenant boundary for untrusted multi-tenant is the VM
(see the hosted architecture), not the container.

**Where the cgroup headroom lives.** `provisionContainer` states the project's working-set
**ceiling** and nothing more; `DockerClient.createContainer` is what sets the cgroup limit a
little above it (`MEMORY_HARD_CAP_HEADROOM_BYTES`, 512 MiB) so a runaway allocation *between*
stats-poll ticks meets the kernel OOM killer instead of destabilizing the operator's host.
That split follows the seam: the margin is a cgroup concern and a shared-host concern, and a
managed sandbox has neither - it is allocated exactly the ceiling, on a machine that is
nobody else's. Folding it into the caller made **both** backends ask their provider for more
memory than the project was configured for, and at the boundary refused outright: a project
set to a managed provider's documented per-sandbox maximum arrived as maximum-plus-slack,
rounded up past the ceiling, and was rejected with a message telling the operator to lower a
limit they had set to the advertised value. What that kernel kill then looks like is
`exit 137` on the exec, which the run-completion path decodes into a SIGKILL error naming
the cap (see § Agent execution) - the kill is the *process*, not the container, so nothing
in the container lifecycle notices and the run row is the only place it can surface.

**Container run-user & host-file ownership.** The agent base image (`node:24-slim`) sets no
`USER`, so the container runs as **root**; Hezo deprivileges individual `docker exec`s — the
agent CLI and every git op — to a non-root **run-user** (the stock image's `node`, which has
passwordless sudo, so this is for file-ownership hygiene, not a security boundary) so files
those execs create in the bind-mounted workspace stay non-root-owned. The run-user is
**detected, not assumed** (`resolveContainerRunUser`, `services/container-user.ts`): it prefers
a `node` user and falls back to the container's default user (root, for a custom
`docker_base_image` with no `node`), cached per container, and is used for the `--user` of every
exec and the socat socket owner. Because the server writes the per-run runtime config dir +
credentials and creates the workspace/worktree dirs on the host (as root in production), Hezo
gives the run-user ownership of every bind-mounted path those deprivileged execs must read or
write — the per-run config dir, `/workspace`, `/worktrees`, `/workspace/.previews`, `/run/hezo`
— via an **in-container `chown` run as root** (`chownToRunUser`). Doing the chown inside the
container needs no host privilege, so it works identically on a root server, a non-root
`User=hezo` server, and macOS (where Docker Desktop's bind-mount uid-remapping otherwise hides
the mismatch — the reason this class of bug only surfaced on a native-Linux production host). It
is a no-op when the run-user is root. The chown fixes *ownership* of the leaf, but the run-user
must also *traverse* the shared intermediate dirs (`.hezo/subscription/<provider>/`) that the
chown never touches. Those are created world-traversable (`0o711`) via `mkdirTraversable`
(`services/runtime-home.ts`), which `chmod`s each component **after** `mkdir` rather than relying
on `mkdirSync`'s `mode` — that mode is masked by the **process umask**, so a hardened host (umask
`0o027`/`0o077` under systemd `UMask=`) would silently strip the other-execute bit and the agent
CLI would die with `EACCES` opening its `settings.json` (again only on native-Linux production).

**Removing the data directory (macOS deny-delete ACL).** The `.previews` bind mount targets
`/workspace/.previews` — a path *inside* the `/workspace` bind — so Docker Desktop on macOS has
to materialize a mountpoint directory (`<project>/workspace/.previews`) inside the shared
workspace folder and tags it with a `deny delete` ACL that a plain `rm -rf ~/.hezo` cannot
override (it fails with a bare "Permission denied", leaving the whole tree undeletable). Hezo's
own teardown paths already strip these — `forceRmRecursive` (`services/workspace.ts`) retries
after `chmod -RN` on darwin — but a user deleting the data directory by hand has no such relief,
so the **`hezo uninstall`** subcommand (`runUninstall`, `cli.ts`) is the supported removal path:
it refuses while a live server holds the instance lock, requires an explicit `--yes`, best-effort
stops+removes every `hezo.team`-labelled container (their ids live in the DB it is about to
delete), then `forceRmRecursive`s the data dir and the per-run socket dir.

### Commit durability & recovery bundles

Repo sync (`ensureProjectRepos`, `services/repo-sync.ts`) does **not trust a bare `.git`
marker** in a repo's reserved workspace directory: an agent may have run `git init` there
before the repo was connected, leaving a repo with no origin (every fetch then silently
no-ops and worktree prep dies on an unborn HEAD) or with origin pointed at the wrong repo.
The sync reads `origin` (`getOriginRemote`, `git.ts`) and **self-heals** a positively-wrong
state — adopting the directory in place (`connectExistingRepo`) when origin is missing,
repointing origin (`remote set-url`) when it addresses a different repo/host
(`remoteUrlMatchesRepo` accepts the SSH form Hezo writes plus hand-configured `ssh://`/
`https://` forms). Healing never discards local files or commits, and an **indeterminate**
answer (exec transport failure, stubbed executor) never triggers a repair — only git's own
"No such remote" / "not a git repository" do. Relatedly, the per-run fetch names `origin`
explicitly (`git fetch --prune origin`, not `--all`, which exits 0 having fetched nothing
when no remote is configured). A connected remote that has **no commits at all** is **seeded
at the start of its worktree prep, before that fetch** (`seedInitialCommitIfEmpty`, `git.ts`):
when `git ls-remote origin` shows no refs, Hezo writes a minimal `README.md` (`# <repo>`),
commits it on `main`, and pushes — so a freshly-created empty repo becomes usable on its first
run instead of dead-ending. A pre-populated directory (adopted in place) is preserved: the
README is only written when absent and `git add -A` folds any existing files into the same
initial commit. The seed commit is intentionally **unsigned** (`-c commit.gpgsign=false`) —
SSH signing runs against a live `SSH_AUTH_SOCK`, absent for this bare local `git commit`, while
the push still runs bridged (`needsSsh`) so it authenticates as the project; it is idempotent
(a no-op once the remote has any commit). Should a commit still not exist afterward (the seed
push failed, e.g. connectivity), a worktree add that can resolve neither `origin/<default>` nor
a born HEAD fails with an actionable "clone has no commits" error instead of git's opaque
`failed to resolve HEAD as a valid ref`.

Before building a worktree the runner fetches each clone, then **fast-forwards the clone's
local default branch** (the "main codebase") to `origin/<default>` (resolved via `origin/HEAD`
→ fallback `main`/`master`) — a clean fast-forward when it's checked out, else an `update-ref`,
since the clone never holds local commits on its default. A brand-new `hezo/<task>` branch is
created **off `origin/<default>`**, so every task starts from current trunk rather than the
clone's drifted/detached HEAD. A **resumed** worktree is then **caught up to `origin/<default>`
automatically** (`mergeDefaultIntoWorktree`): a fast-forward when the branch carries no commits
of its own, otherwise a signed merge commit (the prep executor is given the team's git identity
via `forPrep`'s `extraEnv` for this). The catch-up is conflict-safe — a worktree with
uncommitted changes is skipped, and a conflicting merge is **aborted** (`git merge --abort`),
leaving the branch exactly as the agent left it; both cases emit a `[system]` warning and never
fail the run. Only that residual conflict/dirty case is the **agent's** job to reconcile (`git
merge <default>`; the role prompts cover it). The catch-up runs before the run's pre-commit head
is captured, so a pure catch-up with no agent work is not mistaken for produced output.

**Commit durability (auto-push).** The per-task worktree is ephemeral — the run's hard time
limit (`run_timeout_min`) aborts and discards it, so a commit that only lives in the worktree
would be lost. To make committed work durable, worktree prep installs a `post-commit` hook into
each clone's shared hooks dir (`ensurePushHook`, `services/git.ts` → `<clone>/.git/hooks/post-commit`),
so **every commit the agent makes is pushed to `origin` immediately**. The hook is best-effort and
non-fatal (git ignores `post-commit`'s exit status): it pushes `HEAD` to the same-named remote
branch (`hezo/<task>` is single-writer, so always a fast-forward), with `--no-verify` (a durability
checkpoint, not a reviewed push — it skips any pre-push test/lint hook so a WIP commit whose tests
are still red still reaches the remote), and only when a live `SSH_AUTH_SOCK` exists — true for the
agent's own bridged commits, false for the bare prep-time catch-up merge, so that merge commit is
skipped rather than attempting an unauthenticated push. A repo-less workspace, an empty remote, or a
clone whose `core.hooksPath` is redirected (e.g. husky) simply doesn't fire it.

Non-fatal is **not** silent. The hook previously discarded the push to `/dev/null`, so a denied
push (no write access on that repo, a protected branch) produced output identical to a clean one
and the run reported success while its commits never left the container. A failed push now reports
twice: one line plus the git error on the commit's own stderr, where the agent sees it
immediately, and the full error appended to `hezo-push-errors.log` (`PUSH_ERROR_LOG_NAME`) in
the committing checkout's own git dir (`--git-dir`). In a task worktree that is its admin entry,
`<clone>/.git/worktrees/<name>` (`worktreeAdminDir`), so the record belongs to one task branch
and git deletes it with the worktree. It used to be one file in the common git dir, and on a
shared store one run's prep then erased the failures of another run still in flight. Worktree
prep clears the worktree's record (`clearPushErrors`) so it is scoped to the run, except while
another active run is on the same task (dispatch allows one run per task, so that guard only
covers a race), and the runner reads it back at run completion (`readPushErrors`) and emits it
into the run log for every worktree prepared this run. A commit in the clone's own checkout is
reported on its stderr only: `ensurePushHook` removes the clone-level file at every prep, which
also clears the one a previous release left. The hook still `exit 0`s unconditionally — reporting
a failure never fails the commit. *Uncommitted*
changes are still not covered — the agent commits to preserve, and the role prompts frame frequent
committing (not a manual end-of-run push) as the durability action.

On the success arm the hook also records the accepted tip at `refs/hezo/pushed/<branch>`
(`PUSHED_MARKER_PREFIX`) — never on the failure arm, or a branch delivered up to commit 3 would
read as fully pushed. It runs in the task worktree, but `refs/hezo/*` is not per-worktree, so the
ref lands in the common git dir where the clone-rooted scan below reads it.

**Stranded commits (ref comparison, not the error log).** Reporting a failed push into the run log
is not the same as noticing that work is about to be left behind, and the two questions have
different answers: the error log is append-only within a run and cleared at prep, so a push that
failed at commit 3 and succeeded at commit 5 leaves a non-empty log with **nothing** actually
unpushed. At run completion the runner therefore asks the authoritative question directly —
`findUnpushedWork` / `countUnpushedCommits` (`services/git.ts`) run
`git rev-list --count refs/heads/hezo/<task> --not --remotes=origin --glob=refs/hezo/pushed/*` in
each prepared clone, which counts commits reachable from the task branch but from neither an
`origin` tracking ref nor the hook's accepted-tip markers. `git push` updates those tracking refs on
success and prep fetches before the agent starts, so this is a **local** read: no network call.
What counts as durable is the `DURABLE_REMOTES` parameter rather than a hardcoded remote at each
call site, and `deliveredExclusions` builds the `--not` set once so the count and the bundle below
cannot disagree about what is already delivered.

The tracking refs alone are correct for four shapes (current, behind, merged to the default branch
under another name, never pushed) and **wrong for a fifth**: pushed, and then the remote branch
deleted or the work squash-merged. Deleting a remote branch prunes its tracking ref locally, and a
squash puts the content on the default branch under a commit that shares no history with the
originals — so re-fetching cannot recover the fact either, and the whole branch reads as
stranded and fails the run, hardest on the tidiest workflow: merge the pull request, delete
the branch. The marker answers it, because "did `origin` ever accept this commit" is the durability
question and a remote cannot retract the answer.

**The merge guard.** What the marker cannot see on its own is the other way a branch leaves the
remote: deleted *without* being merged, where the work really is gone from `origin` and this clone
may hold the last copy. Locally the two are indistinguishable — a squash preserves no per-commit
identity on the default branch to match against — so `countBranchDelivery` reports the state and
`reviewRetractedWork` (`services/agent-runner.ts`) asks the git host to resolve it, before the
stranded-commit scan runs. It splits a branch's undelivered commits two ways: `unpushed` (on no
remote ref and covered by no marker) and `retracted` (accepted by `origin`, advertised by it no
longer). Only a non-zero `retracted` reaches out, so the ordinary path — branch still on the
remote, or its tip already merged into a fetched default branch — makes no call at all.

The question is put through `checkRepoCommitMerged` (`services/repo-github.ts` → `checkCommitMerged`
in `services/github.ts`), which reads the pull requests associated with the marker's commit: that
association survives both the squash and the branch deletion. On `not_merged` the run
`voidPushedMarker`s the branch — the delivery record is no longer true — and the ordinary scan
below then reports, vaults and fails exactly as it would for work that never left, with no second
case anywhere downstream. **Only a definite `not_merged` acts.** `unknown` (no connection, a locked
vault, a 404, a rate limit, an unreachable host) reports into the run log and changes nothing,
because the primary durability question already answered *yes* and turning "could not ask" into a
failed run would reinstate the false positive the marker exists to remove.

`services/repo-github.ts` is the home for host-side questions about a repo asked with its own
connected credential, outside the egress proxy — `resolveRepoGitHub` resolves the row, parses the
identifier and decrypts the token, and `repo-push-access.ts` uses the same seam. The AGENTS.md red
line holds structurally: the host is the constant `getApiBaseUrl()`, only `parseGitHubUrl`-charset
`owner`/`repo` segments vary, and every function returns a verdict rather than an upstream body.

A positive finding does three things: the run fails, the commits are copied out to the bundle
vault, and the container is pinned for as long as it still holds the only copy.

The run is **not** a success — it records
`error = "run ended with committed work that reached no remote …"` even when it exited 0 and
produced output, precedent being `BackgroundTerminationDetector`'s clean-exit failure.

**Recovery bundles (the durability backstop).** `vaultUnpushedWork` (`services/agent-runner.ts`)
packs each stranded clone's undelivered commits and copies them onto the Hezo instance, so a later
run on a *different* container can pick the work up. Three modules split the job so neither half
knows the other's business: `createRecoveryBundle` / `fetchRecoveryBundle` /
`fastForwardFromRecovery` (`services/git.ts`) are the git operations, `bundle-vault.ts` is the
store, and `sandbox/recovery.ts` is the seam between them.

- **A bundle, not a mirror remote.** A managed backend's shared store is an object store
  (`mountpoint-s3`), and a bundle is one finished file — which is the only shape such a store
  supports. Re-measured against a live Daytona volume (see the table below): `git init --bare`
  fails on it outright, so a mirror remote is not an option there at all.
- **Built on local disk, moved as a finished file.** `git bundle create` seeks while writing and
  dies (`pack-objects died`) against anything that is not a real filesystem, so it writes to
  `<clone>/.git/hezo-recovery.bundle` — local disk, already owned by the run user — and the bytes
  are then copied out through `SandboxFiles`, which is the seam that already exists for
  container-writes-host-reads and is implemented on every backend. The vault is therefore
  **backend-agnostic**: no volume mount and nothing per-adapter to keep in step, and the copy lands
  under `<dataDir>/git-recovery/<projectId>/`, where the operator's backups already are.
- **Why the instance's disk and not a provider volume.** Measured against the live API with a
  volume-scoped key, a Daytona volume plus a Docker bind mount is **the same bundle design and
  strictly worse**:
  - A volume holds whole files only, so it could not hold a bare repo or a live working tree. A
    volume-backed store would therefore also be a bundle store — no architectural gain over the
    seam that already exists.
  - **`chmod` is not implemented**, so every file on the mount is `0666` owned by `nobody`. The
    vault writes bundles `0600`; on a volume that guarantee is unavailable, and a bundle is the
    user's source code readable by every container that mounts it.
  - Only containers can read a volume. Hezo itself cannot, so the run-end copy-out would need a
    container alive to perform it, and the recovery copy would sit outside whatever backs up the
    instance.
  - It needs per-provider volume provisioning plus a Docker bind-mount equivalent: two
    implementations of one thing, against zero today.
- **A delta, not a copy of the history.** The same `deliveredExclusions` set the count uses packs
  only what no durable remote and no accepted-tip marker already covers, recording those tips as
  prerequisites — kilobytes for an ordinary task. Sharing the set is what stops the bundle carrying
  commits the count already treats as safe. A clone with nothing to exclude against produces a
  bundle of the whole branch, which is what
  `MAX_RECOVERY_BUNDLE_BYTES` (64 MiB, checked via `SandboxFiles.size` *before* the read buffers it)
  refuses rather than moving.
- **Restored in run prep, strictly after the origin fetch** (`restoreRecoveryBundle`), because the
  delta's prerequisites are the remote tips. Refs land under `refs/remotes/hezo-recovery/*` — so the
  commits are *present* and nothing can be lost by destroying the source container — and
  `fastForwardFromRecovery` then brings them onto the task branch, fast-forward only.
- **A restored tip must end the run on the task branch.** A refused fast-forward (the branch
  diverged) leaves the commits only under the recovery ref, where the branch scan cannot see them,
  so a clean scan there says nothing about them. Prep records each clone it restored a bundle into
  this run; `RunRepoSession.view` then asks `isRecoveryOnBranch` (`merge-base --is-ancestor` of the
  recovery ref against `refs/heads/<branch>`) for each. Asked at finalize, not taken from the prep
  replay, so an agent that merges the ref during the run is not failed. `false` keeps the bundle
  (the clone joins `recoveryFailed`) and fails the run (`describeUnreplayedRecovery`, ranked just
  below the unpushed-work error); no pin, since the vault holds the copy. `null` (could not tell)
  keeps the bundle and does not fail the run. A recovery ref an older run left, with no bundle
  restored this run, is not checked: there is no stored copy behind it to keep. Still open: a
  clone in this state that also has new unpushed work saves a bundle over the stored one.
- **`RECOVERY_REMOTE` is deliberately not in `DURABLE_REMOTES`.** A recovered ref means Hezo holds a
  copy, not that the user's git host does.

**The pin and the run failure are decided by different things**, which is the point of the vault.
The pin is `container_pool_members.has_unpushed_commits`, which `planIdleShutdown` excludes from
destroy and *prefers* for suspend (suspending keeps the writable layer, so the pin costs no
memory). It is set from whether the copy-out **failed**, not from whether the work reached
`origin`: a vaulted run releases its container (the work exists in two places) and still fails (it
never reached the remote); a run whose bundle could not be built, was oversized, or could not be
moved keeps the pin, failing closed.

**The pin is recorded per clone and branch, never per container.** The flag is derived from
`container_stranded_work` (migration 087), one row per container, repository and branch whose
commits exist only there, plus the task that left them. `recordStrandedWork`
(`services/sandbox/pool-db.ts`) is its one writer: in one transaction it adds the rows this run
stranded, deletes the rows this run cleared, and recomputes the flag as "any row left". A run
scans only its own task branch, so it can only answer for that branch in the clones it scanned
(`strandedWorkChange` in `services/agent-runner.ts` decides which). A single flag written from
that scan let task B's clean run release the container holding task A's only copy, and let a
clean scan of one repository release the pin another repository's commits had set.

- **Released** are the clones whose work was vaulted and, only when every clone answered, the
  clones that answered "nothing unpushed". A git failure or a missing clone makes the scan
  incomplete, which neither fails the run nor releases a clean-looking clone - clearing a pin on
  an unanswerable check would destroy exactly the container the pin exists to protect.
- **Unknown cause.** A container already pinned when 087 ran became one row with NULL
  repository and branch, because nothing recorded which branch pinned it. No run can answer for
  that, so none clears it; it goes when an operator removes the container or the project is
  deleted. Attributing it to `last_task_id` was rejected: that is often a later task, whose next
  clean run would release the wrong pin.
- **A deleted task** leaves its rows with a NULL `task_id`: the pin stands, only routing is lost.
- **Routing.** The pool's first rung (`selectPoolMember`, from `strandedTaskIds` on each member)
  sends a task's next run to the container its own stranded commits pin - idle, or suspended
  within the budget - because only that run can push or copy them out and release the pin.
  Landing anywhere else leaves the container pinned and the task working without its commits. An
  outdated pinned member is still never handed to a run.
- Removing a member row (operator removal, project deletion) cascades its rows.

The vault's invalidation rule is success: a stored bundle is dropped once a later run finds that
branch carries no unpushed commits **and** the restored commits are on that branch, i.e. the work
reached `origin` after all. A clone whose restore failed, or whose restored tip is not provably on
the branch, never drops it. That is the only
condition under which it discards anything, and it is why container teardown deliberately does
**not** clear it — teardown wipes the local clones, so from that point the bundle may be the only
copy. Only deleting the project (`DELETE /api/projects/:projectId` → `removeProject`) clears it.

None of this changes anything while a project has one container: the next run hits the same `.git`
and the ref is still there. It matters once a project has several — run 1 commits into container A,
its push is denied, run 2 lands on container B and fetches from a remote that never received the
commit, and A is destroyed when it goes idle. Nothing fails at pool size 1, which is why
`git-recovery-bundle.test.ts` **destroys the source clone** between saving and restoring rather than
re-running against the same one.

### Admin git-state & recovery

**Admin git-state & recovery (superuser).** Because a clone's live state lives only in the
container, the project Git settings page exposes a per-repo, **superuser-only** panel to inspect
and repair it. `GET /api/projects/:projectId/repos/:repoId/git-state` reads it — the clone's
default branch, HEAD, dirty flag, and ahead/behind vs. the last-fetched `origin/<default>` (all
computed locally, no network fetch), plus the active `/worktrees/<task>/<repo>` worktrees joined
to their tasks and the project's active (queued/running) agent-run count (`active_runs`, from
`getProjectConcurrency`) so the panel can disable the reset controls proactively instead of only
failing them server-side — and returns `{ container_running: false }` when the container is stopped
rather than auto-starting one, since that read fires whenever the panel is expanded and a passive
inspect must not trigger a provision. Starting one is the operator's own call and lives on `POST` to
the same path: it answers `{ starting: false, container_running: true }` when one is already up,
**409 `CONTAINER_AT_CAPACITY`** when `isContainerCapacityBlockedInDb` says the instance memory
budget has no room for this project's next container, and otherwise backgrounds
`ensureProjectContainerRunning` and answers `{ starting: true }`. That ensure is the row-consistent
start — it is what leaves `projects.container_id` naming a running container, the only thing the
`GET` reads — but it does not consult the pool ladder, so the budget check in front of it is what
keeps it from starting a container the budget forbids. The **wait for capacity belongs to the
panel**, not the server: it re-posts every 5s for up to 3 minutes showing "waiting for container
capacity", because nothing in `ContainerStatus` can represent being parked on capacity, and a wait
nobody is watching would provision a container the operator has already navigated away from. It also
re-checks and returns `can_push` (`refreshRepoPushAccess`), computed **before** the
container-gated branch so it is reported either way — the check needs GitHub, not a container,
and the panel is where an operator notices write access changed upstream. `POST .../reset`
runs one of three recovery actions: `discard_local` (`git reset --hard` + `clean -fd` — no `-x`,
so gitignored build artifacts survive — after a best-effort fetch; the escape hatch for the
"local changes would be overwritten" fast-forward failure that otherwise silently stalls sync),
`prune_worktrees` (force-removes the on-disk worktrees of closed/terminal and orphaned tasks —
`removeWorktreesWhere`, keeping open tasks' worktrees — then `git worktree prune` to clear
dangling metadata; the branch refs survive), and `reclone` (sets the row `pending` and re-runs
`performRepoSetup` in the background with `freshClone`, reusing its `pending`→`ready`/`failed`
lifecycle; `ensureProjectRepos` deletes the clone and this repo's task worktrees inside the
container, then clones). Reset is
**blocked (409) while any agent run is active on the project** (`countActiveRunsInProject`) — it
mutates the shared `.git` a live worktree prep also touches, and reclone deletes worktrees a run
may hold — and `discard_local`/`prune_worktrees` additionally require a running container. Every
read and reset runs under the same clone-store git lock (`withRepoStoreLock`, `lib/git-lock.ts`)
as run-time worktree prep, so they never interleave on a shared `.git`. For `reclone` the 409 is
only the early answer: the wipe runs later, so `performRepoSetup` counts active runs again under
that lock, right before the wipe. A run that started after the request (its prep may already
hold a worktree, or it may work in one an earlier run left) makes the reclone stop with nothing
deleted, and the row settles `failed` with a `setup_error` saying the re-clone was called off. A
run that starts after that check is not counted by it, so the reclone holds a second per-store
lock (`withRepoStoreReclone`) from just before the count until its clone ends, and
`RunRepoSession.open` waits on it (`waitForRepoStoreReclone`) before the agent starts. A run start
waits only on a re-clone, never on another run's prep.

### Abort, timeout & the success gate

**Aborting actually kills the process.** Docker exposes no API to signal an exec'd process, and
disconnecting from the exec attach stream (what aborting the run's signal does) leaves the agent
CLI **running** inside the container — it would keep burning tokens and writing to the workspace
even though the run reads as cancelled. So on any abort where the container is still alive (a user
terminate, a timeout — *not* `container_*`, where the process died with the container), the runner
hard-kills the run's whole process tree: `DockerClient.killRunProcesses` execs a `/proc` scan (as
root, so it can signal the deprivileged run-user) that `kill -9`s every process whose environment
carries the run's `HEZO_HEARTBEAT_RUN_ID` marker (children inherit it). Best-effort and bounded by
its own short timeout, so a kill failure never masks the run result or blocks finalization. This is
what makes a terminate immediate — in-progress work is lost, as the confirmation dialog promises.

**Process-tree lifecycle & dangling-process cleanup.** The abort-kill above is one instance of a
system-wide invariant: **every abandonable exec carries a scope marker in its env, and every
abandonment path reaps by that marker**, because a docker-exec'd process the server merely stops
attending to would otherwise run in the (deliberately warm-surviving) project container forever.
`HEZO_HEARTBEAT_RUN_ID=<scopeId>` is the universal marker — the heartbeat run id on the agent CLI
exec and run-time git prep (`ContainerGitExecutor.forPrep` takes a required `scopeId`), the
`provision-<hex>` id `withProvisionBridge` mints for provisioning/repo-link/reset git ops, a
`gitop-<hex>` tag for bridge-less route git ops, an `mcp-install-<hex>` tag on the local-MCP
`npm install` exec, and the chat `sessionId` on CEO chat execs. Kills are generalized as
`DockerClient.killProcessesByEnvMarker` (marker-value validated against a shell-safe character
class before interpolation; `killRunProcesses` is its run-id specialization). The reap points:

- **Per-op timeout / run abort** (`ContainerGitExecutor.exec`): on the timeout or run-signal
  branch the executor fires a tracked, best-effort marker kill for its scope — a generic docker
  transport error skips it (container likely gone). The MCP installer does the same when its
  install timeout fires.
- **Chat interrupt/preempt**: every chat exec (turn, compaction, titling) additionally carries a
  per-exec `HEZO_EXEC_SCOPE_ID=<uuid>` and an abort reaps by **that**, never the session id —
  a session's execs run concurrently across conversations, so a session-wide kill would murder a
  sibling conversation's live turn. Session-wide reaping by `sessionId` happens only at session
  teardown (manager stop/restart/health teardown), when everything has already been aborted.
- **Clean shutdown** (`shutdownRuntime`): before `jobManager.shutdown()` aborts the runs, an
  awaited `JobManager.killLiveRunProcesses()` reaps every live run's tree (per-kill bounded,
  whole pass raced against its own timer) — the runner's own abort-kill would race
  `process.exit`. Chat teardown then reaps its session trees.
- **Orphan tick**: when the ~30 s orphan detector marks a stranded run failed — a `running` one
  whose process vanished, or a `queued` one whose driver died before it ever started — it also
  fires `killRunProcesses` against the task's project container (task-less runs skipped — the boot
  sweep is their backstop). The kill is a no-op for a run that never started, and harmless.
- **Boot sweep** (crash backstop): `reconcileOnStartup`'s fourth container pass
  (`sweepDanglingContainerProcesses`) scans each running container's `/proc`
  (`DockerClient.listHezoProcesses` — emits only pids carrying a marker, an
  `SSH_AUTH_SOCK=/run/hezo/…` env, or a bridge/socat cmdline) and applies the pure policy in
  `services/process-sweeper.ts` (`decideSweepKills`): bridge infrastructure
  (`hezo-run-with-bridge`/`hezo-ssh-bridge`/socat on `/run/hezo/`) always dies; a marker-carrying
  process dies unless its id is a **succeeded** `heartbeat_runs` row — so a background process a
  successful run intentionally left (e.g. a dev server on the project's dev port) survives a
  restart, while failed/cancelled-run trees, previous-lifetime chat sessions, and
  provision/gitop/mcp-install ops (never succeeded-run rows) die; a marker-less process dies only
  when bridge-socket-scoped (legacy trees from versions predating the marker). PID 1 and anything
  younger than 120 s (`SWEEP_MIN_AGE_SECS` — routes are live during reconcile, so a just-started
  op's marker isn't in the DB yet) are never touched. Kills go through `DockerClient.killPids`
  (validated pid list). The pass runs after the stranded-run repair (which flips previous-lifetime
  `running` rows to `failed`), is per-container best-effort, and skips cleanly when Docker is
  unreachable.

Independently, `hezo-run-with-bridge` itself is hardened (see § SSH signing & git): the exit trap
kills socat's whole process group, and bounded git ops carry an in-container
`HEZO_EXEC_DEADLINE_SECS` self-deadline so the tree dies on its own even if the server process is
gone mid-op.

**Timeout handling (graceful cut).** The `run_timeout_min` timer aborts the run's signal with a
tagged `'run_timeout'` reason (`JobManager.launchTask`), so the runner finalizes it as `timed_out`
— distinct from a bare abort (user cancel / shutdown → `cancelled`) and container death
(`container_*` → `failed`); `runAgent`'s `abortedRunStatus` maps the reason. **The signal
decides the status, never the shape of the thrown error.** Only Docker's exec reliably rejects
with an `AbortError` when its attach is torn down - a managed backend's may reject with anything
or resolve outright - so keying on the error name recorded a timed-out run on Daytona as `failed`
while still stamping it with the timeout's own message (measured live). The streak cap below
reads that column, so the misclassification silently disabled it. On a `timed_out` run
`onAgentComplete` **auto-queues a same-task continuation wakeup** (`queueTimeoutContinuation` →
`createWakeup(Timer, {reason:'timeout_continuation'})`) so the agent resumes the task on the next
wakeup pass — committed work is already pushed, so nothing is lost — and it **skips the failure
ping + next-task chain** that a real failure gets. A loop cap (`MAX_CONSECUTIVE_TIMEOUT_CONTINUATIONS`)
stops re-queuing once the task times out that many times in a row (a non-timeout run resets the
streak), so a task that never fits its run window can't loop forever.

**Success gate.** A clean exit (`exit_code = 0`) only counts as `succeeded` if the run
**produced output** — `produced_output` is set by any write tool (and a post-run worktree
diff), or the agent explicitly calls `report_no_work`. A clean exit with neither is a
silent no-op, marked `failed`. One further demotion overrides even a run that *did* write:
if the CLI force-terminated still-running background work (Claude Code's headless
`--print` mode prints "Background tasks still running after Ns; terminating" and kills a
`run_in_background` job or a `Workflow` fan-out that never synthesized; agy from 1.2 gives a
background command 5 s once the agent is idle, then prints "terminating N background task(s)
on exit"), the run **abandoned unfinished work** and is marked `failed` regardless of earlier
output. The line is the runtime's own, carried on its adapter as
`backgroundTerminationMarker`; `services/background-termination.ts` scans the CLI's own
diagnostic output for it — stderr and non-JSON stdout lines — so an agent that merely echoes
the phrase can't trip it. A Claude Code background *shell* is killed 5 s after the final turn
with no such line; its parser reads the kill off the stream instead (a backgrounded task
`killed`/`stopped` after the `result`) and logs it, without failing the run, because a
background shell is as often a dev server the agent was done with as unfinished work. The scan
is **incremental**, fed from the same per-chunk callback the log pipeline uses: the exec
transport retains no output at all (see below), so the verdict is accumulated as the run
streams rather than computed from a kept transcript. This is
a backstop to `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0` (which lifts the wait ceiling) for
CLI versions that ignore the override. The completeness **stop-hook** (§ 6) is a separate
gate that blocks the agent from ending its turn with unfinished work.

**A turn agy's stream missed fails the run.** When the upstream answers or refuses faster than
agy's print mode attaches to its own stream (measured on 1.2.8 with a Hezo-sized prompt and an
instant upstream, most often a rejected credential), the `result` is SUCCESS with no response,
zero usage and no step after the prompt. The parser turns that shape into a permanent
`unknown`-family verdict that says so, rather than letting it read as a clean run that did
nothing; whether the provider answered or refused is not knowable from the stream.

**Sessions & recovery.** `agent_task_sessions` persists per-task session state; each
heartbeat spawns a fresh subprocess and injects handoff markdown from the prior session,
with compaction policies rotating on token/run/age thresholds. The orphan detector recovers
runs whose driver disappeared, bounded by `heartbeat_runs.process_loss_retry_count` - which
a retried run inherits from the run named in `retry_of_run_id`, so the chain reaches its
ceiling instead of restarting at zero every lap. `process_pid` was dropped in migration 062:
it was never written, because a run's work happens in a container and there is no host pid
to record. A ~30 s sweep (`processBudgetResumes`) lifts budget-paused
agents back to `idle` once a window rolls over or a limit is raised.

---

## 6. AI providers, runtimes & the completeness stop-hook

### Providers and runtimes

**Providers → runtimes is one-to-MANY.** `AiProvider` has **eleven** values — `anthropic`, `openai`,
`google`, `deepseek`, `z_ai`, `openrouter`, `kimi`, `x_ai`, `ollama`, `lmstudio`, `hezo_cloud` — and
`AgentRuntime` has **six** — `claude_code`, `codex`, `antigravity`, `opencode`, `grok`, `kimi`. The dead `gemini` label is retained in the DB enum for stored rows only. A
provider
declares the CLI it runs on **by default** plus, optionally, the other CLIs it can be driven by;
the operator picks per credential and the choice is stored on
`ai_provider_configs.runtime` (nullable, `NULL` = follow the provider default; migration `052`).
The table is data-driven in `packages/shared/src/types/common.ts`
(`ProviderRuntimeAdapter` = a default `runtime` + its inline `ProviderRuntimeBinding` +
`alternateRuntimes`), with four accessors that everything else reads through:
`providerRuntimes` (every CLI, default first — the order the picker renders),
`providerSupportsRuntime` (validates a stored/incoming choice),
`providerRuntimeBinding` (the env for one provider-runtime pairing) and `effectiveRuntime`
(stored choice, else default; an unsupported stored value degrades to the default rather
than stranding the credential). `PROVIDER_TO_RUNTIME` still means *the default* only;
`PROVIDERS_BY_RUNTIME` includes providers reachable via a non-default choice, which is what a
task-level `runtime_type` pin searches.

Defaults: Anthropic + DeepSeek + Z.ai + Kimi → `claude_code` (DeepSeek/Z.ai/Kimi
inject `ANTHROPIC_BASE_URL` + model defaults to point Claude Code at their Anthropic-compatible
gateway — Kimi at `api.moonshot.ai/anthropic`, model `KIMI_DEFAULT_MODEL`), OpenAI → `codex`,
Google → `antigravity`, OpenRouter → `opencode`, xAI → `grok` (its own first-party Grok Build CLI,
`XAI_API_KEY` direct to `api.x.ai`, model `grok-4.5`), Ollama + LM Studio → `claude_code`
(local runners, see below), and the managed `hezo_cloud` → `claude_code` (see below). Alternates: Kimi additionally declares `kimi` (Moonshot's own CLI,
see below), so it is the one provider that offers a choice. Every other provider offers exactly
one CLI and the UI omits the picker for it — for Ollama and LM Studio the Advanced disclosure
then holds only the optional API key.

**Off-registry model ids are the price of that gateway.** Claude Code
resolves every model id against its own built-in registry and writes
`[claude-code:unrecognized_model] {"model":…,"query_source":…}` to stderr for each one it cannot
place - the run's own model (`query_source: sdk`), plus the haiku-slot id
(`ANTHROPIC_DEFAULT_HAIKU_MODEL`) it uses for session titles and subagents. Pointed at a
third-party gateway every id is off-registry by construction, so every such line is noise on
every run. The Claude Code stream parser drops them for exactly the providers
`claudeCodeProviderUsesCustomEndpoint` covers - the third-party gateways above and the two local
runners - and relays them untouched on Anthropic, where an id the CLI cannot resolve is a real
signal, and when the parser is built without a provider at all. That is the predicate's third
consumer, alongside the Stop-hook judge model and the subagent default. Filtering is
line-oriented, so the wrapper buffers a partial stderr line until its newline, drains it in
`flush()`, and releases it unfiltered past a 64 KiB ceiling rather than buffering without bound.
Nothing else rests on the CLI's registry: a run's usage is the token buckets it reports,
never the CLI's own dollar estimate.

The one-to-many shape is deliberately kept even at one alternate: it is what makes a second CLI
for a provider a table row rather than a refactor.

**Because the runtime is per credential, it must be resolved from the credential row, never
from the provider.** `buildProviderEnv` composes from `providerRuntimeBinding(provider,
resolvedRuntime)` — reading the adapter's own fields would build the *default* runtime's env
for a switched credential, putting the key in a variable the launched CLI does not read and
surfacing as "no credentials found". For the same reason `getProviderCredentialAndModel` takes
an optional runtime: a provider can hold several credentials on different CLIs, so selecting by
provider alone can return one whose runtime disagrees with the run being configured.
`resolveRuntimeForTask` scans its candidate rows in priority order and takes the first whose
`effectiveRuntime` matches the pin, rather than trusting the highest-priority row outright.

**Moonshot's models are reachable two ways from one provider.** `kimi` defaults to Claude Code
against Moonshot's Anthropic-compatible gateway (above) and declares Moonshot's first-party
**Kimi Code CLI** (`kimi`, npm `@moonshot-ai/kimi-code`) as an alternate. The two env shapes are
one pair of binding constants (`MOONSHOT_CLAUDE_CODE_BINDING`, `MOONSHOT_KIMI_CODE_BINDING`)
so they cannot drift, and a credential switches between harnesses in place instead of being
deleted and re-added — same account, same API key, same models, different harness. Choose per
credential (the CLI picker), per agent (`member_agents.model_override_provider`) or per task
(`tasks.runtime_type`).

Migration `054` re-points every `kimi_code` provider row onto `kimi` with an explicit
`runtime = 'kimi'` — explicit because those rows carried `NULL`, and `NULL` under `kimi` means
Claude Code, which would silently move a working credential onto a different CLI. Postgres
cannot drop an enum label, so `'kimi_code'` survives in `ai_provider` as an unreachable value,
and `AgentRuntime.Kimi` reuses the `kimi` label `agent_runtime` has carried since
`001_initial_schema.sql` (the original standalone Kimi runtime, retired by migration `010`;
only the provider enum needed a change, in `048`).

Three things make this runtime unlike the Claude-Code-driven providers:

- **Credential delivery is env-only via the `KIMI_MODEL_*` family.** Kimi Code deliberately
  does not read provider API keys from the shell environment; they are expected to live in
  `config.toml`. The documented exception is that family, which *is* shell-read and registers
  a temporary in-memory provider for the launch. Hezo uses it so the key stays in env and is
  never written to a file the agent can read. `KIMI_MODEL_NAME` is what activates the family,
  so it is always set and `buildProviderEnv` overrides it with the run's selected model.
  `KIMI_MODEL_CAPABILITIES` includes `image_in`. Without it the 0.30.0 engine replaced every
  image part with a placeholder string, which would break `read_project_asset`, the only path
  by which an agent ever receives an image. 2.0.2 passed an MCP image through either way when
  measured, but still reads the capability, so it stays declared.
- **`KIMI_CODE_HOME` is a real variable the CLI consumes**, unlike the Hezo-internal markers
  the Claude Code entries use in `RUNTIME_HOME_LAYOUTS`. It relocates the entire data root
  (config, `mcp.json`, credentials, per-session logs) to the per-run directory. That is the
  only isolation mechanism available — there is no `--mcp-config`-style flag — and it is also
  what makes the session-log reads below possible.
- **No token usage on stdout.** Like Grok, the `stream-json` stream carries none, so usage
  is recovered post-run by `extractKimiUsageFromSessionLog` from the per-session `wire.jsonl`
  under that home. The runner's
  `recoverOffStreamRunUsage` dispatches both file-based recoveries and scrubs the file
  afterwards (each can carry the provider credential).

**Local providers carry their endpoint on the credential, not in `staticEnv`.** Ollama and
LM Studio serve Anthropic's Messages API natively, so they reuse the Claude Code runtime
with no shim — but their endpoint is the operator's own machine and therefore cannot live in
a compile-time constant. The URL is stored per-config in `ai_provider_configs.metadata ->
'base_url'` (no new column), surfaces on `AiProviderCredential.baseUrl`
(`readConfigBaseUrl` in `services/ai-provider-keys.ts`), and is consumed in three places:
`buildProviderEnv` stamps it as `ANTHROPIC_BASE_URL` (and blanks `ANTHROPIC_API_KEY`, since
Claude Code would otherwise prefer an inherited key over `ANTHROPIC_AUTH_TOKEN`);
`providerDirectUpstreamHosts(provider, baseUrl)` adds its host to NO_PROXY so local traffic
skips the MITM proxy; and the ai-providers routes build `<baseUrl>/v1/models` for both key
verification and the live model list (`resolveCatalogEndpoint`, branching on
`AI_PROVIDER_INFO[p].local`). `encrypted_credential` is NOT NULL, so a config with no
operator-supplied token stores the runner's sentinel (`ollama` / `lmstudio`) instead.
`claudeCodeProviderUsesCustomEndpoint` returns true for them, so the Stop-hook judge and the
Claude Code subagent default track the run's selected model — the only workable choice, since
the models an operator has pulled are unknowable here. Local runs count their tokens like any
other, so budgets apply to them.

**The managed provider (`hezo_cloud`) is configured by a hosting control plane, never by a
person.** Its `AI_PROVIDER_INFO` row carries `managed` (read through `isManagedAiProvider`) and
the name "Base AI model"; the underlying model and CLI are never named to the tenant. Its one
`ai_provider_configs` row is written from the hosted config's `managedModel` block on every
boot (§ *Configuration resolution*), by `syncManagedModel` (`services/managed-model.ts`):
inserted when absent, as the default only where no row is; rewritten only where it differs, so
an unchanged boot writes nothing, and a changed key starts unheld; removed, through
`deleteAiProviderConfig` and its default hand-on, when the block is, **or while the policy
pins `managedModel: withheld`**. That pin is how a plane sells a plan on which the customer
brings their own AI: the block stays on disk, `managedModelInEffect` reads the policy inside
the call, and `followManagedModelPolicy` re-syncs the row whenever a policy swap moves what
that answers (the `onPolicyChange` listener in `config/runtime.ts`), so moving between plans
needs no restart. **The policy also restates the model itself**: `managedModelSettings` goes
over the block key by key (the model and its window always together, the headers, the body
fields, and the address only beside its key), so a plane changes the model, who serves it, or
where it is asked on every running instance by writing the file it already writes. A write that
moves the model moves every agent override on this provider with it, in the same transaction:
an override stores the model's name, and the key serves one model. A run that is starting takes
the key, the address and the model in one read of the row (`readRunCredentialRow`), so a move
that lands mid-start never sends the new key to the old address. A run in flight keeps the
environment it started with, so the plane keeps the old model admitted until those end. Removing the row, rather than hiding it, is what reaches every reader of credentials
at once. **After a re-sync the follower does what a credential route does after a change**,
since no request made this one: it signals `AiProvidersChanged` on the global
`ai-providers:global` room, so an open setup screen refetches and shows the model it now has
(the setup gate holds that subscription, not the shell, because it draws the wizard in the
shell's place), and it calls `deliverSeedBrief`, so a signup brief that was waiting for a
runnable CEO goes out when the model it was waiting on comes back. **The brief only once the
unlocked services have sent their own**: a swap landing earlier in the boot runs before the
chat recovery, which would mark that turn crashed with the brief's one send spent, and the
unlock's own send reads whatever row the swap left. Like the local runners its
endpoint rides on the credential (`metadata -> 'base_url'`), and so do its request headers
(`metadata -> 'request_headers'`, `AiProviderCredential.requestHeaders`), which the Claude Code
adapter sends as `ANTHROPIC_CUSTOM_HEADERS`, one `Name: value` per line; the plane names the
tenant in one, which keeps the tenant's requests on one host so each reads what the last
cached. Its model's window rides there too (`metadata -> 'context_tokens'`,
`AiProviderCredential.contextTokens`), and the adapter sends it as
`CLAUDE_CODE_MAX_CONTEXT_TOKENS`: Claude Code guesses a window for a model it does not
recognise, refuses a prompt past the guess without sending it, and compacts against the stated
window as against its own. So do the fields merged into every request's body
(`metadata -> 'request_body'`, sent as `CLAUDE_CODE_EXTRA_BODY`), which is where a plane names
the hosts that may answer. **A task run reads these through `selectProviderConfig` and a chat
through `getProviderCredentialAndModel`; both take them from `readConfigRequestSettings`**, since
reading them one by one is how the task path came to miss the window. The binding also sets
`CLAUDE_CODE_MODEL_CAPABILITIES=-mid_conv_system`, which has the CLI send its notes inside the
conversation as user text: a host that gathers `system` messages at the front of the prompt
otherwise caches nothing after the first one, and pays for most of a long run again on every
call. The key is the run CLI's own model credential (`ANTHROPIC_AUTH_TOKEN`), the existing
exception to the plaintext rule. The key serves one model and refuses every other, so the
binding's `runModelEnv` sets every slot (`ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`,
`CLAUDE_CODE_SUBAGENT_MODEL`) to the run's model, and `claudeCodeProviderUsesCustomEndpoint`
is true so the judge follows it too. `managed` is read in four places:
`condemnRejectedProviderCredential` returns `not_proven` without probing (the plane turns the
key off while an account is held or a box is rebuilt, and a probe would then prove a working
key dead); the routes refuse to add, edit, re-verify or delete it (`MANAGED_PROVIDER`, 409),
though it may be made the default; `listCredentialModels` lists its one model under the
provider's name, asking no catalog; and `classifyRuntimeError`, given the provider, swaps the
credit and auth advice for text that does not send the tenant to a control they lack. The
settings list draws it with only the default star, and `ADD_PROVIDER_ORDER` (typed
`AddableAiProvider`) never offers it.

### Provider config & guided sign-in

**Provider config.** `ai_provider_configs` is instance-level (shared across teams), one
row per `(provider, label)`, each inlining an encrypted credential. `auth_method`
distinguishes an **API key** (injected as env at run start) from a **subscription** blob.
Where a subscription lands is the *runtime's* property, not the auth method's: Codex's is
materialized to a per-run mount, while Anthropic's is an env var like a key
(`CLAUDE_CODE_OAUTH_TOKEN`), because Claude Code rewrites its own credentials file and cannot
be handed one on a per-run mount. `RUNTIME_HOME_LAYOUTS[...].authFileRelative` is the switch,
and its absence is what makes `buildSubscriptionMount` return null. **One api-key exception:** Codex will not
authenticate a request from `OPENAI_API_KEY` — `codex doctor` reports the variable as present
and then reports `auth mode: none`, and every request 401s — so its key is written to the same
per-run `auth.json` its subscription blob uses, in the `{auth_mode: "apikey", …}` shape
`codex login --with-api-key` produces (`RUNTIME_HOME_LAYOUTS[codex].apiKeyAuthFile`). The mount
reports `rotates: false` for a key, so the rotated-credential read-back never writes a
key-derived file back over the operator's stored value. Subscription auth is supported by
Anthropic and OpenAI. Google and xAI are API-key only in Hezo - Antigravity has a consumer
subscription (Login with Google) but its keyring-only OAuth cannot yet be delivered into a
per-run container. A config's `status` is `verified` (the healthy default —
the add flow live-verifies the credential, the Verify action persists the result, and replacing the
credential re-verifies it — each restoring `verified` on one that had gone `invalid`),
`invalid` (the provider refused it), or `revoked` (a retired provider).

**A subscription credential is asked the same live question as a key, on its own header
shape.** `AiProviderVerifyEndpoint.subscriptionHeaders` carries it (Anthropic: a bearer,
since `x-api-key` refuses an `sk-ant-oat01-…` token whatever its state and would make every
probe a false condemnation); an absent entry says this provider's subscription credential is
not a bearer at all (Codex's is a JSON auth file) and leaves it on the shape check alone.
**A verify has three outcomes, not two, and the same three for both auth methods.**
Accepted (the provider took it) writes `verified`; refused (`probeProvesCredentialDead`)
writes `invalid` and relays the provider's own reason through `refusalDetail`, scrubbed of
the credential; everything else - unreachable, the provider's own 5xx, or a subscription
with no `subscriptionHeaders` to ask with - is **unknown** and writes nothing, reported as
`checked: false` so the UI withholds the tick. Expressing only two is where this route's
bugs lived: a provider answering 500 condemned a working api key, and a Codex subscription
was written `verified` and reported valid having made no request at all.

**What a probe may conclude is deliberately asymmetric** and lives in one predicate,
`probeProvesCredentialDead`: only a 401/403 condemns. Acceptance proves nothing, because what
a *valid* subscription token does on a catalog endpoint is not assertable for every provider -
it may answer 200 or refuse the endpoint on scope while remaining good for a run. So the probe
can catch a dead credential and can never condemn a live one. This is not a fallback path:
one mechanism, one answer it acts on.

**A run that the provider refuses condemns the credential, but only on the provider's word.**
`condemnRejectedProviderCredential` (`services/provider-credential-health.ts`, the join between
the row and the catalog probe) re-asks the provider when a run's terminal verdict is family
`auth`, then writes through `casMarkAiProviderInvalid` - a compare-and-set on the value the run
*ran on*, so a credential the operator replaced mid-run is never condemned by the dead one's
failure, and an already-`invalid` row is not rewritten. The re-probe is the point: `auth` is
matched on the runtime's own error text and that match includes a bare `401`, which an agent's
failed `curl` produces as readily as a refused model call - and the credential is
instance-wide, so acting on the text alone would let one agent disable every team. On a write
the runner files `fileProviderCredentialRejectedApproval`, which `clearAgentErrorApprovalsOnRecovery`
closes on the next success like the other agent-error notices. Without this the row keeps
`verified` forever and every dispatch spends a container to fail identically.

**Guided sign-in.** A subscription credential can be minted by driving the vendor CLI's own
login inside a throwaway container instead of pasting an auth file. `POST
/api/ai-providers/subscription-login/start` acquires a container
(`services/subscription-login-container.ts`), runs the CLI under a PTY the in-container
script allocates itself (`buildSubscriptionLoginScript` in `sandbox/proc-scripts.ts`), and
registers a flow in `subscriptionLoginService`. The host polls the merged log through
`SandboxFiles` — never a byte channel, because Docker's exec has no TTY and Daytona's
redirects stderr to a file drained only on close, so a challenge printed there would strand
the flow. `GET …/:flowId` returns the challenge (URL, and a one-time code where the flow has
one), `POST …/:flowId/code` writes the operator's code to the CLI's stdin FIFO terminated by a
**carriage return** and framed as a **bracketed paste** where the log shows the prompt has
enabled that mode (`bracketedPasteEnabled`) — the paste prompt is a raw-mode TUI, where
nothing translates LF into CR, and one that groups a burst of input into pasted text takes an
unframed CR as part of the paste rather than as the return key; either way the code sits in
the prompt unsubmitted, which is what a real callback code (long enough to read as a paste)
hit. A delivered code that has not become a credential within `CODE_ACCEPT_TIMEOUT_MS` fails
the flow as `code_rejected`, since a CLI that refuses one keeps running with its error on a
screen nobody is watching. `DELETE …/:flowId` cancels. Which runtimes can be driven is `RUNTIMES_WITH_GUIDED_SIGN_IN`
(`@hezo/shared`, read by the web to decide whether to offer the button) paired with
`SUBSCRIPTION_LOGIN_DRIVERS` (the server's argv, output parsers and harvest shape); a test
asserts the two agree. Codex uses its device flow and needs nothing back; Claude Code needs
one pasted code; Google has no subscription auth at all (API key only).

**What the CLI printed is read off a composed screen, never out of the byte stream**
(`renderTerminalScreen`, `sandbox/terminal-screen.ts`). A TUI repaints only the cells that
changed, so a value reaches the log as fragments at coordinates: `claude setup-token` writes
`sk-ant-`, steps the cursor over a character an earlier frame left standing, then writes the
rest. Deleting the escapes splices the fragments together minus that character, yielding a
token of the right shape and the wrong value — which passes every shape check, is stored, and
is then refused by the provider on every run. For the same reason the script sizes the PTY
with `stty` rather than with `COLUMNS`: `script` opens a terminal that reports `0 0`, so the
CLI falls back to 80 columns and wraps both the sign-in URL and the token it mints. The
mechanics and the rest of the traps are `.dev/driving-a-cli-in-a-container.md`.

**The credential never
reaches the browser** — the moment the CLI issues it, the flow puts it through
`prepareProviderCredential`, the same shape check and live provider question a pasted credential
answers, stores it via `storeAiProviderKey`, and settles on the config id, which is all a poll
returns. It is stored by the flow, not by whichever poll reads the result, so a sign-in the
operator finished is kept even when their page never asks again. A credential the provider
refuses fails the flow as `credential_rejected` and stores nothing: a sign-in Hezo drove is not
more trustworthy than one the operator pasted, because everything between the vendor's screen
and the vault is Hezo's own reading of a terminal. Flows live in `PolledFlows` (§ Connector
storage & OAuth flows), so every exit path settles the flow before its container is released:
a managed backend's removal waits for the provider to report the sandbox destroyed, and a poll
landing in that wait still reads the outcome. A container a mid-flow crash stranded carries the
instance label, so the orphan sweep collects it. The login container
deliberately gets **no egress proxy**: a sign-in emits no `__HEZO_SECRET_*__` placeholders to
substitute, and the host it reaches is the model provider's own auth endpoint, already exempt
from MITM. There is **no MCP twin** for these routes, the same deliberate call
`routes/connectors.ts` documents — an agent cannot complete a sign-in that requires a human at
a browser.

**Editing a config.** `PATCH /api/ai-providers/:configId` is the single write behind the
settings Edit dialog and carries everything about a config: `label`, `runtime`, a replacement
credential (`api_key`, with `auth_method` / `base_url` alongside), and `default_model`, which
the Edit dialog and the inline cell selector both write (the cell writes on pick, the dialog
on save). Credential validation is shared with the
create route (`prepareProviderCredential` in `routes/ai-providers.ts`), so a replacement key
faces the same format check, subscription-blob check and live pre-flight as a new one, and a
rejected key leaves the stored one intact. All of it lands in one `UPDATE`, so there is no
window where the key rotated but the rename failed; a supplied credential also writes
`status = 'verified'` in that same statement, which is how a config the provider had rejected
becomes selectable again without a separate Verify click. A blank `api_key` means "keep the
stored credential", so a rename never requires re-pasting a key, and `base_url` is editable on
its own for the local runners. `updateAiProviderCredential` remains the narrower helper used
by the Codex refresh-token write-back, which must not touch `status` or `metadata`. Exactly **one** config instance-wide carries the
`is_default` flag — a single global default enforced by a partial-unique index
(`ai_provider_configs_single_default`); the first config added to the instance auto-takes
it, and `setDefaultAiProvider` moves it atomically.

### Model selection, pinning & effort

**Choosing the default model.** One component, `ModelPicker` (`packages/web/src/components/`),
serves all three surfaces: the providers-table cell, the Edit dialog and the last step of the
Add dialog. It owns the lazy catalog fetch (`GET /api/ai-providers/:configId/models`, enabled
on hover intent or on panel open, never on mount - a settings page with several rows would
otherwise fire a live provider call per row, and read again on every later open) and builds
the option list: a stored model the provider no longer lists, then the catalog. There is no
"let the CLI choose" row. A config always has a model: the create route sets one, `PATCH`
refuses to clear it, and `runAgent` fails a run whose agent and config name none rather than
passing no `--model` - a CLI left to choose picks whatever its release defaults to, and one
Codex upgrade moved a fleet onto a model that spends an allowance twice as fast.
Ordering is not its decision - `useAiProviderModels` sorts through `sortModelsByLabel`. The
catalog is only
listable against a stored credential, which is why the Add dialog asks for the model *after*
the create rather than in the credential form; `POST /api/ai-providers` returns the created
row (not just its id) so that step has the config without re-reading it.

`resolveRuntimeForTask` returns a `RuntimeResolution` — the runtime + provider, or a
**reason** — and has three branches. A task's `runtime_type` pin filters by
`PROVIDERS_BY_RUNTIME[runtime]` and `status = 'verified'`, orders `is_default DESC,
created_at ASC`, and takes the first row whose `effectiveRuntime` matches the pin. With no
pin, **the designated default decides**: the `is_default` row is read on its own, and one
that is not `verified` (or names a provider this binary dropped) fails the run with a reason
naming it, rather than passing the run to the next credential in line. Only when *no* row
carries the flag does the oldest verified config stand in. The failing branch is the point:
ordering `is_default DESC` across all rows lets an unusable default fall through silently, so
every agent keeps billing the previous provider with the substitution appearing in no log, no
run error and no settings badge. `agent-runner` and the chat session both surface `reason`
verbatim.

An agent's `model_override_*` (or the config's `default_model`) selects the run's model.
**How that reaches the CLI is per
runtime** (`RUNTIME_MODEL_DELIVERY`): nearly all take `--model <id>`, but Kimi Code resolves
`--model` against a `[models."<id>"]` table in its own `config.toml` — which Hezo never writes,
because the model is registered through the shell-read `KIMI_MODEL_*` family instead — so
passing the flag there fails the run outright and the id travels on `KIMI_MODEL_NAME` alone.

**Live model listing.** Every UI surface that picks a specific model — the provider
`default_model` selector and the per-agent model override — populates its options from
`GET /api/ai-providers/:configId/models`, which `listCredentialModels`
(`services/credential-models.ts`) answers live. An API key reads the provider's catalog
(`AI_PROVIDER_INFO[provider].verifyEndpoint`, normalized by `parseProviderModels`). A
subscription lists through its provider's row in `SUBSCRIPTION_MODEL_LISTERS`: Anthropic's
catalog takes the subscription token on its `subscriptionHeaders` shape; a Codex sign-in lists
from the ChatGPT backend the Codex CLI uses (`/backend-api/codex/models?client_version=`
`CODEX_CLI_VERSION`, held equal to the Dockerfile pin by `agent-cli-pins.test.ts`), so the list
is what the pinned CLI supports. Its access token is short-lived: an expired one is renewed the
way the CLI renews it and stored through `casUpdateAiProviderCredential`, which already
tolerates a run rotating the same sign-in. No model list is hardcoded. The calls are
server-initiated and go **direct** (not through the agent egress proxy).

**Pinned starting model.** A newly created config does not start on `NULL`: the create route
and the guided sign-in set `default_model` to the model the person picked, else
`initialDefaultModel` - the provider's *pin* (`services/model-pins.ts`) for an API key, and the
compile-time fallback for a subscription, whose list is not the API catalog the refreshed pin
was read from. Once per release, after unlock, `checkCredentialModelsForRelease` reads every
hosted config's live list and files one notice naming any config whose model its provider no
longer offers; migration 082 gave a model to every config that had none and its first boot
lists them (`postDefaultModelBackfillNotice`). A pin names a
**family** rather than a model (`MODEL_PIN_SPECS` in `@hezo/shared`) — `claude-opus-*`,
`*-codex`, `gemini-*-flash` — and the daily `model-pin-refresh` cron re-reads each configured
provider's catalog and moves the pin to the highest version inside that family, storing it in
`system_meta` under `model_pin:<provider>`. A family rather than "the newest model" because a
catalog mixes tiers, modalities and vendors, so an unrestricted maximum would pin an image
model or jump price tier; version comparison reads `.` and `-` alike and drops dated snapshot
suffixes, so `claude-haiku-4-5-20251001` cannot outrank a later release on a date. The refresh
**never touches an existing row** — it moves only the default offered to the next config
added — and holds the previous pin on an unreachable provider, a rejected key or a family that
matched nothing. Providers with no spec (the local runners) get no pin at all. **OpenRouter's
family is a single id**, `openrouter/auto`: a router has no version ladder inside it, and
pinning one vendor line there discards the routing the operator chose OpenRouter for, so the
refresh only ever confirms the catalog still lists that route. It exists because a hardcoded
id cannot notice its own retirement: a withdrawn one — once `gemini-1.5-flash`, the Google
stop-hook judge — 404s on every run while the hook fails open.

**Reasoning effort.** Each run resolves an `agent_effort` level
(`minimal|low|medium|high|max`) from the wakeup payload → `member_agents.default_effort` →
global `high`. Each runtime maps it natively: `claude_code` passes `--effort`, which it sends as
`output_config.effort` (no `minimal`, which maps to `low`; the prompt words it used to append
did nothing but `ultrathink`, and that left the effort on the wire unchanged); `codex` passes
`-c model_reasoning_effort=`, sent upstream unchanged (`minimal` maps to `low` and `max` to
`xhigh`, the levels its model catalog lists); `antigravity`
passes `--effort`, folding the five-level ladder onto the `low|medium|high` it accepts; `kimi`
sets `KIMI_MODEL_THINKING_EFFORT` (it has no `minimal`, which maps to `low`); `opencode`
writes `reasoning.effort` onto the run's model in its per-run `opencode.json` (see below);
`grok` steers effort through the portable prompt directive alone. It's also exposed as
`HEZO_AGENT_EFFORT`.

### Runtime adapters

**Per-runtime wiring** lives in the runtime adapters (`services/runtime-adapters/`, six
adapters in `index.ts`: ClaudeCode, Codex, Antigravity, OpenCode, Grok, Kimi). Each builds the
CLI invocation (headless prefix, prompt delivery, stream/auto-approve args), injects MCP
servers, and wires the stop-hook.

**This directory is the only place a runtime is named**, and that is the point of it. The
run pipeline holds an `AgentRuntime` it never inspects: it asks `RUNTIME_ADAPTERS[runtime]`
and gets an answer. Beyond the MCP artifacts each adapter also declares, all optional and
absent for most runtimes:

| Member | Answers | Declared by |
|---|---|---|
| `constantEnv` | env this CLI needs whatever provider drives it | Claude Code only (telemetry off, background-wait ceiling lifted) |
| `staticEnvValue` | rewrite one provider-table env value for this run | Claude Code (subagent tracks the run model on a third-party endpoint), Kimi (model name + its context window) |
| `credentialEnv` | env implied by the credential rather than a table | Claude Code (a local provider's per-install endpoint, plus blanking the key it would otherwise prefer) |
| `modelArg` | the form this CLI's `--model` accepts | Claude Code, OpenCode |
| `extraArgs` | argv no shared table can express | Grok (`--debug-file` inside its own home), Antigravity (`--add-dir` naming its working directory) |
| `recoverUsage` | usage for a CLI whose stream reports none | Grok, Kimi |
| `applyEffort` | how this CLI is asked to reason harder | Claude Code, Codex, Antigravity, Kimi |
| `backgroundTerminationMarker` | the line it prints when it exits 0 having killed unfinished work | Claude Code, Antigravity |

A task run builds its argv before it creates the task folder that is its working
directory, so `extraArgs` gets `DEFERRED_WORKING_DIR` there, and the runner swaps it for the
real path (`bindWorkingDir`) before it logs and runs the command. An adapter passes the
directory as an argv element of its own; one buried in a longer element fails the run.

An absent member means "nothing extra", never "unsupported" - the caller has a defined
answer either way, so no call site needs to know which runtime it holds. The rule is
enforced by a grep test in `runtime-adapters.test.ts`: a `=== AgentRuntime.X`, `!==` or
`case` anywhere in `packages/*/src` outside this directory fails the suite, because a branch
on a runtime compiles perfectly well and nothing else would catch it. The one allowed
exception is `claudeCodeProviderUsesCustomEndpoint`, where naming the runtime *is* the
question being asked rather than a branch in generic flow.

The same rule covers AI providers, which have no per-provider module: their quirks live as
rows in a per-provider table (`PROVIDER_RUNTIME_ADAPTERS`, `SUBSCRIPTION_VALIDATORS`,
`PROVIDER_MODEL_READERS`, `CLAUDE_CODE_JUDGE_MODEL_BY_PROVIDER`) rather than as branches.

### Per-runtime prompt notes

**Per-runtime prompt notes** (`RUNTIME_PROMPT_NOTES`, `@hezo/shared`) append a short addendum
to the task prompt for a CLI quirk the agent cannot discover from its own tool list. Composed
in `agent-runner.ts` beside the effort directive, so it reaches the prompt the same way and
is absent for every runtime with no entry.

Only Codex has one, and it is **insurance rather than the mechanism**. The competing tools are
switched off outright: `codexAdapter.build` writes `features.apps = false` as a top-level key
in `config.toml`. Codex surfaces the apps connected to the signed-in ChatGPT account as tools
in a `codex_apps` namespace, beside the MCP servers Hezo configures. They are the wrong tenant
- authorized against that account rather than the project's connection, so they answer 404 on
the project's own repos, which reads to an agent as the resource not existing and diagnoses as
a Hezo connector fault. Codex also documents that app and connector
traffic "is not controlled by the sandboxed-command network proxy or its domain allowlist", so
they are an uncontrolled egress path on top of being the wrong credentials.

`features.apps` and `apps._default.enabled` are both documented keys, so the prompt is not
the only lever. `features.apps` is preferred - it is the feature gate rather than a per-app
default, it stays a top-level key so the "top-level before any `[table]`" ordering is
undisturbed, and it does not
touch the `mcp_servers.*` tree. openai/codex#17588 reported `apps.<id>.enabled` being ignored,
but under a `[profiles.*]` section; Hezo writes top-level keys, so that report does not apply -
and it is the reason a short note is kept rather than deleted.

**The repository block names the connector, so the note is a fallback rather than the map.**
`buildRepositoryBlock` (`services/template-resolver.ts`) used to say "the `github` MCP", which
names no tool an agent can find - a connector's tools are prefixed with the CONNECTOR's name,
and that name need not mention the service. It now resolves each repo's authenticating
connector (`repos.oauth_connection_id` -> `mcp_connections`, joined with the same not-revoked
and project-or-global predicate `selectConnectorsInScope` uses, so the name emitted is one the
run actually receives) and names it in the repo line and in the generic bullets. A repo with no
connector is called out explicitly: git still works over SSH, so the absence is otherwise
invisible until an agent hunts for API tools that were never in the run. That, plus the
`[runner] MCP connectors:` line, is what turns "I cannot find the GitHub tools" from a guess
into a lookup.

**The note's identification rule has one trap worth stating.** A connector's Codex tools are
`mcp__<connector>__<tool>`, where `<connector>` is `mcp_connections.name` put through **two**
sanitizers: Hezo's `safeName` (`toml.ts`) maps to `[A-Za-z0-9_-]`, then Codex's own
`sanitize_responses_api_tool_name` replaces everything outside `[A-Za-z0-9_]` - hyphens
included (openai/codex#14605, shipped v0.116.0). Both halves have to be stated:
`register_connector` slugs are hyphenated by construction (`tools.ts`,
`.replace(/[^a-z0-9]+/g, '-')`), so a rule that keeps hyphens misdescribes exactly the
connectors agents create. The name is also operator-chosen or slug-derived and need not
mention the service - a GitHub connector may be called "Marketing" - so the note names
`list_connectors` as the mapping and `codex_apps` as the exclusion. The
`mcp__<connector_name>__<tool>` convention is already stated to agents in
`connector-registry.ts`, so the note extends existing vocabulary rather than inventing one.

AGENTS.md's preference for a structural signal over a phrase is met here by the config key; the
note survives only because that key lives in a third-party CLI. Keep the table empty for every
other runtime rather than
using it to restate `SHARED_INSTRUCTIONS`, which already reaches every agent on every runtime.

Related, and a live gap: **Codex reports no tool counts.** Only `createClaudeCodeParser`
implements `getMcpToolCounts` - Codex's session event carries no tool list, so
`heartbeat_runs.mcp_tool_counts` stays null and `list_connectors`' `tools_this_run` reads
`null` ("nothing measured it") on every Codex run. An agent there cannot confirm its
connectors' tools arrived; the run log's `[runner] MCP connectors:` line is what it has
instead.

### Prompt delivery

**Prompt delivery** (`RUNTIME_PROMPT_DELIVERY`, threaded as `HEZO_PROMPT_MODE`) has three
modes. `stdin` redirects the prompt file into the CLI — Claude Code, Codex, Antigravity and
OpenCode, the last of which reads stdin to EOF whenever it is not a TTY and needs no flag for
it. `file` has the CLI open the file itself: Grok's `--prompt-file <path>`, which triggers
headless mode on its own (`-p`/`--single` is the same flag under another name, so it is
replaced rather than added to). `arg` expands the prompt's text into one argv element — Kimi
Code's `-p`, the only runtime with no file or stdin route.

**`arg` is bounded by the kernel, and the bound is small.** Linux caps a *single* argv element
at `MAX_ARG_STRLEN` (32 pages, 128 KiB) independent of the far larger total `ARG_MAX`; past it
`execve` fails with `E2BIG` and the run dies as a one-line `Argument list too long` from `sh`,
before the CLI's `main()`. A Hezo prompt clears that on its own — `SHARED_INSTRUCTIONS` alone
is ~111 KB — so `arg` only works for a runtime whose system prompt travels out of band.
`RUNTIME_SYSTEM_PROMPT_FILE` is that route: it names an instructions file inside the per-run
home the CLI auto-loads, and when set the resolved system prompt is written there by the
runtime's own MCP injector while the prompt file carries the task body alone. Kimi Code is the
only entry (`$KIMI_CODE_HOME/AGENTS.md`, which the CLI concatenates into its system prompt with
no size cap — it warns past 32 KB and carries on). `assertPromptAcceptable` still guards what
is left: an `arg`-mode prompt over the cap fails the run with an error naming the runtime, the
size and the limit, rather than being truncated or rerouted.

**A `file`-mode runtime's flag value is part of the server-built argv**, not appended by the
wrapper. That is deliberately version-skew-safe: a packaged server pulls
`ghcr.io/hezo-ai/agent-base:latest` best-effort at startup, so it can transiently run an older
image whose bridge script knows only `arg`/`stdin` — that script falls through to
`"$@" < "$HEZO_PROMPT_FILE"` and the run is still correct, because argv is already complete.
It also means the chat session manager has to swap the path per turn: `execCmd` is built once
per session, and `turnPrompt` rewrites the conversation-keyed path into both the env and the
command.

**Both non-stdin branches redirect stdin from `/dev/null`, and must.** An exec leaves stdin
attached to a pipe nothing writes to and nothing closes, so a CLI that reads it in headless mode
blocks forever — no output, no exit, no error, indistinguishable from a slow model until the
run's deadline. Measured against a CLI that does read it: a byte-identical invocation produced a
full transcript in ~2s with stdin closed and nothing at all in 15 minutes without it. In both
branches the prompt has already reached the CLI another way, so stdin has nothing to legitimately
carry. Both copies of that logic — `PROMPT_DELIVERY_SH` in `agent-runner.ts` and the block
between the `# hezo:prompt-delivery:{start,end}` markers in `docker/scripts/hezo-run-with-bridge`
— are executed by `agent-prompt-delivery.test.ts` against a real `sh` with a real open stdin, so
a hang regression is a timeout rather than a passing string match, an E2BIG regression is an
asserted non-zero exit, and the two copies cannot drift.
Grok writes its MCP servers into a per-run `config.toml` (`$GROK_HOME`, relocated via
`RUNTIME_HOME_LAYOUTS`) with inline bearer headers, plus `[cli] auto_update=false`; shared
TOML rendering for the Codex config lives in `runtime-adapters/toml.ts`, where a hosted
server's static headers — the only way a connector's `__HEZO_SECRET_*__` placeholder travels —
go under `http_headers`, the one static-header key Codex reads (its bearer goes by
`bearer_token_env_var`). Codex ignores an unrecognised key silently, so a header rendered under
any other name never leaves the container and the server 401s at handshake with nothing else
changing; the live conformance suite injects a static-header entry beside the bearer one to
pin every adapter's key. Kimi Code splits its
configuration in two — MCP servers in `mcp.json`, the `[[hooks]]` Stop entry and
`[permission.rules]` in `config.toml`, both under `$KIMI_CODE_HOME` — and is the only adapter
whose per-server tool filter maps one-to-one onto the descriptor (`enabledTools` /
`disabledTools` are native keys). Its bearer travels by env-var name
(`bearerTokenEnvVar`), so `bearerTokenStorage` is `'env-var'` and `validateInjection`
enforces that no token reaches a file. Kimi Code's `[[hooks]]` entries accept **exactly four
keys** (`event`, `matcher`, `command`, `timeout`) and the CLI refuses to load a config
carrying any other, which would break every run on that runtime rather than just the hook.

### Stream parsing per runtime

**Grok and Kimi Code report no token usage on their streams** — for Grok the runner points at
a per-run `--debug-file` and parses the `process_conversation_turn` tracing spans
(`extractGrokUsageFromDebugLog`); for Kimi Code it reads the per-session `wire.jsonl` under
the run home (`extractKimiUsageFromSessionLog`, summing its per-request `usage.record` deltas and
reading the model from the `llm.request` record beside each, since the usage record names only
the CLI's alias). `recoverOffStreamRunUsage` dispatches both and scrubs the
file afterwards — Grok's holds the `XAI_API_KEY`, and a wire log plausibly captures the
Moonshot bearer.

**A runtime's reported error carries a retry verdict, not just a message.**
`classifyRuntimeError` returns a `RuntimeErrorVerdict` - the operator-facing sentence plus a
`RunFailureClass` - read from one `RUNTIME_ERROR_FAMILIES` table that all six parsers share
through `createJsonlParser`, which derives `getTerminalError()` and
`getTerminalFailureClass()` from the one retained verdict so a parser cannot report a message
without its class. Five families: credit/quota and auth are `Permanent`, while capacity or
overload, rate limits, and a spent subscription allowance are `Transient` and let the runner
hand the work back. **The table order is load-bearing** - the two terminal families are
tested first because they are the more specific match, so `429 ... exceeded your current
quota` stays a billing problem while a bare `429 Too Many Requests` is pacing. `server_error`
is deliberately excluded from the capacity family: it is OpenAI's catch-all and also covers
malformed requests, which reproduce exactly. This is the second entry point into the
`RunFailureClass` vocabulary `classifyRunFailure` answers for thrown failures; the two share
the type so the exec path and the parsed path cannot drift on what a retry is for.

**Codex reports a failed turn's reason on the turn event.** The `turn.failed` arm reads
`event.error`, not only the separate top-level `error` event - Codex does not always emit
both, so a reason read from that arm alone was lost and the row fell through to the
exit-code backstop with the provider's own explanation left in the log text.

**Grok's text buffer flushes at every turn boundary, not just at `end`.** Its stream carries
assistant text as `text` deltas with no `result` event, so the parser accumulates them and the
flush is the only place `finalMessage` can be captured. Consecutive `text` events are deltas of
one message, but a run has many: the next turn opens with `thought`, and tool activity arrives as
event types this parser renders nothing for. Flushing only on `end` therefore makes
`finalMessage` the concatenation of every turn - sentences abutting with no separator, since
deltas are appended raw - which the handoff net posts verbatim as one comment. Anything that
is not another `text` delta ends the message.

**OpenCode reports a tool only once, when it has finished.** Its `--format json` stream carries
no pending/running tool states: one `tool_use` event per call, arriving at completion with the
arguments and the output together on `part.state`. The parser therefore renders both lines from
that single event - `[tool]` plus `[tool-result]`, or `[tool-error]` when `state.status` is
`error` - which is what pairs FIFO in `parse-agent-log.ts` and turns the viewer's status dot
green. Emitting only the call left every OpenCode tool row showing a grey pending dot forever,
and reading the arguments off the event root rather than `part.state.input` rendered them all
as `name()`. Its `step_finish` is likewise per step, distinguished by `part.reason`
(`tool-calls` or `unknown` = more steps follow, `stop` = last), so only a terminal step renders
a `[done]` line while every step's counts are still summed - one run summary rather than a
full-width success banner between each pair of tool calls. `unknown` joined the non-terminal set
with OpenCode 1.18.21, which loops again on any finish reason it does not recognise; read as
terminal, it ended the run mid-stream and switched off the per-run token ceiling for the rest. Because OpenCode is documented to sometimes
exit before its final `step_finish` (sst/opencode#26855, #31435), the parser writes that
summary from `flush()` if no `[done]` was reached, rather than losing it with the event.

**Two OpenCode flags exist for the failure path.** `--print-logs --log-level ERROR` puts the
CLI's own diagnostics on **stderr**, leaving stdout pure JSON; the runner already relays
stderr verbatim, so this needs no parser work and costs a healthy run almost nothing. It buys
the provider and model behind a failure, which the JSON `error` event does not name and whose
message is sometimes only `Unexpected server error`. The auto-approve flag is `--auto`.
OpenCode also takes Claude Code's `--dangerously-skip-permissions`, but only as a hidden alias,
so the documented name is the one used. **OpenCode refuses an unknown argument**: it prints its
help to stderr and exits 1 without naming the flag, so a flag renamed upstream fails every
OpenCode run with no stated reason. Check the stream and auto-approve flags against
`opencode run --help` on every bump.

### Runtime timeout hardening

**Runtime timeout hardening.** Each CLI ships default timeouts that would cut off Hezo's
legitimately long agent/background work; every runtime is relaxed at its own config surface
(no exact cross-runtime env analog exists for Claude Code's `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0`).
**Claude Code** lifts the headless background-wait ceiling via that env var (in
`CLAUDE_CODE_QUIET_ENV`). **Codex** (`config.toml`) sets top-level
`background_terminal_max_timeout = 3600000` (its direct analog; default 5 min — Codex has no
`0`-means-infinite sentinel, so a large finite value is used) and per-`[mcp_servers.*]`
`tool_timeout_sec`/`startup_timeout_sec`; its built-in `openai` provider's per-stream knobs
(`stream_idle_timeout_ms`) are **not** tunable while going direct (config/`-c` overrides of a
built-in provider are silently ignored by Codex's vacant-only merge) and only drive a
reconnect/retry, not a kill, so they're left at default. **Antigravity** sets no timeouts at
all; up to 1.2.5 agy's own `--print-timeout` defaulted to 5 min and ended every longer headless
turn with "timeout waiting for response" (measured on 1.1.17), and from 1.2.6 it defaults to no
limit. **OpenCode** (`opencode.json`) sets the per-MCP-server `timeout` to
10 min. Its schema says the key defaults to 5 s; the code leaves connect and `tools/list` at
30 s and a tool call at the MCP SDK's 60 s, measured on 1.18.32 (a 65 s call fails without the
key and completes with it). Its bash tool has a non-configurable 10-min hard cap. From 1.18.27
each provider also has 5-min `headerTimeout` and `chunkTimeout` defaults; like Codex's stream
knobs they abort and retry a silent stream rather than kill the run, so they are left at
default. The retried attempt's tokens never reach the stream, and the abort prints one
`level=ERROR ... SSE read timed out` line on stderr of a run that then succeeds. The
same file carries the run's reasoning effort, since the CLI exposes no flag or env var for it:
`provider.<key>.models.<id>.options.reasoning.effort`, keyed on the run's own model as the
provider's native id (`opencodeModelKey`; `--model` is the key plus that id). OpenRouter's own
routes are native ids with the author `openrouter`, so `openrouter/auto`, the pinned default,
is keyed `openrouter/auto` and passed as `--model openrouter/openrouter/auto`; an id that
merely began with the key used to lose that author and reach OpenRouter as `auto`. OpenCode merges that entry with
its built-in models.dev catalog, and `options` passes straight to the AI-SDK provider, so the
value reaches OpenRouter's unified reasoning parameter. Hezo's effort ladder maps onto it 1:1
and never emits `none`, so every OpenCode run reasons; a run that pins no model gets no block
at all, because the models map has no wildcard key and a guessed one would configure a model
the run is not using. `RUNTIME_STREAM_ARGS` pairs it with `--thinking`, which is what puts the
resulting reasoning parts on the `--format json` stream for the log.
**Grok** (`config.toml`) raises `[toolset.bash].timeout_secs` and per-`[mcp_servers.*]`
`startup_timeout_sec` (its bash already auto-backgrounds on timeout rather than killing).
**Kimi Code** (`mcp.json`) raises per-server `startupTimeoutMs`/`toolTimeoutMs` from its 30 s /
60 s defaults; these are set per-server rather than through the global
`KIMI_MCP_*_TIMEOUT_MS` env vars so one slow connector can't be masked by a blanket override.
All values live as named constants in each `runtime-adapters/*.ts` adapter.

### The completeness stop-hook

**Completeness stop-hook.** Every run is gated by a judge that fires when the agent tries
to end its turn and **blocks** it (keeping the same headless exec alive) when it's bailing
on failing tests, calling problems "out of scope", deferring without filing a sub-task,
abandoning a plan it announced in the thread without revising it there, ending the run
with a handoff only in its final message (which is delivered to no one) instead of a posted
comment — an active @-mention or baton-passing address, or a **stative "awaiting <named
approver> sign-off" recap** that names who signs off next but posts no active mention (the
recap blocks whether the ticket is left non-terminal or marked terminal; rule 11's
own-review close-gate reaches only the terminal case) — or marking a ticket done on the
strength of its own review while an approval the thread established as required — the admin's
final approval or a named approver's sign-off — was never granted (an inherited
approval-chain requirement, distinct from an unanswered question the agent itself posted; a
rework/detour does not discharge it). It **allows** the stop when the agent is legitimately parked on
input it can't obtain itself — an `@admin` comment awaiting a reply, a `request_credential`,
or a filed hire proposal / opened approval pending an admin decision — with the task left
non-terminal; the admin's reply or resolution auto-wakes the agent (a hire resolution queues
a `hire-resolved:<id>` wakeup for the requester), so it need not spin re-reporting no work.
The rule body (`STOP_HOOK_RULES` in `stop-hook-prompt.ts`) is identical across runtimes;
each Claude Code provider has a judge-model constant (Anthropic `claude-sonnet-4-6` / DeepSeek
`deepseek-v4-pro` / Z.ai `GLM-4.7` / Kimi (its default model)), and Codex judges with the run's
own model. There is no Google constant - Antigravity ships without a judge. For the third-party Anthropic-compatible Claude Code providers
(DeepSeek/Z.ai/Kimi) the judge — and the Claude Code subagent default
(`CLAUDE_CODE_SUBAGENT_MODEL`) — instead track the run's live-selected model
(`judgeModelForProvider` / `claudeCodeProviderUsesCustomEndpoint`), falling back to the constant
only when the run pins none, so a provider model upgrade (e.g. Kimi `kimi-k2.7-code` → `k3`)
needs no code change; Anthropic keeps its stable, cheaper Sonnet constant. Every runtime's
judge is a command script (`buildJudgeScriptForRuntime` over `JUDGE_SPECS`) that sends the rules
with `STOP_HOOK_DECISION_FORMAT` first and the agent's final message alone after them, so every
check of a run shares the rules as a prefix a provider's cache can serve; each spec supplies how
the script asks its model. Claude Code's starts a `claude -p` of its own with the rules as its
system prompt and no tools, MCP servers, skills, hooks or saved session, judging with the model
the script was built with (`judgeModelForProvider` over `CLAUDE_CODE_JUDGE_MODEL_BY_PROVIDER`,
since the Stop payload names none) and inheriting the run's credential, endpoint and request
headers; it appends each check's `result` to `stop-hook-usage.jsonl`, which the adapter reads as
extra usage on top of the stream's. The CLI's own `type: "prompt"` hook is not used: it sent a
slice of the conversation that started somewhere different on each check, so a long session's
checks read almost nothing from cache. Kimi's calls Moonshot's API with the key the CLI
uses. Codex's starts a `codex exec` of its own, because a ChatGPT subscription has no API key:
`--ignore-user-config` leaves out the run's MCP servers and hooks while the sign-in still comes
from the run's `CODEX_HOME`, `--output-schema` fixes the verdict shape, and the model is the one
the Stop payload names. Its rollout lands beside the run's, so its tokens count toward the run,
and it marks its own environment so a hook inside it exits at once. Codex runs a user-config hook only when its hash is saved as trusted, and
drops an untrusted one silently, so its adapter passes `--dangerously-bypass-hook-trust` whenever
it writes the hook; without it no Codex run was ever judged. Every runtime's judge short-circuits on `stop_hook_active` — allow
the stop once the turn has already been continued once — so a persistent verdict can't loop
the same headless exec: the Codex and Kimi scripts guard it in code, and the Claude Code prompt
hook now instructs the judge to do the same.

**Kimi Code needs two substitutes to run the same judge.** Its `Stop` hook *is* blockable
(one of only three such events), but its stdin payload carries no final message, and a
`stop_hook_active` that is always false. So its `JUDGE_SPECS` entry sets `sessionLogLookup`
(read the final message from the run's own `wire.jsonl` under `$KIMI_CODE_HOME` — the same file
the usage scrape parses — as the text `content.part` loop events of the last step; the spec
carries that record shape as `finalMessageFn`, because no assistant-message record exists while
the turn is open and the earlier lookup for one never fired the judge) and
`loopGuardFile` (a `.hezo-stop-blocked` marker in that home, written before emitting a block
and checked on entry, standing in for the absent flag so the one-block ceiling is real rather
than nominal). Both are opt-in fields that stay unset for every other runtime. A block is
signalled on all three channels Kimi documents — exit code 2 (its "intentional block"; any
other non-zero is treated as a broken script and fails open), the reason on stderr, and the
decision JSON on stdout — so the verdict survives whichever channel the installed version
honours. For Claude Code the `$ARGUMENTS` placeholder is
the raw Stop-hook input JSON, which carries both `stop_hook_active` and the agent's final
message in `last_assistant_message`; the prompt points the judge explicitly at that field so a
weaker judge model (e.g. DeepSeek judging itself) evaluates the message — the text rule 10
turns on — rather than the surrounding metadata. **OpenCode and Grok are the exceptions — no
judge** (OpenCode's plugin API can't block-and-continue headless; Grok's hooks advertise
`blockingEvents: ["pre_tool_use"]` only, so its `Stop` hook is passive and can't keep the loop
alive), so both run fail-open. File-mount subscription runtimes fail open (no API key in
env); Anthropic subscription still fires via `CLAUDE_CODE_OAUTH_TOKEN`. Full per-runtime
detail is in `.dev/agent-run-hooks.md`.

**The CEO chat gets no judge.** `buildRuntimeInvocation` takes a `stopJudge` flag (default true,
threaded to `McpAdapterContext`); `chat-session-manager.ts` passes false, and each of the four
judge-carrying adapters then omits the hook **and** the script it points at together - a hook
naming a script that was never written is a broken run, not a disabled judge. The judge rules on
whether an agent is abandoning *task* work and reads only the run's final message; a chat turn has
no task, and its final message is the reply already streamed to the operator, so rules 10 and 12
(both premised on a final message reaching nobody) fire on ordinary replies and their block reason
sends the CEO chasing a `create_comment` on a task that does not exist - paid for with an extra
LLM round trip at the end of every reply, and on a block a whole extra turn. What a chat turn
genuinely can strand is caught structurally instead (see the no-wake exit check below). The
`PreToolUse` doc-write guard is unaffected either way: it is a deterministic path match, not a
verdict on whether work is finished.

**Project-doc write guard.** Project docs are database records, and every prompt layer says so
(`SHARED_INSTRUCTIONS` opens with it; the `{{project_docs_context}}` manifest repeats it naming
the Write/Edit tools), yet agents still reach for the file tools — and the failure is silent,
because `Write` to a fresh path *succeeds*: the run believes the doc is saved, the DB doc stays
stale, and a shadow copy lands in the repo. Two legs, paired the same way the stop-hook judge
and the handoff-delivery net are:

- **Blocking, per-runtime.** `doc-write-guard.ts` generates a per-run ESM script closed over the
  project's active doc slugs, shipped through `mcpInjection.files` and wired as a Claude Code
  `PreToolUse` hook of `type: "command"` matching `Write|Edit|MultiEdit|NotebookEdit`. It refuses
  a write whose basename matches a doc slug **and** which `git ls-files --error-unmatch` says is
  untracked — a repo that legitimately carries its own `spec.md` keeps writing to it. The path is
  resolved against the payload's `cwd` first, because Kimi Code passes it relative. The refusal
  names `write_project_doc`/`edit_project_doc` explicitly, and is emitted on all three channels
  (exit 2, stderr, stdout JSON). It fails **open** on any malformed payload or error: a guard that
  blocked real work would be worse than the problem. `buildClaudeCodeSettings` emits the hook only
  when the project has docs, so an otherwise-unguarded run's settings file is byte-identical to
  before.
- **Deterministic, universal.** At run completion `agent-runner.ts` reads the changed paths from
  `worktreeChangedPaths` (the `git status --porcelain` call that already ran to decide whether the
  run changed anything; its stdout was previously discarded) and warns in the run log about any
  untracked `.md` whose basename matches an active doc slug. Warn only, never auto-ingest: the
  file's relationship to the doc is a guess, and guessing wrong overwrites real work. This leg
  reaches every runtime, including OpenCode and Grok, which have no blockable turn-end hook.

### The handoff-delivery net

**Handoff-delivery net.** The stop-hook judge is best-effort — an LLM, model-dependent, and it
blocks at most once per run (the `stop_hook_active` ceiling) — so a stranded handoff is *also*
caught **deterministically** at run completion, independent of any judge. In `agent-runner.ts`,
when a run exits cleanly, the runner reads the run's final assistant message from the stream
parser (`getFinalAssistantMessage()`).

**A run that called `report_no_work` is excluded outright.** Every form below is a *handoff* the
run failed to deliver, and an agent that declared it had nothing to do handed nothing over - its
final message is a status note, and an `@admin` inside it is narration, not an ask. Delivering it
anyway posts a comment the agent explicitly decided not to write, fans it to the admin inbox on
every idle wake, and sets `produced_output`, which grades the no-op a productive run and hides
it from the no-work backoff above - on Grok, which has no judge and for which the net is the
only guardrail, on every idle tick.

Three stranded forms are handled, differently:
(1) an **active `@`-mention** (`extractMentionSlugs`) the run never posted as a comment is
delivered verbatim via `postComment` — the same insert + broadcast + `fireCommentWakeups`
path `create_comment` uses — so it fans out to the admin inbox / agent wakeup instead of
vanishing (the agent wrote an explicit, unambiguous wake; delivering it is safe). This flips an
otherwise no-op run to a success and is why the one-block judge ceiling is acceptable.
(2) a **name-only address that reads like an ask** - the unlinked bold/leading-line form
(`**slug** — … when you resume …`, the name after a short routing label like `Next step: slug — …`, or an
action-assignment heading/label line like `## Required actions for slug` — where the phrase on
the line is itself the ask signal, since the imperative list below it carries none — or a **name
bound directly to a sign-off/approval gate mid-sentence** (`awaiting slug sign-off`, `needs
slug's approval`, `slug to sign off` — the completion-report handoff that names who signs off
next but sits inside the sentence rather than opening a line, so the address-position forms miss
it; the binding is itself the ask signal) via
`detectUnlinkedTeammateAsks`, gated on directed-ask intent — an explicit request signal such as a
second-person pronoun, `please` or a `?`, or a baton-passing status line, which is what catches a
report whose closing handoff block is present but passive throughout. The baton-passing set covers
both the phrasings that name the recipient ("ready for review", "all yours", "handing this back",
"passing this to …", "take it from here") and the ones that name only the gate being waited on
("awaiting review", "for review", "pending approval", "sign-off needed") — the latter is the same
handoff with its `ready` opener dropped, and it carries no pronoun, no imperative and no `?` at
all; a bold name written for mere emphasis is never touched) — **or** the same address written in
the **passive** `@@slug` form, via `detectPassiveTeammateAsks`, which is the likelier spelling of
a closing verdict line (`APPROVED. Ready for @@marketing-lead review.`) and wakes exactly as many
people as the bare name does. Either is the wakes-no-one
trap. Both detectors skip a slug that is also actively `@`-mentioned (it already notifies) —
**except on the leading-line branch**, which asks whether the address is *marked* correctly
rather than whether anyone was notified, so only an active mention that is itself an address
(`hasActiveAddressingMention`, the same four shapes applied to the active spelling) excuses it.
Without that carve-out any throwaway back-reference elsewhere in the comment silences the
branch on the line carrying the ask, and because the stray mention lands a real inbox row the
wake receipt and the no-wake exit check both read clean. The net does **not** rewrite the
agent's words or auto-deliver it (guessing intent to force a wake overreaches). `create_comment`
already warns the agent interactively when it posts such a comment; the final-message path skips
that check, so the runner surfaces the **same warning in the run log** and leaves the handoff
undelivered.
(3) a **plain direct answer** (no mention, no ask) to whoever addressed this agent by
**replying to** or **@-mentioning** it — the "give me the link" case, and the review-handoff one
where a teammate `@`-mentions a reviewer and the verdict ends up only in the final message. When
the run was woken by a `WakeupSource.Reply`/`Mention` and posted no comment of its own on the
task, the final message is delivered verbatim as a reply threaded under the waking comment
(`postComment` with `parentCommentId`), flipping the no-op run to success. A human/admin
author qualifies on either wake source; an **agent** author qualifies only via `Mention`, so
routine agent-to-agent reply chatter is still excluded. That split is also the loop guard, and it
is structural rather than heuristic: this branch only runs when the final message carries no
active mention, so an auto-delivered comment can never produce a `Mention` wakeup —
`fireCommentWakeups` will at most fire an explicit *reply* wakeup on it, which arrives as
`Reply`-authored-by-an-agent and is skipped. Two agents therefore cannot auto-deliver back and
forth. Runs on **every** runtime including OpenCode and Grok (neither of which can host a judge).

### No-wake exit check & wake receipt

**No-wake exit check.** The net above and the advisories below all classify *text*, so each new
phrasing that strands a handoff needs new vocabulary. Sitting after the net is one check that
reads no prose at all and asks a question the system can answer from its own state: did this run
end having woken **nobody**, on a task it left **non-terminal**, after **naming a teammate** in a
form that notifies no one? That combination is what a stranded handoff *is*, whatever words
carried it. It also covers a structural hole neither other layer reaches - the net only inspects
the run's **final message**, and `create_comment` only inspects **one comment at a time**, so
nothing looked at what a run achieved in aggregate, which is exactly where a passively addressed
ask posted as a comment lives. "Did this run wake anyone **on this task**" is derived from the
run's own comments: an active `@`-mention, or a `parent_comment_id` reply that wakes the parent
author.

That alone was not the whole answer, because a run notifies people without writing anything a
thread can show. `create_task` with an assignee, a reassignment, and a `blocked_by` edge the
cascade releases all wire a wake on the *recipient's* task, and `SHARED_INSTRUCTIONS` explicitly
tells an agent to write `@@<slug>` rather than mention them again in that case - so a run that
routed work exactly as instructed was reported as having stranded it. `agent_wakeup_requests`
therefore carries `created_by_run_id` (migration `065_run_health.sql`, nullable, no backfill,
partial index), stamped on all three of `createWakeup`'s write paths: the insert, the coalesce
`UPDATE`, and the idempotency-key early return that writes no row of its own. `wakeIfReady` stamps
it on the deferred-to-queued flip too, since that notify path creates nothing at all.

`resolveRunStructuralWakes` reads those back and drops every named teammate the run notified that
way. The credit is **run-wide**, not per task, because such a wake lands on the recipient's task
and never on the one being judged. Mention and reply wakes are excluded from it even though they
carry the same run id: those land on the task whose thread carried them, where the per-task rule
above already judges them, and crediting them run-wide would let an `@`-mention on one task excuse
a handoff stranded on another - the exact hole the per-task scoping closes. `createTask` and the
two run-reachable `wakeAgentIfAssigned` call sites **await** their wakeup rather than leaving it
fire-and-forget, because this check reads it back at the end of the same run.

The aggregate is **per task, not per run**. A run comments on whatever tasks it touches, so answered
run-wide the question lets a run that woke a teammate on its own task strand a handoff in a comment
on a *different* task and still pass clean. Each task the run commented on is judged on its
own comments, its own wakes and its own status, and the warning names that task. The run's own task is always judged, since a
handoff stranded in the final message has no comment behind it; conversely the final message counts
as outward-facing on that task only, being addressed to no other task's thread. Every touched task
is read in one query, and `resolveWarnableSlugs` is memoized per distinct `team_id` - one call in
the ordinary single-team run, and correct for an HQ agent commenting inside another team's project.

Warn-only, per the standing posture that the system never fabricates a wake from a
non-`@` signal. It fires on attribution-only runs too, which is the accepted cost of having no
vocabulary - the run-log wording says so, and a run log is the cheap place to over-report.

**The same check runs for CEO chat turns**, where it is the *only* layer looking for a stranded
handoff: the net and the run-side check are both on the task-run path, which a chat turn never
takes, and the chat has no completeness judge. Detection is shared - `detectNoWakeExits` in
`comment-wakeups.ts`, with `formatNoWakeExitWarning` giving both callers one wording - and three
things differ. **Only the turn's comments are judged, never its reply**: the premise that makes a
handoff in a final message stranded is that the message reaches nobody, and a chat reply is the
delivery. **The turn's comments are found by author and time** (`author_member_id`, `created_by_run_id
IS NULL`, created since the turn's assistant row), because a chat session authenticates against
`chat_sessions` and so has no run id - a sibling conversation's concurrent turn can therefore be
attributed here too, which duplicates a warning but never invents one; `idx_comments_author_created`
(migration 058) serves the lookup. **The finding is reported as a `system` chat message**, not a log
line, because unlike a run it has two readers who can act: the operator sees it in the thread, and
the CEO reads it back in the next turn's window (system rows ride `loadActiveWindow`) and can post
the mention it missed. It runs only on a turn that completed, mirroring the runner's `exitedClean`
gate, and after `finalize`, so the operator never waits on it.

**Wake receipt.** Every `create_comment` / `update_comment` result carries a `wake` object:
`woke` (the teammate slugs the write actually notified - an active `@slug`, `admin` for the inbox
fan-out, or the reply target) and `named_not_woken` (roster teammates the text names without
notifying them - a passive `@@slug`, or a bare/bold name in an addressing position). It is built
by `fireCommentWakeups` itself, recorded at the points wakeups are created, so a receipt can never
drift from the delivery it describes; `buildWakeReceipt` completes it against
`resolveWarnableSlugs`. This is the structural complement to the advisories: they guess whether an
author *meant* to ask someone, while the receipt reports what the write *did*, and so stays true
for phrasings no detector recognises. It brings the agent-facing write path to parity with the web
composer, which has always shown human authors a live "Wake:" preview. `SHARED_INSTRUCTIONS` tells
agents to check it after any comment that hands work over.

**An active `@admin` raises an inbox row only when it asks for something.** `findAdminAsk`
(`lib/mentions.ts`) judges each mention by what surrounds it, and skips two shapes: the object of an
act of contacting that is only reported ("did not re-ping @admin"), and a mention named as a noun ("the
@admin mention in TASK-7"). Only verbs of contacting count, so "cannot ship without @admin approval"
still asks, and a sentence that could be read either way asks. One live ask in a comment is enough. A
line that only copies the admin in ("cc @admin") raises a row, but is never shown as the question while
the comment holds a real one. Removing the ask with `update_comment` withdraws its unseen rows
(`withdrawAdminMentions`), and a final message whose `@admin` is skipped leaves a note in the run log. A skipped `@admin` is listed under
`named_not_woken` with a warning, so an agent that did mean to ask can see it and ask again. A
comment that does reach the inbox returns the line shown there as `wake.admin_sees`, with a warning when
that line is too short to say what to do and to what (`isUnclearAskLine`).

**Comment-write mention advisories.** Upstream of the net, `create_comment` / `update_comment`
run a set of best-effort, non-blocking checks over the posted markdown and return their findings
to the agent in a `warning` field on the already-persisted result. They **never rewrite the
comment** — the agent fixes it in place with `update_comment`. The checks (all in
`lib/mentions.ts`, scoped by `resolveWarnableSlugs` = the task team's roster + HQ + `@admin`,
minus the author): `detectUnlinkedTeammateReferences` (a teammate addressed by bold/bare name,
which notifies nobody), `detectPassiveTeammateAsks` (a `@@slug` address that should have been
active), and `detectNarratedActiveMentions` — the inverse failure, where an **active** `@slug` is
used to *describe a mention living in another comment* ("the @admin mention in TASK-7#comment-9")
and so fires a real wake here instead of pointing there. The offered fix for that one is
**backticks**, not the passive form: `@@admin` renders as the bare word `admin` and loses the
token being quoted, while `` `@admin` `` keeps the literal text inert. Because the sibling
backticked-entity check would otherwise tell the author to un-backtick exactly that token,
`detectQuotedMentionTokens` subtracts backticked-and-narrated slugs from its candidates, so the
two advisories can never contradict each other.

**GitHub reference advisory.** `detectUnlinkedGitHubReferences` (same module) flags a pull
request or issue named by number (`PR #12`, `issue #12`, `owner/repo#12`) or a commit SHA written
anywhere outside a markdown link, a URL or a fenced code block, so the agent rewrites it as a link
to its full URL. Inline code does not exempt one: a SHA in backticks is the usual unlinked form. It
is pure text, with no roster or DB read. A bare `#12` is not flagged (it is as often a list
position), and a SHA counts only right after a word that names it (`commit`, `SHA`, `head`,
`merge`) - without that gate every container id and file hash would warn. It runs on both comment
writes, and through `withReferenceWarnings` (together with the backticked-entity check) on
`create_task`, `create_tasks`, `update_task` and `update_goal_progress`.

**Task-quality advisory.** `create_task`, `create_tasks` (per item) and `update_task` return advice in
the same `warning` field when an agent writes a task that is hard to pick up. The text rules are
`lintTask` (`@hezo/shared`, `tasks/lint.ts`): no description, a title too long to scan, or one that
names an action and nothing it acts on. The rules that need the board are in
`services/task-lint.ts`: a title naming a task that really exists, a matching title already open beside it
(`isSameTopic`; titles naming different tasks are different work, and of two in one batch only the later
is flagged), and a sub-task that waits on a task above it, which can never start, checked for the
sub-tasks of a moved task too. `add_task_blocker` reports that last
one to any caller. An update is judged only on the fields it changed. Nothing here refuses a write.

`detectPassiveTeammateAsks` gates its forms differently, because they differ in
how ambiguous they are. A **leading-line** `@@slug — …` (including one behind a routing label,
`Next step: @@slug — …`) is flagged **unconditionally, with no ask gate**: opening a line with a
teammate reference and a separator is the *address* shape, and the address shape is reserved for
active mentions — a reference you only mean to make belongs inside a sentence. This is what
catches `@@admin — release is done.`, which is asking the admin to register the fact but carries
no pronoun, no `please` and no `?`, so no ask gate could see it. An **action-assignment line**
(`## Required actions for @@slug`) is likewise self-gating - the phrase on the line assigns the
work. A **name bound directly to a sign-off/approval gate** (`Ready for @@slug review`, `awaiting
@@slug sign-off`, `@@slug to approve`) is the mid-sentence case every address-position form
misses, and it is the shape a review verdict ends on: it shares `hasNameBoundSignoffGate` with the
bare-name detector, so `Ready for marketing-lead review.` and `Ready for @@marketing-lead review.`
warn alike rather than the `@@` spelling being a way around the check. Those three are **fast
paths, not the whole check**: underneath them sits a **position-independent** gate - any `@@slug`
whose *own sentence* reads as a directed ask (`readsAsAsk`) and does not merely cite the teammate
(`isPurelyReferential`) is flagged wherever the token sits. That general rule is what keeps this
detector off a treadmill of *positions* - an unbounded set, and one consulted ahead of the ask
signal, so a mid-paragraph `@@equity-analyst — please mark INV-86 done.` warns nowhere while
the strongest signal in the vocabulary sits four characters away. It is safe for the passive
form specifically because `@@slug`
is deliberate mention syntax naming exactly one teammate: there is no "the word happened to
appear" failure mode, so position proves nothing the token has not already proved. A **bare** name
does have that failure mode, which is why `detectUnlinkedTeammateAsks` still requires an address
position. The gate subsumed the former emphasised-`**@@slug**` branch at a tighter scope
(sentence, not paragraph, so a `you` in an unrelated sentence can no longer pull an attribution
into an ask). `isPurelyReferential` is the one place spending vocabulary is principled: the
ways to *ask* are unbounded, but the ways to merely *refer* are few and grammatically marked -
a preposition in front (`per`/`as`/`by`/`from`/`via`), a possessive, or a past-tense reporting
verb behind - so enumerating the safe set is finite work where enumerating the unsafe set is
not. `SHARED_INSTRUCTIONS` teaches the matching rules: an active
mention's shape is a line opening `@<slug> - ` then the ask, several recipients get one such line
each, a line never opens with `@@<slug> - `, and a baton-passing handoff ("ready for review") is
an ask however stative its grammar.

---

## 7. Credentials, egress & secrets

The core invariant: **an agent references a secret by placeholder, never by value.**
Wherever it would write a secret it writes `__HEZO_SECRET_<NAME>__` (grammar in
`lib/credential-placeholder.ts`, shared by the proxy, `request_credential`, and the admin
secrets route so a creatable name is exactly a substitutable name). The threat model
assumes the agent itself may misbehave; the egress proxy is the choke point.

**A run's own plaintext values are masked out of its log.** The model-provider credential
(the red-line exception; every string inside it when it is a JSON blob), the run JWT, the
egress-proxy token with its Basic form, and the signing-bridge token are each registered
with the run's `SecretMasker` (`lib/secret-masker.ts`) where they are minted. The masker
rides `LogStreamConfig.masker`, so `LogStreamBroker.emit` replaces every registered value
with `***` before the text is buffered, broadcast or persisted - stored chunks, live frames
and the replay snapshot all derive from masked text. A value split across two chunks is
caught: the masker holds back only a tail that is itself the start of a registered value,
and `end()` releases it, masked when four or more characters long since nothing can complete
it any more. A credential is registered with its trimmed form too: a key saved with a stray
newline still works over HTTP, but tool output collapses the whitespace around it. The
invocation line, every run-row `error`, `RunResult.stderr`, the comment the handoff net posts
from the final message, and the provider-refusal inbox reason go through the same masker. It
matches exact values of 12 or more characters only: a token the CLI refreshes inside the
container, a fragment the output itself truncated, and a short local-runner token are not
masked. Logs stored before this are unchanged.

**Chat turns mask and scrub the same way.** Each turn's allocation carries its own
`SecretMasker` (the credential, re-registered on a rotation; the session JWT; the egress
token forms; the bridge token). Streamed deltas go through `push`, since token-sized deltas
can split a value, and the held tail is sent as the last delta; the stored and broadcast
reply, its error, the channel delivery and the auto-title come from the masked copy. A turn's
runtime home is keyed by the turn (`homeId` on `buildRuntimeInvocation`), never shared with a
sibling turn of the session, and `teardownTurn` removes it with the token-bearing home config
files and the tunnel config through `scrubRunArtifacts`, the helper the task run's cleanup
uses too.

**Secrets.** `secrets` rows are AES-256-GCM ciphertext plus `allowed_hosts` (e.g.
`['api.stripe.com']`, `*.googleapis.com` wildcards) or the `allow_all_hosts` escape hatch.
Entries are normalized on every write path through `normalizeAllowedHosts`
(`lib/credential-placeholder.ts`, beside the grammar it has to agree with): scheme,
userinfo, path and port are stripped to the bare lowercase host the proxy actually
compares against, since the matcher strips the port from the CONNECT target first — so an
entry stored as `https://api.stripe.com:443` would otherwise match nothing, silently and
with a 403 that reads like a scoping decision.
They are **instance-global** — `name` is globally unique and the egress proxy resolves the
placeholder by name with no project context — bounded per-secret by `allowed_hosts`. The
master key (§ 10) decrypts at request time.

**One matcher for `allowed_hosts`, in `@hezo/shared`.** `hostMatchesAllowedHosts` decides
both "may a secret be substituted into a request to this host" (the proxy) and "must this
host go through the proxy at all" (the tunnel's split routing, § Container tunnel) — the same
question, so deliberately not two functions. Rules: an exact host matches itself;
`*.example.com` matches subdomains and **not** the apex (the TLS-certificate convention, and
what the connector registry assumes when it lists `sentry.io` *and* `*.sentry.io`); matching
is case-insensitive. Three copies had grown and two used a leading-dot syntax instead, so a
credential scoped to `*.datocms.com` matched nothing on the tunnel side: the container
connected direct, past the proxy, and the placeholder reached the provider unsubstituted -
failing as a 401 with nothing naming the cause. The in-container client
(`docker/scripts/hezo-tunnel`) cannot import the shared function and carries a hand-written
copy, exercised as the real script over real sockets in `sandbox-tunnel-client.test.ts`.

The decrypted vault is **cached in server memory** rather than re-read and re-decrypted per
request. `loadAllSecrets` runs for every proxied request carrying a placeholder — every MCP
call an agent makes — and cost two queries plus an AES-256-GCM decrypt of the whole vault
each time, on the one serialized database handle. Invalidation has three layers on purpose:
every path that writes `secrets` calls `invalidateSecretsVault()`; the cache is dropped
whenever the master key changes state, so decrypted material never outlives its unlock; and
a short TTL means a write path that forgets the first degrades to seconds of staleness
rather than a permanent stale read. Concurrent misses share one load. The values live only
in server memory on the proxy path, exactly as they did transiently before — nothing here
is reachable from an agent run, so the red line is untouched.

Connectors, by contrast, are project-scoped
(`mcp_connections.project_id`, NULL = global); a credential does **not** follow its
connector's scope (moving a connector between scopes leaves its credential untouched).
Instead the credential *name* carries the project signal (see the API-key row below), so a
global credential list stays legible.

**Connector ↔ credential relationships.** The admin credentials list (`GET /api/credentials`)
returns, per credential, the `connectors` that use it (matched via `api_key_secret_id`, the
connector's OAuth access token, or a `__HEZO_SECRET_*__` placeholder in the connector's `config`
naming it - a hosted header, or a local server's env/args, via `connectorSecretNamesSql`); the
connector lists return the reverse `credentials` array, and the delete guard counts all three.
The web surfaces render each as an indented, deep-linked sub-list under the other (credentials
page ↔ `/settings/connectors`, connector pages ↔ `/settings/credentials`, both via a
`?focus=<id>#<id>` anchor). A credential in use by ≥1 connector cannot be deleted — `DELETE
/api/secrets/:id` returns `409 IN_USE` and the UI disables the revoke control with a tooltip;
remove the connector(s) first.

**Acquisition.** An agent calls the `request_credential` MCP tool (`name`, `kind`,
`allowed_hosts`, human `instructions`, `confirmation_text`). `CredentialKind` =
`api_key | ssh_private_key | github_pat | oauth_token | webhook_secret | other`;
HTTP-auth kinds **must** pass `allowed_hosts` or the tool rejects the request. This posts
a `credential_request` comment with a paste form; on submit the server encrypts + stores
the secret and fires a `credential_provided` wakeup so the agent retries. A pasted value
replaces a secret already stored under the requested name; the stored hosts stand unless the
person sends hosts on the form, so the agent's card never re-points a stored credential. A
confirmation carries no value and links a stored secret of that name untouched.

**Egress proxy** (`services/egress/`). A per-run HTTPS **MITM** proxy is the only path to
substitution — there is **no fall-through**; if it can't bind, the run aborts
(`EgressProxyUnavailableError`). On first boot Hezo generates a per-instance RSA CA
(`<dataDir>/ca/`, cert world-readable, key host-owner-only) that both signs per-host leaf
certs and is **written into every container through `SandboxFiles`** at provision, then
installed into the trust store by `update-ca-certificates` and additionally handed to Node
via `NODE_EXTRA_CA_CERTS`.

Anything a container needs the *bytes* of goes through that file seam; a `host:container`
**bind** is a Docker primitive that can only ever mean "this directory exists" - a managed
backend has no host to bind from, and Daytona's adapter renders a file bind as its parent
directory alone, leaving `NODE_EXTRA_CA_CERTS` naming a missing file and
`update-ca-certificates` installing nothing. The blast radius is wider than Node: curl, git,
Codex and Grok read only the system store (see the `CURL_CA_BUNDLE` note below), so every
proxied TLS call fails on an unknown issuer, on one backend, with nothing naming the cause.

**`CURL_CA_BUNDLE` and `GIT_SSL_CAINFO` are deliberately not set**, for the same reason
`SSL_CERT_FILE` is not: they **replace** the trust bundle rather than adding to it.
That is harmless only while every TLS peer is the MITM proxy. Under the tunnel's split
routing, where an agent reaches ordinary public hosts directly, curl or git talking to one
would check a real public certificate against a bundle holding only the Hezo CA and fail.
The system trust store carries the CA for them instead, so both kinds of certificate
verify.
Unlike the CA cert (deliberately world-readable so any in-container uid can read it), the
per-run runtime config and subscription-credential files the server writes into the
`/workspace` bind mount stay `0o600`/`0o700` and are instead **chowned to the container
run-user** (see § Containers & worktrees) so the deprivileged agent CLI can read them
without exposing secrets to other host users.
Per run, the agent's container gets `HTTP(S)_PROXY=http://run:<token>@127.0.0.1:<tunnelPort>`
with `NO_PROXY` carving out loopback (where the Hezo MCP endpoint and signed asset URLs also
arrive) and the LLM provider host (LLM traffic goes direct — credentials are env-injected, and
MITM breaks some Anthropic-compatible APIs). The front proxy and the ssh-agent TCP bridge bind
`127.0.0.1` and **only** `127.0.0.1`: the sole thing that dials either is the host-side end of
that run's tunnel, running in this process. A container reaches them on its own loopback
through the tunnel, never by routing to the host, so there is no bind interface to choose and
no firewall rule to open (§ Container tunnel).

**Per-run caller auth.** Because the proxy binds an address any co-resident host process
shares, each run's proxy also mints a
16-byte token (mirroring the ssh-agent bridge) and requires it as `Proxy-Authorization: Basic
run:<token>` on every plain request and CONNECT — verified constant-time (`timingSafeEqual`),
missing/wrong ⇒ **407**, and stripped before the upstream re-request. The CONNECT 407 is
flushed with `end()` and carries `Connection: close`, because a client may legitimately probe
before it authenticates: git sets libcurl's `CURLOPT_PROXYAUTH` to `CURLAUTH_ANY`, so its
first CONNECT is unauthenticated and it reads the 407 to learn the scheme. Announcing no
connection management told it to retry on a socket the proxy had already destroyed, which
surfaced as `Proxy CONNECT aborted` on every clone. The token rides the
`HTTP(S)_PROXY` URL userinfo, so each runtime's standard proxy handling sends it with no
per-runtime change. This closes the gap where any process reaching the proxy port could drive
substitution for another run; it does not weaken the red line — an unauthenticated caller only
ever ships the *unsubstituted* placeholder, which fails upstream, never a real secret. Auth is
on by default and can be disabled with `--no-egress-proxy-auth` / `egress.proxyAuth: false`
for a runtime whose HTTP client can't carry proxy credentials.

**Egress MTU.** Containers reach the internet through the host's default-route interface via
NAT but otherwise inherit Docker's 1500-byte bridge MTU. On a host whose egress is a VPN/mesh
tunnel (WireGuard, NordVPN, Tailscale — commonly 1420) a full-size packet then black-holes at
the tunnel: the TLS/SSH handshake (small packets) completes, but a bulk transfer — a
`git fetch` pack — stalls mid-stream. Provisioning detects the egress-interface MTU
(`detectHostEgressMtu`, via `ip route get` so a policy-routed VPN table is honoured, not just
`/proc/net/route`) and, when it is below 1500, pins the container link MTU to it — adding
`CAP_NET_ADMIN` and running `ip link set dev eth0 mtu <n>` right after start (the base image
ships `iproute2`; `/sys` is read-only in a container so netlink, not a `/sys` write, is
required). Normal (≥1500) hosts are untouched — no capability, no MTU change.

**No connectivity preflight, and no run-time connectivity gate.** Both covered one failure: a
container that could not reach the host's egress proxy over a bridge→host path native-Linux
Docker silently dropped. There is no such path - the proxy is on Hezo's own loopback and the
container reaches it through the tunnel - so there is no probe, no auto-rebind of the bind
host, no run/chat abort gate and no `--container-bind-host`. A tunnel that cannot be
established fails the run directly, with the error from the exec channel.

For each request the proxy terminates TLS, matches placeholders **in the URL, the headers,
and - whenever it buffered one - the request body**, loads the named secret, verifies the
host against `allowed_hosts`, substitutes, and forwards. **Request bodies** are forwarded byte-for-byte by default and never buffered —
except a narrowly-gated path for secrets a human has opted into body substitution
(`secrets.allow_body_substitution`): a `POST`/`PUT`/`PATCH` with an uncompressed
`application/json` body and a fixed `Content-Length` ≤ 8 KB is buffered, has its placeholders
substituted, and is forwarded with a recomputed `Content-Length`. Everything else — larger,
non-JSON, compressed, chunked, or streaming bodies (SSE, Streamable-HTTP MCP) — streams
through untouched, so long-lived connections are never held in memory. Body substitution
still enforces `allowed_hosts`. A body placeholder for a secret without the opt-in is
never substituted: it forwards as literal text when the same credential already rides a
header or the URL of the request (the placeholder quoted as content), and is rejected when
the body is its only route. This exists for APIs that take credentials in the body, such as a login
POST that returns a token (the agent then uses that token via the `Authorization` header).
Failures are explicit HTTP errors returned to the agent: `unknown_secret` (400),
`secret_not_allowed_for_host` (403), `secret_not_allowed_in_body` (403), `body_too_large`
(413), `secrets_unavailable` (503, master key locked).

**An MCP `tools/call` sits inside that buffering window**, being a POST of small
fixed-length `application/json` - so every tool-call payload an agent sends is scanned,
and a placeholder written into a *tool argument* as literal text (a GitHub comment quoting
connector config, a doc, a test fixture) looks identical to a credential the agent meant
to send. The two are told apart structurally rather than by inspecting the prose - headers
and the URL are substituted **before** the body, so `secretsUsed` already records whether
this same secret is on the wire by a route the proxy supports. Already delivered means the
body occurrence is quotation, and it **forwards unchanged**: a placeholder is not the
secret, and refusing here turned agents documenting their own connector setup into
recurring 403s that read as infrastructure failures (production hit it across every
runtime, clustered on the tasks whose threads quoted the placeholder). Not delivered means
the body is the request's only route for the credential, which still refuses loudly -
forwarding would ship an inert placeholder that 401s upstream with nothing naming the
cause. Neither refusal message spells the delimited placeholder: agents quote error text
into comments and threads, so a message carrying the literal seeds the next refusal.

**It also says WHERE.** `locatePlaceholder` (`substitution.ts`) walks the parsed body and
reports the dotted JSON path of every occurrence (`params.arguments.body`), falling back to
byte offsets when the body is not JSON. Position only - a placeholder is not the secret, and
no surrounding content is ever included. This exists because the caller often did not write
the body: an MCP client assembles its own JSON-RPC envelope, so "remove that literal text
from the body" names nothing an agent can act on and gives no way to learn which layer put
it there. A real Codex run lost itself to exactly that.

**And the run notice reads the reason.** `substitution_failed` covers several unrelated
rules, so `describeRecheck` routes through `substitutionRemedy(event.reason)` rather than
offering one suggestion for all of them. The single old sentence told every case to check
the secret's allowed hosts, which for the body rule is the one thing already known to be
correct - the same run above was sent to a setting that could not be its cause.

**Destination guard** (`services/egress/net-guard.ts`). The proxy runs in the **host's**
network namespace and will dial whatever an authenticated caller names, so it refuses
targets that resolve to loopback / unspecified / link-local (incl. `169.254.169.254`) /
RFC1918 / CGNAT / IPv6 `::1`, `fe80::/10`, `fc00::/7`, and every IPv6 form that carries one of
those IPv4 addresses (mapped, compatible, translated, NAT64). IPv6 is decided on the parsed
groups, never the spelling: `URL` writes `[::ffff:127.0.0.1]` back as `[::ffff:7f00:1]`.
Without it, a run holding the proxy token could `CONNECT 127.0.0.1:5432` and reach
Hezo's own API, its database, or any host-bound daemon; `NO_PROXY` is a client-side hint
the agent controls, not an enforcement point. Enforcement is by **resolved address**, not
by name: `forward` calls `resolveGuardedAddress(host)` and then **dials the address it
returned**, so a hostname pointing at a private address (`evil.example.com A 127.0.0.1`)
fails there and the socket connects to exactly the address that was checked (no TOCTOU).
Because the dial target is then an address, the upstream request restates `Host` from the
original name and passes it as `servername`, so TLS still validates against the name.

That is deliberately **not** the request's `lookup` option, which is the obvious way to
write it and is unusable on Bun (`.dev/bun-issues.md`, which owns the symptoms and the
open reports). Such a defect is production-only because the guard is skipped when
`allowPrivateTargets` is set, which every suite in the repo used to set; `conformance/git.ts`
exempts its loopback fixture by `selfEndpoint` instead, so its real-host legs run the guarded
path.

CONNECT and plain requests also take a
synchronous pre-check on IP literals and `localhost`, so a blocked tunnel never mints a
leaf cert. **One exemption:** Hezo's own endpoint (`host.docker.internal:<serverPort>`,
matched on host *and* port by `isSelfEndpoint`) — it is already in the run's `NO_PROXY`
so it should never arrive here, but `NO_PROXY` is a client-side convention and a runtime
that ignored it would otherwise lose its whole tool surface; the run already holds an
agent JWT for exactly that endpoint, so this grants nothing new, and the port match keeps
`host.docker.internal:5432` refused. Off-switch: `--egress-allow-private-targets` /
`egress.allowPrivateTargets`, for an operator whose MCP server or git remote is
genuinely on the LAN. The proxy's own MITM bridge dials loopback directly (`netConnect`),
not through this path, so it is unaffected.

**The same guard on the server's own fetches** (`guardedFetch`, `services/egress/guarded-fetch.ts`).
Some tools make the **server** fetch a URL an agent named, or one a remote server named in
reply: `fetch_skill_file`, `test_connector`, the connector probe (`discoverConnectorMethods`,
reached from `add_connector`), and the OAuth discovery, DCR and token calls a connector's
URL leads to. The server runs on the host, so an unguarded `fetch` there would hand an agent
`http://169.254.169.254/metadata/v1/user-data` (on a provisioned box, the boot document and
every credential in it) or anything else on the host's network. `guardedFetch` applies
`isBlockedEgressAddress` the same way the proxy does (resolve, refuse, dial the checked
address with `Host` and `servername` from the name), follows redirects by hand so every hop
is checked, and drops `Authorization` on a cross-origin hop. `allowPrivateTargets` lifts it
together with the proxy guard. Device-flow endpoints come from the bundled provider registry
and the in-container MCP CLI already goes through the proxy, so neither uses it.

**Routing to the proxy is env-var convention, not enforcement.** `HTTP(S)_PROXY`/`NO_PROXY`
are set per run, but the container gets no `NetworkMode` restriction and there are no
firewall rules, so an agent can unset them and egress directly. That is **fail-closed for
secret values** — a direct request carries the unsubstituted placeholder, which is inert
and simply fails upstream — but it does bypass the MCP method allowlist
(`mcp-method-guard.ts`), the destination guard above, and all egress visibility. Closing
it properly means a container network namespace plus firewall rules; until then the
substitution red line, not the routing, is what the guarantee rests on.

**No egress audit.** The egress proxy does not record per-request audit rows, and secret
values are never written to logs regardless — including the **substituted** request path.
A placeholder in a query string becomes a live credential in `upstreamPath`, so the
failure logger is handed the **pre-substitution** path instead (`UpstreamTarget.path`),
which still carries `__HEZO_SECRET_<NAME>__` and is inert. Guarded by a Bun-tier test that
forces an upstream failure with the placeholder in the query string. There is no "Outbound
traffic" tab and no per-credential "last used"/"use count" stat on the Credentials page: one
`egress_request` `audit_log` row per substitution floods the project Activity feed with
per-request noise. Any `egress_request` rows left in older databases are filtered out of the
activity-log reads (`routes/audit-log.ts`) rather than deleted.

**One structural signal, not an audit.** The proxy is the only thing that sees both a run's
request to a hosted connector and the upstream's answer, so it reports one thing:
`RunProxyScope.onConnectorRejection`, fired when a request aimed at a connector (host:port
from `loadMcpHostBindings`, attributed to a connector by `connectorForPath`) is answered
401/403 by the upstream, could not have its placeholder substituted (`unknown_secret`,
`secret_not_allowed_for_host`, a locked vault), or never reached an upstream at all
(`onUnreachable`, only when no response headers were sent and the run is not tearing down).
The event carries the connector, the status, the reason and whether the request carried a
placeholder before substitution — never a value — and fires once per connector and credential
shape per run (`reportedRejections`; the chat resets it per turn since its proxy spans a
session). The proxy's own answers (`mcp_method_not_enabled`, `target_not_allowed`,
`body_too_large`, `dns_failed`) are not the connector's and are not reported. What the callers
do with it: `reportConnectorRunRejection` (`services/connectors/run-rejection.ts`), the caller
supplying only a sink for its two sentences (a task run's `[runner] WARNING:` line then a
`[runner]` verdict line; a chat's two `system_kind = 'connector_refused'` rows) —
`describeConnectorRejection` is the immediate sentence, and `recheckRejectedConnector` runs
`discoverConnectorMethods(…, 'run')` so the connector's recorded health comes from Hezo's own
probe rather than the run's word, broadcasts the row so an open Connectors page refetches, and
returns the verdict sentence. A credentialed connector whose request carried no placeholder is
the runtime dropping a configured header, logged at error server-side as well.

**Bun & topology notes.** The proxy runs on Bun, whose TLS stack forces a
**one-listening-`https.Server`-per-host** topology bridged from the CONNECT socket over an
**explicitly-allocated** loopback port (never read back from `server.address()`, which
collapses under Bun). Long-lived streams (SSE, Streamable-HTTP MCP) are tracked and
severed on run teardown. These divergences are why the egress proxy has a Bun-native test
tier. Full rationale: `.dev/writing-tests.md` § Bun-native runtime rules.

---

## 8. SSH signing & git

Commit signing is keyed on one Ed25519 key per team (`team_ssh_keys`, `UNIQUE(team_id)`,
encrypted on the team row and never in the secrets vault). Git **transport is HTTPS on
every backend** (§ Agent runtime - `buildGitRemoteUrl`), authenticated by the GitHub
connection's access token as a placeholder the egress proxy substitutes; the key's
remaining job is signing, which is what makes a `Verified` badge the mark of a commit
that went through this instance. See § 9, *Git vs API*.

The key never leaves Hezo. Everything that needs it reaches it through an **ssh-agent
socket**, which is what lets a container sign and push without the private half ever
existing inside it - the red line in § 7 applied to git.

**Per-run ssh-agent** (`services/ssh-agent/`). `SshAgentServer.allocateRunSocket` exposes
the key over two listeners: a **host Unix socket** and a **loopback TCP** listener
(in-container access, since Docker Desktop on macOS won't forward `AF_UNIX` bind-mounts).
The TCP listener binds `127.0.0.1` only; the container reaches it on its own loopback through
the run's tunnel, so git-over-SSH works identically on Docker Desktop, native-Linux Docker and
a managed sandbox with no host route at all.
TCP connections must prefix a 16-byte per-run token (timing-safe compared). The protocol
answers `MSG_REQUEST_IDENTITIES` (advertises the public key) and `MSG_SIGN_REQUEST` (signs
with the lazily-decrypted private key). Because **all git now runs in-container** (§ Agent
runtime), every git transport — including repo prep (clone/fetch) — reaches the key through
the TCP listener via the bridge; nothing on the host runs git.

**Per-run socat bridge.** The agent base image ships `hezo-run-with-bridge` (the runner's
`argv[0]`): it spawns a `socat UNIX-LISTEN…EXEC:hezo-ssh-bridge` (under `setsid` where
available, so the exit trap can `kill -- -<pgid>` the whole socat process group — socat's
`fork` spawns a bridge child per connection, and killing only the listener would leave a
blocked child behind) that forwards each in-container connection (prefixing the token) to
the host TCP listener, then runs the wrapped command. When the server sets
`HEZO_EXEC_DEADLINE_SECS` (bounded git ops — `ContainerGitExecutor` sets it to the per-op
timeout plus slack for bridge-wrapped ops), the wrapper runs the command under `timeout`,
so the tree self-destructs even if the server process died mid-op; the env is ignored by
older images and absent for the agent CLI run, keeping every old/new image × server
combination compatible. The container sees a normal `SSH_AUTH_SOCK` Unix socket and is
unaware of the relay. The socket now serves **commit signing only** — git transport moved to
HTTPS and authenticates with a proxy-substituted token, so no `GIT_SSH_COMMAND` is set and no
ssh config is written into the container. The durability `post-commit` hook still keys off a
live `SSH_AUTH_SOCK` (§ Agent runtime, Commit durability): it gates on the socket because a
commit it could not sign is one it should not push, not because the push needs ssh.
Repo/worktree prep wraps individual git commands with the same `hezo-run-with-bridge` runner;
cloning outside a run (provision, repo link) allocates a short-lived bridge **and egress proxy**
via `withProvisionBridge`, whose per-op `provision-<hex>` id doubles as the exec scope marker
(§ Agent execution, Process-tree lifecycle) and keys both allocations. The proxy is what
substitutes the clone's credential, so it is as load-bearing here as the socket is for signing.

**Verified-on-GitHub bootstrap.** On every successful GitHub OAuth connect the project's
public key is auto-registered on the connecting user's account as **both** a signing key
(`POST /user/ssh_signing_keys` — drives `Verified` badges) and an authentication key
(`POST /user/keys`). The authentication key is now vestigial for Hezo's own transport, which
is HTTPS; it is still registered because it costs one idempotent call and an operator may
well use the same key by hand. Registration is idempotent (GitHub 422 "already in use" →
no-op). Commit *authorship* comes from the project's own GitHub connection (its
`project_id`-scoped `oauth_connections` row, or a global one as fallback); *signing* uses
the project's (team's) own key.

---

## 9. OAuth, GitHub & connectors

Every third-party connection is a **connector** (an `mcp_connections` row — the name is
historical; kinds are `saas` = hosted HTTP MCP server, `local` = stdio MCP in the
container, `api` = a direct REST API with no MCP server at all). There is **no central
relay** — each Hezo instance is its own OAuth client and callbacks land on its own URL.
Token acquisition is chosen per provider by what the provider's Authorization Server
actually supports; once a token exists, both strategies finalize through one shared path.

| Strategy | Mechanism | Selected when | Used by |
|---|---|---|---|
| **DCR auth-code + PKCE** | PRM discovery (RFC 9728) → Dynamic Client Registration (RFC 7591) → redirect popup → `/api/oauth/mcp-callback`. Zero config — the AS mints a `client_id`. | the AS advertises a `registration_endpoint` | DatoCMS, Linear, Notion, Vercel, … |
| **Device flow (RFC 8628)** | `connectors/:id/device/start` → user types a code → `…/device/poll`. Needs a pre-registered public `client_id`; no redirect, no secret. | the capability registry declares a `deviceAuth` descriptor | **GitHub** |
| **Generic OAuth broker (device flow)** | `connectors/:id/oauth-device/start` → user types a code → `…/oauth-device/poll`. The operator brings the `client_id` (+ optional `client_secret`) and either picks a bundled `oauthProviders` descriptor or supplies the endpoints directly; `resolveBrokerDescriptor` (`services/oauth/broker.ts`) merges the two. When the start body omits `provider_id`, the route falls back to the connector's persisted **`config.oauth_provider_id`** — an agent can pre-select the provider at `register_connector` time (`kind:'api'` + `oauth_provider_id`, validated against the bundled `oauthProviders`; merged into `config` **after** `validateApiConnectorConfig`, which strips unknown keys). The completion UI then locks the provider (no picker) and the human pastes only a client id. Runs on an **`api`** connector, so no browser callback is needed on any instance URL. The durable refresh token + host-only client secret stay host-side; only the short-lived access token is surfaced (via the connector's `api_auth` placeholder), kept fresh by the generic host-side refresh. The same completion panel renders both **inline in the `connect_required` task comment** and **expanded in the Connectors-page row** (`ConnectorOAuthBrokerForm` / `ConnectorCompletion`, web). | an OAuth-backed REST API with no hosted MCP (BYO client) | **Google/YouTube user-scoped writes** (read-only public YouTube data instead uses a pasted API key on a `kind='api'` connector — the row below), any device-flow OAuth API |
| **API key** | human pastes a key on the connect_required card or the Connectors page → `POST /api/projects/:projectId/connectors/:id/api-key` encrypts it into the vault (`allowed_hosts` = the MCP host) and links it via `mcp_connections.api_key_secret_id`. The generated secret name is `MCP_<CONNECTOR>_<PROJFRAG>` for a project-scoped connector (`PROJFRAG` = first 5 hex of the project UUID, uppercased) and `MCP_<CONNECTOR>` for a global one, so two same-type connectors in different projects get distinctly-named credentials. | the MCP server exposes no OAuth (no PRM) and authenticates with a bearer/API key | **Typefully**, header-auth MCPs |
| **Paste / `request_credential`** | raw key pasted into the vault, referenced by placeholder from a tool call | an agent needs an arbitrary secret (not a whole connector) | `request_credential` |

GitHub uses the device flow because its AS advertises no `registration_endpoint` (DCR
impossible) and a redirect flow would need a per-host registered callback. The selection
is data-driven via `packages/shared/src/types/connector-capabilities.ts`; generic OAuth
machinery is in `services/oauth/*`, GitHub REST helpers in `services/github.ts`.

**Every flow a browser polls to its end lives in `PolledFlows`** (`lib/polled-flows.ts`): the
two connector device flows and the AI-provider guided sign-in. Settling is synchronous, so the
outcome is readable in the same tick the flow stops being live and the flow's cleanup runs only
after; the outcome then stays readable for `SETTLED_RETENTION_MS`, so a retried request, a
second tab or a page the browser suspended reads what happened rather than "unknown flow". A
poll-driven flow runs one step at a time through `advance`, and overlapping polls share that
step's answer: a device code is exchanged once, and a step that has spent one settles the flow
rather than throwing. A flow is owned by a key - the admin principal for a sign-in, the team
and connector for a device flow - and is invisible to any other. Flows are in memory and die
with the process; a restart answers "unknown flow" and the operator starts again.

**The browser side polls through `pollFlow`** (`packages/web/src/lib/poll-flow.ts`), for
all three dialogs. Because the server keeps an outcome readable, asking again is always safe,
so a request that got no answer from Hezo - `isTransientFailure` in `lib/api.ts`: the network
dropped it, or a 5xx came back with no Hezo error body, which is what the gateway's proxy or
an unhandled fault sends - is retried for `TRANSIENT_FAILURE_WINDOW_MS` since the last answer.
An answer Hezo gave, an error included, ends the poll at once.

**Every device sign-in renders through one component.** `DeviceCodeSteps`
(`packages/web/src/components/ui/device-code-steps.tsx`) draws the numbered rail - copy the
one-time code, open the provider's page and enter it there, and where a flow hands a code
back, paste it home - for all three surfaces that have this shape: the connector device flow
(`ConnectorDeviceFlowDialog`), the generic OAuth broker (`ConnectorOAuthBrokerForm`) and the
AI-provider guided sign-in (`SubscriptionLoginPanel`, § Guided sign-in above). It is
presentational: each caller keeps its own requests, polls them through `pollFlow`, and feeds a
resolved `DeviceCodeState`,
and the rail adapts to what that state carries - no `userCode` drops the copy step, a
`returnCode` adds a third, and the ordinals follow. The provider's page opens from an anchor
the operator clicks, never an automatic `window.open`: a tab fired before the code is on
screen arrives asking for something the operator has not seen, and is pop-up blocked often
enough that the code was all they had left.

**A guided sign-in's failures are translated, not relayed.** `SubscriptionLoginFailure`
(`@hezo/shared`) is the closed set of ways one can end without a credential, server-raised
and browser-raised alike, and `SubscriptionLoginPanel` maps it onto catalog keys with a total
`Record` — a new code is a compile error there rather than English inside a translated
dialog. `internal` is the exception: its server message is a diagnostic rather than a
sentence, so the key is a lead and the message is kept as the banner's `detail`. A code this
build has no row for keeps the server's message, which is what an older web against a newer
server would otherwise render empty.

### Connector storage & OAuth flows

**Storage.** `oauth_connections` is **project-scoped** via `project_id` (non-NULL = private
to that project so two projects hold separate accounts; NULL = the global "all projects"
scope), keyed per-scope on `(project_id, provider, provider_account_id)`. Tokens have no
column of their own — they ride the `secrets` table under name pattern
`OAUTH_<PROVIDER>_<8 hex>` (`_REFRESH` suffix for refresh tokens, `_CLIENT_SECRET` for a
broker client secret), `allowed_hosts` auto-locked to the provider's hosts. So OAuth tokens
flow through the same egress placeholder path as any secret; agents emit
`Authorization: Bearer __HEZO_SECRET_OAUTH_GITHUB_AB12CD34__`. A broker connection's OAuth
**client secret** is the exception: it is stored with **empty `allowed_hosts`** (`allow_all_hosts=false`),
referenced from `oauth_connections.client_secret_secret_id`, so it is **never**
egress-substitutable and never surfaced to a run — it is host-only refresh material.
`refreshExpiringTokens` (called by the egress substitution path on every outbound request)
refreshes tokens within 60 s of expiry, coalescing concurrent refreshes per connection. A
single **generic** refresh fn is registered at startup (`registerGenericOAuthRefresh`) and
handles any connection carrying `token_url` + `client_id` in its metadata (decrypting the
host-only client secret when present), so refresh is now **real** for broker connections
rather than the historically GitHub-inert no-op; a provider-specific fn still wins over the
generic one where registered. Every flow that mints a connection therefore has to persist
**both** `token_url` and `client_id` on its metadata — the auth-code and MCP DCR callbacks
included, not just the device-flow broker. `resource_url` is persisted for the same reason:
the **RFC 8707 resource indicator** rides *every* leg of a flow that uses it, not just the
authorization request. `buildAuthorizationUrl` has always sent `resource`; `exchangeCode`
and `refreshAccessToken` now take it too, sourced from `StatePayload.resourceUrl` at both
callbacks and from `metadata.resource_url` in the generic refresh — so it is present on the
token request exactly when it was present on the authorization request, which is what the MCP
authorization spec requires. An AS that scopes tokens per resource (Typefully's, among
others) answers a token request that drops it with `invalid_target`, which is how this was
found: reconnect completed the consent screen and then failed at the exchange, every time.
For the MCP DCR walk the indicator is the `resource` the server's PRM names, not the
connector URL (`resourceIndicatorFor` in `prm-discovery.ts`), serialised as a URL the way the
MCP SDK clients do, and cached on `config.dcr.resource`; a cached registration without it is
a miss that re-runs discovery. A router whose PRM names its bare origin while serving `/mcp`
(DigitalOcean's `mcp.digitalocean.com`) issues a token bound to whatever indicator it was
given and refuses one bound to the endpoint path with a 401. A PRM resource on another origin
or a path that does not cover the endpoint fails discovery rather than steering the token to
another audience.
The callback page reports the AS's own `error`/`error_description` alongside the
`exchange_failed` code rather than the code alone — escaped into both the paragraph and the
inline `<script>` literal, since that text is upstream-controlled and `JSON.stringify` alone
leaves `</script>` able to close the element. Omitting `client_id` makes the generic fn throw
before any network call, and because a failed refresh is swallowed and never advances
`expires_at`, the connection silently keeps serving its original access token until the
upstream 401s. A failed refresh now backs off per connection (30 s doubling to a 15 min
ceiling, cleared on success) so a structurally broken connection can't re-attempt on every
proxied request, and records the reason on the backing connector's `mcp_connections.auth_error`
(cleared on the next success) so it surfaces on the Connectors page rather than only in the
log. A **`connector-health` cron** (`job-manager.ts`, every 5 min) runs **two independent legs**,
each in its own try/catch so one third party cannot stop the other. The **token leg** is bounded
to 25 connections per tick at concurrency 5, ordered soonest-to-expire, skipped entirely while
the vault is locked, and calls `refreshExpiringTokens` with a 10-minute horizon — wider than its
own tick, so a token expiring *between* ticks is renewed rather than lapsing. The **probe leg**
(`probeUnverifiedConnectors`) re-proves the uncredentialed hosted connectors — and only
those, which is why an operator-triggered check exists: a **credentialed** row is probed
only when something happens to it, so a stale `probe_error` on one sits there until
`POST /api/projects/:projectId/connectors/:id/test` (or its admin twin
`POST /api/connectors/:id/test`, the REST twins of the `test_connector` tool, behind the
connector card's **Test connection** button) asks again. Those routes answer **200 with a
`ConnectorProbeVerdict`** for a failed probe rather than a 4xx — the probe failing is the
request succeeding — and run through `discoverConnectorMethods` like every other probe, so
there is still exactly one writer of `probed_at`/`probe_error`. The leg is bounded to
10 per tick at concurrency 3, re-probing after 6 hours, ordered `probed_at ASC NULLS FIRST, created_at ASC` to
match `idx_mcp_connections_probe_due` exactly, and excluding placeholder-header rows. It runs
**even while the instance is locked**, because it decrypts nothing — it only probes rows with no
stored credential — so a locked instance still learns that a public MCP has started demanding
auth. The two legs watch disjoint sets: the token leg selects `FROM oauth_connections`, which is
precisely why it was structurally blind to a connector with no connection. Without it nothing
refreshes on an idle instance, because the egress path only runs when an agent makes a
proxied call: a grant could die and the first signal would be a degraded deliverable. The
sweep is also the recovery path — a provider blip that broke twenty connectors un-breaks them
on the next tick with no human action. Because it invalidates the secrets vault from *outside*
the substitution path, `loadAllSecrets` carries a **generation counter**: a load captures it
before reading and refuses to publish its snapshot if an invalidation raced it, which would
otherwise serve a rotated-away token for the 5 s TTL. Deleting a project (or its team) purges the project's
connections and their token secrets (access, refresh, and client secret) before the cascade,
so no encrypted token orphans in the vault.

**Agent connector flow.** An agent calls `register_connector` with an MCP URL (DCR is
attempted) or a `provider_id` for a device-flow provider — or, for an OAuth-backed REST
API, with `kind:'api'` + `base_url`/`allowed_hosts` and an `oauth_provider_id` to
pre-select the device-flow broker provider. The tool creates a pending `mcp_connections`
row and posts a `connect_required` comment; a human completes the connection from the
task chat or the Connectors page, and a `credential_provided` wakeup resumes the agent
(scoped to the requesting task's own team, resolved from the task row — the connect can
be completed from any surface). The Connectors-page row also surfaces the originating
task (`created_by_task_identifier` + title, joined into the project connectors list) as a
link back to it.

**Admin connector flow.** The global Settings → Connectors page lists **every project's**
connectors plus global ones (each row carries its `project_id` + project name), with a
**scope-filter dropdown** — `(All projects)` / a specific project — that filters the view
and sets the create scope. The superuser adds a connector in the selected scope
(`POST /api/connectors` with an optional `project_id`; upsert-by-`(project_id, name)`;
re-adding a name in the same scope replaces `config` and clears `auth_error`). The page then
auto-probes the new connector via
`POST /api/connectors/:id/auth-start` (superuser-gated) — the same PRM → DCR walk as
the project-scoped auth-start; the only difference is team context (the state
envelope carries `teamId: null`, and the callback skips the team-room broadcasts and
per-team provider hooks; the settings page refetches off the popup's
`hezo-oauth-success` postMessage instead). **Both** surfaces pass `missingPrmMeansNoOAuth`,
so an MCP server that advertises **no** PRM resolves to `{ auth_url: null }` without marking
the row failed (`PrmUnavailableError` → `no_oauth`) — missing PRM is the normal shape for
public / header-authenticated MCPs (`__HEZO_SECRET_*__` placeholders), which either surface
can add. When OAuth *is* advertised, the UI opens the authorize popup automatically on add,
and every non-active SaaS row keeps a **Connect**/Retry button.

### Connector lifecycle: add, revoke, remove

**User-added connectors (project page).** The per-project Connectors page has the same
**Add** affordance (name + MCP URL → `POST /api/projects/:projectId/connectors`,
implicitly this-project-scoped), then auto-probes via the project auth-start exactly as the
admin page does, so an operator can register either an OAuth or a header-authenticated MCP
without an agent having asked for one first.

**Revoked → reconnect restores in place.** Revoking clears the token/API-key secret and
stamps `revoked_at` but keeps the row. Pressing **Connect** or **API key** on a revoked
connector does **not** error — `startConnectorAuthCode` (OAuth) and the api-key route both

call `restoreRevokedConnector` (equivalently, `markApiKeyActive` clears `revoked_at`),
which nulls the revocation and every auth artifact (`oauth_connection_id`,
`api_key_secret_id`, `activated_at`, `auth_error`) while preserving `config` — including any
cached DCR client registration, so the reconnect reuses it. This is the same in-place
restore `createOrFetchConnector` performs for a re-requested agent connector.

**Removal is guarded on the agent surface and narrated on the human ones.** Git provisioning
and a connector's MCP tools ride the same OAuth token but hang off different rows -
`repos.oauth_connection_id` builds the git remote (`repo-sync.ts`), `mcp_connections.oauth_connection_id`
puts the connector into a run - so deleting the connector leaves git working and strips every
MCP tool it carried, silently. Nothing in a run log recorded which connectors a run received
either, so the loss was invisible from inside; the `[runner] MCP connectors:` line added at
the same time closes that half. Two agent runs burned themselves diagnosing this as an
upstream 404 before it was found. So:

- The three hand-written `DELETE FROM mcp_connections` statements are now one
  `deleteConnector` (`services/connectors/lifecycle.ts`), and its `guardLinkedRepos` option
  rides the DELETE's own `WHERE ... NOT EXISTS (SELECT 1 FROM repos ...)` rather than a
  preceding SELECT, so a concurrent repo link cannot race it. Indexed by the existing partial
  `idx_repos_oauth_connection`, so no migration.
- `remove_connector` (the agent tool) sets it and returns `{ error, connector_id, hint }`
  unchanged on refusal, mirroring `add_connector`'s re-point refusal. The human REST paths do
  **not** set it: a human may legitimately want the tools gone while git keeps working, and
  refusing there would deadlock against `DELETE /api/secrets/:id`'s `409 IN_USE`, whose
  documented remedy is to remove the connector first.
- Both row types carry `linked_repos` (`connectorLinkedReposJson` on the connector
  projections, `linkedReposByConnection` batched onto the oauth-connections list), and the
  four confirmation dialogs render it. The connector and connection cases get **different**
  copy, because the consequences differ: Remove leaves git alone, Disconnect deletes the
  connection and nulls the repos' reference, degrading those remotes to anonymous clone.

**Revoke and disconnect stay open to any project that can see the row, and the dialog is the
protection.** `deleteConnection`'s `UPDATE repos SET oauth_connection_id = NULL` carries no
project filter, so one project disconnecting a shared connection does strip git auth from
every other project's repos. Scoping it on ownership neither works nor is safe. It does not
work: the revoke guard scopes on `mcp_connections.project_id` while the destruction happens in
`oauth_connections`, a different row whose scope `PATCH /api/connectors/:id {project_id}`
moves on its own, so a project-owned connector pointing at a global connection still takes
every project's repos. And it breaks more than it fixes:
`DELETE /projects/:p/oauth-connections/:id` is the **only** route anywhere that deletes an
`oauth_connections` row - the admin connector delete removes the `mcp_connections` row and
leaves the connection behind - so refusing a global row there makes global connections
undeletable instance-wide while the UI goes on offering a Disconnect button that 404s. The
protection is therefore the same one the delete path uses: name every repo that breaks, in the
confirmation, before the click.

**`linked_repos` is team-scoped; the guard is not.** A global connector is visible from every
project on the instance, other teams' included, so an unfiltered aggregate handed a project
member - and, through `list_connectors`, an agent - the repo identifiers and project names of
teams `requireProjectAccessMiddleware` answers 403 for. The disclosure carries
`AND lp.team_id = $N` (`null` only on the `requireAdminEquivalent` surface). The DELETE guard
deliberately does **not**: it counts every team's repos, so a connector still cannot be removed
out from under a repo the caller cannot see. `remove_connector`'s refusal therefore reports an
instance-wide count with a team-scoped name list, and says so when the two differ - deriving
the count from the scoped list rendered "still authenticates 0 linked repo(s) ()", which reads
as the guard misfiring.

**Instance-address change self-heals.** A DCR client is bound at the Authorization Server to
the exact `redirect_uri` it registered, so the cached `config.dcr` also records the callback
URL it was minted against (`redirect_uri`). `startConnectorAuthCode` reuses the cached client
**only** while that stored URL equals the current request's callback origin
(`${requestOrigin(c)}/api/oauth/mcp-callback`); if the instance's public origin has changed
since — a new hostname, an `http`↔`https` flip from the reverse proxy in front of it, or a
first registration done from a different address — it re-runs discovery + DCR to mint a fresh
client bound to the current origin and overwrites the cache. Without this, the stale client
sends the AS a redirect_uri it never registered and the authorize is rejected with
"redirect_uri does not match any of the OAuth 2.0 Client's pre-registered redirect urls" -
including behind a broker, which forwards the DCR client_id and redirect_uri straight through
to the upstream authorization server. Registrations cached before the
`redirect_uri` field existed carry none, so they miss the reuse check and re-register on the
next connect — an address change no longer needs delete-and-recreate.

### Run exclusion, probing & health

**Run exclusion.** `loadConnectorsForRun(db, projectId)` returns the run's project's own
connectors plus global ones (a project connector shadows a global of the same name). It
skips revoked rows, and enforces one invariant on hosted servers:

> An uncredentialed SaaS connector reaches an agent run only while Hezo's most recent probe
> of it completed the MCP handshake with no credential.

The predicate is `revoked_at IS NULL AND (kind <> 'saas' OR <credentialed> OR (probed_at IS
NOT NULL AND probe_error IS NULL))`, where `<credentialed>` is the exported
`SAAS_CREDENTIALED_SQL`: an `oauth_connection_id`, an `api_key_secret_id`, or a
`config.headers` value matching the `__HEZO_SECRET_*__` grammar (built from
`PLACEHOLDER_PROBE` + `SECRET_NAME_BODY` in `@hezo/shared`, so the predicate cannot drift
from what the egress proxy substitutes). A credentialed connector is always included and its
health is the token sweep's business; a placeholder-header one is included on the strength of
that header, because the proxy substitutes it at request time and no server-side probe can
reproduce that.

**The enforcement leg is deliberately wider than the injection leg.** `loadMcpHostBindings`
reads `loadConnectorsInScope` - every non-revoked connector in scope, gate or no gate - rather
than the injected set, and binds every hosted connector (for attributing a refusal) while
carrying a `restriction` only for the ones with an allowlist. An operator who restricted a connector's methods restricted the
*server*, and an agent can reach a URL it read off a `list_connectors` row without ever being
handed a descriptor for it, so withholding the descriptor must not also withhold the rule.

This replaced three *guesses* at the same fact — agent-requested (`created_by_task_id`), a
cached `config.dcr`, a recorded `auth_error` — with one measurement. None of the three catches
an operator-added row that quietly wants auth: such a row is handed to every run and fails
`initialize` inside the container, where nothing on the server side can see it, on every run
forever.

**Probe evidence** lives on two `mcp_connections` columns (migration 063) and is written by
exactly one function, `discoverConnectorMethods` (`services/connectors/method-discovery.ts`):
`probed_at` (the last attempt of any outcome, and the sweep's pacing clock) and `probe_error`
(a `connector_probe_error` enum, `auth_required` | `unreachable`, NULL when the handshake
completed). The evidence is the **`initialize` handshake, not the tool catalog** — a server
exposing only prompts or resources completes the handshake and refuses `tools/list`, and is
perfectly usable, so gating on `methods_listed_at` would exclude a whole class of public
servers. A catalog-phase failure therefore stamps `probed_at`, clears `probe_error`, and
leaves `discovered_methods` / `methods_listed_at` alone.

Two rules decide what a probe may persist, and they differ on purpose:

- **`auth_error` is written only when the probe carried every credential a run would carry**
  (a stored token or key, and no `__HEZO_SECRET_*__` header it had to strip). `buildProbeHeaders`
  drops such a header rather than sending the literal placeholder, so a probe of a
  header-authenticated row goes out with less than a run does; its 401 is about the probe, not
  the connector, and recording it would permanently exclude a working connector. This holds in
  both directions — such a probe does not *clear* `auth_error` on success either.
- **`probe_error` is written on every attempt that reached the server**, including one that
  could not carry a credential, so `locked` / `not_found` / `unsupported_kind` never burn the
  pacing clock.

The whole probe runs under one `AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)`, injected through
the transports' `fetch` override (the SDK overwrites `requestInit.signal` with its own
controller, so that route is inert). Without it `client.connect` runs on a bare fetch with no
deadline, which is survivable for two operator-initiated callers and fatal on a cron. The SSE
fallback is skipped on 401/403 and after a completed Streamable-HTTP handshake: the same URL
gives the same answer, and asking twice only doubles what a refusing provider receives.

**Probing happens at four moments.** At registration, awaited, by `add_connector`, `POST
/api/projects/:projectId/connectors` and the admin `POST /api/connectors`, which return
`{ reachable, probe, note }` alongside the row (`describeProbeVerdict`). Backgrounded by
`POST /api/projects/:projectId/connectors/ensure`, whose response is one step of an OAuth flow
the user just clicked and whose callback re-runs discovery anyway. On the sweep below. And
after a run's request to the connector was refused (trigger `run`, from
`recheckRejectedConnector` in `run-rejection.ts`) — the one moment that reaches a credentialed
connector on no timer at all, since the sweep skips those. All three `DO UPDATE SET` clauses
that can re-point a connector also reset `probed_at` / `probe_error`, or a row proven public at
one URL would stay "proven" at another.

### Reaching connector tools from a run

**Connector tools are reached through an in-container CLI, not the runtime's MCP config.**
A connector's descriptors used to be handed to the coding CLI alongside Hezo's own server,
which put every tool of every connector in the model's context on every request - ~255 tools
at roughly 1.4 KB of schema each on a real instance. `agent-runner.ts` now passes only the
`hezo` descriptor to `buildMcpInjection` and writes the connectors into a manifest instead
(`services/mcp-cli/manifest.ts`), alongside the `hezo-mcp` client itself
(`services/mcp-cli/cli-source.ts`). The agent runs `hezo-mcp search` / `describe` / `call`,
so a connector tool's schema costs tokens only when it is asked for. The bare command
resolves because the same pass writes a `/usr/local/bin/hezo-mcp` wrapper execing the
per-run script - the script itself lives in a dir on no shell's PATH - and chowns the
mcp-cli dir to the run user so the CLI's per-run schema cache is writable.

**Below the runtime, not inside it.** `RUNTIME_SUPPORTS_MCP_TOOL_FILTER` is false for Codex,
Grok and Antigravity, and none of the three defers tools natively either, so any mechanism
built on a runtime feature would cover half the fleet. Every runtime has a shell, so a CLI is
runtime-agnostic by construction and needs no capability branch.

**The credential path is untouched**, which is what makes this compatible with the § 7 red
line. The manifest carries the descriptor's `__HEZO_SECRET_*__` placeholders verbatim; the
call still originates in the container, still traverses the egress proxy, and is still
substituted there scoped by `allowed_hosts`. Hezo never makes the outbound call, so no
credential is resolved host-side against an agent-named destination.

Three consequences worth knowing before touching this area:

- **`mcp-method-guard.ts` is now the sole enforcement point** for a method allowlist. The CLI
  hides disabled tools from `search`, but it is written into the container and the agent has a
  shell, so nothing there is a boundary. HTTP connectors are genuinely enforced at the proxy;
  a stdio connector's allowlist is advisory, as it always was - an agent could always have
  spawned the server itself.
- **`tools_this_run` is permanently `null` for a connector.** It counts what the *runtime*
  loaded, and connectors are no longer in that list. The guidance that pointed agents at it
  moved to `hezo-mcp search --server <name>` in the same change; leaving it would have turned
  the expected reading into a standing false alarm.
- **The manifest is written on every run, connectors or not.** The CLI answering "no MCP
  servers are configured for this run" is a fact an agent can act on; a missing command is
  indistinguishable from a broken image, which is the ambiguity that has already cost this
  codebase two incidents (the Typefully claim, and the orphaned-connector 404 diagnosis).

Paths root at `CONTAINER_SUBSCRIPTION_BASE`, not a per-run home dir: Antigravity declares
`requiresHomeDir: false`, so a home-rooted CLI would be missing on exactly one of the six.

**MCP connections** (`mcp_connections`, see § 3 scoping). `kind='saas'` carries
`{ url, headers, apiKey? }`. Connector auth is **always emitted as a `__HEZO_SECRET_*__`
placeholder, never a materialized token** (the § 7 red line): the descriptor loader resolves
the secret *name* only — for OAuth-backed rows (`oauth_connection_id`) it emits
`Authorization: Bearer __HEZO_SECRET_OAUTH_…__`; for API-key rows (`api_key_secret_id`) it
emits the placeholder in the header/scheme named by `config.apiKey` (default
`Authorization` / `Bearer `). No decryption happens at build time, so descriptors build even
while the master key is locked; the egress proxy substitutes at request time, scoped by the
secret's `allowed_hosts`. `kind='local'` carries a stdio `{ command, args, env }` (the
on-demand installer is a deferred phase); local servers authenticate via credential
placeholders in their `env` (e.g. an npm MCP that reads an API key from the environment, or
a username/password login that fetches a token), never OAuth. Because connections are
project-scoped (§ 3), each project supplies its own env credential for the same tool under a
per-project-unique vault secret name — an agent registers the tool with `add_connector`
(placeholder in `config.env`) and provides the value via `request_credential`, so two
projects' credentials for one service never collide in the instance-global vault. The
connectors UI treats a non-revoked, non-failed local row as **connected the
moment it exists** (the shared ladder short-circuits `kind='local'` to `active`)
rather than showing it a meaningless "Pending connect" OAuth affordance. A local row takes
no pasted API key (the `api-key` route refuses it and the UI offers none); its Settings
list the secrets its config names. Connect on a revoked local row restores it, and
`auth-start` answers `{ auth_url: null }` since there is nothing to sign in to. The
project-scoped sign-in routes (`auth-start`, both device-flow start/poll pairs) load the
connector through `getProjectConnector`, so an id from another project is a 404.

**Connector status is one shared ladder.** `connectorStatus` / `connectorOAuthStatus`
(`@hezo/shared`, `mcp/connector-status.ts`) derive a connector's state from its columns, and
the server (`statusOf`), the web hook, and `list_connectors` all call it — previously each
reimplemented the ladder, and the copies were not equivalent. `auth_error` is overloaded: it
means both "the first connect attempt errored" and "a token that used to work has stopped
refreshing", and the old ladder could only express the first (`auth_error && !activated_at`),
so a working-to-broken regression was **definitionally invisible** and a connector with a dead
OAuth grant kept reporting `active` everywhere. `Degraded` (`activated_at` set *and*
`auth_error` set) names the second case; no column was added, since `activated_at` is exactly
the "it worked once" marker. Consequences: `register_connector` no longer early-returns
`{reused:true}` on such a row, so the connect card is posted; `rest_auth` is still emitted
(the placeholder and host scoping are unchanged facts, and withdrawing them would make the
REST fallback vanish mid-task); `loadConnectorsForRun` still injects the connector, so a call
fails visibly rather than the tool silently disappearing; and the project layout renders a
`ConnectorHealthBanner` off `GET /api/projects/:projectId/connectors/health`. `SHARED_INSTRUCTIONS`
tells agents `degraded` is not a Hezo bug and must be raised with `@admin`, and stop-hook rule
13 blocks a run that discovered a broken integration and filed it as a "known gap" instead.
Health is written through one seam, `setConnectorAuthError` — the token refresh, the method
-discovery probe (which now refreshes before probing and maps a 401/403 to an `auth_failed`
result instead of an opaque SDK transport string), and `test_connector` all record through it,
and every success path clears it. **Known limitation:** an API-key connector can never become
`degraded`, because the only writer keys on `oauth_connection_id`.

The ladder gained one branch for the probe evidence, below both `auth_error` branches and
above the local-transport short-circuit: a SaaS row with neither credential link is `Active`
when `connectorHasPlaceholderHeader(config)`, or when `probed_at && !probe_error`, and
otherwise falls through to `Pending`. `connectorStatusRow` therefore carries `config`,
`probed_at` and `probe_error`, which every caller's projection has to select — a compile
error if it does not. `connectorOAuthStatus` collapsed to "non-SaaS → `none`, else the same
ladder": `none` used to double as "nobody has started connecting this row", which read to an
agent as "no auth needed" for exactly the rows that needed some. It now narrows to "this kind
has no OAuth story", so an `api` or `local` row keeps reporting `none`, a verified-public or
header-credentialed hosted row reports `active`, and an unverified one reports `pending`.
`failed` still means only "a connect a human ran errored".

**GitHub's row is roster-aware.** GitHub is not an `mcp_connections` row until someone
connects it (`POST …/connectors/ensure` materializes it), so the project Connectors page
renders it from the OAuth connection alone. Whether it reads as a *setup step* is derived
from the roster: the project payload carries `code_agent_count` (roster agents with
`member_agents.touches_code`, alongside `repo_count`), and a project with no code-touching
agent, no repo, and no GitHub connection renders the row **last** with a neutral `Optional`
badge instead of the amber "Pending connect". This is the UI counterpart of the repo-setup
gate in `job-manager.ts`, which likewise fires only for a `touches_code` agent — a roster
like the shipped `investment`/`influencer` marketplace teams (entirely non-code) will never
request a repo, so offering GitHub as pending work would invite the operator to finish
something that is never needed. Any of the three signals promotes the row back.

`kind='api'` is a **direct-REST connector with no MCP server** — for backends that expose a
plain HTTP API rather than MCP (e.g. Google's APIs). Its `config` carries
`{ base_url, allowed_hosts, auth: { placement: 'header'|'query', name, scheme? }, docs_url? }`
and it links a pasted credential via `api_key_secret_id` (the same vault link as an
api-key saas row; the `/api-key` route scopes the secret's `allowed_hosts` to the config's
hosts / `base_url` host). An `api` connector has **no MCP descriptor** — `loadConnectorDescriptors`
skips it — and is instead surfaced to the agent through `list_connectors`, which emits an
`api_auth = { base_url, placeholder, allowed_hosts, placement, name, docs_url }` block (the
`placeholder` is null until a credential is attached). The agent puts the `__HEZO_SECRET_*__`
placeholder in the named header/query and calls `base_url` directly; the egress proxy
substitutes the real key at request time, scoped to `allowed_hosts` — the same red-line-safe
path as any other placeholder, with the secret never entering the run. This is the most
red-line-native transport: a credential only ever appears as a placeholder in a header/URL.

**Connector registry & the virtual `connector-recipes` skill.** A curated, bundled
registry (`services/connector-registry.json`, zod-validated in `connector-registry.ts`)
holds connection **patterns** (hosted-MCP-first, direct-api, static-credential,
oauth-hostside, …), per-service **recipes** (~48 documentation-verified providers, each
with transport `mcp`|`api`, endpoint, credential kind(s) + `allowed_hosts`, docs URL),

and the **`oauthProviders`** descriptors the generic OAuth broker's
`resolveBrokerDescriptor` resolves (google-youtube, github). All consumers go through the
single accessor `resolveConnectorRegistry()` — the seam a future fetched-registry
override slots in behind. `buildConnectorRecipesSkill()` renders the registry into the
**virtual, read-only `connector-recipes` skill**: a reserved slug that is *not* a DB row,
surfaced at every skill surface — the `{{skills_context}}` run manifest,
`get_skill('connector-recipes')`, and a read-only entry in `GET /skills` /
`/skills/:id` (the web skills page shows it with a Built-in badge, no edit/delete).
`create_skill` / `propose_skill` / `POST /skills` reject the slug, PATCH/DELETE reject it,
and it auto-updates with the binary (nothing to seed or migrate). `SHARED_INSTRUCTIONS`
steers every agent to consult it before wiring an external service (prefer hosted MCP,
then a direct `api` connector; never a browser/localhost-OAuth or token-file-on-disk
integration) and — once a connection works — to persist how to drive the service as a
skill via `create_skill` (same-slug+scope upsert keeps it a living document), scoped to
match the connector's reach, checking skills.sh / vendor skill files for an existing
public skill first.

### Connector auth through the egress proxy

**Connector auth must traverse the egress proxy.** Because connector auth is a placeholder,
each coding CLI's MCP-startup HTTP MUST go through the per-run proxy or the placeholder ships
unsubstituted and 401s (a fail-closed usability miss, never a leak — § 7). All five runtimes
do: Claude Code installs its own global undici proxy dispatcher from `HTTPS_PROXY`
(and trusts `NODE_EXTRA_CA_CERTS`); Antigravity is a **Go** binary, and Go's standard HTTP
client reads the same proxy env and trusts the system store (that agy's MCP traffic takes that
client is assumed, not measured); OpenCode runs on bundled **Bun**, whose `fetch` reads the
proxy env natively (single-cert `NODE_EXTRA_CA_CERTS` trusted); Codex and Grok are **Rust**
binaries that honor the proxy env by default and trust the egress CA via the system store that
the container's start-up `update-ca-certificates` populates (Grok's own Hezo MCP call is plain
HTTP to `host.docker.internal`, so it needs no CA trust regardless). The runner also sets
`NODE_USE_ENV_PROXY=1` as a Node safety net for any spawned Node process without its own
dispatcher.
At run build, `loadConnectorDescriptors` merges connectors after the built-in `hezo`
MCP, and each of the five runtime adapters translates the descriptors into the spawn
artifacts its CLI expects (Claude Code `--mcp-config`, Codex `config.toml`, Antigravity
`.gemini/antigravity-cli/settings.json`, etc.).

**Method access (per-connector allowlist).** A hosted MCP server ships its read and write
tools in one connection, so a connector carries an allowlist of the methods agents may
call. It lives on the `mcp_connections` row itself — `enabled_methods` (jsonb array),
`discovered_methods` (the cached catalog), `methods_listed_at`, `requested_access`
(`connector_access` enum), `access_applied_at` (migration `044`). **`enabled_methods` NULL
means no allowlist — every method enabled**, deliberately *not* the same as an array naming
every currently-known method, so a server that grows a tool doesn't silently grant it.
These are columns rather than `config` keys because `config` is replaced wholesale by the
reconfigure routes (`POST /connectors`, `add_connector`) — an operator changing a URL would
otherwise wipe the allowlist, a security control quietly switching itself off. They also
survive `restoreRevokedConnector`, so a revoke/reconnect keeps the restriction.

`classifyMcpMethod` (`@hezo/shared`, `mcp/method-access.ts`) decides read vs write: the
spec's `annotations.readOnlyHint` wins when the server sets it (`inferred: false`),
otherwise a leading-word heuristic. An unrecognised name classifies as **write**, so the
heuristic can never widen access by accident. `summarizeMethodAccess` is the single source
for every count the card, the dialog, and `list_connectors` show, so they can't disagree.

`classifyMcpMethods` (the whole-catalog entry point) first detects a **vendor namespace** -
a leading token every tool shares, as in `typefully_list_drafts` / `typefully_get_me` - and
classifies on the word after it. Without that the vendor sits where the verb belongs and an
entire server classifies as write. Detection is deliberately conservative: every tool must
share the token, and the token is refused when it is itself a read prefix (a server whose
tools are all `list_*` is naming them consistently, not namespacing them) or a plain mutation
verb (`WRITE_VERB_PREFIXES`). A single tool can imply a namespace; those two refusals are what
make that safe, since they reject exactly the tokens a one-tool guess would get wrong -
`update_view` keeps `update` as its verb rather than stripping to the read prefix `view`.
`classifyMcpMethod` called directly on one tool, with no namespace passed, keeps its old
behaviour.

Because of that, an `access: 'read'` request can resolve to an allowlist of nothing when the
classifier recognises no read method at all. `discoverConnectorMethods` **refuses to persist
an empty allowlist**: `enabled_methods` stays NULL (unrestricted) and the miss is logged,
because `[]` means restricted-to-nothing and would withhold every tool while the card still
read Connected. The request stays pending, so a later refresh can still satisfy it.

Discovery also warns when a fully-qualified `mcp__<server>__<tool>` name exceeds
`MCP_TOOL_NAME_MAX_LENGTH` (64, the cap Anthropic and the OpenAI-compatible endpoints share).
Advisory only - what happens past the limit is the provider's call, so the descriptor is
unaffected - and the warning names the connector, since renaming it shortens every one of its
tools at once.

`discoverConnectorMethods` (`services/connectors/method-discovery.ts`) probes a connected
`saas` connector over the MCP SDK's Streamable HTTP transport (SSE fallback) and caches the
catalog. It decrypts the connector's own credential in-process (trusted server code — § 7's
chat-bot-token precedent) and **drops any header still carrying an unsubstituted
placeholder** rather than sending it verbatim. It fires via `trackBackground` from both
activation paths and from the explicit refresh route, so a probe failure can never fail a
connect; a `connect`-triggered failure logs at debug and a `manual` one warns. **It is never
called from `loadConnectorDescriptors`**, which deliberately resolves secret *names* only so
descriptors build while the master key is locked.

Enforcement has two legs, split because a coding CLI's config keys can drift when its pin is
bumped:

- **Runtime config filtering is the UX leg** — descriptors carry `enabledTools` and
  `disabledTools` (both views, since Claude Code takes a deny list while Kimi, OpenCode and
  Codex take allowlists), and each filter-capable adapter emits its own key. Grok and
  Antigravity emit none. An agent never sees a tool it cannot
  call. Best-effort and degrades safely: an unrestricted connector emits a byte-identical
  config to before, and Claude Code's deny list is only as complete as the last
  `tools/list`. **Codex** takes `enabled_tools` / `disabled_tools` per server, matched
  against the raw MCP tool names (measured on 0.149.0 and 0.156.0; deny wins). **Grok emits
  no filter** — no per-server tool-filter key could be verified, and a guessed key risks the
  CLI rejecting the whole config and breaking every run on that runtime.
  `RUNTIME_SUPPORTS_MCP_TOOL_FILTER` records which runtimes can hide tools.
- **The egress proxy is the enforcement leg** — runtime-independent, and the only thing
  restricting Grok and Antigravity at all. `allocateRunProxy` resolves the run's hosted connectors
  once into a `host:port → binding` map (`loadMcpHostBindings`), whose `restriction` half is
  the allowlist to enforce; an unrestricted run has no `restriction` anywhere and takes no
  inspection path. In `forward`, a request to a
  restricted host has its body inspected by the pure `shouldBlockMcpRequest`
  (`egress/mcp-method-guard.ts`) and a `tools/call` naming a disabled method is rejected
  `403 mcp_method_not_enabled` before it leaves the host. Only `tools/call` is inspected —
  `initialize`/`tools/list`/notifications pass through, since a listing that still
  advertises a disabled tool is harmless once the call is blocked. A JSON-RPC **batch** is
  rejected whole if any element names a disabled method (the messages share one body).
  **Fails closed** for restricted hosts only: an unparseable body, or one over
  `MAX_MCP_INSPECTION_BYTES` (256 KB), is rejected rather than forwarded uninspected.
  Two details are load-bearing. The inspection cap is **separate from and much larger
  than** `MAX_BODY_SUBSTITUTION_BYTES` (8 KB) — a real `tools/call` carries file contents,
  far past what the credential-in-body substitution path was sized for — and the body is
  **read once**, at whichever cap applies, since both gates want the same bytes and the
  stream can only be consumed once. The inspection gate (`mayCarryJsonRpc`) is deliberately
  *wider* than `isBodySubstitutionEligible`: it accepts a chunked body with no
  `Content-Length` and does not exclude a compressed one, so an uninspectable request
  reaches the guard and is blocked rather than skipped. Both sides of the map normalise
  through `mcpRestrictionKey(hostname, port)` with the scheme default applied — the proxy
  resolves host and port separately, so keying on a raw `URL.host` would silently miss on
  any non-default port, and a lookup that misses means no enforcement at all.

An agent registering a connector can ask for read-only (`register_connector`'s
`access: 'read' | 'write'`, default `write`), which persists `requested_access` and shows on
the `connect_required` card before the human authorizes. Discovery applies it **exactly
once**, guarded on `requested_access = 'read' AND access_applied_at IS NULL AND
enabled_methods IS NULL`: the stamp stops re-application and the null allowlist means an
operator who has already decided is never overwritten. The request narrows only —
`createOrFetchConnector` will upgrade an unrestricted row to `read` but never clears a
stored `read`, and `list_connectors` reports `method_access` so a run learns a missing tool
is withheld rather than absent. There is deliberately **no MCP write tool** for the
allowlist: letting an agent widen its own access would be a privilege escalation, so the
write side is human-only (`GET`/`PATCH`/`POST …/methods{,/refresh}`).

**Git vs API.** Both surfaces now ride the OAuth token, differently delivered: GitHub
REST (listing/creating repos, registering keys) and the GitHub MCP tool surface use it
server-side, while repo clone/fetch/push carries it as the access-token secret's
**placeholder** in the HTTPS remote URL, substituted at the egress proxy (§ 8). The
project key signs commits and never authenticates transport. Full design: this section
plus the route table in `services/oauth/` and `routes/oauth.ts`.

---

## 10. Auth & route authorization

**Master key.** A **12-word BIP39 phrase held by the operator** that never reaches the
server. From its seed the client derives two keys via HKDF-SHA256 (distinct salts): an
**Ed25519 auth keypair** (private key re-derived per login, never persisted; public key
enrolled at setup in `system_meta.auth_public_key`) and a 32-byte **unlock key** (the
input to the server's at-rest derivations — canary, secrets encryption, JWT signing —
held in memory only). The server needs symmetric key material at runtime because it
decrypts secrets with no client in the loop (egress substitution, ssh signing, provider
keys). A new process starts locked by default. The unlock key reaches it through an
Ed25519-signed web setup or unlock payload, a supervised update's private in-memory IPC
handoff, or direct startup injection derived from deliberate one-shot `--master-key` or
`HEZO_MASTER_KEY` input.

**Bootstrap (challenge-response).** `POST /auth/setup` enrolls the public key + unlock key
+ canary in one transaction (self-certifying signature, `unset` state only). The mnemonic
transmits **zero key material** on routine use: `POST /auth/challenge` issues a single-use
nonce, `POST /auth/verify` verifies the signature over a reconstructed, domain-separated
message (`hezo-auth-v1:login:<nonce>`). Without a supervisor handoff or one-shot
master-key input, the server starts **locked**; the first `verify` includes the
`unlock_key`. Messages are versioned and domain-separated so
signatures can't be replayed or cross-purposed; on unlock `MasterKeyManager` fires
`onUnlock` callbacks that start the `JobManager`.

**The master key only *unlocks*.** It is not a login. `setup` and `verify` return a
short-lived **password-setup-scoped JWT** (`scope: password_setup`, ~10 min), never a
session — `verifyToken` rejects that scope on every general route. Its sole power is
`POST /auth/password`. So proving master-key ownership unlocks the instance and authorizes
setting a password; a **session** is minted only by the password (below). This is the
recovery path too: "forgot password" re-enters the master key to obtain the scoped token,
then sets a new one.

**Password authentication (no anonymous sessions).** Day-to-day access is a per-admin
**password**, and every session is authenticated — there is **no anonymous access** on
REST or the WebSocket. The password is low-entropy so it is **never sent to the server**:
the browser derives an Ed25519 keypair from `scrypt(password, salt)` and the server stores
only a **verifier** (`users.password_salt` + `users.password_public_key`), never a hash.
Login mirrors the mnemonic's challenge-response: `POST /auth/password-challenge` returns a
nonce + the salt; `POST /auth/password-verify` checks the signature over
`hezo-auth-v1:password-login:<nonce>` and mints a **session JWT**. `POST /auth/password`
(accepting either a session or the password-setup-scoped token) enrolls a new verifier and
returns a fresh session. A **session-authenticated change** while a verifier is already
enrolled must additionally prove the *current* password: the body carries
`current_challenge_id` + `current_signature` — a `password-challenge` nonce signed with the
keypair derived from the current password — verified against the stored verifier before it
is replaced (a stolen session alone can't rotate the password). Setup-scoped bearers
(master-key recovery) and first enrollment are exempt. `password-verify` and the
current-password proof share one in-memory throttle (single admin → global
backoff/lockout), so the change endpoint can't be used to brute-force around the login
lockout. `GET /api/status` exposes `passwordSet`, and the web gate uses a
`GET /api/me` probe to distinguish "unlocked but no session → password login" from a valid
session. **Existing installations** are migrated (013) with the default password `"password"`
so operators can sign in immediately after upgrading, then change it (**Settings → Admin
password** while signed in).

**Three principals.**
- **User JWT** (HS256, secret derived from the unlock key) — `Authorization: Bearer <jwt>`,
  7-day, minted only by password login / set-password.
- **API key** — `Authorization: Bearer hezo_<key>`, SHA-256-hashed, **instance-scoped**. The
  external on-ramp, confined to the **MCP endpoint (`POST /mcp`) only** — rejected on REST
  and the WebSocket. One `api_keys` table with a `status` (pending/approved) backs **two
  issuance paths**: (a) a human superuser **mints** a key in Global Settings (born
  `approved`, active at once); (b) an external MCP client **self-registers** via the public
  `register` tool / `POST /api/api-keys/register` (born `pending`, **inert until an admin
  approves it** — pending registration + status polling use the public onboarding surface,
  the `/mcp` `register`/`connection_status` tools and `GET /api/api-keys/status`). An
  approved key resolves to an **admin-equivalent, cross-team principal** (every
  project/team), revoked instantly by deleting the row (no token store). It is
  admin-equivalent for data and instance settings but **not** for managing API keys
  themselves — minting, approving, and revoking stay human-superuser-only. Having no home
  project, a key must name the `project` on project-scoped tools.
- **Agent JWT** — minted per run, carrying `{ member_id, team_id, run_id, project_id, cross_project, exp }`.
  `cross_project` is true for any run in HQ and for the CEO's run in any project. Validated
  on every call against the **`heartbeat_runs` row** (`id=run_id`, member/team match,
  status `running`); when the run finalizes the token is rejected on the next call —
  revocation for free, no token store.
- **Chat-session JWT** — minted per chat turn (`signChatSessionJwt`), validated against
  the **`chat_sessions` row** (live statuses only; `suspended` is rejected). Its scope is
  stated at mint time (`ChatSessionScope`) and `verifyToken` derives the claims from the
  payload, never assumes them: a CEO turn is `cross_project`/`cross_team` true (its
  job is instance-wide coordination, 30d TTL); a worker or Captain chat turn is bound
  to its own project team, both false, with a 24h TTL re-minted per turn.

By surface: **REST** is the human/browser API (user JWT only). **MCP** accepts the **agent
JWT** (internal per-run, and the chat-session JWT that shares its principal type) and the
**API key** (external, instance-scoped). The auth middleware refuses both on `/api` from one
table (`REST_REFUSED_AUTH`), so REST route handlers never see an agent or key principal and
carry no agent-only branches. An agent run reaches Hezo through `POST /mcp` and the multipart
upload at `POST /mcp/assets` only. An external caller can obtain neither a user JWT (needs the
master-key seed) nor an agent JWT (minted only for a server-side run), so an API key is its
only way in. Although an approved key is admin-equivalent, admin-equivalence applies only to
its MCP surface (and the instance-management MCP tools).

**Authorization** (`AGENTS.md` › Route authorization is authoritative). Routes with
`:projectId` resolve the project → its backing team and verify access **per request** in
`requireProjectAccessMiddleware`, exposing `c.var.projectId`/`c.var.teamId`. Nested
resources verify ownership of the parent project via WHERE/JOIN before any read/write.
Global endpoints still check the resource's team. WebSocket subscriptions verify room
membership. MCP tool handlers enforce the same checks as their REST equivalents. Human
team members hold `MembershipRole` `admin` (full authority — the "board") or `member`
(scoped by `project_ids`); the first user is the instance superuser.

**Known gap: no general API rate limiting.** The REST, MCP and WebSocket surfaces are
unthrottled. The one exception is password auth - `routes/auth.ts` keeps an in-memory
brute-force counter (5 attempts, then a 60s lockout with exponential backoff capped at
1h, HTTP 429) on the password-verify and password-change paths.

**Framing.** Every response leaves with `Content-Security-Policy: frame-ancestors 'none'`
unless the route wrote a policy of its own: `framingMiddleware` (`middleware/framing.ts`) is
the outermost middleware in `buildApp`, and `serveStartupRequest` applies the same
`refuseFraming` by hand because it runs before the app exists. The one route with its own
policy is the signed asset route, which serves agent-authored HTML under `sandbox` and is
framed by the app's own asset viewer - so that policy is kept, and it names itself the one
allowed ancestor (`frame-ancestors 'self'`) rather than taking `'none'`, or the viewer would
break. The control plane that provisions hosted instances sends the same
`'none'` on its documents; the point on both sides is that no third-party page can draw its
chrome around the master-key gate or the sign-in screen.

---

## 11. Web frontend

React 19 + **TanStack Router** (type-safe route tree under `packages/web/src/routes/`:
`home/`, `projects/$projectId/...`, `settings/`, `preview/`) + **TanStack Query** for
server state. Tailwind + Radix UI primitives (shadcn-style) under `components/ui/`.

**Data flow.** The client fetches through React Query; the server broadcasts row-change
events over WebSocket (UUID-keyed rooms), and the client **invalidates the matching query
keys** to refetch. There is no client-side local query engine. The hard rule (`AGENTS.md`
› Slugs vs UUIDs): **query keys use the route-param slug**, WebSocket rooms use UUIDs, and
`useWebSocket` takes both — mixing them silently breaks realtime updates. Project
**creation** is the exception to the per-team room model: a brand-new project lands in a
team whose `team:<uuid>` room no client has joined yet, so creation also emits a
payload-free `ProjectsChanged` signal on the global `projects:global` room (which every
shell watches). Clients react by refetching the per-caller-authorized project index, so the
left project rail updates live — for the dialog, the CEO's `create_project`, and other
sessions alike — without a row on the shared room leaking a project a user can't see.
`ai-providers:global` is the same arrangement for a provider list that changes with no
request from any client (a hosting plan adding or withholding the managed credential):
a payload-free `AiProvidersChanged`, after which the client refetches its provider views.
The setup gate watches that room (`useSessionWebSockets`), not the shell: it draws the setup
wizard in the shell's place while no provider is configured, the wizard is the screen the
signal is for, and the gate stays mounted under the shell, so the signal is heard in both
directions. The gate also runs the full refetch after a dropped connection heals
(`useInvalidateOnReconnect`), for the same reason: a signal sent while the socket was down is
lost, and the wizard has no other way to catch up.

**A rename moves the route.** Renaming a project rewrites its slug and the server keeps no
slug history, so every request under the old slug fails from that moment. The project layout
(`hooks/use-follow-project-rename.ts`) remembers which project the route's handle named while it
resolved; once a refetched index no longer knows the handle, it swaps the project's new slug
into the address in place. The index refetches after every rename - the settings save
invalidates it, and a rename made elsewhere arrives as the team room's `projects` row change -
so this one mechanism covers both. The memory is keyed by handle, so a typed unknown slug never
jumps to the project viewed before it.

**Row-change → project-slug resolution** (`resolveProjectSlugForChange` in
`hooks/use-websocket.ts`) picks a resolver per table, and getting it wrong silently drops
the event (an unresolved row invalidates nothing):

- **`projects`** resolves by the row's **own `id`** — the row *is* the project, and no
  `projects` row carries a `project_id`. It must not use the generic resolver: that falls
  through to `team_id`, which maps a team-wide row to the team's *non-internal* project and
  so can never resolve **HQ**. Several call sites also broadcast a partial row (`{ id,
  container_status }` from the startup container restart and the self-heal re-attach in
  `job-manager`, plus the progress-summary and designated-repo writes) carrying neither
  `project_id` nor `team_id`; keying on `id` covers those too.
- **`tasks` / `task_comments` / `heartbeat_runs` / `agent_wakeup_requests`** resolve by
  `project_id` **only** — never the `team_id` fallback, which would misattribute one
  project's high-frequency activity to another and storm its caches.
- **Everything else** resolves `project_id` first, then falls back to `team_id`.

**A partial row must still carry the ids the resolver reads.** Most broadcasts send the
full DB row, so `project_id`/`team_id` come for free; a hand-built payload (`{ id, status }`)
resolves to nothing and the event is silently dropped. Two helpers exist so those payloads
cannot drift: `broadcastCommentFamilyChange` stamps `project_id` on comment-family rows
(whose tables have no such column), and `broadcastConnectorChange` stamps `team_id` +
`project_id` on every `mcp_connections` row. The connector case is the one where the drop
was visible: an OAuth (re)connection is written from the popup's callback, so this
broadcast and the popup's own `hezo-oauth-success` postMessage
(`useOAuthSuccessRefetch`) are the open Connectors page's only two update channels, and
with the broadcast unresolvable a reconnected connector kept its amber "Needs reconnect"
badge until a reload.

**Container-state convergence.** The container status banner
(`components/container-status-banner.tsx`), the CEO chat's HQ gate, and the create-project
gate all derive from one `useContainerHealth(project)` reading `container_status` off the
project index, and provisioning ends with a single `projects` UPDATE broadcast. WebSocket
events have no replay, so the index also **polls every 10s while any container sits in a
transient state** (`creating` / `stopping` — deliberately not the `null` of a torn-down
project, which would poll forever). That bounds the damage of a missed transition to a few
seconds of stale banner instead of "stuck until the operator reloads the page."

The **banner reports errors only**. It used to announce provisioning and base-image builds
too, from when a project had one container whose bring-up was an event; a project now gets a
container whenever a run needs one, so "provisioning" fires on almost every page several
times an hour about something the operator did not ask for and cannot act on. The banner
links to the global Containers page, where the failed container is addressed as itself.

**Containers are a global surface** (`routes/settings/containers/`), tabbed into a list and
the limits: `index.tsx` is one row per real container across every project (backed by
`GET /api/containers`, polled - the pool table has no row-change broadcast to key off),
`$containerId.tsx` is one container's page with its log and the only lifecycle action there
is, Remove, and `settings.tsx` holds the backend switcher and the memory/RAM/disk limits. The
project's own Container page keeps only what is genuinely per project: the caps its containers
are provisioned with, the image, the dev ports, and the stranded-commits warning. Container
log rooms are keyed on the **container** (`wsRoom.containerLogs(containerId)`), not its
project - a project-keyed room merged several containers' output into one stream and served it
as whichever container the page happened to be showing.

**The project menu follows the route.** The rail (every project, plus a pinned HQ) is
always there; the 208px menu beside it belongs to the route's own project, so a global
route — settings, the marketplace, the cross-project inbox — renders full-width and HQ is
reached from the rail. One exception, and it is declared by the route rather than inferred:
`staticData.hqMenuFallback` (today only `/home`) lets the landing page borrow HQ's menu
while zero projects exist, since until the first one is created there is no project-scoped
route to reach HQ's own pages from. `staticData` is also how a route opts out of the shell
entirely (`bare`, the standalone document preview). Keying the fallback on "no projects yet"
alone is the bug it replaced: it fired on every global route at once.

**Overlay lifetime across navigation.** Overlays rendered under the `<Outlet />` unmount on
navigation; the ones rendered by the shell chrome in `routes/__root.tsx` — the project rail's
New project dialog, the mobile nav drawer, the Cmd/Ctrl+K search palette, the CEO chat — sit
above it and keep their `open` state, so a link inside them swaps the page underneath and
leaves the overlay covering it. `hooks/use-close-on-route-change.ts` is the single seam. It
fires on a real **pathname** change only: search params are page state (a task filter, an
assets folder) and a hash is an in-page jump (the comment deep-link executor strips
`#comment-…` once it settles), so neither counts, and it never fires on mount. Closing at the
route rather than in each link's `onClick` is deliberate — the global Cmd/Ctrl+K handler is a
`window` keydown listener and Radix only intercepts Escape, so the palette opens on top of an
open modal and navigates from somewhere that modal never sees. The CEO chat is
**viewport-conditional**: only its blocking presentation - the mobile full-screen sheet, which
takes the scrim - reacts and closes on navigation; the desktop **right rail** is a deliberately
persistent companion that survives navigation and takes no scrim. It survives only within its
room's scope: a **team room** (an agent DM or a group room) closes, and the selection resets to
the CEO, once the route no longer names the room's project - another project or a global route -
so one team's conversation never sits over another's work. A team room carries its project's
UUID beside the slug its requests go to. It stays while the route param equals that slug, or
resolves to that UUID (the id alias, or the new slug after a rename), and in the second case
adopts the route's handle, since a renamed project's old slug resolves nowhere. Adopting only
once the route has moved keeps the handles from disagreeing while the index no longer knows the
old slug. `chatRoomKey` keys team rooms by the UUID, so the queue survives the re-point;
`repointTeamRoom` carries the room's cached history to the new slug's key, so the room never
reloads (and leaves its conversation) mid-reply; and `useChat`'s stream handlers rebind on the
cache key, not the room key, so they patch the entry the view reads. Its activation refetch
stays on the room key: the server's copy of an in-flight reply is empty until it completes, so
refetching a carried-over stream would wipe it. The
reset runs while the dock is closed too, so the next launch never renders a room from the project
left behind for the one frame before its own room lands. The CEO and HQ threads are unscoped and
stay. Every team-room launcher sits inside that room's project, so the switcher never carries a
room from another project. The
rail runs from under the `h-12` shell header to the bottom, flush to the right edge, overlaying
the page rather than displacing it, and is drag-resizable through `useResizableSplit` with
`measureContainer` - a `fixed` panel shares the viewport rather than a grid track, so it also
re-clamps on `window` resize instead of observing a cell - persisted under
`hezo_chat_rail_width`. A header toggle **maximizes** the dock: on desktop it stays anchored right
and widens to the full viewport below the header (only the width changes, so the panel motion
carries it), on mobile it goes edge to edge over the header. `ChatSurface`'s `maximized` prop pads
the thread and composer to a centered 52rem column and lifts the composer's cap from 8rem to 40%
of the viewport. Maximized is a view of the open dock, not a session: it is never persisted and
resets whenever the dock closes, Escape restores it before Escape closes the dock, and on desktop
a pathname change restores the rail rather than closing it - maximized blocks the page, the rail
does not. The room switcher is a `SearchableSelect` on the room title (grouped,
type-to-filter), not a row of its own; its panel takes Escape before the dock does.

**Connection indicator.** `useConnectionMonitor` (`hooks/use-connection-status.ts`) drives a
module-level store from two signals - `navigator.onLine` (catches a dropped network an
already-open half-open socket hasn't noticed) and the socket's own `connected` flag (catches a
server that went away while the route is intact) - gated on "connected at least once" and
debounced ~2s so a mobile radio blip doesn't flash. The store is a module singleton rather than
a context because the writer lives inside `SocketProvider` while the reader, the global
`<Toaster />`, mounts outside the provider and the router in `main.tsx` (which is also why
`I18nProvider` sits above both - the toast copy goes through `t()` like everything else). The
indicator renders as a persistent, non-auto-dismissing toast ("Connection lost / Reconnecting…"
plus **Retry now**, wired to the socket client's `reconnect()`). It is **user-dismissable** - close button or
right swipe, both through Radix's `onOpenChange` into `dismissConnectionOffline()` - which
hides it for `DISMISS_SNOOZE_MS` (20s) and then re-surfaces it if the socket is still down;
reconnect attempts continue untouched underneath, so the snooze only silences the notice. A heal
discards the snooze, so a fresh drop always surfaces immediately.

**Page visibility gates all of it** (`lib/page-lifecycle.ts`, the one home for the
foreground/background signal - it has two consumers). A mobile OS freezes a backgrounded PWA:
timers stop and the socket dies, so launching the installed app from the home screen reliably
starts from a drop the app caused itself. Two halves handle it. The **client redials on resume**
(`WebSocketClient.handleVisibility`) rather than waiting out RWS's backoff ladder, whose pending
timer was frozen along with everything else - `reconnect()` recreates the RWS instance, so the
dial is immediate and `subscribedRooms` replay on open. It redials unconditionally when the page
was hidden longer than `RESUME_STALE_HIDDEN_MS` (30s) even if `readyState` still reads OPEN,
because a socket frozen that long is commonly half-open over a dead TCP connection. The
**indicator surfaces nothing while hidden** and, for `RESUME_GRACE_MS` (8s) measured from the
resume, holds its fire - long enough for that handshake, and a page that was never backgrounded
keeps the plain 2s debounce. None of this branches on device: "the page came back" is the signal,
which is correct on a mobile PWA and inert on a desktop tab switch.

**Liveness probe.** A socket whose peer has vanished keeps reading OPEN until something tries to
write, and browsers never expose RFC 6455 ping/pong frames to page code - so liveness rides an
ordinary message pair, `WsClientAction.Ping` → `WsMessageType.Pong` (answered by `handleWsPing`
ahead of the server's subsystem guards, so a probe is never met with silence). The client probes
an idle socket every 30s and redials if nothing arrives within 5s; **any** inbound frame settles
the probe, not just the pong, so a burst of log frames delaying the reply cannot trip it. The
interval is **parked while the page is hidden** - a probe loop waking the radio in the background
is the battery cost this whole path exists to avoid - and doubles as a keepalive against carrier
NAT and proxy idle timers, which commonly reap a silent connection after 30-60s. Each dial carries
a generation counter its handlers check, so a superseded socket's late `onclose` cannot report the
replacement as down.

**Lazy comments feed.** A task's comment thread can be long, so the feed
(`components/task-detail/comments-section.tsx`, virtualized with react-virtuoso) loads in
two payloads off the one `GET …/tasks/:taskId/comments` route. On mount it fetches a
**skeleton** (`?view=skeleton` → `useCommentSkeletons`): metadata + reactions for every
comment, with text bodies and attachments omitted (a `text_length` hint sizes each row's
placeholder; for a text row with technical details it is the summary's length, since the
details render folded). Non-text comments (system/run/action/…) keep their small `content` and render
straight from the skeleton; inline-event rows (system/run) never need a body. A text row's
**body** (`content` + attachments) loads on demand: an `IntersectionObserver` tracks which
rows are on screen and, once the thread *settles* (a ~170ms scroll pause — a fast fling never
pauses, so it fetches nothing), the visible rows' ids are handed to a batched loader that
coalesces them into one `?ids=a,b,c` request (`ensureCommentBodies` → React-Query-per-id
cache, `useCommentBody`). A `?view=skeleton` list is index-ordered by
`idx_comments_task_created`; API clients still get the eager full payload (default mode). Deep-link (`#comment-<id>`) targets load their body eagerly so the anchor
lands on stable height. Reactions stay on the skeleton row (one source of truth), so their
optimistic mutation and WS invalidation are unchanged.

**Which rows a thread read returns.** `task-thread.ts` also names the three categories a
reader can ask for - `conversation` (what people and agents wrote, plus anything awaiting a
person), `events` (status, assignee, title and parent changes, task links, run-failure
notices) and `runs` (one marker per agent execution) - as a `Record<CommentContentType, …>`,
so a content type added later is a compile error until someone categorises it. An
unrecognised type reads as `conversation`: an unknown row is shown, never silently withheld.
`lib/comment-filters.ts` turns a selection into SQL for both surfaces.

**The two surfaces default differently, on purpose.** MCP `list_comments` defaults to
`["conversation","events"]`; the REST route defaults to every row. The agent's scarce
resource is the context window it reads a thread into, and on a task open for months the run
markers are the bulk of it while `list_task_runs` reports the same executions with their
outcome attached. The browser's constraint is the opposite: `TaskView.Detailed` renders every
row, and `summarize()` counts the run and system rows to label each folded group, so a
filtered default would silently empty those chips. One filter, one vocabulary, two defaults.
The default selection is spelled as the literal `content_type <> 'run'::comment_content_type`
so the planner can prove it implies `idx_comments_task_created_no_run`
(`065_run_health.sql`), whose key carries `id` as well so the keyset tuple is an index
condition rather than a filter.

**A page is narrowed, never rejected.** `limit` x `excerpt_chars` at their defaults exceeds
`MCP_RESULT_BYTE_LIMIT`, so a full page of long comments used to be discarded whole with a
`result_too_large` telling the caller to retry smaller - which is how one production run came
to walk an 850-row thread three times at three different excerpt widths. The width is now
derived from the page size, with a shrink loop behind it for the part arithmetic cannot cover
(structured bodies and attachment URLs are returned whole), and the value used comes back as
`excerpt_chars_applied`. `getCommentsFull` remains the one deliberately unbounded read here -
no `LIMIT` at all - because the web app needs the whole thread to fold it.

**A write never reports failure after it commits.** The byte cap is a read-side guard: over
it, a read discards its result and tells the caller to split and retry. Applied to a write,
the same answer arrives after the row is saved, so the caller repeats a write that already
happened. That is how one agent posted a 3.9 MB archive as 110 comments, and how an oversized
`create_tasks` batch was created twice. For a tool registered `write: true` the wrapper
returns `oversizedWriteAck` instead: `result_truncated: true` and the identifiers of what was
written. `create_comment` and `update_comment` never return the comment text or `search_tsv`
(`TASK_COMMENT_ROW_COLUMNS`, `commentWriteAck`), and comment text is capped at
`COMMENT_TEXT_MAX_CHARS` by one `@hezo/shared` check that the REST route, both tools and the
web composer call. The runner's handoff-delivery guardrail is the one writer that fits text to
the cap instead of refusing it (`fitCommentForDelivery`), because the message it delivers would
otherwise be lost.

**Catch-up has an end.** Each task run's prompt carries the timestamp its previous run on
that task finished plus how much is new since (one seek on `idx_runs_member_task_finished`,
added by `061`), and names the exact `list_comments(since: …)` call. Without that an agent was
told to read the full thread and to follow every cursor to the end, from four surfaces at
once, every run, forever. Task threads still have no compaction - unlike chat sessions, which
compact and evict (`chat-memory.ts`) - so a standing task's thread grows without bound; the
filter and `since` make that affordable rather than solved.

**Thread views.** The feed renders a *row model*, not the raw comment list. The rule that
builds it lives in `@hezo/shared` (`task-thread.ts`): a row stays visible if it is
something a person said (`text`) or something a person can act on (`action`,
`credential_request`, `connect_required`, `asset_deletion_request`, `preview`), plus the
two run rows the same test exempts - the task's **active** run, which renders as the
working row, and the **retryable** one, which carries a Retry button. Everything else
(completed runs, every `system` kind) folds. `buildThreadItems` collapses *contiguous*
foldable rows into groups keyed on their first row's id, so a group keeps its expanded
state across a refetch and as later events join it; `TaskView.Detailed` returns every row
as its own item, which is what makes both views one feed rather than two. Virtuoso is
keyed on the item key rather than a comment id, and a `#comment-<id>` deep link resolves
to a **comment id** (not a list index, which the fold would move) and expands the group
holding it before the scroll executor runs.

Which view a thread opens in is `default_task_view` in `system_meta` - instance-wide,
superuser-writable through `PATCH /api/instance-settings`, surfaced at Settings ›
Appearance. There is deliberately no per-user layer: the rail control on a task overrides
the view for that page visit only (plain route state, writes nothing), so there is one
value and nothing that can go stale. `tasks.active_run` carries the run's `id` for this -
without it the thread could only guess which of its run rows is the live one.

**Mutations** (three strategies, by shape — see `AGENTS.md` › Web frontend mutations):
**optimistic + rollback** (default for field edits/toggles/reactions, via
`useOptimisticMutation`), **response-driven** (creates and server-validated fields like
task `status`; security-sensitive mutations like credential fulfillment **must** stay
here), and **invalidate + refetch** (validation-heavy / long-running work). Errors toast
on rollback; successes are confirmed by the UI change itself.

**Locale.** The instance has one display locale - language, date field order, and money
punctuation - recorded by the request that enrols the master key (`POST /api/auth/setup`
carries the gate's current `LocaleSettings`, persisted only when none is configured), by a
`seed` block on a provisioned instance (§ *Hosted first run*), or from the gate's corner
switcher, and editable afterwards at Settings › Languages & formats. There is no language
step of its own: the master-key gate renders in the browser's language and that is what
setup records. It is global (no per-user override) and lives in three `system_meta` keys, so
it needed no migration.

Three axes rather than one BCP-47 tag: field order and month language are independent (there
is no `Intl` locale meaning "German month names in ISO order"), so `formatDateIn`
(`@hezo/shared` › `i18n/format.ts`) builds dates field-by-field from a
`Record<DateFormat, Descriptor>` table. `formatNumber` picks separators via a representative
locale, and `formatCompactNumber` shortens a token count in the reader's language.

The locale rides on the **public** `/api/status` payload, because every pre-auth screen
renders in it before a credential exists (the boot-time status handler omits it - no DB is
open yet). `I18nProvider` (`lib/i18n`) wraps `ThemeProvider` in `main.tsx`, above both the
router and the `Toaster`; it seeds from a localStorage *render hint* to avoid a first-paint
flash, then adopts the server value - but only once `localeConfigured` is true, since the
pre-choice default would otherwise overwrite `navigator.languages` detection, which is the
language the first gate renders in and the setup request then records.
`lib/format-date.ts` keeps its exported signatures and reads the active locale from module
state (sound because the locale is global and the provider is its only writer), so its
consumers were untouched. Catalogs are committed JSON per language, statically imported, with
lookup falling back language → English → the key.

Two lookup primitives, both keyed by `MessageKey = keyof typeof en` so a typo is a compile
error. `t()` interpolates `{name}` tokens over `Record<string, string | number>` and returns a
string. `<Trans k vars>` is its node-aware counterpart for a sentence that embeds React nodes -
a `<Link>`, an `<em>` - which `t()` cannot express: it splits the same `{name}` template and
interleaves `ReactNode` vars, so the *whole* sentence stays one catalog entry and each language
places the nodes in its own word order. Splitting such a sentence into per-fragment keys instead
would freeze English word order into every translation. The system-comment timeline entries
(`system-comment.tsx`) are the worked example. Note `TASK_STATUS_LABELS` in `@hezo/shared` is
still English, so a translated status sentence carries English status words until the board's
status vocabulary is localized too.

`LanguagePreview` (`lib/i18n`) nests a second `I18nContext.Provider` so the locale editor's
card renders in the language the operator just picked, before it is saved - the card *is* the
language picker, so it has to answer in the language being chosen. It shares `buildI18nValue`
with the real provider (one lookup path, never two), overrides **language only** (date and
money formats apply on save, and already preview inside their own option rows), and reuses the
outer context value by identity when the previewed language matches the committed one. It
touches nothing global - no render hint, no `document.documentElement.lang`, no
`setActiveLocale`, no request - which is what makes it droppable with no cleanup on unmount or
cancel. `LocaleEditor` therefore splits in two: the outer half owns the draft and reads the
*committed* locale (so the re-seed effect can never be re-entered by a preview), the inner half
renders under the preview. Its hosts pass a `MessageKey` rather than a translated
`submitLabel`, since a string translated in the host is frozen in the committed language.

`PATCH /api/instance-settings/locale` is the single write path. It is listed in
`PUBLIC_PATHS` but self-authenticating: open only while `masterKeyManager.getState()` is
`unset` (exactly the window `POST /api/auth/setup` is open in), admin-only after, resolving
the bearer in-route via `requireAdminEquivalentBearer`. It used to key on an enrolled admin
password, which a hosted instance never has - an issuer signs it in - so on every tenant the
route stayed world-writable for life. The language button that hosts the editor appears only
on pre-auth surfaces; an unauthorized save there applies to that browser alone rather than
failing, and on a self-hosted instance that now covers the gap between the key and the
password step as well.

**Responsive.** Mobile-first is mandatory — build the mobile layout first, enhance with
`sm:`/`md:`/`lg:`. Three breakpoints (mobile <768px, tablet 768–1023px, desktop 1024px+).
Every UI change must work at all three, and its browser test must verify mobile
(`AGENTS.md` › UX).

**Project Dashboard.** Opening a project (`/projects/:slug` or a rail click) redirects to
`/projects/:slug/dashboard`, which is also the project sidebar's title link. It is the
project's only status surface - the Progress page it absorbed no longer exists. Each band
loads from the endpoint that already serves it - budget status + daily costs,
the needs-you groups, in-flight tasks, progress summary, goals, agents (for the active-agents strip and
the roster count) - so the page adds no aggregate route of its own, and the metric strip is
a second projection of those same queries rather than a sixth request. The order is fixed:
metrics, what needs the admin, then the two columns (work in flight, summary and active agents;
goals over spend), then the heartbeat history. HQ (`is_internal`) omits the summary, goals,
spend and heartbeat history. Query keys use the route-param slug; WebSocket invalidation
covers the tables that feed each band.

Usage reads `group_by=day` rather than the ungrouped form: it yields the sparkline series
*and* `total_tokens` in one request, where the ungrouped form lists usage entries to render
one number.

The dashboard shows **no per-project container state**. A project does not own a container
any more (see § Container pool), so `projects.container_status` names only whichever
container was provisioned or stopped last, and its `stopped`/`creating` values are the
ordinary case rather than a fault. The one container state worth an operator's attention -
a pool member the pool has given up on - reaches every project page through
`ContainerStatusBanner`, which reads `failed_container_count` via `useContainerHealth`.

**The inbox shows one card per task.** `listAskGroups` (`services/ask-groups.ts`) groups and counts
`admin_mentions` in SQL, so a card's counts hold however many asks its task carries, and it serves
both `GET .../inbox/ask-groups?archived=` and `GET .../inbox/needs-you`, newest first by the ask each
card shows. A group counts every ask in
its view (`unread_count`, `total_count`) and carries one whole ask: the newest unseen one, or the
newest of all once everything is seen. A card opens the oldest unseen ask. The cards and a task's
asks both page with a keyset cursor, and the dashboard reads them to the end, because it searches,
sorts and numbers them itself. `buildAskLine` shows the
sentence that asks, looking in the summary and then in the technical details, and falls back to the
start of the summary. `/inbox/count`, the badge, counts
cards (tasks with an unseen ask, plus pending approvals), not asks.

`needs-you` returns the ask groups and pending approvals, both capped, and the true `card_count`,
`task_count` and `ask_count`. That set is deliberately **the project inbox's unread set, exactly**:
the widget is headed by an "Open inbox" link, so it may not carry a card the inbox cannot render, and
viewing an ask drops it from the dashboard while the inbox keeps it under Read. The global home's
"Needs you" section reads the same groups, and the task list's banner reads `/inbox/count`, which counts
the same cards.
`test/inbox-parity.test.ts` and
`packages/web/test/dashboard-inbox-parity.test.tsx` hold both dashboards to their inboxes.

**Seen means the question was on screen.** The task thread marks an ask read when the active `@admin`
that asks (`data-admin-ask`, picked by the ask's `mention_index`) has been at least half visible for a
moment in a visible tab (`hooks/use-seen-on-view.ts`). A comment that asks without a mention, such as a
credential request, is judged whole. Technical details that hold an unseen ask start open, and an ask
in details the reader has closed stays unseen. A notice that asks is never folded into the events
(`askingRowIds`). When a mark fails, the next try waits longer each time. Opening a card, or a fast scroll past the comment, marks nothing. This observer is separate
from the one that loads comment bodies. `GET .../tasks/:taskId/asks` lists the task's unseen asks,
oldest first. `useTaskAskMarkers` holds that order for the visit, so "Next" neither skips nor repeats as
asks are viewed. The comment's header carries an `@` marker while its ask is unseen, the same height as
the header's own text, so the thread does not move when it goes. The side panel lists the unseen asks in
a capped, scrolling list.

**An `admin_mentions` row is an inbox row, not only an `@admin` mention.** `fireAdminMention`
raises one per admin (team admin member_users ∪ all superusers) for any comment that needs a
human, whether or not it carries `@admin` text - `request_credential` raises one so a
credential ask is visible and dismissable outside the task thread it was posted in.
Consumers discriminate on the anchored comment's `content_type`, which the inbox and
needs-you projections both carry along with `credential_name`; `packages/web/src/lib/inbox-row-kind.ts`
is the single home for how each kind is labelled across the three surfaces that render
them. Read state is per user (`read_at`), and acting on the request clears it for everyone -
`fulfill-credential` and `resolve-asset-deletion` both mark the comment's rows read, the
same way resolving an approval retires it. Migration `057` backfilled rows for the
credential requests that predate the fan-out. Each row's `snippet` is the comment's summary (the text above its technical-details marker) run
through `markdownToPreviewText` (`@hezo/shared`) and truncated - a preview line renders as
plain text on all three surfaces, so a stripped body is the only form that reads as prose
rather than source. `buildHighlightedSnippet` (search results) normalises through the same
function, so one strip serves every preview line in the product.

**Inbox ordering is a view concern, and its comparator is total.** Approvals and ask groups
arrive from two endpoints and are merged in the browser
(`components/inbox-view.tsx`) - so the order the user sees is decided client-side and
nothing about it reaches SQL. `compareInboxRowsForSort` (`web/src/lib/inbox-sort.ts`) is
the single home for it: newest or oldest by `created_at`, then **the row key**
(`approval:<id>` / `mention:<id>`) as a tiebreak. The tiebreak is load-bearing rather than
cosmetic - two feeds interleaved on one timestamp otherwise sit in whatever order the merge
produced, which is not stable across renders. The chosen order lives in each inbox route's
`sort` search param, written as absent for the default, so a link carries it and the
project and global inboxes hold it independently. The two dashboard previews stay
newest-first: they are top-N previews, not lists, and the parity contract above is about
which rows they carry, not their order.

**Task list ordering: two tiers, then the chosen sort.** `buildTaskListOrderBy`
(`lib/task-sort.ts`) prefixes every sort mode of `GET /api/projects/:projectId/tasks` with
two boolean keys, so the caller's sort only orders *within* a tier:

1. **A run is in flight or queued** - `taskActiveRunExistsSql`, the same fact the row's
   `has_active_run` and the amber pulsing dot carry.
2. **The task is waiting on the admin** - `adminActionPendingSql`, projected on the row as
   `admin_action_pending`. Two legs OR'd: an unread `admin_mentions` row for the *viewing*
   admin (what the blue `@` icon shows), or an ask comment nobody has answered
   (`chosen_option IS NULL` on an `action` / `credential_request` / `asset_deletion_request`
   comment). The second leg is what the icon misses: a pending hire, goal-suggestion or
   repo-setup card parks a task on a human while raising no inbox row at all, and a
   read-but-unresolved credential request drops out of the first leg while still being
   unanswered. `connect_required` is excluded - it never sets `chosen_option` (a
   connector's resolved state lives on its `oauth_status`), so it would read as unanswered
   forever.

Because it is server-side it reaches every consumer at once - the pinned In-progress
section, the infinitely-paged Backlog (where a client-side sort could only reorder pages
already fetched), and the dashboard's in-progress widget. Only the first leg of tier 2 is
per-user, so an agent or API key sees the tier driven by unanswered asks alone, the same
way `unread_ask_count` already reads zero for them. Two deliberate exclusions:
under the default `work_order` sort the web "Done" section re-sorts terminal rows by
`updated_at` client-side, overriding the tiers (any other sort keeps the server order, so
a column sort reads the same in all three sections); and MCP `list_tasks` keeps its keyset
`created_at` order, which the tiers would break.

The sort fields are `TASK_LIST_SORT_FIELDS` (`@hezo/shared`), shared with the web list's
column headers and its persisted filter. Every field except `work_order` reads one key from
the `SORT_KEY_SQL` table (`title` lower-cased, `status`/`priority` in enum order, `assignee`
as the caller's display-name expression, `NULLS LAST` either way), then breaks ties on
`number` so offset paging never repeats or skips a row. No index serves this ORDER BY - the
tier `EXISTS` keys lead it - so a new field needs no migration. The `search` filter matches
title, description, identifier, and the assignee's display name or slug; the assignee leg is
an `EXISTS` rather than a join so the join-free count query applies the same filter. The ask leg's predicate is spelled with enum **literals** so it matches migration
`059`'s partial index (`idx_comments_pending_ask`) verbatim - a parameterized `IN` list
leaves the planner unable to prove the implication under a generic plan, and the index
goes unused.

**PWA / installability.** The SPA ships a web manifest (`packages/web/public/manifest.webmanifest`,
`display: standalone`, brand icons under `public/icons/`) and a deliberately **network-only**
service worker (`public/sw.js`, registered from `main.tsx` via `lib/register-sw.ts`). The worker
caches nothing — its only job is to satisfy the browsers' installability criteria so they offer
"Add to Home Screen"; a caching worker could pin clients to a stale build and fight the
self-update/restart flow. On mobile, `PwaInstallPrompt` (rendered in the shell, gated `lg:hidden`)
surfaces a dismissible bottom card: Chrome/Android replays the captured `beforeinstallprompt` for a
one-tap install (`useInstallPrompt`), while iOS Safari — which has no programmatic prompt — shows
the manual Share → Add to Home Screen steps. Already-installed (standalone) and recently-dismissed
states stay silent. Serving requires `.webmanifest` → `application/manifest+json` in both static MIME
maps (`startup.ts`, `scripts/bundle-static.ts`), and `.png` for the icons themselves.

**Icon variants.** `packages/web/brand/icon-geometry.ts` is the source of truth for every icon
bitmap; `packages/web/scripts/generate-icons.ts` rasterizes it via Playwright's Chromium into
`public/icons/`. Four variants exist because the manifest's three `purpose` values are genuinely
different jobs, and one bitmap cannot serve them:

- `any` (192, 512) — rounded plate, frame at full size. The unmasked face: browser tabs, favicon.
- `maskable` (192, 512) — **full bleed, no self-rounding**, lockup shrunk into Android's safe zone.
  The launcher supplies the only rounded edge, so nothing nests inside its silhouette.
- `monochrome` (512) — the maskable lockup as alpha only, for Android 13+ themed icons. No
  background: the system tints the alpha channel, so a filled plate would tint solid.
- `apple` (180) — full bleed, not self-rounded (iOS applies its own superellipse), fully opaque
  (iOS composites transparency against black).

Each manifest entry carries a **single** `purpose`; a combined `"any maskable"` claims one bitmap
is correct for two jobs and is what produced a clipped, white-banded icon on One UI.

**The safe-zone solve.** Android guarantees only the central 80% circle (radius `0.4 × 514`)
survives every launcher mask. A rounded square's furthest point from centre is its outer corner
arc, `(H - R) × √2 + R`, so tight corners throw the frame's extremes far out along the diagonal —
the brand frame as drawn in `logo.svg` reaches 138% of that budget. Rounding the corners pulls the
extremes in and buys size: `solveFrameSide()` inverts the equation, and at a corner ratio of 0.55
the frame solves to 334 units against 291 at the brand's own 0.115, for the identical budget. The
masked variants therefore keep the frame with softened corners rather than dropping it or shrinking
the whole lockup.

**Generation is author-run.** `bun run build:icons` regenerates and the output is **committed** —
it is deliberately not part of `bun run build` or `bun run dev`, both of which run in every CI job
and on every contributor machine and must not require a browser binary (same posture as
`build:marketplace`). Drift is caught by `packages/web/test/pwa-icons.test.ts`, which decodes the
committed PNGs with a dependency-free reader (`test/helpers/png.ts`, `node:zlib` over IDAT) and
asserts dimensions, edge-to-edge painting, full-bleed opacity, and safe-zone reach. That test
exists because both faults it covers actually shipped: every icon was missing its bottom 87 pixels
(an out-of-band generator screenshotted headless Chromium at a window size whose viewport paints
shorter than the image it writes), and the maskable variant had no safe zone at all.

---

### Hosted first run

A hosted instance (one with an `sso` block, § *Configuration resolution*) is provisioned
by a control plane on someone's behalf, and arrives with a `seed` block carrying what that
person already told the plane: their language and, when they wrote one, a project brief.

The gate order on any fresh instance is: the boot screen while `/api/status` reports
`starting`; `MasterKeyGate` (`unset`, then `locked` on every later restart) with the corner
locale switcher; on a hosted instance `SsoRedirect` to the issuer and back with `#sso=`; then
`SetupGate` with the AI-provider step (the password step is omitted when an issuer owns
sign-in); then `/home`. There is no language step: the master-key gate renders in the
browser's language, the corner switcher can change it, and the setup request records
whichever is showing - unless the seed already did.

**A key-holding instance (`custodianMasterKey`) never reaches `MasterKeyGate`**: it serves
only once unlocked, and any other outcome stops startup, so its order begins at
`SsoRedirect`. One whose plane provides a model (`managedModel`) skips the AI-provider step
too, since the boot has already written that credential. Settings -> Users & access draws no password form wherever an issuer owns
sign-in, since the server answers `SSO_ONLY` to every password change there.

`shellGate` (`lib/shell-gate.ts`) is that order as one pure decision; the root switches on
it, and the support chat reports the same name.

`services/seed.ts` is the one consumer of the block, and the two halves land at the two
points where the instance can first act on them:

- **The locale, at boot.** `applySeedLocale` runs in the `workspace` startup phase after
  `seedDefaultTeam`, before the app serves, and writes `seed.locale` into `system_meta`
  only when `instanceLocaleIsConfigured` is false. `/api/status` therefore reports
  `localeConfigured: true` from the first request, and `useSyncInstanceLocale` adopts the
  language on every browser. A locale anyone chose - from the gate's corner switcher or
  from Settings - is never overwritten, on this or any later boot.
- **The brief, once the CEO can answer.** `deliverSeedBrief` sends it through
  `ChatSessionManager.sendTurn` as the superuser's own first message on the default CEO
  thread, verbatim, with `SEED_BRIEF_CONTEXT` as that turn's `injectedContext` (prompt-only,
  never stored) telling the CEO it is a signup brief naming no project or team. It runs
  whenever a credential change can make the CEO runnable (a credential stored through
  `POST /api/ai-providers` or the subscription sign-in, updated, re-verified, or made the
  default), awaited so the chat the admin lands on holds it, on unlock (covering a
  restart between the change and the send, and an upgrade with a credential already
  present), and when a policy swap brings the managed model back, though only after the
  unlock's own send (§ 6 *Providers and runtimes*). It
  sends nothing while `ceoTurnBlocker` reports no usable credential, because `sendTurn`
  stores the message before it checks the credential. A budget or hours refusal is not a
  blocker: the brief is stored and shown with that refusal's notice, as a typed message is. `pendingSeedBrief` gates it: null once the
  `seed_project:consumed` marker exists, a non-internal project exists, or the admin has
  written a message in an HQ conversation. The marker is the claim (`INSERT … ON CONFLICT
  DO NOTHING RETURNING`, value `sending`), so concurrent triggers send once; a send that
  throws deletes it so the next trigger retries, and a finished send stamps it with the
  time. `releaseInterruptedSeedBrief` runs at boot, before anything can send, and deletes a
  claim still marked `sending`: its process died between the claim and the message. If the
  message was stored first, the admin-message condition still stops a second send. An earlier release wrote the same key when it opened an intake
  task for the brief, so such an instance is not sent it again.

The superuser is still created before `masterKeyManager.setup()` on `POST /api/auth/setup`,
so anything that runs on the unlock hook and addresses the admin finds them. A key-holding
instance has no such request, so its boot creates the superuser before registering the
unlock hook (§ *Configuration resolution*).

### Support chat

A deployment with `policy.support.chatwoot` (§ *Configuration resolution*) gives the
instance owner a Chatwoot chat identified as their issuer-side account, and gives every
screen before a session one that names nobody. Inert when the block is absent, and core
names no deployment: the menu group's heading is `managedBy`.

**Two answers, split by what each costs to hold.** Where the chat is — `base_url`,
`website_token`, `sdk_integrity` — is public: every page carrying the widget publishes it
in its own markup. Who the owner is — `identifier`, `identifier_hash`, `email` — is not,
because holding that pair is writing to the support team as them and reading what the team
wrote back. The first rides the public status; the second stays behind the owner's session.

- **Served to the owner only.** `GET /api/support` (`routes/support.ts`) returns the block in
  snake_case, `name`/`email` as `null` when absent, only to an Admin superuser session on an
  instance with an `sso` block. That pair is what "the owner" means: the issuer signs in
  exactly `ownerSubject` and maps it to the superuser, and `ssoOwnsSignIn` closes the
  password door, so no other session can be the superuser there. Everyone else, and
  everyone when the block is unset, gets `404`. The identity lets its holder write to the
  inbox as the owner, so a board user or an agent run must not learn the channel exists.
  No MCP twin. Read per request, so a rewritten policy file changes the answer at once.
- **Where the chat is, to anyone.** `/api/status` carries `support` — the three public
  values, never the identity — through `supportStatus` (`lib/support-status.ts`), for the
  reason the locale is there: the vault gate, the language step and the sign-in form all
  render before a credential exists, and somebody held up on one of them is who most needs
  to ask. Keyed on an `sso` block **and** a configured channel, as the sign-in hint beside
  it is: an instance with no issuer has no deployer on the other side of the chat. Absent
  entirely otherwise, so an ordinary instance's payload is unchanged.
- **One loader for every site.** `support-chat.ts` in `@hezo/ui` is the only Chatwoot
  loader; the hosted plane's dashboard imports it too. `installSupportChat` adds the SDK
  script under `integrity` and `crossorigin="anonymous"`, writes `window.chatwootSettings`
  with no `baseDomain` (host-only cookies, so one tenant's conversation cookie never
  reaches a sibling subdomain), runs the SDK on load and calls `setUser` on
  `chatwoot:ready`. `identity` is optional, and omitting it loads the widget with nobody
  named. One install per page: a later call adds nothing, except that it hands over an
  identity the page did not have — after `resetSupportChat`, or when signing in on a page
  that opened the chat anonymously, so a conversation begun at a gate becomes that
  person's rather than being stranded beside a second one. `setSupportChatBubble` shows or
  hides the launcher, because whether the corner is free changes without a reload. The
  widget reads its settings once, at start, and draws the launcher only as it reports
  ready, so a call before ready writes `hideMessageBubble` for a widget not yet started
  and is applied again on `chatwoot:ready`; a toggle sent earlier reaches nothing.
  `openSupportChat` before ready is held until ready. Every `window.$chatwoot` call is guarded and absorbs throws. The locale
  arrives as a BCP 47 tag and is converted to the widget's form (`pt-BR` → `pt_BR`,
  `zh-Hans` → `zh_CN`).
- **Tenant web.** `useSupport` (`hooks/use-support.ts`) asks only when `/api/status`
  carries `sso` **and a session exists**, and does not retry the `404`: the route answers
  `404` without an issuer and `401` before anybody signs in. Its caller passes both from
  the status and session probe it already holds: `useStatus` refetches on every observer
  mount, so a status query opened inside the hook would cost the shell a second
  `/api/status` on each load. `useSupportChat` is called from the **root**, above every
  gate, so the widget is there on the screens that precede a session — installed from the
  status channel with nobody named and the launcher shown. The owner's identity, when it
  arrives, is handed to that same install and adopted, and `setSupportChatBubble(false)`
  takes the launcher away because the shell's CEO chat dock owns that corner. The app's
  language and resolved theme reach the widget through the setters. The entry once signed
  in is **Contact support** in the Settings menu's deployer group (`PolicyGroup`, beside
  the plan link), rendered only when the query holds data.
  `logout()` (`lib/auth.ts`) calls `resetSupportChat` before handing the browser to the
  issuer, and marks the page as leaving for the issuer's logout. The gate behind it comes
  up signed out, and `SsoRedirect` would otherwise send the browser to the issuer's
  sign-in, a second navigation that cancels the logout if it has not yet committed.
- **What the chat carries.** `setSupportChatContext` hands the loader where the person
  is, as Chatwoot **contact** attributes: the keys in `SUPPORT_CHAT_FIELDS`
  (`@hezo/shared`), each prefixed `hezo_` because one Chatwoot account can serve more
  than one product and a key is unique across the account. Contact, not conversation:
  the widget's conversation write replaces the conversation's whole attribute set, which
  erases a pre-chat answer or a value an agent set; its contact write merges by key. The
  loader sends only while the panel is open (`chatwoot:opened` until `chatwoot:closed`,
  which Chatwoot first sends in 4.2.0; an older server gets no context, and the
  configuration guide names 4.2.0 as the minimum), on every open whether or not anything changed (the widget sends the attributes in a
  request of its own and swallows a failed one, so a call that went through proves
  nothing), and again on every change while open. **Every page sends every key.** One
  person is one contact from the marketing site through the hosted dashboard to their
  instance, so a key one page set and another left out would go on describing a page
  the person has left; the table therefore carries the hosted pages' keys too
  (`hezo_visit`, `hezo_instance_*`), and the instance sends them empty. A missing fact
  travels as `""`, an unchanged context is not sent again while the panel stays open,
  and an empty one is never sent (the widget throws on it). The tenant web sends
  `hezo_surface: instance`, the screen from
  `shellGate` (`lib/shell-gate.ts`, the one decision the root's render also switches on),
  `setup` while no AI provider is configured, or the deepest route's **template**
  (`/projects/$projectId/tasks/$taskId`) once inside, the project slug, the version,
  the language, the resolved theme and a width class (`supportChatViewport`), which it
  watches, since a resize changes nothing else the shell would re-render for. Never a
  path, a title or other typed text - the project slug, made from the name the owner
  gave it, is the one value that is: an instance path carries task and document ids, and
  the fragment can carry the issuer's token. A send the widget throws on is not
  recorded as sent, so the next open or change tries it again. When the person is named
  while the panel is open, the context rides `setUser`'s own request: naming can merge
  the anonymous contact into the person's existing one, which keeps the existing values,
  so a separate write racing it could land on the contact that goes. So every write
  after naming the person, on sign-in or on a signed-in page's ready, waits
  `SUPPORT_CHAT_IDENTIFY_SETTLE_MS` (the widget reports nothing when the merge is done)
  and then goes on its own. The context is written again when that wait ends, even if
  it rode the naming: the SDK drops a `setUser` whose name, email and hash match the
  last one it sent from this browser (its cookie hashes those fields and not the
  attributes), and reports nothing. A `setUser` that throws starts no merge, so the
  context goes at once. Every value is set by the person's own
  browser, so it is a hint for the support team, not a fact. The inbox shows a key only
  once an admin defines it there; the hosted plane's sync tool defines the hosted
  inbox's from this table.

### Product analytics

A deployment with `policy.analytics.umami` (§ *Configuration resolution*) counts the
instance owner's page views and named clicks in a self-hosted Umami, and may record their
sessions. Inert when the block is absent, and on any instance without an `sso` block:
self-hosted Hezo loads none of it.

- **Served to the owner only, and never before sign-in.** `GET /api/analytics`
  (`routes/analytics.ts`) answers `{ umami: { host, website_id, distinct_id,
  script_integrity, recorder_integrity, replay } }`, `replay` being
  `{ sample_rate, show_text }` or `null`, only where `isHostedOwner`
  (`lib/hosted-owner.ts`) holds - an Admin superuser session on an instance with an `sso`
  block, the gate `GET /api/support` shares. Everyone else, and everyone when the block is
  unset, gets `404`. Nothing rides `/api/status`: unlike the chat, analytics have no reason
  to load on a screen before a session. No MCP twin. Read per request, so the heartbeat's
  rewritten policy file turns recording on or off with no restart.
- **The distinct id is the deployer's account id, written by the deployer.** Hezo never
  derives it from `ownerSubject` and never sends an email. It rides the tracker's tag as
  `data-distinct-id`, so the whole visit is identified from the first request; calling
  `umami.identify()` after load would start a second session and split the recording.
- **Both scripts are pinned.** They run in the owner's session, which keeps its token in
  `localStorage`, so each tag carries the deployer's Subresource Integrity list and
  `crossorigin="anonymous"` (`pinnedScript`, `@hezo/ui`, which the Chatwoot loader uses
  too). A server that starts serving another file serves one the browser refuses to run. A
  blank hash loads nothing. Rolling Umami lists the old and the new hash until every box
  has the new file, then drops the old.
- **One loader for every site.** `analytics.ts` in `@hezo/ui` is plain functions over module
  state, each a no-op before install and none of them throwing. `installAnalytics` adds
  `${host}/script.js` pinned to `scriptIntegrity`, with `data-website-id`,
  `data-distinct-id`, `data-before-send` naming a global hook and `data-auto-track="false"`,
  then reports the page the visit starts on. Calls made before the script runs wait in a
  queue bounded at 50 and flush on its `load`; each queued call carries the page it was made
  on, since Umami's `track` runs the before-send hook inside the call. `startSessionRecording` puts `rr-mask` on
  `<html>` unless `showText`, then adds `${host}/recorder.js` pinned to its
  `recorderIntegrity`; both tags are `async = false` so the tracker runs first, since the
  recorder waits for the tracker's session. The app hands every answer to
  `applyAnalyticsSettings`: the first starts the tracker, the click listener and a
  recording if the visit is picked, and every later one only tightens, because the
  recorder cannot be unloaded or reconfigured. Nothing (the route's 404 after a good
  answer) turns the page off: the before-send hook refuses every tracker send and the
  recording stops. So does losing the signed-in owner (the vault locked, or a 401 from
  `/api/me` or from the recheck itself, as when the token expires on a tab left open),
  because the owner's details and the last good answer stay cached after either. A visit
  no longer picked, or no `replay`, stops the recording while counting carries on;
  `showText` turning false gets `rr-mask`, and rrweb's full snapshot every 30 s then drops
  what was shown. **A recording stops through the tracker's session.** Umami 3.4's recorder
  keeps its heatmap listeners (clicks, scrolling, address changes) for the page's life and
  has no hook to remove them, but every send it makes, replay or heatmap, first reads
  `window.umami.getSession().cache` and sends nothing without one. `stopSessionRecording`
  swaps `window.umami` for a copy whose `getSession` reports none (and `onTrackerLoad`
  does it if the tracker had not yet run), so the recorder drops everything from then on,
  buffered events included, while the tracker's own sends keep the session they hold
  inside. A newer Umami needs this re-checked. Starting or loosening waits for the next
  page load. `useAnalytics` refetches every two minutes while it holds an
  answer and the last one was not a 404 or a 401, because the app never refetches on focus. `shouldRecordThisVisit(rate)` decides once per
  browser session and keeps the answer in `sessionStorage` (`0` never, `1` always).
  `installAnalyticsClicks` adds one capture-phase `click` listener on `document` that sends
  `umami.track(name)` for the nearest `[data-analytics]` ancestor - a kebab-case name of at
  most 50 characters, never the element's text. Umami's own `data-umami-event` is never
  used: on a link it prevents the default and navigates itself, past the router.
- **What leaves the browser is rewritten before it goes.** The before-send hook replaces
  `url` and `title` with the route pattern the consumer's `pagePattern()` returns at the
  moment of the send (`/projects/$projectId/tasks/$taskId` - addresses carry project and
  file names), and cuts `referrer` to another site's origin, or nothing for this one. A
  `pagePattern` that throws drops the payload rather than sending the address.
- **Page views are the consumer's.** The tracker's history hook sees `pushState` and
  `replaceState` but not back and forward, and keeps a last-seen address that goes stale on
  a pop; left on beside a router subscription it double-counts some navigations and drops
  others. So it is off, and `trackAnalyticsPageView` is called once per route change. Only
  the first page view keeps the referrer the page loaded with.
- **Tenant web.** `useProductAnalytics` (`hooks/use-analytics.ts`), called from `AppShell`
  beside `useSupportChat`, asks `/api/analytics` only where the status carries `sso` **and a
  session exists**, and does not retry the `404`. With an answer it installs the tracker
  (the pattern is the deepest router match's `fullPath`, an index route's trailing slash
  dropped), the click listener and, where `replay` is set and the visit is sampled, the
  recorder; then it subscribes to the router's `onResolved` and reports a page view when
  `pathChanged` - one per navigation of any kind, none for a change of query or fragment.
- **Never recorded.** rrweb replaces an element carrying `rr-block` (`NEVER_RECORD_CLASS`)
  with a blank box of the same size, its attributes included, and the mark sits on the
  component so every screen reusing it is covered: `MasterKeyForm`'s form (the vault gate,
  the setup wizard's re-entry and the forgot-password reset), `PasswordInput` (it turns
  into plain text when revealed), the new API key, `DeviceCodeSteps`' rail (code, address,
  pasted-back code), the subscription credential and requested-credential fields, images,
  frames and links carrying a signed asset address (a key to that file while it lasts),
  markdown links carrying a `sig` parameter, the shared `Avatar` image and the rail's HQ
  icon (uploaded icons are signed too), `LogViewer`'s body (run and container logs) and
  `ChatSurface`'s message list. Typed input is masked by the recorder's own setting.
- **Known limits of a text-hidden recording.** The recorder sends `location.href` itself: in
  rrweb's meta events, in its `url-change` custom event and in heatmap click and scroll
  events. So a recording carries the real address of each page it covers, query included,
  even though the page views do not. And `rr-mask` hides text nodes only: rrweb 2.0.1 under
  Umami's recorder has no attribute masking to turn on, so a name the app puts in a
  `title` or an `aria-label` (a task title, a filename, a labelled button) is recorded as
  written. Neither is stripped across the app; `docs/cloud/data-and-security.md` and the
  hezo.ai privacy page state both.

## 12. Build, release, migrations & upgrades

### Configuration resolution

Settings come from a **config file** named by `--config`, and from **CLI flags**. Precedence
is **flag > file > built-in default**, resolved once by `resolveConfig` (`cli.ts`) into a
`HezoConfig`. There is no implicit discovery: without `--config`, only defaults and flags
apply. Environment variables are no longer a configuration mechanism - `HEZO_MASTER_KEY` is
the single exception (below), and the remaining `HEZO_*` reads are test seams, dev directory
overrides, container-injected run plumbing, or build/process topology (`HEZO_WORKER`,
`HEZO_VERSION`).

The file is CommonJS (`module.exports = { … }`), loaded with `createRequire` in
`config/load.ts`. `createRequire` builds the resolver at runtime, so `bun build --compile`
never sees a specifier it might try to resolve statically and inline into the binary - a
plain `require(path)` or `import(path)` would be a bundler input. Because it is real
JavaScript, the file can compute values at load time; the systemd deploy uses that to read
its `webUrl` from a side file that `hezo-firstboot` writes, since a `.cjs` object cannot be
appended to the way an `EnvironmentFile` line could.

Validation is a `.strict()` zod schema (`config/schema.ts`) whose shape is a deep-`Partial`
of `HezoConfig`, so the file, the type and `docs/deployment/configuration.md` cannot drift.
Strictness is the point: a silently-ignored `dataDIr` is the specific failure mode a config
file introduces over flags. Two keys are rejected **by name**, with their own message rather
than a generic "unrecognized key":

- **`masterKey`** - it must never be written to disk (§ *Never encourage storing the master
  key on a system* in AGENTS.md). `HEZO_MASTER_KEY` remains the way to unlock a single
  non-interactive startup: an env var rather than a flag, because a twelve-word phrase in
  argv is visible in the process list.
- **`reset`** - it renames the embedded `pgdata` aside, which is a one-off action. In a
  persistent file it would wipe the database on **every** restart.

**`custodianMasterKey`, hosted only.** A hosting control plane that holds an instance's
master key writes it here, and the schema accepts it only beside `policy` or `policyFile`, so
a self-hosted file still cannot carry a master key. `resolveConfig` parses it into the same
`masterKey` as `HEZO_MASTER_KEY` and sets `masterKeyHeld`; given beside `HEZO_MASTER_KEY` or
`--master-key` it refuses to start rather than choosing one. A key-holding instance enrolls
the key on a first boot and unlocks with it on every boot after. **Any outcome but unlocked is
a fatal `HeldMasterKeyError`**, never the catch-all that reports `unset`, since an `unset`
instance offers enrollment to whoever reaches it first and a key-holding one has no gate to
unlock from. With no setup screen, the boot also creates the admin account and stores the
instance's address from `webUrl` (only while none is stored), after the default team exists
and before the unlock hook starts anything that addresses the admin.

**`managedModel`, hosted only.** `{ baseUrl, model, apiKey, contextTokens, requestHeaders?,
requestBody? }`: the model a hosting control plane provides, accepted only beside `custodianMasterKey`, since
the row it becomes holds an encrypted key and only a held key guarantees the boot is unlocked
to write it. `baseUrl` must be `http:` or `https:` (a plane running its fleet on one machine
points it at a local plain-HTTP stand-in), `contextTokens` is the model's window as a positive
integer, and a header value may not hold a line break, since the CLI reads the headers one per
line. The same boot step writes it as the managed provider's credential (§ 6 *Providers and
runtimes*), after the admin and address and before the unlock hook, whose seeded brief needs a
model to answer it; a failure there is a fatal `HeldMasterKeyError`. A boot without the block
removes that credential, and so does one whose policy pins `managedModel: withheld`. The policy
restates everything in it live through `managedModelSettings`.

**The `seed` block.** `seed: { locale?, project? } | null` is what a provisioner hands a
first run: a full `LocaleSettings` and a project brief. Its schema calls the validators the
running instance applies to the same data - `parseLocaleSettingsPatch` for the locale, and
`parseProjectBrief` (`@hezo/shared`, beside it) for the brief, which counts
`PROJECT_BRIEF_MAX_CHARS` in code points so a brief the signup form accepted is never refused
here. Like `sso`, it is file-only and inert when absent; unlike `sso`, every key inside is
optional. `services/seed.ts` consumes it: the locale at boot when none is configured, the
brief once as the admin's first CEO chat message when a working credential exists (§
*Hosted first run*). An older binary
handed a file carrying `seed` refuses to start naming the key, which is the strict schema
doing its job - a plane writes the block only for a release that reads it.

**`policy.support`.** The deployer's support channel, today one key: `chatwoot`, a website
inbox plus the owner's identity in it (`identifier`, the deployer-computed
`identifierHash`, and a `name` or `email`). It lives in `policy` rather than beside `sso`
because the policy file is the slice a deployment rewrites while the instance runs
(`watchPolicyFile` → `setPolicy`), so a channel added, removed or re-keyed there reaches a
running instance with no restart. The schema checks each value for the shape the browser
widget needs - an `https:` origin, an SRI hash list, 64 lowercase hex - and a bad block
fails the whole policy parse like any other bad key: at boot nothing is pinned, on reload
the last good policy stays. An older release fails the same way on the unknown key, so a
plane writes the block only for a release that reads it. What reads it: § *Support chat*.

**`policy.analytics`.** The deployer's product analytics, today one key: `umami`, with
`host` (an `https:` URL with no trailing slash, query or fragment, since the scripts are
`${host}/script.js` and `${host}/recorder.js`), `websiteId` (a UUID), `distinctId` (1-50
characters, the deployer's account id), `scriptIntegrity` and `recorderIntegrity` (each
an SRI list checked by the same `sriList` as `chatwoot.sdkIntegrity`) and an optional
`replay` of `sampleRate` (0-1) and `showText`. Absent `replay` means the account is never recorded. In `policy` for the reason
`support` is, so a recording turned on or off for one account reaches the running instance
on the next heartbeat. Every level is `.strict()`, so an older release fails the whole policy
on the unknown key and the plane writes it only for a release that reads it. What reads it:
§ *Product analytics*.

**Refusing an upgrade that would look like a fresh install.** The env vars 0.50 stopped
reading were removed with no shim and no warning, so an instance whose supervisor still
exported them fell back to the built-in defaults. For `HEZO_DATA_DIR` that meant opening an
empty database under `~/.hezo` and presenting the master-key setup page, with the real data
untouched a directory away and nothing in the logs to say so. `config/removed-env.ts` closes
that: `REMOVED_ENV_VARS` is an explicit table (never a `HEZO_*` prefix scan, which would
catch the seams that survive) mapping each removed name to the key that replaced it.
`detectRemovedEnvVars` splits them by severity. The three that select *where the data lives*
- `HEZO_DATA_DIR`, `HEZO_DATABASE_URL`, `HEZO_ASSET_STORAGE_URL` - throw out of
`resolveConfig`, which `index.ts` already renders as a one-line operator message and exit 1;
the rest warn once at startup. A fatal one is raised only when its value **differs** from
what the resolved config uses, compared after `resolveDataDir` normalisation, so an operator
who migrated to `--config` but left `EnvironmentFile=` in place is not blocked by an export
that agrees with them. The same check runs in `resolveSubcommandTargets`, so `hezo backup`
cannot dump the wrong tree either. Values that can carry credentials are redacted through
the same `redactDatabaseUrl` / `redactAssetStorageUrl` helpers the Storage settings page
uses. `deploy/provision.sh` handles the other half: it reads a pre-0.50 `/etc/hezo/hezo.env`
into the config file it generates and renames the old file to `hezo.env.migrated`, because
the in-app updater swaps the binary and never touches a unit file.

**Reaching the resolved config.** `index.ts` publishes it with `setRuntimeConfig()` right
after resolving, and everything else reads it back through `runtimeConfig()`
(`config/runtime.ts`). The accessor exists because `index.ts` imports `./app` - and through
it every service - *before* it resolves anything, so a module-level
`const X = process.env.Y ?? default` would capture the default and silently ignore the
operator's file. Read config inside the function that needs it, never into a module-level
constant. Where a value was previously interpolated into a module-level string
(`nextHeartbeatAtSql`, `heartbeatIntervalArgDescription`), that string became a function for
the same reason. `runtimeConfig()` falls back to `DEFAULT_CONFIG` when nothing has been set,
so a unit test that imports a service without booting the server needs no arrangement.

`hezo backup`, `hezo restore` and `hezo uninstall` accept the same `--config` and share one
resolver (`resolveSubcommandTargets`), replacing four near-duplicate pickers that had drifted
- one of them let an empty value win where the others treated empty as unset.

**Author-run generators.** Two build steps are **not** wired into `bun run build` or CI, because
their output is committed and regenerating them requires a tool the ordinary build must not
depend on: `build:marketplace` (recompiles `marketplace/teams/*.json`, also run by `bun run dev`)
and `build:icons` (`packages/web/scripts/generate-icons.ts`, needs a Chromium binary). Both are run
by authors, both commit their output, and both are guarded by a drift test rather than by being
re-run in CI — `marketplace-build.test.ts` and `pwa-icons.test.ts` respectively.

**Single binary.** `bun build --compile` (`scripts/build.ts`) produces one executable per
platform (linux/darwin/windows × x64/arm64) plus a `SHA256SUMS` manifest;
`build:compile` builds just the host for local testing. Because `--compile` only embeds
what's reachable through the **module graph** (not runtime `readFile`/`new URL`), every
asset is pulled in as a static import and served **from memory**: migrations
(`migrations-bundle.json`), agent roles (`agents-bundle.json`), the React frontend
(`static-bundle.json`, base64), and the PGlite runtime (`postgres.wasm`/`.data`
embedded). The **agent-base Docker build context** (`docker/`) is embedded the same
way (`docker-bundle.json`, base64) so the image can always be built on the host as a
fallback. A release binary **pulls** the published image —
`ghcr.io/hezo-ai/agent-base:latest` (multi-arch amd64/arm64), pushed per release by
`.github/workflows/release-publish.yml` (alongside a `:<version>` tag) to a public GHCR
package — and refreshes it at startup (`refreshPublishedAgentBaseImage`, since Docker
otherwise caches `:latest` by name), so a long-running install picks up a newer release on
restart. That refresh (and the stale-bundled-image prune) runs **in the background**, off
the readiness path: a cold first pull can take minutes, and it must never gate `serverReady`
— the web UI, master-key unlock, and project creation are all usable without it, and
provisioning pulls-then-builds on demand, so a missing/slow refresh self-heals on first use.
It only **builds locally** when the pull fails (offline, package missing, private
fork): at startup it also (synchronously, since it's fast and the local-build fallback needs
it) extracts the embedded context to `<dataDir>/agent-base-context`
and points the resolver (`setDockerBaseDir`) at it, so the fallback build needs no checkout.
`resolveAgentBaseImage` (`image-registry.ts`) maps the stored `hezo/agent-base:latest`
sentinel to `ghcr.io/hezo-ai/agent-base:latest` with `preferPull`, and `ensureImage` does
pull-then-build; custom per-project `docker_base_image` values are pulled as-is. Pulling is
gated on `IS_PACKAGED_BUILD` (set by the compile-time `--define process.env.HEZO_VERSION`),
so in dev (`bun run`) and tests the bundles don't exist, loaders fall back to the filesystem
(docker context → repo's `docker/` dir), and the image is always built from the
working-tree Dockerfile so edits take effect immediately. The version is also surfaced at
`/api/status`.

**Pre-ready serving.** `startup()` is async and the Bun fetch entry (`index.ts`) binds the
port immediately, so requests can arrive before the app exists. Until `serverReady` flips,
the entry delegates to `serveStartupRequest` (`startup-serving.ts`): browser navigations and
static assets are served from the embedded SPA bundle, and `/api/status` answers **200** with
`{ starting: true, phase, message, detail }` read from a boot-progress singleton
(`startup-progress.ts`, advanced through `database → migrations → seed → asset-storage →
sandbox → workspace`). The web UI (`useStatus` → `StartingScreen`) renders a loading screen naming the
current phase and keeps polling, flipping to the master-key gate the moment boot finishes —
so a browser that connects mid-boot never sees a raw JSON error. Other API/MCP/WebSocket
surfaces still get a JSON **503 STARTING** so machine clients retry; `/health` always answers 200.

`detail` names the **step in flight** within a phase, because a phase alone cannot distinguish
a slow boot from a hung one: the migration runners report the pgdata copy / pre-migration
backup, then each migration as `Applying <file> (n of m)`, and the one-time legacy run-log
VACUUM names itself under the `seed` phase. Two further signals make a **crash loop** legible,
which is otherwise indistinguishable from a boot that never finishes (the process dies, the
restart policy brings it back, and the browser just sees the boot screen again):

- **Fatal-exit breadcrumb** (`startup-failure.ts`). The operator-actionable failures
  (`MigrationFailedError`, `DbNewerThanAppError`, `ExternalDbError`, `AssetStorageError`)
  `process.exit(1)`, so their reason never reaches the browser. Each writes
  `<dataDir>/.last-startup-error.json` on the way out; the **next** boot reads it before
  `startup()` runs and serves it as `last_failure` on `/api/status`, and the boot screen shows
  it. Cleared once a boot reaches `ready`.
- **Restart counter** (client-side, in `StartingScreen`). A boot phase moving *backwards*
  means a fresh process answered the poll. This is the only signal available for a kill the
  process cannot observe — an OOM `SIGKILL` (exit 137) writes no breadcrumb.

**Migrations.** Real, tracked, **append-only** SQL under `packages/server/migrations/`
(`001_initial_schema.sql` is the frozen baseline — never edit a shipped migration; each is
checksummed and applied once). Schema changes add the next `NNN_*.sql`; data transforms
SQL can't express add a **code migration** TS module under `src/db/migrations/code/`
(shared `NNN_` ordering, same per-migration transaction). On startup the runner migrates a
**copy** of the DB (`<dataDir>/.migrate-tmp`) and **atomically swaps** it in on success; on
failure the live `pgdata` is untouched, so downgrading to the previous binary just works. The
renamed-aside originals are kept as `pgdata.superseded.<timestamp>` (the swap auto-retains the
newest 5 — `db/superseded.ts`). A superuser can reclaim them on demand: `GET
/api/database-info/superseded` reports the on-disk size and `POST
/api/database-info/prune-superseded` deletes **all** of them (no rollback retained; the live
`pgdata` is untouched). Both are surfaced in the Database card on the Storage settings
subpage and are embedded-only — external Postgres migrates in place and produces no snapshots.
An **external Postgres** migrates **in place** instead: per-migration transactions, each
taking a transaction-scoped `pg_advisory_xact_lock` as its first statement and re-reading
the applied set under it (`applyPendingMigrationsExternal`), with the downgrade guard run in
a locked transaction of its own **both before and after the run** - nothing holds the lock
across the run, so a newer binary can win it partway through and migrate past us, and the
second check is what stops this binary serving against a schema it does not know. Concurrent
startups can't double-migrate, and a failed migration leaves the committed prefix intact. The lock is transaction-scoped
rather than session-scoped so it needs no connection of its own: that is what allows
`database.poolSize: 1` and what keeps Hezo usable through a transaction-mode connection
pooler (`pooler-compatibility.test.ts` guards the rest of that property). A database carrying migrations the binary
doesn't recognize makes the server exit and ask the operator to upgrade. Migration
mechanics and the per-migration rules are in `AGENTS.md` › Database migrations.

**Run-log compaction.** Run logs (the append-only `heartbeat_run_log_chunks` table, kept
forever) are the largest thing in a busy instance's DB; compaction is the retention trim
that keeps old runs' logs down to what still matters. A superuser triggers it from the
Database card on the Storage settings subpage: `POST /api/database-info/compact-run-logs
{older_than_days}` writes a `log_compaction:active` marker in `system_meta` (also the "in
progress" flag the panel's button disables on) and kicks the drain. The `log-compaction`
cron (`services/log-compaction.ts`, guarded so a manual kick and the scheduled tick never
overlap) drains the backlog a bounded batch at a time. **Nothing starts a pass on its own** —
the cron is a no-op without the operator's marker, because run logs are the user's history
and an instance may deliberately keep all of it; a test asserts this. Each batch selects ids
and sizes only and reads each run's tail (never the whole log, which reaches the 10 MB cap),
and commits **per run** rather than wrapping the batch in one transaction: every transaction
block serializes process-wide, so a single 50-run transaction stalled every agent and every
request for its duration. Each pass replaces one old, finished,
large-enough run's chunks with a single compacted chunk (a "compacted" notice + the run's
`invocation_command` + the end-of-run summary/`[done]` line) and stamping
`log_compacted_at` (migration `040`, partial index `idx_runs_compaction`; eligibility
filters on the summed `pg_column_size` of the run's chunks). Trimming never shrinks a
file: deleted chunks become free space inside the table, and only a rewrite
(`VACUUM FULL`) returns it to the disk while holding the table's exclusive lock. So the
pass records two separate figures in `log_compaction:last`: `trimmed_bytes` (log text
removed, in characters before compression) and `disk_bytes_freed` (how much the files
shrank in a rewrite, null when none ran). On the **embedded** backend a drained pass
moves to a `rewriting` phase and rewrites both run tables — the chunk table (compaction's
DELETEs) and `heartbeat_runs` (the flusher's per-flush usage UPDATEs) — because PGlite has
no autovacuum daemon and the space would otherwise never even be reused. **External
Postgres never rewrites as part of a compaction**: autovacuum makes the space reusable, and
the lock stalls agents and run pages. There the operator starts the rewrite on its own:
`POST /api/database-info/reclaim-run-log-space` writes a marker of kind `reclaim` that
starts in the `rewriting` phase, drained by the same cron. The rewrite runs
`VACUUM (FULL, ANALYZE, SKIP_LOCKED)` table by table, so it never queues for a lock (a
queued exclusive lock makes every later reader wait behind it); a skip is only a notice,
so success is read from the table's new `pg_relation_filenode`. A table still busy after
five tries, one the connecting role does not own (Postgres skips that with a warning
too), or a rewrite Postgres aborts stops the pass and lands in `last.rewrite_failure`,
which the panel words per reason; there is no plain-`VACUUM` fallback. While a marker is in
the `rewriting` phase, `GET /api/database-info/run-log-usage` serves the usage snapshot the
marker took before the rewrite, since reading a locked table's size would wait out the
whole rewrite. Otherwise it reports live sizes (`pg_database_size` embedded-only,
`pg_total_relation_size` over both tables — cheap, no detoast) and, only when no pass is
active, the backlog count and `free_bytes`: an estimate of the free space in both tables'
heap and TOAST, modelled from each live row's `pg_column_size` per column (live columns
listed from `pg_attribute`, so a dropped column's residue counts as free). The model is
within 6% of real rewrites on Postgres 16 and PGlite, so anything under 10% of the tables
reports as 0. Markers and last-pass records written before `kind` existed are translated
on read (`bytes_reclaimed` was the disk figure on embedded, the trimmed text on external).
Deploy-time knobs: the `logCompaction` config block (`cron`, `batch`, `maxPerTick`,
`_PRESERVED_BYTES`. The trimmed detail is unrecoverable, so the UI confirms first.
Migration `041` (which moved logs from the old `heartbeat_runs.log_text` blob into chunks
and dropped the column) leaves the legacy dead-TOAST graveyard behind — a one-time,
marker-gated `VACUUM (FULL, ANALYZE) heartbeat_runs` at startup
(`runLegacyRunLogVacuumOnce`, embedded only) reclaims it on the first post-upgrade boot.
On external Postgres the dropped column's data stays in old rows until the operator's
first rewrite; the free-space estimate counts it.

**Nightly database maintenance** (`services/db-maintenance.ts`, the `db-maintenance` cron,
default 04:30). Two deliberately narrow jobs:

- **`analyzeHotTables`** refreshes planner statistics on the **embedded** backend only.
  PGlite has no autovacuum and therefore no auto-ANALYZE, so as an instance grows the
  planner keeps costing queries against statistics gathered when the tables were small and
  silently stops choosing the indexes added for them — the composite indexes in migration
  `047` would degrade to sequential scans at exactly the size where they matter. It reads
  nothing and deletes nothing. A no-op on external Postgres, where autovacuum already does
  it. The table list is explicit (the hot ones), and a test asserts every name resolves —
  the per-table catch means a typo would otherwise degrade to a warning and that table
  would silently never be analyzed.
- **`sweepTerminalWakeups`** deletes terminal `agent_wakeup_requests` rows older than the
  retention window (7 days), bounded per pass so a backlog drains over several ticks. This
  is the **only** table swept automatically, and it qualifies on a specific test: it is
  internal scheduler bookkeeping with no user-facing surface — nothing renders it, exports
  it, or links to it. Run logs, cost entries and audit history are the user's record and an
  instance may keep all of it; reclaiming those stays an explicit operator action (run-log
  compaction above). `ACTIVE_WAKEUP_STATUSES` / `TERMINAL_WAKEUP_STATUSES` live in
  `@hezo/shared` beside the enum with a test asserting they partition it exactly, so adding
  a status fails the build until someone classifies it — `deferred` is **active** (a
  cleared blocker re-queues it) and must never be swept.

**Storage abstraction & transactions.** All app code takes the `Db` interface
(`query`/`exec`/`transaction`/`close`); the drivers live in
`src/db/drivers/` (`PgliteDb`, `PostgresDb`) and are constructed only by
`src/db/open.ts:openDatabase()` at startup. `Db.transaction(cb)` pins the block's
connection in AsyncLocalStorage, so closed-over `db.query` calls inside the block join
the transaction; nested calls join the ambient transaction, and queries from async work
that outlives its block throw. On PGlite this maps to the engine's native exclusive
transaction; on Postgres, blocks additionally serialize in-process to preserve the
read-modify-write semantics the app was written against (plain queries ride the pool
concurrently). The raw connection string never reaches request-reachable state: startup
computes a redacted `StorageInfo` once (`redactDatabaseUrl` in `src/lib/db-info.ts` —
credentials occluded, query params dropped except `sslmode`) and only that is passed to
`buildApp`, surfaced at the superuser-only `GET /api/database-info` for the Settings →
General Database card.

**External TLS (`sslmode`).** node-postgres 8 reads `prefer`/`require`/`verify-ca` as
aliases for `verify-full`, which no other Postgres client does and which pg 9 drops.
Since managed providers (DigitalOcean, RDS, Azure) sign with a private CA, that reading
rejects connection strings `psql` accepts. `normalizePostgresUrl`
(`src/db/postgres-url.ts`) opts the string into pg-connection-string's libpq semantics
(`uselibpqcompat=true`) for exactly the modes the two readings disagree on, leaving
`no-verify` (which would flip back to verifying) and bare `verify-ca` (which would throw)
untouched. It is applied in `PostgresDb.connect` — the single pool construction site, so
it is unbypassable — and an explicit `ssl` option would not work there, since
node-postgres merges the parsed connection string *over* the caller's config. The same
function reports the resulting `PostgresTlsPosture`, which `openDatabase` renders into the
startup line so a `require` connection visibly says "certificate not verified".
Connect failures are classified by `src/db/postgres-connect-errors.ts`: deterministic
causes (rejected certificate, bad credentials, missing database) skip the retry backoff and
carry targeted guidance instead of the generic TLS advice. Delete the normalizer when pg
reaches v9.

**Asset storage.** Asset blobs (task attachments + the project assets library) live behind
the `AssetStore` interface (`src/assets/store.ts`:
`write`/`read`/`delete`/`deleteProjectAssets`/`close`, keyed `projectId/assetId` — teams
are 1:1 with projects so nothing team-scoped appears in a key, and a blob is immutable per
asset id since overwrites mint a new id). Drivers live in `src/assets/drivers/` and are
constructed only by `src/assets/open.ts:openAssetStorage()` at startup: **local** (default;
`<dataDir>/assets/<projectId>/<assetId>`) and **s3** (`--asset-storage-url` /
the `assetStorageUrl` config key, one `s3://KEY:SECRET@endpoint/bucket[/prefix]?region=…&pathStyle=…&tls=…`
URL) — a thin SigV4 client over `aws4fetch` (`src/assets/s3-client.ts`, exactly
PutObject/GetObject/DeleteObject/ListObjectsV2/DeleteObjects; deliberately S3-compatible-only,
no provider-native drivers) with a ListObjectsV2 preflight + bounded retry at startup and a
typed `AssetStorageError` printed verbatim + exit on failure. In S3 mode the host filesystem
holds no asset bytes at all; both layouts share the same relative `<projectId>/<assetId>`
shape so switching backends is a plain directory↔bucket sync — which `hezo backup` /
`hezo restore` perform built-in (see Backup/restore below), copying blobs through this
interface into and out of a backup bundle. On local-driver open, a
one-time idempotent fs-only relocation (`relocateLegacyAssetBlobs`) renames blobs written by
pre-abstraction versions (`teams/<t>/projects/<p>/assets/<id>`) into the new layout. The raw
URL never reaches request-reachable state (mirrors the DB posture): startup computes a
redacted `AssetStorageInfo` once (`redactAssetStorageUrl` in `src/lib/asset-storage-info.ts`
— credentials occluded, query params dropped except `region`/`pathStyle`/`tls`), surfaced at
the superuser-only `GET /api/asset-storage-info` for the Settings → General Asset-storage
card. **Agents access assets exclusively through the API** — the assets dir is *not*
bind-mounted into containers. Binary contents come back from `read_project_asset` (and
task-thread attachment lines in run prompts / `list_comments`) as absolute signed download
URLs on the `http://host.docker.internal:<serverPort>` origin (the same NO_PROXY'd origin as
the MCP endpoint, so a plain in-container `curl` works), signed with the long agent TTL
(`AGENT_ASSET_URL_TTL_SECONDS`, 24 h; `lib/asset-urls.ts:signAgentAssetUrl`). Raster images
(PNG/JPEG/GIF/WebP) additionally carry pixel `width`/`height`: parsed once at write time by
`readImageDimensions` (`lib/image-dimensions.ts`) into the nullable `assets.width`/`height`
columns (migration `036_asset_dimensions.sql`), backfilled lazily on first `read_project_asset`
for rows written before the feature. At or under `MCP_INLINE_IMAGE_MAX_BYTES` (~4 MB) the image
itself is returned **inline** as an MCP image content block so a vision-capable runtime can review
it (opt out with `include_image: false`; larger images fall back to the URL). A text asset over
`LARGE_TEXT_ASSET_BYTES` (`mcp/paging.ts`) read without `offset` also comes back as a signed URL
with a hint to fetch it and work on it with shell tools, since every window read stays in the
conversation and is re-sent on each later turn; an explicit `offset` still returns one window.
`list_project_assets` narrows by `name_prefix` in SQL (`likePrefixPattern`, `lib/sql.ts`, served by
the `text_pattern_ops` index 082 adds) and pages every sort by keyset (`lib/asset-sort.ts`). The `tool()` wrapper
(`mcp/tools.ts`) normally serialises a handler result to a single text block, but passes a
handler's `{ __mcpContent: [...] }` marker through untouched to carry the image block. Project
deletion sweeps blobs via `deleteProjectAssets` (S3: paginated list + 1000-key batch
deletes, which also collects orphans). The in-process S3 sim
(`test/helpers/s3-sim.ts`) backs the driver-conformance and integration suites; the
`test-s3` CI job runs the env-gated leg against real MinIO.

**Backup/restore.** `hezo backup` writes a **database-and-assets migration bundle**:
`database.backup.gz` (the portable logical
database backup) + `assets/<projectId>/<assetId>` blob files + a `manifest.json` written
**last** as the completion marker. The database half is the **portable logical backup**
(`src/db/logical-backup.ts`): gzipped JSONL carrying the applied-migration set plus every
row (bytea → base64, generated tsvector columns excluded and recomputed on load). Dump
queries and restore inserts are batched by **bytes** as well as rows
(`dumpPageRows`/`planInsertBatches`): each table's page size derives from its measured
uncompressed row sizes, keeping every protocol message far below the embedded engine's
~16MB per-response ceiling — which a large-log table (`heartbeat_run_log_chunks`, whose
legacy-migrated rows can each carry a whole multi-MB run log) would
otherwise breach in a single flat-size page and hard-crash the WASM instance. The
subcommands' teardown closes are best-effort (`closeQuietly` in `cli.ts`), so closing an
already-crashed engine can never mask the original dump/restore error.

**Both directions are streamed, never buffered** — the format is designed so neither side
ever holds the database in memory:

- **Dump.** `streamLogicalBackupLines` is an async generator yielding one JSONL line at a
  time; `dumpLogicalBackupToFile` pipes it through gzip straight to the destination file, so
  resident memory stays at roughly one page regardless of instance size. Every caller that
  ends up with a file on disk uses it — the `hezo backup` subcommands and the
  external-Postgres **pre-migration backup**. There is no buffer-returning form.
- **Restore.** `restoreLogicalBackupFromFile` decompresses incrementally off disk
  (`linesOfGzipFile`, via `StringDecoder` — gzip chunk boundaries land mid-codepoint and the
  dump carries arbitrary user text) and inserts rows **as they are read**: a batch flushes on
  the row cap, the byte target, or a change of table, all inside the one restore transaction.
  There is deliberately no separate parse phase and no row *total* in the progress output —
  knowing the total up front is only possible by reading everything first, which is the bug.
  `peekLogicalBackupHeaderFromFile` decompresses only as far as the header, which is how the
  restore CLI identifies a backup, and rejects anything else, without touching the body. There is no buffer-taking form.

This matters most on the **startup** path, where the pre-migration backup runs. Collecting
the whole database into a `string[]`, joining it, and gzipping that held three uncompressed
copies at once, which OOM-killed small hosts (exit 137) *mid-upgrade* — and since the kill
lands before the migration is applied, the restart policy replayed the identical kill on
every boot, leaving the instance in an unbreakable loop showing "Running database
migrations…". Restore was worse still (compressed buffer + uncompressed buffer +
uncompressed string + line array + every decoded row before the first INSERT) and is the
**recovery** path, so it has to work on a host that is already short on memory.

The same rule applies to the **updater**: `downloadAndStage` streams the release asset to
`staged.part` while hashing incrementally, and only renames it into the staged path once the
SHA256 matches — so an unverified binary is never stageable and a >100MB asset is never
resident. Asset blobs (`assets/blob-backup.ts`) are bounded by construction instead: each is
capped at `ATTACHMENT_MAX_BYTES` (10MB), rows are enumerated a page at a time, and copies run
with bounded concurrency.
Restore replays the binary's own migrations up to exactly the recorded set, then loads
data in one transaction with FK constraints dropped/re-added around the inserts (insert
order and self-references never matter) and serial sequences resumed; migration-seeded
rows are truncated first so the backup is authoritative. The asset half
(`src/assets/blob-backup.ts`) enumerates the authoritative `assets` table on backup and
the bundle's own `assets/` tree on restore, copying blobs one at a time with bounded
concurrency through the `AssetStore` interface and verifying each restored blob's sha256
against the target row. Because both the DB and asset drivers are backend-agnostic,
`hezo backup` then `hezo restore` moves an instance's database **and** assets between local
and hosted storage in either direction — direction is expressed purely by which of
`--database-url` / `--asset-storage-url` each step sets, and the source is only ever read
(copy-only). `--no-assets` writes the legacy database-only bare `.backup.gz` file (the
artifact internal callers still use), `--no-database` an assets-only bundle, and
`--strict-assets` fails restore on any blob with no verifying row. Restore auto-detects the
input: a directory is a bundle, a file whose header parses is a `.backup.gz`, and anything
else is refused with a message naming the expected format. These commands do not export
or restore the rest of `dataDir`; full host recovery also requires its project workspaces,
git worktrees, instance key state, config file, backend credentials, files referenced by
the config, and the service definition or startup flags that load it. The physical pgdata
tarball
(`db/backup.ts`) is **gone** — it only ever loaded into embedded PGlite, so it was never a
backup that could restore onto both backends; converting one needs a Hezo old enough to read
it, then a fresh `hezo backup`. Restoring a large instance is minutes of work inside two loops (row inserts, blob
copies), so both engines emit `ProgressState` updates through an optional `onProgress`
callback and `runRestore` renders them (`lib/progress.ts`): a phase line per step
(read/wipe/schema/prepare/constraints) and a live counter with percentage and
ETA for the countable ones (rows loaded per table, blobs copied). Rendering
adapts to the stream — one line rewritten in place (`\r` + erase-to-EOL) on a TTY, throttled
appended lines into a pipe or log file — and the engines themselves stay terminal-agnostic.
The CLI identifies a single-file `.backup.gz` from its header alone
(`peekLogicalBackupHeaderFromFile`, which stops at the first newline) and then streams the
body through `restoreLogicalBackupFromFile`, so a multi-GB backup is never decompressed for
the header and again for the load, and never held in memory. External startup migrations write a bare logical `.backup.gz` into `<dataDir>/backups/`
automatically before applying (last 5 kept; a failed backup aborts the migration); the
embedded path keeps its stronger copy-swap instead. The `hezo backup`/`hezo restore`
subcommands resolve the data dir with the same precedence as the server (`--data-dir` >
the `--config` file's `dataDir` > `~/.hezo`, via `resolveSubcommandTargets` in `cli.ts`), so
a deployment that starts the server with a config file needs only the same `--config`;
backup also refuses (with an actionable
message) if the target holds no `_migrations` bookkeeping. Embedded is single-process, so
backup/restore against the embedded backend are gated by an **advisory instance lock**
(`db/instance-lock.ts`): the running server writes its OS PID to `<dataDir>/hezo.lock`
(embedded only, removed on graceful exit), and the subcommands refuse while that PID is
*alive* — `process.kill(pid, 0)` is a portable liveness probe across the Linux/macOS/Windows
binaries, and only a definitive `ESRCH` counts as dead, so a stale lock from a crash never
blocks (the next start overwrites it) and a live server is never mistaken for gone. External
Postgres manages its own concurrency and writes no lock.

**Releases & updates.** A PR flow (`.github/workflows/`): `release.yml` computes the next
version from Conventional Commits and opens a `release/<version>` PR. The auto bump
(`scripts/release.ts` → `computeBump`) is derived **purely from commit type** — `feat` →
minor, any other conventional type → patch — and **never returns `major`**: a breaking-change
marker (`feat!:` / `BREAKING CHANGE:`) does not escalate the version (pre-1.0 the API is
explicitly unstable, and major releases are a deliberate human decision, never automated).
Breaking changes are still listed in the changelog's "Breaking Changes" section so a reviewer
can choose to cut a major by hand via the workflow's explicit `release-type: major` dispatch
input. Merging the release PR fires
`release-publish.yml`, which first builds and publishes the agent-base image to GHCR
(`ghcr.io/hezo-ai/agent-base:<version>` + `:latest`) and then — **only once that push
succeeds** — tags the merge commit, cross-compiles, and publishes a GitHub Release (assets
`hezo-{os}-{arch}[.exe]` + `SHA256SUMS`). Gating the Release on the image (the `publish`
job `needs` `publish-agent-image`) means a published version never advertises binaries whose
provisioning pull (`agent-base:<version>`) would 404. A final `publish-cfn-template` job then
re-uploads the AWS CloudFormation deploy template (`deploy/aws/hezo.cfn.yaml`) to the public S3
bucket the README's "Deploy on AWS" Launch Stack button serves, so the hosted copy never drifts
from the repo (it asserts the template is ASCII-only first, and skips when AWS credentials aren't
configured). A last `notify-downstream` job announces the release to **both** repos that vendor this
one — a matrix over `[website, cloud]`, each leg minting its own token scoped to that one
repo via the hezo-release-bot app, so neither dispatch can reach the other, and
`fail-fast: false` so one repo's outage does not stop the other being told. Each leg sends
a `repository_dispatch` (`hezo-release-published`, `client_payload.tag`).

hezo.ai/docs is rendered by the separate `hezo-ai/website` repo (Gatsby on Cloudflare Pages)
from this repo's `docs/` tree via a `vendor/hezo` git submodule **pinned to the latest release
tag**; its `update-hezo-submodule.yml` handles the dispatch by checking the submodule out at
that tag and pushing (Cloudflare redeploys on push). **`hezo-ai/cloud` handles the same
dispatch differently** — it opens a PR rather than pushing, because bumping its pin
re-verifies container constants and runs an end-to-end tier against a real instance, so the
bump has to be gated by CI and a human. Both track **releases, not main**: the docs must
describe the version users can download, and the hosted plane must run a version that exists.
The dispatch must be sent from `release-publish.yml` itself because
the Release is created with the workflow's own `GITHUB_TOKEN`, whose events GitHub suppresses
(a `release: published` trigger elsewhere would never fire). The website workflow also keeps a
manual `workflow_dispatch` (optional `tag` input, defaulting to the latest release) as the
re-pin escape hatch. The running instance polls
`GET /api/updates/latest` (cached ~1 h, fails soft) and shows a bottom banner. The
Settings → General page also renders a **Version** section (current version linked to its
GitHub release, plus a **"Check for new version"** button that calls
`POST /api/updates/check` — any authed user — to force a fresh GitHub check bypassing the
1 h cache, the same upstream check the daily cron runs). When an update is available this
section mirrors the banner's staged-update lifecycle **in place** — driven by
`useUpdateStatus({ poll })`, which auto-refetches `GET /api/updates/status` every few seconds
through the whole pre-terminal lifecycle (`updateStatusPollInterval`: while the server is
`checking`/`downloading`/`applying`, **and** through the initial `idle` snapshot a self-applying
instance returns before staging has started) so the section advances live without a reload, then
stops once the state settles at `staged`/`error` (or there's nothing to stage): a self-applying
instance shows **"Downloading new version…"** while staging, then an **"Install & restart"**
button (same restart confirmation) once `Staged`, or a **"Retry download"** on `Error`; an
instance that can't self-apply falls back to the **"Download"** release link. The top-of-shell
banner polls the same way (`useUpdateStatus({ poll: true })`), so it surfaces "Install & restart"
live on any page the moment the binary is staged — not only after a manual reload.

**Stale-bundle reload prompt.** Independently of the binary self-update, an open tab keeps running
the web bundle it first loaded; after the server moves to a new version (self-update, redeploy),
that tab's JS can be older than the server and mis-render data the newer server pushes — e.g. a new
comment/action `kind` the older bundle doesn't know renders the action-comment renderer's neutral
"needs a newer version — refresh the page" fallback instead of the real card. `useServerVersionChanged`
(`hooks/use-stale-bundle.ts`) watches the `current` field of `GET /api/updates/status` and latches
true once it observes a **different** version than the one first seen this session — a server restart
drops the WebSocket, and the reconnect's blanket `invalidateQueries` (`useInvalidateOnReconnect`)
refetches the status, so the new version is observed right after the update lands. The shell's
`ReloadPromptBanner` (below `UpdateBanner`) then offers a one-click **Refresh** (`location.reload()`).
Tracking a *change* rather than comparing to a build-time constant means it never false-positives in
dev, where a stable server version never changes mid-session.

**Self-update & supervisor.** A compiled binary with auto-update enabled
(`isAutoUpdateEnabled()` — compiled, not `HEZO_DISABLE_AUTO_UPDATE`, not in a container)
runs as a thin **supervisor** (`supervisor.ts`): it spawns the real server as a **worker**
(`Bun.spawn` of `[execPath, ...argv]` with `HEZO_WORKER=1`), forwards `SIGTERM`/`SIGINT`,
and on the worker's exit either propagates the code (normal exit/crash → external restart
policies behave as before) or, on the **restart sentinel** `UPDATE_RESTART_EXIT_CODE` (75),
applies the staged binary and relaunches. The supervisor branch sits in `index.ts` right
after the `restore` subcommand and before preflights, so dev (`bun run`) and `hezo restore`
never supervise. The `updater.ts` service handles the rest. Staging is **proactive**: the
idempotent `ensureUpdateStaged()` downloads the platform asset + `SHA256SUMS`, verifies the
hash, and stages to `<dataDir>/.update/staged[.exe]` (recording lifecycle + an `updatedAt`
timestamp in `state.json`), retrying once on failure. A second failure leaves `state.json` in
`Error`, but that's honored only for a **cooldown** (`STAGE_ERROR_COOLDOWN_MS`) — a later poll
re-attempts so a transient failure self-heals instead of sticking forever; likewise a
`Downloading` state is respected only while **fresh** (`STAGE_DOWNLOAD_STALE_MS`), so a download
abandoned by a worker crash/restart is re-attempted rather than wedging staging permanently. It
runs from `GET /api/updates/status`
(fire-and-forget on every status poll from the banner or settings section, gated on
`isSupervisedWorker()`) and the daily
`update-check` cron (`jobs.updateCheckCron`), so a running instance usually stages a new
release within seconds. `POST /api/updates/download` (superuser) is the same download path on
demand; `POST /api/updates/apply` (superuser) gracefully shuts the worker down and exits with
the sentinel via `exitToApplyUpdate()` (`runtime-control.ts`, which also wires `shutdownRuntime`
to signals). **Auto-install** (`--auto-install-updates` / `updates.autoInstall`, off by
default) makes the install itself unattended: JobManager registers an `auto-install-update` cron
(`jobs.autoInstallCron`, every 5 min; registered only when the flag is set on a supervised
worker) that reads `state.json` — no network — and, when a verified update is `Staged` and no
agent runs are in flight (`runningTasks` empty; busy instances defer to the next tick), calls
the same `exitToApplyUpdate()` path as the operator button.
`applyStagedUpdate()` does the swap *while the worker is down*: copy
staged → a temp file adjacent to the target (avoids `EXDEV`), then **Unix** atomic `rename`
over the binary, or **Windows** rename-trick (rename the locked `.exe` aside, move the new
one in, verify, roll back on failure; stale `-old-` files swept on next supervisor start).
State survives the restart via the normal recovery path (`reconcileOnStartup`), and the
instance returns **unlocked** via the **unlock-key handoff** (`lib/unlock-handoff.ts`): the
worker pushes its in-memory unlock key to the supervisor over the spawn's IPC channel
(`serialization: 'json'` — the wire format must stay stable, since post-update the old
supervisor code talks to the new worker binary) on every `onUnlock`; the supervisor holds it
in memory only (`createSupervisorUnlockKeyStore`) and answers the relaunched worker's request
on a locked boot (`setupWorkerUnlockHandoff`, wired in `index.ts`). The reply still passes the
master-key canary check, so a stale key just leaves the instance locked; the key never touches
disk, argv, or env. Restarts the supervisor doesn't survive (crash, direct service restart,
reboot) still come up locked unless that invocation deliberately receives the one-shot
`--master-key` or `HEZO_MASTER_KEY` input. The web restart overlay polls `/api/status`
and reloads onto the master-key gate. `GET /api/updates/status` surfaces the staged-update state plus an
`autoUnlock` hint (startup master key **or** an active handoff channel on a supervised worker)
so the UI's confirmation only warns about re-unlock when re-unlock will actually be needed. The web banner shows an **"Install & restart"** button only once the
binary is `Staged` (so the restart is instant); while the background download is in flight it
stays hidden. On a download `Error`, a self-applying instance shows a **"Retry download"**
button (which re-triggers `POST /api/updates/download`) with the GitHub release as a secondary
link; an instance that can't self-apply falls back to the **"Download"** release link.

**Known limits.** macOS binaries are unsigned (built on Linux; clear quarantine with `xattr -d`);
on Apple Silicon an unsigned replacement may still be Gatekeeper-blocked. Windows self-update
relies on the rename-trick and is not exercised by CI (manual validation). The supervisor keeps
running its own old code until a full process restart — only the worker is refreshed.

**Anonymous usage telemetry.** `services/telemetry.ts` builds a daily aggregate snapshot of the
whole install — counts of teams/projects/agents, tasks by status, tasks completed and agent-run
input/output token sums over the last 24h, and the per-provider run mix — plus the version and
`os`/`arch`. It carries a random per-install id persisted in `system_meta.instance_id`
(generated lazily via `getOrCreateInstanceId`, `ON CONFLICT DO NOTHING` so it is stable). It
deliberately excludes every name, prompt/content field, repo detail, user identity, and any
usage or monetary figure. The `JobManager` `telemetry` cron (`jobs.telemetryCron`, default
`0 0 5 * * *`) is registered only when `config.telemetry.enabled` (opt-out — on by default,
disabled by `--disable-telemetry` / `telemetry.enabled: false`). `reportTelemetry` POSTs the JSON
to `config.telemetry.endpoint` (default `https://hezo.ai/api/telemetry`) with a direct `fetch` +
5s timeout — like the update check, server-originated outbound calls do **not** route through the
agent egress proxy — and fails soft (warn + swallow) so it never disrupts a run. The collector
(a Cloudflare Pages Function backed by D1 in the website repo) stamps the receipt date and
upserts one row per `(instance_id, UTC day)`; aggregates are shown at `hezo.ai/stats`.

**Native OTLP export.** `services/otlp/` pushes run telemetry to an operator's OpenTelemetry
collector over OTLP/HTTP JSON, enabled by `otlp.enabled` and otherwise off. Four pieces.
`events/otlp-observer.ts` subscribes to the domain event bus the way `audit-observer` does:
`agent_run.started` records a small receipt (run id, ids, trigger source, arrival time) in a
bounded map keyed by run id, and `agent_run.completed` reads the finished `heartbeat_runs`
row by primary key and builds a `RunFinishRecord`. The completion attributes come from that
row, not from a widened event, because the row is already committed before the emit and the
read is one lookup. The observer's async work is `trackBackground`, so `waitForBackground`
during shutdown waits for it. `services/otlp/mapping.ts` is the pure translator: one
`hezo.agent_run` span plus the seven metrics, every attribute from a fixed table, with names
and error text only when the matching opt-in is on. `services/otlp/exporter.ts` owns the
allowlist gate, a bounded in-memory queue (dropping the oldest and counting `queue_full`,
dropping records older than five minutes as `stale`), the single-consumer HTTP pump with
full-jitter backoff, and the cumulative metric accumulators. `services/otlp/active-gauge.ts`
samples running runs and ended container-uptime rows on an interval and feeds the exporter.
The span is emitted at completion rather than at start because the completion row carries
the final status, timestamps, tokens and model, and because one closed span is the whole
phase-1 trace. Best effort throughout: no path throws into the bus or the gauge timer, and
the only loud failures are configuration errors at startup. The header secret is resolved
through the same `loadAllSecrets` the egress proxy uses, and the endpoint host is checked
against its `allowed_hosts` before anything is sent.

---

## 13. MCP transport & tool registry

A JSON-over-HTTP REST API on the same Hono process/port as the MCP and WebSocket
endpoints. Every response is `{ "data": … }` or `{ "error": { code, message } }`;
timestamps ISO 8601, ids UUID, money in cents.

The 47 route modules under `packages/server/src/routes/` are mounted in `startup.ts`, and
they are the reference for exact shapes - grouped roughly as auth and identity, projects and
teams, agents and runs, tasks and collaboration, money and governance, integrations and
secrets, and ops. Two of them are worth knowing without opening: a team is reached *through*
its project (there is no bare `GET /teams`), and `containers` is global and superuser-only,
with no start, stop or rebuild. Authorization for every route is § 10.

The **MCP tool surface** is documented tool-by-tool in the generated
`docs/reference/mcp-api.md` (84 tools; `mcp-reference.test.ts` fails if it drifts), with
`GET /SKILL.md` and `GET /llms.txt` as the machine on-ramps. What follows is the part that
is not in either place: the transport, the registry conventions, and the two ceilings.
**Request-body ceiling.** `/api/*` carries a global `bodyLimit` at `API_BODY_MAX_BYTES`
(32 MB). Only the handful of upload routes were capped before, so a JSON body had no bound
at all and one request could ask the process to buffer arbitrarily much before a handler
saw it. It is a **backstop, never a policy**, and must stay well clear of every per-route
cap for two reasons a test pins: a route that polices its own size answers a too-large file
with its own specific `4xx`, which an earlier global trip would replace with an opaque
`413`; and the per-route caps measure the *file* while the request carries it in a
multipart envelope, so a ceiling set to exactly `ATTACHMENT_MAX_BYTES` rejects a
legitimately-sized maximum attachment. Reads are unaffected - this bounds request bodies,
not responses. `/mcp` and `/mcp/assets` sit outside `/api`: the agent surface is not capped
here.

**Pagination.** Most list routes are offset-paginated (`page`/`per_page`, `meta.total`)
via `lib/pagination.ts`. The **activity log** is the exception and pages by **keyset**
(`?limit=&cursor=`, `meta.has_more` + `meta.next_cursor`) because `audit_log` only grows
and is never pruned: its global view carries no scope predicate, so producing `total`
meant a full sequential scan of the largest table on the instance for every page load —
to render a number nothing consumed. Offsets also drift, since rows land while someone
reads. The cursor is opaque (`<created_at ISO>|<id>`) and the seek is
`(created_at, id) < ($1, $2)` ordered `created_at DESC, id DESC`, so the order is total
and no row can be skipped or repeated across a page boundary; `has_more` is exact because
the query over-fetches one row rather than counting. Migration `047` adds the two indexes
the seek needs (`audit_log (created_at DESC, id DESC)` and the `project_id`-leading
variant) — the pre-existing indexes stopped at the leading column and left `id` to a sort
step, which a range scan cannot use. Both web views drive it through `useInfiniteQuery`
with a "Load older activity" control; the global view previously fetched a fixed newest-100
slice with no way to reach anything older.

**Agent hours** (`routes/agent-hours.ts`, `GET /projects/:projectId/agent-hours?bucket=`).
Each agent's run time on the project's Tokens tab: wall-clock time per agent, summed as
`finished_at - started_at` over finished `heartbeat_runs`, bucketed by `date_trunc` to
day/week/month. It is a **bounded aggregate, not a list** — its row count is
`HOURS_BUCKET_SPAN[bucket]` (30/12/12) times the roster — so it neither pages nor needs to;
the window bound is what keeps it bounded. `bucket` is interpolated into `date_trunc`
rather than bound (the field is a literal, not a bind slot), so `isHoursBucket`
(`@hezo/shared`) is the allowlist that makes that safe and a 400 is the only other outcome.
Scope is the project's **team**: runs carry `team_id`, not `project_id`, and the 1:1 model
makes them equivalent — so an HQ singleton acting inside a project is counted there and not
against HQ (§ Cross-team execution). One request serves the chart, the summary tiles and
the per-agent table; the three windows reuse the same UTC boundaries `budget-status` does,
so an hours figure and a spend figure for "this week" always cover the same week. Unfinished
runs are excluded rather than counted as zero, and concurrent runs by one agent are summed
rather than merged into a wall-clock union — `assertNoBlockingRun` / `isTaskBusyInDb` make
the overlap rare, and the merge would cost an interval sweep per agent per read. Migration
`060` adds `heartbeat_runs (team_id, started_at)`: the nearest existing index
(`idx_runs_team_started_task`, from `049`) is partial on `task_id IS NOT NULL` and so
cannot serve a query that counts task-less runs.

**Activity is one flat route** (`activity.tsx`) carrying the audit feed. The tabbed
three-route shape - `route.tsx` with a tab strip and `Outlet`, an index tab and an hours tab -
belongs to **Budget**, where per-agent wall clock now sits beside each agent's spend. Both are
**top-level** project pages: nested under Settings a page renders only while Settings is the
active route, which made it unreachable from everywhere else.

One non-REST surface shares the port: the **MCP endpoint** (`POST /mcp`, Streamable
HTTP), whose tools mirror the REST surface and enforce the same authorization. It is the
interface agents drive — tasks, comments, approvals, credentials — and external agents
can drive it too, with an **API key** (minted by an admin, or obtained by
**self-registration** — pending admin approval, then admin-equivalent across every
project/team; § 10). It also exposes `POST /mcp/assets` (multipart) for binary uploads,
since JSON-RPC can't carry a file — with optional `project`, `path` (the full destination
path, folders + basename, up to 2 levels, preserved verbatim — also honoured from the file
part's `filename=`), `overwrite` (`true` replaces an existing asset at the path in place,
like `write_project_asset`), `task` (files the upload under `uploads/<task-identifier>/`, the
folder a person's comment upload uses, unless `path` is given; a task outside the scope project is
a `404`), and the legacy `folder` field (placing the basename in a library folder; ignored when
`path` is given). A successful upload from an agent run marks that run `produced_output`. Agents
reach it from inside the container through `HEZO_API_URL` with their own `HEZO_AGENT_TOKEN`, and
hand the result to a teammate by passing its id in `create_comment`'s `attachment_ids`, the same
field the REST comment route takes. Both check the ids through one ownership check (UUIDs, live
assets in the task's project, deduplicated, at most `COMMENT_ATTACHMENTS_MAX`), which the chat
routes share. The run prompt lists the files attached to each comment a handoff quotes, since the
thread block only back-references a quoted comment. **API keys and agent run tokens authenticate the
MCP surface only** (an agent run also reaches `/mcp/assets`); REST is the user-JWT (human/browser)
surface. `GET /SKILL.md` serves the
manifest that teaches an external agent how to use it — including the connect/register
flow — and `GET /llms.txt` points to it. The matching **human** reference — a full
tool-by-tool page with parameters and return shapes — is generated from the same registry
by `packages/server/scripts/build-mcp-reference.ts` (run under
`bun run --cwd packages/server build:docs`, guarded by
`mcp-reference.test.ts`) and committed as `docs/reference/mcp-api.md`. Authorization for
both the REST and MCP surfaces is § 10.

**Transport internals** (`mcp/server.ts`). The endpoint is a plain Hono route, not an SDK
transport binding: it reads the JSON-RPC body itself and short-circuits the cases that must
not reach the tool registry — a notification (no `id`) gets `202` with an empty body, as the
streamable-http contract requires and rmcp clients depend on; `initialize` is answered
directly, since the registry's connection has already negotiated initialization; and an
unapproved caller is served the onboarding tools (`register`, `connection_status`) and
nothing else. Only `tools/list` and `tools/call` from an authenticated principal reach the
registry.

**Registry-wide conventions ride the `initialize` result, not the tool descriptions.**
`mcpConventionLines()` (`mcp/mcp-reference.ts`) is authored once and rendered to two surfaces:
the reference page prints it as its Conventions section, and `handleMcpRequest`'s `initialize`
branch sends it as the protocol's `instructions` field - once per session, ~3.3 KB. Two clauses
that point at the page's own layout are reworded for the wire; a test asserts those are the
only two that differ.

This exists because a convention stated on a tool is serialized once **per tool** on every
`tools/list`. The `project` parameter's 128-character description costs ~9 KB that way, across
70 tools - 7% of the whole payload from one string. `tools.ts` is already DRY about it
(`projectArg()` is a shared factory), so the duplication is in the serialization, not the
source, and no amount of editing `tools.ts` reaches it. `SHARED_INSTRUCTIONS` cannot serve as
that home either: it is built inside `resolveTemplate` for an agent run's system prompt, so an
external API-key MCP caller never receives it, and `GET /SKILL.md` carries no parameter
descriptions at all.

**The `instructions` field must go on the hand-rolled response.** `handleMcpRequest` answers
`initialize` itself rather than delegating to the SDK (the proxy client has already negotiated
initialization, so a second handshake would be rejected). Passing `instructions` to
`new McpServer(...)` therefore reaches nobody - a silent no-op.

**Measured: Claude Code does surface it, in the message stream.** The field was shipped
additively because nothing verified that a client passes it to the model at all. It does, on
Claude Code **2.1.238** and again on **2.1.280**: a stub stdio MCP server carried a canary in
`instructions` and in no tool name, description or schema, and a local recorder stood in for
the provider's `/v1/messages` so the request bodies could be read directly rather than inferred
from a model's answer. The main-loop turn - identified by the stub's tool appearing in its tool
list - carried the canary in a block headed `# MCP Server Instructions` then `## <server-name>`,
as the `system`-role entry at `messages[1]`, not in the top-level `system` parameter and with no
`<system-reminder>` wrapper (that wrapper appeared only where the CLI's own prompt-hook
judge, which Hezo no longer uses, replayed the transcript). The control run, identical but with the field omitted, produced the same tool
surface with no header and no canary in any of its requests, so `instructions` is what carried
it. Auxiliary requests the CLI makes on the side (status summarisation, zero tools) do not carry
it, which is expected. **The CLI cuts each server's block at 2,048 characters** by default,
and Hezo's instructions are longer, so their tail never reached the model on either version.
From 2.1.280 `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` raises that cap, for tool descriptions as
well; the Claude Code adapter sets it, and a test fails if Hezo's instructions or a tool
description outgrow it.

**That result does not license trimming a tool description.** Only Claude Code was measured, of
the six runtimes in `AgentRuntime`; only a single-turn `-p` invocation was exercised, so
whether the block persists across the turns of a long run is unknown; and reaching the context
window is not the model *attending* to it, which no measurement of the wire can show. So the
convention prose still duplicated across tool descriptions stays where it is - moving it is
gated on a tool-selection harness that could detect the regression, not on this gate.

**`tools/list` is projected per caller** (`mcp/tool-visibility.ts`). Every authenticated
principal used to receive the whole registry, so a worker agent scoped to one project carried
`create_team`, the CEO's project-creation tools and every Captain-only prompt editor — schemas
resident in its context on every turn for tools its own handler would refuse. Each tool declares
an `audience` on its own `tool(...)` registration, naming the caller class its handler actually
gates on; no `audience` means everyone, which is right for the ~50 gated only by project scope.

**These per-tool facts are declared at the registration, never in a table beside it.** `write`,
`audience`, `resultByteLimit` and `batchArrayParam` all ride on `ToolOptions`. They used to be
four separate `Record<toolName, …>` tables, which is a shape that can only drift: a rename left
a stale entry pointing at nothing, and a new tool needing one simply never got it, with nothing
to say so - three of the four had no drift test at all. Declared on the tool, the fact and the
tool cannot separate, and naming a tool that does not exist stops being a bug a test has to
catch and becomes a call that cannot be written. `TOOL_DOC_META` deliberately stays a table:
it holds documentation prose, not behaviour, and `mcp-reference.test.ts` already asserts it
covers exactly the registered tools. Role-shaped
audiences (CEO, Captain, coordinator) need facts `AuthInfo` does not carry, so one query per
`tools/list` resolves the agent's slug and whether it is an HQ member; `tools/list` runs once
per session, not per request. The same projection strips the per-tool `$schema` key, which is
inert for every model. Measured on the registry: 132,627 bytes full, 102,580 for a worker
agent — 22.7% off.

**Projection hides, it never forbids.** Every gate still runs on `tools/call`, so nothing here
is load-bearing for authorization, and the audiences are allowed to be *coarser* than the
handler's own check but never narrower — where a handler scopes by team as well as role, the
audience keeps only the role half. A tool shown to a caller who cannot call it costs one
refused call; a tool hidden from a caller who could call it is a defect with no feedback at
all. `getToolDefs()` stays unfiltered: `GET /SKILL.md` is unauthenticated and the docs
generator is build-time, and both must keep describing the whole registry.

Those two are proxied to the singleton `McpServer` over an **`InMemoryTransport` pair that
is linked once and shared by every request**, with the per-request principal carried into
the tool handlers through an `AsyncLocalStorage` (`authContext`) rather than through the
transport. Sharing the link is load-bearing in both directions:

- An SDK `Protocol` owns exactly one transport, so linking a pair **per request** meant the
  second of any two overlapping requests threw `Already connected to a transport` from a
  floating promise, and its client then waited out the full SDK request timeout (60s) for an
  `initialize` reply no server would ever send. That made the endpoint effectively
  single-flight under concurrency and stalled every agent behind it. One long-lived link
  avoids it outright: the SDK multiplexes concurrent requests over a single transport by
  JSON-RPC id.
- `InMemoryTransport.send` invokes the peer's `onmessage` **synchronously**, on the caller's
  stack, which is what keeps each request's `authContext` store visible to the handler it
  dispatches. Any change that makes delivery asynchronous, or that hoists the auth context
  out of the call stack, breaks per-request authorization on a shared link.

The link is rebuilt on `initMcpServer` (a new server needs a new pair) and a failed link is
not cached, so the next request retries. `mcp-concurrency.test.ts` guards the invariant; it
has to bypass the DB-backed auth lookup, because the test database serialises those queries
and would otherwise prevent requests from ever overlapping.

---

## 14. Testing

Five tiers - server unit/integration, web component, shared pure-logic, Playwright browser,
and a Bun-native tier that runs on the production runtime rather than the main runner's.
Which tier a test belongs in, what harness each gives you and the traps in each:
`.dev/writing-tests.md`. Running the suite and chasing one failure: `.dev/ci-and-commands.md`.

**Backend conformance** cuts across those tiers rather than being one of them. The
`ContainerEngine` and `SandboxFiles` contracts have more than one implementation, and the
only way "one seam, no provider knowledge above it" stays true is if the same assertions run
against every implementation - so `packages/server/test/conformance/*.ts` are
backend-agnostic suites parameterised by a `LiveAdapterFixture`, and a new provider is a
fixture file rather than a second suite. The set covers the engine and files contracts, the
egress red line, the **tunnel** (reachability, idle survival, a large response back into the
container, survival of a concurrent exec, observable death, stderr) and a real **agent-CLI
run** wired to a real Hezo over a real tunnel - which asserts the agent both receives Hezo's
tools and calls one, evidenced host-side by the `tools/call` arriving. They run against the **real** backend, because the
adapter unit suites drive a fake API and can only pin the requests Hezo sends: every
non-obvious behaviour the Daytona adapter encodes was measured live and several contradicted
the documentation, and nothing in a fake notices when one of them changes. Docker's fixture
runs in CI (self-skipping with a logged reason when there is no daemon); Daytona's is manual
and opt-in (`bun run test:daytona`), excluded from the default vitest run, refused outright
under `CI`, and every container it creates is labelled `hezo.conformance` and swept on the
way *in* as well as out so a crashed run does not leave a sandbox billing.

Where a backend legitimately cannot answer something, the fixture declares it and the suite
asserts the documented alternative instead of skipping. That has already paid: the live run
established that Daytona's telemetry endpoint answers 403 on an ordinary account
("Telemetry endpoints are disabled when Analytics API is configured"), so `containerStats`
is null there - Hezo's stop-before-the-cap does not operate on that backend and the
provider's own OOM handling applies, ending the one run that overran. The adapter latches
that 403 and stops asking, because the caller is a 15s loop over every running project and
the answer never changes; any other error is treated as transient and retried, so one
network blip cannot silently disable memory enforcement on an account that supports it.

Running the suites live has repeatedly been the only thing that could find a class of bug:
the PTY message-size limit that killed the tunnel mid-`tools/list`, and the init-event MCP
status whose `pending` a unit test would happily have asserted as a failure forever.

All changes ship with tests that exercise functionality, preferring integration over
heavily-mocked unit tests, and a green run keeps a quiet log (no stray `[error]`/`[warn]`).
