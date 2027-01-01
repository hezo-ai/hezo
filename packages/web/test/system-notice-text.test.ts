import { Language } from '@hezo/shared';
import { expect, test } from 'vitest';
import type { SystemContent } from '../src/components/comment-content';
import { CATALOGS } from '../src/lib/i18n/catalogs';
import { askLine } from '../src/lib/inbox-row-kind';
import { type NoticeTextLocale, systemNoticeText } from '../src/lib/system-notice-text';

/** A reader's locale built straight from a catalog, as the provider builds it. */
function localeFor(language: Language): NoticeTextLocale {
	const catalog = CATALOGS[language] as Record<string, string>;
	return {
		language,
		formatNumber: (value) => value.toLocaleString(language),
		t: (key, vars) =>
			(catalog[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(vars?.[name] ?? '')),
	};
}

test('a handoff-limit notice reads in the reader language, with the agents joined by its list rules', () => {
	const text = systemNoticeText(
		{ kind: 'handoff_limit', rounds: 8, tokens: 2_500_000, agent_slugs: ['architect', 'engineer'] },
		localeFor(Language.De),
	);
	expect(text).toBe(
		'@architect und @engineer haben diese Aufgabe 8 Mal hintereinander weitergereicht und dabei 2.500.000 Token verbraucht. Kein Agent arbeitet daran weiter, bis der Admin antwortet.',
	);
});

test('a budget-pause notice picks the sentence for whose budget and which window', () => {
	const text = systemNoticeText(
		{
			kind: 'budget_paused',
			scope: 'project',
			period: 'weekly',
			agent_slug: 'engineer',
			limit_tokens: 1_000_000,
			used_tokens: 1_200_000,
		},
		localeFor(Language.En),
	);
	expect(text).toBe(
		"@engineer is paused: the project's weekly budget of 1,000,000 tokens is used up (1,200,000 used). Raise the budget to let it run again before the week ends.",
	);
});

test('an hours pause reads in hours, the way the Hours tab draws them, not as tokens', () => {
	const text = systemNoticeText(
		{
			kind: 'budget_paused',
			scope: 'project',
			period: 'monthly',
			resource: 'container_hours',
			agent_slug: 'engineer',
			limit_seconds: 5_400,
			used_seconds: 6_000,
		},
		localeFor(Language.En),
	);
	expect(text).toBe(
		"@engineer is paused: the project's monthly hours budget of 1h 30m is used up (1h 40m used). An instance owner can raise it to let the agent run again before the month ends.",
	);
});

test('a conversion notice reads as its opening sentence, by where its rate came from', () => {
	const text = systemNoticeText(
		{ kind: 'budget_conversion', tokens_per_cent: 10_000, basis: 'fallback' },
		localeFor(Language.En),
	);
	expect(text).toContain('converted at 1,000,000 tokens per dollar');
	expect(text).toContain('no priced runs in the last 30 days');
});

test('a run-size stop reads as the sentence that says the task waits for the admin', () => {
	expect(systemNoticeText({ kind: 'run_size_stop', stops: 1 }, localeFor(Language.En))).toContain(
		'No agent will run on it until the admin replies or starts a run.',
	);
});

test('a credential-model notice reads as its opening sentence, by its kind', () => {
	const locale = localeFor(Language.En);
	expect(systemNoticeText({ kind: 'credential_model_unlisted' }, locale)).toContain(
		'a model their provider no longer offers',
	);
	expect(systemNoticeText({ kind: 'default_model_backfill' }, locale)).toContain(
		'gave a default model to each AI provider',
	);
});

test('the Daytona v0 notice reads as its opening sentence', () => {
	expect(systemNoticeText({ kind: 'daytona_v0_work' }, localeFor(Language.En))).toContain(
		'can no longer reach the ones on Daytona v0',
	);
});

test('any other system comment has no notice text, so the row keeps its own words', () => {
	const locale = localeFor(Language.En);
	expect(systemNoticeText({ kind: 'status_change' } as SystemContent, locale)).toBeNull();
	const ask = { credential_name: null, notice: null };
	expect(askLine({ ...ask, snippet: 'Please weigh in.' }, locale)).toBe('Please weigh in.');
	expect(
		askLine({ ...ask, snippet: 'English fallback', notice: { kind: 'title_change' } }, locale),
	).toBe('English fallback');
});

test('a credential request reads as what to provide, then how', () => {
	const ask = { credential_name: 'DEPLOY_KEY', notice: null };
	const locale = localeFor(Language.En);
	expect(askLine({ ...ask, snippet: 'Paste it from the provider.' }, locale)).toBe(
		'Provide DEPLOY_KEY. Paste it from the provider.',
	);
	expect(askLine({ ...ask, snippet: '' }, locale)).toBe('Provide DEPLOY_KEY.');
});
