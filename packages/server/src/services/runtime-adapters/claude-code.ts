import { join } from 'node:path';
import {
	AgentEffort,
	AgentRuntime,
	AiProvider,
	claudeCodeModelArg,
	claudeCodeProviderUsesCustomEndpoint,
	qualifiedMcpToolName,
} from '@hezo/shared';
import { claudeResultsUsage } from '../agent-stream-parser';
import { buildDocWriteGuardScript, DOC_WRITE_GUARD_FILENAME } from '../doc-write-guard';
import {
	buildClaudeCodeSettings,
	buildJudgeScriptForRuntime,
	CLAUDE_CODE_JUDGE_USAGE_BASENAME,
	JUDGE_SCRIPT_BASENAME,
	judgeModelForProvider,
} from '../stop-hook-prompt';
import type {
	McpDescriptor,
	McpHttpDescriptor,
	McpInjection,
	McpStdioDescriptor,
	RuntimeAdapter,
} from './types';

interface ClaudeHttpEntry {
	type: 'http';
	url: string;
	headers?: Record<string, string>;
}

interface ClaudeStdioEntry {
	type: 'stdio';
	command: string;
	args?: string[];
	env?: Record<string, string>;
}

type ClaudeServerEntry = ClaudeHttpEntry | ClaudeStdioEntry;

function buildHttpEntry(d: McpHttpDescriptor): ClaudeHttpEntry {
	const entry: ClaudeHttpEntry = { type: 'http', url: d.url };
	const headers: Record<string, string> = { ...(d.headers ?? {}) };
	if (d.bearerToken) headers.Authorization = `Bearer ${d.bearerToken}`;
	if (Object.keys(headers).length > 0) entry.headers = headers;
	return entry;
}

function buildStdioEntry(d: McpStdioDescriptor): ClaudeStdioEntry {
	const entry: ClaudeStdioEntry = { type: 'stdio', command: d.command };
	if (d.args?.length) entry.args = d.args;
	if (d.env && Object.keys(d.env).length > 0) entry.env = d.env;
	return entry;
}

/**
 * Claude Code phones home from several subsystems that ignore NO_PROXY (undici
 * fetch, the Sentry transport), so the telemetry it would otherwise send lands in
 * the MITM proxy at a host nobody is paying for. These switches turn that off for
 * every provider driving this CLI.
 *
 * `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` is not about noise: headless `claude -p`
 * waits a bounded time for still-running background agents and workflows and
 * then kills them, which ends Hezo's legitimately long background work. Zero lifts
 * that ceiling, leaving the wait bounded by the run's own container lifecycle. It
 * does not cover a background shell: measured on 2.1.238 and 2.1.280, a
 * `run_in_background` Bash command is still killed 5 s after the final turn,
 * with no marker on stderr and no setting to lift it. The stream parser logs
 * that kill from the CLI's task events.
 *
 * `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` (from 2.1.280) raises the 2,048-char
 * cap the CLI puts on an MCP server's `instructions` and on each tool
 * description. Hezo's own instructions run past that cap, so their tail never
 * reached the model; `runtime-adapters.test.ts` fails if they, or a Hezo tool
 * description, outgrow this value.
 */
export const CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH = 4096;

const CLAUDE_CODE_QUIET_ENV = {
	DISABLE_TELEMETRY: '1',
	DISABLE_ERROR_REPORTING: '1',
	DISABLE_AUTOUPDATER: '1',
	DISABLE_NON_ESSENTIAL_MODEL_CALLS: '1',
	DISABLE_BUG_COMMAND: '1',
	CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0',
	CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: String(CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH),
} as const;

/**
 * Claude Code's `--effort`, which it sends as `output_config.effort`. Measured on
 * 2.1.238 and 2.1.280: Opus 5 and 5.5 and the third-party models take every
 * value as given, Sonnet 4.6 clamps `xhigh` to `high`, and Haiku 4.5 drops the
 * field. There is no `minimal`: the CLI warns and falls back to the model's own
 * default, which is `high` or above, so Minimal maps to `low`. `xhigh` is left
 * out, since it sits between two levels Hezo already has and Sonnet cannot take
 * it.
 */
