import type { LinkedRepo } from '@hezo/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { queryClient } from '../lib/query-client';
import { queryKeys } from '../lib/query-keys';
import type { Connector } from './use-connectors';

export interface OAuthConnection {
	id: string;
	provider: string;
	provider_account_id: string;
	provider_account_label: string;
	scopes: string[];
	expires_at: string | null;
	metadata: Record<string, unknown>;
	/** Owning project, or null for a global ("all projects") connection. */
	project_id?: string | null;
	/** Git repos this connection authenticates, across every project.
	 * Disconnecting deletes the connection outright and nulls their reference, so
	 * those remotes fall back to anonymous clone. `[]`, never null. */
	linked_repos?: LinkedRepo[];
	created_at: string;
	updated_at: string;
}

export interface AuthStartResult {
	/**
	 * Authorize URL to open in a popup, or null when the MCP server advertises no
	 * OAuth (public / header-authenticated) — a normal outcome, not an error: the
	 * connector is left untouched and can be connected with a pasted API key.
	 */
	auth_url: string | null;
	reason?: string;
}

export interface DeviceFlowStart {
	flow_id: string;
	user_code: string;
	verification_uri: string;
	expires_in: number;
	interval: number;
}

export interface DeviceFlowSuccess {
	status: 'success';
	connection: { id: string; provider_account_label: string };
}

export interface DeviceFlowPending {
	status: 'pending';
	retry_after: number;
}

export type DeviceFlowPollResult = DeviceFlowSuccess | DeviceFlowPending;

/**
 * A bundled OAuth-provider descriptor exposed by GET /api/connectors/oauth-providers.
 * Public data only (no secrets) — populates the generic OAuth-broker form's
 * provider dropdown so an operator gets sane endpoint/scope defaults.
 */
export interface OAuthProviderDescriptor {
	id: string;
	authorize_url?: string;
	device_code_url?: string;
	token_url: string;
	scopes: string[];
	client_type?: string;
	allowed_hosts: string[];
}

/** Form fields the broker device-flow start accepts. */
export interface BrokerDeviceStartInput {
	connectorId: string;
	provider_id?: string;
	client_id: string;
	client_secret?: string;
	device_code_url?: string;
	token_url?: string;
	scopes?: string[];
	allowed_hosts?: string[];
}

export function useOAuthConnections(projectId: string) {
	return useQuery({
		queryKey: queryKeys.projects.oauthConnections(projectId),
		queryFn: () => api.get<OAuthConnection[]>(`/api/projects/${projectId}/oauth-connections`),
	});
}

export function useDeleteOAuthConnection(projectId: string) {
	return useMutation({
		mutationFn: (id: string) => api.delete(`/api/projects/${projectId}/oauth-connections/${id}`),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: queryKeys.projects.oauthConnections(projectId),
			});
		},
	});
}

export function useAuthStart(projectId: string) {
	return useMutation({
		mutationFn: (connectorId: string) =>
			api.post<AuthStartResult>(`/api/projects/${projectId}/auth-start`, {
				connector_id: connectorId,
			}),
		onSettled: () => {
			// auth-start mutates the row on every path — restores a revoked connector,
			// persists config.dcr on a successful DCR walk, records auth_error on
			// failure — so refresh the list to reflect the new status either way.
			queryClient.invalidateQueries({ queryKey: queryKeys.projects.connectors(projectId) });
		},
	});
}

/**
 * Start the GitHub device flow against an already-materialized connector.
 * GitHub can't use the DCR-based `auth-start` path (its Authorization Server
 * supports neither Dynamic Client Registration nor a redirect-friendly public
 * client), so it gets a device code the user enters at github.com/login/device.
 */
export function useDeviceStart(projectId: string) {
	return useMutation({
		mutationFn: (connectorId: string) =>
			api.post<DeviceFlowStart>(
				`/api/projects/${projectId}/connectors/${connectorId}/device/start`,
				{},
			),
	});
}

