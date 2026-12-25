import type { LocaleSettings } from '@hezo/shared';
import {
	CONTAINER_HOURS_ANCHOR_MAX_DAY,
	CONTAINER_HOURS_ANCHOR_MIN_DAY,
	MANAGED_MODEL_AVAILABILITIES,
	parseIssuerPublicKeys,
	parseLocaleSettingsPatch,
	parseProjectBrief,
	SANDBOX_BACKENDS,
	validateMnemonic,
} from '@hezo/shared';
import { z } from 'zod';
import type { HezoConfig } from './types';

/**
 * The config file's accepted shape: a deep-`Partial` of {@link HezoConfig},
 * minus the two keys that must never live in a file (`REJECTED_KEYS` rejects
 * those, plus the blocks of mechanisms this release removed).
 *
 * Every object is `.strict()`, so an unknown or misspelled key is a hard error
 * naming the key. A silently-ignored `dataDIr` is the specific failure mode a
 * config file introduces over flags, and rejecting it costs nothing.
 */

const cron = z.string().trim().min(1).describe('a seconds-precision six-field cron expression');

const positiveInt = z.int().positive();
/** Allows 0, which several settings use to mean "no limit". */
const nonNegativeInt = z.int().nonnegative();

/**
 * An operator-authored link or origin. Refused unless `https:`: a typo should be
 * loud at startup, not a dead link or a downgraded origin found later.
 */
function httpsUrl(field: string) {
	return z.url().refine((value) => value.startsWith('https://'), {
		message: `${field} must be an https: URL`,
	});
}

const databaseSchema = z
	.object({
		url: z.string().min(1).optional(),
		// One is allowed but serializes every query in the process: a deliberate
		// choice for a dense deployment, not a default. Above 100 exhausts most
		// managed Postgres plans.
		poolSize: z.int().min(1).max(100).optional(),
	})
	.strict();

const assetStorageSchema = z.object({ url: z.string().min(1).optional() }).strict();

const daytonaSchema = z
	.object({ apiKey: z.string().min(1).optional(), apiUrl: z.url().optional() })
	.strict();

const runsSchema = z
	.object({
		maxToolCalls: nonNegativeInt.optional(),
	})
	.strict();

const containersSchema = z
	.object({
		backend: z.string().min(1).optional(),
		dockerSocket: z.string().min(1).optional(),
		dockerRequestTimeoutMs: positiveInt.optional(),
		keepOld: z.boolean().optional(),
		skipMountCheck: z.boolean().optional(),
		agentBaseImage: z.string().min(1).optional(),
		daytona: daytonaSchema.optional(),
	})
	.strict();

const egressSchema = z
	.object({
		proxyAuth: z.boolean().optional(),
		allowPrivateTargets: z.boolean().optional(),
		debug: z.boolean().optional(),
	})
	.strict();

const telemetrySchema = z
	.object({ enabled: z.boolean().optional(), endpoint: z.url().optional() })
	.strict();

/** The UUID shape `projects` admits for a single allowlist entry. */
const OTLP_PROJECT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `new URL().hostname` returns IPv6 literals bracketed; the checks want the bare host. */
function stripIpv6Brackets(host: string): string {
	return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/**
 * A plaintext collector endpoint is allowed only on the machine itself, so run
 * ids, project and agent ids and token counts cannot cross a network
 * unencrypted. `127.0.0.0/8`, `::1` and `localhost` are the local collector's
 * addresses; everything else must be `https`.
 */
function isLoopbackHost(host: string): boolean {
	const bare = stripIpv6Brackets(host).toLowerCase();
	return bare === 'localhost' || bare === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare);
}

/**
 * Native OTLP export. The block is validated as a whole so the cross-key rules
 * (`enabled` needs an endpoint and a project) cannot be satisfied piecemeal, and
 * `.strict()` refuses a misspelled key rather than running with a silent default.
 *
 * The endpoint is a **base URL**: the exporter appends `/v1/traces` and
 * `/v1/metrics`.
 */
