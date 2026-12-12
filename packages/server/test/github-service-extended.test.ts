import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	checkCommitMerged,
	computeScopeStatus,
	createGitHubRepo,
	type FetchFn,
	GitHubApiError,
	listAccessibleRepos,
	listUserOrgs,
	parseGitHubUrl,
	registerAuthKey,
	requiredRepoSetupScopes,
	validateRepoAccess,
} from '../src/services/github';
import { createGitHubSim, type GitHubSim } from './helpers/github-sim';

let sim: GitHubSim;
let prevApi: string | undefined;

beforeAll(async () => {
	sim = await createGitHubSim();
	prevApi = process.env.GITHUB_API_BASE_URL;
	process.env.GITHUB_API_BASE_URL = sim.baseUrl;
});

afterAll(async () => {
	process.env.GITHUB_API_BASE_URL = prevApi;
	await sim.destroy();
});

describe('parseGitHubUrl', () => {
	it('parses SSH, HTTPS, http, bare-host, and owner/repo shorthand forms', () => {
		expect(parseGitHubUrl('git@github.com:octo/repo.git')).toEqual({ owner: 'octo', repo: 'repo' });
		expect(parseGitHubUrl('https://github.com/octo/repo')).toEqual({ owner: 'octo', repo: 'repo' });
		expect(parseGitHubUrl('https://github.com/octo/repo.git')).toEqual({
			owner: 'octo',
			repo: 'repo',
		});
		expect(parseGitHubUrl('http://github.com/octo/repo/')).toEqual({ owner: 'octo', repo: 'repo' });
		expect(parseGitHubUrl('github.com/octo/repo')).toEqual({ owner: 'octo', repo: 'repo' });
		expect(parseGitHubUrl('octo/repo')).toEqual({ owner: 'octo', repo: 'repo' });
	});

	it('returns null for a non-GitHub or malformed URL', () => {
		expect(parseGitHubUrl('https://gitlab.com/octo/repo')).toBeNull();
		expect(parseGitHubUrl('not a url')).toBeNull();
		expect(parseGitHubUrl('octo')).toBeNull();
	});
});

describe('computeScopeStatus', () => {
	it('lists the required scopes and reports missing ones', () => {
		const required = requiredRepoSetupScopes();
		expect(computeScopeStatus([]).sufficient).toBe(false);
		expect(computeScopeStatus([]).missing).toEqual(required);
		expect(computeScopeStatus(required).sufficient).toBe(true);
		expect(computeScopeStatus(null).sufficient).toBe(false);
		const partial = computeScopeStatus(['repo']);
		expect(partial.sufficient).toBe(false);
		expect(partial.missing).not.toContain('repo');
	});
});

describe('validateRepoAccess', () => {
	it('returns accessible=true (200) for a repo the token can see', async () => {
		sim.seed({
			token: 'gho_access',
			user: { id: 5, login: 'acc', avatar_url: '', email: null },
			repos: [
				{
					id: 1,
					name: 'visible',
					full_name: 'acc/visible',
					owner: { login: 'acc' },
					private: false,
					default_branch: 'main',
					clone_url: 'https://github.com/acc/visible.git',
					ssh_url: 'git@github.com:acc/visible.git',
				},
			],
		});
		const res = await validateRepoAccess('acc', 'visible', 'gho_access');
		expect(res.accessible).toBe(true);
		expect(res.status).toBe(200);
		expect(res.canPush).toBe(true);
	});

	it('returns accessible=false (404) for a repo that does not exist', async () => {
		sim.seed({ token: 'gho_access', repos: [] });
		const res = await validateRepoAccess('acc', 'nope', 'gho_access');
		expect(res.accessible).toBe(false);
		expect(res.status).toBe(404);
		expect(res.canPush).toBeNull();
	});

	// A 200 only proves read: a read-only collaborator gets one too. Reading
	// `permissions.push` off that same response is what separates "linked and
	// readable" from "an agent's push will land".
	it('reports canPush=false for a repo the account can read but not push to', async () => {
		sim.seed({
			token: 'gho_access',
			user: { id: 5, login: 'acc', avatar_url: '', email: null },
			repos: [
				{
					id: 2,
					name: 'readonly',
					full_name: 'other/readonly',
					owner: { login: 'other' },
					private: true,
					default_branch: 'main',
					clone_url: 'https://github.com/other/readonly.git',
					ssh_url: 'git@github.com:other/readonly.git',
					permissions: { admin: false, push: false, pull: true },
				},
			],
		});
		const res = await validateRepoAccess('other', 'readonly', 'gho_access');
		expect(res.accessible).toBe(true);
		expect(res.canPush).toBe(false);
	});

	it('reports canPush=null when the response carries no usable permissions object', async () => {
		const withBody = (body: unknown) =>
			validateRepoAccess('acc', 'x', 'gho_access', async () =>
				Response.json(body as Record<string, unknown>, { status: 200 }),
			);

		// Unknown must never be reported as write access — a missing signal must
		// not manufacture a permission the account may not have.
		expect((await withBody({ full_name: 'acc/x' })).canPush).toBeNull();
		expect((await withBody({ permissions: null })).canPush).toBeNull();
		expect((await withBody({ permissions: { push: 'yes' } })).canPush).toBeNull();
	});

	it('reports canPush=null when the response body is not JSON', async () => {
		const res = await validateRepoAccess(
			'acc',
			'x',
			'gho_access',
			async () => new Response('<html>gateway error</html>', { status: 200 }),
		);
		expect(res.accessible).toBe(true);
		expect(res.canPush).toBeNull();
	});
});

