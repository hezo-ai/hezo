import { type AdminAskGroup, ApprovalStatus } from '@hezo/shared';
import { createFileRoute, Link } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { CeoLandingChat } from '../../components/chat/ceo-landing';
import { CreateProjectWithTeamDialog } from '../../components/create-project-with-team-dialog';
import { ApprovalRow, AskGroupRow } from '../../components/needs-you-rows';
import { Avatar, getInitials } from '../../components/ui/avatar';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { RelativeTime } from '../../components/ui/relative-time';
import { type Approval, useAllApprovals } from '../../hooks/use-approvals';
import { useAskGroups } from '../../hooks/use-ask-groups';
import { useLandingPreference } from '../../hooks/use-landing-preference';
import { type ProjectWithTeam, useAllVisibleProjects } from '../../hooks/use-projects';
import { useI18n } from '../../lib/i18n';

const NEEDS_YOU_PREVIEW = 5;
const ROW_TEST_ID = 'home-needs-you-row';

/** The project an approval belongs to: never its team, whose slug is a different string. */
function approvalProjectSlug(approval: Approval): string | null {
	return approval.payload_task_project_slug ?? approval.payload_project_slug;
}

function NeedsYouSection({ asks, approvals }: { asks: AdminAskGroup[]; approvals: Approval[] }) {
	const { t } = useI18n();
	const rows = [
		...asks.map((group) => ({
			at: group.latest.created_at,
			row: <AskGroupRow key={group.task_id} group={group} showProject testId={ROW_TEST_ID} />,
		})),
		...approvals.map((approval) => ({
			at: approval.created_at,
			row: (
				<ApprovalRow
					key={approval.id}
					approval={approval}
					projectSlug={approvalProjectSlug(approval)}
					showProject
					testId={ROW_TEST_ID}
				/>
			),
		})),
	].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

	if (rows.length === 0) return null;
	const more = rows.length - NEEDS_YOU_PREVIEW;

	return (
		<section className="mb-6" data-testid="home-needs-you">
			<h2 className="text-eyebrow mb-2">
				{t('dashboard.metric.needsYou')} · {rows.length}
			</h2>
			<Card className="divide-y divide-border p-0">
				{rows.slice(0, NEEDS_YOU_PREVIEW).map((r) => r.row)}
			</Card>
			{more > 0 && (
				<div className="mt-2 text-center">
					<Link
						to="/home/inbox"
						className="text-[12px] text-info-soft-fg hover:underline"
						data-testid="home-needs-you-more"
					>
						{t('needsYou.more', { count: more })}
					</Link>
				</div>
			)}
		</section>
	);
}

function ActiveProjectCard({
	project,
	needsYou,
	showTeamName,
}: {
	project: ProjectWithTeam;
	needsYou: number;
	showTeamName: boolean;
}) {
	const { t, formatCompact } = useI18n();
	return (
		<Link to="/projects/$projectId" params={{ projectId: project.slug }}>
			<Card interactive className="cursor-pointer h-full" data-testid="home-active-card">
				<div className="flex items-start gap-3">
					<Avatar initials={getInitials(project.name)} imageUrl={project.icon_url} />
					<div className="flex flex-col gap-1 min-w-0 flex-1">
						<div className="flex items-center justify-between gap-2">
							<h3 className="text-[15px] font-medium text-text-1 truncate">{project.name}</h3>
							{needsYou > 0 ? (
								<Badge color="accent" className="shrink-0">
									{needsYou} need you
								</Badge>
							) : project.running_agents_count > 0 ? (
								<Badge color="live" className="shrink-0">
									running
								</Badge>
							) : null}
						</div>
						{showTeamName && <p className="text-xs text-text-2 truncate">{project.teamName}</p>}
						{project.description && (
							<p className="text-xs text-text-2 line-clamp-2">{project.description}</p>
						)}
						<div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-text-3">
							{project.running_agents_count > 0 && (
								<span className="text-live">{project.running_agents_count} running</span>
							)}
							<span>{project.open_task_count} tasks</span>
							<span>
								{t('home.project.tokensToday', { count: formatCompact(project.today_tokens) })}
							</span>
						</div>
					</div>
				</div>
			</Card>
		</Link>
	);
}

// No container state on this row. Everything in "Other projects" is quiet by
// definition, and `container_status` no longer says whether a project is
// paused: containers are pooled per run, so `stopped` is what an idle project
// looks like and `error` latches on a column nothing reads. A real container
// failure is announced on the project's own page.
function OtherProjectRow({ project }: { project: ProjectWithTeam }) {
	return (
		<Link
			to="/projects/$projectId"
			params={{ projectId: project.slug }}
			data-testid="home-other-row"
		>
			<div className="flex items-center gap-3 px-3 py-2.5 hover:bg-surface-2">
				<Avatar initials={getInitials(project.name)} imageUrl={project.icon_url} size="sm" />
				<span className="min-w-0 flex-1 truncate text-[13px] text-text-1">{project.name}</span>
				<span className="shrink-0 font-mono text-[11px] text-text-3">
					{project.open_task_count} tasks · <RelativeTime iso={project.last_activity_at} compact />
				</span>
			</div>
		</Link>
	);
}

