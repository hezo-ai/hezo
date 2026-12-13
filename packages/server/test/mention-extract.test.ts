import { describe, expect, it } from 'vitest';
import { extractMentionSlugs, extractNotifiedSlugs, findAdminAsk } from '../src/lib/mentions';

describe('extractMentionSlugs', () => {
	it('extracts a single @slug', () => {
		expect(extractMentionSlugs('hey @architect please review')).toEqual(['architect']);
	});

	it('extracts multiple distinct slugs', () => {
		expect(extractMentionSlugs('cc @architect and @product-lead for visibility').sort()).toEqual([
			'architect',
			'product-lead',
		]);
	});

	it('dedupes repeated mentions of the same slug', () => {
		expect(extractMentionSlugs('@architect and again @architect')).toEqual(['architect']);
	});

	it('ignores the passive form @@<slug>', () => {
		expect(extractMentionSlugs('BE-2 is assigned to @@researcher')).toEqual([]);
	});

	it('ignores a bold/plain teammate name with no @ prefix', () => {
		expect(extractMentionSlugs('**devops-engineer** — please update the PR')).toEqual([]);
	});

	it('treats @@ and @ in the same comment correctly — passive ignored, active extracted', () => {
		const slugs = extractMentionSlugs(
			'Plan: BE-2 → @@researcher, BE-3 → @@product-lead. @architect please weigh in.',
		).sort();
		expect(slugs).toEqual(['architect']);
	});

	it('ignores mentions inside fenced code blocks', () => {
		const text = 'see snippet:\n```\n@architect\n```\nnothing else';
		expect(extractMentionSlugs(text)).toEqual([]);
	});

	it('ignores mentions inside inline code', () => {
		expect(extractMentionSlugs('write the slug as `@architect` in your docs')).toEqual([]);
	});

	it('ignores @ that follows another word character (e.g. an email)', () => {
		expect(extractMentionSlugs('reply to ops@architect.example')).toEqual([]);
	});

	it('returns [] for empty or non-text input', () => {
		expect(extractMentionSlugs('')).toEqual([]);
		expect(extractMentionSlugs(null)).toEqual([]);
		expect(extractMentionSlugs(undefined)).toEqual([]);
	});

	it('flattens nested text fields when given an object', () => {
		expect(
			extractMentionSlugs({ text: 'hey @architect', extra: 'and @product-lead' }).sort(),
		).toEqual(['architect', 'product-lead']);
	});
});

describe('extractNotifiedSlugs', () => {
	it.each([
		'@admin - please approve',
		'I did not ask @admin; @admin please approve the plan',
		'I did not want to bother you, but @admin please approve the plan',
		'Cannot ship without @admin approval.',
		'We should not merge before @admin confirms.',
		'I have not asked @admin yet - can you confirm the date?',
		'As noted, @admin',
	])('notifies the admin: %s', (text) => {
		expect(extractNotifiedSlugs(text)).toEqual(['admin']);
	});

	it.each([
		'Did not re-ping @admin',
		"I didn't ask @admin about the second item.",
		'No need to notify @admin.',
		'Continued without pinging @admin.',
		'Avoided bothering the @admin.',
		'The @admin mention in N3D-27#comment-20261201101010 is still open.',
		'A mention of @admin sits in the first comment.',
		'Wrote `@admin` in the docs.',
		'Passed to @@admin.',
	])('notifies nobody: %s', (text) => {
		expect(extractNotifiedSlugs(text)).toEqual([]);
	});

	it('keeps every teammate when only the admin mention is a report', () => {
		expect(extractNotifiedSlugs('Did not ping @admin. @architect is next.')).toEqual(['architect']);
	});

	it('judges one sentence at a time, so a negation does not reach the next line', () => {
		expect(extractNotifiedSlugs('Did not ping the architect.\n@admin approve the plan.')).toEqual([
			'admin',
		]);
	});
});

describe('findAdminAsk', () => {
	it('gives the offsets of the sentence that asks, past code and reports', () => {
		const text =
			'Ran `@admin` through the linter. Did not ping @admin before.\n\n@admin please pick `A` or `B`. Thanks.';
		const ask = findAdminAsk(text);
		expect(text.slice(ask?.sentence.start, ask?.sentence.end)).toBe(
			'@admin please pick `A` or `B`.',
		);
		expect(text.slice(ask?.mention.start, ask?.mention.end)).toBe('@admin');
	});
});
