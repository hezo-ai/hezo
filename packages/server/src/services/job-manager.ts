import {
	AgentAdminStatus,
	type AgentRuntime,
	AgentRuntimeStatus,
	type AiProvider,
	BUDGET_PAUSE_STATUSES,
	CAPTAIN_AGENT_SLUG,
	COACH_AGENT_SLUG,
	COACH_REVIEW_TRIGGER,
	CONTAINER_DORMANT_RETIRE_MIN,
	CONTAINER_RELEASE_GRACE_SEC,
	ContainerExitReason,
	ContainerStatus,
	DEFAULT_TEAM_ID,
	HeartbeatRunKind,
	HeartbeatRunStatus,
	INSTANCE_AGENT_SLUGS,
	RepoSetupStatus,
	TaskPriority,
	TaskStatus,
	TERMINAL_TASK_STATUSES,
	UpdateState,
	WakeupSkipReason,
	WakeupSource,
	WakeupStatus,
	wsRoom,
} from '@hezo/shared';
import { Cron } from 'cron-async';
import { runtimeConfig } from '../config/runtime';
import type { MasterKeyManager } from '../crypto/master-key';
import type { Db } from '../db/database';
import type { DomainEventBus } from '../events/bus';
import { trackBackground } from '../lib/background';
import { broadcastRowChange } from '../lib/broadcast';
import type { StorageBackend } from '../lib/db-info';
import { shouldDeferWakeupForBlockers } from '../lib/dependencies';
import { ref } from '../lib/log-ref';
import { getDefaultRamCapPerContainerGb } from '../lib/system-meta';
import { logger } from '../logger';
import { getLatestInfo } from '../routes/updates';
import { exitToApplyUpdate } from '../runtime-control';
import {
	HOURS_SPENT_ABORT,
	type ProgressUpdateContext,
	type RunnerDeps,
	type RunResult,
	recordRunUsageAndEnforce,
	runAgent,
	type TaskLessRunContext,
} from './agent-runner';
import {
	pauseAgentForBudget,
	reconcileBudgetPause,
	setAgentIdleIfNoActiveRuns,
} from './agent-runtime-status';
import { checkOverBudget } from './budget';
import { postAdminNotice } from './comment-wakeups';
import type { ContainerLogStreamer } from './container-logs';
import {
	budgetAllowsContainerStart,
	type ContainerDeps,
	type ContainerTransition,
	destroyContainer,
	ensureProjectContainerRunning,
	executeRetirementPlan,
	failProjectRuns,
	findDormantSuspendedMembers,
	findIdleContainerCandidates,
	findIdleMembersInProject,
	findProjectsWithIdleMembers,
	findStaleIdleMembers,
	findStaleIdleMembersInProject,
	isProjectIdleForContainerStop,
	PoolCapacityError,
	provisionContainer,
	reconcilePoolMembers,
	type StaleIdleMember,
	syncAllContainerStatuses,
	teardownContainer,
	verifyContainerWorkspace,
	wakeAgentsWithPendingWork,
	withContainerLifecycleLock,
} from './containers';
import { COHERENCE_LABEL_JSON, coachReviewsTaskSql } from './description-tasks';
import type { ContainerEngine, ContainerProcessInfo } from './docker';
import type { EgressProxy } from './egress';
import { getDueGoals } from './goals';
import { heartbeatIntervalFloorMin } from './heartbeat-schedule';
import type { LogStreamBroker } from './log-stream-broker';
import { refreshModelPins } from './model-pins';
import {
	attemptsExhaustedOnTask,
	dispatchSuppressionExempt,
	FULL_EXEMPTION,
	handoffHold,
	handoffLimitNotice,
	loadTaskSpend,
	MAX_TASK_ATTEMPT_GIVEUPS,
	noWorkCooldownActive,
	parkedOnAdminAsk,
	retrospectiveHoldActive,
	runSizeStopHold,
	runSizeStopNotice,
	type SuppressionExemption,
	TASK_ATTEMPT_WINDOW_HOURS,
	TASK_TOKEN_CEILING,
	taskTokenCeilingNotice,
	tokenCeilingHold,
} from './no-work-backoff';
import {
	CONTAINER_EXIT_SPENDS_LOST_RUN_STRIKE,
	detectOrphans,
	fileExhaustedAttemptsApproval,
	healStaleRunState,
	STALE_STATE_GRACE_SECONDS,
	spendLostRunStrike,
} from './orphan-detector';
import { collectCandidateRunIds, decideSweepKills } from './process-sweeper';
import { buildProgressActivityCandidates } from './project-activity';
import { buildRetrospectiveSignals } from './project-retrospective';
import { ensureRepoSetupAction } from './repo-setup';
import {
	getActiveContainers,
	hoursQuotaExhausted,
	isTaskBusyInDb,
	projectContainerMemoryGb,
	reclaimableForOthers,
	runInProjectSql,
	sumProjectContainerMemoryGb,
} from './run-concurrency';
import { recordHandbackOutcome } from './run-handback';
import {
	failInterruptedProvisions,
	markPoolMemberRunning,
	reclaimBusyPoolMembers,
	releaseClaimIfRunGone,
} from './sandbox/pool-db';
import type { SshAgentServer } from './ssh-agent';
import { insertSystemComment } from './task-events';
import { reportTelemetry } from './telemetry';
import { ensureUpdateStaged, isSupervisedWorker, readUpdateState } from './updater';
import {
	absorbQueuedTaskWakeups,
	assignmentWakeupAlreadyServed,
	CREDENTIAL_HOLD_REASONS,
	createProgressUpdateWakeup,
	createWakeup,
	type HandbackCause,
	type SettlementIntent,
	settleWakeupForRun,
	WAKEUP_HOLD_ELAPSED_SQL,
	type WakeupTriggeredBy,
} from './wakeup';
import type { WebSocketManager } from './ws';

const log = logger.child('job-manager');

/**
 * What a run records when the liveness passes see its container leave the
 * running state, by the state it was found in.
 *
 * A container found stopped was stopped by nothing in Hezo. Hezo's own suspends
 * and removals write the new state themselves, and both passes leave a container
 * alone while such a call is in flight, so neither reports one of them as a stop.
 * The memory-limit stop does arrive here, as an error, together with a container
 * that failed or was removed behind Hezo's back.
 */
const OBSERVED_CONTAINER_EXIT_REASON: Partial<Record<string, ContainerExitReason>> = {
	[ContainerStatus.Stopped]: ContainerExitReason.Lost,
	[ContainerStatus.Error]: ContainerExitReason.Error,
};

const MAX_CONSECUTIVE_FAILURE_PINGS = 3;
// How stale the progress summary may get before the Captain rebuilds it, independently of goals.
// Matches the default daily goal cadence, and is deliberately conservative: paired with the
// "has anything changed since?" guard in `isProgressSnapshotDue`, it means an active project
// gets at most one progress run a day from this path and a dormant one gets none.
const PROGRESS_REFRESH_INTERVAL_HOURS = 24;
/**
 * How often the Coach looks across a project for work that is not converging.
 *
 * Every other day rather than weekly: the incident this exists to catch spent 1.78
 * billion input tokens in seven days, so a weekly pass would have found it on average
 * three and a half days late and at worst after the money was gone. The cost of the
 * tighter cadence is bounded by the dormancy half of the due-check - a project that
 * has not run since its last retrospective is never selected.
 *
 * Separate from the window the run *reads*, which stays at a week: a two-day window
 * cannot show "70% of this library was made recently" or a title cluster building
 * over five days. Overlapping windows are intended; `already_flagged` is what stops
 * a developing finding being reported twice.
 */
const RETROSPECTIVE_INTERVAL_HOURS = 48;
/**
 * How far back the Coach sweeps for a completed task whose review never ran.
 *
 * A missed `task_done` wakeup is a recent event. Bounding the sweep is what stops
 * the first heartbeat after this ships walking an instance's entire completed
 * history one container at a time.
 */
const COACH_SWEEP_WINDOW_HOURS = 72;
/** How far back a retrospective reads, whatever the cadence above. */
const RETROSPECTIVE_WINDOW_DAYS = 7;
const FAILURE_PING_ERROR_MAX_LEN = 500;
/**
 * The outcomes that must never post a failure notice: a cancel is the user's own
 * doing, and a success has nothing to report.
 */
const NON_PINGING_STATUSES: HeartbeatRunStatus[] = [
	HeartbeatRunStatus.Succeeded,
	HeartbeatRunStatus.Cancelled,
];

const FAILURE_TERMINAL_STATUSES: HeartbeatRunStatus[] = [
	HeartbeatRunStatus.Failed,
	HeartbeatRunStatus.TimedOut,
];

const cronLog = {
	trace: (msg: unknown) => log.debug(msg),
	debug: (msg: unknown) => log.debug(msg),
	error: (msg: unknown) => log.error(msg),
};

/** Identifies the agent-run dispatch a launchTask entry belongs to, so the
 * stale-state sweep can correlate the in-memory entry with its run rows and
 * release the dispatch guards if the completion path never lands. */
interface RunDispatchContext {
	memberId: string;
	taskId: string;
	projectId: string;
	/** This dispatch will lazy-start the project's container — it holds a
	 * pending-container-start slot until the run settles. */
	pendingContainerStart?: boolean;
}

/**
 * What the capacity gate decided, and the fact the dispatch after it needs.
 *
 * `hasSpareContainer` is "this project has a member a run may take", which is
 * also exactly "this dispatch will not create a container". Carrying it out of
 * the gate keeps that judgement in one place; the alternative - re-deriving it
 * from `projects.container_status` at the dispatch - is a different question
 * wearing the same clothes, and answered wrong under a pool.
 */
interface CapacityVerdict {
	blocked: boolean;
	hasSpareContainer: boolean;
	/**
	 * Set when the block is the monthly container-hours allowance rather than
	 * memory. The two park a wakeup under different reasons because they clear on
	 * different clocks, and telling an operator to wait for a container to free
	 * when the calendar is what they are waiting on is worse than saying nothing.
	 */
	hoursExhausted?: boolean;
}

interface RunningTask {
	key: string;
	abortController: AbortController;
	promise: Promise<unknown>;
	startedAt: number;
	timeoutId: ReturnType<typeof setTimeout>;
	runContext?: RunDispatchContext;
	/** Set when the stale-state sweep already released this entry's dispatch
	 * guards, so the task's own settle handler doesn't double-release. */
	reaped: boolean;
}

export interface LiveRun {
	runId: string;
	memberId: string;
	/** Null for progress-update runs, which are not tied to a task. */
	taskId: string | null;
	projectId: string;
	teamId: string;
	taskKey: string;
	/**
	 * The container this run is executing in, filled in once the pool hands one
	 * over. Null until then: a run is registered when its row is created, which
	 * is before it has claimed anything - so this is genuinely unknown for a
	 * moment rather than merely unset.
	 */
	containerId: string | null;
}

/**
 * What an activation decided when it did not launch a run: the hold that kept
 * the agent off the task. Nothing when it launched, or had nothing to do.
 */
type ActivationOutcome = { held: WakeupSkipReason } | undefined;

/**
 * The holds that stand until a person acts, which are never logged quietly: the
 * no-work backoff and the parked ask lift on their own or on any reply, while
 * these mean nothing will dispatch onto the task until someone answers.
 */
const HOLDS_WAITING_ON_A_PERSON: ReadonlySet<WakeupSkipReason> = new Set([
	WakeupSkipReason.AttemptsExhausted,
	WakeupSkipReason.RetrospectiveHold,
	WakeupSkipReason.HandoffRoundsExhausted,
	WakeupSkipReason.TaskTokenCeiling,
	WakeupSkipReason.RunSizeStop,
]);

/**
 * How many of an agent's own tasks a heartbeat considers, in priority order,
 * before concluding every one is held. Each costs the suppression checks, so
 * the bound keeps a heartbeat's cost fixed; three lets an agent past a held
 * task or two onto work it can do.
 */
const HEARTBEAT_TASK_CANDIDATES = 3;

export type DispatchNowResult =
	| { dispatched: true }
	| {
			dispatched: false;
			reason:
				| 'held'
				| 'over_budget'
				| 'task_busy'
				| 'instance_at_capacity'
				| 'hours_exhausted'
				| 'agent_busy'
				| 'blocked'
				| 'not_queued'
				| 'not_found';
	  };

/**
 * Why a task-less "Run now" dispatch did or didn't start.
 *
 * Shared by both kinds, and named for neither: the gates are the same whichever
 * agent is being asked to run, and a reason naming one role would have to be read
 * as meaning another. The caller supplies the role when it turns a reason into a
 * sentence.
 *
 * `no_agent`/`agent_disabled`/`no_project` only arise on the manual path; `not_due`
 * only on the scheduled one, which is the only one that runs the due-check.
 */
export type TaskLessDispatchReason =
	| 'no_project'
	| 'no_agent'
	| 'agent_disabled'
	| 'not_due'
	| 'agent_busy'
	| 'instance_at_capacity'
	| 'hours_exhausted'
	| 'over_budget'
	| 'launch_conflict';

/** The agent fields a task-less launch needs. Shared by both dispatchers. */
export interface TaskLessAgentRow {
	id: string;
	title: string;
	slug: string;
	default_effort: string;
	model_override_provider: AiProvider | null;
	model_override_model: string | null;
	run_timeout_min: number;
}

/** The project fields a task-less launch needs. Shared by both dispatchers. */
export interface TaskLessProjectRow {
	id: string;
	slug: string;
	team_id: string;
	team_slug: string;
	container_id: string | null;
	container_status: string;
	designated_repo_id: string | null;
	is_internal: boolean;
}

/** Outcome of a single dispatch attempt (`tryDispatchProgressUpdate`). Never queues. */
export type TaskLessDispatchResult =
	| { dispatched: true }
	| { dispatched: false; reason: TaskLessDispatchReason };

/** What the manual `dispatchProgressUpdateNow` path returns to the route: a single
 * attempt outcome, or — for a transient conflict — a queued wakeup that runs when
 * the Captain frees up. */
export type ProgressUpdateDispatchResult =
	| TaskLessDispatchResult
	| { queued: true; wakeupId: string };

export interface JobManagerDeps {
	db: Db;
	docker: ContainerEngine;
	masterKeyManager: MasterKeyManager;
	serverPort: number;
	dataDir: string;
	wsManager: WebSocketManager;
	events?: DomainEventBus;
	logs: LogStreamBroker;
	containerLogStreamer: ContainerLogStreamer;
	sshAgentServer?: SshAgentServer;
	egressProxy?: EgressProxy | null;
	egressCAPath?: string;
	/**
	 * Storage backend, so the log-compaction drain knows whether a compaction
	 * pass ends by rewriting the run-log tables (embedded only). Defaults to
	 * 'embedded' when omitted.
	 */
	storageBackend?: StorageBackend;
	/** Anonymous daily usage telemetry. Omitted/disabled → the cron is not registered. */
	telemetry?: { enabled: boolean; endpoint: string };
	/**
	 * Install staged updates automatically (`--auto-install-updates` /
	 * `HEZO_AUTO_INSTALL_UPDATES`): restart onto a staged newer binary without
	 * waiting for an operator's "Install & restart". Omitted/false → the
	 * auto-install cron is not registered.
	 */
	autoInstallUpdates?: boolean;
	/**
	 * Test seams for the auto-install path — both defaults are process-global
	 * (the supervised-worker gate reads env/execPath; the restart trigger shuts
	 * the runtime down and exits the process).
	 */
	isSupervisedWorker?: () => boolean;
	requestUpdateRestart?: () => Promise<void>;
	/**
	 * Test seam: how long a released container waits for its project's next job
	 * before the release-time retirement runs. Defaults to
	 * {@link CONTAINER_RELEASE_GRACE_SEC}.
	 */
	releaseGraceMs?: number;
	/**
	 * The chat turns in flight, so the spent-hours pass can stop them with the
	 * runs. Omitted where no chat runs beside the job manager.
	 */
	chatTurns?: { stopTurnsForSpentHours(): Promise<number> };
}

/**
 * Deferrals released per wakeups tick by {@link JobManager.releaseSatisfiedDeferrals}.
 *
 * Bounded because the scan is unindexed on the payload reason and this runs
 * every five seconds; a backlog drains over a few ticks rather than in one long
 * statement. Comfortably above what a single repo setup can strand.
 */
const DEFERRAL_RELEASE_LIMIT = 20;
// Daily re-read of each configured provider's model catalog, moving the pinned
// default a NEW credential starts on. Existing configs are never touched.
// Daily check for a newer release; when auto-update is enabled and one is found,
// download+verify+stage it so an operator "Update & restart" is instant.
// Frequent because it is cheap (reads the local state file; no network) — it exists so a
// deferred install (agent runs in flight at staging time) retries minutes later, not next day.
// Anonymous daily usage telemetry report — runs at 5am UTC, after the update
// check, when telemetry is enabled (opt-out, default on).
// How often to re-evaluate budget-paused agents. Spend is summed over rolling
// UTC windows, so a daily/weekly/monthly window rolling over silently frees an
// agent's budget with no event — this sweep notices and lifts the reactive
// pause so the heartbeat scheduler (which skips paused agents) resumes it.
// Re-refresh OAuth tokens on the clock, not only when an agent run happens to
// make a proxied call. `refreshExpiringTokens` is otherwise reached ONLY from the
// egress substitution path, so on an idle instance nothing renews a token and
// nothing notices when a grant dies - the operator's first signal was a run log
// mentioning a "known gap". Five minutes rather than seconds: the watched state
// (a token nearing expiry, a grant the provider killed) changes on the scale of
// an hour, each candidate costs a provider round-trip, and the resolver's own
// failure backoff already tops out at 15 minutes, so it - not this cadence - is
// what bounds retries against a permanently dead connection.
/** Connections re-checked per tick — a bound, not a target; ordered soonest-to-
 *  expire, so the next tick continues where this one stopped. */
const CONNECTOR_HEALTH_BATCH_LIMIT = 25;
/** Simultaneous provider round-trips per tick. */
const CONNECTOR_HEALTH_CONCURRENCY = 5;
/** Must exceed the tick, or a token expiring between ticks lapses before renewal. */
const CONNECTOR_HEALTH_HORIZON_MS = 10 * 60_000;
/** Uncredentialed hosted connectors re-proved per tick. Smaller than the token
 *  batch: each is a full MCP handshake against a third party, and the ordering
 *  is oldest-evidence-first, so the next tick continues where this one stopped. */
const CONNECTOR_PROBE_BATCH_LIMIT = 10;
/** Simultaneous MCP handshakes per tick. */
const CONNECTOR_PROBE_CONCURRENCY = 3;
/** How stale probe evidence may get before it is re-gathered. Hours rather than
 *  minutes: what it watches is a provider deciding its public server now wants
 *  auth, which is a deployment, and each check costs that provider a handshake. */
const CONNECTOR_PROBE_INTERVAL_MS = 6 * 60 * 60_000;
// Container status reconciliation and orphaned-run detection. These run on a
// fixed wall-clock tick rather than reacting to an event, so they keep firing
// even while nothing is happening. The defaults (1s / 30s) keep the dashboard
// snappy in production, but on a CPU-starved CI runner three 1Hz crons
// (wakeups, heartbeats, container-sync) compound into sustained load that
// slows page loads enough to time out browser/component specs. Both are env-
// configurable so the E2E server can dial them down — see playwright.config.ts.

/**
 * Idle-container reaper cadence: once a minute (offset to :15 to avoid the
 * top-of-minute pile-up with other jobs). A released container is normally
 * retired by its own release-time pass a few seconds after its run ends; this
 * sweep is the backstop for a release whose pass never ran (a restart, a run
 * whose completion path never got that far) and for the chat pause, which is
 * measured in minutes. Env-overridable so E2E can dial it down.
 */

/** Containers stopped per idle-stop tick — a bound, not a target; the next
 * tick continues where this one stopped. */
const IDLE_STOP_BATCH_LIMIT = 10;

/** Archived projects retired per boot. A backlog only shrinks, so a later boot
 * finishes what this one did not; the bound is there so a teardown that keeps
 * failing cannot turn every startup into a full engine sweep. */
const ARCHIVED_RETIREMENT_SCAN_LIMIT = 25;

/**
 * Orphaned-container sweep cadence: every 10 minutes. What it watches - a
 * container this instance created that no project points at any more - only
 * appears after a crash or a lost provider response, so a fast tick would burn
 * provider API calls for nothing. It exists because on a managed backend an
 * orphan bills until somebody notices, which fails as a cost rather than as an
 * error and so needs a sweep rather than an alert.
 */
// The reactive budget pauses, which the heartbeat scheduler must not wake (the
// budget-resume sweep lifts them back to `idle` once the window rolls over).
// Disabled agents are filtered separately via `admin_status`. Postgres array
// literal for the `<> ALL(...)` / `= ANY(...)` enum-array params.
const BUDGET_PAUSE_STATUSES_PG = `{${BUDGET_PAUSE_STATUSES.join(',')}}`;
// Drain tick for agent run-log compaction. Cheap when idle (a single
// `system_meta` read); only does work while a compaction pass is active, which
// the operator starts from the DB panel. Frequent so a started pass makes
// visible progress and resumes promptly after a restart.

// Database housekeeping: refresh planner statistics on the embedded backend and
// sweep terminal scheduler bookkeeping. Nightly, off-peak - neither is urgent,
// and both are cheap enough that the point is only to stop them never running.
// Statistics drift on the scale of days, not seconds.

/** Rate limit on the "job is overrunning its interval" warning. */
const SKIP_WARN_INTERVAL_MS = 60_000;
// Lower bound on how often a heartbeat can fire (`heartbeatIntervalFloorMin`,
// from ./heartbeat-schedule) is shared with the agents API's computed
// `next_heartbeat_at` so the UI countdown matches the cadence enforced here.
// Quiet window after a run completes before that agent is eligible for another
// heartbeat. Prevents back-to-back runs when the configured interval is shorter
// than the run itself.

/**
 * Every container this instance is using, as the orphan sweep must see it: the
 * ones the database records, plus the ones live sign-ins hold, which no table
 * records because a sign-in lives in memory only.
 */
export async function containersInUse(db: Db): Promise<Set<string>> {
	const { listReferencedContainerIds } = await import('./sandbox/pool-db');
	const { subscriptionLoginService } = await import('./subscription-login');
	const inUse = await listReferencedContainerIds(db);
	for (const id of subscriptionLoginService.heldContainerIds()) inUse.add(id);
	return inUse;
}

export class JobManager {
	private cron: Cron;
	private runningTasks = new Map<string, RunningTask>();
	private liveRuns = new Map<string, LiveRun>();
	/** Set by {@link stopAcceptingWork}; makes `launchTask` refuse new work. */
	private draining = false;
	private guards = new Map<string, boolean>();
	/**
	 * Containers the last orphan sweep found unreferenced. One sighting is not
	 * enough to destroy on (see `reapOrphanedContainers`), so the set carries
	 * across ticks. Bounded by the number of containers this instance owns, and
	 * replaced wholesale each pass rather than accumulated.
	 */
	private suspectedOrphanContainers: ReadonlySet<string> = new Set();
	/** Ticks dropped since the last warning, per job — see guarded(). */
	private skippedTicks = new Map<string, number>();
	private skipWarnedAt = new Map<string, number>();
	// Tasks currently held by a dispatched run. Populated synchronously in activateAgent
	// before launchTask, cleared in the launchTask finally. Closes the race window between
	// dispatch and createHeartbeatRun where the DB-backed check is not yet authoritative.
	private activeTaskRuns = new Set<string>();
	// Refcount of dispatched runs per project, scoped at the project level so the
	// number of concurrent runs entering a project's shared container never
	// exceeds its configured ceiling. Incremented synchronously in activateAgent
	// before launchTask and decremented in the launchTask finally — this closes
	// the race window where the DB-backed count is not yet authoritative. A Set
	// would be wrong here: with several runs in flight, the first to finish would
	// free the guard for the rest.
	private activeProjectRuns = new Map<string, number>();
	/** Projects whose container is being lazy-started by an in-flight dispatch —
	 * counted against the active-container cap before the DB row reads Running. */
	private pendingContainerStarts = new Map<string, number>();
	/**
	 * Release-time retirement waiting out its grace, one per project. A later
	 * release in the same project replaces the pending one, so this is bounded by
	 * the number of projects and every entry leaves when it fires or at shutdown.
	 */
	private releaseRetirements = new Map<
		string,
		{ timer: ReturnType<typeof setTimeout>; done: () => void }
	>();
	private deps: JobManagerDeps;
	private started = false;

