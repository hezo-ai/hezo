/**
 * The agent image a release publishes, and how a container backend that builds
 * from a registry pins it.
 *
 * Shared because the hosted control plane has to name the same image, resolve
 * the same digest and render the same build text as an instance does: a managed
 * backend caches its build on that text, so a copy that drifted by a byte would
 * prepare an image no instance ever asks for.
 */

/**
 * Registry repo the agent image is published to. Each release pushes both
 * `<repo>:<version>` and `<repo>:latest`, and the package is public, so it is
 * pulled anonymously.
 */
export const AGENT_BASE_GHCR_REPO = 'ghcr.io/hezo-ai/agent-base';

/**
 * The floating tag a release binary builds its containers from, so an instance
 * runs the newest published agent image whatever version it is on.
 */
export const PUBLISHED_AGENT_BASE_IMAGE = `${AGENT_BASE_GHCR_REPO}:latest`;

/** Manifest types to accept, widest first - a multi-arch index is the normal case. */
const MANIFEST_ACCEPT = [
	'application/vnd.oci.image.index.v1+json',
	'application/vnd.docker.distribution.manifest.list.v2+json',
	'application/vnd.oci.image.manifest.v1+json',
	'application/vnd.docker.distribution.manifest.v2+json',
].join(',');

const REGISTRY_TIMEOUT_MS = 15_000;

export interface ParsedImageRef {
	registry: string;
	/** Repository path as the registry API wants it, e.g. `hezo-ai/agent-base`. */
	repository: string;
	tag: string;
	/** Present when the reference was already digest-pinned. */
	digest?: string;
}

/**
 * Split an image reference into registry, repository and tag/digest.
 *
 * The awkward case is telling a registry host from the first path segment:
 * `hezo/agent-base` is Docker Hub's `library`-adjacent form, while
 * `ghcr.io/hezo-ai/agent-base` names a host. A dot, a colon or the literal
 * `localhost` in the first segment is the conventional signal, and it is what
 * every registry client uses.
 */
export function parseImageRef(ref: string): ParsedImageRef {
	const at = ref.indexOf('@');
	const digest = at === -1 ? undefined : ref.slice(at + 1);
	const withoutDigest = at === -1 ? ref : ref.slice(0, at);

	const slash = withoutDigest.indexOf('/');
	const first = slash === -1 ? '' : withoutDigest.slice(0, slash);
	const hasHost = first.includes('.') || first.includes(':') || first === 'localhost';
	const registry = hasHost ? first : 'docker.io';
	let remainder = hasHost ? withoutDigest.slice(slash + 1) : withoutDigest;

	// A colon after the last slash is the tag; one before it is a host port.
	const lastSlash = remainder.lastIndexOf('/');
	const colon = remainder.indexOf(':', lastSlash + 1);
	let tag = 'latest';
	if (colon !== -1) {
		tag = remainder.slice(colon + 1);
		remainder = remainder.slice(0, colon);
	}
	// Docker Hub's official images live under `library/`.
	const repository =
		registry === 'docker.io' && !remainder.includes('/') ? `library/${remainder}` : remainder;

	return { registry, repository, tag, digest };
}

/** `<registry>/<repository>@<digest>`, in the form a `FROM` line takes. */
export function pinnedImageRef(parsed: ParsedImageRef, digest: string): string {
	return `${parsed.registry}/${parsed.repository}@${digest}`;
}

/**
 * The Dockerfile text a managed backend builds a sandbox from.
 *
 * Such a backend has no image field, only build text, and keys its build cache
 * on a hash of that text. It is given a digest-pinned reference so a new release
 * changes the text, and with it the cache key.
 */
export function managedBuildDockerfile(pinnedRef: string): string {
	return `FROM ${pinnedRef}\n`;
}

/**
 * HEAD the manifest and read `Docker-Content-Digest`.
 *
 * HEAD rather than GET because the digest is a header - the body is the whole
 * manifest and is never needed. A registry that wants auth answers 401 with a
 * `WWW-Authenticate: Bearer` challenge naming a token endpoint; fetching an
 * anonymous token from it and retrying is the standard flow, and is what makes
 * this work against a public GHCR or Docker Hub image with no credentials.
 */
export async function fetchImageDigest(parsed: ParsedImageRef): Promise<string | null> {
	const host = parsed.registry === 'docker.io' ? 'registry-1.docker.io' : parsed.registry;
	const url = `https://${host}/v2/${parsed.repository}/manifests/${encodeURIComponent(parsed.tag)}`;
	const headers: Record<string, string> = { Accept: MANIFEST_ACCEPT };

	let res = await fetch(url, {
		method: 'HEAD',
		headers,
		signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
	});
	if (res.status === 401) {
		const token = await fetchAnonymousToken(res.headers.get('www-authenticate'));
		if (!token) throw new Error('registry requires credentials');
		headers.Authorization = `Bearer ${token}`;
		res = await fetch(url, {
			method: 'HEAD',
			headers,
			signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
		});
	}
	if (!res.ok) throw new Error(`registry answered ${res.status}`);
	return res.headers.get('docker-content-digest');
}

/**
 * Exchange a `WWW-Authenticate: Bearer realm="…",service="…",scope="…"`
 * challenge for an anonymous pull token. Returns null when the challenge names
 * no realm, which means there is no anonymous path in.
 */
export async function fetchAnonymousToken(challenge: string | null): Promise<string | null> {
	if (!challenge) return null;
	const params = new Map<string, string>();
	for (const m of challenge.matchAll(/(\w+)="([^"]*)"/g)) params.set(m[1], m[2]);
	const realm = params.get('realm');
	if (!realm) return null;

	const url = new URL(realm);
	for (const key of ['service', 'scope']) {
		const value = params.get(key);
		if (value) url.searchParams.set(key, value);
	}
	const res = await fetch(url, { signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS) });
	if (!res.ok) return null;
	const body = (await res.json()) as { token?: string; access_token?: string };
	return body.token ?? body.access_token ?? null;
}
