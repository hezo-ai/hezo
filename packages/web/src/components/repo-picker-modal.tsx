import * as Dialog from '@radix-ui/react-dialog';
import { GitBranch, Loader2, Lock } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
	type GitHubRepoSummary,
	useCreateRepo,
	useGitHubOrgs,
	useGitHubReposForOwner,
} from '../hooks/use-repos';
import type { ApiError } from '../lib/api';
import { Trans, useI18n } from '../lib/i18n';
import { Button } from './ui/button';
import { DialogContent } from './ui/dialog';
import { Input } from './ui/input';
import { Tabs } from './ui/tabs';

interface RepoPickerModalProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	projectId: string;
	oauthConnectionId: string;
}

type PickerMode = 'link' | 'create';

type CreateError =
	| { kind: 'generic'; message: string }
	| { kind: 'repo_exists'; owner: string; name: string; message: string };

// GitHub's list of OAuth apps the account has authorized. Each app's page there
// shows every org with a Grant or Request button, which is how an org that
// restricts third-party apps comes to allow this connection's app.
const GITHUB_AUTHORIZED_APPS_URL = 'https://github.com/settings/applications';

function isApiError(e: unknown): e is ApiError {
	return typeof e === 'object' && e !== null && 'code' in e && 'message' in e && 'status' in e;
}

function errorMessage(e: unknown): string {
	return isApiError(e) ? e.message : (e as Error).message;
}

