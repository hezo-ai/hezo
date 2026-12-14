import { OPEN_TASK_STATUSES } from '@hezo/shared';
import { useEffect, useState } from 'react';
import { type Task, useSupersedeTask, useTasks } from '../../hooks/use-tasks';
import { ApiError } from '../../lib/api';
import { type MessageKey, useI18n } from '../../lib/i18n';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { Input } from '../ui/input';

const SEARCH_DEBOUNCE_MS = 150;
/** Tasks offered at once. A longer list is what the search is for. */
const MAX_CHOICES = '20';

/** What stands in the way, by the code the server refuses with. */
const REFUSALS: Partial<Record<string, MessageKey>> = {
	TASK_CLOSED: 'tasks.supersede.error.closed',
	REPLACEMENT_CLOSED: 'tasks.supersede.error.replacementClosed',
	OPEN_SUB_TASKS: 'tasks.supersede.error.openSubTasks',
};

interface Props {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	projectId: string;
	task: Task;
	onSuperseded: () => void;
}

/** Pick the open task that carries this one's work on, then close this one. */
export function SupersedeDialog({ open, onOpenChange, projectId, task, onSuperseded }: Props) {
	const { t, plural } = useI18n();
	const [query, setQuery] = useState('');
	const [search, setSearch] = useState('');
	const [picked, setPicked] = useState<string | null>(null);
	const supersede = useSupersedeTask(projectId, task.id);

	useEffect(() => {
		if (!open) return;
		setQuery('');
		setSearch('');
		setPicked(null);
	}, [open]);

	useEffect(() => {
		const id = setTimeout(() => setSearch(query.trim()), SEARCH_DEBOUNCE_MS);
		return () => clearTimeout(id);
	}, [query]);

	const { data } = useTasks(
		projectId,
		{
			status: OPEN_TASK_STATUSES.join(','),
			search: search || undefined,
			sort: 'updated_at:desc',
			per_page: MAX_CHOICES,
		},
		{ enabled: open, keepPrevious: true },
	);
	const choices = data?.data.filter(
		(choice) => choice.id !== task.id && choice.parent_task_id !== task.id,
	);

	return (
		<ConfirmDialog
			open={open}
			onOpenChange={onOpenChange}
			title={t('tasks.supersede.title', { task: task.identifier })}
			description={t('tasks.supersede.prompt')}
			confirmLabel={t('tasks.supersede.confirm')}
			cancelLabel={t('tasks.supersede.keep')}
			errorLabel={(e) => {
				const refusal = e instanceof ApiError ? REFUSALS[e.code] : undefined;
				return t(refusal ?? 'common.actionFailed', { task: task.identifier });
			}}
			variant="danger"
			confirmDisabled={!picked}
			onConfirm={async () => {
				if (!picked) return;
				await supersede.mutateAsync(picked);
				onSuperseded();
			}}
		>
			<Input
				type="search"
				value={query}
				onChange={(e) => setQuery(e.target.value)}
				placeholder={t('tasks.supersede.search')}
				aria-label={t('tasks.supersede.search')}
				data-testid="supersede-search"
			/>
			<div
				className="max-h-56 overflow-y-auto rounded-md border border-border"
				data-testid="supersede-choices"
			>
				{choices?.map((choice) => (
					<button
						key={choice.id}
						type="button"
						aria-pressed={choice.identifier === picked}
						onClick={() => setPicked(choice.identifier)}
						className="flex w-full items-baseline gap-2 border-b border-border px-3 py-2 text-left text-[13px] last:border-b-0 hover:bg-surface-2 aria-pressed:bg-info-soft"
						data-testid="supersede-choice"
					>
						<span className="shrink-0 font-mono text-xs text-text-3">{choice.identifier}</span>
						<span className="min-w-0 flex-1 truncate text-text-1">{choice.title}</span>
						{choice.assignee_name && (
							<span className="shrink-0 text-xs text-text-3">{choice.assignee_name}</span>
						)}
					</button>
				))}
				{choices?.length === 0 && (
					<p className="px-3 py-2 text-[13px] text-text-2">{t('tasks.supersede.none')}</p>
				)}
			</div>
			<p className="text-[13px] leading-relaxed text-text-2" data-testid="supersede-effect">
				{t('tasks.supersede.effect', { task: task.identifier })}
				{picked && !!task.waiting_task_count && (
					<>
						{' '}
						{plural('tasks.supersede.waiting', task.waiting_task_count, { replacement: picked })}
					</>
				)}
			</p>
		</ConfirmDialog>
	);
}