describe('listUserOrgs', () => {
	it('prepends the authenticated user as a personal org, then lists real orgs', async () => {
		sim.seed({
			token: 'gho_orgs',
			user: { id: 9, login: 'me', avatar_url: 'http://av/me', email: null },
			orgs: [
				{ login: 'acme', avatar_url: 'http://av/acme' },
				{ login: 'globex', avatar_url: 'http://av/globex' },
			],
		});
		const orgs = await listUserOrgs('gho_orgs');
		expect(orgs[0]).toEqual({ login: 'me', avatar_url: 'http://av/me', is_personal: true });
		expect(orgs.map((o) => o.login)).toEqual(['me', 'acme', 'globex']);
		expect(orgs.find((o) => o.login === 'acme')?.is_personal).toBe(false);
	});

	it('follows the next-page links until every org is listed', async () => {
		const many = Array.from({ length: 150 }, (_, i) => ({
			login: `paged-org-${i}`,
			avatar_url: '',
		}));
		sim.seed({
			token: 'gho_orgs_paged',
			user: { id: 10, login: 'paged-me', avatar_url: '', email: null },
			orgs: many,
		});
		const orgs = await listUserOrgs('gho_orgs_paged');
		expect(orgs).toHaveLength(151);
		expect(orgs.at(-1)?.login).toBe('paged-org-149');
	});

	it("throws with GitHub's status and message when the org list is refused", async () => {
		sim.seed({
			token: 'gho_orgs_refused',
			user: { id: 13, login: 'refused-me', avatar_url: '', email: null },
			orgs: [{ login: 'hidden', avatar_url: '' }],
			orgsFailure: { status: 403, message: 'Missing read:org scope' },
		});
		try {
			const err = await listUserOrgs('gho_orgs_refused').catch((e: unknown) => e);
			expect(err).toBeInstanceOf(GitHubApiError);
			expect((err as GitHubApiError).status).toBe(403);
			expect((err as Error).message).toContain('Missing read:org scope');
		} finally {
			sim.seed({ orgsFailure: null });
		}
	});

	it('throws when the token itself is rejected, rather than listing nothing', async () => {
		sim.seed({ token: 'gho_valid', orgs: [] });
		const err = await listUserOrgs('gho_invalid').catch((e: unknown) => e);
		expect(err).toBeInstanceOf(GitHubApiError);
		expect((err as GitHubApiError).status).toBe(401);
	});
});