export function RepoPickerModal({
	open,
	onOpenChange,
	projectId,
	oauthConnectionId,
}: RepoPickerModalProps) {
	const [mode, setMode] = useState<PickerMode>('create');
	const [owner, setOwner] = useState<string | null>(null);
	const [search, setSearch] = useState('');
	const [debouncedSearch, setDebouncedSearch] = useState('');
	const [selectedRepoFullName, setSelectedRepoFullName] = useState<string | null>(null);
	const [newRepoName, setNewRepoName] = useState('');
	const [newRepoPrivate, setNewRepoPrivate] = useState(true);
	const [createError, setCreateError] = useState<CreateError | null>(null);
	const { t } = useI18n();

	const createRepo = useCreateRepo(projectId);
	const orgsQuery = useGitHubOrgs(projectId, open ? oauthConnectionId : null);
	const reposQuery = useGitHubReposForOwner(projectId, oauthConnectionId, owner, debouncedSearch);

	useEffect(() => {
		if (!open) {
			setMode('create');
			setOwner(null);
			setSearch('');
			setDebouncedSearch('');
			setSelectedRepoFullName(null);
			setNewRepoName('');
			setNewRepoPrivate(true);
			setCreateError(null);
		}
	}, [open]);

	useEffect(() => {
		const t = setTimeout(() => setDebouncedSearch(search), 250);
		return () => clearTimeout(t);
	}, [search]);

	useEffect(() => {
		const orgs = orgsQuery.data;
		if (!orgs?.length) return;
		if (!owner || !orgs.some((o) => o.login === owner)) setOwner(orgs[0].login);
	}, [orgsQuery.data, owner]);

	// Opening "Link existing" asks GitHub again, so an org that was approved or
	// joined since the dialog opened appears without closing it.
	function changeMode(next: PickerMode) {
		setMode(next);
		if (next === 'link') void orgsQuery.refetch();
	}

	const canSubmit =
		!createRepo.isPending &&
		!!owner &&
		(mode === 'link' ? !!selectedRepoFullName : !!newRepoName.trim());

	async function handleSubmit(e: React.FormEvent) {
		e.preventDefault();
		if (!owner) return;
		setCreateError(null);
		try {
			if (mode === 'link') {
				const sel = reposQuery.data?.find((r) => r.full_name === selectedRepoFullName);
				if (!sel) return;
				await createRepo.mutateAsync({
					mode: 'link',
					url: `https://github.com/${sel.full_name}`,
					oauth_connection_id: oauthConnectionId,
				});
			} else {
				await createRepo.mutateAsync({
					mode: 'create',
					owner,
					name: newRepoName.trim(),
					private: newRepoPrivate,
					oauth_connection_id: oauthConnectionId,
				});
			}
			onOpenChange(false);
		} catch (e) {
			if (isApiError(e) && e.code === 'GITHUB_REPO_EXISTS' && mode === 'create') {
				setCreateError({
					kind: 'repo_exists',
					owner,
					name: newRepoName.trim(),
					message: e.message,
				});
			} else {
				setCreateError({ kind: 'generic', message: errorMessage(e) });
			}
		}
	}

	function switchToLinkExisting(targetOwner: string, targetName: string) {
		changeMode('link');
		setOwner(targetOwner);
		setSearch(targetName);
		setDebouncedSearch(targetName);
		setSelectedRepoFullName(`${targetOwner}/${targetName}`);
		setCreateError(null);
	}

	return (
		<Dialog.Root open={open} onOpenChange={onOpenChange}>
			<DialogContent size="lg" data-testid="repo-picker-modal">
				<Dialog.Title className="text-base font-semibold mb-1 pr-8 flex items-center gap-2">
					<GitBranch className="size-4" />
					{t('repoPicker.title')}
				</Dialog.Title>
				<Dialog.Description className="text-sm text-text-2 mb-4">
					{t('repoPicker.description')}
				</Dialog.Description>

				<Tabs
					items={[
						{ key: 'create', label: t('repoPicker.tab.create'), testId: 'repo-picker-tab-create' },
						{ key: 'link', label: t('repoPicker.tab.link'), testId: 'repo-picker-tab-link' },
					]}
					value={mode}
					onValueChange={(k) => changeMode(k as PickerMode)}
					activeSurface="bg-surface"
					className="mb-4"
				/>

				<form onSubmit={handleSubmit} className="space-y-3">
					<div className="flex flex-col gap-1.5">
						<label
							htmlFor="repo-picker-owner"
							className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wider text-text-2"
						>
							{t('repoPicker.owner')}
							{orgsQuery.isFetching && !orgsQuery.isLoading && (
								<Loader2
									className="size-3 animate-spin"
									aria-hidden="true"
									data-testid="repo-picker-owner-refreshing"
								/>
							)}
						</label>
						{orgsQuery.isLoading ? (
							<div className="flex items-center gap-2 text-sm text-text-2 py-2">
								<Loader2 className="size-4 animate-spin" /> {t('common.loading')}
							</div>
						) : (
							orgsQuery.data && (
								<select
									id="repo-picker-owner"
									className="rounded-md border border-border bg-surface px-3 py-2 text-[13px] text-text-1 outline-none focus:border-border-strong"
									value={owner ?? ''}
									onChange={(e) => setOwner(e.target.value)}
									data-testid="repo-picker-owner"
								>
									{orgsQuery.data.map((o) => (
										<option key={o.login} value={o.login}>
											{o.is_personal ? t('repoPicker.ownerPersonal', { login: o.login }) : o.login}
										</option>
									))}
								</select>
							)
						)}
						{orgsQuery.isError && (
							<div
								className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger"
								data-testid="repo-picker-owners-error"
							>
								{t('repoPicker.ownersFailed', { error: errorMessage(orgsQuery.error) })}
							</div>
						)}
						<p className="text-xs text-text-2" data-testid="repo-picker-missing-org">
							<Trans
								k="repoPicker.missingOrg"
								vars={{
									link: (
										<a
											href={GITHUB_AUTHORIZED_APPS_URL}
											target="_blank"
											rel="noreferrer"
											className="underline underline-offset-2 hover:no-underline"
											data-testid="repo-picker-missing-org-link"
										>
											{t('repoPicker.missingOrgLink')}
										</a>
									),
								}}
							/>
						</p>
					</div>

					{mode === 'link' ? (
						<>
							<Input
								label={t('repoPicker.search')}
								placeholder={t('repoPicker.searchPlaceholder')}
								value={search}
								onChange={(e) => setSearch(e.target.value)}
							/>
							<div className="flex flex-col gap-1.5">
								<span className="text-xs font-medium uppercase tracking-wider text-text-2">
									{t('repoPicker.repository')}
								</span>
								<div className="rounded-md border border-border bg-surface max-h-64 overflow-y-auto">
									{reposQuery.isLoading && (
										<div className="flex items-center gap-2 text-sm text-text-2 px-3 py-3">
											<Loader2 className="size-4 animate-spin" /> {t('common.loading')}
										</div>
									)}
									{reposQuery.isError && (
										<div
											className="text-sm text-danger px-3 py-3"
											data-testid="repo-picker-repos-error"
										>
											{t('repoPicker.reposFailed', { error: errorMessage(reposQuery.error) })}
										</div>
									)}
									{reposQuery.isSuccess && reposQuery.data.length === 0 && (
										<div className="text-sm text-text-2 px-3 py-3">{t('repoPicker.noRepos')}</div>
									)}
									{(reposQuery.data ?? []).map((r: GitHubRepoSummary) => (
										<button
											type="button"
											key={r.id}
											onClick={() => setSelectedRepoFullName(r.full_name)}
											className={`flex w-full items-center justify-between px-3 py-2 text-left text-sm border-b border-border-subtle last:border-b-0 hover:bg-surface-2 ${
												selectedRepoFullName === r.full_name ? 'bg-surface-2' : ''
											}`}
											data-testid={`repo-picker-row-${r.full_name}`}
										>
											<span className="font-mono text-xs">{r.full_name}</span>
											{r.private && (
												<span className="flex items-center gap-1 text-text-2 text-xs">
													<Lock className="size-3" /> {t('repoPicker.private')}
												</span>
											)}
										</button>
									))}
								</div>
							</div>
						</>
					) : (
						<>
							<Input
								label={t('repoPicker.newName')}
								placeholder="my-new-service"
								value={newRepoName}
								onChange={(e) => setNewRepoName(e.target.value)}
								required
							/>
							<label className="flex items-center gap-2 text-sm">
								<input
									type="checkbox"
									checked={newRepoPrivate}
									onChange={(e) => setNewRepoPrivate(e.target.checked)}
								/>
								{t('repoPicker.newPrivate')}
							</label>
						</>
					)}

					{createError?.kind === 'generic' && (
						<div className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">
							{createError.message}
						</div>
					)}
					{createError?.kind === 'repo_exists' && (
						<div
							className="flex flex-col gap-2 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger sm:flex-row sm:items-center sm:justify-between"
							data-testid="repo-picker-exists-banner"
						>
							{/*
							 * The server's own sentence, not a second copy of it here. It
							 * names the repo *and* its visibility, and the visibility is the
							 * part that resolves the confusion: a private repo holding the
							 * name is invisible in the picker, so "create" looked like the
							 * only option. Restating it client-side would be one more place
							 * for that to go stale.
							 */}
							<span>{createError.message}</span>
							<Button
								type="button"
								variant="secondary"
								onClick={() => switchToLinkExisting(createError.owner, createError.name)}
								data-testid="repo-picker-link-existing"
							>
								{t('repoPicker.linkExistingInstead')}
							</Button>
						</div>
					)}

					<div className="flex justify-end gap-2 mt-2">
						<Button
							type="button"
							variant="secondary"
							shortcut="Escape"
							shortcutFire={false}
							onClick={() => onOpenChange(false)}
						>
							{t('common.cancel')}
						</Button>
						<Button
							type="submit"
							shortcut="mod+Enter"
							disabled={!canSubmit}
							data-testid="repo-picker-submit"
						>
							{createRepo.isPending && <Loader2 className="w-4 h-4 animate-spin" />}
							{mode === 'link' ? t('repoPicker.submitLink') : t('repoPicker.submitCreate')}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog.Root>
	);
}
