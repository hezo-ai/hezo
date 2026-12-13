/** Room the task page's own pinned bars take, the breadcrumb and the thread header, with a little air. */
const PINNED_BARS_PX = 80;

/**
 * Height of the strip at the top of the task page's scroller that pinned bars
 * cover, the project banner included when one is showing. Comment rows carry the
 * same distance as their scroll margin.
 */
export function pinnedStripPx(): number {
	const banner = document.documentElement.style.getPropertyValue('--container-banner-h');
	return PINNED_BARS_PX + (Number.parseFloat(banner) || 0);
}
