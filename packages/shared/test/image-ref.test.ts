import { describe, expect, it } from 'vitest';
import {
	AGENT_BASE_GHCR_REPO,
	managedBuildDockerfile,
	PUBLISHED_AGENT_BASE_IMAGE,
	parseImageRef,
	pinnedImageRef,
} from '../src/image-ref';

/**
 * The build text an instance hands a managed backend, which a hosted control
 * plane renders too so the backend has the image ready before any instance
 * asks. A byte of difference is a different cache key, so the exact text is
 * the contract.
 */
describe('the published agent image, pinned for a managed backend', () => {
	const digest = 'sha256:c571976834e5ad497e3393231a83dd7a949f9218622812ff998cabb1f699f627';

	it('names the floating tag on the published repo', () => {
		expect(PUBLISHED_AGENT_BASE_IMAGE).toBe(`${AGENT_BASE_GHCR_REPO}:latest`);
	});

	it('renders a one-line Dockerfile from the digest-pinned reference', () => {
		const pinned = pinnedImageRef(parseImageRef(PUBLISHED_AGENT_BASE_IMAGE), digest);
		expect(pinned).toBe(`ghcr.io/hezo-ai/agent-base@${digest}`);
		expect(managedBuildDockerfile(pinned)).toBe(`FROM ghcr.io/hezo-ai/agent-base@${digest}\n`);
	});

	it('keeps Docker Hub images on their library path', () => {
		expect(pinnedImageRef(parseImageRef('node:24-slim'), digest)).toBe(
			`docker.io/library/node@${digest}`,
		);
	});
});