export const otlpSchema = z
	.object({
		enabled: z.boolean().optional(),
		endpoint: z.string().optional(),
		headersSecret: z
			.string()
			.regex(/^[A-Z][A-Z0-9_]{0,63}$/, {
				message: 'must be a secret name matching [A-Z][A-Z0-9_]{0,63}',
			})
			.optional(),
		protocol: z.literal('http/json').optional(),
		sampleRatio: z.number().gt(0).lte(1).optional(),
		timeoutMs: z.int().positive().optional(),
		batchSize: z.int().positive().optional(),
		maxQueueBytes: z.int().positive().optional(),
		projects: z
			.array(z.string())
			.optional()
			.superRefine((projects, ctx) => {
				if (projects === undefined) return;
				for (const entry of projects) {
					if (entry === '*') continue;
					if (OTLP_PROJECT_UUID.test(entry)) continue;
					ctx.addIssue({
						code: 'custom',
						message: `"${entry}" is neither '*' nor a project UUID`,
					});
				}
				if (projects.includes('*') && projects.length > 1) {
					ctx.addIssue({
						code: 'custom',
						message: "the wildcard '*' must stand alone",
					});
				}
			}),
		includeNames: z.boolean().optional(),
		includeErrorText: z.boolean().optional(),
	})
	.strict()
	.superRefine((otlp, ctx) => {
		const endpoint = otlp.endpoint ?? '';
		if (endpoint !== '') {
			let url: URL;
			try {
				url = new URL(endpoint);
			} catch {
				ctx.addIssue({ code: 'custom', path: ['endpoint'], message: 'must be a URL' });
				return;
			}
			if (url.protocol === 'http:') {
				const host = stripIpv6Brackets(url.hostname);
				if (!isLoopbackHost(host)) {
					ctx.addIssue({
						code: 'custom',
						path: ['endpoint'],
						message:
							`must use https for "${host}". Run ids, project and agent ids, token counts and ` +
							'optional names must not cross the network unencrypted; plain http is allowed ' +
							'only for a local collector on 127.0.0.0/8, ::1 or localhost.',
					});
				}
			} else if (url.protocol !== 'https:') {
				ctx.addIssue({
					code: 'custom',
					path: ['endpoint'],
					message: 'must be an https: URL (or http: on a loopback host)',
				});
			}
		}
		if (otlp.enabled === true) {
			if (endpoint === '') {
				ctx.addIssue({
					code: 'custom',
					path: ['endpoint'],
					message: 'is required when otlp.enabled is true',
				});
			}
			if ((otlp.projects ?? []).length === 0) {
				ctx.addIssue({
					code: 'custom',
					path: ['projects'],
					message: "must name at least one project UUID, or '*'",
				});
			}
		}
	});

const updatesSchema = z
	.object({ disabled: z.boolean().optional(), autoInstall: z.boolean().optional() })
	.strict();

const marketplaceSchema = z
	.object({ ref: z.string().min(1).optional(), baseUrl: z.url().optional() })
	.strict();

const githubSchema = z.object({ oauthClientId: z.string().min(1).optional() }).strict();

const jobsSchema = z
	.object({
		wakeupCron: cron.optional(),
		heartbeatCron: cron.optional(),
		inboxArchiveCron: cron.optional(),
		modelPinRefreshCron: cron.optional(),
		updateCheckCron: cron.optional(),
		autoInstallCron: cron.optional(),
		telemetryCron: cron.optional(),
		budgetResumeCron: cron.optional(),
		connectorHealthCron: cron.optional(),
		containerSyncCron: cron.optional(),
		containerIdleStopCron: cron.optional(),
		orphanDetectionCron: cron.optional(),
		orphanContainerSweepCron: cron.optional(),
		dbMaintenanceCron: cron.optional(),
		wakeupCoalescingMs: positiveInt.optional(),
		heartbeatCooldownSec: z.int().min(0).optional(),
		heartbeatFloorMin: positiveInt.optional(),
		inboxRetentionDays: positiveInt.optional(),
	})
	.strict();

