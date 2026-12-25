/**
 * The managed provider's one credential row, kept in step with the hosted config.
 *
 * A hosting control plane writes `managedModel` beside the held master key, and
 * restates it in the policy (`managedModelSettings`) when the model changes. Every
 * boot, and every policy swap that moves it, makes the row match: inserted when
 * absent, rewritten only where it differs, and removed when the block is. Nobody
 * edits the row by hand (the routes refuse), so those two are its only source.
 */

import { isDeepStrictEqual } from 'node:util';
import {
	AI_PROVIDER_INFO,
	AiAuthMethod,
	AiProvider,
	AiProviderStatus,
	ManagedModelAvailability,
} from '@hezo/shared';
import { onPolicyChange, runtimeConfig } from '../config/runtime';
import type { ManagedModelConfig, PolicyConfig } from '../config/types';
import { decrypt, encrypt } from '../crypto/encryption';
import type { MasterKeyManager } from '../crypto/master-key';
import type { Db } from '../db/database';
import { trackBackground } from '../lib/background';
import { type KeyedLockRegistry, withKeyedLock } from '../lib/keyed-lock';
import { withTransaction } from '../lib/sql';
import { logger } from '../logger';
import { deleteAiProviderConfig } from './ai-provider-keys';

const MANAGED_PROVIDER = AiProvider.HezoCloud;
const MANAGED_LABEL = AI_PROVIDER_INFO[MANAGED_PROVIDER].name;

interface ManagedRow {
	id: string;
	label: string;
	auth_method: string;
	status: string;
	encrypted_credential: string;
	default_model: string | null;
	runtime: string | null;
	metadata: Record<string, unknown> | null;
}

/** The metadata a managed row carries: its endpoint, its model's window and what each request says. */
function managedMetadata(managed: ManagedModelConfig): Record<string, unknown> {
	return {
		base_url: managed.baseUrl,
		context_tokens: managed.contextTokens,
		...(Object.keys(managed.requestHeaders).length > 0
			? { request_headers: managed.requestHeaders }
			: {}),
		...(Object.keys(managed.requestBody).length > 0 ? { request_body: managed.requestBody } : {}),
	};
}

/**
 * Point every agent set to the managed model at the model it is now.
 *
 * An override stores the model's name, and the key serves one model: an agent
 * still naming the last one would have every run refused, and its settings page
 * would show a model the list no longer has.
 */
async function moveOverrides(db: Db, model: string): Promise<void> {
	await db.query(
		`UPDATE member_agents SET model_override_model = $2, updated_at = now()
		  WHERE model_override_provider = $1::ai_provider AND model_override_model <> $2`,
		[MANAGED_PROVIDER, model],
	);
}

/**
 * Make the managed row match the hosted config, or remove it when the config
 * provides none.
 *
 * A new row becomes the default only when no row is, so a tenant who made their
 * own credential the default keeps it. A changed key starts unheld, as any
 * replacement credential does: a hold belongs to the key that was refused.
 * Removal goes through the ordinary delete, which hands a held default on.
 */
