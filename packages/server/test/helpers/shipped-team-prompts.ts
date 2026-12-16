import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Every role prompt of a shipped marketplace team, keyed by role slug (`captain` for the
 * Captain). Reads the committed team file, where partials are already baked in, because
 * that is the prompt a provisioned project receives.
 */
export function shippedTeamPrompts(teamSlug: string): Record<string, string> {
	const dir = process.env.HEZO_MARKETPLACE_DIR;
	if (!dir) throw new Error('HEZO_MARKETPLACE_DIR must be set in tests');
	const team = JSON.parse(readFileSync(join(dir, 'teams', `${teamSlug}.json`), 'utf8')) as {
		captain: { system_prompt: string };
		roster: { slug: string; system_prompt: string }[];
	};
	return Object.fromEntries([
		['captain', team.captain.system_prompt],
		...team.roster.map((r) => [r.slug, r.system_prompt]),
	]);
}