const logCompactionSchema = z
	.object({
		cron: cron.optional(),
		batch: positiveInt.optional(),
		maxPerTick: positiveInt.optional(),
		preservedBytes: positiveInt.optional(),
	})
	.strict();

/**
 * One hash: an algorithm a browser accepts, and its 32-, 48- or 64-byte digest
 * in padded base64. A browser compares the value as a string with the encoding
 * of the script's own digest, so one of any other length matches no script and
 * the browser refuses the one it guards. One literal, because the hosted control
 * plane restates it and a test there compares the two.
 */
const SRI_HASH =
	'(?:sha256-[A-Za-z0-9+/]{43}=|sha384-[A-Za-z0-9+/]{64}|sha512-[A-Za-z0-9+/]{86}==)';

/**
 * A Subresource Integrity value a third-party script must match: one or more
 * space-separated hashes, so a deployer can roll a new script with no moment
 * where either the old or the new one is refused. A value that matches no hash
 * blocks the script, so it is checked here rather than found out in a browser.
 */
function sriList(field: string) {
	return (
		z
			.string()
			.trim()
			.regex(new RegExp(`^${SRI_HASH}(?: +${SRI_HASH})*$`), {
				message: `${field} must be one or more space-separated sha256-, sha384- or sha512- hashes, each with the whole base64 digest`,
			})
			// A browser checks a script only against the strongest algorithm the
			// list names and ignores every other entry, so a rollout listing the old
			// script under sha384 and the new under sha512 refuses the old script
			// before the new one is served.
			.refine((value) => new Set(value.split(/ +/).map(sriAlgorithm)).size === 1, {
				message: `${field} must list every hash under one algorithm: a browser checks only the strongest one listed`,
			})
	);
}

/** The algorithm an integrity hash names, as `sha384` for `sha384-...`. */
function sriAlgorithm(hash: string): string {
	return hash.slice(0, hash.indexOf('-'));
}

/**
 * A support channel. Every value is what the browser hands the widget, so each
 * is checked for the shape the widget needs rather than accepted as any string:
 * an integrity value that matches no hash blocks the script, and a malformed
 * identity hash is refused by the inbox at the owner's first message.
 */
const chatwootSupportSchema = z
	.object({
		baseUrl: httpsUrl('baseUrl'),
		websiteToken: z.string().trim().min(1),
		sdkIntegrity: sriList('sdkIntegrity'),
		identifier: z.string().trim().min(1),
		identifierHash: z.string().regex(/^[0-9a-f]{64}$/, {
			message: 'identifierHash must be 64 lowercase hex characters',
		}),
		name: z.string().trim().min(1).optional(),
		email: z.string().trim().min(1).optional(),
	})
	.strict()
	// The widget refuses to identify a contact with neither, so a block without
	// one would load a chat that can never say who is writing.
	.refine((value) => value.name !== undefined || value.email !== undefined, {
		message: 'a name or an email is required',
	});

/**
 * Product analytics. Every value lands on a script tag in the owner's browser,
 * so each is checked for the shape that tag needs: the scripts are fetched from
 * `${host}/script.js` and `${host}/recorder.js`, so a host carrying a trailing
 * slash, a query or a fragment would load nothing, and an integrity value that
 * matches no hash would block the script.
 */
