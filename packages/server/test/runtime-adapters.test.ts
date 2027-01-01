import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AgentEffort, AgentRuntime, AiProvider } from '@hezo/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import type { MasterKeyManager } from '../src/crypto/master-key';
import type { Db } from '../src/db/database';
import { mcpConventionLines } from '../src/mcp/mcp-reference';
import { registerTools } from '../src/mcp/tools';
import { combineRunUsage } from '../src/services/agent-runner';
import {
	applyEffortToRuntime,
	type McpDescriptor,
	RUNTIME_ADAPTERS,
	type RuntimeEnvContext,
	validateInjection,
} from '../src/services/runtime-adapters';
import { CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH } from '../src/services/runtime-adapters/claude-code';
import type { McpInjectionFile } from '../src/services/runtime-adapters/types';
import type { SandboxFiles } from '../src/services/sandbox/files';
import {
	CODEX_JUDGE_HOOK_TIMEOUT_SEC,
	STOP_HOOK_JUDGE_MODEL_ANTHROPIC,
	STOP_HOOK_JUDGE_MODEL_DEEPSEEK,
	STOP_HOOK_JUDGE_MODEL_KIMI,
	STOP_HOOK_JUDGE_MODEL_ZAI,
	STOP_HOOK_RULES,
} from '../src/services/stop-hook-prompt';

const HOME = '/workspace/.hezo/subscription/codex/run-1';
const URL = 'http://host.docker.internal:3000/mcp';
const TOKEN = 'jwt.body.signature';

const HEZO_DESCRIPTOR: McpDescriptor = {
	kind: 'http',
	name: 'hezo',
	url: URL,
	bearerToken: TOKEN,
};

describe('RUNTIME_ADAPTERS', () => {
	it('has an adapter for every AgentRuntime', () => {
		const runtimes = Object.values(AgentRuntime);
		expect(runtimes.length).toBeGreaterThan(0);
		for (const runtime of runtimes) {
			expect(RUNTIME_ADAPTERS[runtime]).toBeDefined();
		}
		expect(Object.keys(RUNTIME_ADAPTERS).sort()).toEqual([...runtimes].sort());
	});

	describe('STOP_HOOK_RULES deferral semantics', () => {
		it('admits closing a task when the gated tail is filed as a blocked_by follow-up', () => {
			expect(STOP_HOOK_RULES).toContain(
				'filing the deferred work as a SEPARATE task whose blocked_by_task_ids points at',
			);
			expect(STOP_HOOK_RULES).toContain('marking the current task terminal is fine');
		});

		it('still rejects an unguarded top-level task or close-while-deferring', () => {
			expect(STOP_HOOK_RULES).toContain('A new TOP-LEVEL task with NO such blocker edge');
			expect(STOP_HOOK_RULES).toContain('is still NOT an acceptable deferral');
		});

		it('rule 9 accepts the rule-3 structural routes as carrying an announced plan out', () => {
			// Executing an announced delegation via sub-tasks / blocked_by / self-comment
			// IS carrying it out — the plan-abandonment rule must not contradict rule 3's
			// legitimate deferral paths.
			expect(STOP_HOOK_RULES).toContain('structural routes rule 3 accepts');
		});

		it('rule 10 blocks a handoff that exists only in the final message', () => {
			// The final assistant text is delivered to no one — a handoff/@-mention
			// there must have been posted via create_comment or the stop is blocked.
			expect(STOP_HOOK_RULES).toContain('exists only in the final message');
		});

		it('rule 11 blocks closing while an inherited approval is still ungranted', () => {
			// A reviewer's own pass is not the ticket's final approval; an approval the
			// thread established as required (admin final approval / a named approver's
			// sign-off) must actually land before the ticket can close.
			expect(STOP_HOOK_RULES).toContain('approval requirement INHERITED from the thread');
			expect(STOP_HOOK_RULES).toContain('does NOT discharge a pending approval');
		});
	});

	it('every adapter produces a valid injection for a single Hezo descriptor', () => {
		for (const runtime of Object.values(AgentRuntime)) {
			const adapter = RUNTIME_ADAPTERS[runtime];
			const injection = adapter.build([HEZO_DESCRIPTOR], {
				hostHomeDir: adapter.capabilities.requiresHomeDir ? HOME : null,
				containerHomeDir: adapter.capabilities.requiresHomeDir ? HOME : null,
			});
			validateInjection(adapter, injection);
		}
	});
});

describe('claude-code adapter', () => {
	const adapter = RUNTIME_ADAPTERS[AgentRuntime.ClaudeCode];

	it('emits --mcp-config / --strict-mcp-config CLI flags with the right shape', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});

		expect(injection.envEntries).toEqual([]);
		expect(injection.cliArgs).toContain('--mcp-config');
		expect(injection.cliArgs).toContain('--strict-mcp-config');

		const blobIndex = injection.cliArgs.indexOf('--mcp-config') + 1;
		const blob = JSON.parse(injection.cliArgs[blobIndex]) as {
			mcpServers: Record<string, { type: string; url: string; headers?: Record<string, string> }>;
		};
		expect(blob.mcpServers.hezo.type).toBe('http');
		expect(blob.mcpServers.hezo.url).toBe(URL);
		expect(blob.mcpServers.hezo.headers?.Authorization).toBe(`Bearer ${TOKEN}`);
	});

	it('omits --mcp-config / --strict-mcp-config for an empty descriptor list but still emits --settings', () => {
		const injection = adapter.build([], { hostHomeDir: HOME, containerHomeDir: HOME });
		expect(injection.cliArgs).not.toContain('--mcp-config');
		expect(injection.cliArgs).not.toContain('--strict-mcp-config');
		expect(injection.cliArgs).toContain('--settings');
		// The settings file and the judge script it runs.
		expect(injection.files.map((f) => f.hostPath)).toEqual([
			`${HOME}/settings.json`,
			`${HOME}/stop-hook-judge.mjs`,
		]);
	});

	it('declares a home dir is required for the Stop-hook settings file', () => {
		expect(adapter.capabilities.requiresHomeDir).toBe(true);
		expect(adapter.capabilities.bearerTokenStorage).toBe('inline');
	});

	it('throws when no host home dir is provided', () => {
		expect(() =>
			adapter.build([HEZO_DESCRIPTOR], { hostHomeDir: null, containerHomeDir: null }),
		).toThrow(/hostHomeDir/);
	});

	it('writes settings.json with a Stop hook that runs the judge script written beside it', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});

		const file = injection.files[0];
		expect(file.hostPath).toBe(`${HOME}/settings.json`);
		expect(file.mode).toBe(0o600);

		const settings = JSON.parse(file.contents) as {
			hooks: { Stop: Array<{ hooks: Array<{ type: string; command: string; timeout: number }> }> };
		};
		expect(settings.hooks.Stop.length).toBe(1);
		expect(settings.hooks.Stop[0].hooks[0]).toEqual({
			type: 'command',
			command: `node ${HOME}/stop-hook-judge.mjs`,
			timeout: 120,
		});

		const script = injection.files[1];
		expect(script.hostPath).toBe(`${HOME}/stop-hook-judge.mjs`);
		expect(script.mode).toBe(0o700);
		expect(script.contents).toContain('quality gate');
		// The loop breaker, so a persistent verdict can't spin the same headless exec.
		expect(script.contents).toContain('input.stop_hook_active');
	});

	it('passes --settings pointing at the container path for the settings file', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});

		const settingsIndex = injection.cliArgs.indexOf('--settings');
		expect(settingsIndex).toBeGreaterThanOrEqual(0);
		expect(injection.cliArgs[settingsIndex + 1]).toBe(`${HOME}/settings.json`);
	});

	const judgeModelFor = (provider?: AiProvider, runModel?: string | null): string => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
			provider,
			runModel,
		});
		const script = injection.files.find((f) => f.hostPath.endsWith('stop-hook-judge.mjs'));
		const m = /const JUDGE_MODEL = ("(?:[^"\\]|\\.)*");/.exec(script?.contents ?? '');
		if (!m) throw new Error('expected the judge script to name its model');
		return JSON.parse(m[1]) as string;
	};

	it('picks a Stop-hook judge model the provider upstream actually serves', () => {
		// The judge call runs against the team's own upstream, so a non-Anthropic
		// Claude Code provider must get its own model id — otherwise the call 404s
		// and the hook fails open (the bug being fixed).
		expect(judgeModelFor(AiProvider.Anthropic)).toBe(STOP_HOOK_JUDGE_MODEL_ANTHROPIC);
		expect(judgeModelFor(AiProvider.DeepSeek)).toBe(STOP_HOOK_JUDGE_MODEL_DEEPSEEK);
		expect(judgeModelFor(AiProvider.ZAi)).toBe(STOP_HOOK_JUDGE_MODEL_ZAI);
	});

	it('falls back to the Anthropic judge model when no provider is supplied', () => {
		expect(judgeModelFor(undefined)).toBe(STOP_HOOK_JUDGE_MODEL_ANTHROPIC);
	});

	it('threads the run model into the judge for a third-party provider (no code change on upgrade)', () => {
		// A run pinned to a newer Moonshot flagship judges with THAT model, so the
		// hook survives a provider model upgrade without touching the constant.
		expect(judgeModelFor(AiProvider.Kimi, 'kimi-k3')).toBe('kimi-k3');
		// Anthropic still uses its stable Sonnet judge regardless of the run model.
		expect(judgeModelFor(AiProvider.Anthropic, 'claude-opus-4-8')).toBe(
			STOP_HOOK_JUDGE_MODEL_ANTHROPIC,
		);
	});
});

