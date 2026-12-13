import { TaskStatus } from '@hezo/shared';
import { KeyRound } from 'lucide-react';
import { useNeedsYou } from '../../hooks/use-ask-groups';
import { useGoals } from '../../hooks/use-goals';
import { useProject, useProjectMeta } from '../../hooks/use-projects';
import { useTasks } from '../../hooks/use-tasks';
import { useI18n } from '../../lib/i18n';
import { Card } from '../ui/card';
import { EmptyState } from '../ui/empty-state';
import { ActiveAgentsStrip } from './active-agents-strip';
import { DashboardGoals } from './dashboard-goals';
import { DashboardMetrics } from './dashboard-metrics';
import { DashboardSpend } from './dashboard-spend';
import { NeedsYou } from './needs-you';
import { ProjectProgressSummary } from './progress-summary';
import { ProgressUpdateRuns } from './progress-update-runs';
import { WorkInFlight } from './work-in-flight';

function DashboardSkeleton() {
	return (
		<div className="flex flex-col gap-5" data-testid="project-dashboard-loading">
			<div className="h-8 w-48 animate-pulse rounded bg-surface-2" />
			<div className="h-16 w-full animate-pulse rounded-lg bg-surface-2" />
			<div className="h-32 w-full animate-pulse rounded-lg bg-surface-2" />
			<div className="h-40 w-full animate-pulse rounded-lg bg-surface-2" />
		</div>
	);
}

/**
 * The project's home page, and the only place its progress is reported.
 *
 * The page reads as four bands, each answering a different question: the metric strip says what
 * state the project is in, the next band says what waits on the reader, the two columns carry the
 * work and the readouts, and the heartbeat history at the bottom says where the Captain's summary
 * came from.
 *
 * HQ has neither goals nor a progress summary, so it renders the same page minus those bands
 * rather than a second layout.
 */
export function ProjectDashboardView({ projectId }: { projectId: string }) {
	const { t } = useI18n();
	const projectMeta = useProjectMeta(projectId);
	const { data: project, isLoading } = useProject(projectId);
	const { data: needsYou } = useNeedsYou(projectId);
	const isInternal = project?.is_internal ?? projectMeta?.is_internal ?? false;
	const { data: goals } = useGoals(projectId, { enabled: !isInternal });
	// Read for its total alone, which the metric strip and the work list both quote.
	const { data: blocked } = useTasks(projectId, { status: TaskStatus.Blocked, per_page: '1' });

	if (isLoading && !projectMeta) return <DashboardSkeleton />;

	const blockedCount = blocked?.meta.total ?? 0;

	return (
		<div className="flex flex-col gap-5" data-testid="project-dashboard">
			<header>
				<h1 className="text-xl font-semibold text-text-1">
					{project?.name ?? projectMeta?.name ?? projectId}
				</h1>
			</header>

			<DashboardMetrics
				projectId={projectId}
				goals={goals ?? []}
				needsYou={needsYou}
				blockedCount={blockedCount}
				isInternal={isInternal}
			/>

			<NeedsYou projectId={projectId} needsYou={needsYou} />

			<div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[1.55fr_1fr]">
				<div className="flex min-w-0 flex-col gap-5">
					<WorkInFlight projectId={projectId} blockedCount={blockedCount} />
					{!isInternal && <ProjectProgressSummary projectId={projectId} />}
					<ActiveAgentsStrip projectId={projectId} />
				</div>

				{!isInternal && (
					<div className="flex min-w-0 flex-col gap-5">
						<DashboardGoals projectId={projectId} goals={goals ?? []} />
						<DashboardSpend projectId={projectId} />
					</div>
				)}
			</div>

			{isInternal && needsYou?.card_count === 0 && (
				<Card>
					<EmptyState
						icon={<KeyRound className="h-5 w-5" />}
						title={t('dashboard.hq.readyTitle')}
						description={t('dashboard.hq.readyHint')}
					/>
				</Card>
			)}

			{!isInternal && <ProgressUpdateRuns projectId={projectId} />}
		</div>
	);
}
