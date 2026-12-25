import {
	AgentRuntime,
	AI_PROVIDER_INFO,
	AiAuthMethod,
	AiProvider,
	ALL_AI_PROVIDERS,
	claudeCodeProviderUsesCustomEndpoint,
	isAddableAiProvider,
	isManagedAiProvider,
	ManagedModelAvailability,
	providerDirectUpstreamHosts,
} from '@hezo/shared';
import type { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	resetRuntimeConfig,
	runtimeConfig,
	setPolicy,
	setRuntimeConfig,
} from '../src/config/runtime';
import type { ManagedModelConfig, ManagedModelSettings, PolicyConfig } from '../src/config/types';
import { decrypt } from '../src/crypto/encryption';
import type { MasterKeyManager } from '../src/crypto/master-key';
import type { Db } from '../src/db/database';
import { waitForBackground } from '../src/lib/background';
import type { Env } from '../src/lib/types';
import { buildProviderEnv } from '../src/services/agent-runner';
import {
	getProviderCredential,
	resolveRunCredential,
	selectProviderConfig,
} from '../src/services/ai-provider-keys';
import {
	followManagedModelPolicy,
	managedModelInEffect,
	resyncManagedModel,
	syncManagedModel,
} from '../src/services/managed-model';
import { condemnRejectedProviderCredential } from '../src/services/provider-credential-health';
import { judgeModelForProvider } from '../src/services/stop-hook-prompt';
import { safeClose } from './helpers';
import { authHeader, createTestApp } from './helpers/app';

const MODEL = 'vendor/one-model';

const MANAGED: ManagedModelConfig = {
	baseUrl: 'https://models.example/api',
	model: MODEL,
	apiKey: 'sk-managed-1',
	contextTokens: 1_048_576,
	requestHeaders: { 'x-session-id': 'tenant-1' },
	requestBody: {},
};

describe('the managed provider descriptor', () => {
	it('is the one provider nobody adds by hand', () => {
		expect(ALL_AI_PROVIDERS.filter(isManagedAiProvider)).toEqual([AiProvider.HezoCloud]);
		expect(isAddableAiProvider(AiProvider.HezoCloud)).toBe(false);
		expect(AI_PROVIDER_INFO[AiProvider.HezoCloud].name).toBe('Base AI model');
	});

	it('runs on Claude Code and follows the run model for the judge', () => {
		expect(claudeCodeProviderUsesCustomEndpoint(AiProvider.HezoCloud)).toBe(true);
		expect(judgeModelForProvider(AiProvider.HezoCloud, MODEL)).toBe(MODEL);
	});

	it('bypasses the egress proxy for the configured endpoint only', () => {
		expect(providerDirectUpstreamHosts(AiProvider.HezoCloud, MANAGED.baseUrl)).toEqual([
			'models.example',
		]);
		expect(providerDirectUpstreamHosts(AiProvider.HezoCloud)).toEqual([]);
	});
});

