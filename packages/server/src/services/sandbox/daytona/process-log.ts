/**
 * Reading a Daytona process's output: the server-sent event stream it arrives
 * on, and the two decoders that turn its base64 frames back into text.
 */

/** Most of a command's stderr kept when nothing is consuming it as it arrives. */
const STDERR_TAIL_CHARS = 256 * 1024;

export interface ServerSentEvent {
	name: string;
	id?: string;
	data: string;
}

/**
 * The events of one response, in order. Comments (the keepalives) carry nothing
 * and are skipped. Ends when the body does; an event cut off by that is dropped,
 * which is what a resume from the previous event's id relies on.
 */
export async function* readServerSentEvents(res: Response): AsyncGenerator<ServerSentEvent> {
	if (!res.body) return;
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	try {
		for (;;) {
			const read = await reader.read();
			if (read.done) return;
			buffer += decoder.decode(read.value, { stream: true });
			let end = buffer.indexOf('\n\n');
			let from = 0;
			while (end !== -1) {
				const event = parseEvent(buffer.slice(from, end));
				if (event) yield event;
				from = end + 2;
				end = buffer.indexOf('\n\n', from);
			}
			buffer = buffer.slice(from);
		}
	} finally {
		// Cancelled, not just released: a consumer that stopped early would
		// otherwise leave the connection open behind it.
		await reader.cancel().catch(() => undefined);
	}
}

function parseEvent(block: string): ServerSentEvent | null {
	let name = '';
	let id: string | undefined;
	const data: string[] = [];
	for (const line of block.split('\n')) {
		if (line.startsWith('event:')) name = line.slice(6).trim();
		else if (line.startsWith('id:')) id = line.slice(3).trim();
		else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
	}
	return name ? { name, id, data: data.join('\n') } : null;
}

type Sink = (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void | Promise<void>;

/**
 * A process's two streams, decoded.
 *
 * With a sink, text is handed over as it arrives and nothing is kept: an agent
 * run's transcript reaches hundreds of MB. Without one, stdout is kept whole and
 * stderr's tail is. Each stream has its own decoder, so a character split across
 * two frames arrives whole.
 */
export class ProcessOutput {
	stdout = '';
	stderr = '';
	/** What the sink threw, so a consumer's fault is never retried as a dropped stream. */
	sinkFailure: unknown;
	private readonly decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };

	constructor(private readonly sink?: Sink) {}

	push(channel: string, base64: string): Promise<void> {
		const stream = channel === 'stderr' ? 'stderr' : 'stdout';
		const bytes = Buffer.from(base64, 'base64');
		return this.emit(stream, this.decoders[stream].decode(bytes, { stream: true }));
	}

	/** Flush what an unfinished character left behind. */
	async end(): Promise<void> {
		await this.emit('stdout', this.decoders.stdout.decode());
		await this.emit('stderr', this.decoders.stderr.decode());
	}

	private async emit(stream: 'stdout' | 'stderr', text: string): Promise<void> {
		if (text === '') return;
		if (this.sink) {
			try {
				await this.sink({ stream, text });
			} catch (e) {
				this.sinkFailure = e;
				throw e;
			}
		} else if (stream === 'stdout') {
			this.stdout += text;
		} else {
			this.stderr = (this.stderr + text).slice(-STDERR_TAIL_CHARS);
		}
	}
}
