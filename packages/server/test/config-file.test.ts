import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfigFile } from '../src/config/load';
import { resetRuntimeConfig, runtimeConfig, setRuntimeConfig } from '../src/config/runtime';
import { DEFAULT_CONFIG } from '../src/config/types';

// `require` caches by resolved path, so every fixture needs its own filename
// rather than one file rewritten between cases.
const dir = mkdtempSync(join(tmpdir(), 'hezo-config-file-'));
let seq = 0;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function write(body: string): string {
	const path = join(dir, `c${seq++}.cjs`);
	writeFileSync(path, body);
	return path;
}

describe('loadConfigFile', () => {
	it('loads a plain object export', () => {
		const path = write("module.exports = { port: 4321, logLevel: 'debug' };");
		expect(loadConfigFile(path)).toEqual({ port: 4321, logLevel: 'debug' });
	});

	it('loads nested groups', () => {
		const path = write(
			"module.exports = { database: { url: 'postgres://h/db', poolSize: 20 }, jobs: { wakeupCron: '* * * * * *' } };",
		);
		expect(loadConfigFile(path)).toEqual({
			database: { url: 'postgres://h/db', poolSize: 20 },
			jobs: { wakeupCron: '* * * * * *' },
		});
	});

	it('runs the file as real JavaScript, so it can compute values', () => {
		// The property a `.cjs` config buys over a static format: an operator can
		// read a side file, which is how the systemd deploy supplies its webUrl.
		const side = join(dir, 'side-value');
		writeFileSync(side, '  https://hezo.example.com\n');
		const path = write(
			`const { readFileSync } = require('node:fs');\nmodule.exports = { webUrl: readFileSync(${JSON.stringify(side)}, 'utf8').trim() };`,
		);
		expect(loadConfigFile(path).webUrl).toBe('https://hezo.example.com');
	});

	it('names the path, not the compiled binary, when the file is missing', () => {
		const missing = join(dir, 'does-not-exist.cjs');
		// The module resolver's own message blames `/$bunfs/root/…` as the requiring
		// module in a compiled binary, which reads as a Hezo bug rather than a typo.
		expect(() => loadConfigFile(missing)).toThrow(/No config file at .*does-not-exist\.cjs/);
		expect(() => loadConfigFile(missing)).not.toThrow(/bunfs/);
	});

	it('surfaces a syntax error in the file', () => {
		const path = write('module.exports = { port: ;;; };');
		expect(() => loadConfigFile(path)).toThrow(/Could not load the config file/);
	});

	it('surfaces an error the file itself throws', () => {
		const path = write("throw new Error('operator blew up');");
		expect(() => loadConfigFile(path)).toThrow(/operator blew up/);
	});

	it('rejects a non-object export', () => {
		expect(() => loadConfigFile(write('module.exports = 42;'))).toThrow(
			/must export a configuration object/,
		);
		expect(() => loadConfigFile(write('module.exports = [1, 2];'))).toThrow(/an array/);
	});

	describe('validation', () => {
		it('names an unknown key rather than ignoring it', () => {
			// The specific failure a config file introduces over flags: a typo that
			// silently does nothing. `.strict()` turns it into an error naming the key.
			const path = write("module.exports = { dataDIr: '/oops' };");
			expect(() => loadConfigFile(path)).toThrow(/dataDIr/);
		});

		it('names an unknown key inside a nested group', () => {
			const path = write("module.exports = { jobs: { wakuepCron: '* * * * * *' } };");
			expect(() => loadConfigFile(path)).toThrow(/wakuepCron/);
		});

		it('rejects a wrong-typed value and says where', () => {
			const path = write("module.exports = { port: 'three thousand' };");
			expect(() => loadConfigFile(path)).toThrow(/port/);
		});

		it('rejects an out-of-range port', () => {
			expect(() => loadConfigFile(write('module.exports = { port: 99999 };'))).toThrow(/port/);
		});

		it('rejects a database pool size outside the supported band', () => {
			expect(() =>
				loadConfigFile(write('module.exports = { database: { poolSize: 0 } };')),
			).toThrow(/poolSize/);
			expect(() =>
				loadConfigFile(write('module.exports = { database: { poolSize: 500 } };')),
			).toThrow(/poolSize/);
		});

		// One is the dense-deployment setting: it serializes every query in the
		// process, so it is a deliberate choice rather than a default, but nothing
		// holds a connection outside a transaction any more so it is not a deadlock.
		it('accepts a pool of one', () => {
			expect(
				loadConfigFile(write('module.exports = { database: { poolSize: 1 } };')).database?.poolSize,
			).toBe(1);
		});

		it('reports every problem at once, not just the first', () => {
			const path = write("module.exports = { port: 99999, logLevel: 'chatty' };");
			expect(() => loadConfigFile(path)).toThrow(/port[\s\S]*logLevel/);
		});

		it('refuses a masterKey, explaining why rather than calling it a typo', () => {
			const path = write("module.exports = { masterKey: 'twelve words here' };");
			expect(() => loadConfigFile(path)).toThrow(/masterKey/);
			expect(() => loadConfigFile(path)).toThrow(/never be written to disk/);
			expect(() => loadConfigFile(path)).toThrow(/HEZO_MASTER_KEY/);
		});

		describe('custodianMasterKey', () => {
			const PHRASE =
				'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

			const POLICY = "{ managedBy: 'Hezo Cloud', pinned: {} }";

			it('is accepted beside the policy a hosting control plane writes', () => {
				const inline = write(
					`module.exports = { policy: ${POLICY}, custodianMasterKey: '${PHRASE}' };`,
				);
				expect(loadConfigFile(inline).custodianMasterKey).toBe(PHRASE);

				const fromFile = write(
					`module.exports = { policyFile: '/etc/hezo/policy.json', custodianMasterKey: '${PHRASE}' };`,
				);
				expect(loadConfigFile(fromFile).custodianMasterKey).toBe(PHRASE);
			});

			// A self-hosted file carrying the key would write the master key to disk
			// beside the data it protects.
			it('is refused without one, pointing at the self-hosted ways in', () => {
				const path = write(`module.exports = { custodianMasterKey: '${PHRASE}' };`);
				expect(() => loadConfigFile(path)).toThrow(/custodianMasterKey[\s\S]*policyFile/);
				expect(() => loadConfigFile(path)).toThrow(/HEZO_MASTER_KEY/);
			});

			it('is refused when it is not a master key phrase', () => {
				const path = write(
					`module.exports = { policy: ${POLICY}, custodianMasterKey: 'not a phrase' };`,
				);
				expect(() => loadConfigFile(path)).toThrow(/custodianMasterKey: must be the 12-word/);
			});

			it('never repeats the key in what it reports', () => {
				const path = write(`module.exports = { custodianMasterKey: '${PHRASE}' };`);
				expect(() => loadConfigFile(path)).toThrow(
					expect.objectContaining({ message: expect.not.stringContaining('abandon') }),
				);
			});
		});

		describe('managedModel', () => {
			const PHRASE =
				'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
			const HOSTED = `policy: { managedBy: 'Hezo Cloud', pinned: {} }, custodianMasterKey: '${PHRASE}'`;
			const MODEL_BLOCK = (extra = '') =>
				`managedModel: { baseUrl: 'https://models.example/api', model: 'vendor/model', apiKey: 'sk-managed', contextTokens: 1048576${extra} }`;

			it('is accepted beside a held master key', () => {
				const path = write(
					`module.exports = { ${HOSTED}, ${MODEL_BLOCK(", requestHeaders: { 'x-session-id': 'tenant-1' }")} };`,
				);
				expect(loadConfigFile(path).managedModel).toEqual({
					baseUrl: 'https://models.example/api',
					model: 'vendor/model',
					apiKey: 'sk-managed',
					contextTokens: 1_048_576,
					requestHeaders: { 'x-session-id': 'tenant-1' },
				});
			});

			it('takes fields for every request body, and refuses a body that is not an object', () => {
				const path = write(
					`module.exports = { ${HOSTED}, ${MODEL_BLOCK(", requestBody: { provider: { only: ['one-host'] } }")} };`,
				);
				expect(loadConfigFile(path).managedModel?.requestBody).toEqual({
					provider: { only: ['one-host'] },
				});
				const other = write(
					`module.exports = { ${HOSTED}, ${MODEL_BLOCK(", requestBody: 'provider'")} };`,
				);
				expect(() => loadConfigFile(other)).toThrow(/requestBody/);
			});

			// Claude Code guesses a window for a model it does not know, and refuses past the guess.
			it('is refused without the model’s window, or with one that is not a positive whole number', () => {
				const block = (window: string) =>
					`module.exports = { ${HOSTED}, managedModel: { baseUrl: 'https://models.example/api', model: 'm', apiKey: 'k'${window} } };`;
				expect(() => loadConfigFile(write(block('')))).toThrow(/contextTokens/);
				for (const bad of [
					', contextTokens: 0',
					', contextTokens: 1.5',
					", contextTokens: '1048576'",
				]) {
					expect(() => loadConfigFile(write(block(bad))), bad).toThrow(/contextTokens/);
				}
			});

			// The row it becomes is encrypted, so only a boot that is sure to unlock can write it.
			it('is refused without a held master key, pointing at the settings page', () => {
				const path = write(
					`module.exports = { policy: { managedBy: 'Hezo Cloud', pinned: {} }, ${MODEL_BLOCK()} };`,
				);
				expect(() => loadConfigFile(path)).toThrow(/managedModel[\s\S]*custodianMasterKey/);
				expect(() => loadConfigFile(path)).toThrow(/Settings > AI Providers/);
			});

			// A plane running its fleet on one machine points it at a plain-HTTP stand-in.
			it('takes an http endpoint, and refuses one that is neither http nor https', () => {
				const plain = write(
					`module.exports = { ${HOSTED}, managedModel: { baseUrl: 'http://models.local:4100/api', model: 'm', apiKey: 'k', contextTokens: 1048576 } };`,
				);
				expect(loadConfigFile(plain).managedModel?.baseUrl).toBe('http://models.local:4100/api');

				const other = write(
					`module.exports = { ${HOSTED}, managedModel: { baseUrl: 'ftp://models.example/api', model: 'm', apiKey: 'k', contextTokens: 1048576 } };`,
				);
				expect(() => loadConfigFile(other)).toThrow(/baseUrl must be an http: or https: URL/);
			});

			// The CLI reads the headers one per line, so a line break would forge a second header.
			it('is refused with a header value carrying a line break', () => {
				const path = write(
					`module.exports = { ${HOSTED}, ${MODEL_BLOCK(", requestHeaders: { 'x-session-id': 'a\\nx-other: b' }")} };`,
				);
				expect(() => loadConfigFile(path)).toThrow(/must not contain a line break/);
			});

			it('is refused with a header name that is not one', () => {
				const path = write(
					`module.exports = { ${HOSTED}, ${MODEL_BLOCK(", requestHeaders: { 'bad name': 'v' }")} };`,
				);
				expect(() => loadConfigFile(path)).toThrow(/requestHeaders\.bad name: Invalid key/);
			});

			it('never repeats the key in what it reports', () => {
				const path = write(
					`module.exports = { policy: { managedBy: 'Hezo Cloud', pinned: {} }, ${MODEL_BLOCK()} };`,
				);
				expect(() => loadConfigFile(path)).toThrow(
					expect.objectContaining({ message: expect.not.stringContaining('sk-managed') }),
				);
			});
		});

		it('refuses the removed price refresh schedule, naming why rather than ignoring it', () => {
			const path = write("module.exports = { jobs: { pricingRefreshCron: '0 0 3 * * *' } };");
			expect(() => loadConfigFile(path)).toThrow(/jobs\.pricingRefreshCron/);
			expect(() => loadConfigFile(path)).toThrow(/budgets count tokens/);
		});

		it('still accepts the jobs block without the removed key', () => {
			const path = write("module.exports = { jobs: { heartbeatCron: '0 */5 * * * *' } };");
			expect(() => loadConfigFile(path)).not.toThrow();
		});

		it('refuses a reset key, which would wipe the database on every restart', () => {
			const path = write('module.exports = { reset: true };');
			expect(() => loadConfigFile(path)).toThrow(/wipe on every[\s\S]*restart/);
			expect(() => loadConfigFile(path)).toThrow(/--reset/);
		});
	});
});