describe('buildProviderEnv for the managed provider', () => {
	const env = buildProviderEnv(
		AiProvider.HezoCloud,
		{
			value: 'sk-managed-1',
			authMethod: AiAuthMethod.ApiKey,
			baseUrl: MANAGED.baseUrl,
			requestHeaders: MANAGED.requestHeaders,
			contextTokens: MANAGED.contextTokens,
			runtime: null,
		},
		MODEL,
	);

	it('points Claude Code at the configured endpoint with the key as its own credential', () => {
		expect(env).toContain(`ANTHROPIC_BASE_URL=${MANAGED.baseUrl}`);
		expect(env).toContain('ANTHROPIC_API_KEY=');
		expect(env).toContain('ANTHROPIC_AUTH_TOKEN=sk-managed-1');
	});

	it('names the run model in every slot, since the key refuses any other', () => {
		for (const slot of [
			'ANTHROPIC_DEFAULT_OPUS_MODEL',
			'ANTHROPIC_DEFAULT_SONNET_MODEL',
			'ANTHROPIC_DEFAULT_HAIKU_MODEL',
			'CLAUDE_CODE_SUBAGENT_MODEL',
		]) {
			expect(env).toContain(`${slot}=${MODEL}`);
		}
	});

	// Claude Code refuses a prompt past the window it guesses for a model it does not know.
	it('states the model’s window, so Claude Code works to it rather than to a guess', () => {
		expect(env).toContain('CLAUDE_CODE_MAX_CONTEXT_TOKENS=1048576');
	});

	it('sends the tenant header on every request', () => {
		expect(env).toContain('ANTHROPIC_CUSTOM_HEADERS=x-session-id: tenant-1');
	});

	it('merges the stated fields into every request body, and says nothing when there are none', () => {
		const requestBody = { provider: { only: ['one-host'], ignore: ['one-host/spot'] } };
		const withBody = buildProviderEnv(
			AiProvider.HezoCloud,
			{
				value: 'k',
				authMethod: AiAuthMethod.ApiKey,
				baseUrl: MANAGED.baseUrl,
				requestBody,
				runtime: null,
			},
			MODEL,
		);
		const entry = withBody.find((e) => e.startsWith('CLAUDE_CODE_EXTRA_BODY='));
		expect(JSON.parse(entry?.slice('CLAUDE_CODE_EXTRA_BODY='.length) ?? '')).toEqual(requestBody);
		expect(env.some((e) => e.startsWith('CLAUDE_CODE_EXTRA_BODY='))).toBe(false);
	});

	// A host that gathers `system` messages at the front of the prompt loses its
	// cache at the first one the CLI puts inside the conversation.
	it('has the CLI send its own notes inside the conversation as user text', () => {
		expect(env).toContain('CLAUDE_CODE_MODEL_CAPABILITIES=-mid_conv_system');
	});

	it('puts one header per line when there are several', () => {
		const several = buildProviderEnv(
			AiProvider.HezoCloud,
			{
				value: 'k',
				authMethod: AiAuthMethod.ApiKey,
				baseUrl: MANAGED.baseUrl,
				requestHeaders: { 'x-session-id': 'a', 'x-title': 'b' },
				runtime: null,
			},
			MODEL,
		);
		expect(several).toContain('ANTHROPIC_CUSTOM_HEADERS=x-session-id: a\nx-title: b');
	});

	it('leaves the slots of every other provider alone', () => {
		const deepseek = buildProviderEnv(
			AiProvider.DeepSeek,
			{ value: 'k', authMethod: AiAuthMethod.ApiKey, baseUrl: null, runtime: null },
			'deepseek-v4-flash',
		);
		expect(deepseek).toContain('ANTHROPIC_DEFAULT_OPUS_MODEL=deepseek-v4-pro');
		expect(deepseek.some((e) => e.startsWith('ANTHROPIC_CUSTOM_HEADERS='))).toBe(false);
		expect(deepseek.some((e) => e.startsWith('CLAUDE_CODE_MAX_CONTEXT_TOKENS='))).toBe(false);
		expect(deepseek.some((e) => e.startsWith('CLAUDE_CODE_MODEL_CAPABILITIES='))).toBe(false);
	});
});