	constructor(deps: JobManagerDeps) {
		this.deps = deps;
		this.cron = new Cron();
	}

	registerLiveRun(run: LiveRun): void {
		this.liveRuns.set(run.runId, run);
	}

	unregisterLiveRun(runId: string): void {
		this.liveRuns.delete(runId);
	}

	/**
	 * Record which container a registered run ended up in.
	 *
	 * Separate from registration because the order is fixed the other way: a run
	 * exists as a row, and is cancellable, before the pool has decided what it
	 * will execute in.
	 */
	attachLiveRunContainer(runId: string, containerId: string): void {
		const run = this.liveRuns.get(runId);
		if (run) run.containerId = containerId;
	}

	getLiveRunIds(): Set<string> {
		return new Set(this.liveRuns.keys());
	}

	getLiveRunsForProject(projectId: string): LiveRun[] {
		return Array.from(this.liveRuns.values()).filter((r) => r.projectId === projectId);
	}

	cancelLiveRun(runId: string, reason?: ContainerExitReason): boolean {
		const run = this.liveRuns.get(runId);
		if (!run) return false;
		this.cancelTask(run.taskKey, reason);
		this.liveRuns.delete(runId);
		return true;
	}

	/**
	 * Abort the in-process runs one dead container was carrying - and only those.
	 *
	 * The in-memory half of {@link failProjectRuns}. A live run whose container is
	 * still null has not claimed one: it is parked on the credential lock or on
	 * capacity, holding nothing, and its row is still `queued`. It cannot be on
	 * the container that died, so it is left to finish its wait; the surplus-idle
	 * pass retiring the project's spare container underneath such a waiter is the
	 * intended memory behaviour, not a reason to end the run. The DB half only
	 * touches `running` rows, which always carry their container by then, so the
	 * two halves still describe the same set.
	 */
	cancelLiveRunsForContainer(
		projectId: string,
		containerId: string,
		reason: ContainerExitReason,
	): number {
		const runs = this.getLiveRunsForProject(projectId).filter((r) => r.containerId === containerId);
		for (const run of runs) {
			this.cancelTask(run.taskKey, reason);
			this.liveRuns.delete(run.runId);
		}
		return runs.length;
	}

	/**
	 * Dispatch a single queued wakeup immediately, bypassing the cron's
	 * coalescing window. Applies the exact per-wakeup gating `processWakeups`
	 * does — task busy, project at capacity, and source-gated dependency blockers
	 * — so the run rules and the scheduler's blocker policy stay respected. The
	 * in-memory `activeTaskRuns`/`activeProjectRuns` guards (checked inside
	 * `isTaskBusy`/`isProjectAtCapacity` and set synchronously by `activateAgent`)
	 * make back-to-back calls race-safe. Returns a discriminated result the
	 * route maps to 200 / 409 / 404.
	 */
	async dispatchWakeupNow(wakeupId: string): Promise<DispatchNowResult> {
		const { db } = this.deps;
		const lookup = await db.query<{
			id: string;
			member_id: string;
			team_id: string;
			source: string;
			payload: Record<string, unknown>;
			status: string;
		}>(
			`SELECT id, member_id, team_id, source, payload, status
			 FROM agent_wakeup_requests WHERE id = $1`,
			[wakeupId],
		);
		const wakeup = lookup.rows[0];
		if (!wakeup) return { dispatched: false, reason: 'not_found' };
		if (wakeup.status !== WakeupStatus.Queued) return { dispatched: false, reason: 'not_queued' };

		const wakeupTaskId =
			typeof wakeup.payload?.task_id === 'string' ? wakeup.payload.task_id : null;

		if (wakeupTaskId) {
			if (await this.isTaskBusy(wakeup.payload)) {
				await this.markWakeupSkipped(
					wakeup.id,
					WakeupSkipReason.TaskBusy,
					wakeupTaskId,
					wakeupTaskId,
				);
				return { dispatched: false, reason: 'task_busy' };
			}
			const project = await this.resolveProjectForTask(wakeupTaskId);
			const capacity = await this.isContainerCapacityBlocked(project?.id ?? null);
			if (capacity.blocked) {
				await this.markWakeupSkipped(
					wakeup.id,
					capacity.hoursExhausted
						? WakeupSkipReason.HoursExhausted
						: WakeupSkipReason.InstanceAtCapacity,
					wakeupTaskId,
					null,
				);
				return {
					dispatched: false,
					reason: capacity.hoursExhausted ? 'hours_exhausted' : 'instance_at_capacity',
				};
			}
			if (project && (await this.isAgentBusyInProject(wakeup.member_id, project.id))) {
				await this.markWakeupSkipped(wakeup.id, WakeupSkipReason.AgentRunning, wakeupTaskId, null);
				return { dispatched: false, reason: 'agent_busy' };
			}
			if (await shouldDeferWakeupForBlockers(db, wakeup.source, wakeupTaskId)) {
				await db.query(
					`UPDATE agent_wakeup_requests
					 SET status = $1::wakeup_status, payload = payload || $2::jsonb
					 WHERE id = $3`,
					[WakeupStatus.Deferred, JSON.stringify({ reason: 'blocked' }), wakeup.id],
				);
				return { dispatched: false, reason: 'blocked' };
			}
		}

		// Race-safe claim — the 5s dispatcher may have flipped queued->claimed
		// between the lookup and here. The conditional WHERE guards against it.
		const claimed = await db.query<{ id: string }>(
			`UPDATE agent_wakeup_requests
			 SET status = $1::wakeup_status,
			     claimed_at = now(),
			     last_skipped_at = NULL,
			     last_skipped_reason = NULL,
			     last_skipped_blocker_task_id = NULL,
			     not_before = NULL,
			     held_config_id = NULL
			 WHERE id = $2 AND status = $3::wakeup_status
			 RETURNING id`,
			[WakeupStatus.Claimed, wakeup.id, WakeupStatus.Queued],
		);
		if (claimed.rows.length === 0) return { dispatched: false, reason: 'not_queued' };

		if (wakeupTaskId) {
			const refreshed = await db.query<Record<string, unknown>>(
				'SELECT * FROM tasks WHERE id = $1',
				[wakeupTaskId],
			);
			if (refreshed.rows[0]) {
				broadcastRowChange(
					this.deps.wsManager,
					wsRoom.team(wakeup.team_id),
					'tasks',
					'UPDATE',
					refreshed.rows[0],
				);
			}
		}

		let outcome: ActivationOutcome;
		try {
			outcome = await this.activateAgent(
				wakeup.member_id,
				wakeup.team_id,
				wakeup.id,
				wakeup.payload,
				wakeup.source,
			);
		} catch (error) {
			log.error(`activateAgent threw for run-now wakeup ${wakeup.id}:`, error);
			await db
				.query('UPDATE agent_wakeup_requests SET status = $1::wakeup_status WHERE id = $2', [
					WakeupStatus.Failed,
					wakeup.id,
				])
				.catch(() => {});
			throw error;
		}

		// A hold the person pressing Run now cannot lift (a hard stop that only the
		// admin releases, or a budget) is reported, not presented as a run.
		if (outcome?.held === WakeupSkipReason.OverBudget) {
			return { dispatched: false, reason: 'over_budget' };
		}
		if (outcome?.held) return { dispatched: false, reason: 'held' };
		return { dispatched: true };
	}

	private buildContainerDeps(): ContainerDeps {
		return {
			db: this.deps.db,
			docker: this.deps.docker,
			dataDir: this.deps.dataDir,
			wsManager: this.deps.wsManager,
			masterKeyManager: this.deps.masterKeyManager,
			logs: this.deps.logs,
			containerLogStreamer: this.deps.containerLogStreamer,
			sshAgentServer: this.deps.sshAgentServer,
			egressProxy: this.deps.egressProxy ?? null,
			egressCAPath: this.deps.egressCAPath ?? null,
		};
	}

	start(): void {
		if (this.started) return;
		this.started = true;
		// Read once here, not at module scope: this file is imported before
		// `index.ts` publishes the resolved config, so a module-level read would
		// capture the defaults and silently ignore the operator's file.
		const { jobs } = runtimeConfig();
		this.cron.createJob('wakeups', {
			cron: jobs.wakeupCron,
			log: cronLog,
			onTick: () => this.guarded('wakeups', () => this.processWakeups()),
		});
		this.cron.createJob('heartbeats', {
			cron: jobs.heartbeatCron,
			log: cronLog,
			onTick: () => this.guarded('heartbeats', () => this.processScheduledHeartbeats()),
		});
		this.cron.createJob('orphan-detection', {
			cron: jobs.orphanDetectionCron,
			log: cronLog,
			onTick: () => this.guarded('orphan-detection', () => this.detectOrphanedRuns()),
		});
		this.cron.createJob('container-sync', {
			cron: jobs.containerSyncCron,
			log: cronLog,
			onTick: () => this.guarded('container-sync', () => this.syncContainerStatuses()),
		});
		this.cron.createJob('container-idle-stop', {
			cron: jobs.containerIdleStopCron,
			log: cronLog,
			onTick: () => this.guarded('container-idle-stop', () => this.stopIdleContainers()),
		});
		this.cron.createJob('orphan-container-sweep', {
			cron: jobs.orphanContainerSweepCron,
			log: cronLog,
			onTick: () => this.guarded('orphan-container-sweep', () => this.reapOrphanedContainers()),
		});
		this.cron.createJob('inbox-archive', {
			cron: jobs.inboxArchiveCron,
			log: cronLog,
			onTick: () => this.guarded('inbox-archive', () => this.archiveInboxItems()),
		});
		this.cron.createJob('log-compaction', {
			cron: runtimeConfig().logCompaction.cron,
			log: cronLog,
			onTick: () => this.guarded('log-compaction', () => this.compactRunLogs()),
		});
		this.cron.createJob('budget-resume', {
			cron: jobs.budgetResumeCron,
			log: cronLog,
			onTick: () => this.guarded('budget-resume', () => this.processBudgetResumes()),
		});
		this.cron.createJob('connector-health', {
			cron: jobs.connectorHealthCron,
			log: cronLog,
			onTick: () => this.guarded('connector-health', () => this.sweepConnectorHealth()),
		});
		this.cron.createJob('db-maintenance', {
			cron: jobs.dbMaintenanceCron,
			log: cronLog,
			onTick: () => this.guarded('db-maintenance', () => this.runDbMaintenance()),
		});
		this.cron.createJob('update-check', {
			cron: jobs.updateCheckCron,
			log: cronLog,
			onTick: () => this.guarded('update-check', () => this.checkForUpdate()),
		});
		if (this.deps.autoInstallUpdates && (this.deps.isSupervisedWorker ?? isSupervisedWorker)()) {
			this.cron.createJob('auto-install-update', {
				cron: jobs.autoInstallCron,
				log: cronLog,
				onTick: () => this.guarded('auto-install-update', () => this.autoInstallStagedUpdate()),
			});
		}
		this.cron.createJob('model-pin-refresh', {
			cron: jobs.modelPinRefreshCron,
			log: cronLog,
			onTick: () => this.guarded('model-pin-refresh', () => this.refreshModelPins()),
		});
		if (this.deps.telemetry?.enabled) {
			this.cron.createJob('telemetry', {
				cron: jobs.telemetryCron,
				log: cronLog,
				onTick: () => this.guarded('telemetry', () => this.runTelemetry()),
			});
		}
		log.info('Job manager started.');
	}

	launchTask(
		key: string,
		fn: (signal: AbortSignal) => Promise<unknown>,
		timeoutMs: number,
		runContext?: RunDispatchContext,
	): boolean {
		// A shutdown in progress must not take new work: the wakeup cron fires every
		// five seconds, so without this a drain would keep being handed fresh runs
		// by the very scheduler it is waiting out.
		if (this.draining) return false;
		if (this.runningTasks.has(key)) return false;
		const ac = new AbortController();

		const timeoutId = setTimeout(() => {
			log.warn(`Task ${key} timed out after ${timeoutMs}ms`);
			// Tagged reason so runAgent finalizes the run as `timed_out` (not `cancelled`) and
			// onAgentComplete queues a same-task continuation. `cancelTask`/shutdown/the reaper
			// abort without a reason → `cancelled`; container death aborts `container_*` → `failed`.
			ac.abort('run_timeout');
		}, timeoutMs);

		const entry: RunningTask = {
			key,
			abortController: ac,
			promise: Promise.resolve(),
			startedAt: Date.now(),
			timeoutId,
			runContext,
			reaped: false,
		};
		entry.promise = trackBackground(
			fn(ac.signal).finally(() => {
				clearTimeout(timeoutId);
				// The sweep may have reaped this entry and a fresh launch may
				// occupy the key, so only release what still belongs to us.
				if (this.runningTasks.get(key) === entry) this.runningTasks.delete(key);
				if (runContext && !entry.reaped) this.releaseRunDispatch(runContext);
			}),
		);

		this.runningTasks.set(key, entry);
		return true;
	}

	private releaseRunDispatch(ctx: RunDispatchContext): void {
		this.activeTaskRuns.delete(ctx.taskId);
		this.releaseProjectRun(ctx.projectId);
		if (ctx.pendingContainerStart) this.releasePendingContainerStart(ctx.projectId);
	}

	cancelTask(key: string, reason?: unknown): boolean {
		const task = this.runningTasks.get(key);
		if (!task) return false;
		clearTimeout(task.timeoutId);
		task.abortController.abort(reason);
		return true;
	}

	isTaskRunning(key: string): boolean {
		return this.runningTasks.has(key);
	}

	/**
	 * True when a dispatched run's launch key starts with this prefix.
	 *
	 * Launch keys read agent, then project, then what kind of run it is, and the
	 * last part is absent on an ordinary task run. Matching on a prefix is what lets
	 * one question - "is this agent busy here?" - see a task run and a task-less one
	 * alike. Asking for an exact key instead is how a task-less run becomes invisible
	 * and a second container starts alongside it.
	 *
	 * Keys are colon-separated fixed-width ids, so a prefix cannot straddle one.
	 */
	private hasRunningTaskWithPrefix(prefix: string): boolean {
		for (const key of this.runningTasks.keys()) {
			if (key === prefix || key.startsWith(`${prefix}:`)) return true;
		}
		return false;
	}

	/**
	 * True when this agent already holds a dispatched run for any project. Used
	 * by the heartbeat scheduler to skip redundant idle pings while a run is in
	 * flight (heartbeats don't carry a project so we can't fall back to the
	 * per-project guard).
	 */
	isMemberRunning(memberId: string): boolean {
		return this.hasRunningTaskWithPrefix(memberId);
	}

	getRunningTasks(): Map<string, RunningTask> {
		return new Map(this.runningTasks);
	}

	/**
	 * Stop scheduling and refuse new dispatches.
	 *
	 * Separate from {@link shutdown} so a drain can sit between them. Aborting and
	 * clearing the registries in one step, as `shutdown` does, leaves the abort
	 * nowhere to land: the DB closes while the runs it just cancelled are still
	 * writing their terminal rows.
	 */
	/**
	 * How many agent runs are in flight right now.
	 *
	 * The same figure `autoInstallStagedUpdate` gates on, exposed so the update
	 * banner shows one definition of busy rather than inventing a second.
	 */
	inFlightRunCount(): number {
		return this.runningTasks.size;
	}

	stopAcceptingWork(): void {
		this.draining = true;
		this.cron.shutdown();
	}