describe('codex adapter', () => {
	const adapter = RUNTIME_ADAPTERS[AgentRuntime.Codex];

	it('writes config.toml at <home>/config.toml with mode 0o600 and no inline bearer token', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});

		// The judge hook runs only with hook trust bypassed.
		expect(injection.cliArgs).toEqual(['--dangerously-bypass-hook-trust']);
		// 2 files: config.toml + stop-hook judge script
		expect(injection.files.length).toBe(2);
		const file = injection.files.find((f) => f.hostPath === `${HOME}/config.toml`);
		expect(file).toBeDefined();
		if (!file) throw new Error('config.toml not emitted');
		expect(file.mode).toBe(0o600);

		// TOML body assertions — string match keeps the test transport-agnostic.
		expect(file.contents).toContain('[mcp_servers.hezo]');
		expect(file.contents).toContain(`url = "${URL}"`);
		expect(file.contents).toContain('bearer_token_env_var = "HEZO_MCP_BEARER_TOKEN_HEZO"');
		expect(file.contents).not.toContain(TOKEN);
		expect(file.contents).not.toContain('Bearer ');

		// Bearer token rides on the env, not the file.
		expect(injection.envEntries).toEqual([`HEZO_MCP_BEARER_TOKEN_HEZO=${TOKEN}`]);
	});

	it('enables live web search ahead of every TOML table', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});
		const config = injection.files.find((f) => f.hostPath === `${HOME}/config.toml`);
		if (!config) throw new Error('config.toml not emitted');
		expect(config.contents).toContain('web_search = "live"');
		// Top-level keys must precede any [table] header or TOML parsing fails.
		expect(config.contents.indexOf('web_search')).toBeLessThan(config.contents.indexOf('['));
	});

	it("disables Codex's own account app tools, ahead of every TOML table", () => {
		// Codex exposes the apps connected to the signed-in ChatGPT account as tools
		// under a `codex_apps` namespace, beside the MCP servers Hezo configures.
		// They authenticate as that account rather than the project's connection, so
		// they 404 on the project's own resources - which reads to an agent as the
		// resource not existing, and cost two runs exactly that way. They are also
		// documented to bypass the sandboxed-command network proxy and its domain
		// allowlist, so they are an uncontrolled egress path on top.
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});
		const config = injection.files.find((f) => f.hostPath === `${HOME}/config.toml`);
		if (!config) throw new Error('config.toml not emitted');
		expect(config.contents).toContain('features.apps = false');
		// Same ordering constraint as web_search: a top-level key after a [table]
		// header is a TOML parse error, which would break every Codex run.
		expect(config.contents.indexOf('features.apps')).toBeLessThan(config.contents.indexOf('['));
		// It must not disturb the MCP server tree, which is what Hezo's own tools
		// and every connector ride in on.
		expect(config.contents).toContain('[mcp_servers.hezo]');
	});

	it('raises the background-terminal ceiling (top-level) and per-MCP-server timeouts', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});
		const config = injection.files.find((f) => f.hostPath === `${HOME}/config.toml`);
		if (!config) throw new Error('config.toml not emitted');
		// The direct analog of CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS (default 300000).
		expect(config.contents).toContain('background_terminal_max_timeout = 3600000');
		// Must stay a top-level key: before the first [table] header.
		expect(config.contents.indexOf('background_terminal_max_timeout')).toBeLessThan(
			config.contents.indexOf('['),
		);
		// Per-server tool + startup ceilings (defaults 300s / 30s).
		expect(config.contents).toContain('tool_timeout_sec = 1800');
		expect(config.contents).toContain('startup_timeout_sec = 120');
	});

	it('throws when no host home dir is provided', () => {
		expect(() =>
			adapter.build([HEZO_DESCRIPTOR], { hostHomeDir: null, containerHomeDir: null }),
		).toThrow(/hostHomeDir/);
	});

	it("requires Hezo's own server, switches plugins off, and leaves connectors optional", () => {
		// Without `required`, Codex gives a server about 1 s before the first model
		// request, so a slow start left the run with no Hezo tools and said nothing.
		const connector = { ...HEZO_DESCRIPTOR, name: 'linear', url: 'https://mcp.linear.app/mcp' };
		const injection = adapter.build([HEZO_DESCRIPTOR, connector], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});
		const toml = injection.files.find((f) => f.hostPath === `${HOME}/config.toml`)?.contents ?? '';
		const hezo = toml.slice(
			toml.indexOf('[mcp_servers.hezo]'),
			toml.indexOf('[mcp_servers.linear]'),
		);
		const linear = toml.slice(toml.indexOf('[mcp_servers.linear]'));
		expect(hezo).toContain('required = true');
		expect(linear.split('[[hooks.Stop]]')[0]).not.toContain('required');
		// A top-level key, so it precedes every table. It stops a 98 MB plugin
		// clone into each fresh CODEX_HOME.
		expect(toml.indexOf('features.plugins = false')).toBeLessThan(toml.indexOf('[mcp_servers'));
	});

	it('still emits the Stop hook + judge script even with an empty descriptor list', () => {
		const injection = adapter.build([], { hostHomeDir: HOME, containerHomeDir: HOME });
		expect(injection.cliArgs).toEqual(['--dangerously-bypass-hook-trust']);
		expect(injection.envEntries).toEqual([]);
		expect(injection.files.length).toBe(2);
		const config = injection.files.find((f) => f.hostPath === `${HOME}/config.toml`);
		const script = injection.files.find((f) => f.hostPath === `${HOME}/stop-hook-judge.mjs`);
		expect(config?.contents).toContain('[[hooks.Stop]]');
		expect(script?.contents).toContain('quality gate');
	});

	it('emits a Stop hook entry pointing at the judge script with the right shape', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});
		const config = injection.files.find((f) => f.hostPath === `${HOME}/config.toml`);
		expect(config?.contents).toContain('[[hooks.Stop]]');
		expect(config?.contents).toContain('[[hooks.Stop.hooks]]');
		expect(config?.contents).toContain('type = "command"');
		expect(config?.contents).toContain(`command = "node ${HOME}/stop-hook-judge.mjs"`);
	});

	it('writes the judge script at <home>/stop-hook-judge.mjs with mode 0o700 and the rule body', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});
		const script = injection.files.find((f) => f.hostPath === `${HOME}/stop-hook-judge.mjs`);
		expect(script).toBeDefined();
		if (!script) throw new Error('judge script not emitted');
		expect(script.mode).toBe(0o700);
		expect(script.contents).toContain('quality gate');
		expect(script.contents).toContain('last_assistant_message');
		expect(script.contents).toContain("spawn('codex'");
	});

	it('gives the judge hook long enough for a codex exec turn', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});
		const config = injection.files.find((f) => f.hostPath === `${HOME}/config.toml`);
		expect(config?.contents).toContain(`timeout = ${CODEX_JUDGE_HOOK_TIMEOUT_SEC}`);
	});

	it('omits the bearer env entry when the descriptor has no token', () => {
		const injection = adapter.build([{ kind: 'http', name: 'hezo', url: URL }], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});
		expect(injection.envEntries).toEqual([]);
		const config = injection.files.find((f) => f.hostPath === `${HOME}/config.toml`);
		expect(config?.contents).not.toContain('bearer_token_env_var');
	});

	it("carries a hosted connector's placeholder header under http_headers, the key Codex reads", () => {
		// Connector auth never travels as `bearerToken` - `loadConnectorDescriptors`
		// emits it as a header - so this is the shape every OAuth / API-key
		// connector takes through this adapter. Under any other key Codex drops it
		// silently and the server 401s inside the container.
		const injection = adapter.build(
			[
				HEZO_DESCRIPTOR,
				{
					kind: 'http',
					name: 'ibkr',
					url: 'https://api.example.com/v1/mcp',
					headers: { Authorization: 'Bearer __HEZO_SECRET_MCP_IBKR__' },
				},
			],
			{ hostHomeDir: HOME, containerHomeDir: HOME },
		);
		const config = injection.files.find((f) => f.hostPath === `${HOME}/config.toml`);
		if (!config) throw new Error('config.toml not emitted');
		expect(config.contents).toContain('[mcp_servers.ibkr]');
		expect(config.contents).toContain(
			'http_headers = { Authorization = "Bearer __HEZO_SECRET_MCP_IBKR__" }',
		);
		expect(config.contents).not.toMatch(/^headers = /m);
		// Only the hezo server carries a bearer token; the connector adds no env entry.
		expect(injection.envEntries).toEqual([`HEZO_MCP_BEARER_TOKEN_HEZO=${TOKEN}`]);
	});

	it('handles multiple descriptors with distinct env var names per server', () => {
		const injection = adapter.build(
			[
				{ kind: 'http', name: 'hezo', url: URL, bearerToken: 't1' },
				{ kind: 'http', name: 'extras', url: 'http://other/mcp', bearerToken: 't2' },
			],
			{ hostHomeDir: HOME, containerHomeDir: HOME },
		);
		expect(injection.envEntries).toEqual([
			'HEZO_MCP_BEARER_TOKEN_HEZO=t1',
			'HEZO_MCP_BEARER_TOKEN_EXTRAS=t2',
		]);
		const config = injection.files.find((f) => f.hostPath === `${HOME}/config.toml`);
		expect(config?.contents).toContain('[mcp_servers.hezo]');
		expect(config?.contents).toContain('[mcp_servers.extras]');
	});
});