describe('the sso block', () => {
	const KEY = 'a'.repeat(64);
	const OTHER = 'b'.repeat(64);

	function sso(overrides: string): string {
		return write(
			`module.exports = { sso: { issuerUrl: 'https://app.hezo.ai', logoutUrl: 'https://app.hezo.ai/logout', issuerPublicKey: 'k1:${KEY}', ownerSubject: 'acct-1', audience: 'alice.app.hezo.ai', ${overrides} } };`,
		);
	}

	it('accepts a complete block', () => {
		expect(loadConfigFile(sso('')).sso).toEqual({
			issuerUrl: 'https://app.hezo.ai',
			logoutUrl: 'https://app.hezo.ai/logout',
			issuerPublicKey: `k1:${KEY}`,
			ownerSubject: 'acct-1',
			audience: 'alice.app.hezo.ai',
		});
	});

	it('accepts several issuer keys, so an issuer can rotate', () => {
		const path = sso(`issuerPublicKey: 'k1:${KEY},k2:${OTHER}'`);
		expect(loadConfigFile(path).sso?.issuerPublicKey).toBe(`k1:${KEY},k2:${OTHER}`);
	});

	// A half-configured issuer is a hole, not a partial feature.
	it.each([
		'issuerUrl',
		'logoutUrl',
		'issuerPublicKey',
		'ownerSubject',
		'audience',
	])('refuses a block missing %s', (field) => {
		const full = {
			issuerUrl: "'https://app.hezo.ai'",
			logoutUrl: "'https://app.hezo.ai/logout'",
			issuerPublicKey: `'k1:${KEY}'`,
			ownerSubject: "'acct-1'",
			audience: "'alice.app.hezo.ai'",
		} as Record<string, string>;
		delete full[field];
		const body = Object.entries(full)
			.map(([k, v]) => `${k}: ${v}`)
			.join(', ');
		expect(() => loadConfigFile(write(`module.exports = { sso: { ${body} } };`))).toThrow(
			new RegExp(field),
		);
	});

	// The list fails at startup naming the entry, not at someone's first login.
	it.each([
		['a key that is not kid:hex', `'${KEY}'`, /not in kid:hex form/],
		['a short key', "'k1:abcd'", /lowercase hex/],
		['an uppercase key', `'k1:${KEY.toUpperCase()}'`, /lowercase hex/],
		['a repeated kid', `'k1:${KEY},k1:${OTHER}'`, /listed more than once/],
	])('rejects %s', (_label, value, expected) => {
		expect(() => loadConfigFile(sso(`issuerPublicKey: ${value}`))).toThrow(expected);
	});

	it('rejects an audience given as a URL', () => {
		expect(() => loadConfigFile(sso("audience: 'https://alice.app.hezo.ai'"))).toThrow(
			/audience is a host/,
		);
	});

	it('rejects a plain-http issuer', () => {
		expect(() => loadConfigFile(sso("issuerUrl: 'http://app.hezo.ai'"))).toThrow(
			/issuerUrl must be an https: URL/,
		);
	});

	it('rejects an unknown key inside the block', () => {
		expect(() => loadConfigFile(sso('hosted: true'))).toThrow(/hosted/);
	});
});
describe('the seed block', () => {
	const LOCALE = "locale: { language: 'de', date_format: 'dmy', number_format: 'comma-dot' }";

	function seed(body: string): string {
		return write(`module.exports = { seed: { ${body} } };`);
	}

	it('accepts a locale and a project brief', () => {
		expect(
			loadConfigFile(seed(`${LOCALE}, project: { description: '  A gym newsletter.  ' }`)).seed,
		).toEqual({
			locale: { language: 'de', date_format: 'dmy', number_format: 'comma-dot' },
			project: { description: 'A gym newsletter.' },
		});
	});

	it('accepts either half alone, and an empty block', () => {
		expect(loadConfigFile(seed(LOCALE)).seed).toEqual({
			locale: { language: 'de', date_format: 'dmy', number_format: 'comma-dot' },
		});
		expect(loadConfigFile(seed("project: { description: 'Just a brief.' }")).seed).toEqual({
			project: { description: 'Just a brief.' },
		});
		expect(loadConfigFile(seed('')).seed).toEqual({});
	});

	it('is absent, not null, when the file does not name it', () => {
		expect(loadConfigFile(write('module.exports = { port: 1 };')).seed).toBeUndefined();
	});

	// The cap counts code points: 2,000 emoji are 4,000 UTF-16 units and must
	// pass, since the signup form that accepted them counts the same way.
	it('bounds the brief in code points, not UTF-16 units', () => {
		const smile = '\u{1F600}';
		expect(loadConfigFile(seed(`project: { description: '${smile}'.repeat(2000) }`)).seed).toEqual({
			project: { description: '\u{1F600}'.repeat(2000) },
		});
		expect(() => loadConfigFile(seed(`project: { description: '${smile}'.repeat(2001) }`))).toThrow(
			/seed\.project\.description: brief must be at most 2000 characters \(got 2001\)/,
		);
	});

	it.each([
		['an empty brief', "project: { description: '   ' }", /must not be empty/],
		[
			'a control character in the brief',
			"project: { description: 'a\\u0007b' }",
			/control characters/,
		],
		['an unknown project key', "project: { description: 'x', name: 'y' }", /name/],
		['an unknown seed key', "${LOCALE}, team: 'blank'", /team/],
		[
			'an unsupported language',
			"locale: { language: 'xx', date_format: 'dmy', number_format: 'comma-dot' }",
			/language must be one of/,
		],
		['a locale missing an axis', "locale: { language: 'de', date_format: 'dmy' }", /number_format/],
	])('refuses %s', (_label, body, expected) => {
		expect(() => loadConfigFile(seed(body.replace('${LOCALE}', LOCALE)))).toThrow(expected);
	});
});

describe('runtimeConfig', () => {
	it('serves the built-in defaults until one is set', () => {
		resetRuntimeConfig();
		// A unit test that imports a service without booting the server must not
		// have to arrange config it does not care about.
		expect(runtimeConfig()).toBe(DEFAULT_CONFIG);
		expect(runtimeConfig().jobs.wakeupCron).toBe('*/5 * * * * *');
	});

	it('serves what was set, then goes back to defaults on reset', () => {
		const custom = { ...DEFAULT_CONFIG, port: 4321 };
		setRuntimeConfig(custom);
		expect(runtimeConfig().port).toBe(4321);
		resetRuntimeConfig();
		expect(runtimeConfig().port).toBe(DEFAULT_CONFIG.port);
	});
});
