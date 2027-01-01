import { DEFAULT_DAYTONA_API_URL } from '../../../config/types';

/** Where Daytona v0 answered. Every instance set up before v2 may have it saved. */
const V0_HOST = 'app.daytona.io';

/**
 * The control-plane address to use for one that was configured or saved.
 *
 * Daytona v0's address becomes v2's. The two speak different APIs, the account
 * and its keys carry over, and an instance can hold the old address in its
 * launch command, its config file or its database, none of which an in-place
 * upgrade rewrites. Any other address is the operator's own and is left alone.
 */
export function currentDaytonaApiUrl(url: string): string {
	return URL.parse(url)?.hostname === V0_HOST ? DEFAULT_DAYTONA_API_URL : url;
}