describe('antigravity adapter', () => {
	const adapter = RUNTIME_ADAPTERS[AgentRuntime.Antigravity];

	function homeFile(injection: ReturnType<typeof adapter.build>, rel: string) {
		return (injection.homeConfigFiles ?? []).find((f) => f.relativePath === rel);
	}

	it('writes its config into the container HOME (no per-run mount, no CLI args)', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: null,
			containerHomeDir: null,
		});
		// agy reads only $HOME/.gemini, so nothing rides argv/env or the per-run
		// subscription dir - the two config files go to the run-user's real home.
		expect(injection.cliArgs).toEqual([]);
		expect(injection.envEntries).toEqual([]);
		expect(injection.files).toEqual([]);
		expect(injection.homeConfigFiles?.length).toBe(2);
	});

	it('writes the modelProvider marker at .gemini/antigravity-cli/settings.json (0o600)', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: null,
			containerHomeDir: null,
		});
		const settings = homeFile(injection, '.gemini/antigravity-cli/settings.json');
		expect(settings).toBeDefined();
		if (!settings) throw new Error('settings marker not emitted');
		expect(settings.mode).toBe(0o600);
		expect(settings.scrubAfterRun).toBeFalsy();
		expect(JSON.parse(settings.contents)).toEqual({ modelProvider: 'gemini' });
	});

	it('writes the MCP server map at .gemini/config/mcp_config.json with serverUrl + bearer, scrubbed after', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: null,
			containerHomeDir: null,
		});
		const mcp = homeFile(injection, '.gemini/config/mcp_config.json');
		expect(mcp).toBeDefined();
		if (!mcp) throw new Error('mcp_config.json not emitted');
		expect(mcp.mode).toBe(0o600);
		// Carries the per-run agent JWT, so it must be scrubbed after the run.
		expect(mcp.scrubAfterRun).toBe(true);
		const parsed = JSON.parse(mcp.contents) as {
			mcpServers: Record<string, { serverUrl: string; headers?: Record<string, string> }>;
		};
		// agy speaks streamable HTTP at `serverUrl` and sends the header from `headers`.
		expect(parsed.mcpServers.hezo.serverUrl).toBe(URL);
		expect(parsed.mcpServers.hezo.headers?.Authorization).toBe(`Bearer ${TOKEN}`);
	});

	it('emits an empty mcpServers map when there are no descriptors', () => {
		const injection = adapter.build([], { hostHomeDir: null, containerHomeDir: null });
		const mcp = homeFile(injection, '.gemini/config/mcp_config.json');
		const parsed = JSON.parse(mcp?.contents ?? '{}') as { mcpServers: Record<string, unknown> };
		expect(parsed.mcpServers).toEqual({});
	});

	it('maps the 5-level effort ladder onto agy’s three --effort values', () => {
		const eff = (e: AgentEffort) => adapter.applyEffort?.(e)?.extraArgs;
		expect(eff(AgentEffort.Minimal)).toEqual(['--effort', 'low']);
		expect(eff(AgentEffort.Low)).toEqual(['--effort', 'low']);
		expect(eff(AgentEffort.Medium)).toEqual(['--effort', 'medium']);
		expect(eff(AgentEffort.High)).toEqual(['--effort', 'high']);
		expect(eff(AgentEffort.Max)).toEqual(['--effort', 'high']);
	});

	it('ships no completeness judge (none is wired for agy)', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: null,
			containerHomeDir: null,
		});
		// No judge script anywhere - not in files, not in home config.
		expect(injection.files).toEqual([]);
		const anyJudge = (injection.homeConfigFiles ?? []).some((f) =>
			f.contents.includes('quality gate'),
		);
		expect(anyJudge).toBe(false);
	});
});

describe('validateInjection', () => {
	const codex = RUNTIME_ADAPTERS[AgentRuntime.Codex];

	it('rejects a non-absolute file path', () => {
		expect(() =>
			validateInjection(codex, {
				cliArgs: [],
				envEntries: ['HEZO_MCP_BEARER_TOKEN_HEZO=x'],
				files: [{ hostPath: 'config.toml', mode: 0o600, contents: '[mcp_servers.hezo]\nurl="x"' }],
			}),
		).toThrow(/absolute/);
	});

	it('rejects duplicate env keys', () => {
		expect(() =>
			validateInjection(codex, {
				cliArgs: [],
				envEntries: ['A=1', 'A=2'],
				files: [],
			}),
		).toThrow(/duplicates/);
	});

	it('rejects an inlined bearer token when adapter declares env-var storage', () => {
		expect(() =>
			validateInjection(codex, {
				cliArgs: [],
				envEntries: [],
				files: [
					{
						hostPath: '/tmp/config.toml',
						mode: 0o600,
						contents: 'Authorization = "Bearer jwt.body.signature"',
					},
				],
			}),
		).toThrow(/inlined a bearer token/);
	});

	// Every adapter that stores bearers in env, so a new one inherits the cases
	// below rather than needing them written again.
	const envVarAdapters = Object.entries(RUNTIME_ADAPTERS).filter(
		([, a]) => a.capabilities.bearerTokenStorage === 'env-var',
	);

	it('covers more than one env-var adapter', () => {
		expect(envVarAdapters.length).toBeGreaterThan(1);
	});

	for (const [runtime, adapter] of envVarAdapters) {
		// A connector's Authorization header is a placeholder by design; the egress
		// proxy substitutes the value at request time. Reading it as an inlined
		// token failed every run on these runtimes for any project with a
		// bearer-auth MCP connector.
		it(`accepts a secret placeholder in a rendered header (${runtime})`, () => {
			expect(() =>
				validateInjection(adapter, {
					cliArgs: [],
					envEntries: [],
					files: [
						{
							hostPath: '/tmp/config.toml',
							mode: 0o600,
							contents: 'Authorization = "Bearer __HEZO_SECRET_NOTION_TOKEN__"',
						},
					],
				}),
			).not.toThrow();
		});

		it(`still rejects a real token alongside a placeholder (${runtime})`, () => {
			expect(() =>
				validateInjection(adapter, {
					cliArgs: [],
					envEntries: [],
					files: [
						{
							hostPath: '/tmp/config.toml',
							mode: 0o600,
							contents: 'a = "Bearer __HEZO_SECRET_NOTION_TOKEN__"\nb = "Bearer sk-live-abcdefgh"',
						},
					],
				}),
			).toThrow(/inlined a bearer token/);
		});
	}

	it('rejects a file mode that is zero or out of range', () => {
		for (const mode of [0, 0o1000]) {
			expect(() =>
				validateInjection(codex, {
					cliArgs: [],
					envEntries: [],
					files: [{ hostPath: '/tmp/c.toml', mode, contents: 'x' }],
				}),
			).toThrow(/mode out of range/);
		}
	});

	it('rejects an empty file', () => {
		expect(() =>
			validateInjection(codex, {
				cliArgs: [],
				envEntries: [],
				files: [{ hostPath: '/tmp/c.toml', mode: 0o600, contents: '' }],
			}),
		).toThrow(/empty/);
	});

	it('rejects an env entry that is not KEY=VALUE', () => {
		expect(() =>
			validateInjection(codex, {
				cliArgs: [],
				envEntries: ['NOEQUALS'],
				files: [],
			}),
		).toThrow(/KEY=VALUE/);
	});

	it('accepts a well-formed injection', () => {
		expect(() =>
			validateInjection(codex, {
				cliArgs: [],
				envEntries: ['HEZO_MCP_BEARER_TOKEN_HEZO=tok'],
				files: [{ hostPath: '/tmp/c.toml', mode: 0o600, contents: 'url = "x"' }],
			}),
		).not.toThrow();
	});
});