const CLAUDE_CODE_EFFORT: Record<AgentEffort, string> = {
	[AgentEffort.Minimal]: 'low',
	[AgentEffort.Low]: 'low',
	[AgentEffort.Medium]: 'medium',
	[AgentEffort.High]: 'high',
	[AgentEffort.Max]: 'max',
};

export const claudeCodeAdapter: RuntimeAdapter = {
	capabilities: {
		transport: 'streamable-http',
		bearerTokenStorage: 'inline',
		requiresHomeDir: true,
	},
	constantEnv: CLAUDE_CODE_QUIET_ENV,
	// The native flag, and no prompt words: the CLI recognises only `ultrathink`,
	// which adds a note and leaves the effort on the wire unchanged, so the words
	// were a second lever that did nothing below Max. The flag, not
	// CLAUDE_CODE_EFFORT_LEVEL: the variable overrides the flag and, on a
	// third-party provider, reaches the Stop-hook judge too, while the flag leaves
	// the judge at its own fixed `high`. Subagents inherit it.
	applyEffort: (effort) => ({
		extraArgs: ['--effort', CLAUDE_CODE_EFFORT[effort]],
		extraEnv: [],
		promptDirective: '',
	}),
	// Even with the ceiling lifted, the CLI can still report that it terminated
	// unfinished background work - and it says so while exiting 0, as
	// "Background tasks still running after 600s; terminating."
	backgroundTerminationMarker: /Background tasks still running after .*?terminating/i,
	modelArg: claudeCodeModelArg,
	// The stream counts every call the CLI makes but none its Stop hook's own
	// processes make, so the judge's checks are read from the file its script
	// keeps and added to the run's usage.
	offStreamUsage: {
		holds: 'extra',
		async read({ files, onError }) {
			try {
				if (!(await files.exists(CLAUDE_CODE_JUDGE_USAGE_BASENAME))) return null;
				return claudeResultsUsage(await files.read(CLAUDE_CODE_JUDGE_USAGE_BASENAME));
			} catch (e) {
				onError(`failed to read the completeness judge's usage: ${(e as Error).message}`);
				return null;
			}
		},
		async scrub(files) {
			await files.remove(CLAUDE_CODE_JUDGE_USAGE_BASENAME);
		},
	},
	staticEnvValue(key, value, ctx) {
		// On a third-party Anthropic-compatible provider the subagent default should
		// follow the run's own model rather than a pinned constant, so a provider
		// model upgrade or a retired id needs no code change. The constant stays the
		// fallback when the run pins nothing.
		if (key !== 'CLAUDE_CODE_SUBAGENT_MODEL' || !ctx.runModel) return value;
		if (!claudeCodeProviderUsesCustomEndpoint(ctx.provider, AgentRuntime.ClaudeCode)) return value;
		return claudeCodeModelArg(ctx.provider, ctx.runModel);
	},
	credentialEnv(ctx) {
		const out: string[] = [];
		// A locally-hosted or managed provider's endpoint is per-install, so it rides
		// on the credential instead of a static table.
		if (ctx.baseUrl) {
			out.push(
				`ANTHROPIC_BASE_URL=${ctx.baseUrl}`,
				// These endpoints authenticate, when they authenticate at all, from
				// ANTHROPIC_AUTH_TOKEN. Claude Code prefers ANTHROPIC_API_KEY when both are
				// present, so a key inherited from the host environment would silently win
				// and be sent to someone else's server. Blank it explicitly.
				'ANTHROPIC_API_KEY=',
			);
		}
		// The CLI guesses a window for a model it does not recognise, and refuses a
		// prompt past the guess without sending it. A stated window replaces the
		// guess, and the CLI compacts against it as it would against its own.
		if (ctx.contextTokens) out.push(`CLAUDE_CODE_MAX_CONTEXT_TOKENS=${ctx.contextTokens}`);
		// One `Name: value` per line, the form the CLI reads.
		const headers = Object.entries(ctx.requestHeaders ?? {});
		if (headers.length > 0) {
			out.push(
				`ANTHROPIC_CUSTOM_HEADERS=${headers.map(([name, value]) => `${name}: ${value}`).join('\n')}`,
			);
		}
		if (ctx.requestBody) out.push(`CLAUDE_CODE_EXTRA_BODY=${JSON.stringify(ctx.requestBody)}`);
		return out;
	},
	build(descriptors: readonly McpDescriptor[], ctx): McpInjection {
		if (!ctx.hostHomeDir || !ctx.containerHomeDir) {
			throw new Error('claude-code mcp adapter requires hostHomeDir and containerHomeDir');
		}

		const mcpServers: Record<string, ClaudeServerEntry> = {};
		for (const d of descriptors) {
			mcpServers[d.name] = d.kind === 'http' ? buildHttpEntry(d) : buildStdioEntry(d);
		}

		// Claude Code's per-server `mcpServers` entry has no tool filter, so a
		// connector's method allowlist is expressed in the settings file as denials
		// of the withheld tools, addressed by their fully-qualified names.
		const deniedTools: string[] = [];
		for (const d of descriptors) {
			for (const tool of d.disabledTools ?? [])
				deniedTools.push(qualifiedMcpToolName(d.name, tool));
		}

		// Blocking doc-write guard, emitted only when the project actually has docs
		// to guard - with none, the settings file stays byte-identical to what it
		// was before the guard existed.
		const docSlugs = ctx.projectDocSlugs ?? [];
		const guardHostPath = join(ctx.hostHomeDir, DOC_WRITE_GUARD_FILENAME);
		const guardContainerPath = join(ctx.containerHomeDir, DOC_WRITE_GUARD_FILENAME);
		const guardCommand = docSlugs.length > 0 ? `node ${guardContainerPath}` : null;

		// The completeness judge, unless this invocation has none (`stopJudge`,
		// false for the CEO chat). The doc-write guard above is emitted either way:
		// it is a deterministic path match, unaffected by the judge.
		const stopJudge = ctx.stopJudge !== false;
		const judgeHostPath = join(ctx.hostHomeDir, JUDGE_SCRIPT_BASENAME);
		const judgeCommand = stopJudge
			? `node ${join(ctx.containerHomeDir, JUDGE_SCRIPT_BASENAME)}`
			: null;

		const settingsHostPath = join(ctx.hostHomeDir, 'settings.json');
		const settingsContainerPath = join(ctx.containerHomeDir, 'settings.json');
		const settingsContents = `${JSON.stringify(
			buildClaudeCodeSettings(deniedTools, guardCommand, judgeCommand),
			null,
			2,
		)}\n`;

		const cliArgs: string[] = ['--settings', settingsContainerPath];
		if (descriptors.length > 0) {
			cliArgs.push('--mcp-config', JSON.stringify({ mcpServers }), '--strict-mcp-config');
		}

		const files = [
			{
				hostPath: settingsHostPath,
				mode: 0o600,
				contents: settingsContents,
			},
		];
		if (guardCommand) {
			files.push({
				hostPath: guardHostPath,
				// Executed via `node <path>`, so it needs to be readable, not +x.
				mode: 0o600,
				contents: buildDocWriteGuardScript(docSlugs),
			});
		}
		if (stopJudge) {
			// The payload names no model, so the script carries the one to judge with.
			// This settings file is only written for a Claude Code run, so the runtime
			// is known: passing it keeps a credential switched onto Claude Code from
			// being judged as its provider's default CLI would be.
			const model = judgeModelForProvider(
				ctx.provider ?? AiProvider.Anthropic,
				ctx.runModel,
				AgentRuntime.ClaudeCode,
			);
			files.push({
				hostPath: judgeHostPath,
				mode: 0o700,
				contents: buildJudgeScriptForRuntime(AgentRuntime.ClaudeCode, model) ?? '',
			});
		}

		return { cliArgs, envEntries: [], files };
	},
};
