import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { type TaskDependency, useRemoveDependency } from '../../hooks/use-tasks';
import { useI18n } from '../../lib/i18n';
import { ConfirmDialog } from '../ui/confirm-dialog';

interface RemoveDependencyButtonProps {
	projectId: string;
	/** Route-param slug of the blocked task, so the invalidation matches its query key. */
	taskId: string;
	dependency: TaskDependency;
}

/** Trash button that asks before it clears one "blocked by" link. */
export function RemoveDependencyButton({
	projectId,
	taskId,
	dependency,
}: RemoveDependencyButtonProps) {
	const removeDep = useRemoveDependency(projectId, taskId);
	const { t } = useI18n();
	const [confirming, setConfirming] = useState(false);
	const task = dependency.blocked_by_identifier;

	return (
		<>
			<button
				type="button"
				onClick={() => setConfirming(true)}
				aria-label={t('tasks.dependency.remove.label', { task })}
				className="text-text-3 hover:text-danger shrink-0 cursor-pointer"
			>
				<Trash2 className="w-3 h-3" />
			</button>
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={t('tasks.dependency.remove.title', { task })}
				description={t('tasks.dependency.remove.description', { task })}
				confirmLabel={t('common.remove')}
				variant="danger"
				loading={removeDep.isPending}
				onConfirm={async () => {
					await removeDep.mutateAsync(dependency.id);
				}}
			/>
		</>
	);
}