/** The shortest wait between device-flow polls, whatever the provider asks for. */
const DEVICE_POLL_FLOOR_MS = 2_000;

/** How long to wait before polling a pending device flow again. */
export function devicePollDelayMs(pending: DeviceFlowPending, intervalSecs: number): number {
	return Math.max(DEVICE_POLL_FLOOR_MS, (pending.retry_after ?? intervalSecs) * 1000);
}

/**
 * Poll a connector device flow once. A 202 carries `pending` until the user
 * authorizes; on success the connector lists are refreshed. `route` names the
 * capability-driven flow or the generic OAuth broker.
 */
async function pollConnectorDeviceFlow(
	route: 'device' | 'oauth-device',
	projectId: string,
	connectorId: string,
	flowId: string,
): Promise<DeviceFlowPollResult> {
	const result = await api.post<DeviceFlowPollResult>(
		`/api/projects/${projectId}/connectors/${connectorId}/${route}/poll`,
		{ flow_id: flowId },
	);
	if (result.status === 'success') {
		queryClient.invalidateQueries({ queryKey: queryKeys.projects.oauthConnections(projectId) });
		queryClient.invalidateQueries({ queryKey: queryKeys.projects.connectors(projectId) });
	}
	return result;
}

/** Poll a capability-driven (GitHub) device flow once. */
export function pollDeviceFlow(
	projectId: string,
	connectorId: string,
	flowId: string,
): Promise<DeviceFlowPollResult> {
	return pollConnectorDeviceFlow('device', projectId, connectorId, flowId);
}

/** The bundled OAuth-provider descriptors used by the generic OAuth-broker form. */
export function useOAuthProviders() {
	return useQuery({
		queryKey: queryKeys.oauthProviders(),
		queryFn: () => api.get<OAuthProviderDescriptor[]>('/api/connectors/oauth-providers'),
		staleTime: 60 * 60 * 1000, // bundled + static; effectively immutable per build
	});
}

/**
 * Start the generic OAuth device flow (RFC 8628) against an `api` connector: the
 * operator picks a bundled provider descriptor (or supplies endpoints directly)
 * plus a client id / secret. The refresh token + client secret stay host-side;
 * only the short-lived access token is later surfaced to a run.
 */
export function useBrokerDeviceStart(projectId: string) {
	return useMutation({
		mutationFn: ({ connectorId, ...form }: BrokerDeviceStartInput) =>
			api.post<DeviceFlowStart>(
				`/api/projects/${projectId}/connectors/${connectorId}/oauth-device/start`,
				form,
			),
	});
}

/** Poll a generic OAuth-broker device flow once. */
export function pollBrokerDeviceFlow(
	projectId: string,
	connectorId: string,
	flowId: string,
): Promise<DeviceFlowPollResult> {
	return pollConnectorDeviceFlow('oauth-device', projectId, connectorId, flowId);
}

/**
 * Idempotently materializes a connector row from the capability registry,
 * returning the existing or newly-created row. Used by the project-settings
 * GitHub section and the Connectors-page GitHub row so neither has to know
 * how to construct the connector — they just say "ensure github" then call
 * useAuthStart with the resulting id.
 */
export function useEnsureConnector(projectId: string) {
	return useMutation({
		mutationFn: (providerId: string) =>
			api.post<Connector>(`/api/projects/${projectId}/connectors/ensure`, {
				provider_id: providerId,
			}),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.projects.connectors(projectId) });
		},
	});
}

export interface ScopeStatus {
	sufficient: boolean;
	missing: string[];
	required: string[];
}

export function useConnectionScopeStatus(
	projectId: string,
	connectionId: string | null | undefined,
) {
	return useQuery({
		queryKey: queryKeys.projects.oauthConnectionScopeStatus(projectId, connectionId),
		queryFn: () =>
			api.get<ScopeStatus>(
				`/api/projects/${projectId}/oauth-connections/${connectionId}/scope-status`,
			),
		enabled: !!connectionId,
	});
}
