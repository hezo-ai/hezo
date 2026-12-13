// @vitest-environment happy-dom
// The thread numbers every unread ask on a task, so the hook has to follow the
// server's pages to the end. Seeding more asks than one page holds would take
// hundreds of rows; the paging itself is proven against the real endpoint in
// packages/server/test/inbox-routes-coverage.test.ts.

import type { AdminMentionItem } from '@hezo/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useTaskAsks } from '../src/hooks/use-ask-groups';
import { api } from '../src/lib/api';

afterEach(() => vi.restoreAllMocks());

it('reads every page of a task’s asks, in order', async () => {
	const ask = (id: string) => ({ id }) as AdminMentionItem;
	const read = vi
		.spyOn(api, 'getCursorPaginated')
		.mockResolvedValueOnce({
			data: [ask('a'), ask('b')],
			meta: { has_more: true, next_cursor: 'after-b' },
		})
		.mockResolvedValueOnce({ data: [ask('c')], meta: { has_more: false, next_cursor: null } });

	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result } = renderHook(() => useTaskAsks('demo', 'task-1'), {
		wrapper: ({ children }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		),
	});

	await waitFor(() => expect(result.current.data?.map((a) => a.id)).toEqual(['a', 'b', 'c']));
	expect(read.mock.calls.map(([, params]) => params?.cursor)).toEqual([undefined, 'after-b']);
});