function ProjectsDashboard({
	projects,
	needsYouBySlug,
	onCreate,
}: {
	projects: ProjectWithTeam[];
	needsYouBySlug: Map<string, number>;
	onCreate: () => void;
}) {
	const showTeamName = projects.length > 1;
	const isActive = (p: ProjectWithTeam) =>
		p.running_agents_count > 0 || (needsYouBySlug.get(p.slug) ?? 0) > 0;
	const active = projects.filter(isActive);
	const other = projects.filter((p) => !isActive(p));

	return (
		<div data-testid="home-projects">
			<div className="mb-4 flex items-center justify-between">
				<h2 className="text-eyebrow">Active projects · {active.length}</h2>
				<Button variant="secondary" size="sm" onClick={onCreate} data-testid="home-new-project">
					<Plus className="w-4 h-4" />
					New project
				</Button>
			</div>
			{active.length > 0 ? (
				<div
					className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3"
					data-testid="home-active"
				>
					{active.map((p) => (
						<ActiveProjectCard
							key={p.id}
							project={p}
							needsYou={needsYouBySlug.get(p.slug) ?? 0}
							showTeamName={showTeamName}
						/>
					))}
				</div>
			) : (
				<p className="text-[13px] text-text-3">No active projects right now.</p>
			)}

			{other.length > 0 && (
				<section className="mt-6" data-testid="home-other">
					<h2 className="text-eyebrow mb-2">Other projects · {other.length}</h2>
					<Card className="divide-y divide-border p-0">
						{other.map((p) => (
							<OtherProjectRow key={p.id} project={p} />
						))}
					</Card>
				</section>
			)}
		</div>
	);
}

function HomePage() {
	const { t } = useI18n();
	const { projects, isLoading: projectsLoading } = useAllVisibleProjects();
	const [createOpen, setCreateOpen] = useState(false);
	const { preference: landingPreference, loaded: landingLoaded } = useLandingPreference();

	const projectSlugs = projects.map((p) => p.slug);
	const { data: allApprovals } = useAllApprovals(projectSlugs);
	const { data: askGroups } = useAskGroups(projectSlugs);
	const approvals = (allApprovals ?? []).filter((a) => a.status === ApprovalStatus.Pending);
	const asks = askGroups.filter((g) => g.unread_count > 0);

	// Inbox cards waiting per project, used to rank projects into Active vs Other
	// and to badge them. An approval that names no project, such as a skill
	// proposal, waits in the inbox of every project its team runs.
	const needsYouBySlug = new Map<string, number>();
	const count = (slug: string) => needsYouBySlug.set(slug, (needsYouBySlug.get(slug) ?? 0) + 1);
	for (const group of asks) count(group.project_slug);
	for (const approval of approvals) {
		const slug = approvalProjectSlug(approval);
		if (slug) count(slug);
		else for (const p of projects) if (p.team_id === approval.team_id) count(p.slug);
	}

	if (projectsLoading) {
		return (
			<div className="px-4 py-4 md:px-6 md:py-5 lg:px-8 lg:py-6 text-text-2">
				{t('common.loading')}
			</div>
		);
	}

	const hasProject = projects.length > 0;
	const showWelcome = !hasProject;
	// The per-user preference pins one side of the adaptive transition: 'chat'
	// keeps the full-page CEO room after projects exist; 'dashboard'/'adaptive'
	// keep the shipped behaviour (the fresh instance still lands in the chat -
	// an empty dashboard helps nobody).
	const chatLanding = showWelcome || (landingLoaded && landingPreference === 'chat');

	return (
		<div className="max-w-7xl mx-auto w-full px-4 py-4 md:px-6 md:py-5 lg:px-8 lg:py-6">
			<div className="mb-5 flex items-baseline justify-between gap-3">
				<h1 className="text-[22px] md:text-[28px] font-semibold tracking-[-0.02em]">
					{t('nav.home')}
				</h1>
			</div>

			{chatLanding && <CeoLandingChat onCreateProject={() => setCreateOpen(true)} />}

			{hasProject && !chatLanding && (
				<>
					<NeedsYouSection asks={asks} approvals={approvals} />
					{projectsLoading ? (
						<div
							className="text-text-2 text-[13px] py-8 text-center"
							data-testid="home-projects-loading"
						>
							Loading projects...
						</div>
					) : (
						<ProjectsDashboard
							projects={projects}
							needsYouBySlug={needsYouBySlug}
							onCreate={() => setCreateOpen(true)}
						/>
					)}
				</>
			)}

			<CreateProjectWithTeamDialog open={createOpen} onOpenChange={setCreateOpen} />
		</div>
	);
}

export const Route = createFileRoute('/home/')({
	component: HomePage,
	// The landing page is the one route that shows the HQ menu without being
	// project-scoped: before the first project exists there is nowhere else to
	// reach HQ's own pages from. See `routes/__root.tsx`.
	staticData: { hqMenuFallback: true },
});