const umamiAnalyticsSchema = z
	.object({
		host: httpsUrl('host').refine(
			(value) => {
				try {
					const url = new URL(value);
					return !value.endsWith('/') && url.search === '' && url.hash === '';
				} catch {
					return false;
				}
			},
			{ message: 'host must have no trailing slash, query or fragment' },
		),
		websiteId: z.guid({ message: 'websiteId must be a UUID' }),
		// Umami's own limit on a distinct id.
		distinctId: z.string().trim().min(1).max(50),
		// Both scripts run in the owner's session, so each is pinned to the exact
		// file the deployer vetted; whoever serves `host` cannot swap in another.
		scriptIntegrity: sriList('scriptIntegrity'),
		recorderIntegrity: sriList('recorderIntegrity'),
		replay: z
			.object({
				sampleRate: z.number().min(0).max(1),
				showText: z.boolean(),
			})
			.strict()
			.optional(),
	})
	.strict();

/** An HTTP header name: one or more token characters. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * Where the managed model answers. `http:` as well as `https:`: the plane is the
 * only writer, and a fleet the plane runs on one machine points it at a local
 * stand-in no agent container could trust a certificate from.
 */
const managedModelBaseUrl = z.url().refine((value) => /^https?:\/\//.test(value), {
	message: 'baseUrl must be an http: or https: URL',
});

const managedModelKey = z.string().trim().min(1);

/**
 * What a request to the managed model says, wherever it is stated: the one model
 * the key may ask for, that model's context window in tokens, the headers every
 * request carries, and the fields merged into every request's body. A header
 * value cannot hold a line break, since the CLI reads the headers one per line.
 *
 * The window is required beside the model. Claude Code guesses one for a model it
 * does not recognise, far below what these models take, and refuses any prompt
 * past it without sending a request.
 */
const managedModelRequestShape = {
	model: z.string().trim().min(1),
	contextTokens: z.int().positive(),
	requestHeaders: z
		.record(
			z.string().regex(HEADER_NAME),
			z.string().regex(/^[^\r\n]*$/, { message: 'must not contain a line break' }),
		)
		.optional(),
	requestBody: z.record(z.string().min(1), z.json()).optional(),
};

/**
 * The model a hosting control plane provides, as the config file states it once,
 * at first boot: where it answers, its key, and what each request says.
 */
const managedModelSchema = z
	.object({ baseUrl: managedModelBaseUrl, apiKey: managedModelKey, ...managedModelRequestShape })
	.strict();

/**
 * The same model as the policy restates it while the server runs, over the config
 * file's block. The address and its key move together or not at all: a key sent
 * to an address it was not made for is a key handed to somebody else.
 */
const managedModelSettingsSchema = z
	.object({
		...managedModelRequestShape,
		endpoint: z
			.object({ baseUrl: managedModelBaseUrl, apiKey: managedModelKey })
			.strict()
			.optional(),
	})
	.strict();

/**
 * The pinned-settings block. Also the shape of the standalone policy file, which
 * is why it is exported: one schema for both, so a file the deployer writes and
 * a block they inline are validated identically.
 *
 * `manageUrl` must be `https:`. Rejected at parse rather than at render because
 * it is operator-authored - a typo should be loud at startup, not a dead link
 * discovered by whoever clicks it. The renderer checks again anyway: React does
 * not reliably block a `javascript:` href.
 */