describe('listAccessibleRepos', () => {
	it('lists the personal repos (affiliation path) and filters by query', async () => {
		sim.seed({
			token: 'gho_repos',
			user: { id: 11, login: 'dev', avatar_url: '', email: null },
			repos: [
				{
					id: 1,
					name: 'alpha',
					full_name: 'dev/alpha',
					owner: { login: 'dev' },
					private: false,
					default_branch: 'main',
					clone_url: '',
					ssh_url: '',
				},
				{
					id: 2,
					name: 'beta',
					full_name: 'dev/beta',
					owner: { login: 'dev' },
					private: true,
					default_branch: 'main',
					clone_url: '',
					ssh_url: '',
				},
			],
		});
		const all = await listAccessibleRepos('dev', undefined, 'gho_repos');
		expect(all.map((r) => r.name).sort()).toEqual(['alpha', 'beta']);

		const filtered = await listAccessibleRepos('dev', 'alph', 'gho_repos');
		expect(filtered.map((r) => r.name)).toEqual(['alpha']);
	});

	it('uses the org path when the owner is not the authenticated user', async () => {
		sim.seed({
			token: 'gho_org_repos',
			user: { id: 12, login: 'someone', avatar_url: '', email: null },
			repos: [
				{
					id: 3,
					name: 'orgrepo',
					full_name: 'acme/orgrepo',
					owner: { login: 'acme' },
					private: false,
					default_branch: 'main',
					clone_url: '',
					ssh_url: '',
				},
			],
		});
		const repos = await listAccessibleRepos('acme', undefined, 'gho_org_repos');
		expect(repos.map((r) => r.full_name)).toEqual(['acme/orgrepo']);
	});

	it('searches past the first page, and lists only the first page without a query', async () => {
		const repos = Array.from({ length: 250 }, (_, i) => ({
			id: 5000 + i,
			name: i === 240 ? 'ancient-service' : `repo-${i}`,
			full_name: `bigorg/${i === 240 ? 'ancient-service' : `repo-${i}`}`,
			owner: { login: 'bigorg' },
			private: false,
			default_branch: 'main',
			clone_url: '',
			ssh_url: '',
		}));
		sim.seed({
			token: 'gho_big_org',
			user: { id: 14, login: 'big-member', avatar_url: '', email: null },
			repos,
		});
		const found = await listAccessibleRepos('bigorg', 'ancient', 'gho_big_org');
		expect(found.map((r) => r.full_name)).toEqual(['bigorg/ancient-service']);

		const firstPage = await listAccessibleRepos('bigorg', undefined, 'gho_big_org');
		expect(firstPage).toHaveLength(50);
		expect(firstPage[0].name).toBe('repo-0');
	});

	it('throws when the token is rejected, rather than listing no repos', async () => {
		sim.seed({
			token: 'gho_repos_refused',
			user: { id: 15, login: 'refused-dev', avatar_url: '', email: null },
			repos: [],
		});
		const err = await listAccessibleRepos('dev', undefined, 'gho_wrong').catch((e: unknown) => e);
		expect(err).toBeInstanceOf(GitHubApiError);
	});
});

describe('createGitHubRepo', () => {
	it('creates a personal repo (status created)', async () => {
		sim.seed({
			token: 'gho_create',
			user: { id: 20, login: 'creator', avatar_url: '', email: null },
			repos: [],
		});
		const result = await createGitHubRepo('creator', 'brand-new', true, 'gho_create');
		expect(result.status).toBe('created');
		if (result.status === 'created') {
			expect(result.full_name).toBe('creator/brand-new');
			expect(result.private).toBe(true);
			expect(result.default_branch).toBe('main');
		}
	});

	it('surfaces a duplicate name as already_exists rather than throwing', async () => {
		sim.seed({
			token: 'gho_dupe_repo',
			user: { id: 21, login: 'creator2', avatar_url: '', email: null },
			repos: [
				{
					id: 9,
					name: 'taken',
					full_name: 'creator2/taken',
					owner: { login: 'creator2' },
					private: false,
					default_branch: 'main',
					clone_url: '',
					ssh_url: '',
				},
			],
		});
		const result = await createGitHubRepo('creator2', 'taken', false, 'gho_dupe_repo');
		expect(result.status).toBe('already_exists');
		expect(result.owner).toBe('creator2');
		expect(result.name).toBe('taken');
	});

	it('creates an org repo when the owner is not the authenticated user', async () => {
		sim.seed({
			token: 'gho_org_create',
			user: { id: 22, login: 'notowner', avatar_url: '', email: null },
			repos: [],
		});
		const result = await createGitHubRepo('acme', 'org-new', true, 'gho_org_create');
		expect(result.status).toBe('created');
		if (result.status === 'created') expect(result.full_name).toBe('acme/org-new');
	});
});

