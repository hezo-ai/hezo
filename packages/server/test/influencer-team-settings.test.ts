import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The Social Media Marketing team works to three settings the admin picks at onboarding -
 * Publishing, Checks and Competitive research - recorded in the Custom Prompt. Every role
 * reads them, so a role that loses the settings block, or keeps a hard-coded "every piece
 * is checked" rule, goes on enforcing a check the admin turned off.
 *
 * Reads the shipped team file, where partials are already baked in, because that is the
 * prompt a provisioned project receives.
 */
interface ShippedRole {
	slug: string;
	system_prompt: string;
}
interface ShippedTeam {
	captain: { system_prompt: string };
	roster: ShippedRole[];
}

function shippedTeam(): ShippedTeam {
	const dir = process.env.HEZO_MARKETPLACE_DIR;
	if (!dir) throw new Error('HEZO_MARKETPLACE_DIR must be set in tests');
	return JSON.parse(readFileSync(join(dir, 'teams', 'influencer.json'), 'utf8')) as ShippedTeam;
}

const SETTINGS = ['**Publishing**', '**Checks**', '**Competitive research**'];

describe('Social Media Marketing team settings', () => {
	const team = shippedTeam();
	const prompts = [
		{ slug: 'captain', system_prompt: team.captain.system_prompt },
		...team.roster.map((r) => ({ slug: r.slug, system_prompt: r.system_prompt })),
	];

	it('gives every role the settings table with each setting and its default', () => {
		for (const { slug, system_prompt } of prompts) {
			expect(system_prompt, slug).toContain('## How the team works');
			for (const setting of SETTINGS) expect(system_prompt, slug).toContain(setting);
			expect(system_prompt, slug).toContain(
				'Use the default for a setting the team preferences do not record.',
			);
			expect(system_prompt, slug).toContain('Only the admin changes a setting.');
			expect(system_prompt, slug).not.toContain('{{> partials/');
		}
	});

	it('has the Captain ask the three settings at onboarding and record them in the Custom Prompt', () => {
		const captain = team.captain.system_prompt;
		const onboarding = captain.slice(
			captain.indexOf('1. **Ask the admin'),
			captain.indexOf('2. **Suggest goals.**'),
		);
		expect(onboarding).toContain('**How the team works**');
		for (const setting of SETTINGS) expect(onboarding).toContain(setting);
		expect(captain).toContain('3. **Record how the team works.**');
		expect(captain).toContain('`edit_project_custom_prompt`');
		expect(captain).toContain('**Ask once when a project has no recorded settings.**');
	});

	it('leaves no role with a check that ignores the Checks setting', () => {
		for (const { slug, system_prompt } of prompts) {
			expect(system_prompt, slug).not.toContain('Nothing skips you');
			expect(system_prompt, slug).not.toContain('Content does not skip you');
			expect(system_prompt, slug).not.toContain('content-approval policy');
		}
		const byRole = Object.fromEntries(prompts.map((p) => [p.slug, p.system_prompt]));
		expect(byRole['content-editor']).toContain(
			'Content skips you only while **Checks** is `none`.',
		);
		expect(byRole['content-writer']).toContain(
			'While **Checks** is `none`, hand it to the Brand Strategist instead.',
		);
		expect(byRole['media-producer']).toContain(
			'While **Checks** is `none`, send it to the Brand Strategist instead.',
		);
		expect(byRole['distribution-manager']).toContain(
			'**Publish a piece only when the Checks setting allows it.**',
		);
		expect(byRole['distribution-manager']).toContain(
			'post the posting instructions on the content task with an `@admin` request',
		);
		expect(byRole['trend-researcher']).toContain('While it is `off`, study no competitor.');
	});
});