describe('opencode adapter', () => {
	const adapter = RUNTIME_ADAPTERS[AgentRuntime.OpenCode];

	it('declares inline bearer storage and a required home dir', () => {
		expect(adapter.capabilities.requiresHomeDir).toBe(true);
		expect(adapter.capabilities.bearerTokenStorage).toBe('inline');
	});

	it('throws when no host home dir is provided', () => {
		expect(() =>
			adapter.build([HEZO_DESCRIPTOR], { hostHomeDir: null, containerHomeDir: null }),
		).toThrow(/hostHomeDir/);
	});

	it('turns off the audit that stalls OpenCode installing its plugin package', () => {
		// With the audit on, the first run on a new container, and every run in a
		// repository carrying `.opencode`, stands still until a 2 GB container kills
		// it. The install happens with or without connectors, so the switch does too.
		for (const descriptors of [[HEZO_DESCRIPTOR], []]) {
			const { envEntries } = adapter.build(descriptors, {
				hostHomeDir: HOME,
				containerHomeDir: HOME,
			});
			expect(envEntries).toContain('npm_config_audit=false');
		}
	});

	it('writes opencode.json with a remote MCP server and points OPENCODE_CONFIG at it', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});

		expect(injection.cliArgs).toEqual([]);
		expect(injection.envEntries).toContain(`OPENCODE_CONFIG=${HOME}/opencode.json`);
		expect(injection.files.length).toBe(1);
		const file = injection.files[0];
		expect(file.hostPath).toBe(`${HOME}/opencode.json`);
		expect(file.mode).toBe(0o600);

		const config = JSON.parse(file.contents) as {
			mcp: Record<
				string,
				{ type: string; url: string; enabled: boolean; headers?: Record<string, string> }
			>;
		};
		expect(config.mcp.hezo.type).toBe('remote');
		expect(config.mcp.hezo.url).toBe(URL);
		expect(config.mcp.hezo.enabled).toBe(true);
		expect(config.mcp.hezo.headers?.Authorization).toBe(`Bearer ${TOKEN}`);
	});

	it('raises the per-MCP-server request timeout well above the 5s default', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});
		const config = JSON.parse(injection.files[0].contents) as {
			mcp: Record<string, { timeout: number }>;
		};
		// OpenCode's `mcp.<name>.timeout` defaults to 5000ms — any tool call slower
		// than 5s fails. We stamp a generous 10-minute ceiling instead.
		expect(config.mcp.hezo.timeout).toBe(600_000);
	});

	it('emits NO Stop-hook judge script (OpenCode has no in-process block-and-continue hook)', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: HOME,
			containerHomeDir: HOME,
		});
		expect(injection.files.some((f) => f.hostPath.endsWith('stop-hook-judge.mjs'))).toBe(false);
		expect(injection.files.every((f) => !f.contents.includes('quality gate'))).toBe(true);
	});

	it('omits the mcp block entirely for an empty descriptor list', () => {
		const injection = adapter.build([], { hostHomeDir: HOME, containerHomeDir: HOME });
		const config = JSON.parse(injection.files[0].contents) as { mcp?: unknown };
		expect(config.mcp).toBeUndefined();
	});

	// OpenCode has no reasoning flag or env var, so the run's effort is written
	// onto its model here. The map key is the UNQUALIFIED id: `--model` takes
	// `openrouter/<id>`, the config map does not, and a config keyed on the
	// qualified form silently configures nothing.
	const reasoningOf = (ctx: Parameters<typeof adapter.build>[1]) =>
		(
			JSON.parse(adapter.build([HEZO_DESCRIPTOR], ctx).files[0].contents) as {
				provider?: Record<string, { models: Record<string, { options: unknown }> }>;
			}
		).provider;

	it('writes the run effort as reasoning.effort on the run model', () => {
		expect(
			reasoningOf({
				hostHomeDir: HOME,
				containerHomeDir: HOME,
				provider: AiProvider.OpenRouter,
				runModel: 'deepseek/deepseek-v3.2',
				effort: AgentEffort.Max,
			}),
		).toEqual({
			openrouter: {
				models: { 'deepseek/deepseek-v3.2': { options: { reasoning: { effort: 'max' } } } },
			},
		});
	});

	it('keys the Requesty reasoning block on the managed policy id', () => {
		expect(
			reasoningOf({
				hostHomeDir: HOME,
				containerHomeDir: HOME,
				provider: AiProvider.Requesty,
				runModel: 'requesty/claude-sonnet-4-5',
				effort: AgentEffort.High,
			}),
		).toEqual({
			requesty: {
				models: { 'claude-sonnet-4-5': { options: { reasoning: { effort: 'high' } } } },
			},
		});
	});

	it('strips the opencode provider prefix off an already-qualified model id', () => {
		expect(
			reasoningOf({
				hostHomeDir: HOME,
				containerHomeDir: HOME,
				provider: AiProvider.OpenRouter,
				runModel: 'openrouter/deepseek/deepseek-v3.2',
				effort: AgentEffort.Medium,
			}),
		).toEqual({
			openrouter: {
				models: { 'deepseek/deepseek-v3.2': { options: { reasoning: { effort: 'medium' } } } },
			},
		});
	});

	it("keys OpenRouter's own router on its native id, not with the author stripped", () => {
		// `openrouter/auto` is a native OpenRouter id whose author is `openrouter`.
		// Keyed `auto`, the block configured nothing and the run went upstream as `auto`.
		expect(
			reasoningOf({
				hostHomeDir: HOME,
				containerHomeDir: HOME,
				provider: AiProvider.OpenRouter,
				runModel: 'openrouter/auto',
				effort: AgentEffort.High,
			}),
		).toEqual({
			openrouter: {
				models: { 'openrouter/auto': { options: { reasoning: { effort: 'high' } } } },
			},
		});
	});

	it('never asks for no reasoning, even at the lowest effort', () => {
		const provider = reasoningOf({
			hostHomeDir: HOME,
			containerHomeDir: HOME,
			provider: AiProvider.OpenRouter,
			runModel: 'deepseek/deepseek-v3.2',
			effort: AgentEffort.Minimal,
		});
		expect(provider?.openrouter.models['deepseek/deepseek-v3.2'].options).toEqual({
			reasoning: { effort: 'minimal' },
		});
	});

	it('omits the provider block when the run pins no model', () => {
		// OpenCode's models map has no wildcard key, so there is nothing to key the
		// block on — configuring a guessed model would target one the run is not using.
		expect(
			reasoningOf({
				hostHomeDir: HOME,
				containerHomeDir: HOME,
				provider: AiProvider.OpenRouter,
				effort: AgentEffort.High,
			}),
		).toBeUndefined();
	});

	it('omits the provider block for a provider OpenCode does not address', () => {
		expect(
			reasoningOf({
				hostHomeDir: HOME,
				containerHomeDir: HOME,
				provider: AiProvider.Anthropic,
				runModel: 'claude-sonnet-4-5',
				effort: AgentEffort.High,
			}),
		).toBeUndefined();
	});

	it('omits the provider block when no effort was resolved', () => {
		expect(
			reasoningOf({
				hostHomeDir: HOME,
				containerHomeDir: HOME,
				provider: AiProvider.OpenRouter,
				runModel: 'deepseek/deepseek-v3.2',
			}),
		).toBeUndefined();
	});

	it('renders a local (stdio) MCP server with its command array and environment', () => {
		const stdio: McpDescriptor = {
			kind: 'stdio',
			name: 'local-srv',
			command: '/usr/bin/srv',
			args: ['--port', '7'],
			env: { TOKEN: 'x' },
		};
		const injection = adapter.build([stdio], { hostHomeDir: HOME, containerHomeDir: HOME });
		const config = JSON.parse(injection.files[0].contents) as {
			mcp: Record<
				string,
				{ type: string; command: string[]; enabled: boolean; environment?: Record<string, string> }
			>;
		};
		expect(config.mcp['local-srv']).toEqual({
			type: 'local',
			command: ['/usr/bin/srv', '--port', '7'],
			enabled: true,
			timeout: 600_000,
			environment: { TOKEN: 'x' },
		});
	});

	it('omits headers and environment when none are provided', () => {
		const http: McpDescriptor = { kind: 'http', name: 'bare', url: URL };
		const injection = adapter.build([http], { hostHomeDir: HOME, containerHomeDir: HOME });
		const config = JSON.parse(injection.files[0].contents) as {
			mcp: Record<string, { headers?: unknown }>;
		};
		expect(config.mcp.bare.headers).toBeUndefined();
	});
});

