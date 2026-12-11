import { fetchImageDigest, parseImageRef, pinnedImageRef } from '@hezo/shared';
import { logger } from '../../logger';
import { MANAGED_AGENT_BASE_IMAGE } from '../image-registry';
import { SandboxImageNotPullableError } from './errors';

const log = logger.child('image-ref');

/**
 * Resolving a container image tag to its immutable digest.
 *
 * Nothing here is provider-specific - it is the standard OCI distribution
 * (registry v2) manifest lookup - but the reason Hezo needs it is:
 *
 * Docker resolves a tag itself on every pull, and Hezo already re-pulls
 * `:latest` each boot to pick up a new release. A managed sandbox service has
 * no such step. Daytona builds a sandbox from **Dockerfile text** and keys its
 * build cache on a hash of that text, so `FROM …:latest` is byte-identical
 * forever: the cache key never moves, and the provider keeps serving the
 * snapshot it built the first time. Agents would silently run an old toolchain
 * with nothing anywhere to surface it.
 *
 * Pinning the digest is what makes that cache correct - a new release changes
 * the digest, which changes the Dockerfile text, which changes the cache key.
 */

/** How long a resolved digest is trusted before it is looked up again. */
const CACHE_TTL_MS = 10 * 60_000;

/**
 * Cap on the digest cache. Keyed by image reference, of which an instance has
 * very few (the shipped agent-base plus any per-project `docker_base_image`),
 * so this is a runaway guard rather than a working limit. Entries also expire
 * on the TTL above, so the cache cannot serve a stale digest indefinitely.
 */
const CACHE_MAX = 64;

const cache = new Map<string, { ref: string; expiresAt: number }>();

export { fetchAnonymousToken, type ParsedImageRef, parseImageRef } from '@hezo/shared';

/**
 * Resolve `ref` to a digest-pinned reference, or return it unchanged when that
 * is not possible.
 *
 * **Falls back rather than failing.** An image on a private registry, an
 * offline instance, or a locally-built tag that exists in no registry at all
 * cannot be resolved - and refusing to start a container over a cache-freshness
 * concern would break a setup that otherwise works. The fallback is logged with
 * what it costs, because the failure it re-admits is otherwise invisible.
 */
/**
 * Refuse an image a registry-backed backend cannot possibly pull.
 *
 * Shared rather than written per adapter, because it is a property of *building
 * from a registry* and not of any one provider: every managed backend is handed
 * a reference and pulls it, so every one of them fails the same way on a
 * local-build tag. An adapter with its own image store (Docker) does not call
 * this - it can resolve the reference locally, which is the whole point of it.
 *
 * Deliberately narrow: it refuses **only** the managed local-build sentinel, not
 * every reference lacking a registry host. `node:24-slim` has no host either and
 * is a perfectly good Docker Hub image a project may legitimately name, so a
 * host-based rule would reject valid configuration to catch one known-bad value.
 */
export function assertRegistryPullableImage(image: string, backendName: string): void {
	if (image.trim() === MANAGED_AGENT_BASE_IMAGE) {
		throw new SandboxImageNotPullableError(image, backendName);
	}
}

export async function resolveDigestPinnedRef(ref: string): Promise<string> {
	const parsed = parseImageRef(ref);
	if (parsed.digest) return ref;

	const now = Date.now();
	const hit = cache.get(ref);
	if (hit && hit.expiresAt > now) return hit.ref;

	try {
		const digest = await fetchImageDigest(parsed);
		if (!digest) throw new Error('registry returned no digest');
		const resolved = pinnedImageRef(parsed, digest);
		if (cache.size >= CACHE_MAX) {
			const oldest = cache.keys().next();
			if (!oldest.done) cache.delete(oldest.value);
		}
		cache.set(ref, { ref: resolved, expiresAt: now + CACHE_TTL_MS });
		return resolved;
	} catch (e) {
		log.warn(
			`Could not resolve ${ref} to a digest (${(e as Error).message}). ` +
				'Falling back to the tag - a managed sandbox backend caches its build on the ' +
				'reference text, so it may keep serving an already-built image after a new ' +
				'release rather than picking the new one up.',
		);
		return ref;
	}
}

/** Test hook: the cache is process-lifetime otherwise, which would leak between cases. */
export function clearImageDigestCache(): void {
	cache.clear();
}