describe('syncManagedModel', () => {
	let db: Db;
	let masterKeyManager: MasterKeyManager;

	beforeAll(async () => {
		const ctx = await createTestApp();
		db = ctx.db;
		masterKeyManager = ctx.masterKeyManager;
	});
	beforeEach(async () => {
		await db.query('DELETE FROM ai_provider_configs');
	});
	afterAll(async () => {
		await safeClose(db);
	});

	async function managedRows() {
		const r = await db.query<{
			id: string;
			label: string;
			is_default: boolean;
			default_model: string | null;
			metadata: Record<string, unknown>;
			encrypted_credential: string;
			usage_limited_until: Date | null;
			updated_at: Date;
		}>(
			`SELECT id, label, is_default, default_model, metadata, encrypted_credential,
			        usage_limited_until, updated_at
			   FROM ai_provider_configs WHERE provider = 'hezo_cloud'`,
		);
		return r.rows;
	}

	function keyOf(row: { encrypted_credential: string }): string {
		const key = masterKeyManager.getKey();
		if (!key) throw new Error('locked');
		return decrypt(row.encrypted_credential, key);
	}

	it('writes the managed row from the config, as the default on an instance with none', async () => {
		await syncManagedModel(db, masterKeyManager, MANAGED);
		const [row, ...rest] = await managedRows();
		expect(rest).toEqual([]);
		expect(row).toMatchObject({
			label: 'Base AI model',
			is_default: true,
			default_model: MODEL,
			metadata: {
				base_url: MANAGED.baseUrl,
				context_tokens: MANAGED.contextTokens,
				request_headers: MANAGED.requestHeaders,
			},
		});
		expect(keyOf(row)).toBe('sk-managed-1');

		const selected = await selectProviderConfig(db, AiProvider.HezoCloud, AgentRuntime.ClaudeCode);
		expect(selected?.baseUrl).toBe(MANAGED.baseUrl);
		expect(selected?.requestHeaders).toEqual(MANAGED.requestHeaders);
		const credential = await getProviderCredential(db, masterKeyManager, AiProvider.HezoCloud);
		expect(credential?.contextTokens).toBe(MANAGED.contextTokens);
	});

	// A task run builds its environment from the selection, a chat from the whole
	// credential. A setting only one of them reads reaches half the work.
	it('says the same about a request to a task run and to a chat', async () => {
		const requestBody = { provider: { only: ['one-host'] } };
		await syncManagedModel(db, masterKeyManager, { ...MANAGED, requestBody });
		const selected = await selectProviderConfig(db, AiProvider.HezoCloud, AgentRuntime.ClaudeCode);
		const credential = await getProviderCredential(db, masterKeyManager, AiProvider.HezoCloud);
		const settings = {
			baseUrl: MANAGED.baseUrl,
			requestHeaders: MANAGED.requestHeaders,
			contextTokens: MANAGED.contextTokens,
			requestBody,
		};
		expect(selected).toMatchObject(settings);
		expect(credential).toMatchObject(settings);
	});

	it('leaves a default the tenant chose', async () => {
		await db.query(
			`INSERT INTO ai_provider_configs (provider, label, encrypted_credential, is_default)
			 VALUES ('anthropic', 'Mine', 'enc', true)`,
		);
		await syncManagedModel(db, masterKeyManager, MANAGED);
		const [row] = await managedRows();
		expect(row.is_default).toBe(false);
	});

	it('writes nothing on a boot whose config has not changed', async () => {
		await syncManagedModel(db, masterKeyManager, MANAGED);
		const [before] = await managedRows();
		await syncManagedModel(db, masterKeyManager, { ...MANAGED });
		const [after] = await managedRows();
		expect(after.updated_at).toEqual(before.updated_at);
		expect(after.encrypted_credential).toBe(before.encrypted_credential);
	});

	it('takes a new key, endpoint, model, window and headers, and lifts the old key hold', async () => {
		await syncManagedModel(db, masterKeyManager, MANAGED);
		await db.query(
			`UPDATE ai_provider_configs SET usage_limited_until = now() + interval '1 hour'
			  WHERE provider = 'hezo_cloud'`,
		);
		await syncManagedModel(db, masterKeyManager, {
			baseUrl: 'https://other.example/api',
			model: 'vendor/next-model',
			apiKey: 'sk-managed-2',
			contextTokens: 262_144,
			requestHeaders: {},
			requestBody: { provider: { only: ['one-host'] } },
		});
		const [row] = await managedRows();
		expect(keyOf(row)).toBe('sk-managed-2');
		expect(row.default_model).toBe('vendor/next-model');
		expect(row.metadata).toEqual({
			base_url: 'https://other.example/api',
			context_tokens: 262_144,
			request_body: { provider: { only: ['one-host'] } },
		});
		expect(row.usage_limited_until).toBeNull();
	});

	it('rewrites the row when only a request body field moves', async () => {
		const body = (host: string) => ({ ...MANAGED, requestBody: { provider: { only: [host] } } });
		await syncManagedModel(db, masterKeyManager, body('one-host'));
		await syncManagedModel(db, masterKeyManager, body('other-host'));
		const [row] = await managedRows();
		expect(row.metadata.request_body).toEqual({ provider: { only: ['other-host'] } });
	});

	// The key serves one model, so an agent still naming the last one would have
	// every run refused.
	it('moves an agent set to the model onto the new one, and leaves another provider’s override', async () => {
		await syncManagedModel(db, masterKeyManager, MANAGED);
		const agents = await db.query<{ id: string }>(
			'SELECT id FROM member_agents ORDER BY id LIMIT 2',
		);
		const [onManaged, onOwn] = agents.rows.map((row) => row.id);
		const pin = (id: string, provider: AiProvider) =>
			db.query(
				`UPDATE member_agents SET model_override_provider = $2::ai_provider, model_override_model = $3
				  WHERE id = $1`,
				[id, provider, MODEL],
			);
		await pin(onManaged, AiProvider.HezoCloud);
		await pin(onOwn, AiProvider.Anthropic);
		try {
			await syncManagedModel(db, masterKeyManager, { ...MANAGED, model: 'vendor/next-model' });
			const after = await db.query<{ id: string; model: string | null }>(
				'SELECT id, model_override_model AS model FROM member_agents WHERE id = ANY($1)',
				[[onManaged, onOwn]],
			);
			const models = new Map(after.rows.map((row) => [row.id, row.model]));
			expect(models.get(onManaged)).toBe('vendor/next-model');
			expect(models.get(onOwn)).toBe(MODEL);
		} finally {
			await db.query(
				'UPDATE member_agents SET model_override_provider = NULL, model_override_model = NULL',
			);
		}
	});

	it('rewrites the row when only the window moves', async () => {
		await syncManagedModel(db, masterKeyManager, MANAGED);
		await syncManagedModel(db, masterKeyManager, { ...MANAGED, contextTokens: 524_288 });
		const [row] = await managedRows();
		expect(row.metadata.context_tokens).toBe(524_288);
	});

	it('keeps a hold when only the model moves, since the key is the same', async () => {
		await syncManagedModel(db, masterKeyManager, MANAGED);
		await db.query(
			`UPDATE ai_provider_configs SET usage_limited_until = now() + interval '1 hour'
			  WHERE provider = 'hezo_cloud'`,
		);
		await syncManagedModel(db, masterKeyManager, { ...MANAGED, model: 'vendor/next-model' });
		const [row] = await managedRows();
		expect(row.usage_limited_until).not.toBeNull();
	});

	it('removes the row when the config no longer provides one, handing the default on', async () => {
		await syncManagedModel(db, masterKeyManager, MANAGED);
		await db.query(
			`INSERT INTO ai_provider_configs (provider, label, encrypted_credential, status)
			 VALUES ('anthropic', 'Mine', 'enc', 'verified')`,
		);
		await syncManagedModel(db, masterKeyManager, null);
		expect(await managedRows()).toEqual([]);
		const left = await db.query<{ label: string; is_default: boolean }>(
			'SELECT label, is_default FROM ai_provider_configs',
		);
		expect(left.rows).toEqual([{ label: 'Mine', is_default: true }]);
	});
});