describe('grok adapter', () => {
	const adapter = RUNTIME_ADAPTERS[AgentRuntime.Grok];
	const GROK_HOME = '/workspace/.hezo/subscription/grok/run-1';

	it('declares inline bearer storage and a required home dir', () => {
		expect(adapter.capabilities.requiresHomeDir).toBe(true);
		expect(adapter.capabilities.bearerTokenStorage).toBe('inline');
	});

	it('throws when no host home dir is provided', () => {
		expect(() =>
			adapter.build([HEZO_DESCRIPTOR], { hostHomeDir: null, containerHomeDir: null }),
		).toThrow(/hostHomeDir/);
	});

	it('writes config.toml with an [mcp_servers.*] http block + inline bearer header and auto_update=false', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: GROK_HOME,
			containerHomeDir: GROK_HOME,
		});

		// GROK_HOME is set via the home-mount env entry by the runner, not the
		// adapter; the adapter only writes config.toml + the debug flag (added by
		// the runner). It carries no cliArgs/envEntries of its own.
		expect(injection.cliArgs).toEqual([]);
		expect(injection.envEntries).toEqual([]);
		expect(injection.files.length).toBe(1);
		const file = injection.files[0];
		expect(file.hostPath).toBe(`${GROK_HOME}/config.toml`);
		expect(file.mode).toBe(0o600);

		expect(file.contents).toContain('[mcp_servers.hezo]');
		expect(file.contents).toContain(`url = "${URL}"`);
		expect(file.contents).toContain('enabled = true');
		expect(file.contents).toContain('[mcp_servers.hezo.headers]');
		expect(file.contents).toContain(`Authorization = "Bearer ${TOKEN}"`);
		expect(file.contents).toContain('[cli]\nauto_update = false');
		// Slow-starting MCP servers get more than the 30s default startup handshake,
		// and long foreground shell commands more than the 120s default before Grok
		// auto-backgrounds them.
		expect(file.contents).toContain('startup_timeout_sec = 120');
		expect(file.contents).toContain('[toolset.bash]\ntimeout_secs = 3600');
	});

	it('emits NO Stop-hook judge script (Grok Stop hooks are passive — fail-open like OpenCode)', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			hostHomeDir: GROK_HOME,
			containerHomeDir: GROK_HOME,
		});
		expect(injection.files.some((f) => f.hostPath.endsWith('stop-hook-judge.mjs'))).toBe(false);
		expect(injection.files.every((f) => !f.contents.includes('quality gate'))).toBe(true);
	});

	it('renders a stdio MCP server with command/args and an [mcp_servers.*.env] sub-table', () => {
		const stdio: McpDescriptor = {
			kind: 'stdio',
			name: 'local-srv',
			command: '/usr/bin/srv',
			args: ['--port', '7'],
			env: { TOKEN: 'x' },
		};
		const injection = adapter.build([stdio], {
			hostHomeDir: GROK_HOME,
			containerHomeDir: GROK_HOME,
		});
		const contents = injection.files[0].contents;
		expect(contents).toContain('[mcp_servers.local-srv]');
		expect(contents).toContain('command = "/usr/bin/srv"');
		expect(contents).toContain('args = ["--port", "7"]');
		expect(contents).toContain('[mcp_servers.local-srv.env]');
		expect(contents).toContain('TOKEN = "x"');
	});

	it('still writes [cli] auto_update=false with an empty descriptor list', () => {
		const injection = adapter.build([], { hostHomeDir: GROK_HOME, containerHomeDir: GROK_HOME });
		expect(injection.files[0].contents).toContain('[cli]\nauto_update = false');
		expect(injection.files[0].contents).not.toContain('[mcp_servers.');
	});
});

describe('kimi adapter', () => {
	const adapter = RUNTIME_ADAPTERS[AgentRuntime.Kimi];
	const KIMI_HOME = '/workspace/.hezo/subscription/kimi-code/run-1';
	const HOMES = { hostHomeDir: KIMI_HOME, containerHomeDir: KIMI_HOME };

	const readJson = (contents: string): { mcpServers: Record<string, Record<string, unknown>> } =>
		JSON.parse(contents) as { mcpServers: Record<string, Record<string, unknown>> };
	// Typed as the real injection file rather than a hand-narrowed shape: callers
	// read `mode` and `contents` off the result, which the narrower type hid.
	const fileNamed = (injection: { files: readonly McpInjectionFile[] }, name: string) =>
		injection.files.find((f) => f.hostPath.endsWith(name));

	it('declares env-var bearer storage and a required home dir', () => {
		// env-var (not inline) because Kimi Code natively supports
		// `bearerTokenEnvVar`; validateInjection then enforces no token in a file.
		expect(adapter.capabilities.requiresHomeDir).toBe(true);
		expect(adapter.capabilities.bearerTokenStorage).toBe('env-var');
	});

	it('throws when no host home dir is provided', () => {
		expect(() =>
			adapter.build([HEZO_DESCRIPTOR], { hostHomeDir: null, containerHomeDir: null }),
		).toThrow(/hostHomeDir/);
	});

	it('writes mcp.json referencing the bearer by env var, never inlining the token', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], HOMES);

		// There is no --mcp-config flag; $KIMI_CODE_HOME is the only isolation
		// mechanism, so the adapter contributes no CLI args.
		expect(injection.cliArgs).toEqual([]);

		const mcp = fileNamed(injection, 'mcp.json');
		expect(mcp).toBeDefined();
		expect(mcp?.mode).toBe(0o600);
		const parsed = readJson(mcp?.contents ?? '');
		expect(parsed.mcpServers.hezo.url).toBe(URL);
		expect(parsed.mcpServers.hezo.bearerTokenEnvVar).toBe('HEZO_MCP_BEARER_TOKEN_HEZO');
		expect(mcp?.contents).not.toContain(TOKEN);

		// The value travels via env instead.
		expect(injection.envEntries).toContain(`HEZO_MCP_BEARER_TOKEN_HEZO=${TOKEN}`);
		expect(() => validateInjection(adapter, injection)).not.toThrow();
	});

	it('writes the system prompt to AGENTS.md, which the CLI auto-loads', () => {
		// Kimi Code takes its prompt only as the value of `-p` - one argv element,
		// which Linux caps at MAX_ARG_STRLEN - so the system half cannot ride the
		// prompt. It goes to $KIMI_CODE_HOME/AGENTS.md, which the CLI concatenates
		// into its system prompt with no size cap.
		const systemPrompt = 'You are the Captain.\nS'.repeat(8000);
		const injection = adapter.build([HEZO_DESCRIPTOR], { ...HOMES, systemPrompt });
		const agents = fileNamed(injection, 'AGENTS.md');
		expect(agents).toBeDefined();
		expect(agents?.mode).toBe(0o600);
		expect(agents?.contents).toContain(systemPrompt);
	});

	it('does not read a bearer header the system prompt merely describes as an inlined token', () => {
		// The shared instructions tell agents to emit
		// `Authorization: Bearer __HEZO_SECRET_<NAME>__`, and a project custom prompt
		// may repeat it. That placeholder is not a secret, and the env-var bearer
		// check is about config this adapter renders - without the exemption, one
		// such sentence anywhere in the prompt would fail every run on this runtime.
		const injection = adapter.build([HEZO_DESCRIPTOR], {
			...HOMES,
			systemPrompt: 'Send `Authorization: Bearer __HEZO_SECRET_STRIPE_KEY__` to the API.',
		});
		expect(() => validateInjection(adapter, injection)).not.toThrow();
	});

	it('writes no AGENTS.md when no system prompt is routed to it', () => {
		// A run whose system prompt still rides the prompt body must leave the file
		// alone rather than shadowing a workspace AGENTS.md with an empty one.
		const injection = adapter.build([HEZO_DESCRIPTOR], HOMES);
		expect(fileNamed(injection, 'AGENTS.md')).toBeUndefined();
	});

	it('raises the per-server MCP timeouts well above the CLI defaults', () => {
		// Kimi Code defaults to 30s startup / 60s per tool call; Hezo MCP tools
		// routinely exceed the latter.
		const injection = adapter.build([HEZO_DESCRIPTOR], HOMES);
		const parsed = readJson(fileNamed(injection, 'mcp.json')?.contents ?? '');
		expect(parsed.mcpServers.hezo.startupTimeoutMs).toBe(120_000);
		expect(parsed.mcpServers.hezo.toolTimeoutMs).toBe(1_800_000);
	});

	it('writes config.toml with a four-key [[hooks]] Stop entry and an allow-all permission rule', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], HOMES);
		const toml = fileNamed(injection, 'config.toml');
		expect(toml?.mode).toBe(0o600);
		const contents = toml?.contents ?? '';

		expect(contents).toContain('[[hooks]]');
		expect(contents).toContain('event = "Stop"');
		expect(contents).toContain(`command = "node ${KIMI_HOME}/stop-hook-judge.mjs"`);
		expect(contents).toContain('timeout = 30');

		// `permission.rules` is an ARRAY of {pattern, decision}. Written as a plain
		// table with a `default` key it parses as one malformed rule and the CLI
		// drops the whole section with a WARNING, not an error - so the allow-all
		// silently was not applied and nothing failed. Assert the array-of-tables
		// form and its two required keys rather than the header alone.
		expect(contents).toContain('[[permission.rules]]');
		expect(contents).toContain('pattern = "*"');
		expect(contents).toContain('decision = "allow"');
		expect(contents).not.toContain('default = "allow"');

		// Kimi refuses to LOAD a config whose [[hooks]] entry carries any key beyond
		// these four, which would break every run on this runtime rather than just
		// the hook. Assert the exact key set.
		const hookBlock = contents.slice(contents.indexOf('[[hooks]]'));
		const keys = [...hookBlock.matchAll(/^(\w+)\s*=/gm)].map((m) => m[1]);
		expect(keys.sort()).toEqual(['command', 'event', 'timeout']);
	});

	it('writes an executable judge script carrying the shared rules', () => {
		const injection = adapter.build([HEZO_DESCRIPTOR], HOMES);
		const judge = fileNamed(injection, 'stop-hook-judge.mjs');
		expect(judge).toBeDefined();
		expect(judge?.mode).toBe(0o700);
		expect(judge?.contents).toContain(STOP_HOOK_JUDGE_MODEL_KIMI);
		expect(judge?.contents).toContain('api.moonshot.ai/v1/chat/completions');
		expect(judge?.contents).toContain('KIMI_MODEL_API_KEY');
		// The rules body is shared verbatim across every runtime that judges.
		expect(judge?.contents).toContain(JSON.stringify(STOP_HOOK_RULES).slice(1, 60));
	});

	it('gives the judge a session-log lookup and a marker-file loop guard', () => {
		// Kimi's Stop payload carries neither the final assistant message nor
		// stop_hook_active, so both substitutes must be present or the judge is
		// either blind or unbounded.
		const injection = adapter.build([HEZO_DESCRIPTOR], HOMES);
		const judge = fileNamed(injection, 'stop-hook-judge.mjs')?.contents ?? '';
		expect(judge).toContain('KIMI_CODE_HOME');
		expect(judge).toContain('wire.jsonl');
		expect(judge).toContain('.hezo-stop-blocked');
		expect(judge).toContain('alreadyBlocked()');
		expect(judge).toContain('markBlocked()');
		// Exit code 2 is Kimi's documented "intentional block"; 0 would discard it.
		expect(judge).toContain('process.exitCode = 2');
	});

	it('renders a stdio MCP server with command/args/env', () => {
		const stdio: McpDescriptor = {
			kind: 'stdio',
			name: 'local-srv',
			command: '/usr/bin/srv',
			args: ['--port', '7'],
			env: { TOKEN: 'x' },
		};
		const injection = adapter.build([stdio], HOMES);
		const parsed = readJson(fileNamed(injection, 'mcp.json')?.contents ?? '');
		expect(parsed.mcpServers['local-srv'].command).toBe('/usr/bin/srv');
		expect(parsed.mcpServers['local-srv'].args).toEqual(['--port', '7']);
		expect(parsed.mcpServers['local-srv'].env).toEqual({ TOKEN: 'x' });
	});

	it('still writes the Stop hook with an empty descriptor list, and no mcp.json', () => {
		// A run with no connectors must still be judged; an empty mcpServers map is
		// not meaningfully different from no file.
		const injection = adapter.build([], HOMES);
		expect(fileNamed(injection, 'config.toml')?.contents).toContain('event = "Stop"');
		expect(fileNamed(injection, 'mcp.json')).toBeUndefined();
		expect(injection.envEntries).toEqual([]);
	});
});

