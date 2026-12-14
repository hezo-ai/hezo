import { TASK_RE_SRC } from '../mentions/tokens.js';

/** Past this a title no longer reads as one line on the board or in a notification. */
export const TASK_TITLE_LINT_CHARS = 90;

/** A round or a date that leads the title: `[2026-10-12] ...`, `2026-10-12: ...`, `Round 3 - ...`. */
const LEADING_ROUND_RE = /^\s*(?:\[?\d{4}-\d{2}(?:-\d{2})?\]?|\[?round\s+\d+\]?)(?![\w-])/i;

/**
 * A file named in a title, by path or by an extension that is only ever a
 * file's. Product names that look like one (`Node.js`, `example.com`) are not on
 * the list.
 */
const FILE_RE =
	/(?<![\w/.-])(?:(?:[\w.-]+\/)+[\w-]+\.[a-z]\w{0,4}|[\w-]+\.(?:md|tsx?|jsx|json|py|rs|sql|css|html|ya?ml|toml|txt|csv|pdf|docx?|xlsx?|png|jpe?g|svg|sh))(?![\w/-])/i;

const GENERIC_ACTIONS = ['review', 'fix', 'update', 'redo', 'test', 'refactor', 'investigate'];
/** Words that say no more about the work than the action itself does. */
const FILLER_WORDS = new Set(
	'a an the it this that these those and or again more some all stuff things thing issue issues bug bugs problem problems change changes code work task tasks'.split(
		' ',
	),
);
/** Words that mark a repeat of earlier work without changing what the work is. */
const REPEAT_WORDS = new Set(['redo', 'retry', 'rerun', 'again', 'a', 'an', 'the']);

function words(text: string): string[] {
	return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export interface LintableTask {
	/** Left out when the write does not touch it. */
	title?: string;
	description?: string;
}

/**
 * Advice on how a task reads to the people who have to pick it out of a list. A
 * field the write leaves out is not judged. Advisory: nothing here stops a write.
 */
export function lintTask({ title, description }: LintableTask): string[] {
	const warnings: string[] = [];
	if (title !== undefined) {
		const length = title.trim().length;
		if (length > TASK_TITLE_LINT_CHARS) {
			warnings.push(
				`The title is ${length} characters long. Keep it under ${TASK_TITLE_LINT_CHARS}: name the outcome, and move the detail into the description.`,
			);
		}
		if (FILE_RE.test(title)) {
			warnings.push(
				'The title names a file. Say what the work achieves, and name the file in the description.',
			);
		}
		if (LEADING_ROUND_RE.test(title)) {
			warnings.push(
				'The title opens with a date or a round number. Put what the work is first and the date or round last, so it still reads when a list cuts it short.',
			);
		}
		const [action, ...rest] = words(title).filter((word) => !FILLER_WORDS.has(word));
		if (GENERIC_ACTIONS.includes(action) && rest.length === 0) {
			warnings.push(`The title says "${title.trim()}" but not of what. Name the thing.`);
		}
	}
	if (description !== undefined && description.trim() === '') {
		warnings.push(
			'The task has no description. Say what is wanted and how anyone can tell it is done.',
		);
	}
	return warnings;
}

/** Task identifiers written in a title. Their shape alone also fits `UTF-8`, so resolve them. */
export function titleTaskReferences(title: string): string[] {
	return [...new Set(title.match(new RegExp(TASK_RE_SRC, 'g')) ?? [])];
}

/** A title reduced to what it has in common with another title for the same work. */
export interface TitleTopic {
	words: string;
	references: string;
}

/**
 * What a title is about, or null for one that names a round of repeating work.
 * Numbers and verbs stay: "Phase 1" is not "Phase 2", and building a thing is
 * not testing it.
 */
export function titleTopic(title: string): TitleTopic | null {
	if (LEADING_ROUND_RE.test(title)) return null;
	const topic = words(title.replace(new RegExp(TASK_RE_SRC, 'g'), ' '))
		.filter((word) => !REPEAT_WORDS.has(word))
		.join(' ');
	return topic ? { words: topic, references: titleTaskReferences(title).sort().join(' ') } : null;
}

/**
 * Whether two titles name the same work. One may point at a task the other
 * leaves out, but two that point at different tasks are about those tasks:
 * "Test BE-1" is not "Test BE-2".
 */
export function isSameTopic(a: TitleTopic, b: TitleTopic): boolean {
	if (a.words !== b.words) return false;
	return !a.references || !b.references || a.references === b.references;
}