describe('a policy that withholds the managed model', () => {
	let db: Db;
	let masterKeyManager: MasterKeyManager;
	let stopFollowing: () => void = () => {};
	// What the boot hands the follower: told the list changed, after the row did.
	let afterSync = vi.fn(async () => {});

	const policy = (managedModel?: ManagedModelAvailability) => ({
		managedBy: 'Acme Cloud',
		pinned: managedModel ? { managedModel } : {},
	});

	beforeAll(async () => {
		const ctx = await createTestApp();
		db = ctx.db;
		masterKeyManager = ctx.masterKeyManager;
	});
	beforeEach(async () => {
		await db.query('DELETE FROM ai_provider_configs');
		await db.query(
			'UPDATE member_agents SET model_override_provider = NULL, model_override_model = NULL',
		);
		resetRuntimeConfig();
		setRuntimeConfig({ ...runtimeConfig(), managedModel: MANAGED, policy: null });
		afterSync = vi.fn(async () => {});
	});
	afterEach(async () => {
		stopFollowing();
		stopFollowing = () => {};
		await waitForBackground();
		resetRuntimeConfig();
	});
	afterAll(async () => {
		await safeClose(db);
	});

	async function rows() {
		const r = await db.query<{ provider: string; is_default: boolean }>(
			'SELECT provider, is_default FROM ai_provider_configs ORDER BY provider',
		);
		return r.rows;
	}

	async function addOwnCredential() {
		await db.query(
			`INSERT INTO ai_provider_configs (provider, label, encrypted_credential, status)
			 VALUES ('anthropic', 'Mine', 'enc', 'verified')`,
		);
	}

	it('carries the configured model unless the policy withholds it', () => {
		expect(managedModelInEffect()).toEqual(MANAGED);
		setPolicy(policy(ManagedModelAvailability.Available));
		expect(managedModelInEffect()).toEqual(MANAGED);
		setPolicy(policy(ManagedModelAvailability.Withheld));
		expect(managedModelInEffect()).toBeNull();
	});

	it('writes no row at boot while withheld', async () => {
		setPolicy(policy(ManagedModelAvailability.Withheld));
		await resyncManagedModel(db, masterKeyManager);
		expect(await rows()).toEqual([]);
	});

	it('removes the row when a swap withholds it, handing the default on, and writes it back when offered again', async () => {
		await resyncManagedModel(db, masterKeyManager);
		await addOwnCredential();
		stopFollowing = followManagedModelPolicy(db, masterKeyManager, afterSync);

		setPolicy(policy(ManagedModelAvailability.Withheld));
		await waitForBackground();
		expect((await rows()).map(({ provider, is_default }) => ({ provider, is_default }))).toEqual([
			{ provider: 'anthropic', is_default: true },
		]);

		setPolicy(policy(ManagedModelAvailability.Available));
		await waitForBackground();
		// Back, but not the default: the tenant's own credential took it while the
		// model was withheld, and a returning row never takes a default away.
		expect((await rows()).map(({ provider, is_default }) => ({ provider, is_default }))).toEqual([
			{ provider: 'anthropic', is_default: true },
			{ provider: 'hezo_cloud', is_default: false },
		]);
	});

	// An agent the admin pinned to the model while the plan included it. The row
	// goes, and its override stays as the admin set it: the run is refused with
	// the one step that fixes it, never told to add a credential nobody can add.
	it('refuses an agent pinned to the withheld model by naming the plan and the override', async () => {
		await resyncManagedModel(db, masterKeyManager);
		await addOwnCredential();
		const agent = await db.query<{ id: string }>(
			`UPDATE member_agents SET model_override_provider = 'hezo_cloud', model_override_model = $1
			  WHERE id = (SELECT id FROM member_agents ORDER BY id LIMIT 1)
			 RETURNING id`,
			[MODEL],
		);
		expect(agent.rows).toHaveLength(1);
		stopFollowing = followManagedModelPolicy(db, masterKeyManager, afterSync);

		setPolicy(policy(ManagedModelAvailability.Withheld));
		await waitForBackground();

		const refused = await resolveRunCredential(db, {
			overrideProvider: AiProvider.HezoCloud,
			taskRuntimeType: null,
		});
		expect(refused).toEqual({
			ok: false,
			reason:
				"This agent is set to the Base AI model, which this instance's plan does not include. Clear the agent's model override in its settings.",
		});
		const kept = await db.query<{ provider: string; model: string }>(
			`SELECT model_override_provider AS provider, model_override_model AS model
			   FROM member_agents WHERE id = $1`,
			[agent.rows[0].id],
		);
		expect(kept.rows[0]).toEqual({ provider: AiProvider.HezoCloud, model: MODEL });
		// An agent with no override runs on the credential the default passed to.
		expect(
			await resolveRunCredential(db, { overrideProvider: null, taskRuntimeType: null }),
		).toMatchObject({ ok: true, provider: AiProvider.Anthropic });
	});

	it('treats a policy that no longer names the key as offering the model', async () => {
		setPolicy(policy(ManagedModelAvailability.Withheld));
		stopFollowing = followManagedModelPolicy(db, masterKeyManager, afterSync);
		setPolicy(policy());
		await waitForBackground();
		expect((await rows()).map(({ provider }) => provider)).toEqual(['hezo_cloud']);
	});

	it('writes nothing when a swap leaves the key where it was', async () => {
		await resyncManagedModel(db, masterKeyManager);
		// A row a sync would rewrite, so a sync that ran would show. One that
		// already matched could not tell a skipped sync from a sync that found
		// nothing to do.
		await db.query(
			`UPDATE ai_provider_configs SET default_model = 'vendor/older'
			  WHERE provider = 'hezo_cloud'`,
		);
		stopFollowing = followManagedModelPolicy(db, masterKeyManager, afterSync);
		setPolicy({ ...policy(), pinned: { maxContainerMemoryGb: 64 } });
		await waitForBackground();
		const r = await db.query<{ default_model: string }>(
			`SELECT default_model FROM ai_provider_configs WHERE provider = 'hezo_cloud'`,
		);
		expect(r.rows.map((row) => row.default_model)).toEqual(['vendor/older']);
		expect(afterSync).not.toHaveBeenCalled();
	});

	// **The step a credential route takes after a change, which a swap has no
	// request to take**: tell open clients, and send a signup brief the model's
	// return made deliverable. It must see the row as the swap left it, and run
	// for nothing else.
	it('runs the after-sync step once per swap that moves the key, after the row has moved', async () => {
		await resyncManagedModel(db, masterKeyManager);
		const seen: string[][] = [];
		afterSync = vi.fn(async () => {
			seen.push((await rows()).map(({ provider }) => provider));
		});
		stopFollowing = followManagedModelPolicy(db, masterKeyManager, afterSync);

		setPolicy(policy(ManagedModelAvailability.Withheld));
		await waitForBackground();
		setPolicy({ ...policy(ManagedModelAvailability.Withheld), manageUrl: 'https://acme.example' });
		await waitForBackground();
		setPolicy(policy(ManagedModelAvailability.Available));
		await waitForBackground();

		expect(seen).toEqual([[], ['hezo_cloud']]);
	});

	it('keeps the swap when the after-sync step fails', async () => {
		await resyncManagedModel(db, masterKeyManager);
		afterSync = vi.fn(async () => {
			throw new Error('no socket');
		});
		stopFollowing = followManagedModelPolicy(db, masterKeyManager, afterSync);

		setPolicy(policy(ManagedModelAvailability.Withheld));
		await waitForBackground();

		expect(afterSync).toHaveBeenCalledTimes(1);
		expect(await rows()).toEqual([]);
	});

	const settings = (over: Partial<ManagedModelSettings> = {}): PolicyConfig => ({
		managedBy: 'Acme Cloud',
		pinned: {},
		managedModelSettings: { model: 'vendor/next-model', contextTokens: 262_144, ...over },
	});

	it('puts the policy’s settings over the config block, key by key', () => {
		setPolicy(settings());
		expect(managedModelInEffect()).toEqual({
			...MANAGED,
			model: 'vendor/next-model',
			contextTokens: 262_144,
		});
		const requestBody = { provider: { only: ['one-host'] } };
		setPolicy(
			settings({
				requestHeaders: {},
				requestBody,
				endpoint: { baseUrl: 'https://other.example/api', apiKey: 'sk-managed-2' },
			}),
		);
		expect(managedModelInEffect()).toEqual({
			baseUrl: 'https://other.example/api',
			apiKey: 'sk-managed-2',
			model: 'vendor/next-model',
			contextTokens: 262_144,
			requestHeaders: {},
			requestBody,
		});
	});

	it('provides no model from the policy alone, and none while the policy withholds it', () => {
		setPolicy({ ...settings(), pinned: { managedModel: ManagedModelAvailability.Withheld } });
		expect(managedModelInEffect()).toBeNull();
		setRuntimeConfig({ ...runtimeConfig(), managedModel: null });
		setPolicy(settings());
		expect(managedModelInEffect()).toBeNull();
	});

	// The whole point of the block: a new model on a running instance, from the
	// deployment's side alone.
	it('moves the model, its window and its request body on a swap, and back when the block goes', async () => {
		await resyncManagedModel(db, masterKeyManager);
		stopFollowing = followManagedModelPolicy(db, masterKeyManager, afterSync);
		const requestBody = { provider: { only: ['one-host'] } };

		setPolicy(settings({ requestBody }));
		await waitForBackground();
		expect(
			await selectProviderConfig(db, AiProvider.HezoCloud, AgentRuntime.ClaudeCode),
		).toMatchObject({
			defaultModel: 'vendor/next-model',
			baseUrl: MANAGED.baseUrl,
			contextTokens: 262_144,
			requestBody,
		});
		expect(afterSync).toHaveBeenCalledTimes(1);

		// The same settings again, as a deployment that writes the file on a timer.
		setPolicy(settings({ requestBody }));
		await waitForBackground();
		expect(afterSync).toHaveBeenCalledTimes(1);

		setPolicy(policy());
		await waitForBackground();
		expect(
			await selectProviderConfig(db, AiProvider.HezoCloud, AgentRuntime.ClaudeCode),
		).toMatchObject({
			defaultModel: MODEL,
			contextTokens: MANAGED.contextTokens,
			requestBody: null,
		});
	});

	it('takes a new address and its key together on a swap', async () => {
		await resyncManagedModel(db, masterKeyManager);
		stopFollowing = followManagedModelPolicy(db, masterKeyManager, afterSync);
		setPolicy(
			settings({ endpoint: { baseUrl: 'https://other.example/api', apiKey: 'sk-managed-2' } }),
		);
		await waitForBackground();
		expect(await getProviderCredential(db, masterKeyManager, AiProvider.HezoCloud)).toMatchObject({
			baseUrl: 'https://other.example/api',
			value: 'sk-managed-2',
		});
	});

	it('stops following once told to', async () => {
		await resyncManagedModel(db, masterKeyManager);
		stopFollowing = followManagedModelPolicy(db, masterKeyManager, afterSync);
		stopFollowing();
		setPolicy(policy(ManagedModelAvailability.Withheld));
		await waitForBackground();
		expect((await rows()).map(({ provider }) => provider)).toEqual(['hezo_cloud']);
	});
});

