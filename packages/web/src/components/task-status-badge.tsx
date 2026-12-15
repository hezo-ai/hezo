import { formatTaskStatus } from '@hezo/shared';
import { toneDotClassName } from '@hezo/ui';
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
 */
export function TaskStatusDot({ status, testId }: { status: string; testId?: string }) {
	const label = formatTaskStatus(status);
	return (
		<Tooltip content={label}>
			<span
				role="img"
				aria-label={label}
				data-testid={testId}
				data-status={status}
				className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${toneDotClassName[taskStatusColor(status)]}`}
			/>
		</Tooltip>
	);
}
