import { TaskStatus } from '@hezo/shared';
import { expect, test } from 'vitest';
import { groupIntoOutcomes } from '../src/lib/outcomes';

function task(id: string, over: Partial<Parameters<typeof groupIntoOutcomes>[0][number]> = {}) {
	return {
		id,
		parent_task_id: null,
		status: TaskStatus.InProgress,
		unread_ask_count: 0,
		updated_at: '2026-01-01T00:00:00.000Z',
		...over,
	};
}

test('an outcome counts its top-level task and everything under it', () => {
	const [outcome, ...rest] = groupIntoOutcomes([
		task('root', { unread_ask_count: 1 }),
		task('child', { parent_task_id: 'root', status: TaskStatus.Blocked }),
		task('grandchild', {
			parent_task_id: 'child',
			unread_ask_count: 2,
			updated_at: '2026-01-05T00:00:00.000Z',
		}),
	]);
	expect(rest).toEqual([]);
	expect(outcome).toMatchObject({
		open: 3,
		blocked: 1,
		asks: 3,
		lastActivity: '2026-01-05T00:00:00.000Z',
	});
	expect(outcome.children.map((c) => c.id)).toEqual(['child', 'grandchild']);
});

test('outcomes that need a person lead: asks, then blocked work, then recent activity', () => {
	const order = groupIntoOutcomes([
		task('quiet'),
		task('recent', { updated_at: '2026-01-09T00:00:00.000Z' }),
		task('blocked', { status: TaskStatus.Blocked }),
		task('asking', { unread_ask_count: 1 }),
	]).map((o) => o.root.id);
	expect(order).toEqual(['asking', 'blocked', 'recent', 'quiet']);
});

test('a sub-task whose parent is not in flight stands on its own', () => {
	const outcomes = groupIntoOutcomes([task('orphan', { parent_task_id: 'finished' })]);
	expect(outcomes.map((o) => [o.root.id, o.open])).toEqual([['orphan', 1]]);
});

test('open tasks around the work in flight are counted, and place it under its top-level task', () => {
	const outcomes = groupIntoOutcomes([
		task('root'),
		task('waiting', { parent_task_id: 'root', status: TaskStatus.Backlog }),
		task('deep', { parent_task_id: 'waiting' }),
		task('later', { parent_task_id: 'root', status: TaskStatus.Backlog }),
	]);
	expect(outcomes.map((o) => [o.root.id, o.open])).toEqual([['root', 4]]);
});

test('an outcome with nothing in flight is left out', () => {
	expect(
		groupIntoOutcomes([
			task('idle', { status: TaskStatus.Backlog }),
			task('idle-child', { parent_task_id: 'idle', status: TaskStatus.Backlog }),
		]),
	).toEqual([]);
});
