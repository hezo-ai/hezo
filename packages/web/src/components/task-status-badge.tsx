import { formatTaskStatus } from '@hezo/shared';
import { toneDotClassName } from '@hezo/ui';
import { useState } from 'react';
import { taskStatusColor } from '../lib/status-meta';
import { Badge } from './ui/badge';
import { Tooltip } from './ui/tooltip';

export function TaskStatusBadge({
	status,
	className,
	testId,
}: {
	status: string;
	className?: string;
	testId?: string;
}) {
	return (
		<Badge color={taskStatusColor(status)} className={className} testId={testId}>
			{formatTaskStatus(status)}
		</Badge>
	);
}

/**
 * The status as a coloured dot alone, for a column too narrow for the pill.
 * The label stays reachable through the tooltip and the accessible name.
 *
 * Radix tooltips never open on a touch tap, so a tap toggles `open` here. The
 * tap is kept off the row underneath, which would otherwise navigate away, and
 * off Radix's own trigger handlers, which close the tooltip on press and click.
 */
export function TaskStatusDot({ status, testId }: { status: string; testId?: string }) {
	const [open, setOpen] = useState(false);
	const label = formatTaskStatus(status);
	return (
		<Tooltip content={label} open={open} onOpenChange={setOpen}>
			<button
				type="button"
				aria-label={label}
				data-testid={testId}
				data-status={status}
				// The padding is the tap target; the dot alone is too small to hit.
				className="-m-2 inline-flex rounded-full p-2 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
				onPointerDown={(e) => {
					e.preventDefault();
					e.stopPropagation();
				}}
				onClick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					setOpen((o) => !o);
				}}
			>
				<span
					className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${toneDotClassName[taskStatusColor(status)]}`}
				/>
			</button>
		</Tooltip>
	);
}