export async function syncManagedModel(
	db: Db,
	masterKeyManager: MasterKeyManager,
	managed: ManagedModelConfig | null,
): Promise<void> {
	const encryptionKey = masterKeyManager.getKey();
	if (!encryptionKey) throw new Error('Master key not available');

	const existing = await db.query<ManagedRow>(
		`SELECT id, label, auth_method, status, encrypted_credential, default_model, runtime, metadata
		   FROM ai_provider_configs
		  WHERE provider = $1::ai_provider
		  ORDER BY created_at ASC, id ASC`,
		[MANAGED_PROVIDER],
	);

	if (!managed) {
		for (const row of existing.rows) await deleteAiProviderConfig(db, row.id);
		return;
	}

	const [row, ...extra] = existing.rows;
	for (const stray of extra) await deleteAiProviderConfig(db, stray.id);

	if (!row) {
		await withTransaction(db, async () => {
			await db.query(
				`INSERT INTO ai_provider_configs
				   (provider, auth_method, label, encrypted_credential, is_default, metadata, default_model, status)
				 VALUES ($1::ai_provider, $2::ai_auth_method, $3, $4,
				         NOT EXISTS (SELECT 1 FROM ai_provider_configs WHERE is_default),
				         $5::jsonb, $6, $7)`,
				[
					MANAGED_PROVIDER,
					AiAuthMethod.ApiKey,
					MANAGED_LABEL,
					encrypt(managed.apiKey, encryptionKey),
					JSON.stringify(managedMetadata(managed)),
					managed.model,
					AiProviderStatus.Verified,
				],
			);
			await moveOverrides(db, managed.model);
		});
		return;
	}

	const keyChanged = decrypt(row.encrypted_credential, encryptionKey) !== managed.apiKey;
	const unchanged =
		!keyChanged &&
		row.label === MANAGED_LABEL &&
		row.auth_method === AiAuthMethod.ApiKey &&
		row.status === AiProviderStatus.Verified &&
		row.default_model === managed.model &&
		row.runtime === null &&
		isDeepStrictEqual(row.metadata, managedMetadata(managed));
	if (unchanged) return;

	await withTransaction(db, async () => {
		await db.query(
			`UPDATE ai_provider_configs
			    SET label = $2, auth_method = $3::ai_auth_method, status = $4, default_model = $5,
			        runtime = NULL, metadata = $6::jsonb,
			        encrypted_credential = CASE WHEN $7::boolean THEN $8 ELSE encrypted_credential END,
			        usage_limited_until = CASE WHEN $7::boolean THEN NULL ELSE usage_limited_until END,
			        updated_at = now()
			  WHERE id = $1`,
			[
				row.id,
				MANAGED_LABEL,
				AiAuthMethod.ApiKey,
				AiProviderStatus.Verified,
				managed.model,
				JSON.stringify(managedMetadata(managed)),
				keyChanged,
				keyChanged ? encrypt(managed.apiKey, encryptionKey) : null,
			],
		);
		await moveOverrides(db, managed.model);
	});
}

const log = logger.child('managed-model');

/**
 * The managed model this instance should carry now: the hosted config's block
 * with the policy's settings over it, or none while the policy withholds it. The
 * policy cannot provide a model on its own: with no block there is nothing to
 * restate.
 *
 * Read inside the call, never captured: the policy is reloaded while the server
 * runs, and a plan change or a new model is what moves it.
 */
export function managedModelInEffect(
	policy: PolicyConfig | null = runtimeConfig().policy,
): ManagedModelConfig | null {
	if (policy?.pinned.managedModel === ManagedModelAvailability.Withheld) return null;
	const configured = runtimeConfig().managedModel;
	if (!configured || !policy?.managedModelSettings) return configured;
	const { endpoint, ...settings } = policy.managedModelSettings;
	return { ...configured, ...settings, ...endpoint };
}

/**
 * One sync at a time. The boot's sync and a policy change landing during it would
 * otherwise both read no row and both insert one; the second would then see a
 * stray and delete it, which is correct but hands the default around for nothing.
 * Held only across the sync's few statements, never across a request.
 */
const syncLocks: KeyedLockRegistry = new Map();
const SYNC_LOCK_KEY = 'managed-model';

/** Make the managed row match what the config and the policy now say. */
export function resyncManagedModel(db: Db, masterKeyManager: MasterKeyManager): Promise<void> {
	return withKeyedLock(syncLocks, SYNC_LOCK_KEY, () =>
		syncManagedModel(db, masterKeyManager, managedModelInEffect()),
	);
}

/**
 * Re-sync whenever a policy swap moves the managed model, and only then: whether
 * it is offered, or anything the policy restates about it.
 *
 * The row is the one place every reader of credentials looks, so removing it on
 * `withheld` and writing it back on `available` reaches the provider list, the
 * default, chat and every run with no second check anywhere else. Returns the
 * call that stops listening.
 *
 * **`afterSync` is what a credential mutation through the API would have done
 * next**, which a policy swap has no request to do: tell open clients the list
 * changed, and send a hosted signup brief the model's return has made
 * deliverable. It runs only after a sync that went through, and a failure in it
 * is logged rather than undoing the sync.
 */
export function followManagedModelPolicy(
	db: Db,
	masterKeyManager: MasterKeyManager,
	afterSync: () => Promise<void>,
): () => void {
	return onPolicyChange((previous, next) => {
		if (isDeepStrictEqual(managedModelInEffect(previous), managedModelInEffect(next))) return;
		trackBackground(
			resyncManagedModel(db, masterKeyManager).then(
				() =>
					afterSync().catch((err) => {
						log.error('could not finish applying the managed model the policy now asks for:', err);
					}),
				(err) => {
					log.error('could not apply the managed model the policy now asks for:', err);
				},
			),
		);
	});
}