describe('a refusal on the managed credential', () => {
	it('never condemns it, and never asks a catalog', async () => {
		const fetchSpy = vi.fn();
		const originalFetch = globalThis.fetch;
		globalThis.fetch = fetchSpy as unknown as typeof fetch;
		try {
			const outcome = await condemnRejectedProviderCredential(
				{} as Db,
				{} as MasterKeyManager,
				AiProvider.HezoCloud,
				{
					configId: 'cfg',
					value: 'sk-managed-1',
					authMethod: AiAuthMethod.ApiKey,
					baseUrl: MANAGED.baseUrl,
				},
			);
			expect(outcome).toBe('not_proven');
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe('the provider routes and the managed credential', () => {
	let app: Hono<Env>;
	let db: Db;
	let token: string;
	let masterKeyManager: MasterKeyManager;
	let managedId: string;

	beforeAll(async () => {
		const ctx = await createTestApp();
		app = ctx.app;
		db = ctx.db;
		token = ctx.token;
		masterKeyManager = ctx.masterKeyManager;
		await db.query('DELETE FROM ai_provider_configs');
		await db.query(
			`INSERT INTO ai_provider_configs (provider, label, encrypted_credential, is_default, status)
			 VALUES ('anthropic', 'Mine', 'enc', true, 'verified')`,
		);
		await syncManagedModel(db, masterKeyManager, MANAGED);
		const r = await db.query<{ id: string }>(
			`SELECT id FROM ai_provider_configs WHERE provider = 'hezo_cloud'`,
		);
		managedId = r.rows[0].id;
	});
	afterAll(async () => {
		await safeClose(db);
	});

	const json = (body: unknown) => ({
		headers: { ...authHeader(token), 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});

	it('refuses to add one by hand', async () => {
		const res = await app.request('/api/ai-providers', {
			method: 'POST',
			...json({ provider: AiProvider.HezoCloud, api_key: 'sk-x' }),
		});
		expect(res.status).toBe(400);
		expect((await res.json()).error.code).toBe('INVALID_PROVIDER');
	});

	it.each([
		['edit', 'PATCH', '', { label: 'Renamed' }],
		['re-check', 'POST', '/verify', undefined],
		['delete', 'DELETE', '', undefined],
	])('refuses to %s it', async (_what, method, suffix, body) => {
		const res = await app.request(`/api/ai-providers/${managedId}${suffix}`, {
			method,
			...(body ? json(body) : { headers: authHeader(token) }),
		});
		expect(res.status).toBe(409);
		expect((await res.json()).error.code).toBe('MANAGED_PROVIDER');
		const row = await db.query<{ label: string }>(
			'SELECT label FROM ai_provider_configs WHERE id = $1',
			[managedId],
		);
		expect(row.rows[0]?.label).toBe('Base AI model');
	});

	it('lets the tenant make it the default', async () => {
		const res = await app.request(`/api/ai-providers/${managedId}/default`, {
			method: 'PATCH',
			headers: authHeader(token),
		});
		expect(res.status).toBe(200);
		const row = await db.query<{ is_default: boolean }>(
			'SELECT is_default FROM ai_provider_configs WHERE id = $1',
			[managedId],
		);
		expect(row.rows[0].is_default).toBe(true);
	});

	it('lists its one model under the provider name, asking no catalog', async () => {
		const fetchSpy = vi.fn();
		const originalFetch = globalThis.fetch;
		globalThis.fetch = fetchSpy as unknown as typeof fetch;
		try {
			const res = await app.request(`/api/ai-providers/${managedId}/models`, {
				headers: authHeader(token),
			});
			expect(res.status).toBe(200);
			expect((await res.json()).data).toEqual([{ id: MODEL, label: 'Base AI model' }]);
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