export const policySchema = z
	.object({
		managedBy: z.string().trim().min(1),
		manageUrl: httpsUrl('manageUrl').optional(),
		pinned: z
			.object({
				maxContainerMemoryGb: positiveInt.optional(),
				defaultRamCapPerContainerGb: positiveInt.optional(),
				defaultContainerDiskGb: positiveInt.optional(),
				// Zero is meaningful here and everywhere else a budget is: unlimited.
				// A deployment can therefore pin "no hours limit" as deliberately as
				// it pins a number.
				monthlyContainerHours: z.int().min(0).optional(),
				// A share of the figure above, never an addition to it: the instance
				// is capped against the total either way, and this only says how much
				// of it does not come back when the period turns.
				purchasedContainerHours: z.int().min(0).optional(),
				containerHoursAnchorDay: z
					.int()
					.min(CONTAINER_HOURS_ANCHOR_MIN_DAY)
					.max(CONTAINER_HOURS_ANCHOR_MAX_DAY)
					.optional(),
				// An instant rather than a day: what it marks is a purchase, not a
				// date that recurs.
				containerHoursSince: z.iso.datetime({ offset: true }).optional(),
				// Not a number, unlike its neighbours. A deployment whose containers
				// run somewhere the instance's own host cannot provide has to be able
				// to say so: leaving this to the operator lets them switch onto a
				// runtime that is not there and break every run.
				backend: z.enum(SANDBOX_BACKENDS).optional(),
				// Whether the managed model the deployment provides is offered at all.
				// A plan on which the customer brings their own AI withholds it, and
				// the instance removes its credential row until it is available again.
				managedModel: z.enum(MANAGED_MODEL_AVAILABILITIES).optional(),
			})
			.strict()
			.superRefine((pinned, ctx) => {
				if (pinned.purchasedContainerHours === undefined) return;
				// Refused rather than clamped: a split that does not add up would
				// render a per-period figure the plane never sold.
				if (pinned.monthlyContainerHours === undefined) {
					ctx.addIssue({
						code: 'custom',
						path: ['purchasedContainerHours'],
						message: 'is a share of "monthlyContainerHours", and that is not pinned.',
					});
				} else if (pinned.purchasedContainerHours > pinned.monthlyContainerHours) {
					ctx.addIssue({
						code: 'custom',
						path: ['purchasedContainerHours'],
						message: `is ${pinned.purchasedContainerHours}, more than the ${pinned.monthlyContainerHours} pinned as "monthlyContainerHours" it is a share of.`,
					});
				}
			}),
		managedModelSettings: managedModelSettingsSchema.optional(),
		support: z.object({ chatwoot: chatwootSupportSchema }).strict().optional(),
		analytics: z.object({ umami: umamiAnalyticsSchema }).strict().optional(),
	})
	.strict();

/**
 * Single sign-on from an external control plane.
 *
 * Present means an issuer may assert who is signing in; absent means the whole
 * mechanism is inert. Every field is required, because a half-configured issuer
 * is a security hole rather than a partial feature - there is no sensible
 * default for "which key may vouch for whom".
 *
 * This is separate from `policy`, which says an operator manages the instance.
 * The two travel together on a managed deployment but mean different things,
 * and an instance whose settings are pinned by an IT department must not
 * thereby offer a sign-in path that leads nowhere.
 */
export const ssoSchema = z
	.object({
		issuerUrl: httpsUrl('issuerUrl'),
		// Rejected here, naming the offending entry, so a mistyped rotation fails
		// at startup while an operator is watching rather than at someone's first
		// sign-in with nothing but a 401 to go on.
		issuerPublicKey: z
			.string()
			.trim()
			.min(1)
			.superRefine((value, ctx) => {
				const parsed = parseIssuerPublicKeys(value);
				if (!parsed.ok) ctx.addIssue({ code: 'custom', message: parsed.error });
			}),
		// Required like the rest of the block. An issuer that can sign a person in
		// can sign them out, and leaving it optional would mean a logout that
		// quietly does half of what it says.
		logoutUrl: httpsUrl('logoutUrl'),
		ownerSubject: z.string().trim().min(1),
		// Compared to a token's `aud` verbatim, and never read from the request:
		// the only request-time source for "this instance's host" is a header the
		// caller writes. A pasted URL is the likely typo, so refuse one.
		audience: z
			.string()
			.trim()
			.min(1)
			.refine((value) => !value.includes('/'), {
				message: 'audience is a host, not a URL - drop the scheme and any path',
			}),
	})
	.strict();