	/**
	 * Abort every in-flight run and wait, bounded, for its completion path to
	 * write a terminal row. Returns what was still in flight at the deadline, so
	 * the caller can name it rather than exiting silently on unfinished work.
	 *
	 * Ordering is the caller's and it matters: `killLiveRunProcesses()` goes
	 * first, so the in-container tree is already dead and the abort lands in
	 * milliseconds rather than waiting on an exec that will never end.
	 */
	async drainRunningRuns(deadlineMs: number): Promise<LiveRun[]> {
		const entries = [...this.runningTasks.values()];
		if (entries.length === 0) return [];
		log.info(`Shutdown: draining ${entries.length} in-flight run(s), up to ${deadlineMs}ms`);
		for (const task of entries) {
			clearTimeout(task.timeoutId);
			task.abortController.abort('server_shutdown');
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.allSettled(entries.map((e) => e.promise)),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, deadlineMs);
			}),
		]);
		if (timer) clearTimeout(timer);
		const stillRunning = new Set(
			entries.filter((e) => this.runningTasks.get(e.key) === e).map((e) => e.key),
		);
		return [...this.liveRuns.values()].filter((r) => stillRunning.has(r.taskKey));
	}

	shutdown(): void {
		for (const pending of this.releaseRetirements.values()) {
			clearTimeout(pending.timer);
			pending.done();
		}
		this.releaseRetirements.clear();
		for (const task of this.runningTasks.values()) {
			clearTimeout(task.timeoutId);
			task.abortController.abort();
		}
		this.runningTasks.clear();
		this.liveRuns.clear();
		this.cron.shutdown();
		log.info('Job manager stopped.');
	}

	/**
	 * Reap every live run's in-container process tree by its run-id marker.
	 * Called from `shutdownRuntime` BEFORE `shutdown()` aborts the runs: the
	 * abort path's own kill (agent-runner) races `process.exit`, so a clean
	 * SIGTERM (an update restart) would otherwise strand the agent CLIs in the
	 * warm containers. Bounded — each marker kill is individually timed out and
	 * the whole pass races an 8s timer — so shutdown can never wedge on a dead
	 * Docker socket. Best-effort; the startup sweep is the crash-path backstop.
	 */
	async killLiveRunProcesses(): Promise<void> {
		const runs = [...this.liveRuns.values()];
		if (runs.length === 0) return;
		const projectIds = [...new Set(runs.map((r) => r.projectId))];
		const containers = await this.deps.db.query<{ id: string; container_id: string }>(
			`SELECT id, container_id FROM projects WHERE id = ANY($1::uuid[]) AND container_id IS NOT NULL`,
			[projectIds],
		);
		const containerByProject = new Map(containers.rows.map((r) => [r.id, r.container_id]));
		const kills = runs.flatMap((run) => {
			const containerId = containerByProject.get(run.projectId);
			if (!containerId) return [];
			return [
				this.deps.docker
					.killRunProcesses(containerId, run.runId)
					.catch((e) => log.warn(`Shutdown kill failed for run ${run.runId}:`, e)),
			];
		});
		if (kills.length === 0) return;
		await Promise.race([
			Promise.allSettled(kills),
			new Promise((resolve) => setTimeout(resolve, 8_000)),
		]);
		log.info(`Shutdown: reaped in-container processes for ${kills.length} live run(s)`);
	}

	/**
	 * Both halves of startup reconciliation, in order. The shape existing callers
	 * and tests already use.
	 */
	async reconcileOnStartup(): Promise<void> {
		await this.reconcileDatabaseOnStartup();
		await this.reconcileContainersOnStartup();
	}

	/**
	 * Reconcile DB state with the (now-empty) in-process run registry. Runs in
	 * `running` or `queued` state from the previous process were necessarily lost
	 * with that process — fail them, reset their agents to idle, release locks,
	 * broadcast, and enqueue recovery wakeups so work resumes.
	 *
	 * **Deliberately callable before the vault is unlocked.** It is raw SQL and
	 * broadcasts; nothing here decrypts anything or touches the container backend.
	 * A new process starts locked by default, though a supervised update may restore
	 * the key through its in-memory IPC handoff and deliberate one-shot
	 * `--master-key` or `HEZO_MASTER_KEY` input may inject it at startup. This pass
	 * cannot wait on any of those states: while it was behind the unlock hook, a
	 * locked instance served stranded `running` rows and stuck-busy agents until a
	 * human arrived, with the orphan cron not started either.
	 *
	 * Idempotent by construction: every UPDATE is guarded by a status predicate,
	 * so a second call finds no rows and queues no wakeups.
	 */
	async reconcileDatabaseOnStartup(): Promise<void> {
		const { db, wsManager } = this.deps;

		const stranded = await db.query<{
			id: string;
			member_id: string;
			team_id: string;
			task_id: string | null;
			project_id: string | null;
			input_tokens: number;
			output_tokens: number;
			started_at: string | null;
		}>(
			`UPDATE heartbeat_runs hr
			 SET status = $1::heartbeat_run_status,
			     finished_at = COALESCE(finished_at, now()),
			     error = COALESCE(error, $2),
			     exit_code = COALESCE(exit_code, -1)
			 WHERE status IN ($3::heartbeat_run_status, $4::heartbeat_run_status)
			 RETURNING id, member_id, team_id, task_id, started_at,
			           input_tokens::float8 AS input_tokens, output_tokens::float8 AS output_tokens,
			           (SELECT t.project_id FROM tasks t WHERE t.id = hr.task_id) AS project_id`,
			[
				HeartbeatRunStatus.Failed,
				'Server restarted while run in flight',
				HeartbeatRunStatus.Running,
				HeartbeatRunStatus.Queued,
			],
		);

		const resetAgents = await db.query<{ id: string; team_id: string }>(
			`UPDATE member_agents ma
			 SET runtime_status = $1::agent_runtime_status
			 FROM members m
			 WHERE ma.id = m.id
			   AND ma.runtime_status = $2::agent_runtime_status
			 RETURNING ma.id, m.team_id`,
			[AgentRuntimeStatus.Idle, AgentRuntimeStatus.Active],
		);

		await db.query('UPDATE execution_locks SET released_at = now() WHERE released_at IS NULL');

		// Same reasoning as the execution locks above, for the pool's own claims:
		// every in-flight run was just failed, so a member still marked busy is
		// holding a claim for a run that no longer exists. Nothing else reclaims one
		// - the ladder skips it, the idle pass ignores it, and its memory counts
		// against the budget - so a crash would otherwise cost a container for good.
		const reclaimed = await reclaimBusyPoolMembers(db);
		if (reclaimed.length > 0) {
			log.info(`Returned ${reclaimed.length} claimed container(s) to the pool after restart`);
		}

		// The same leak one state earlier. A provision writes its member as
		// `creating` and promotes it minutes later, so a member still creating now
		// belongs to a call that ended with the previous process. It is charged
		// against the instance budget exactly like a running container and no other
		// pass in the tree looks at `creating`, so left alone it consumes its whole
		// allocation until an operator removes it by hand.
		const failedProvisions = await failInterruptedProvisions(db);
		if (failedProvisions.length > 0) {
			log.info(
				`Failed ${failedProvisions.length} container provision(s) interrupted by the restart`,
			);
		}

		for (const run of stranded.rows) {
			broadcastRowChange(wsManager, wsRoom.team(run.team_id), 'heartbeat_runs', 'UPDATE', {
				id: run.id,
				member_id: run.member_id,
				task_id: run.task_id,
				project_id: run.project_id,
				status: HeartbeatRunStatus.Failed,
				error: 'Server restarted while run in flight',
			});
		}

		for (const agent of resetAgents.rows) {
			broadcastRowChange(wsManager, wsRoom.team(agent.team_id), 'member_agents', 'UPDATE', {
				id: agent.id,
				runtime_status: AgentRuntimeStatus.Idle,
			});
		}

		for (const run of stranded.rows) {
			if (!run.task_id) continue;
			await createWakeup(db, run.member_id, run.team_id, WakeupSource.Timer, {
				reason: 'startup_recovery',
				task_id: run.task_id,
				previous_run_id: run.id,
			}).catch((e) => log.error('Failed to enqueue startup recovery wakeup:', e));
		}

		// A run the server killed mid-flight still burned tokens; its surviving
		// usage snapshot (flushed during the run, preserved by the UPDATE above)
		// never reached usage_entries. Count it now so an interrupted run isn't
		// free. These runs never completed, so no usage row exists for them yet.
		// task_id-less runs (rare, non-task coordination) are skipped since usage
		// attribution is task/project-scoped.
		for (const run of stranded.rows) {
			if (!run.task_id || run.input_tokens + run.output_tokens <= 0) continue;
			const projectRow = await db.query<{ project_id: string | null }>(
				`SELECT project_id FROM tasks WHERE id = $1`,
				[run.task_id],
			);
			const projectId = projectRow.rows[0]?.project_id ?? undefined;
			await recordRunUsageAndEnforce(
				db,
				run.id,
				{
					inputTokens: run.input_tokens,
					outputTokens: run.output_tokens,
					// No split to report: this is a snapshot read back off the row, and
					// reconstructing buckets that were never flushed would be inventing
					// them. Same for the model - the row already carries whatever was known.
					buckets: null,
					model: null,
				},
				{
					wsManager,
					teamId: run.team_id,
					projectId,
					taskId: run.task_id,
					memberId: run.member_id,
					// The tokens were spent when the run ran, which may be before an
					// upgrade that changed what budgets count.
					occurredAt: run.started_at,
				},
			);
		}

		// Repo rows whose background setup (clone + designation) was in flight when
		// the previous process died. Their setup can't resume — the work was lost
		// with the process — so park them `failed`; POSTing the same repo again
		// reclaims a failed row and re-runs setup.
		const strandedRepos = await db.query<Record<string, unknown> & { team_id: string }>(
			`UPDATE repos r
			 SET setup_status = $1::repo_setup_status,
			     setup_error = 'Server restarted while repository setup was in flight'
			 FROM projects p
			 WHERE p.id = r.project_id AND r.setup_status = $2::repo_setup_status
			 RETURNING r.id, r.project_id, r.repo_identifier, r.host_type, r.oauth_connection_id,
			           r.created_at, r.setup_status, r.setup_error, p.team_id,
			           (p.designated_repo_id = r.id) AS is_designated`,
			[RepoSetupStatus.Failed, RepoSetupStatus.Pending],
		);
		for (const { team_id, ...repo } of strandedRepos.rows) {
			broadcastRowChange(wsManager, wsRoom.team(team_id), 'repos', 'UPDATE', repo);
		}

		if (stranded.rows.length > 0 || resetAgents.rows.length > 0 || strandedRepos.rows.length > 0) {
			log.info(
				`Startup reconciliation: failed ${stranded.rows.length} stranded run(s), reset ${resetAgents.rows.length} agent(s) to idle, failed ${strandedRepos.rows.length} interrupted repo setup(s)`,
			);
		}
	}

	/**
	 * The container-backend half of startup reconciliation.
	 *
	 * Split from the DB half because this one genuinely needs a connected engine,
	 * so it stays behind the unlock hook while the repair above runs at boot.
	 *
	 * Also self-heals projects stuck in `error` state whose underlying container
	 * is actually alive (e.g. from a prior false-positive transport-error trip).
	 */
	async reconcileContainersOnStartup(): Promise<void> {
		const { docker } = this.deps;
		// Ahead of every other container pass: the ones below adopt, restart and
		// re-provision from the same rows, so a retired project must be emptied
		// before they look at it.
		await this.retireArchivedProjectContainers(docker);
		await this.selfHealErroredContainers(docker);
		await this.restartStoppedRunningContainers(docker);
		await this.repairStaleContainerMounts(docker);
		await this.sweepDanglingContainerProcesses(docker);
		await this.sweepStaleTunnelClients(docker);
		await this.reapOrphanedContainersAtStartup();
	}

	/**
	 * Kill the tunnel clients a previous life of this process left listening.
	 *
	 * Safe here and nowhere else: at reconcile this process holds **no** tunnel,
	 * so every client alive in one of its containers is by definition stale. A
	 * container legitimately carries several at once during normal operation (a
	 * run, a chat turn, a provisioning git op) and they are indistinguishable from
	 * inside, which is why this is a startup pass rather than a cron.
	 *
	 * The orphan is Daytona-shaped but the sweep is not: closing a PTY there does
	 * not kill what runs on it, so a server stopped before its close path ran
	 * (every `ctrl-c` on a dev loop) abandons a client that goes on holding that
	 * sandbox's three loopback ports. The next tunnel into the container then dies
	 * on `EADDRINUSE` and the run loses MCP, egress and ssh entirely - reported
	 * only as a 30s bind timeout. It became reachable when containers started
	 * outliving the process (`reapOrphanedContainersAtStartup`): before that a
	 * restart abandoned the container too, so the orphan went with it.
	 *
	 * Enumerated by label rather than from `projects.container_id`, so pool members
	 * no project currently points at are swept too - they are the ones a later run
	 * is most likely to be handed.
	 */
	private async sweepStaleTunnelClients(docker: ContainerEngine): Promise<void> {
		if (!(await docker.ping())) {
			log.warn('Container backend not reachable at startup; skipping stale-tunnel sweep');
			return;
		}
		let containers: Array<{ Id: string }>;
		try {
			const { INSTANCE_LABEL } = await import('./sandbox/labels');
			const { getOrCreateInstanceId } = await import('./telemetry');
			const instanceId = await getOrCreateInstanceId(this.deps.db, this.deps.dataDir);
			containers = await docker.listContainersByLabel(`${INSTANCE_LABEL}=${instanceId}`);
		} catch (err) {
			log.warn('Stale-tunnel sweep could not list this instance’s containers:', err);
			return;
		}
		for (const c of containers) {
			// **Ask before executing.** A tunnel client is a process, so a container
			// that is not running has none by definition and there is nothing here to
			// sweep. Asking it anyway meant an exec against a stopped sandbox, which
			// every managed backend refuses - one `SANDBOX_NOT_RUNNING` warning per
			// stopped container, on every boot, for a pass that had nothing to do.
			// That is a log an operator learns to scroll past, which is the real cost.
			//
			// One extra round trip on a startup pass that already makes one per
			// container, and it replaces the call it guards for every stopped one.
			let info: Awaited<ReturnType<ContainerEngine['inspectContainer']>>;
			try {
				info = await docker.inspectContainer(c.Id);
			} catch (err) {
				log.warn(`Stale-tunnel sweep could not inspect container ${c.Id}:`, err);
				continue;
			}
			if (!info?.State.Running) continue;
			await docker
				.killTunnelClients(c.Id)
				.catch((err) => log.warn(`Stale-tunnel sweep failed for container ${c.Id}:`, err));
		}
	}

	/**
	 * Reclaim the containers a previous life of this instance left behind, before
	 * the first run needs one.
	 *
	 * Every other startup pass above is DB-driven: it starts from a project row
	 * and looks outward, so a container the database has forgotten is invisible to
	 * all of them. That is exactly what a `--reset` leaves - and on a managed
	 * backend those sandboxes hold their disk against the account quota until
	 * something reclaims them, which is how a handful of dev restarts can fill it
	 * and make the *next* provision fail. (The instance id now outlives the
	 * database, so they still carry this instance's label and are ours to reap;
	 * see `getOrCreateInstanceId`.)
	 *
	 * **Destroys on the first sighting, unlike the cron.** The second-sighting rule
	 * guards one window - a container created but not yet recorded - and that
	 * window cannot be open here: reconciliation has just failed every stranded run
	 * and no run has started. The wait is not merely unnecessary, it defeats the
	 * sweep entirely for the case this exists to fix, because the suspicion set is
	 * in memory and a dev loop restarting every few minutes never reaches a second
	 * pass.
	 *
	 * Gated on this process owning the data dir's lock, which is what makes "no
	 * concurrent provisioning" true. The lock is embedded-only by design, so an
	 * external-database deployment - where two servers can share one instance id -
	 * gets no startup pass and keeps the conservative cron behaviour.
	 */
	private async reapOrphanedContainersAtStartup(): Promise<void> {
		const { readLiveInstanceLock } = await import('../db/instance-lock');
		if (readLiveInstanceLock(this.deps.dataDir)?.pid !== process.pid) {
			log.debug('Not the sole owner of this data dir; leaving orphans to the periodic sweep');
			return;
		}
		await this.reapOrphanedContainers({ atStartup: true }).catch((e) =>
			log.error('Startup orphan sweep failed:', e),
		);
	}

	/**
	 * Bring the HQ container up as early as possible after boot. The startup
	 * restart pass deliberately leaves `stopped` projects alone, but HQ — home of
	 * the always-on CEO and Coach — should be running whenever the instance is.
	 * `ensureProjectContainerRunning` no-ops when Docker confirms it is already
	 * running, starts a stopped container in place, and provisions a missing one,
	 * so this is safe to call unconditionally. Provisioning needs the master key
	 * (secrets/egress), so the caller runs this only after unlock; it is kicked
	 * fire-and-forget there so a slow image pull never delays the rest of startup.
	 */
	async ensureHqContainerRunning(): Promise<void> {
		const reachable = await this.deps.docker.ping();
		if (!reachable) {
			log.warn('Docker not reachable at startup; skipping HQ container warm-up');
			return;
		}
		// First-boot only: warm HQ when it has never been provisioned, so the first
		// CEO chat / onboarding message isn't stuck behind a minutes-long image
		// pull. Once a container exists (running or idle-stopped), lazy start covers
		// every later use in under a second — eagerly starting it here would just
		// wake a container the idle retirement stops again seconds later.
		const hq = await this.deps.db.query<{ id: string }>(
			`SELECT id FROM projects
			 WHERE team_id = $1 AND is_internal = true AND container_id IS NULL`,
			[DEFAULT_TEAM_ID],
		);
		const hqProjectId = hq.rows[0]?.id;
		if (!hqProjectId) return;
		try {
			await ensureProjectContainerRunning(this.buildContainerDeps(), hqProjectId);
		} catch (err) {
			// Warming HQ is a head start, not a requirement, so the budget refusing it
			// is an outcome rather than a fault - the first chat or project creation
			// provisions it through the ladder, which knows how to wait. Reported at
			// info so a boot that is merely full does not read as a broken one.
			if (!(err instanceof PoolCapacityError)) throw err;
			log.info('HQ container warm-up skipped: the instance is at its container memory budget');
		}
	}

	/**
	 * Tear down containers still held by an already-archived project.
	 *
	 * Archiving used to stop the project's newest container and leave it as a
	 * `suspended` pool member, so instances upgrading to the teardown behaviour
	 * carry containers no code path will ever reach again: the orphan sweep counts
	 * a suspended member as referenced, and the idle-stop cron deliberately keeps
	 * one warm member per project. They sit on the Containers page reading
	 * "Stopped" and, on a managed backend, are billed for.
	 *
	 * A startup pass rather than a cron: the set is finite and only shrinks, so
	 * there is nothing to watch for once it has run. Bounded anyway - a broken
	 * teardown must not turn every boot into an unbounded engine sweep.
	 */
	private async retireArchivedProjectContainers(docker: ContainerEngine): Promise<void> {
		const { db } = this.deps;

		const reachable = await docker.ping();
		if (!reachable) {
			log.warn('Docker not reachable at startup; skipping archived-project container retirement');
			return;
		}

		const stale = await db.query<{ id: string; slug: string; team_id: string }>(
			`SELECT p.id, p.slug, p.team_id
			 FROM projects p
			 WHERE p.archived_at IS NOT NULL
			   AND (p.container_id IS NOT NULL
			        OR EXISTS (SELECT 1 FROM container_pool_members m WHERE m.project_id = p.id))
			 LIMIT $1`,
			[ARCHIVED_RETIREMENT_SCAN_LIMIT],
		);

		for (const project of stale.rows) {
			try {
				// The workspace stays, exactly as it does on the archive route: these
				// projects are still restorable, and their unpushed commits live there.
				await teardownContainer(
					this.buildContainerDeps(),
					project.id,
					project.slug,
					project.team_id,
					{
						removeWorkspace: false,
					},
				);
				log.info(
					`Retired container(s) left behind by archived project ${ref(project.slug, project.id)}`,
				);
			} catch (err) {
				log.warn(
					`Failed to retire containers for archived project ${ref(project.slug, project.id)}:`,
					err,
				);
			}
		}
	}

	/**
	 * Bring projects whose DB says container_status = running back to actually-
	 * running. Covers the host-reboot / Docker-restart case where the server
	 * never got to mark the container as stopped. Missing containers are
	 * re-provisioned from scratch; stopped ones are started in place. Projects
	 * stopped deliberately — by the operator or by the idle-stop cron (both write
	 * container_status = stopped) — are left alone to lazy-start on demand.
	 */
	private async restartStoppedRunningContainers(docker: ContainerEngine): Promise<void> {
		const { db, wsManager, containerLogStreamer, logs } = this.deps;

		const reachable = await docker.ping();
		if (!reachable) {
			log.warn('Docker not reachable at startup; skipping container restart pass');
			return;
		}

		const candidates = await db.query<{
			id: string;
			team_id: string;
			slug: string;
			team_slug: string;
			container_id: string;
			container_status: string | null;
			docker_base_image: string;
			dev_ports: Array<{ container: number; host: number }>;
		}>(
			`SELECT p.id, p.team_id, p.slug, c.slug AS team_slug,
			        p.container_id, p.container_status, p.docker_base_image, p.dev_ports
			 FROM projects p
			 JOIN teams c ON c.id = p.team_id
			 WHERE p.container_status = $1::container_status AND p.container_id IS NOT NULL
			   AND p.archived_at IS NULL`,
			[ContainerStatus.Running],
		);

		let restarted = 0;
		let reprovisioned = 0;

		for (const row of candidates.rows) {
			try {
				const info = await docker.inspectContainer(row.container_id);

				if (info === null) {
					// A replacement is a brand new container, charged on top of whatever
					// this pass has already brought up. Boot is exactly when that sum runs
					// away: every project the crash left marked running is a candidate, so
					// an ungated loop re-charges the whole fleet against a budget that may
					// have shrunk since. Skipping is safe - the next run for this project
					// provisions it through the ladder, which knows how to wait, and it is
					// reported as the outcome it is rather than as a failed restart.
					if (!(await budgetAllowsContainerStart(this.buildContainerDeps(), row.id))) {
						log.info(
							`Left project ${ref(row.slug, row.id)} without a replacement container: the instance is at its container memory budget`,
						);
						continue;
					}
					await provisionContainer(
						this.buildContainerDeps(),
						{
							id: row.id,
							team_id: row.team_id,
							slug: row.slug,
							docker_base_image: row.docker_base_image,
							container_id: row.container_id,
							container_status: row.container_status,
							dev_ports: row.dev_ports ?? [],
						},
						row.team_slug,
					);
					reprovisioned++;
					log.info(
						`Re-provisioned project ${ref(row.slug, row.id)} — container was missing from Docker`,
					);
					continue;
				}

				if (info.State.Running) continue;

				const startRequestedAt = new Date();
				await docker.startContainer(row.container_id);
				// The pool hears about it too. Its member still reads `suspended` after a
				// restart-time start, and a container the pool believes is down bills
				// nothing while it is up - from the start request, which the backend bills.
				await markPoolMemberRunning(db, row.container_id, startRequestedAt);
				await db.query(
					'UPDATE projects SET container_error = NULL, container_last_started_at = now() WHERE id = $1',
					[row.id],
				);
				containerLogStreamer.subscribe(row.id, row.container_id, logs, docker);
				broadcastRowChange(wsManager, wsRoom.team(row.team_id), 'projects', 'UPDATE', {
					id: row.id,
					container_status: ContainerStatus.Running,
					container_error: null,
				});
				await wakeAgentsWithPendingWork(db, row.id, row.team_id).catch((e) =>
					log.error(
						`Failed to wake agents after startup restart for project ${ref(row.slug, row.id)}:`,
						e,
					),
				);
				restarted++;
				log.info(
					`Restarted container ${ref(row.slug, row.container_id.slice(0, 12))} for project ${ref(row.slug, row.id)}`,
				);
			} catch (err) {
				log.error(
					`Failed to restart container for project ${ref(row.slug, row.id)} on startup:`,
					err,
				);
			}
		}

		if (restarted > 0 || reprovisioned > 0) {
			log.info(
				`Startup container restart: restarted ${restarted}, re-provisioned ${reprovisioned}`,
			);
		}
	}

	/**
	 * Containers that survived a server restart can have stale bind mounts on
	 * macOS Docker Desktop — they inspect as Running but every exec fails with
	 * "current working directory is outside of container mount namespace root".
	 * Probe each running container's `/workspace` and rebuild the broken ones
	 * so wakeups don't loop on an unrecoverable exec error.
	 */
	private async repairStaleContainerMounts(docker: ContainerEngine): Promise<void> {
		const { db } = this.deps;

		const running = await db.query<{
			id: string;
			team_id: string;
			slug: string;
			team_slug: string;
			container_id: string;
			container_status: string | null;
			docker_base_image: string;
			dev_ports: Array<{ container: number; host: number }>;
		}>(
			`SELECT p.id, p.team_id, p.slug, c.slug AS team_slug,
			        p.container_id, p.container_status, p.docker_base_image, p.dev_ports
			 FROM projects p
			 JOIN teams c ON c.id = p.team_id
			 WHERE p.container_status = $1::container_status AND p.container_id IS NOT NULL
			   AND p.archived_at IS NULL`,
			[ContainerStatus.Running],
		);

		for (const row of running.rows) {
			if (!row.container_id) continue;
			const ok = await verifyContainerWorkspace(docker, row.container_id);
			if (ok) continue;

			log.warn(
				`Container ${ref(row.slug, row.container_id.slice(0, 12))} for project ${ref(row.slug, row.id)} has unreachable /workspace mount — removing`,
			);
			// Removed, not replaced. Provisioning a fresh container here would race
			// the pool, which provisions one anyway on the next run that needs one -
			// and eagerly rebuilding meant a stale mount on an idle project paid for
			// a container nobody was waiting on.
			try {
				await destroyContainer(
					this.buildContainerDeps(),
					row.id,
					row.slug,
					row.team_id,
					row.container_id,
				);
			} catch (err) {
				log.error(`Failed to remove stale container for project ${ref(row.slug, row.id)}:`, err);
			}
		}
	}

	/**
	 * Fourth startup reconcile pass: reap dangling processes previous server
	 * lifetimes left inside the (deliberately warm-surviving) project containers.
	 * Docker can't kill an exec'd process, so any exec in flight when the server
	 * stopped — an agent CLI, a git fetch and its SSH-bridge tree, an npm install
	 * — keeps running in the container forever unless swept here.
	 *
	 * Runs after the stranded-run repair has already flipped previous-lifetime
	 * `running` runs to `failed`, so the status-aware policy in
	 * `decideSweepKills` sees them as non-succeeded and kills their trees, while
	 * background processes a *succeeded* run intentionally left (e.g. a dev
	 * server) are preserved. Legacy trees from versions predating the scope
	 * marker are caught by their bridge cmdline / `SSH_AUTH_SOCK=/run/hezo/` env.
	 * Best-effort per container: a container stopping mid-sweep just logs.
	 */
	private async sweepDanglingContainerProcesses(docker: ContainerEngine): Promise<void> {
		const { db } = this.deps;

		const reachable = await docker.ping();
		if (!reachable) {
			log.warn('Docker not reachable at startup; skipping dangling-process sweep');
			return;
		}

		const running = await db.query<{ id: string; slug: string; container_id: string }>(
			`SELECT p.id, p.slug, p.container_id
			 FROM projects p
			 WHERE p.container_status = $1::container_status AND p.container_id IS NOT NULL`,
			[ContainerStatus.Running],
		);
		if (running.rows.length === 0) return;

		const scans: Array<{ row: (typeof running.rows)[number]; procs: ContainerProcessInfo[] }> = [];
		for (const row of running.rows) {
			try {
				const procs = await docker.listHezoProcesses(row.container_id);
				if (procs.length > 0) scans.push({ row, procs });
			} catch (err) {
				log.warn(`Dangling-process scan failed for project ${ref(row.slug, row.id)}:`, err);
			}
		}
		if (scans.length === 0) return;

		// One batched lookup across every container: which scanned run ids belong
		// to runs that completed successfully (their leftovers are intentional).
		const candidateIds = collectCandidateRunIds(scans.flatMap((s) => s.procs));
		let succeeded = new Set<string>();
		if (candidateIds.length > 0) {
			const rows = await db.query<{ id: string }>(
				`SELECT id FROM heartbeat_runs
				 WHERE status = $1::heartbeat_run_status AND id = ANY($2::uuid[])`,
				[HeartbeatRunStatus.Succeeded, candidateIds],
			);
			succeeded = new Set(rows.rows.map((r) => r.id));
		}

		for (const { row, procs } of scans) {
			const kills = decideSweepKills(procs, succeeded);
			if (kills.length === 0) continue;
			try {
				await docker.killPids(row.container_id, kills);
				log.info(
					`Swept ${kills.length} dangling process(es) in container for project ${ref(row.slug, row.id)} (${procs.length - kills.length} preserved)`,
				);
			} catch (err) {
				log.warn(`Dangling-process kill failed for project ${ref(row.slug, row.id)}:`, err);
			}
		}
	}

	private async selfHealErroredContainers(docker: ContainerEngine): Promise<void> {
		const { db, wsManager, containerLogStreamer, logs } = this.deps;

		const reachable = await docker.ping();
		if (!reachable) {
			log.warn('Docker not reachable at startup; skipping container self-heal');
			return;
		}

		const candidates = await db.query<{
			id: string;
			team_id: string;
			slug: string;
			team_slug: string;
		}>(
			`SELECT p.id, p.team_id, p.slug, c.slug AS team_slug
			 FROM projects p
			 JOIN teams c ON c.id = p.team_id
			 WHERE (p.container_status = $1::container_status
			        OR (p.container_status IS NULL AND p.container_id IS NULL))
			   -- A null status with a null container id is exactly what an archived
			   -- project is left in, so without this the self-heal adopted a retired
			   -- project's container back by name and re-listed it.
			   AND p.archived_at IS NULL`,
			[ContainerStatus.Error],
		);

		for (const project of candidates.rows) {
			const name = `hezo-${project.slug}-${project.id.slice(0, 8)}`;
			let info: Awaited<ReturnType<ContainerEngine['findContainerByNamePrefix']>>;
			try {
				info = await docker.findContainerByNamePrefix(name);
			} catch (err) {
				log.warn(`Self-heal inspect failed for ${name}:`, err);
				continue;
			}
			if (info === null || !info.State.Running) continue;

			await db.query(
				`UPDATE projects
				 SET container_id = $1, container_status = $2::container_status,
				     container_last_started_at = now()
				 WHERE id = $3`,
				[info.Id, ContainerStatus.Running, project.id],
			);
			containerLogStreamer.subscribe(project.id, info.Id, logs, docker);
			broadcastRowChange(wsManager, wsRoom.team(project.team_id), 'projects', 'UPDATE', {
				id: project.id,
				container_id: info.Id,
				container_status: ContainerStatus.Running,
			});
			log.info(
				`Self-healed project ${ref(project.slug, project.id)} — re-attached to live container ${name}`,
			);
		}
	}

	/**
	 * Run a cron tick unless the previous one is still going.
	 *
	 * A skipped tick is reported, not silent. The overlap guard means a job that
	 * consistently overruns its period simply stops running at its stated cadence
	 * — container status goes stale, wakeups dispatch late — with nothing in the
	 * log to say so. That is how #186's stalled sync loop stayed invisible. The
	 * warning is rate-limited so a job that is merely slow for a while does not
	 * flood, while a job that is permanently behind keeps saying so.
	 */
	private async guarded(name: string, fn: () => Promise<void>): Promise<void> {
		if (this.guards.get(name)) {
			const now = Date.now();
			const lastWarned = this.skipWarnedAt.get(name) ?? 0;
			const skipped = (this.skippedTicks.get(name) ?? 0) + 1;
			this.skippedTicks.set(name, skipped);
			if (now - lastWarned >= SKIP_WARN_INTERVAL_MS) {
				this.skipWarnedAt.set(name, now);
				log.warn(
					`Job ${name} is overrunning its interval; ${skipped} tick(s) skipped while the previous run is still in flight`,
				);
				this.skippedTicks.set(name, 0);
			}
			return;
		}
		this.guards.set(name, true);
		try {
			await fn();
		} catch (error) {
			log.error(`Job ${name} error:`, error);
		} finally {
			this.guards.set(name, false);
		}
	}

	private async isTaskBusy(payload: Record<string, unknown> | null | undefined): Promise<boolean> {
		const taskId = typeof payload?.task_id === 'string' ? payload.task_id : null;
		if (!taskId) return false;
		// In-memory guard closes the race window between dispatch and
		// createHeartbeatRun, before the DB-backed check is authoritative.
		if (this.activeTaskRuns.has(taskId)) return true;
		return isTaskBusyInDb(this.deps.db, taskId);
	}

	/**
	 * Would running in `projectId` need a container start that exceeds the
	 * instance's active-container cap? A spent hours allowance blocks every run.
	 * Otherwise a project with a container genuinely free to take the run — or one
	 * already being lazy-started by a concurrent dispatch — is never blocked,
	 * because its run consumes no new slot. Note
	 * "free", not merely "running": with a pool, a project whose containers are
	 * all busy needs a *new* container and is gated like any other start.
	 * Task-less callers pass null and are gated on the total alone (activateAgent
	 * re-checks with the chosen task's project). The in-memory pending-start
	 * refcounts lead the DB while a lazy start is in flight and are deduped
	 * against projects that already have spare capacity, so the ceiling is never
	 * exceeded.
	 */
	private async isContainerCapacityBlocked(projectId: string | null): Promise<CapacityVerdict> {
		const active = await getActiveContainers(this.deps.db, this.deps.docker);
		const { budgetGb, usedMemoryGb, projectsWithSpareContainer } = active;
		// Returned alongside the verdict, not just consumed here: the dispatch that
		// follows has to know whether it is about to *create* a container, and it
		// used to answer that from `projects.container_status` instead. Those two
		// stopped meaning the same thing the moment a project could hold several
		// containers - a project whose named container reads Running but whose
		// members are all busy needs a new one - so a dispatch would create a
		// container while holding no pending-start slot, and two of them could fit
		// themselves into the same headroom. One query, one answer, used by both.
		const hasSpareContainer = projectId !== null && projectsWithSpareContainer.has(projectId);
		// **Hours first, ahead of every exemption below.** A spent allowance admits
		// nothing: not a run onto a warm container, whose idle minutes end at its
		// retirement unless work keeps arriving to extend them, and not a run behind
		// a start already in flight, which brings up a container of its own. Either
		// exemption let a busy project run past a cap an operator had set.
		//
		// Ahead of the memory arithmetic too, because no amount of reclaiming buys
		// an hour back - parking the run behind the reclaim rung would never clear.
		if (active.hoursExhausted) {
			return { blocked: true, hasSpareContainer, hoursExhausted: true };
		}
		// A container genuinely free to take the run needs no new memory.
		if (hasSpareContainer) return { blocked: false, hasSpareContainer };
		// Memory only. A start in flight for this project has not reached the DB, and
		// a second dispatch behind it is charged through `pendingGb` below rather
		// than being made to wait on a row that does not exist yet.
		if (projectId && this.pendingContainerStarts.has(projectId)) {
			return { blocked: false, hasSpareContainer };
		}
		// A lazy start already in flight has not reached the DB yet, so its memory
		// has to be added here or two dispatches would both see room for the same
		// GB. Charged at the starting project's own cap, not a flat figure - that
		// is the whole reason the gate moved from a count to a budget.
		//
		// One query for all of them, not one per project: this runs on the dispatch
		// path, and a gate whose cost grows with the number of starts it is gating
		// is the wrong shape however small the number happens to be today.
		const pendingIds = [...this.pendingContainerStarts.keys()].filter(
			(id) => !projectsWithSpareContainer.has(id),
		);
		const pendingGb = await sumProjectContainerMemoryGb(this.deps.db, pendingIds);
		const requestGb = projectId
			? await projectContainerMemoryGb(this.deps.db, projectId)
			: await getDefaultRamCapPerContainerGb(this.deps.db);
		// Idle containers held by *other* projects are headroom, because the acquire
		// path can retire them to make room. Leaving them out here is what stopped a
		// starved run ever reaching that path: the dispatch was skipped as
		// `InstanceAtCapacity` and the reclaim rung never ran. The same figure is
		// added in `isContainerCapacityBlockedInDb`, which is this check's stateless
		// twin and must not drift from it.
		const headroomGb = budgetGb + reclaimableForOthers(active, projectId);
		return { blocked: usedMemoryGb + pendingGb + requestGb > headroomGb, hasSpareContainer };
	}

	private acquirePendingContainerStart(projectId: string): void {
		this.pendingContainerStarts.set(
			projectId,
			(this.pendingContainerStarts.get(projectId) ?? 0) + 1,
		);
	}

	private releasePendingContainerStart(projectId: string): void {
		const next = (this.pendingContainerStarts.get(projectId) ?? 0) - 1;
		if (next > 0) this.pendingContainerStarts.set(projectId, next);
		else this.pendingContainerStarts.delete(projectId);
	}

	private acquireProjectRun(projectId: string): void {
		this.activeProjectRuns.set(projectId, (this.activeProjectRuns.get(projectId) ?? 0) + 1);
	}

	private releaseProjectRun(projectId: string): void {
		const next = (this.activeProjectRuns.get(projectId) ?? 0) - 1;
		if (next > 0) this.activeProjectRuns.set(projectId, next);
		else this.activeProjectRuns.delete(projectId);
	}

	/**
	 * Record why a wakeup was not dispatched, and refresh its task for the team
	 * that owns it (not the agent's: the CEO and the Coach wake in HQ).
	 *
	 * A wakeup still held on its credential keeps that reason: the paced release
	 * finds its rows by it, and a "Run now" that met a busy task must not take the
	 * row out of the release it is waiting on.
	 */
	private async markWakeupSkipped(
		wakeupId: string,
		reason: WakeupSkipReason,
		taskId: string | null,
		blockerTaskId: string | null,
	): Promise<void> {
		const { db, wsManager } = this.deps;
		await db.query(
			`UPDATE agent_wakeup_requests
			 SET last_skipped_at = now(),
			     last_skipped_reason = CASE
			       WHEN last_skipped_reason = ANY($4::text[]) AND not_before > now() THEN last_skipped_reason
			       ELSE $2 END,
			     last_skipped_blocker_task_id = $3
			 WHERE id = $1`,
			[wakeupId, reason, blockerTaskId, [...CREDENTIAL_HOLD_REASONS]],
		);
		if (taskId) {
			const refreshed = await db.query<Record<string, unknown> & { team_id: string }>(
				'SELECT * FROM tasks WHERE id = $1',
				[taskId],
			);
			const row = refreshed.rows[0];
			if (row) broadcastRowChange(wsManager, wsRoom.team(row.team_id), 'tasks', 'UPDATE', row);
		}
	}

	/**
	 * The first dispatch suppression that holds this agent off this task, or null.
	 * Each predicate returns false for a wakeup exempt from it: a person's input
	 * answers the soft holds, and only the admin's answers the two hard stops.
	 */
	private async dispatchSuppression(
		memberId: string,
		task: { id: string; identifier: string },
		exemption: SuppressionExemption,
	): Promise<{
		reason: WakeupSkipReason;
		detail: string;
		/** The notice this hold asks the admin with, unless one already stands. */
		notice?: {
			content: { kind: string; text: string } & Record<string, unknown>;
			unlessPostedSince: Date | null;
		};
	} | null> {
		const { db } = this.deps;
		const at = ref(task.identifier, task.id);
		const exempt = exemption.byPerson;
		if (await noWorkCooldownActive(db, memberId, task.id, exempt)) {
			return {
				reason: WakeupSkipReason.NoWorkCooldown,
				detail: `reported no work on ${at} within its heartbeat interval and nothing has changed since`,
			};
		}
		if (await parkedOnAdminAsk(db, memberId, task.id, exempt)) {
			return {
				reason: WakeupSkipReason.ParkedOnAdmin,
				detail: `is waiting on an unanswered ask on ${at} and nobody has replied since`,
			};
		}
		if (await attemptsExhaustedOnTask(db, memberId, task.id, exempt)) {
			return {
				reason: WakeupSkipReason.AttemptsExhausted,
				detail: `has given up on ${at} ${MAX_TASK_ATTEMPT_GIVEUPS} times in the last ${TASK_ATTEMPT_WINDOW_HOURS}h without finishing it`,
			};
		}
		if (await retrospectiveHoldActive(db, memberId, task.id, exempt)) {
			return {
				reason: WakeupSkipReason.RetrospectiveHold,
				detail: `is held on ${at} while a retrospective finding waits on the admin`,
			};
		}
		// The two hard stops weigh one read of the task's spend.
		if (exemption.byAdmin) return null;
		const spend = await loadTaskSpend(db, task.id);
		const handoff = handoffHold(spend);
		if (handoff) {
			return {
				reason: WakeupSkipReason.HandoffRoundsExhausted,
				detail: `is held on ${at} after ${handoff.rounds} agent-to-agent handoffs with no admin reply`,
				notice: { content: handoffLimitNotice(handoff), unlessPostedSince: handoff.noticeSince },
			};
		}
		const usage = tokenCeilingHold(spend);
		if (usage) {
			return {
				reason: WakeupSkipReason.TaskTokenCeiling,
				detail: `is held on ${at} after ${usage.tokens} tokens since the admin last replied (ceiling ${TASK_TOKEN_CEILING})`,
				notice: { content: taskTokenCeilingNotice(usage), unlessPostedSince: usage.noticeSince },
			};
		}
		const sized = runSizeStopHold(spend);
		if (sized) {
			return {
				reason: WakeupSkipReason.RunSizeStop,
				detail: `is held on ${at} after ${sized.stops} run(s) on it were stopped for size since the admin last replied`,
				notice: { content: runSizeStopNotice(sized), unlessPostedSince: sized.noticeSince },
			};
		}
		return null;
	}

	private async resolveProjectForTask(
		taskId: string,
	): Promise<{ id: string; slug: string } | null> {
		const { db } = this.deps;
		const r = await db.query<{ project_id: string; slug: string }>(
			`SELECT t.project_id, p.slug
			 FROM tasks t
			 JOIN projects p ON p.id = t.project_id
			 WHERE t.id = $1`,
			[taskId],
		);
		const row = r.rows[0];
		return row ? { id: row.project_id, slug: row.slug } : null;
	}

	/** Return a claimed wakeup to the queue so a later dispatch can retry it. */
	private async requeueWakeup(wakeupId: string | undefined): Promise<void> {
		if (!wakeupId) return;
		await this.deps.db.query(
			'UPDATE agent_wakeup_requests SET status = $1::wakeup_status, claimed_at = NULL WHERE id = $2',
			[WakeupStatus.Queued, wakeupId],
		);
	}

	/**
	 * True when this agent already has an in-flight run in the project. Dispatch
	 * serialises per agent+project (the launchTask key), so a second run for the
	 * same pair would be dropped — callers re-queue instead. The in-memory guard
	 * leads the DB during the window between launch and the run row landing; the
	 * `heartbeat_runs` query is authoritative once the row exists.
	 */
	private async isAgentBusyInProject(memberId: string, projectId: string): Promise<boolean> {
		if (this.hasRunningTaskWithPrefix(`${memberId}:${projectId}`)) return true;
		const active = await this.deps.db.query(
			`SELECT 1 FROM heartbeat_runs hr
			 WHERE hr.member_id = $1
			   AND ${runInProjectSql('$2')}
			   AND hr.status IN ($3::heartbeat_run_status, $4::heartbeat_run_status)
			 LIMIT 1`,
			[memberId, projectId, HeartbeatRunStatus.Queued, HeartbeatRunStatus.Running],
		);
		return active.rows.length > 0;
	}

	/**
	 * Put back wakeups that were parked on a precondition which has since been
	 * met.
	 *
	 * `deferred` is terminal unless something flips it, and the only thing that
	 * flips `awaiting_repo_setup` is `finalizePendingRepoSetup`, reached solely
	 * from a repo setup that reaches `finishReady`. It misses three ways: it
	 * returns early when no approval is pending, it selects on
	 * `payload->>'project_id'`, and it then skips any row without a `task_id`.
	 * Any miss parks the wakeup for good - and with the queue empty the only
	 * remaining driver is the heartbeat sweep, floored at an hour and commonly
	 * configured far longer, so an instance with assigned, unblocked, in-progress
	 * work sat idle for half a day with nothing saying why.
	 *
	 * The project is resolved through the wakeup's **task**, not through
	 * `payload->>'project_id'`, precisely because that key is one of the things
	 * the one-shot path misses. `reason = 'blocked'` is left alone: it has its own
	 * release in `wakeIfReady`, and two writers for one row is a race.
	 *
	 * This is a backstop, not the fast path - `finalizePendingRepoSetup` still
	 * resumes work the moment setup completes.
	 */
	private async releaseSatisfiedDeferrals(): Promise<void> {
		const { db } = this.deps;
		// `created_at = now()`: the released row stands for the precondition being
		// met, not the original enqueue - measured from its original time, the
		// already-served staleness check retires it against any run that happened
		// while it was still parked (same rationale as `wakeIfReady`'s release).
		const released = await db.query<{ id: string; slug: string }>(
			`UPDATE agent_wakeup_requests w
			    SET status = $1::wakeup_status, claimed_at = NULL, created_at = now()
			   FROM tasks t
			   JOIN projects p ON p.id = t.project_id
			  WHERE w.id IN (
			          SELECT w2.id FROM agent_wakeup_requests w2
			           WHERE w2.status = $2::wakeup_status
			             AND w2.payload->>'reason' = 'awaiting_repo_setup'
			           ORDER BY w2.created_at ASC
			           LIMIT ${DEFERRAL_RELEASE_LIMIT})
			    AND t.id = (w.payload->>'task_id')::uuid
			    AND p.designated_repo_id IS NOT NULL
			  RETURNING w.id, p.slug`,
			[WakeupStatus.Queued, WakeupStatus.Deferred],
		);
		if (released.rows.length === 0) return;
		// Warned rather than logged at debug: reaching here means work was stranded
		// until this ran, and a silent release leaves the next occurrence as
		// unexplained as the first. Zero output on a healthy instance.
		const projects = [...new Set(released.rows.map((r) => r.slug))].join(', ');
		log.warn(
			`Requeued ${released.rows.length} wakeup(s) left deferred on repo setup that has since completed (${projects})`,
		);
	}

	private async processWakeups(): Promise<void> {
		const { db } = this.deps;
		await this.releaseSatisfiedDeferrals();
		const coalescingCutoff = new Date(
			Date.now() - runtimeConfig().jobs.wakeupCoalescingMs,
		).toISOString();

		const wakeups = await db.query<{
			id: string;
			member_id: string;
			team_id: string;
			source: string;
			payload: Record<string, unknown>;
			created_at: string;
		}>(
			// The provider-refusal hold is a residual filter on an already-bounded scan,
			// so it needs no index of its own. It has no exempt sources - a mention
			// cannot change the provider's clock - and `dispatchWakeupNow` selects by id
			// without it, which is the operator's override.
			`SELECT id, member_id, team_id, source, payload, created_at
			 FROM agent_wakeup_requests
			 WHERE status = $2::wakeup_status
			   AND created_at < $1
			   AND ${WAKEUP_HOLD_ELAPSED_SQL}
			 ORDER BY created_at ASC
			 LIMIT 10`,
			[coalescingCutoff, WakeupStatus.Queued],
		);

		if (wakeups.rows.length > 0) {
			log.debug(`Processing ${wakeups.rows.length} queued wakeup(s)`);
		}

		for (const wakeup of wakeups.rows) {
			const wakeupTaskId =
				typeof wakeup.payload?.task_id === 'string' ? wakeup.payload.task_id : null;
			if (wakeupTaskId) {
				if (await this.isTaskBusy(wakeup.payload)) {
					log.debug(`Skipping wakeup ${wakeup.id} — target task already has an active run`);
					await this.markWakeupSkipped(
						wakeup.id,
						WakeupSkipReason.TaskBusy,
						wakeupTaskId,
						wakeupTaskId,
					);
					continue;
				}
				const project = await this.resolveProjectForTask(wakeupTaskId);
				if ((await this.isContainerCapacityBlocked(project?.id ?? null)).blocked) {
					log.debug(`Skipping wakeup ${wakeup.id} — instance is at its active-container limit`);
					await this.markWakeupSkipped(
						wakeup.id,
						WakeupSkipReason.InstanceAtCapacity,
						wakeupTaskId,
						null,
					);
					continue;
				}
				if (project && (await this.isAgentBusyInProject(wakeup.member_id, project.id))) {
					log.debug(
						`Skipping wakeup ${wakeup.id} — agent ${wakeup.member_id} already running in project ${ref(project.slug, project.id)}`,
					);
					await this.markWakeupSkipped(
						wakeup.id,
						WakeupSkipReason.AgentRunning,
						wakeupTaskId,
						null,
					);
					continue;
				}
			} else if (this.isMemberRunning(wakeup.member_id)) {
				// Task-less wakeup (e.g. queued heartbeat) — picks a task inside
				// activateAgent, so we can't pre-check a task lock or a project's
				// container here (activateAgent re-checks the container cap once the
				// task is chosen). Fall back to per-agent dedup to avoid stacking
				// idle pings.
				log.debug(`Skipping wakeup ${wakeup.id} — agent ${wakeup.member_id} already running`);
				await this.markWakeupSkipped(wakeup.id, WakeupSkipReason.AgentRunning, null, null);
				continue;
			}

			// A still-queued `assignment` wakeup whose task was already worked by a
			// completed run is stale: that run read the task at boot and served the
			// assignment. `absorbQueuedTaskWakeups` only retires such siblings that
			// were queued at run *start*; this catches the ones that become claimable
			// later (blocker-deferred flips, busy-skip survivors) so they don't fire a
			// redundant back-to-back run. Genuine re-assignments and triggers created
			// after the run keep firing — their created_at is newer than its started_at.
			if (
				wakeupTaskId &&
				wakeup.source === WakeupSource.Assignment &&
				(await assignmentWakeupAlreadyServed(db, wakeup.member_id, wakeupTaskId, wakeup.created_at))
			) {
				await db.query(
					'UPDATE agent_wakeup_requests SET status = $1::wakeup_status WHERE id = $2',
					[WakeupStatus.Coalesced, wakeup.id],
				);
				log.debug(
					`Retiring stale assignment wakeup ${wakeup.id} — task ${wakeupTaskId} already served by a completed run`,
				);
				const refreshed = await db.query<Record<string, unknown>>(
					'SELECT * FROM tasks WHERE id = $1',
					[wakeupTaskId],
				);
				if (refreshed.rows[0]) {
					broadcastRowChange(
						this.deps.wsManager,
						wsRoom.team(wakeup.team_id),
						'tasks',
						'UPDATE',
						refreshed.rows[0],
					);
				}
				continue;
			}

			const targetTaskId =
				typeof wakeup.payload?.task_id === 'string' ? wakeup.payload.task_id : null;
			if (await shouldDeferWakeupForBlockers(db, wakeup.source, targetTaskId)) {
				await db.query(
					`UPDATE agent_wakeup_requests
					 SET status = $1::wakeup_status, payload = payload || $2::jsonb
					 WHERE id = $3`,
					[WakeupStatus.Deferred, JSON.stringify({ reason: 'blocked' }), wakeup.id],
				);
				log.debug(`Deferred wakeup ${wakeup.id} — task ${targetTaskId} has open blockers`);
				continue;
			}

			await db.query(
				`UPDATE agent_wakeup_requests
				 SET status = $1::wakeup_status,
				     claimed_at = now(),
				     last_skipped_at = NULL,
				     last_skipped_reason = NULL,
				     last_skipped_blocker_task_id = NULL,
				     not_before = NULL,
				     held_config_id = NULL
				 WHERE id = $2`,
				[WakeupStatus.Claimed, wakeup.id],
			);
			if (wakeupTaskId) {
				const refreshed = await db.query<Record<string, unknown>>(
					'SELECT * FROM tasks WHERE id = $1',
					[wakeupTaskId],
				);
				if (refreshed.rows[0]) {
					broadcastRowChange(
						this.deps.wsManager,
						wsRoom.team(wakeup.team_id),
						'tasks',
						'UPDATE',
						refreshed.rows[0],
					);
				}
			}

			try {
				await this.activateAgent(
					wakeup.member_id,
					wakeup.team_id,
					wakeup.id,
					wakeup.payload,
					wakeup.source,
				);
			} catch (error) {
				log.error(`activateAgent threw for wakeup ${wakeup.id}:`, error);
				await db
					.query('UPDATE agent_wakeup_requests SET status = $1::wakeup_status WHERE id = $2', [
						WakeupStatus.Failed,
						wakeup.id,
					])
					.catch(() => {});
			}
		}
	}

	private async processScheduledHeartbeats(): Promise<void> {
		const { db } = this.deps;

		const dueAgents = await db.query<{
			id: string;
			team_id: string;
			heartbeat_interval_min: number;
		}>(
			`SELECT ma.id, m.team_id, ma.heartbeat_interval_min
			 FROM member_agents ma
			 JOIN members m ON m.id = ma.id
			 WHERE ma.admin_status = $1
			   AND ma.runtime_status <> ALL($2::agent_runtime_status[])
			   AND (ma.last_heartbeat_at IS NULL
			        OR ma.last_heartbeat_at + (GREATEST(ma.heartbeat_interval_min, $3::int) || ' minutes')::interval < now())
			   AND NOT EXISTS (
			        SELECT 1 FROM heartbeat_runs hr
			        WHERE hr.member_id = ma.id
			          AND hr.finished_at IS NOT NULL
			          AND hr.finished_at > now() - ($4::int || ' seconds')::interval
			   )
			   -- An agent whose queued wakeup is waiting out a hold is left to the
			   -- release that owns it. Selecting it here would coalesce onto the held
			   -- row on every tick, writing a version that changes nothing.
			   AND NOT EXISTS (
			        SELECT 1 FROM agent_wakeup_requests w
			        WHERE w.member_id = ma.id
			          AND w.status = $5::wakeup_status
			          AND w.not_before > now()
			   )
			 -- Longest-waiting first, so a slow agent cannot be crowded out of the
			 -- window by whatever order the planner returns.
			 ORDER BY ma.last_heartbeat_at NULLS FIRST
			 LIMIT 5`,
			[
				AgentAdminStatus.Enabled,
				BUDGET_PAUSE_STATUSES_PG,
				heartbeatIntervalFloorMin(),
				runtimeConfig().jobs.heartbeatCooldownSec,
				WakeupStatus.Queued,
			],
		);

		if (dueAgents.rows.length > 0) {
			log.debug(`${dueAgents.rows.length} agent(s) due for heartbeat`);
		}

		for (const agent of dueAgents.rows) {
			if (this.isMemberRunning(agent.id)) {
				continue;
			}
			const payload = { reason: 'scheduled_heartbeat' };
			const wakeupId = await createWakeup(
				this.deps.db,
				agent.id,
				agent.team_id,
				WakeupSource.Heartbeat,
				payload,
			);
			// The heartbeat may have coalesced onto a queued wakeup that is waiting out
			// a provider usage hold; that one is released on its own schedule, so it
			// is left alone here rather than claimed ahead of its slot.
			const claimed = await this.deps.db.query(
				`UPDATE agent_wakeup_requests
				    SET status = $1::wakeup_status, claimed_at = now(), not_before = NULL,
				        held_config_id = NULL
				  WHERE id = $2 AND status = $3::wakeup_status
				    AND (not_before IS NULL OR not_before <= now())
				  RETURNING id`,
				[WakeupStatus.Claimed, wakeupId, WakeupStatus.Queued],
			);
			if (claimed.rows.length === 0) {
				// The wakeup this heartbeat merged into is held. Advance the clock so the
				// sweep leaves this agent alone until its next interval rather than
				// re-merging every tick and filling the window.
				await this.deps.db.query(
					'UPDATE member_agents SET last_heartbeat_at = now() WHERE id = $1',
					[agent.id],
				);
				continue;
			}
			await this.activateAgent(agent.id, agent.team_id, wakeupId, payload, WakeupSource.Heartbeat);
		}
	}

	/**
	 * Lift (or restamp) a reactive budget pause once the agent's spend changes.
	 *
	 * Spend is summed on demand over rolling UTC windows (daily/weekly/monthly),
	 * so when a window rolls over the agent's effective spend drops with no event
	 * to react to. The budget gate (`activateAgent`) only fires on a wakeup, and
	 * `processScheduledHeartbeats` deliberately skips paused agents — so without
	 * this sweep an autonomous (heartbeat-only) agent that trips a daily/weekly
	 * cap would stay paused indefinitely, never re-evaluated after the window
	 * resets. Only the budget-pause states are candidates (a human `paused` and
	 * in-flight runs are left alone); `reconcileBudgetPause` re-checks each and
	 * resumes it to `idle`, or restamps the scope if a different window now binds.
	 * The gate stays the authority: it re-pauses on the next run if breached again.
	 */
	private async processBudgetResumes(): Promise<void> {
		const { db } = this.deps;
		// The agent's own project (1:1 team↔project) feeds the project-window half
		// of the check; instance agents (HQ, only an internal project) resolve to
		// NULL and are checked on their agent windows alone — matching the gate,
		// which checks agent windows always and a project's only when one is resolved.
		const paused = await db.query<{ id: string; team_id: string; project_id: string | null }>(
			`SELECT ma.id, m.team_id, p.id AS project_id
			 FROM member_agents ma
			 JOIN members m ON m.id = ma.id
			 LEFT JOIN projects p ON p.team_id = m.team_id AND p.is_internal = false
			 WHERE ma.runtime_status = ANY($1::agent_runtime_status[])`,
			[BUDGET_PAUSE_STATUSES_PG],
		);

		for (const agent of paused.rows) {
			await reconcileBudgetPause(
				db,
				agent.id,
				agent.team_id,
				agent.project_id,
				this.deps.wsManager,
			);
		}
	}

	private async activateAgent(
		memberId: string,
		teamId: string,
		wakeupId: string,
		wakeupPayload: Record<string, unknown>,
		wakeupSource: string,
	): Promise<ActivationOutcome> {
		const { db, docker, masterKeyManager, serverPort } = this.deps;

		const agent = await db.query<{
			id: string;
			title: string;
			slug: string;
			admin_status: string;
			heartbeat_interval_min: number;
			run_timeout_min: number;
			default_effort: string;
			touches_code: boolean;
			model_override_provider: AiProvider | null;
			model_override_model: string | null;
		}>(
			`SELECT id, title, slug, admin_status,
			        heartbeat_interval_min, run_timeout_min, default_effort, touches_code,
			        model_override_provider, model_override_model
			 FROM member_agents WHERE id = $1`,
			[memberId],
		);

		if (agent.rows.length === 0 || agent.rows[0].admin_status !== AgentAdminStatus.Enabled) {
			log.debug(`Agent ${memberId} not found or disabled — skipping`);
			if (wakeupId) {
				await db.query(
					'UPDATE agent_wakeup_requests SET status = $1::wakeup_status WHERE id = $2',
					[WakeupStatus.Skipped, wakeupId],
				);
			}
			return;
		}

		// Instance-level agents (CEO, Coach) own tasks across every project-team, so
		// their task selection spans all teams; the run itself is scoped to the
		// chosen task's project (see the run-team split in agent-runner).
		const isInstanceAgent = (INSTANCE_AGENT_SLUGS as readonly string[]).includes(
			agent.rows[0].slug,
		);

		type TaskRow = {
			id: string;
			identifier: string;
			title: string;
			description: string;
			status: string;
			priority: string;
			project_id: string;
			team_id: string;
			rules: string | null;
			progress_summary: string | null;
			assignee_id: string | null;
			runtime_type: AgentRuntime | null;
			parent_task_id: string | null;
			created_by_run_id: string | null;
		};

		let task: TaskRow | undefined;
		// The tasks a heartbeat may run, in the order it prefers them.
		let candidates: TaskRow[] = [];
		// What the run is told it was woken for. The selected task and the payload
		// describing it travel together, so a task found by a sweep produces the same
		// run as the wakeup that should have delivered it.
		let runPayload = wakeupPayload;

		// Wakeups with an explicit task_id (mentions, comments, coach triggers) target
		// that specific task — even if the agent isn't the assignee.
		const payloadTaskId =
			typeof wakeupPayload?.task_id === 'string' ? wakeupPayload.task_id : undefined;
		if (payloadTaskId) {
			// Joined to the project so an archived one is filtered here rather than
			// discovered further down: an archived project has no container and may
			// not be given one, so a wakeup naming a task inside it can only fail.
			const payloadTask = await db.query<TaskRow>(
				`SELECT i.id, i.identifier, i.title, i.description, i.status, i.priority, i.project_id, i.team_id, i.rules, i.progress_summary, i.assignee_id, i.runtime_type, i.parent_task_id, i.created_by_run_id
				 FROM tasks i
				 JOIN projects ap ON ap.id = i.project_id AND ap.archived_at IS NULL
				 WHERE i.id = $1${isInstanceAgent ? '' : ' AND i.team_id = $2'}`,
				isInstanceAgent ? [payloadTaskId] : [payloadTaskId, teamId],
			);
			if (payloadTask.rows.length === 0) {
				log.debug(
					`Payload task ${payloadTaskId} not found, or its project is archived, for agent ${ref(agent.rows[0].slug, memberId)}`,
				);
				if (wakeupId) {
					await db.query(
						`UPDATE agent_wakeup_requests SET status = $1::wakeup_status, completed_at = now() WHERE id = $2`,
						[WakeupStatus.Completed, wakeupId],
					);
				}
				return;
			}
			task = payloadTask.rows[0];
		} else {
			// Two roles have periodic work that carries no task, and each checks for it
			// before falling through to ordinary task selection: the Captain assesses
			// progress against due goals, and the Coach looks across a project for work
			// that is not converging. Keyed by slug rather than chained as `if`s so a
			// third such role is one row, and so neither can silently shadow the other.
			const taskLessRow: TaskLessAgentRow = {
				id: memberId,
				title: agent.rows[0].title,
				slug: agent.rows[0].slug,
				default_effort: agent.rows[0].default_effort,
				model_override_provider: agent.rows[0].model_override_provider,
				model_override_model: agent.rows[0].model_override_model,
				run_timeout_min: agent.rows[0].run_timeout_min,
			};
			const taskLessDispatch: Record<string, () => Promise<TaskLessDispatchResult>> = {
				[CAPTAIN_AGENT_SLUG]: () =>
					this.tryDispatchProgressUpdate(memberId, teamId, taskLessRow, wakeupId, wakeupPayload),
				[COACH_AGENT_SLUG]: () =>
					this.tryDispatchRetrospective(
						memberId,
						taskLessRow,
						wakeupId,
						wakeupPayload,
						wakeupPayload?.project_id as string | undefined,
					),
			};
			const dispatchTaskLess = taskLessDispatch[agent.rows[0].slug];
			if (dispatchTaskLess) {
				const result = await dispatchTaskLess();
				// Yield this activation when a progress-update run launched, or when a concurrent
				// one already holds the key (the wakeup was requeued to retry). Any other reason
				// (no due goals, over budget, …) falls through to normal task selection.
				if (result.dispatched || result.reason === 'launch_conflict') return;

				// A manually-queued progress-update wakeup ("Run now" while the Captain was
				// busy) must NEVER fall through to task selection — the user asked for a
				// progress assessment, not for the Captain to start unrelated task work.
				// Handle every non-launched outcome here and always return. (The wakeup was
				// already claimed by the dispatcher, so the transient branch must re-queue it,
				// not just stamp a skip reason — otherwise it would stick in `claimed`.)
				if (wakeupPayload?.trigger === 'progress_update_now' && wakeupId) {
					if (
						result.reason === 'agent_busy' ||
						result.reason === 'instance_at_capacity' ||
						result.reason === 'hours_exhausted'
					) {
						// Still transient — re-queue so a later cron tick retries once the
						// Captain frees / capacity clears. Hours belong here too: the
						// allowance returns when the calendar month turns, which is later
						// than a container freeing but no less certain.
						const skipReason =
							result.reason === 'instance_at_capacity'
								? WakeupSkipReason.InstanceAtCapacity
								: result.reason === 'hours_exhausted'
									? WakeupSkipReason.HoursExhausted
									: WakeupSkipReason.AgentRunning;
						await db.query(
							`UPDATE agent_wakeup_requests
							 SET status = $1::wakeup_status, claimed_at = NULL,
							     last_skipped_at = now(), last_skipped_reason = $2
							 WHERE id = $3`,
							[WakeupStatus.Queued, skipReason, wakeupId],
						);
					} else {
						// Terminal by dispatch time (goals no longer due, or over budget): the
						// queued run is a no-op. Complete it so it doesn't spin forever.
						await db.query(
							`UPDATE agent_wakeup_requests SET status = $1::wakeup_status, completed_at = now() WHERE id = $2`,
							[WakeupStatus.Completed, wakeupId],
						);
					}
					return;
				}
			}

			// The Coach's own sweep, run before ordinary selection because ordinary
			// selection cannot see what it looks for.
			if (agent.rows[0].slug === COACH_AGENT_SLUG) {
				const missed = await this.selectMissedReviewTask<TaskRow>(memberId);
				if (missed) {
					task = missed;
					// The run is made indistinguishable from the one the lost wakeup would
					// have produced, by carrying the same trigger. Without it the Coach
					// gets an ordinary task prompt and treats a finished task as work to
					// do rather than work to review.
					runPayload = { ...wakeupPayload, task_id: task.id, trigger: COACH_REVIEW_TRIGGER };
				}
			}

			// Instance agents (CEO/Coach) select across every team; everyone else is
			// scoped to their own team. Build the params positionally so the team
			// filter is only present when its placeholder is.
			const params: unknown[] = [memberId];
			let teamClause = '';
			if (!isInstanceAgent) {
				params.push(teamId);
				teamClause = ` AND i.team_id = $${params.length}`;
			}
			const termStart = params.length + 1;
			params.push(...TERMINAL_TASK_STATUSES);
			const termList = TERMINAL_TASK_STATUSES.map((_, i) => `$${termStart + i}`).join(', ');
			const prStart = params.length + 1;
			params.push(TaskPriority.Urgent, TaskPriority.High, TaskPriority.Medium, TaskPriority.Low);
			const tasks = task
				? { rows: [task] }
				: await db.query<TaskRow>(
						`SELECT i.id, i.identifier, i.title, i.description, i.status, i.priority, i.project_id, i.team_id, i.rules, i.progress_summary, i.assignee_id, i.runtime_type, i.parent_task_id, i.created_by_run_id
				 FROM tasks i
				 -- An archived project's tasks are not actionable: it has no container
				 -- and may not be given one. Filtered in the selection rather than
				 -- rejected after it, so the agent falls into the ordinary "nothing to
				 -- do" branch below instead of failing a wakeup every heartbeat.
				 JOIN projects ap ON ap.id = i.project_id AND ap.archived_at IS NULL
				 WHERE i.assignee_id = $1${teamClause}
				   AND i.status NOT IN (${termList})
				   AND NOT EXISTS (
				     SELECT 1 FROM task_dependencies d
				     JOIN tasks b ON b.id = d.blocked_by_task_id
				     WHERE d.task_id = i.id
				       AND b.status NOT IN (${termList})
				   )
				 ORDER BY
				   CASE i.priority WHEN $${prStart} THEN 0 WHEN $${prStart + 1} THEN 1 WHEN $${prStart + 2} THEN 2 WHEN $${prStart + 3} THEN 3 END,
				   i.created_at ASC
				 LIMIT ${HEARTBEAT_TASK_CANDIDATES}`,
						params,
					);
			if (tasks.rows.length === 0) {
				log.debug(`No actionable tasks for agent ${ref(agent.rows[0].slug, memberId)}`);
				// The agent woke (heartbeat / task-less nudge) and found nothing to do.
				// Stamp the check so the scheduler throttles the next heartbeat to a
				// full interval out instead of re-selecting this agent every cron tick
				// (`last_heartbeat_at IS NULL` is perpetually "due"), which would also
				// leave the UI countdown stuck on "due now" and churn throwaway wakeup
				// rows. A real run advances this via setAgentIdleIfNoActiveRuns; a no-op
				// scan has no run to hang it on, so we advance it here.
				await db.query('UPDATE member_agents SET last_heartbeat_at = now() WHERE id = $1', [
					memberId,
				]);
				if (wakeupId) {
					await db.query(
						`UPDATE agent_wakeup_requests SET status = $1::wakeup_status, completed_at = now() WHERE id = $2`,
						[WakeupStatus.Completed, wakeupId],
					);
				}
				return;
			}
			candidates = tasks.rows;
		}
		if (task) candidates = [task];

		// Dispatch suppressions. Placed here, after task resolution, because it is the
		// one point every wakeup source passes through holding a concrete task - both
		// the payload-targeted wakeups and the ones that select a task above. A gate
		// per source would have to be re-added to each new source; this cannot be
		// missed.
		//
		// The no-work backoff expires at the agent's own cadence; the others lift when
		// a person answers or acts. Each is skipped rather than re-queued: there is
		// nothing to retry, and `dispatchSuppressionExempt` lets a person's new input
		// and an operator's override dispatch immediately. A selected task that is
		// held gives way to the agent's next one, so one held task does not stall the
		// agent's heartbeat on everything else it owns.
		//
		// The Coach's review of a finished task skips them all: it reads the task and
		// writes lessons, and a held task is exactly the one worth reviewing.
		const coachReview =
			agent.rows[0].slug === COACH_AGENT_SLUG && runPayload?.trigger === COACH_REVIEW_TRIGGER;
		let suppression: Awaited<ReturnType<JobManager['dispatchSuppression']>> = null;
		task = undefined;
		for (const candidate of candidates) {
			const exemption = coachReview
				? FULL_EXEMPTION
				: await dispatchSuppressionExempt(
						db,
						memberId,
						teamId,
						candidate.id,
						wakeupSource,
						wakeupPayload,
						wakeupId,
					);
			const held = await this.dispatchSuppression(memberId, candidate, exemption);
			if (!held) {
				task = candidate;
				break;
			}
			suppression ??= held;
			if (held.notice) {
				// On the task's own team: the CEO and the Coach wake in HQ, but the
				// admin who must reply is the one the task belongs to.
				await postAdminNotice({
					db,
					teamId: candidate.team_id,
					taskId: candidate.id,
					content: held.notice.content,
					unlessPostedSince: held.notice.unlessPostedSince,
					wsManager: this.deps.wsManager,
				}).catch((e) =>
					log.error(
						`Failed to post the hold notice on ${ref(candidate.identifier, candidate.id)}:`,
						e,
					),
				);
			}
		}
		if (!task && suppression) {
			const heldTask = candidates[0];
			// Warned, not debugged, for every source but the two the system raises on a
			// clock. A discarded `heartbeat` or `timer` wakeup is the backoff doing its
			// job and would drown the log; a discarded wakeup from anything else means
			// something asked for this agent and got nothing, with the row flipped to
			// `completed` below and gone from the queued list - which is exactly how an
			// approved hire came to sit with nobody acting on it and no line saying so.
			// A hold that waits on a person is never quiet, whatever woke it.
			const quiet =
				!HOLDS_WAITING_ON_A_PERSON.has(suppression.reason) &&
				(wakeupSource === WakeupSource.Heartbeat || wakeupSource === WakeupSource.Timer);
			const line = `Agent ${ref(agent.rows[0].slug, memberId)} ${suppression.detail} — skipping ${wakeupSource} wakeup (${suppression.reason})`;
			if (quiet) log.debug(line);
			else log.warn(line);
			await this.markWakeupSkipped(wakeupId, suppression.reason, heldTask.id, null);
			// Stamp the check for the same reason the "no actionable tasks" branch
			// above does: a pass that concluded there is nothing to do must advance the
			// clock, or the scheduler re-selects this agent every cron tick. Without it
			// an agent parked on an unanswered ask never advances and spins at tick
			// rate for as long as the ask goes unanswered.
			await db.query('UPDATE member_agents SET last_heartbeat_at = now() WHERE id = $1', [
				memberId,
			]);
			// Completed, not left claimed: the wakeup was considered and answered -
			// there is nothing to do - which is the same outcome as the "no actionable
			// tasks" branch above, and it must not sit in `claimed` forever. Not
			// re-queued either: retrying would re-ask a question already answered, and
			// the next container start or scheduled heartbeat raises a fresh wakeup
			// once the window has passed (or, when parked, once someone replies).
			if (wakeupId) {
				await db.query(
					`UPDATE agent_wakeup_requests SET status = $1::wakeup_status, completed_at = now() WHERE id = $2`,
					[WakeupStatus.Completed, wakeupId],
				);
			}
			return { held: suppression.reason };
		}
		if (!task) return;

		// Per-task serialisation plus the per-project concurrency ceiling: only one
		// agent runs on a given task at a time, and no more than the project's
		// configured limit of agents run concurrently in its shared container. Most
		// blocked wakeups are filtered earlier by processWakeups; this guard catches
		// heartbeat-style wakeups (no payload.task_id) where the chosen task is
		// determined here, plus any race where the task became busy or the project
		// reached capacity between the dispatcher check and now.
		if (await this.isTaskBusy({ task_id: task.id })) {
			log.debug(
				`Task ${ref(task.identifier, task.id)} already has an active run — re-queuing wakeup for ${ref(agent.rows[0].slug, memberId)}`,
			);
			await this.requeueWakeup(wakeupId);
			return;
		}
		const capacity = await this.isContainerCapacityBlocked(task.project_id);
		if (capacity.blocked) {
			log.debug(
				`Instance is at its active-container limit — re-queuing wakeup for ${ref(agent.rows[0].slug, memberId)}`,
			);
			await this.requeueWakeup(wakeupId);
			return;
		}
		// A given agent runs at most one task at a time within a project: dispatch
		// serialises on the agent+project pair and a second concurrent run would be
		// dropped. Re-queue before any lock or status side-effects so the wakeup
		// fires once the in-flight run frees the slot.
		if (await this.isAgentBusyInProject(memberId, task.project_id)) {
			log.debug(
				`Agent ${ref(agent.rows[0].slug, memberId)} already running in project ${task.project_id} — re-queuing wakeup`,
			);
			await this.requeueWakeup(wakeupId);
			return;
		}

		const project = await db.query<{
			id: string;
			slug: string;
			team_id: string;
			team_slug: string;
			container_id: string;
			container_status: string;
			designated_repo_id: string | null;
			is_internal: boolean;
		}>(
			`SELECT p.id, p.slug, p.team_id, c.slug AS team_slug,
			        p.container_id, p.container_status, p.designated_repo_id, p.is_internal
			 FROM projects p
			 JOIN teams c ON c.id = p.team_id
			 WHERE p.id = $1`,
			[task.project_id],
		);

		if (project.rows.length === 0) {
			log.debug(`Project ${task.project_id} not found — wakeup failed`);
			if (wakeupId) {
				await db.query(
					'UPDATE agent_wakeup_requests SET status = $1::wakeup_status WHERE id = $2',
					[WakeupStatus.Failed, wakeupId],
				);
			}
			return;
		}

		const projectRow = project.rows[0];
		// Realign the working team to the chosen task's project. For an instance
		// agent this is the project-team it is acting on, not its HQ home team.
		teamId = projectRow.team_id;

		// Budget gate: skip the run (no heartbeat_runs row, no container/repo work)
		// and pause the agent when it or its project is over any daily/weekly/monthly
		// window. The wakeup is recorded as skipped rather than re-queued so it does
		// not spin. Placed after project resolution so broadcasts hit the project team.
		const budgetBlock = await checkOverBudget(db, memberId, projectRow.id);
		if (budgetBlock) {
			log.debug(
				`Agent ${ref(agent.rows[0].slug, memberId)} over ${budgetBlock.scope} ${budgetBlock.period} budget — pausing and skipping wakeup`,
			);
			await pauseAgentForBudget(db, memberId, teamId, budgetBlock, this.deps.wsManager, {
				taskId: task.id,
				projectId: projectRow.id,
			});
			await this.markWakeupSkipped(wakeupId, WakeupSkipReason.OverBudget, task.id, null);
			return { held: WakeupSkipReason.OverBudget };
		}

		const agentSlug = agent.rows[0].slug;
		const isConversationalWakeup =
			wakeupSource === WakeupSource.Mention ||
			wakeupSource === WakeupSource.Comment ||
			wakeupSource === WakeupSource.Reply;
		if (!isConversationalWakeup && !projectRow.designated_repo_id && agent.rows[0].touches_code) {
			try {
				const ensured = await ensureRepoSetupAction(db, {
					teamId,
					projectId: projectRow.id,
					taskId: task.id,
				});
				if (ensured.commentRow) {
					broadcastRowChange(
						this.deps.wsManager,
						wsRoom.team(teamId),
						'task_comments',
						'INSERT',
						ensured.commentRow,
					);
				}
				if (ensured.approvalRow) {
					broadcastRowChange(
						this.deps.wsManager,
						wsRoom.team(teamId),
						'approvals',
						'INSERT',
						ensured.approvalRow,
					);
				}
			} catch (e) {
				log.error(`Failed to ensure repo setup action for agent ${ref(agentSlug, memberId)}:`, e);
			}

			if (wakeupId) {
				await db.query(
					`UPDATE agent_wakeup_requests
					 SET status = $1::wakeup_status,
					     payload = payload || $2::jsonb
					 WHERE id = $3`,
					[
						WakeupStatus.Deferred,
						JSON.stringify({
							reason: 'awaiting_repo_setup',
							project_id: projectRow.id,
							task_id: task.id,
						}),
						wakeupId,
					],
				);
			}
			log.debug(
				`Agent ${ref(agentSlug, memberId)} deferred on task ${ref(task.identifier, task.id)} — project has no designated repo`,
			);
			return;
		}

		// container_id stays NULL until the container reaches running, so a
		// 'creating' status here means another actor's provisioning is in flight
		// (often minutes on a first image build). Re-queue and retry once it's up
		// rather than holding a global run slot for the wait. Every other
		// no-container state (never provisioned, stopped, errored) falls through —
		// the runner starts or provisions the container on demand at run start.
		if (!projectRow.container_id && projectRow.container_status === ContainerStatus.Creating) {
			log.debug(
				`Container for project ${ref(projectRow.slug, task.project_id)} still provisioning — re-queuing wakeup`,
			);
			await this.requeueWakeup(wakeupId);
			return;
		}

		// Execution locks are observational — multiple agents can run concurrently on the
		// same task. The only acquisition guard is per-agent-per-task: if this agent
		// already holds an active lock on this task, coalesce the wakeup.
		const lockResult = await db.query<{ id: string }>(
			`INSERT INTO execution_locks (task_id, member_id, lock_type)
			 SELECT $1, $2, 'read'
			 WHERE NOT EXISTS (
			   SELECT 1 FROM execution_locks
			   WHERE task_id = $1 AND member_id = $2 AND released_at IS NULL
			 )
			 RETURNING id`,
			[task.id, memberId],
		);

		if (lockResult.rows.length === 0) {
			log.debug(
				`Agent ${ref(agent.rows[0].slug, memberId)} already holds a lock on task ${ref(task.identifier, task.id)} — deferring wakeup`,
			);
			if (wakeupId) {
				await db.query(
					'UPDATE agent_wakeup_requests SET status = $1::wakeup_status WHERE id = $2',
					[WakeupStatus.Deferred, wakeupId],
				);
			}
			return;
		}

		await db.query(
			'UPDATE member_agents SET runtime_status = $1::agent_runtime_status WHERE id = $2',
			[AgentRuntimeStatus.Active, memberId],
		);
		broadcastRowChange(this.deps.wsManager, wsRoom.team(teamId), 'member_agents', 'UPDATE', {
			id: memberId,
			runtime_status: AgentRuntimeStatus.Active,
		});

		log.debug(
			`Launching agent ${ref(agentSlug, memberId)} for task ${ref(task.identifier, task.id)}`,
		);

		const deps: RunnerDeps = {
			db,
			docker,
			masterKeyManager,
			serverPort,
			dataDir: this.deps.dataDir,
			wsManager: this.deps.wsManager,
			events: this.deps.events,
			logs: this.deps.logs,
			sshAgentServer: this.deps.sshAgentServer,
			egressProxy: this.deps.egressProxy ?? null,
			egressCAPath: this.deps.egressCAPath ?? null,
			containerLogStreamer: this.deps.containerLogStreamer,
		};
		const timeoutMs = agent.rows[0].run_timeout_min * 60 * 1000;

		const projectId = project.rows[0].id;
		const taskKey = `${memberId}:${projectId}`;
		const lockedTaskId = task.id;
		this.activeTaskRuns.add(lockedTaskId);
		this.acquireProjectRun(projectId);
		// A dispatch with no spare container will create one — hold a pending-start
		// slot so the memory budget counts it during the window before the new
		// member reaches the DB. Released with the dispatch guards when the run
		// settles.
		//
		// Read from the capacity verdict computed above, not from
		// `projects.container_status`. Those answered the same question only while
		// a project had exactly one container: with a pool, a project whose named
		// container reads Running but whose members are all busy still needs a new
		// one, so the old test held no slot for a container it was about to create
		// and two such dispatches could fit themselves into the same headroom.
		const pendingContainerStart = !capacity.hasSpareContainer;
		if (pendingContainerStart) this.acquirePendingContainerStart(projectId);

		const launched = this.launchTask(
			taskKey,
			async (signal) => {
				let registeredRunId: string | undefined;
				try {
					const result = await runAgent(
						deps,
						{
							id: memberId,
							title: agent.rows[0].title,
							slug: agent.rows[0].slug,
							team_id: teamId,
							default_effort: agent.rows[0].default_effort,
							model_override_provider: agent.rows[0].model_override_provider,
							model_override_model: agent.rows[0].model_override_model,
						},
						task,
						project.rows[0],
						runPayload,
						signal,
						(runId) => {
							registeredRunId = runId;
							this.registerLiveRun({
								runId,
								memberId,
								taskId: task.id,
								projectId,
								teamId,
								taskKey,
								containerId: null,
							});
							return (containerId) => this.attachLiveRunContainer(runId, containerId);
						},
						wakeupId,
					);

					if (registeredRunId) this.unregisterLiveRun(registeredRunId);
					await this.onAgentComplete(
						memberId,
						agent.rows[0].slug,
						task.id,
						task.identifier,
						teamId,
						wakeupId,
						runPayload,
						result,
					);
					return result;
				} catch (err) {
					// Background run errors must not become unhandled rejections — they
					// most commonly fire when a test or shutdown closes the DB while a
					// run is still cleaning up. Log and swallow.
					log.error(
						`Background run for agent ${ref(agent.rows[0].slug, memberId)} on task ${ref(task.identifier, task.id)} failed:`,
						err,
					);
					if (registeredRunId) this.unregisterLiveRun(registeredRunId);
					// Settle the row *before* the bookkeeping below, which reads it.
					// `postFailurePing` returns early on a non-terminal status, so a run
					// that threw past its own finalizer used to notify nobody at all.
					if (registeredRunId) await this.finalizeThrownRun(registeredRunId, err);
					// The completion bookkeeping (lock release, idle flip, wakeup
					// resolution) must still run or the agent stays stuck busy with
					// no recovery path. Synthesize a failed result; the failure-ping
					// path reads the run row's real status so this never misreports.
					try {
						await this.onAgentComplete(
							memberId,
							agent.rows[0].slug,
							task.id,
							task.identifier,
							teamId,
							wakeupId,
							runPayload,
							{
								success: false,
								exitCode: -1,
								stderr: err instanceof Error ? err.message : String(err),
								durationMs: 0,
								heartbeatRunId: registeredRunId,
							},
						);
					} catch (completeErr) {
						log.error(
							`Completion bookkeeping after failed run for agent ${ref(agent.rows[0].slug, memberId)} failed:`,
							completeErr,
						);
					}
					return null;
				} finally {
					// Dispatch guards (activeTaskRuns / activeProjectRuns) are
					// released by launchTask's settle handler via runContext.
					void trackBackground(this.guarded('wakeups', () => this.processWakeups()));
					this.scheduleReleaseRetirement(projectId);
				}
			},
			timeoutMs,
			{ memberId, taskId: lockedTaskId, projectId, pendingContainerStart },
		);

		if (!launched) {
			// A concurrent dispatch already holds this agent's per-project run slot,
			// so the launch was dropped. Undo the lock and status side-effects so the
			// task badge doesn't stick, and re-queue for a later slot.
			this.activeTaskRuns.delete(lockedTaskId);
			this.releaseProjectRun(projectId);
			if (pendingContainerStart) this.releasePendingContainerStart(projectId);
			await db.query(
				'UPDATE execution_locks SET released_at = now() WHERE task_id = $1 AND member_id = $2 AND released_at IS NULL',
				[lockedTaskId, memberId],
			);
			await setAgentIdleIfNoActiveRuns(db, memberId, teamId, undefined, this.deps.wsManager);
			await this.requeueWakeup(wakeupId);
			return;
		}

		// A run reads the full task context at boot, so any wakeup already queued
		// for this agent+task is served by this run. Retire those siblings so they
		// don't fire a redundant back-to-back run once the task frees up. Wakeups
		// created later (new comments/assignments during the run) stay queued and
		// correctly drive a follow-up run.
		const absorbed = await absorbQueuedTaskWakeups(db, memberId, lockedTaskId, wakeupId);
		if (absorbed.length > 0) {
			const refreshed = await db.query<Record<string, unknown>>(
				'SELECT * FROM tasks WHERE id = $1',
				[lockedTaskId],
			);
			if (refreshed.rows[0]) {
				broadcastRowChange(
					this.deps.wsManager,
					wsRoom.team(teamId),
					'tasks',
					'UPDATE',
					refreshed.rows[0],
				);
			}
		}
	}

	private async onAgentComplete(
		memberId: string,
		agentSlug: string,
		taskId: string,
		taskIdentifier: string,
		teamId: string,
		wakeupId: string | undefined,
		// Part of the completion contract (callers pass the wakeup payload); the
		// Coach no longer auto-closes on `task_done`, so it is currently unused.
		_wakeupPayload: Record<string, unknown> | undefined,
		result: RunResult,
	): Promise<void> {
		const { db } = this.deps;

		log.debug(
			`Agent ${ref(agentSlug, memberId)} completed: success=${result.success}, exit=${result.exitCode}, duration=${result.durationMs}ms`,
		);

		await db.query(
			'UPDATE execution_locks SET released_at = now() WHERE task_id = $1 AND member_id = $2 AND released_at IS NULL',
			[taskId, memberId],
		);

		await setAgentIdleIfNoActiveRuns(
			db,
			memberId,
			teamId,
			result.heartbeatRunId,
			this.deps.wsManager,
		);

		if (
			await this.settleWakeupForRun(wakeupId, result, {
				taskId,
				teamId,
				agentSlug,
			})
		) {
			return;
		}

		// A run cut off by its wall-clock time limit is not a failure. Queue a same-task
		// continuation so the agent resumes it (committed work is already pushed) and skip the
		// failure ping + next-task chain, which would mislead or compete with the resume. Only
		// once the task has exhausted its attempts do we fall through to the failure path.
		if (result.timedOut) {
			const continuation = await this.queueTimeoutContinuation(memberId, taskId, teamId);
			if (continuation === 'queued') return;
			// Parking the task is otherwise silent: it simply stops moving, which reads
			// as the agent having nothing to do rather than as work needing a person.
			// Only for `exhausted` — a failed insert is this attempt going wrong, and
			// falls through to the ordinary failure ping below.
			if (continuation === 'exhausted' && result.heartbeatRunId) {
				await fileExhaustedAttemptsApproval(this.deps.db, {
					runId: result.heartbeatRunId,
					memberId,
					teamId,
					taskId,
					attempts: MAX_TASK_ATTEMPT_GIVEUPS,
					windowHours: TASK_ATTEMPT_WINDOW_HOURS,
				});
			}
		}

		if (!result.success && result.heartbeatRunId) {
			await this.postFailurePing(
				memberId,
				agentSlug,
				taskId,
				taskIdentifier,
				teamId,
				result.heartbeatRunId,
				result.stderr?.trim() || null,
			);
		}

		// The Coach reviews a `done` ticket for prompt-learning but no longer
		// changes its status — `done` is now the final completed state (there is
		// no `closed`), so the task stays `done` after the Coach run.

		await this.chainNextTaskWakeup(memberId, agentSlug, taskId, teamId, result.heartbeatRunId);
	}

	/**
	 * After a run hit its wall-clock time limit, queue a same-task continuation so the agent
	 * picks the task back up on the next wakeup pass (committed work is already pushed by the
	 * per-commit auto-push hook, so nothing is lost). The `launchTask` finally already kicks
	 * `processWakeups`, which dispatches this once the task releases. The current run's row is
	 * already `timed_out` here, so it counts.
	 *
	 * Says WHY it declined, not just that it did. The two reasons need different handling: an
	 * exhausted task is a standing state a person must clear, while a failed insert is this
	 * attempt going wrong and the caller falling back to the ordinary failure ping. Reporting
	 * both as `false` filed the "give up on this task" notice for a transient insert error.
	 *
	 * The bound is `attemptsExhaustedOnTask`, the same predicate dispatch applies, rather than a
	 * count of its own: two counters would disagree, and this one is the lesser half anyway —
	 * a timing-out task is also woken by heartbeat, assignment and automation, none of which
	 * pass through here.
	 */
	private async queueTimeoutContinuation(
		memberId: string,
		taskId: string,
		teamId: string,
	): Promise<'queued' | 'exhausted' | 'failed'> {
		const { db } = this.deps;
		if (await attemptsExhaustedOnTask(db, memberId, taskId, false)) {
			log.warn(
				`Not queuing timeout continuation for member ${memberId} on task ${taskId}: ${MAX_TASK_ATTEMPT_GIVEUPS} unproductive attempts in the last ${TASK_ATTEMPT_WINDOW_HOURS}h`,
			);
			return 'exhausted';
		}
		try {
			await createWakeup(db, memberId, teamId, WakeupSource.Timer, {
				task_id: taskId,
				reason: 'timeout_continuation',
			});
			return 'queued';
		} catch (e) {
			log.error(
				`Failed to queue timeout continuation for member ${memberId} on task ${taskId}:`,
				e,
			);
			return 'failed';
		}
	}

	/**
	 * A recently completed task the Coach never reviewed, or undefined.
	 *
	 * Closing a task fires a wakeup naming it, and that wakeup can be lost - dropped
	 * by a dispatch suppression, or never delivered because the instance was down.
	 * Nothing else picks the task up afterwards: the Coach is never an assignee, so
	 * the assignment-based selection every other agent uses cannot see it. This is
	 * the recovery, and it is why the role doc can promise one.
	 *
	 * "Never reviewed" is read from the runs themselves - the absence of any run by
	 * this agent against this task - rather than from a flag some other path would
	 * have to remember to set.
	 *
	 * **Bounded to recently closed tasks, and that bound is load-bearing.** Unbounded,
	 * the first heartbeat after this ships finds every task the instance ever
	 * completed unreviewed and works through the entire backlog one container at a
	 * time. A lost wakeup is a recent event; an old close is history, not a gap.
	 * Oldest close first, so a short burst of misses drains in the order it happened.
	 */
	private async selectMissedReviewTask<T>(memberId: string): Promise<T | undefined> {
		const r = await this.deps.db.query<T>(
			`SELECT i.id, i.identifier, i.title, i.description, i.status, i.priority, i.project_id, i.team_id, i.rules, i.progress_summary, i.assignee_id, i.runtime_type, i.parent_task_id, i.created_by_run_id
			   FROM tasks i
			   JOIN projects ap ON ap.id = i.project_id AND ap.archived_at IS NULL
			  WHERE i.status = $1::task_status
			    AND i.updated_at > now() - ($2 || ' hours')::interval
			    AND NOT EXISTS (
			      SELECT 1 FROM heartbeat_runs hr
			       WHERE hr.task_id = i.id AND hr.member_id = $3
			    )
			    -- Never woken for a coherence review, so never recovered for one either.
			    AND ${coachReviewsTaskSql('i', '$4')}
			  ORDER BY i.updated_at ASC
			  LIMIT 1`,
			[TaskStatus.Done, String(COACH_SWEEP_WINDOW_HOURS), memberId, COHERENCE_LABEL_JSON],
		);
		return r.rows[0];
	}

	/**
	 * The project most overdue a retrospective, or null when none is.
	 *
	 * The plural analogue of {@link isProgressSnapshotDue}: the Captain is handed its
	 * team and asks whether that one project is due, while the Coach is an instance
	 * singleton whose heartbeat arrives carrying HQ's team, so it must *choose*.
	 *
	 * Same two conditions, and the same reason for each. **Stale**: the anchor is
	 * older than the interval. **Active**: something has run since. The anchor is the
	 * last retrospective run for the team - including one that reported nothing -
	 * which is what makes the cadence about how often we look rather than how often
	 * we find something, and is the only thing standing between this and a hot loop.
	 *
	 * Activity is measured on runs, not on `tasks.updated_at` as the progress
	 * due-check measures it, because the pathology *is* runs: a project can spend a
	 * billion tokens without a task row changing.
	 *
	 * Oldest anchor first, one project per pass. The Coach is a singleton, so
	 * selecting one keeps at most one retrospective in flight instance-wide and lets
	 * a fleet of due projects drain in turn rather than race for the same agent.
	 */
	private async selectDueRetrospectiveProject(): Promise<{
		projectId: string;
		teamId: string;
	} | null> {
		const r = await this.deps.db.query<{ id: string; team_id: string }>(
			`SELECT p.id, p.team_id
			   FROM projects p,
			        LATERAL (
			          SELECT COALESCE(
			            (SELECT max(COALESCE(hr.started_at, hr.created_at))
			               FROM heartbeat_runs hr
			              WHERE hr.team_id = p.team_id
			                AND hr.task_id IS NULL
			                AND hr.kind = $1),
			            p.created_at
			          ) AS anchor
			        ) a
			  WHERE p.is_internal = false
			    AND p.archived_at IS NULL
			    AND a.anchor < now() - ($2 || ' hours')::interval
			    AND EXISTS (
			      SELECT 1 FROM heartbeat_runs r2
			       WHERE r2.team_id = p.team_id AND COALESCE(r2.started_at, r2.created_at) > a.anchor
			    )
			  ORDER BY a.anchor ASC
			  LIMIT 1`,
			[HeartbeatRunKind.Retrospective, String(RETROSPECTIVE_INTERVAL_HOURS)],
		);
		const row = r.rows[0];
		return row ? { projectId: row.id, teamId: row.team_id } : null;
	}

	/**
	 * Run one retrospective, if a project is due one.
	 *
	 * Selection differs from the progress path - a project chosen across every team
	 * rather than derived from one - and everything below it is shared through
	 * {@link launchTaskLessRun}.
	 */
	private async tryDispatchRetrospective(
		memberId: string,
		agentRow: TaskLessAgentRow,
		wakeupId: string | undefined,
		wakeupPayload: Record<string, unknown>,
		forProjectId?: string,
	): Promise<TaskLessDispatchResult> {
		const { db } = this.deps;
		const due = forProjectId
			? await (async () => {
					const r = await db.query<{ id: string; team_id: string }>(
						`SELECT id, team_id FROM projects
						  WHERE id = $1 AND is_internal = false AND archived_at IS NULL`,
						[forProjectId],
					);
					const row = r.rows[0];
					return row ? { projectId: row.id, teamId: row.team_id } : null;
				})()
			: await this.selectDueRetrospectiveProject();
		if (!due) return { dispatched: false, reason: 'not_due' };

		const project = await db.query<TaskLessProjectRow>(
			`SELECT p.id, p.slug, p.team_id, c.slug AS team_slug,
			        p.container_id, p.container_status, p.designated_repo_id, p.is_internal
			   FROM projects p JOIN teams c ON c.id = p.team_id
			  WHERE p.id = $1`,
			[due.projectId],
		);
		const projectRow = project.rows[0];
		if (!projectRow) return { dispatched: false, reason: 'no_project' };

		const signals = await buildRetrospectiveSignals(
			db,
			projectRow.id,
			projectRow.team_id,
			RETROSPECTIVE_WINDOW_DAYS,
		);

		return await this.launchTaskLessRun({
			memberId,
			// The run is scoped to the project's team, not the Coach's own: the same
			// run-team split every cross-team Coach review already uses, so its tools,
			// roster and container all resolve against the team whose work it is
			// reading, while its prompt still loads from HQ.
			teamId: projectRow.team_id,
			agentRow,
			projectRow,
			wakeupId,
			wakeupPayload,
			keySuffix: 'retrospective',
			label: 'retrospective',
			context: { kind: HeartbeatRunKind.Retrospective, signals },
			onComplete: (result) =>
				this.onProgressUpdateComplete(memberId, projectRow.team_id, wakeupId, result),
		});
	}

	/**
	 * Is the project's progress summary stale enough to rebuild, independently of goals?
	 *
	 * Two conditions, both required. **Stale**: the anchor is older than
	 * `PROGRESS_REFRESH_INTERVAL_HOURS`. **Active**: a task has moved since that anchor. The
	 * activity half keeps this off dormant projects — without it a quiet project would burn a
	 * Captain run every day rewriting an identical summary.
	 *
	 * The anchor is the later of two timestamps, falling back to the project's creation:
	 *
	 * - `progress_summary_updated_at` — when the page was last actually written.
	 * - the last progress-update **run**, even one that wrote nothing. This is what makes the
	 *   cadence about how often we *run* rather than how often the write succeeds: without it, a
	 *   run that ended without calling `update_project_progress` would leave the page stale and
	 *   the condition true, so the next heartbeat would dispatch again, and again — a hot loop
	 *   costing a Captain run every few seconds.
	 * - `projects.created_at` is the fallback when neither exists, so a brand-new project isn't
	 *   immediately "overdue": on day one the anchor is "now", the Captain gets on with its
	 *   planning task, and the progress summary arrives once there is something to report. It is a
	 *   fallback rather than a third `GREATEST` argument on purpose — a recently-created project
	 *   whose page is genuinely stale must still be due.
	 *
	 * `GREATEST` ignores nulls, so a project with only one of the two still anchors on it.
	 */
	private async isProgressSnapshotDue(projectId: string): Promise<boolean> {
		const r = await this.deps.db.query<{ due: boolean }>(
			`SELECT (
			   anchor < now() - ($3 || ' hours')::interval
			   AND EXISTS (
			     SELECT 1 FROM tasks t WHERE t.project_id = p.id AND t.updated_at > anchor
			   )
			 ) AS due
			 FROM projects p,
			      LATERAL (
			        SELECT COALESCE(
			          GREATEST(
			            p.progress_summary_updated_at,
			            (SELECT max(COALESCE(hr.started_at, hr.created_at))
			               FROM heartbeat_runs hr
			              WHERE hr.team_id = p.team_id
			                AND hr.task_id IS NULL
			                AND hr.kind = $2)
			          ),
			          p.created_at
			        ) AS anchor
			      ) a
			 WHERE p.id = $1`,
			[projectId, HeartbeatRunKind.ProgressUpdate, String(PROGRESS_REFRESH_INTERVAL_HOURS)],
		);
		return r.rows[0]?.due ?? false;
	}

	/**
	 * If the Captain has goals due for a check, launch one progress-update run (no task) covering
	 * all of them, and refreshes the project's progress summary either way. Returns
	 * `{ dispatched: true }` so the scheduled caller yields this activation; returns
	 * `{ dispatched: false, reason }` when nothing is due or the run can't start right now (the
	 * scheduled caller then falls through to normal task selection and the work stays due for the
	 * next heartbeat). Shared by the scheduled heartbeat and the manual `dispatchProgressUpdateNow`
	 * ("Run now") path, which passes `manual` to bypass the due-check.
	 */
	private async tryDispatchProgressUpdate(
		memberId: string,
		teamId: string,
		agentRow: TaskLessAgentRow,
		wakeupId: string | undefined,
		wakeupPayload: Record<string, unknown>,
		manual = false,
	): Promise<TaskLessDispatchResult> {
		const { db, docker, masterKeyManager, serverPort } = this.deps;

		// The Captain's project is its team's single non-internal project - unless it
		// has been archived, in which case the Captain has no project to report on
		// and a progress run would only ask for a container it cannot have.
		const project = await db.query<{
			id: string;
			slug: string;
			team_id: string;
			team_slug: string;
			container_id: string | null;
			container_status: string;
			designated_repo_id: string | null;
			is_internal: boolean;
		}>(
			`SELECT p.id, p.slug, p.team_id, c.slug AS team_slug,
			        p.container_id, p.container_status, p.designated_repo_id, p.is_internal
			 FROM projects p JOIN teams c ON c.id = p.team_id
			 WHERE p.team_id = $1 AND p.is_internal = false AND p.archived_at IS NULL
			 LIMIT 1`,
			[teamId],
		);
		const projectRow = project.rows[0];
		if (!projectRow) return { dispatched: false, reason: 'no_project' };

		// Goals are not a dependency of progress. A run is due when a goal is due (the goals get
		// assessed) OR when the progress summary itself has gone stale with work having happened
		// since — so a project that has never set a goal still gets a maintained summary.
		// `manual` ("Run now") skips the check entirely: a human pressing the button is explicit
		// intent, not a cadence.
		const dueGoals = await getDueGoals(db, projectRow.id);
		if (!manual && dueGoals.length === 0 && !(await this.isProgressSnapshotDue(projectRow.id))) {
			return { dispatched: false, reason: 'not_due' };
		}

		// Don't start a progress update while the Captain is already running in this
		// project, the instance is at its global run capacity, or the Captain/project
		// is over budget. The scheduled caller falls through — the run stays due
		// for the next heartbeat. A stopped container is no blocker: the runner
		// lazy-starts it.
		if (await this.isAgentBusyInProject(memberId, projectRow.id)) {
			return { dispatched: false, reason: 'agent_busy' };
		}
		const capacity = await this.isContainerCapacityBlocked(projectRow.id);
		if (capacity.blocked) {
			return {
				dispatched: false,
				reason: capacity.hoursExhausted ? 'hours_exhausted' : 'instance_at_capacity',
			};
		}
		if (await checkOverBudget(db, memberId, projectRow.id)) {
			return { dispatched: false, reason: 'over_budget' };
		}

		const progressUpdate: ProgressUpdateContext = {
			// The deterministic half of the progress summary: recency, the progress-run exclusion and
			// the close-time inference all resolved in SQL, handed over as candidates the Captain
			// picks from and writes prose for.
			activityCandidates: await buildProgressActivityCandidates(db, projectRow.id, teamId),
			goals: dueGoals.map((g) => ({
				id: g.id as string,
				title: g.title as string,
				measurement: (g.measurement as string) ?? '',
				actions: (g.actions as string) ?? '',
				progress_percent: (g.progress_percent as number) ?? 0,
				health: (g.health as string) ?? 'pending',
				status_blurb: (g.status_blurb as string) ?? '',
				check_frequency: (g.check_frequency as string) ?? 'daily',
				target_date: (g.target_date as string | null) ?? null,
			})),
		};

		return await this.launchTaskLessRun({
			memberId,
			teamId,
			agentRow,
			projectRow,
			wakeupId,
			wakeupPayload,
			keySuffix: 'progressupdate',
			label: 'progress-update',
			context: { kind: HeartbeatRunKind.ProgressUpdate, ...progressUpdate },
			onComplete: (result) => this.onProgressUpdateComplete(memberId, teamId, wakeupId, result),
		});
	}

	/**
	 * Gate, launch and account for a run that carries no task.
	 *
	 * Everything a task-less run does below choosing its subject: the busy, capacity
	 * and budget gates, the runtime-status flip, the pool and pending-start
	 * accounting, the launch, and the release on every exit. The two callers differ
	 * only in *which* subject they picked and what they do when the run finishes -
	 * `tryDispatchProgressUpdate` resolves a project from a team, and
	 * `tryDispatchRetrospective` picks a project across every team, because the Coach
	 * is an instance singleton and its heartbeat arrives carrying HQ's team.
	 *
	 * Extracted rather than copied: this block is ~120 lines and the release paths in
	 * its `finally` are the half that goes wrong when a second copy drifts.
	 */
	private async launchTaskLessRun(opts: {
		memberId: string;
		teamId: string;
		agentRow: TaskLessAgentRow;
		projectRow: TaskLessProjectRow;
		wakeupId: string | undefined;
		wakeupPayload: Record<string, unknown> | undefined;
		/**
		 * Tails the launch key, which serialises concurrent dispatches per project.
		 * Distinct per kind of task-less run so two kinds do not block each other,
		 * while the agent and project leading the key keep both busy-checks able to
		 * see the run.
		 */
		keySuffix: string;
		/** Names this kind of run in a log line. */
		label: string;
		context: TaskLessRunContext;
		onComplete: (result: RunResult) => Promise<void>;
	}): Promise<TaskLessDispatchResult> {
		const { memberId, teamId, agentRow, projectRow, wakeupId, wakeupPayload } = opts;
		const { db, docker, masterKeyManager, serverPort } = this.deps;
		const runProject = { ...projectRow, container_id: projectRow.container_id };

		await db.query(
			'UPDATE member_agents SET runtime_status = $1::agent_runtime_status WHERE id = $2',
			[AgentRuntimeStatus.Active, memberId],
		);
		broadcastRowChange(this.deps.wsManager, wsRoom.team(teamId), 'member_agents', 'UPDATE', {
			id: memberId,
			runtime_status: AgentRuntimeStatus.Active,
		});

		const deps: RunnerDeps = {
			db,
			docker,
			masterKeyManager,
			serverPort,
			dataDir: this.deps.dataDir,
			wsManager: this.deps.wsManager,
			events: this.deps.events,
			logs: this.deps.logs,
			sshAgentServer: this.deps.sshAgentServer,
			egressProxy: this.deps.egressProxy ?? null,
			egressCAPath: this.deps.egressCAPath ?? null,
			containerLogStreamer: this.deps.containerLogStreamer,
		};
		const timeoutMs = agentRow.run_timeout_min * 60 * 1000;
		const key = `${memberId}:${projectRow.id}:${opts.keySuffix}`;
		this.acquireProjectRun(projectRow.id);
		// Same pending-start accounting as activateAgent: a progress-update run
		// into a stopped project lazy-starts its container.
		const pendingContainerStart = projectRow.container_status !== ContainerStatus.Running;
		if (pendingContainerStart) this.acquirePendingContainerStart(projectRow.id);

		const launched = this.launchTask(
			key,
			async (signal) => {
				let registeredRunId: string | undefined;
				try {
					const result = await runAgent(
						deps,
						{
							id: memberId,
							title: agentRow.title,
							slug: agentRow.slug,
							team_id: teamId,
							default_effort: agentRow.default_effort,
							model_override_provider: agentRow.model_override_provider,
							model_override_model: agentRow.model_override_model,
						},
						null,
						runProject,
						wakeupPayload,
						signal,
						(runId) => {
							registeredRunId = runId;
							this.registerLiveRun({
								runId,
								memberId,
								taskId: null,
								projectId: projectRow.id,
								teamId,
								taskKey: key,
								containerId: null,
							});
							return (containerId) => this.attachLiveRunContainer(runId, containerId);
						},
						wakeupId,
						opts.context,
					);
					if (registeredRunId) this.unregisterLiveRun(registeredRunId);
					await opts.onComplete(result);
					return result;
				} catch (err) {
					log.error(
						`Background ${opts.label} run for ${ref(agentRow.slug, memberId)} failed:`,
						err,
					);
					if (registeredRunId) this.unregisterLiveRun(registeredRunId);
					// Before the completion bookkeeping, which reads the row.
					if (registeredRunId) await this.finalizeThrownRun(registeredRunId, err);
					await opts
						.onComplete({
							success: false,
							exitCode: -1,
							stderr: err instanceof Error ? err.message : String(err),
							durationMs: 0,
							heartbeatRunId: registeredRunId,
						})
						.catch((e) => log.error(`${opts.label} completion bookkeeping failed:`, e));
					return null;
				} finally {
					this.releaseProjectRun(projectRow.id);
					if (pendingContainerStart) this.releasePendingContainerStart(projectRow.id);
					void trackBackground(this.guarded('wakeups', () => this.processWakeups()));
					this.scheduleReleaseRetirement(projectRow.id);
				}
			},
			timeoutMs,
		);

		if (!launched) {
			// A concurrent dispatch holds this key; undo the status flip and re-queue. On the
			// scheduled path the requeued wakeup retries; on the manual path wakeupId is undefined
			// so requeueWakeup no-ops and the caller surfaces the conflict.
			this.releaseProjectRun(projectRow.id);
			if (pendingContainerStart) this.releasePendingContainerStart(projectRow.id);
			await setAgentIdleIfNoActiveRuns(db, memberId, teamId, undefined, this.deps.wsManager);
			await this.requeueWakeup(wakeupId);
			return { dispatched: false, reason: 'launch_conflict' };
		}
		return { dispatched: true };
	}

	/** Trimmed completion bookkeeping for a progress-update run: no task lock, badge, or chain. */
	private async onProgressUpdateComplete(
		memberId: string,
		teamId: string,
		wakeupId: string | undefined,
		result: RunResult,
	): Promise<void> {
		const { db } = this.deps;
		await setAgentIdleIfNoActiveRuns(
			db,
			memberId,
			teamId,
			result.heartbeatRunId,
			this.deps.wsManager,
		);
		// No task and no roster slug to name: a progress-update run's handback is
		// recorded on its own row, and the abandoned notice has no thread to land in.
		await this.settleWakeupForRun(wakeupId, result, { taskId: null, teamId, agentSlug: null });
	}

	/**
	 * Settle a wakeup now its run has finished, and say whether the caller should
	 * stop.
	 *
	 * A run that handed its work back - the instance was at its container-memory
	 * budget, or another run still held the rotating provider credential - is
	 * **not** a failure. The dispatcher's own gates test for exactly those states,
	 * and a moment later they may not hold. So the wakeup goes back to `queued`
	 * and `true` stops the caller before the failure ping and the next-task chain,
	 * neither of which should fire for a scheduling race. Every other outcome is
	 * terminal.
	 *
	 * A thin mapping over the shared seam (`services/wakeup.ts`): this method owns
	 * the `RunResult` vocabulary, `settleWakeupForRun` owns the writes. Keeping the
	 * mapping here is what lets both this path and the orphan sweeper share one
	 * handback, rather than each maintaining its own.
	 */
	private async settleWakeupForRun(
		wakeupId: string | undefined,
		result: {
			success: boolean;
			requeue?: HandbackCause;
			heartbeatRunId?: string;
		},
		/** Where to record the outcome. Omitted only where there is no run row to write. */
		run?: { taskId: string | null; teamId: string; agentSlug: string | null },
	): Promise<boolean> {
		const intent: SettlementIntent = result.requeue
			? { kind: 'handback', ...result.requeue }
			: result.success
				? { kind: 'complete' }
				: { kind: 'fail' };
		const settled = await settleWakeupForRun(this.deps.db, wakeupId, intent);

		// A handback's run row may not assert an outcome until there is one. The
		// runner finalized it `Cancelled` saying it was returning to the queue; only
		// here is it known whether that happened, so only here is it recorded -
		// through the same recorder the orphan sweeper uses, so the two cannot say
		// different things about the same event.
		if (intent.kind === 'handback' && result.heartbeatRunId && run) {
			const requeued = settled.kind === 'requeued';
			if (!requeued) {
				log.warn(
					`Wakeup ${wakeupId} could not be handed back (already settled) - run ${result.heartbeatRunId} is abandoned and needs a human`,
				);
			}
			await recordHandbackOutcome(
				this.deps.db,
				{
					runId: result.heartbeatRunId,
					taskId: run.taskId,
					teamId: run.teamId,
					agentSlug: run.agentSlug,
					terminalStatus: HeartbeatRunStatus.Cancelled,
				},
				requeued ? 'requeued' : 'abandoned',
				undefined,
				this.deps.wsManager,
			);
		}

		// `false` on a failed handback so the caller stops treating this as a
		// scheduling race: nothing is carrying the work, and the row now says so.
		return settled.kind === 'requeued';
	}

	/**
	 * Manually trigger the Captain's progress-update run for a project on demand (the progress summary
	 * "Run now" button). Reuses the scheduled logic (`tryDispatchProgressUpdate` → goal selection,
	 * gating and launch) so a manual run is identical to a heartbeat-scheduled one, except that it
	 * passes `manual` to skip the due-check: pressing the button always runs, whether or not the
	 * project has goals and whether or not the page is stale. No wakeup id is passed: `runAgent`
	 * synthesises an on-demand wakeup, so there is no queued row for the 5s cron to double-dispatch.
	 * Returns the discriminated result the route maps to HTTP.
	 */
	/**
	 * Run a retrospective on one project now, whether or not it is due.
	 *
	 * Pressing the button is explicit intent, so the cadence check is skipped and the
	 * project is passed through directly. Only the busy, capacity and budget gates
	 * still apply. Without this there is no way to see the pass work, or to answer
	 * "is this thing running" inside two days.
	 */
	async dispatchRetrospectiveNow(projectId: string): Promise<TaskLessDispatchResult> {
		const { db } = this.deps;

		// The Coach is an instance singleton, so it is resolved by slug alone rather
		// than within the project's team.
		const coach = await db.query<TaskLessAgentRow & { admin_status: string }>(
			`SELECT ma.id, ma.title, ma.slug, ma.admin_status, ma.default_effort,
			        ma.run_timeout_min, ma.model_override_provider, ma.model_override_model
			   FROM member_agents ma
			  WHERE ma.slug = $1
			  LIMIT 1`,
			[COACH_AGENT_SLUG],
		);
		const coachRow = coach.rows[0];
		if (!coachRow) return { dispatched: false, reason: 'no_agent' };
		if (coachRow.admin_status !== AgentAdminStatus.Enabled) {
			return { dispatched: false, reason: 'agent_disabled' };
		}

		return await this.tryDispatchRetrospective(
			coachRow.id,
			coachRow,
			undefined,
			{ source: WakeupSource.OnDemand, trigger: 'retrospective_now', project_id: projectId },
			projectId,
		);
	}

	async dispatchProgressUpdateNow(
		projectId: string,
		triggeredBy?: WakeupTriggeredBy | null,
	): Promise<ProgressUpdateDispatchResult> {
		const { db } = this.deps;

		const proj = await db.query<{ team_id: string }>('SELECT team_id FROM projects WHERE id = $1', [
			projectId,
		]);
		const teamId = proj.rows[0]?.team_id;
		if (!teamId) return { dispatched: false, reason: 'no_project' };

		// Resolve the project team's Captain — the only role that runs progress updates.
		const captain = await db.query<{
			id: string;
			title: string;
			slug: string;
			admin_status: string;
			default_effort: string;
			model_override_provider: AiProvider | null;
			model_override_model: string | null;
			run_timeout_min: number;
		}>(
			`SELECT ma.id, ma.title, ma.slug, ma.admin_status, ma.default_effort,
			        ma.run_timeout_min, ma.model_override_provider, ma.model_override_model
			 FROM member_agents ma
			 JOIN members m ON m.id = ma.id
			 WHERE m.team_id = $1 AND ma.slug = $2
			 LIMIT 1`,
			[teamId, CAPTAIN_AGENT_SLUG],
		);
		const captainRow = captain.rows[0];
		if (!captainRow) return { dispatched: false, reason: 'no_agent' };
		if (captainRow.admin_status !== AgentAdminStatus.Enabled) {
			return { dispatched: false, reason: 'agent_disabled' };
		}

		// First attempt is synchronous: when the Captain is free this launches
		// immediately (run card appears at once), exactly as before.
		const result = await this.tryDispatchProgressUpdate(
			captainRow.id,
			teamId,
			{
				id: captainRow.id,
				title: captainRow.title,
				slug: captainRow.slug,
				default_effort: captainRow.default_effort,
				model_override_provider: captainRow.model_override_provider,
				model_override_model: captainRow.model_override_model,
				run_timeout_min: captainRow.run_timeout_min,
			},
			undefined,
			{
				source: WakeupSource.OnDemand,
				trigger: 'progress_update_now',
				...(triggeredBy ? { triggered_by: triggeredBy } : {}),
			},
			true, // manual: the button is explicit intent, so skip the due-check entirely
		);

		// A transient conflict (Captain already running, the instance at its global
		// run capacity, or a launch race) is queued rather than surfaced as an
		// error: the 5s dispatcher retries the wakeup and the run fires once the
		// Captain frees up. Terminal reasons (no project/captain, disabled, over
		// budget) fall through unchanged.
		if (
			!result.dispatched &&
			(result.reason === 'agent_busy' ||
				result.reason === 'instance_at_capacity' ||
				result.reason === 'hours_exhausted' ||
				result.reason === 'launch_conflict')
		) {
			const projRow = await db.query<{ id: string }>(
				'SELECT id FROM projects WHERE team_id = $1 AND is_internal = false LIMIT 1',
				[teamId],
			);
			const projectRowId = projRow.rows[0]?.id;
			// Guarded by tryDispatchProgressUpdate already resolving the project, but
			// stay defensive: without a project id we can't queue, so surface the reason.
			if (projectRowId) {
				const wakeupId = await createProgressUpdateWakeup(
					db,
					captainRow.id,
					teamId,
					projectRowId,
					WakeupSource.OnDemand,
					triggeredBy,
				);
				broadcastRowChange(
					this.deps.wsManager,
					wsRoom.team(teamId),
					'agent_wakeup_requests',
					'INSERT',
					{
						id: wakeupId,
						team_id: teamId,
						project_id: projectRowId,
						member_id: captainRow.id,
						status: WakeupStatus.Queued,
					},
				);
				return { queued: true, wakeupId };
			}
		}

		return result;
	}

	private async postFailurePing(
		memberId: string,
		agentSlug: string,
		taskId: string,
		taskIdentifier: string,
		teamId: string,
		runId: string,
		/** What the caller knows went wrong, for a row that recorded nothing. */
		fallbackError: string | null = null,
	): Promise<void> {
		const { db } = this.deps;

		const runRow = await db.query<{ status: HeartbeatRunStatus; error: string | null }>(
			'SELECT status, error FROM heartbeat_runs WHERE id = $1',
			[runId],
		);
		const run = runRow.rows[0];
		if (!run) return;
		// An explicit no-ping list rather than a terminal-status gate. A cancel is
		// the user's own doing and a success has nothing to report; those are the
		// only two outcomes that must never ping. Everything else reaching here has
		// already been judged a failure by the caller - and gating on *terminal*
		// meant a run whose driver threw before finalizing it silenced the thread
		// entirely, which is the case this whole area exists to report.
		if (NON_PINGING_STATUSES.includes(run.status)) return;
		const status = FAILURE_TERMINAL_STATUSES.includes(run.status)
			? run.status
			: HeartbeatRunStatus.Failed;

		const recent = await db.query<{ status: HeartbeatRunStatus }>(
			`SELECT status FROM heartbeat_runs
			 WHERE member_id = $1 AND task_id = $2 AND status IN ($3::heartbeat_run_status, $4::heartbeat_run_status, $5::heartbeat_run_status)
			 ORDER BY started_at DESC NULLS LAST
			 LIMIT $6`,
			[
				memberId,
				taskId,
				HeartbeatRunStatus.Succeeded,
				HeartbeatRunStatus.Failed,
				HeartbeatRunStatus.TimedOut,
				MAX_CONSECUTIVE_FAILURE_PINGS,
			],
		);
		const streak = recent.rows.every((r) => FAILURE_TERMINAL_STATUSES.includes(r.status));
		if (recent.rows.length >= MAX_CONSECUTIVE_FAILURE_PINGS && streak) {
			log.warn(
				`Suppressing failure ping for agent ${ref(agentSlug, memberId)} on task ${ref(taskIdentifier, taskId)}: ${MAX_CONSECUTIVE_FAILURE_PINGS} consecutive failed runs`,
			);
			return;
		}

		const rawError = run.error ?? fallbackError;
		const truncatedError = rawError
			? rawError.length > FAILURE_PING_ERROR_MAX_LEN
				? `${rawError.slice(0, FAILURE_PING_ERROR_MAX_LEN)}…`
				: rawError
			: null;

		await insertSystemComment(
			db,
			{
				taskId,
				content: {
					kind: 'run_failed',
					run_id: runId,
					status,
					error: truncatedError,
					member_id: memberId,
					agent_slug: agentSlug,
				},
			},
			{ wsManager: this.deps.wsManager, teamId },
		);
	}

	/**
	 * Last resort: leave no run row non-terminal after a throw.
	 *
	 * `runAgent` finalizes its own row on every path it knows about. This covers
	 * the ones it does not - a throw in the plumbing between the row's insert and
	 * its first `try`, a failure inside a catch's own bookkeeping - and it covers
	 * whatever is added there next, which is what makes the property permanent
	 * rather than a description of today's call graph.
	 *
	 * It matters because everything downstream reads the row rather than the
	 * thrown error: `postFailurePing` returns early on a non-terminal status, so
	 * the task thread stayed silent, and the orphan pass then declared the process
	 * lost when the process was alive and had thrown.
	 *
	 * Status-guarded, so a row the runner did finalize keeps its own richer
	 * verdict; this only ever writes when nothing else did. No usage is passed, so
	 * it cannot touch cost accounting.
	 */
	private async finalizeThrownRun(runId: string, err: unknown): Promise<void> {
		const message = err instanceof Error ? err.message : String(err);
		await this.deps.db
			.query(
				`UPDATE heartbeat_runs
				 SET status = $1::heartbeat_run_status,
				     started_at = COALESCE(started_at, now()),
				     finished_at = now(),
				     exit_code = COALESCE(exit_code, -1),
				     error = COALESCE(error, $2)
				 WHERE id = $3
				   AND status IN ($4::heartbeat_run_status, $5::heartbeat_run_status)`,
				[
					HeartbeatRunStatus.Failed,
					message,
					runId,
					HeartbeatRunStatus.Queued,
					HeartbeatRunStatus.Running,
				],
			)
			.catch((e) => log.error(`Could not finalize thrown run ${runId}:`, e));
	}

	private async chainNextTaskWakeup(
		memberId: string,
		agentSlug: string,
		justCompletedTaskId: string,
		teamId: string,
		/** The run that just finished, recorded as the one that queued the next. */
		finishedRunId: string | null | undefined,
	): Promise<void> {
		const { db } = this.deps;
		// Pick the next non-terminal task for this agent that we aren't already
		// covering: skip the just-completed task, anything the agent has an active
		// run on (concurrent parallel runs), anything that already has a
		// queued/claimed wakeup for this agent, and anything this agent already
		// successfully ran within its effective heartbeat interval. The
		// recent-success clause matches the cadence the heartbeat scheduler
		// considers "due"; without it, an agent with multiple parked-on-input
		// tasks (e.g. an Architect waiting on @admin approval on two specs)
		// ping-pongs between them every few seconds since each completion
		// re-selects the other parked task. Conversational triggers (mentions,
		// replies, comments, dependency unblocks) ride their own wakeup sources,
		// not this chain, so cooling the chain doesn't delay legitimate work.
		// Instance agents (CEO/Coach) chain across every team; everyone else stays
		// scoped to the just-completed task's team. Build params positionally so the
		// team filter is only present when its placeholder is.
		const agentRow = await db.query<{ heartbeat_interval_min: number }>(
			'SELECT heartbeat_interval_min FROM member_agents WHERE id = $1',
			[memberId],
		);
		const chainCooldownMin = Math.max(
			agentRow.rows[0]?.heartbeat_interval_min ?? heartbeatIntervalFloorMin(),
			heartbeatIntervalFloorMin(),
		);
		const isInstanceAgent = (INSTANCE_AGENT_SLUGS as readonly string[]).includes(agentSlug);
		const params: unknown[] = [memberId];
		let teamClause = '';
		if (!isInstanceAgent) {
			params.push(teamId);
			teamClause = ` AND i.team_id = $${params.length}`;
		}
		params.push(justCompletedTaskId);
		const selfIdx = params.length;
		const ts = params.length + 1;
		params.push(...TERMINAL_TASK_STATUSES);
		const term = TERMINAL_TASK_STATUSES.map((_, i) => `$${ts + i}::task_status`).join(', ');
		const pr = params.length + 1;
		params.push(TaskPriority.Urgent, TaskPriority.High, TaskPriority.Medium, TaskPriority.Low);
		const hr = params.length + 1;
		params.push(HeartbeatRunStatus.Queued, HeartbeatRunStatus.Running);
		const wu = params.length + 1;
		params.push(WakeupStatus.Queued, WakeupStatus.Claimed);
		const succ = params.length + 1;
		params.push(HeartbeatRunStatus.Succeeded);
		const cd = params.length + 1;
		params.push(chainCooldownMin);
		const next = await db.query<{ id: string }>(
			`SELECT i.id FROM tasks i
			 WHERE i.assignee_id = $1${teamClause} AND i.id != $${selfIdx}
			   AND i.status NOT IN (${term})
			   AND NOT EXISTS (
			     SELECT 1 FROM task_dependencies d
			     JOIN tasks b ON b.id = d.blocked_by_task_id
			     WHERE d.task_id = i.id
			       AND b.status NOT IN (${term})
			   )
			   AND NOT EXISTS (
			     SELECT 1 FROM heartbeat_runs hr
			     WHERE hr.task_id = i.id AND hr.member_id = $1
			       AND hr.status IN ($${hr}::heartbeat_run_status, $${hr + 1}::heartbeat_run_status)
			   )
			   AND NOT EXISTS (
			     SELECT 1 FROM agent_wakeup_requests w
			     WHERE w.member_id = $1
			       AND w.status IN ($${wu}::wakeup_status, $${wu + 1}::wakeup_status)
			       AND w.payload->>'task_id' = i.id::text
			   )
			   AND NOT EXISTS (
			     SELECT 1 FROM heartbeat_runs hr
			     WHERE hr.task_id = i.id AND hr.member_id = $1
			       AND hr.status = $${succ}::heartbeat_run_status
			       AND hr.finished_at IS NOT NULL
			       AND hr.finished_at > now() - ($${cd}::int || ' minutes')::interval
			   )
			 ORDER BY
			   CASE i.priority WHEN $${pr} THEN 0 WHEN $${pr + 1} THEN 1 WHEN $${pr + 2} THEN 2 WHEN $${pr + 3} THEN 3 END,
			   i.created_at ASC
			 LIMIT 1`,
			params,
		);
		if (next.rows.length === 0) return;

		try {
			await createWakeup(
				db,
				memberId,
				teamId,
				WakeupSource.Timer,
				{ task_id: next.rows[0].id, reason: 'chain_after_completion' },
				undefined,
				finishedRunId,
			);
		} catch (e) {
			log.error(`Failed to chain wakeup for agent ${ref(agentSlug, memberId)}:`, e);
		}
	}

	private async detectOrphanedRuns(): Promise<void> {
		await detectOrphans(this.deps.db, this.getLiveRunIds(), this.deps.wsManager, {
			killProcesses: (containerId, runId) => this.deps.docker.killRunProcesses(containerId, runId),
		});
		await this.sweepStaleDispatches();
		await healStaleRunState(this.deps.db, this.deps.wsManager);
	}

	/**
	 * Release in-memory dispatch state for runs whose row went terminal but
	 * whose completion path never settled (e.g. a wedged teardown). Without
	 * this, the launchTask key, activeTaskRuns entry, and activeProjectRuns
	 * refcount leak forever and the agent can never be dispatched again. The
	 * DB-side counterpart is `healStaleRunState`.
	 */
	private async sweepStaleDispatches(): Promise<void> {
		const { db } = this.deps;
		const now = Date.now();
		for (const [key, entry] of [...this.runningTasks]) {
			const ctx = entry.runContext;
			if (!ctx || entry.reaped) continue;
			if (now - entry.startedAt < STALE_STATE_GRACE_SECONDS * 1000) continue;
			const active = await db.query(
				`SELECT 1 FROM heartbeat_runs
				 WHERE member_id = $1 AND task_id = $2
				   AND (status IN ($3::heartbeat_run_status, $4::heartbeat_run_status)
				        OR finished_at > now() - ($5 || ' seconds')::interval)
				 LIMIT 1`,
				[
					ctx.memberId,
					ctx.taskId,
					HeartbeatRunStatus.Queued,
					HeartbeatRunStatus.Running,
					String(STALE_STATE_GRACE_SECONDS),
				],
			);
			if (active.rows.length > 0) continue;

			log.warn(`Reaping stale dispatch ${key}: its run is terminal but completion never settled`);
			entry.reaped = true;
			clearTimeout(entry.timeoutId);
			entry.abortController.abort();
			if (this.runningTasks.get(key) === entry) this.runningTasks.delete(key);
			this.releaseRunDispatch(ctx);
			for (const [runId, liveRun] of this.liveRuns) {
				if (liveRun.taskKey === key) this.liveRuns.delete(runId);
			}
		}
	}

	private async syncContainerStatuses(): Promise<void> {
		const reachable = await this.deps.docker.ping();
		if (!reachable) {
			return;
		}

		const deps = this.buildContainerDeps();
		// Two sources, one shape. The status sync answers for the container
		// `projects.container_id` names; the pool reconcile answers for every other
		// member, which that sync cannot see at all. Both emit per-container
		// transitions so a dead container is handled identically whichever noticed
		// it - and, in particular, is never handled project-wide.
		const transitions = await syncAllContainerStatuses(deps);
		const reconciled = await reconcilePoolMembers(deps);

		for (const transition of [...transitions, ...reconciled.transitions]) {
			await this.handleContainerTransition(transition);
		}
	}

	/**
	 * Arm the release-time retirement for a project whose run just ended.
	 *
	 * Called once the run's completion bookkeeping is done and the dispatcher has
	 * been kicked, so whatever follow-up the run caused - a comment, a handoff, a
	 * chained task - is already a queued wakeup or a queued run, and a queued job
	 * keeps the project's containers warm structurally. The grace covers only what
	 * a structural signal cannot see: a kick coalesced into the next dispatch
	 * tick. When it runs out the project's idle members are re-checked under its
	 * lifecycle lock and retired only if still idle with nothing ready to use
	 * them; a claim in the meantime moved the member out of `idle`, and a claim
	 * and release restarted its clock, so either cancels its retirement.
	 *
	 * Tracked as background work so shutdown and test teardown can drain it; a
	 * later release in the same project replaces the pending pass.
	 */
	private scheduleReleaseRetirement(projectId: string): void {
		if (this.draining) return;
		const graceMs = this.deps.releaseGraceMs ?? CONTAINER_RELEASE_GRACE_SEC * 1000;
		const pending = this.releaseRetirements.get(projectId);
		if (pending) {
			clearTimeout(pending.timer);
			pending.done();
		}
		void trackBackground(
			new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					if (this.releaseRetirements.get(projectId)?.timer === timer) {
						this.releaseRetirements.delete(projectId);
					}
					this.retireIdleMembersOfProject(projectId, (db, id) =>
						findStaleIdleMembersInProject(db, id, graceMs / 1000),
					)
						.catch((err) =>
							log.error(`Release-time retirement failed for project ${ref('', projectId)}:`, err),
						)
						.finally(resolve);
				}, graceMs);
				this.releaseRetirements.set(projectId, { timer, done: resolve });
			}),
		);
	}

	/**
	 * Retire pools that have gone quiet, so an instance with no work runs zero
	 * containers. The backstop for release-time retirement: bounded per tick, and
	 * each stop re-verifies the busy predicate under the project's lifecycle lock,
	 * so a concurrent dispatch's lazy start and this stop can never interleave -
	 * the in-memory checks close the window before a dispatched run has any DB
	 * row, and `isProjectIdleForContainerStop` re-runs the DB predicate last.
	 *
	 * The window is the release grace, a constant rather than a setting, and there
	 * is no always-on escape hatch: a container that never stops is a container
	 * that bills forever on a managed backend.
	 */
	private async stopIdleContainers(): Promise<void> {
		const { db, docker } = this.deps;
		const graceSec = CONTAINER_RELEASE_GRACE_SEC;
		if (!(await docker.ping())) {
			log.debug('Docker not reachable; skipping idle-container pass');
			return;
		}

		await this.enforceSpentHours();

		const candidates = await findIdleContainerCandidates(db, graceSec, IDLE_STOP_BATCH_LIMIT);
		let stopped = 0;
		for (const candidate of candidates) {
			try {
				await withContainerLifecycleLock(candidate.id, async () => {
					if ((this.activeProjectRuns.get(candidate.id) ?? 0) > 0) return;
					if (this.pendingContainerStarts.has(candidate.id)) return;
					if (this.getLiveRunsForProject(candidate.id).length > 0) return;
					if (!(await isProjectIdleForContainerStop(db, candidate.id, graceSec))) return;
					log.info(
						`project ${ref(candidate.slug, candidate.id)} has gone quiet — retiring its pool`,
					);
					stopped += await this.shutDownIdlePool(candidate);
				});
			} catch (err) {
				log.error(`Idle-stop failed for project ${ref(candidate.slug, candidate.id)}:`, err);
			}
		}
		if (candidates.length > 0) {
			log.debug(`Idle-container pass: ${stopped}/${candidates.length} candidate(s) stopped`);
		}

		// After the whole-project pass, not before: a project that has gone
		// entirely quiet should be retired as a unit, keeping one member suspended
		// for a warm restart, rather than having its members picked off first.
		await this.retireSurplusIdleContainers();
	}

	/**
	 * Once the container-hours allowance is spent, stop everything that keeps a
	 * container up: hand every run in flight back to the queue, stop every chat
	 * turn, and retire every idle container at once.
	 *
	 * **The gates alone do not hold a cap.** They refuse new work, but a run in
	 * flight keeps its container up for as long as it takes, and an idle one
	 * stays up through its grace. Without this pass a busy instance ran hours
	 * past its allowance.
	 *
	 * **Handed back, never failed.** The work is still owed, so each run returns
	 * to the queue the way a shutdown hands it back, and waits there on the hours
	 * gate. A container a run releases is retired on the next tick, and the gates
	 * keep any new work off it until then.
	 */
	private async enforceSpentHours(): Promise<void> {
		const { db } = this.deps;
		if (!(await hoursQuotaExhausted(db))) return;

		const runs = [...this.runningTasks.values()];
		for (const task of runs) {
			clearTimeout(task.timeoutId);
			task.abortController.abort(HOURS_SPENT_ABORT);
		}
		const turns = (await this.deps.chatTurns?.stopTurnsForSpentHours()) ?? 0;

		// Every project with an idle member, a page at a time: the instance holds a
		// handful of projects, and one whose members cannot be retired this tick
		// must not keep the pass from the rest.
		let retired = 0;
		let after: string | null = null;
		for (;;) {
			const page: string[] = await findProjectsWithIdleMembers(db, after, IDLE_STOP_BATCH_LIMIT);
			for (const projectId of page) {
				retired += await this.retireIdleMembersOfProject(projectId, findIdleMembersInProject).catch(
					(err) => {
						log.error(`Spent-hours retirement failed for project ${ref('', projectId)}:`, err);
						return 0;
					},
				);
			}
			if (page.length < IDLE_STOP_BATCH_LIMIT) break;
			after = page[page.length - 1] ?? null;
		}
		if (runs.length + turns + retired > 0) {
			log.info(
				`Container-hours allowance spent: handed back ${runs.length} run(s), ` +
					`stopped ${turns} chat turn(s), retired ${retired} idle container(s)`,
			);
		}
	}

	/**
	 * Retire a project's idle containers: suspend one, destroy the rest.
	 *
	 * A stopped container *is* a suspended one - it still exists, its writable
	 * layer is intact, and starting it resumes in place - so the two arms differ
	 * only in whether the container survives. Keeping **at most one** per project
	 * is exactly the cardinality a single-container project had, and it is what
	 * removes a whole category of work that a retained-container pool would
	 * otherwise need: no retention cap, no reap horizon, no snapshot storage to
	 * watch grow.
	 *
	 * The cost is that the second and later containers of a burst are always
	 * created cold. That is a fetch rather than a clone, only genuinely concurrent
	 * runs pay it, and it buys back a bound nobody has to tune.
	 *
	 * Returns how many containers this actually retired, for the pass's log line.
	 */
	private async shutDownIdlePool(candidate: {
		id: string;
		slug: string;
		team_id: string;
		container_id: string;
	}): Promise<number> {
		const { db } = this.deps;
		const { planIdleShutdown } = await import('./sandbox/pool');
		const { loadPoolMembers } = await import('./sandbox/pool-db');

		const members = await loadPoolMembers(db, candidate.id);
		// A project whose pool has no row yet (nothing has provisioned through the
		// pool since the upgrade) still has exactly one container, which is the
		// single-member case - handle it as one rather than skipping the project.
		const plan =
			members.length > 0
				? planIdleShutdown(members)
				: { suspend: [{ id: candidate.container_id }], destroy: [] };

		return executeRetirementPlan(
			this.buildContainerDeps(),
			{ id: candidate.id, slug: candidate.slug, team_id: candidate.team_id },
			{
				suspend: plan.suspend.map((m) => m.id),
				destroy: plan.destroy.map((m) => m.id),
			},
			{ reason: 'idle' },
		);
	}

	/**
	 * Retire idle containers nothing is about to use, project by project.
	 *
	 * {@link stopIdleContainers} only ever looks at projects that have gone
	 * *entirely* quiet, and a project running two tasks beside two idle
	 * containers never is - so those two were charged to the memory budget in
	 * full, billed by the backend, and out of every other project's reach.
	 * This is the sweep's half of release-time retirement: the same per-project
	 * pass, run for every project holding a member past its grace.
	 */
	private async retireSurplusIdleContainers(): Promise<void> {
		const { db, docker } = this.deps;
		if (!(await docker.ping())) return;

		const stale = await findStaleIdleMembers(
			db,
			CONTAINER_RELEASE_GRACE_SEC,
			IDLE_STOP_BATCH_LIMIT,
		);
		let retired = 0;
		for (const projectId of new Set(stale.map((row) => row.project_id))) {
			retired += await this.retireIdleMembersOfProject(projectId, (db, id) =>
				findStaleIdleMembersInProject(db, id, CONTAINER_RELEASE_GRACE_SEC),
			).catch((err) => {
				log.error(`Surplus idle retirement failed for project ${ref('', projectId)}:`, err);
				return 0;
			});
		}
		if (retired > 0) {
			log.debug(`Surplus idle pass: retired ${retired} container(s) nothing was about to use`);
		}
		await this.retireDormantContainers();
	}

	/**
	 * Retire one project's idle members that `findRetirable` names, keeping its
	 * warm-start floor - suspended, never left running.
	 *
	 * The one body behind both release-time retirement and the sweep. Runs under
	 * the project's lifecycle lock and re-reads everything there: a member claimed
	 * since the caller decided to look is no longer idle, one claimed and released
	 * again is inside its grace again, and a job that became ready in the meantime
	 * keeps them all. The engine calls the plan makes finish after the lock is
	 * released (see `executeRetirementPlan`).
	 *
	 * Returns how many containers it retired.
	 */
	private async retireIdleMembersOfProject(
		projectId: string,
		findRetirable: (db: Db, projectId: string) => Promise<StaleIdleMember[]>,
	): Promise<number> {
		const { db } = this.deps;
		const { planSurplusIdleRetirement } = await import('./sandbox/pool');
		const { loadPoolMembers } = await import('./sandbox/pool-db');
		return withContainerLifecycleLock(projectId, async () => {
			// A lazy start in flight has no DB row yet, so the members below could be
			// claimed the moment this lock is released.
			if (this.pendingContainerStarts.has(projectId)) return 0;
			// A run dispatched here that has not claimed a container yet - between
			// its dispatch and its row, or parked waiting for capacity - is about to
			// take one of these. Retiring it first makes that run pay a stop and a
			// start. Counted against the runs already holding a container, since a
			// running sibling in its own container is no reason to keep these.
			const holding = this.getLiveRunsForProject(projectId).filter(
				(r) => r.containerId !== null,
			).length;
			if ((this.activeProjectRuns.get(projectId) ?? 0) > holding) return 0;
			const fresh = await findRetirable(db, projectId);
			if (fresh.length === 0) return 0;
			const staleIds = new Set(fresh.map((r) => r.container_id));

			const plan = planSurplusIdleRetirement(await loadPoolMembers(db, projectId), staleIds);
			if (plan.suspend.length === 0 && plan.destroy.length === 0) return 0;

			return executeRetirementPlan(
				this.buildContainerDeps(),
				{ id: projectId, slug: fresh[0].slug, team_id: fresh[0].team_id },
				{
					suspend: plan.suspend.map((m) => m.id),
					destroy: plan.destroy.map((m) => m.id),
				},
				{ reason: 'idle' },
			);
		});
	}

	/**
	 * Dispose of containers whose project stopped asking for them weeks ago.
	 *
	 * **The one thing no other pass does.** Every retirement above filters on
	 * `idle`, because the memory budget does not count a stopped container, so
	 * retiring one frees nothing it can measure. `planSurplusIdleRetirement` even
	 * keeps one on purpose - a suspended member is the cheapest warm start the
	 * pool has. The result was that the last container of a project which went
	 * quiet was held for ever, by design, with nothing to end it.
	 *
	 * What that costs is invisible to the budget. A container is pinned to its
	 * project for life, so a dormant one is memory no other project can ever
	 * reach; and on a managed backend it holds **disk quota**, which is what
	 * actually bounds the fleet there and which the budget does not model at all.
	 * A create past that quota is refused, and the containers holding it may not
	 * have been wanted since last month.
	 *
	 * Rides the idle cron rather than taking one of its own: it is the same
	 * question one clock further out, the batch is bounded like every other pass,
	 * and members whose work reached no remote are excluded by the query, exactly
	 * as both idle planners exclude them.
	 */
	private async retireDormantContainers(): Promise<void> {
		const { db, docker } = this.deps;
		if (!(await docker.ping())) return;
		const { loadPoolMembers } = await import('./sandbox/pool-db');

		const dormant = await findDormantSuspendedMembers(
			db,
			CONTAINER_DORMANT_RETIRE_MIN,
			IDLE_STOP_BATCH_LIMIT,
		);
		let retired = 0;
		for (const member of dormant) {
			try {
				await withContainerLifecycleLock(member.project_id, async () => {
					// Re-read under the lock. A run that arrived between the scan and here
					// resumes this very container through the ladder's resume rung, and
					// destroying it underneath that run is the failure this guard exists
					// to prevent.
					if (this.pendingContainerStarts.has(member.project_id)) return;
					const fresh = await loadPoolMembers(db, member.project_id);
					const still = fresh.find((m) => m.id === member.container_id);
					if (!still || still.state !== 'suspended' || still.hasUnpushedCommits) return;

					// Through the shared executor, so the removal's wait for the backend
					// happens after this lock is released.
					retired += await executeRetirementPlan(
						this.buildContainerDeps(),
						{ id: member.project_id, slug: member.slug, team_id: member.team_id },
						{ suspend: [], destroy: [member.container_id] },
						{ reason: 'dormant' },
					);
				});
			} catch (err) {
				log.error(
					`Dormant container retirement failed for project ${ref(member.slug, member.project_id)}:`,
					err,
				);
			}
		}
		if (retired > 0) {
			log.info(
				`Retired ${retired} dormant container(s) whose projects had been quiet for over a week`,
			);
		}
	}

	/**
	 * Destroy containers this instance created that no project references any
	 * more. Boot fails every in-flight run and never reattaches, so a crash, a
	 * hard kill or a lost provider response strands containers with no owner -
	 * harmless on local Docker, but billed for as long as nobody looks on a
	 * managed backend.
	 *
	 * The live set is read from `projects` rather than from the engine, so a
	 * container is only ever destroyed when Hezo itself has forgotten it.
	 */
	/**
	 * `atStartup` skips the wait for a second sighting. See
	 * {@link reconcileOnStartup} for why that is safe there and nowhere else.
	 */
	private async reapOrphanedContainers(opts: { atStartup?: boolean } = {}): Promise<void> {
		const { db, docker } = this.deps;
		if (!(await docker.ping())) {
			log.debug('Container engine not reachable; skipping orphan sweep');
			return;
		}
		const { reapOrphanedContainers } = await import('./sandbox/orphan-reaper');
		const { settleReapedContainerUptime } = await import('./sandbox/pool-db');
		const { getOrCreateInstanceId } = await import('./telemetry');
		const result = await reapOrphanedContainers(
			docker,
			await getOrCreateInstanceId(db, this.deps.dataDir),
			await containersInUse(db),
			this.suspectedOrphanContainers,
			{
				requireSecondSighting: !opts.atStartup,
				// A removed orphan stops billing now, and a create that never answered
				// was billed from its request until this removal.
				onRemoved: (container) => settleReapedContainerUptime(db, container.Id, container.Names),
			},
		);
		// Carried to the next tick: a container is only destroyed once it has looked
		// orphaned twice running, which is what keeps a mid-provision container -
		// on the engine, not yet recorded anywhere - from being swept.
		this.suspectedOrphanContainers = result.suspected;
	}

	/**
	 * A container died: end the runs *that container* was carrying, and nothing
	 * else.
	 *
	 * Both halves are scoped to the same container and must stay that way. The
	 * in-process abort and the DB update describe one set of runs from two sides;
	 * scoping them differently either leaves a run executing against a row that
	 * reads `failed`, or fails a row whose exec is still streaming.
	 */
	private async handleContainerTransition(transition: ContainerTransition): Promise<void> {
		const { projectId, projectSlug, teamId, containerId, oldStatus, newStatus } = transition;

		const reason =
			oldStatus === ContainerStatus.Running && newStatus !== null
				? OBSERVED_CONTAINER_EXIT_REASON[newStatus]
				: undefined;
		if (reason) {
			// Read before the cancel below takes these runs out of the registry. A run
			// this process drives decides its own retry from the reason it is aborted
			// with; only a row no driver holds is this pass's to retry.
			const driven = this.getLiveRunIds();
			this.cancelLiveRunsForContainer(projectId, containerId, reason);
			const failed = await failProjectRuns(
				this.buildContainerDeps(),
				projectId,
				projectSlug,
				teamId,
				reason,
				containerId,
			);
			if (CONTAINER_EXIT_SPENDS_LOST_RUN_STRIKE[reason]) {
				for (const run of failed.filter((r) => !driven.has(r.id))) {
					await spendLostRunStrike(this.deps.db, {
						runId: run.id,
						memberId: run.member_id,
						teamId: run.team_id,
						taskId: run.task_id,
					}).catch((e) => log.error(`Run ${run.id}: could not queue a lost-run retry:`, e));
				}
			}
			// Last, and only now: the runs that could still have been holding this
			// container are terminal, so a claim still standing belongs to none of
			// them. Ordered after the failure on purpose - asked any earlier, the
			// run it is checking for would still read `running` and the claim would
			// be kept for a run this transition is in the middle of ending.
			if (await releaseClaimIfRunGone(this.deps.db, containerId)) {
				log.info(
					`Released the claim on container ${ref(projectSlug, containerId.slice(0, 12))} — the run holding it had already ended`,
				);
			}
		}
	}

	/**
	 * Nightly database housekeeping. Deliberately narrow: refresh planner
	 * statistics (embedded only - PGlite has no auto-ANALYZE, so the indexes the
	 * hot queries need silently stop being chosen as an instance grows), and
	 * delete terminal wakeup rows past their retention window. Nothing here
	 * touches run logs, cost entries or audit history - those are the user's
	 * record, and reclaiming them stays an explicit operator action.
	 */
	private async runDbMaintenance(): Promise<void> {
		const { analyzeHotTables, sweepTerminalWakeups } = await import('./db-maintenance');
		const swept = await sweepTerminalWakeups(this.deps.db);
		if (swept > 0) log.debug(`Swept ${swept} terminal wakeup row(s)`);
		const analyzed = await analyzeHotTables(this.deps.db);
		if (analyzed > 0) log.debug(`Refreshed planner statistics on ${analyzed} table(s)`);
	}

	private async archiveInboxItems(): Promise<void> {
		const { archiveOldInboxItems } = await import('./inbox-archive');
		const count = await archiveOldInboxItems(this.deps.db, runtimeConfig().jobs.inboxRetentionDays);
		if (count > 0) {
			log.debug(`Archived ${count} inbox item(s)`);
		}
	}

	/**
	 * Kick the run-log compaction drain immediately, without waiting for the next
	 * cron tick — used by the manual trigger on the DB panel. Guarded under the
	 * same key as the cron so a manual kick and a scheduled tick never overlap;
	 * whichever holds the guard drains the backlog the active marker describes.
	 */
	kickLogCompaction(): void {
		void trackBackground(this.guarded('log-compaction', () => this.compactRunLogs()));
	}

	/**
	 * One drain tick of run-log maintenance. A no-op unless a pass is active (its
	 * marker set from the DB panel); otherwise it compacts a bounded slice of the
	 * backlog or rewrites the run-log tables, and clears the marker when the pass
	 * is done. See {@link ./log-compaction}.
	 */
	private async compactRunLogs(): Promise<void> {
		const { runLogCompactionTick } = await import('./log-compaction');
		await runLogCompactionTick(this.deps.db, {
			backend: this.deps.storageBackend ?? 'embedded',
		});
	}

	/**
	 * Keep connectors honest: renew the tokens that are about to lapse, and
	 * re-prove the hosted servers that carry no credential at all.
	 *
	 * Two legs, each in its own try/catch so one third party cannot stop the
	 * other running. They watch disjoint sets - the token leg reads
	 * `oauth_connections`, which is exactly why it was blind to a connector with
	 * no connection - and they differ on the master key: renewing decrypts, so it
	 * waits for an unlock, while probing decrypts nothing and runs regardless. A
	 * locked instance still learns that a public MCP has started demanding auth.
	 *
	 * The token leg is both halves of the same tick: a connection whose refresh
	 * succeeds has its `auth_error` cleared, so a provider blip that degraded
	 * twenty connectors un-degrades them here with no human action; one whose
	 * refresh fails has the reason recorded, which is what turns the connector
	 * `degraded` and lights the operator's project banner.
	 */
	private async sweepConnectorHealth(): Promise<void> {
		// Nothing to refresh while the vault is locked, and attempting it would log
		// a "could not decrypt refresh token" warning per candidate every 5 minutes
		// for as long as the instance stays locked.
		if (this.deps.masterKeyManager.getKey()) {
			try {
				const { refreshExpiringTokens } = await import('./oauth/token-resolver');
				await refreshExpiringTokens(
					{ db: this.deps.db, masterKeyManager: this.deps.masterKeyManager },
					{
						horizonMs: CONNECTOR_HEALTH_HORIZON_MS,
						limit: CONNECTOR_HEALTH_BATCH_LIMIT,
						concurrency: CONNECTOR_HEALTH_CONCURRENCY,
					},
				);
			} catch (e) {
				log.warn('connector token refresh sweep failed', { error: (e as Error).message });
			}
		}

		try {
			const { probeUnverifiedConnectors } = await import('./connectors/method-discovery');
			await probeUnverifiedConnectors(
				{ db: this.deps.db, masterKeyManager: this.deps.masterKeyManager },
				{
					limit: CONNECTOR_PROBE_BATCH_LIMIT,
					staleAfterMs: CONNECTOR_PROBE_INTERVAL_MS,
					concurrency: CONNECTOR_PROBE_CONCURRENCY,
				},
			);
		} catch (e) {
			log.warn('connector probe sweep failed', { error: (e as Error).message });
		}
	}

	/**
	 * Daily auto-update check. When the feature is enabled (supervised compiled
	 * binary) and a newer release exists that isn't already staged/downloading,
	 * download+verify+stage it so an operator "Install & restart" is instant. The
	 * status poll triggers the same idempotent helper, so a running instance
	 * usually stages well before this daily run.
	 */
	private async checkForUpdate(): Promise<void> {
		if (!isSupervisedWorker()) return;
		await ensureUpdateStaged(this.deps.dataDir, getLatestInfo);
	}

	/**
	 * Auto-install cron (opt-in via `--auto-install-updates` /
	 * `HEZO_AUTO_INSTALL_UPDATES`). When a downloaded-and-verified update is
	 * staged and no agent runs are in flight, gracefully restart onto it — the
	 * same shutdown-and-sentinel-exit path as the operator's "Install & restart".
	 * A busy instance defers to the next tick, so the install lands minutes after
	 * the instance goes idle. The instance comes back unlocked: the supervisor
	 * holds the in-memory unlock key across the restart and hands it to the
	 * relaunched worker (see `lib/unlock-handoff.ts`).
	 */
	private async autoInstallStagedUpdate(): Promise<void> {
		if (!(this.deps.isSupervisedWorker ?? isSupervisedWorker)()) return;
		const state = await readUpdateState(this.deps.dataDir);
		if (state.state !== UpdateState.Staged) return;
		if (this.runningTasks.size > 0) {
			log.info(
				`Deferring auto-install of update ${state.targetVersion}: ` +
					`${this.runningTasks.size} agent run(s) in flight`,
			);
			return;
		}
		log.info(`Auto-installing staged update ${state.targetVersion}; restarting`);
		await (this.deps.requestUpdateRestart ?? exitToApplyUpdate)();
	}

	/**
	 * Move each configured provider's pinned default model to the newest in its
	 * family. Best-effort: the service reports per-provider failures rather than
	 * throwing, so one unreachable provider cannot skip the rest.
	 */
	private async refreshModelPins(): Promise<void> {
		const result = await refreshModelPins(this.deps.db, this.deps.masterKeyManager);
		if (result.changed.length > 0) {
			log.info(`Model pins refreshed — ${result.changed.join(', ')}`);
		}
		if (result.skipped.length > 0) {
			log.info(`Model pins skipped — ${result.skipped.join(', ')}`);
		}
	}

	private async runTelemetry(): Promise<void> {
		const t = this.deps.telemetry;
		if (!t?.enabled) return;
		await reportTelemetry(this.deps.db, { endpoint: t.endpoint, dataDir: this.deps.dataDir });
	}
}