describe('registerAuthKey', () => {
	it('registers an authentication key', async () => {
		sim.seed({ token: 'gho_authkey', authKeys: [] });
		const result = await registerAuthKey(
			'gho_authkey',
			'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 auth',
			'Hezo authentication key',
		);
		expect(result.status).toBe('created');
		if (result.status === 'created') expect(result.title).toBe('Hezo authentication key');
		expect(sim.state.authKeys).toHaveLength(1);
	});

	it('treats a duplicate auth key as already_exists', async () => {
		const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 auth-dup';
		sim.seed({ token: 'gho_authdup', authKeys: [{ id: 7, title: 'old', key }] });
		const result = await registerAuthKey('gho_authdup', key, 'Hezo authentication key');
		expect(result.status).toBe('already_exists');
	});

	it('throws on a non-422 failure (e.g. 401 unauthorized)', async () => {
		sim.seed({ token: 'gho_valid_key' });
		await expect(
			registerAuthKey('gho_wrong_key', 'ssh-ed25519 AAAA x', 'Hezo authentication key'),
		).rejects.toThrow(/\/user\/keys failed \(401\)/);
	});
});

describe('createGitHubRepo error path', () => {
	it('throws when the API rejects with a non-422 status', async () => {
		// A bad token is refused at the account lookup, before any create is tried,
		// and surfaces as GitHub's own 401 rather than as already_exists.
		sim.seed({ token: 'gho_valid_create', repos: [] });
		await expect(createGitHubRepo('whoever', 'x', true, 'gho_bad_create')).rejects.toThrow(
			/GitHub answered 401 for \/user/,
		);
	});
});

/**
 * The question a ref comparison inside the clone cannot answer: once a branch is
 * gone from the remote, was its work merged first or thrown away? Driven with a stub
 * `fetchFn` rather than the simulator because what is under test is the verdict
 * mapping - and specifically which responses are allowed to be *definitive*. Anything
 * short of a 200 must report `unknown`: the caller turns `not_merged` into a failed
 * run, and a renamed repo or a throttled minute is no evidence anyone lost work.
 */
describe('checkCommitMerged', () => {
	const stub =
		(res: Partial<Response> | Error): FetchFn =>
		async () => {
			if (res instanceof Error) throw res;
			return res as Response;
		};
	const ok = (body: unknown): FetchFn =>
		stub({ status: 200, json: async () => body } as Partial<Response>);

	it('is merged when any associated pull request has been merged', async () => {
		const verdict = await checkCommitMerged(
			'octo',
			'repo',
			'abc123',
			'tok',
			ok([{ number: 1, merged_at: '2026-08-08T04:53:02Z' }]),
		);
		expect(verdict).toBe('merged');
	});

	it('is not merged when the only associated pull requests are unmerged', async () => {
		expect(
			await checkCommitMerged(
				'octo',
				'repo',
				'abc123',
				'tok',
				ok([{ number: 1, merged_at: null }]),
			),
		).toBe('not_merged');
	});

	it('is not merged when no pull request ever carried the commit', async () => {
		// A branch pushed and then thrown away - the case the guard exists for.
		expect(await checkCommitMerged('octo', 'repo', 'abc123', 'tok', ok([]))).toBe('not_merged');
	});

	it.each([404, 403, 429, 500])('is unknown on a %i, never not_merged', async (status) => {
		expect(
			await checkCommitMerged(
				'octo',
				'repo',
				'abc123',
				'tok',
				stub({ status } as Partial<Response>),
			),
		).toBe('unknown');
	});

	it('is unknown when the host is unreachable', async () => {
		expect(
			await checkCommitMerged('octo', 'repo', 'abc123', 'tok', stub(new Error('ECONNRESET'))),
		).toBe('unknown');
	});

	it('is unknown when the body is not a readable list', async () => {
		expect(
			await checkCommitMerged(
				'octo',
				'repo',
				'abc123',
				'tok',
				stub({
					status: 200,
					json: async () => {
						throw new Error('not json');
					},
				} as Partial<Response>),
			),
		).toBe('unknown');
		expect(await checkCommitMerged('octo', 'repo', 'abc123', 'tok', ok({ message: 'nope' }))).toBe(
			'unknown',
		);
	});

	it('asks the commit-to-pull-request endpoint, bearing the repo credential', async () => {
		const calls: Array<{ url: string; auth: string | undefined }> = [];
		const spy: FetchFn = async (input, init) => {
			calls.push({
				url: String(input),
				auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
			});
			return { status: 200, json: async () => [] } as Response;
		};
		await checkCommitMerged('octo', 'repo', 'deadbee', 'gho_tok', spy);
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toContain('/repos/octo/repo/commits/deadbee/pulls');
		expect(calls[0].auth).toBe('Bearer gho_tok');
	});
});