/**
 * What a first run starts from. Every key is optional, unlike `sso`, because
 * a provisioner may know the language and not the project, or the reverse;
 * an empty block is a legal way of saying "nothing".
 *
 * Both values pass through the validators the running instance applies to the
 * same data - the locale through the one behind `PATCH
 * /api/instance-settings/locale`, the brief through the one the signup form
 * and the plane apply - so a file cannot carry a value the instance would
 * refuse at a later step. The brief's cap counts code points, not UTF-16
 * units: zod's `.max()` would count an emoji twice and refuse a brief the
 * plane accepted.
 */
const localeSettingsSchema = z
	.object({
		language: z.string(),
		date_format: z.string(),
		number_format: z.string(),
	})
	.strict()
	.transform((value, ctx): LocaleSettings => {
		const parsed = parseLocaleSettingsPatch(value);
		if (!parsed.ok) {
			ctx.addIssue({ code: 'custom', message: parsed.error });
			return z.NEVER;
		}
		// The object above requires all three axes, so a patch that validated is
		// whole; the check only narrows the validator's partial for the type.
		const { language, date_format, number_format } = parsed.value;
		if (!language || !date_format || !number_format) {
			ctx.addIssue({
				code: 'custom',
				message: 'language, date_format and number_format are required',
			});
			return z.NEVER;
		}
		return { language, date_format, number_format };
	});

const projectBriefSchema = z.string().transform((value, ctx) => {
	const parsed = parseProjectBrief(value);
	if (!parsed.ok) {
		ctx.addIssue({ code: 'custom', message: parsed.error });
		return z.NEVER;
	}
	return parsed.value;
});

export const seedSchema = z
	.object({
		locale: localeSettingsSchema.optional(),
		project: z.object({ description: projectBriefSchema }).strict().optional(),
	})
	.strict();

export const configFileSchema = z
	.object({
		port: z.int().min(1).max(65535).optional(),
		dataDir: z.string().min(1).optional(),
		webUrl: z.string().optional(),
		logLevel: z.enum(['debug', 'info', 'warn', 'error']).optional(),
		open: z.boolean().optional(),

		database: databaseSchema.optional(),
		assetStorage: assetStorageSchema.optional(),
		containers: containersSchema.optional(),
		runs: runsSchema.optional(),
		egress: egressSchema.optional(),
		telemetry: telemetrySchema.optional(),
		otlp: otlpSchema.optional(),
		updates: updatesSchema.optional(),
		marketplace: marketplaceSchema.optional(),
		github: githubSchema.optional(),
		jobs: jobsSchema.optional(),
		logCompaction: logCompactionSchema.optional(),
		policy: policySchema.optional(),
		policyFile: z.string().min(1).optional(),
		sso: ssoSchema.optional(),
		seed: seedSchema.optional(),
		custodianMasterKey: z.string().optional(),
		managedModel: managedModelSchema.optional(),
	})
	.strict()
	.superRefine((file, ctx) => {
		// The row it becomes holds an encrypted key, so the boot that writes it has to
		// be unlocked, which only a held master key guarantees.
		if (file.managedModel !== undefined && file.custodianMasterKey === undefined) {
			ctx.addIssue({
				code: 'custom',
				path: ['managedModel'],
				message:
					'is set by a hosting control plane, beside "custodianMasterKey", and this file has ' +
					'none. Add a model in Settings > AI Providers instead.',
			});
		}
		if (file.custodianMasterKey === undefined) return;
		// A hosting control plane writes this key, and only beside the policy it
		// governs the instance with. Without one this is a self-hosted file, where
		// the master key belongs to the browser gate or a single startup.
		if (file.policy === undefined && file.policyFile === undefined) {
			ctx.addIssue({
				code: 'custom',
				path: ['custodianMasterKey'],
				message:
					'is set by a hosting control plane, beside "policy" or "policyFile", and this file has ' +
					'neither. Unlock a self-hosted instance from the browser gate, or pass the key to a ' +
					'single startup with HEZO_MASTER_KEY or --master-key.',
			});
		}
		if (!validateMnemonic(file.custodianMasterKey)) {
			ctx.addIssue({
				code: 'custom',
				path: ['custodianMasterKey'],
				message: 'must be the 12-word master key phrase.',
			});
		}
	});

