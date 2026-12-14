import { describe, expect, it } from 'vitest';
import {
	isSameTopic,
	lintTask,
	TASK_TITLE_LINT_CHARS,
	titleTaskReferences,
	titleTopic,
} from '../src/tasks/lint';

const titleWarnings = (title: string) => lintTask({ title }).join(' ');

describe('lintTask', () => {
	it('passes a title that names an outcome, at the length limit', () => {
		expect(lintTask({ title: 'Visitors can pay by card', description: 'Use Stripe.' })).toEqual([]);
		expect(lintTask({ title: 'x'.repeat(TASK_TITLE_LINT_CHARS) })).toEqual([]);
	});

	it('flags a title too long to read in a list', () => {
		expect(titleWarnings('x'.repeat(TASK_TITLE_LINT_CHARS + 1))).toContain('characters long');
	});

	it.each([
		'Fix src/lib/auth.ts',
		'Rewrite README.md intro',
		'Update config.yaml for staging',
	])('flags a file in the title: %s', (title) =>
		expect(titleWarnings(title)).toContain('names a file'));

	it.each([
		'Upgrade to Node.js 24',
		'Move the blog to example.com',
		'Set up CI/CD and/or tests',
	])('does not take a product, a domain or a slash for a file: %s', (title) =>
		expect(lintTask({ title })).toEqual([]));

	it.each([
		'[2026-10-12] Price sweep',
		'2026-10-12: price sweep',
		'Round 3 - price sweep',
	])('flags a title that opens with a date or round: %s', (title) =>
		expect(titleWarnings(title)).toContain('opens with a date or a round'));

	it('leaves a date or round at the end alone', () => {
		expect(lintTask({ title: 'Price sweep, round 3' })).toEqual([]);
		expect(lintTask({ title: 'Round up the launch feedback' })).toEqual([]);
	});

	it.each([
		'Review',
		'Fix it',
		'Update the code',
		'Investigate this issue',
	])('flags an action with no object: %s', (title) =>
		expect(titleWarnings(title)).toContain('Name the thing'));

	it('accepts a short title that names its object', () => {
		expect(lintTask({ title: 'Fix login' })).toEqual([]);
	});

	it('flags an empty description only when the write carries one', () => {
		expect(lintTask({ description: '  ' })).toHaveLength(1);
		expect(lintTask({ title: 'Fix login' })).toEqual([]);
	});
});

describe('titleTaskReferences', () => {
	it('lists each identifier once, leaving it to the caller to say which are real', () => {
		expect(titleTaskReferences('Follow up BE-12 and BE-12 in UTF-8')).toEqual(['BE-12', 'UTF-8']);
	});
});

describe('titleTopic', () => {
	function sameTopic(a: string, b: string): boolean {
		const [first, second] = [titleTopic(a), titleTopic(b)];
		return first !== null && second !== null && isSameTopic(first, second);
	}

	it('matches titles that differ in case, punctuation, references or a repeat word', () => {
		expect(sameTopic('Fix the login page', 'Redo: fix login page (BE-12)')).toBe(true);
	});

	it('keeps phases and different actions apart', () => {
		expect(sameTopic('Phase 1: schema', 'Phase 2: schema')).toBe(false);
		expect(sameTopic('Build login', 'Test login')).toBe(false);
	});

	it('keeps titles about different tasks apart, and matches two about the same one', () => {
		expect(sameTopic('Test BE-1 deliverable', 'Test BE-2 deliverable')).toBe(false);
		expect(sameTopic('Test BE-1 deliverable', 'Re-test: BE-1 deliverable')).toBe(false);
		expect(sameTopic('Test BE-1 deliverable', 'Redo: test deliverable BE-1')).toBe(true);
	});

	it('has no topic for a round, or for a title with nothing left', () => {
		expect(titleTopic('Round 4: price sweep')).toBeNull();
		expect(titleTopic('BE-12')).toBeNull();
	});
});
