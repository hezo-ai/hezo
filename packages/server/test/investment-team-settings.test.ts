import { describe, expect, it } from 'vitest';
import { shippedTeamPrompts } from './helpers/shipped-team-prompts';

/**
 * The Investment Portfolio team works to five settings the admin picks at onboarding -
 * Checks, Depth, New ideas, Reports and Alerts - recorded in the Custom Prompt. Every role
 * reads them, so a role that loses the settings block, or keeps a hard-coded "no analysis
 * skips the verifier" rule, goes on enforcing a check the admin turned off.
 */
const SETTINGS = ['**Checks**', '**Depth**', '**New ideas**', '**Reports**', '**Alerts**'];

describe('Investment Portfolio team settings', () => {
	const byRole = shippedTeamPrompts('investment');
	const prompts = Object.entries(byRole).map(([slug, system_prompt]) => ({ slug, system_prompt }));

	it('gives every role the settings table, the defaults and the lines no setting lifts', () => {
		for (const { slug, system_prompt } of prompts) {
			expect(system_prompt, slug).toContain('## How the team works');
			for (const setting of SETTINGS) expect(system_prompt, slug).toContain(setting);
			expect(system_prompt, slug).toContain(
				'Use the default for a setting the team preferences do not record.',
			);
			expect(system_prompt, slug).toContain('Only the admin changes a setting.');
			expect(system_prompt, slug).toContain(
				'No setting lifts the research-not-advice line or the source and freshness rules.',
			);
			expect(system_prompt, slug).not.toContain('{{> partials/');
		}
	});

	it('has the Captain ask the five settings at onboarding and record them in the Custom Prompt', () => {
		const captain = byRole.captain;
		const onboarding = captain.slice(
			captain.indexOf('1. **Ask the admin'),
			captain.indexOf('2. **Suggest goals'),
		);
		expect(onboarding).toContain('**How the team works**');
		for (const setting of SETTINGS) expect(onboarding).toContain(setting);
		expect(captain).toContain('3. **Record how the team works.**');
		expect(captain).toContain('`edit_project_custom_prompt`');
		expect(captain).toContain('**Ask once when a project has no recorded settings.**');
		expect(captain).toContain(
			'While **New ideas** is `on`, file a **standing screening task** for the Market Researcher on the recorded cadence.',
		);
		expect(captain).toContain('on the recorded **Reports** cadence');
	});

	it('leaves no role with a check that ignores the Checks setting', () => {
		for (const { slug, system_prompt } of prompts) {
			expect(system_prompt, slug).not.toContain('Analysis does not skip you');
			expect(system_prompt, slug).not.toContain('enforce all three gates above, every time');
			expect(system_prompt, slug).not.toContain('no exceptions, and a bypass request');
		}
		expect(byRole['risk-verifier']).toContain('**Analysis skips you only while Checks is `none`**');
		expect(byRole['equity-analyst']).toContain(
			'While **Checks** is `none`, set the verification status line to `NOT VERIFIED`',
		);
		expect(byRole['report-writer']).toContain(
			'**The Captain is your review gate while Checks is `full`**',
		);
	});

	it('defines a brief that the analyst writes and the verifier checks against the same sections', () => {
		const sections = 'sections 1, 2, 5, 6, 9, 11 and 13';
		expect(byRole['equity-analyst']).toContain(`Cover ${sections} of the framework`);
		expect(byRole['risk-verifier']).toContain(`covers ${sections}`);
		expect(byRole['equity-analyst']).toContain(
			'**Run Phases 1-4 on everything the brief states.**',
		);
	});

	it('routes alerts and screening through their settings', () => {
		expect(byRole['catalyst-monitor']).toContain(
			'While it is `in the report`, record each material event on the watch task for the Report Writer instead.',
		);
		expect(byRole['report-writer']).toContain(
			'While **Alerts** is `in the report`, list every material event',
		);
		expect(byRole['market-researcher']).toContain('While it is `off`, run no screening round');
	});
});