/** What the config file may set: everything in {@link HezoConfig} bar the rejected keys. */
export type ConfigFile = z.infer<typeof configFileSchema>;

/**
 * Keys a config file may not set, by dotted path, and why. A key that is
 * structurally valid, and a mechanism that was removed, are both listed here
 * rather than left to the strict parse, which would say only "Unrecognized key"
 * and send the operator hunting for a spelling they never got wrong.
 */
const REJECTED_KEYS: Record<string, string> = {
	masterKey:
		'the master key must never be written to disk. Hezo keeps it in memory only, so a copy ' +
		'of your disk cannot decrypt your data. Unlock from the browser gate, or pass it to a ' +
		'single startup with HEZO_MASTER_KEY or --master-key.',
	reset:
		'"reset" wipes the embedded database, so a config file carrying it would wipe on every ' +
		'restart. Pass --reset on the one invocation that should start fresh.',
	// A removed mechanism, not a typo: without this entry the strict parse says
	// "Unrecognized key: chat" and the operator goes hunting for a spelling.
	chat:
		'the pinned chat container and its health check were removed - chat replies now borrow ' +
		'a task container per reply, so there is nothing to configure. Delete the "chat" block.',
	'jobs.pricingRefreshCron':
		'Hezo no longer holds model prices: budgets count tokens, so there is no price list to ' +
		'refresh. Delete the key.',
};

/** Whether `exported` sets the value at a dotted `path`. */
function setsPath(exported: object, path: string): boolean {
	let node: unknown = exported;
	for (const part of path.split('.')) {
		if (node === null || typeof node !== 'object' || !(part in node)) return false;
		node = (node as Record<string, unknown>)[part];
	}
	return true;
}

/** A config-file validation failure, already formatted for an operator to read. */
export class ConfigFileError extends Error {}

function formatIssues(path: string, issues: z.core.$ZodIssue[]): string {
	const lines = issues.map((issue) => {
		const where = issue.path.length > 0 ? issue.path.join('.') : '(root)';
		return `  ${where}: ${issue.message}`;
	});
	return `${path} is not a valid Hezo config file:\n${lines.join('\n')}`;
}

/**
 * Validate the object a config file exported. Throws {@link ConfigFileError}
 * with every problem listed, rather than the first one.
 */
/**
 * Validate a resolved `otlp` block. The config file is checked by
 * {@link configFileSchema}; this is the same schema applied again after CLI
 * flags have been merged, so a flag-derived value obeys every rule the file
 * does and a bad one refuses to start.
 */
export function validateOtlpConfig(otlp: unknown): void {
	const parsed = otlpSchema.safeParse(otlp);
	if (!parsed.success) {
		const lines = parsed.error.issues.map(
			(issue) =>
				`  otlp${issue.path.length > 0 ? `.${issue.path.join('.')}` : ''}: ${issue.message}`,
		);
		throw new ConfigFileError(`otlp configuration is not valid:\n${lines.join('\n')}`);
	}
}

export function validateConfigFile(path: string, exported: unknown): ConfigFile {
	if (exported === null || typeof exported !== 'object' || Array.isArray(exported)) {
		throw new ConfigFileError(
			`${path} must export a configuration object, e.g. "module.exports = { port: 3100 }" ` +
				`(got ${Array.isArray(exported) ? 'an array' : typeof exported}).`,
		);
	}

	for (const [key, reason] of Object.entries(REJECTED_KEYS)) {
		if (setsPath(exported, key)) throw new ConfigFileError(`${path} sets "${key}", but ${reason}`);
	}

	const parsed = configFileSchema.safeParse(exported);
	if (!parsed.success) throw new ConfigFileError(formatIssues(path, parsed.error.issues));
	return parsed.data;
}