/**
 * A connector whose method allowlist withholds two of its four tools. The
 * descriptor carries both views of the restriction because the runtimes disagree
 * on shape — allowlist (OpenCode) vs deny list (Claude Code).
 */
const RESTRICTED_DESCRIPTOR: McpDescriptor = {
	kind: 'http',
	name: 'linear',
	url: 'https://mcp.linear.app/mcp',
	enabledTools: ['get_issue', 'list_issues'],
	disabledTools: ['save_issue', 'delete_comment'],
};

/**
 * `stopJudge: false` (the CEO chat) must take the completeness judge off every
 * runtime that carries one - and take the hook and the script it points at off
 * TOGETHER, since a hook naming a script that was never written is a broken run
 * rather than a disabled judge. The doc-write guard is a deterministic path
 * match, not a verdict on finished work, so it is unaffected either way.
 */
describe('stopJudge: false omits the completeness judge', () => {
	const HOMES = { hostHomeDir: HOME, containerHomeDir: HOME };
	const NO_JUDGE = { ...HOMES, stopJudge: false };
	const fileNamed = (injection: { files: readonly McpInjectionFile[] }, name: string) =>
		injection.files.find((f) => f.hostPath.endsWith(name));

	it('claude-code drops the Stop group but keeps the doc-write guard', () => {
		const adapter = RUNTIME_ADAPTERS[AgentRuntime.ClaudeCode];
		const withJudge = JSON.parse(
			adapter.build([HEZO_DESCRIPTOR], { ...HOMES, projectDocSlugs: ['prd.md'] }).files[0].contents,
		) as { hooks: { Stop?: unknown[]; PreToolUse?: unknown[] } };
		expect(withJudge.hooks.Stop).toBeDefined();

		const injection = adapter.build([HEZO_DESCRIPTOR], {
			...NO_JUDGE,
			projectDocSlugs: ['prd.md'],
		});
		const settings = JSON.parse(
			injection.files.find((f) => f.hostPath.endsWith('settings.json'))?.contents ?? '{}',
		) as { hooks: { Stop?: unknown[]; PreToolUse?: unknown[] } };
		expect(settings.hooks.Stop).toBeUndefined();
		// The judge prompt is inlined in the settings file, so its absence is
		// checkable directly rather than only through the parsed shape.
		expect(JSON.stringify(settings)).not.toContain(STOP_HOOK_RULES.slice(0, 60));
		expect(settings.hooks.PreToolUse).toBeDefined();
		expect(fileNamed(injection, 'doc-write-guard.mjs')).toBeDefined();
	});

	it('codex drops the hook block, the judge script and the trust bypass together', () => {
		const adapter = RUNTIME_ADAPTERS[AgentRuntime.Codex];
		const judged = adapter.build([HEZO_DESCRIPTOR], HOMES);
		expect(fileNamed(judged, 'stop-hook-judge.mjs')).toBeDefined();
		// Codex drops a user-config hook whose hash was never saved as trusted, and
		// says nothing; the per-run CODEX_HOME never has one. Without this flag the
		// hook above is written and never runs.
		expect(judged.cliArgs).toEqual(['--dangerously-bypass-hook-trust']);

		const injection = adapter.build([HEZO_DESCRIPTOR], NO_JUDGE);
		expect(fileNamed(injection, 'stop-hook-judge.mjs')).toBeUndefined();
		expect(injection.cliArgs).toEqual([]);
		const config = fileNamed(injection, 'config.toml');
		expect(config?.contents).not.toContain('[[hooks.Stop]]');
		// The rest of the config is untouched.
		expect(config?.contents).toContain('[mcp_servers.hezo]');
	});

	it('kimi drops the Stop entry while keeping the permission rule the CLI needs', () => {
		const adapter = RUNTIME_ADAPTERS[AgentRuntime.Kimi];
		expect(fileNamed(adapter.build([HEZO_DESCRIPTOR], HOMES), 'stop-hook-judge.mjs')).toBeDefined();

		const injection = adapter.build([HEZO_DESCRIPTOR], NO_JUDGE);
		expect(fileNamed(injection, 'stop-hook-judge.mjs')).toBeUndefined();
		const config = fileNamed(injection, 'config.toml');
		expect(config?.contents).not.toContain('event = "Stop"');
		expect(config?.contents).toContain('[[permission.rules]]');
	});

	it('is opt-in: an absent flag still emits the judge on every runtime that has one', () => {
		for (const runtime of [AgentRuntime.ClaudeCode, AgentRuntime.Codex, AgentRuntime.Kimi]) {
			const injection = RUNTIME_ADAPTERS[runtime].build([HEZO_DESCRIPTOR], HOMES);
			const emitsJudge =
				injection.files.some((f) => f.hostPath.endsWith('stop-hook-judge.mjs')) ||
				injection.files.some((f) => f.contents.includes(STOP_HOOK_RULES.slice(0, 60)));
			expect(emitsJudge, `${runtime} should still emit a judge by default`).toBe(true);
		}
	});
});

describe('per-connector MCP method filtering', () => {
	const HOMES = { hostHomeDir: HOME, containerHomeDir: HOME };

	describe('claude-code', () => {
		const adapter = RUNTIME_ADAPTERS[AgentRuntime.ClaudeCode];

		it('denies the withheld tools by fully-qualified name in settings.json', () => {
			const injection = adapter.build([HEZO_DESCRIPTOR, RESTRICTED_DESCRIPTOR], HOMES);
			const settings = JSON.parse(injection.files[0].contents) as {
				permissions?: { deny: string[] };
			};
			expect(settings.permissions?.deny).toEqual([
				'mcp__linear__save_issue',
				'mcp__linear__delete_comment',
			]);
		});

		it('omits the permissions block entirely when nothing is restricted', () => {
			const injection = adapter.build([HEZO_DESCRIPTOR], HOMES);
			const settings = JSON.parse(injection.files[0].contents) as Record<string, unknown>;
			expect(settings.permissions).toBeUndefined();
		});

		it('does not emit a --disallowedTools flag (the runner appends the global one)', () => {
			// A second --disallowedTools would collide with the flag agent-runner
			// splices in from RUNTIME_DISALLOWED_TOOLS_ARGS.
			const injection = adapter.build([RESTRICTED_DESCRIPTOR], HOMES);
			expect(injection.cliArgs).not.toContain('--disallowedTools');
		});
	});

	describe('opencode', () => {
		const adapter = RUNTIME_ADAPTERS[AgentRuntime.OpenCode];

		it('denies the server namespace then re-allows the enabled tools, in that order', () => {
			const injection = adapter.build([HEZO_DESCRIPTOR, RESTRICTED_DESCRIPTOR], HOMES);
			const config = JSON.parse(injection.files[0].contents) as {
				tools?: Record<string, boolean>;
			};
			// Key order is precedence order, so the wildcard must come first.
			expect(Object.entries(config.tools ?? {})).toEqual([
				['linear*', false],
				['linear_get_issue', true],
				['linear_list_issues', true],
			]);
		});

		it('omits the tools map when nothing is restricted', () => {
			const injection = adapter.build([HEZO_DESCRIPTOR], HOMES);
			const config = JSON.parse(injection.files[0].contents) as Record<string, unknown>;
			expect(config.tools).toBeUndefined();
		});
	});

	describe('kimi', () => {
		it('emits both enabledTools and disabledTools per server in mcp.json', () => {
			// Kimi Code supports both views natively, so unlike every other runtime
			// the descriptor maps across one-to-one with no reshaping.
			const adapter = RUNTIME_ADAPTERS[AgentRuntime.Kimi];
			const injection = adapter.build([HEZO_DESCRIPTOR, RESTRICTED_DESCRIPTOR], HOMES);
			const mcp = injection.files.find((f) => f.hostPath.endsWith('mcp.json'));
			const parsed = JSON.parse(mcp?.contents ?? '') as {
				mcpServers: Record<string, { enabledTools?: string[]; disabledTools?: string[] }>;
			};
			expect(parsed.mcpServers.linear.enabledTools).toEqual(['get_issue', 'list_issues']);
			expect(parsed.mcpServers.linear.disabledTools).toEqual(['save_issue', 'delete_comment']);
		});

		it('emits no filter at all for an unrestricted server', () => {
			const adapter = RUNTIME_ADAPTERS[AgentRuntime.Kimi];
			const injection = adapter.build([HEZO_DESCRIPTOR], HOMES);
			const mcp = injection.files.find((f) => f.hostPath.endsWith('mcp.json'));
			const parsed = JSON.parse(mcp?.contents ?? '') as {
				mcpServers: Record<string, Record<string, unknown>>;
			};
			expect(parsed.mcpServers.hezo.enabledTools).toBeUndefined();
			expect(parsed.mcpServers.hezo.disabledTools).toBeUndefined();
		});
	});

	describe('codex', () => {
		it('emits enabled_tools and disabled_tools on the server table', () => {
			// Matched by Codex against the raw MCP tool names, as stored; deny wins.
			const injection = RUNTIME_ADAPTERS[AgentRuntime.Codex].build(
				[HEZO_DESCRIPTOR, RESTRICTED_DESCRIPTOR],
				HOMES,
			);
			const toml = injection.files.find((f) => f.hostPath.endsWith('config.toml'))?.contents ?? '';
			const linear = toml.slice(toml.indexOf('[mcp_servers.linear]'));
			expect(linear).toContain('enabled_tools = ["get_issue", "list_issues"]');
			expect(linear).toContain('disabled_tools = ["save_issue", "delete_comment"]');
			// An unrestricted server carries no filter at all.
			const hezo = toml.slice(
				toml.indexOf('[mcp_servers.hezo]'),
				toml.indexOf('[mcp_servers.linear]'),
			);
			expect(hezo).not.toContain('enabled_tools');
			expect(hezo).not.toContain('disabled_tools');
		});
	});

	describe('grok', () => {
		it('passes the restriction through untouched (no documented per-server filter)', () => {
			// Deliberate: guessing a key risks the CLI rejecting the whole config.
			// The egress proxy still enforces the allowlist for these runs.
			const injection = RUNTIME_ADAPTERS[AgentRuntime.Grok].build([RESTRICTED_DESCRIPTOR], HOMES);
			const contents = injection.files.map((f) => f.contents).join('\n');
			expect(contents).toContain('[mcp_servers.linear]');
			expect(contents).not.toContain('get_issue');
		});
	});

	it('every adapter still produces a valid injection when a descriptor is restricted', () => {
		for (const runtime of Object.values(AgentRuntime)) {
			const adapter = RUNTIME_ADAPTERS[runtime];
			const injection = adapter.build([HEZO_DESCRIPTOR, RESTRICTED_DESCRIPTOR], HOMES);
			expect(() => validateInjection(adapter, injection), runtime).not.toThrow();
		}
	});
});

// The seam these exercise exists so nothing outside `runtime-adapters/` names a
// runtime. Each case pins the behaviour that used to be an `if` in the runner.
describe('runtime adapter behaviour beyond MCP', () => {
	const envCtx = (over: Partial<RuntimeEnvContext> = {}): RuntimeEnvContext => ({
		provider: AiProvider.Anthropic,
		runModel: null,
		baseUrl: null,
		requestHeaders: null,
		contextTokens: null,
		requestBody: null,
		...over,
	});

	describe('constantEnv', () => {
		it('lifts Claude Code background-wait ceiling and silences its telemetry', () => {
			const env = RUNTIME_ADAPTERS[AgentRuntime.ClaudeCode].constantEnv ?? {};
			expect(env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe('0');
			expect(env.DISABLE_TELEMETRY).toBe('1');
		});

		it('lifts the MCP description cap past everything Hezo sends', () => {
			// Claude Code cuts an MCP server's `instructions` and each tool description
			// at its cap; Hezo's instructions outgrew the 2,048-char default and lost
			// their tail. This fails if they, or a tool description, outgrow the raised cap.
			const env = RUNTIME_ADAPTERS[AgentRuntime.ClaudeCode].constantEnv ?? {};
			expect(env.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH).toBe(
				String(CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH),
			);
			expect(mcpConventionLines('wire').join('\n').length).toBeLessThanOrEqual(
				CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH,
			);
			const tools = registerTools(
				new McpServer({ name: 'hezo', version: '0.0.0' }),
				{} as unknown as Db,
				'/tmp/hezo-mcp-description-cap',
				{} as unknown as MasterKeyManager,
			);
			const over = tools
				.filter((t) => t.description.length > CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH)
				.map((t) => `${t.name} (${t.description.length})`);
			expect(over).toEqual([]);
		});

		it('gives every other runtime nothing, rather than an empty ceremony', () => {
			for (const runtime of [AgentRuntime.Codex, AgentRuntime.OpenCode, AgentRuntime.Grok]) {
				expect(RUNTIME_ADAPTERS[runtime].constantEnv, runtime).toBeUndefined();
			}
		});
	});

	describe('staticEnvValue', () => {
		const claude = RUNTIME_ADAPTERS[AgentRuntime.ClaudeCode];

		it('points the Claude Code subagent at the run model on a custom endpoint', () => {
			const ctx = envCtx({ provider: AiProvider.DeepSeek, runModel: 'deepseek-v4-pro[1m]' });
			// The [1m] suffix is Claude Code's own; the upstream id must not carry it.
			expect(claude.staticEnvValue?.('CLAUDE_CODE_SUBAGENT_MODEL', 'pinned', ctx)).toBe(
				'deepseek-v4-pro',
			);
		});

		it('leaves the Anthropic subagent on its pinned constant', () => {
			// Anthropic serves the constant already, so the run model must not win.
			const ctx = envCtx({ provider: AiProvider.Anthropic, runModel: 'claude-opus-4-6' });
			expect(claude.staticEnvValue?.('CLAUDE_CODE_SUBAGENT_MODEL', 'pinned', ctx)).toBe('pinned');
		});

		it('leaves every other key alone', () => {
			const ctx = envCtx({ provider: AiProvider.DeepSeek, runModel: 'deepseek-v4-pro' });
			expect(claude.staticEnvValue?.('ANTHROPIC_BASE_URL', 'https://x', ctx)).toBe('https://x');
		});

		it('lands the run model on KIMI_MODEL_NAME with a matching context window', () => {
			const kimi = RUNTIME_ADAPTERS[AgentRuntime.Kimi];
			const ctx = envCtx({ provider: AiProvider.Kimi, runModel: 'kimi-k3' });
			expect(kimi.staticEnvValue?.('KIMI_MODEL_NAME', 'default', ctx)).toBe('kimi-k3');
			const size = kimi.staticEnvValue?.('KIMI_MODEL_MAX_CONTEXT_SIZE', '0', ctx);
			expect(Number(size)).toBeGreaterThan(0);
		});

		it('keeps the pinned Kimi default when the run selects no model', () => {
			const kimi = RUNTIME_ADAPTERS[AgentRuntime.Kimi];
			expect(kimi.staticEnvValue?.('KIMI_MODEL_NAME', 'default', envCtx())).toBe('default');
		});
	});

	describe('credentialEnv', () => {
		it('stamps a local endpoint on Claude Code and blanks the key it would prefer', () => {
			// Claude Code prefers ANTHROPIC_API_KEY over ANTHROPIC_AUTH_TOKEN, so an
			// inherited host key would silently win and be sent to the operator's own
			// server.
			const out = RUNTIME_ADAPTERS[AgentRuntime.ClaudeCode].credentialEnv?.(
				envCtx({ provider: AiProvider.Ollama, baseUrl: 'http://host.docker.internal:11434' }),
			);
			expect(out).toEqual([
				'ANTHROPIC_BASE_URL=http://host.docker.internal:11434',
				'ANTHROPIC_API_KEY=',
			]);
		});

		it('adds nothing when the credential carries no endpoint', () => {
			expect(RUNTIME_ADAPTERS[AgentRuntime.ClaudeCode].credentialEnv?.(envCtx())).toEqual([]);
		});
	});

	describe('modelArg', () => {
		it('qualifies a bare OpenRouter id for OpenCode', () => {
			expect(
				RUNTIME_ADAPTERS[AgentRuntime.OpenCode].modelArg?.(
					AiProvider.OpenRouter,
					'deepseek/deepseek-v4-pro-0813',
				),
			).toBe('openrouter/deepseek/deepseek-v4-pro-0813');
		});

		it('leaves a runtime that takes the stored id undeclared', () => {
			// Absent means "pass it through", which is what the runner then does.
			for (const runtime of [AgentRuntime.Codex, AgentRuntime.Antigravity, AgentRuntime.Grok]) {
				expect(RUNTIME_ADAPTERS[runtime].modelArg, runtime).toBeUndefined();
			}
		});
	});

	describe('extraArgs', () => {
		it('points Grok at a debug file inside its own per-run home', () => {
			expect(
				RUNTIME_ADAPTERS[AgentRuntime.Grok].extraArgs?.({
					containerHomeDir: '/home/node/.grok',
					workingDir: '/workspace',
				}),
			).toEqual(['--debug-file', '/home/node/.grok/debug.log']);
		});

		it('asks for no debug file when there is no host-readable home to put it in', () => {
			expect(
				RUNTIME_ADAPTERS[AgentRuntime.Grok].extraArgs?.({
					containerHomeDir: null,
					workingDir: '/workspace',
				}),
			).toEqual([]);
		});

		it('gives Antigravity its working directory as the workspace, as an absolute path', () => {
			expect(
				RUNTIME_ADAPTERS[AgentRuntime.Antigravity].extraArgs?.({
					containerHomeDir: null,
					workingDir: '/worktrees/BE-1/repo',
				}),
			).toEqual(['--add-dir', '/worktrees/BE-1/repo']);
		});

		it('is undeclared for runtimes that report usage on their stream', () => {
			for (const runtime of [AgentRuntime.ClaudeCode, AgentRuntime.Codex, AgentRuntime.OpenCode]) {
				expect(RUNTIME_ADAPTERS[runtime].extraArgs, runtime).toBeUndefined();
			}
		});
	});

	describe('offStreamUsage', () => {
		it('is declared by exactly the runtimes whose stream carries no usable usage', () => {
			// Codex belongs here despite reporting usage on its stream: it does so
			// only on the single terminal turn event, so a run killed by the wall
			// clock, a cancel or a handback has nothing captured at all, and the
			// per-run ceiling has nothing to read mid-run. Its rollout is also the
			// only place it names the model.
			const declared = Object.values(AgentRuntime).filter(
				(r) => RUNTIME_ADAPTERS[r].offStreamUsage !== undefined,
			);
			const whole = declared.filter((r) => RUNTIME_ADAPTERS[r].offStreamUsage?.holds === 'whole');
			expect(new Set(whole)).toEqual(
				new Set([AgentRuntime.Codex, AgentRuntime.Grok, AgentRuntime.Kimi]),
			);
		});

		// Claude Code's stream counts everything the CLI asks of a model, but not the
		// judge's own `claude -p`, so the judge's checks are read and added on top.
		it("adds Claude Code's judge checks to its stream rather than replacing it", () => {
			expect(RUNTIME_ADAPTERS[AgentRuntime.ClaudeCode].offStreamUsage?.holds).toBe('extra');
			const streamed = {
				inputTokens: 1000,
				outputTokens: 100,
				buckets: { inputTokens: 1000, outputTokens: 100 },
				model: 'run-model',
			};
			const judged = {
				inputTokens: 3040,
				outputTokens: 20,
				buckets: { inputTokens: 40, cacheReadTokens: 3000, outputTokens: 20 },
				model: 'judge-model',
			};
			const both = combineRunUsage(AgentRuntime.ClaudeCode, streamed, judged, true);
			expect(both).toMatchObject({ inputTokens: 4040, outputTokens: 120 });
			expect(combineRunUsage(AgentRuntime.ClaudeCode, streamed, null, true)).toBe(streamed);
			// A whole-usage file still stands in for the stream once the run ends.
			expect(combineRunUsage(AgentRuntime.Codex, streamed, judged, true)).toBe(judged);
			expect(combineRunUsage(AgentRuntime.Codex, streamed, judged, false)).toBe(streamed);
		});

		it("reads Claude Code's judge checks from the file the script keeps", async () => {
			const usage = RUNTIME_ADAPTERS[AgentRuntime.ClaudeCode].offStreamUsage;
			const check = (input: number) =>
				JSON.stringify({
					type: 'result',
					modelUsage: {
						'judge-model': { inputTokens: input, cacheReadInputTokens: 3000, outputTokens: 20 },
					},
				});
			const files = {
				exists: async (p: string) => p === 'stop-hook-usage.jsonl',
				read: async () => `${check(40)}\n${check(60)}\n`,
				remove: vi.fn(async () => {}),
			} as unknown as SandboxFiles;
			const read = await usage?.read({ files, onError: () => {} });
			expect(read).toMatchObject({
				inputTokens: 6100,
				outputTokens: 40,
				buckets: { inputTokens: 100, cacheReadTokens: 6000, outputTokens: 40 },
				model: 'judge-model',
			});
			await usage?.scrub(files);
			expect(files.remove).toHaveBeenCalledWith('stop-hook-usage.jsonl');
		});
	});

	describe('backgroundTerminationMarker', () => {
		it('is named only by the CLIs that kill unfinished background work and exit 0', () => {
			const naming = Object.values(AgentRuntime).filter(
				(r) => RUNTIME_ADAPTERS[r].backgroundTerminationMarker,
			);
			expect(naming.sort()).toEqual([AgentRuntime.Antigravity, AgentRuntime.ClaudeCode].sort());
		});
	});

	describe('applyEffort', () => {
		it('gives Claude Code its native --effort flag and no prompt words', () => {
			const r = applyEffortToRuntime(AgentRuntime.ClaudeCode, AgentEffort.Max);
			expect(r.promptDirective).toBe('');
			expect(r.extraArgs).toEqual(['--effort', 'max']);
			expect(r.extraEnv).toEqual([]);
		});

		it('gives Codex a config flag and Kimi an env var', () => {
			expect(applyEffortToRuntime(AgentRuntime.Codex, AgentEffort.High).extraArgs).toEqual([
				'-c',
				'model_reasoning_effort=high',
			]);
			expect(applyEffortToRuntime(AgentRuntime.Kimi, AgentEffort.Max).extraEnv).toEqual([
				'KIMI_MODEL_THINKING_EFFORT=max',
			]);
		});

		it('falls back to the portable directive for a runtime with no native lever', () => {
			// OpenCode writes effort into its own config; Grok's flag values are not
			// stable. Both are steered by the prompt alone.
			for (const runtime of [AgentRuntime.OpenCode, AgentRuntime.Grok]) {
				const r = applyEffortToRuntime(runtime, AgentEffort.High);
				expect(r.extraArgs, runtime).toEqual([]);
				expect(r.extraEnv, runtime).toEqual([]);
				expect(r.promptDirective, runtime).toContain('Reason deeply');
			}
		});
	});
});

// The rule this seam exists to keep (AGENTS.md, Code design): a CLI's or model
// provider's own quirks live in its adapter, never in generic code. A grep is the
// only thing that can enforce it - a branch on a runtime compiles perfectly well.
describe('no runtime or provider branching outside the adapters', () => {
	const SRC_ROOTS = [
		resolve(__dirname, '../src'),
		resolve(__dirname, '../../shared/src'),
		resolve(__dirname, '../../web/src'),
	];

	// A comparison or a switch case. Table KEYS (`[AgentRuntime.Codex]: …`) are the
	// sanctioned form and deliberately not matched.
	const BRANCH_RE = /(===|!==|case)\s*(AgentRuntime|AiProvider)\./;

	/**
	 * The one self-identifying predicate: it answers "is this a Claude Code run
	 * against a third-party endpoint", so naming the runtime IS the question, not a
	 * branch in generic flow. It cannot live in the adapter without a cycle - the
	 * Claude Code adapter already imports the judge module that calls it.
	 */
	const ALLOWED = ['types/common.ts:claudeCodeProviderUsesCustomEndpoint'];

	const walk = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
			const full = join(dir, e.name);
			if (e.isDirectory()) return e.name === 'node_modules' ? [] : walk(full);
			return /\.tsx?$/.test(e.name) ? [full] : [];
		});

	it('finds no branch on a runtime or provider in generic code', () => {
		const offenders: string[] = [];
		for (const root of SRC_ROOTS) {
			for (const file of walk(root)) {
				if (file.includes('/runtime-adapters/')) continue;
				readFileSync(file, 'utf8')
					.split('\n')
					.forEach((line, i) => {
						if (!BRANCH_RE.test(line)) return;
						if (ALLOWED.some((a) => file.endsWith(a.split(':')[0]))) return;
						offenders.push(
							`${file.replace(resolve(__dirname, '../..'), '')}:${i + 1} ${line.trim()}`,
						);
					});
			}
		}
		expect(offenders, `move this into the runtime's adapter:\n${offenders.join('\n')}`).toEqual([]);
	});
});
