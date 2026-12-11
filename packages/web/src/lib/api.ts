import { readStored, removeStored, writeStored } from './safe-storage';

const TOKEN_KEY = 'hezo_token';

export class ApiError extends Error {
	constructor(
		public code: string,
		message: string,
		public status: number,
	) {
		super(message);
		this.name = 'ApiError';
	}
}

/** The server answered that the resource does not exist. */
export function isNotFound(e: unknown): boolean {
	return e instanceof ApiError && e.status === 404;
}

/** The code an error carries when the response had no Hezo error body. */
export const UNKNOWN_ERROR_CODE = 'UNKNOWN';

/**
 * Whether a request failed without Hezo deciding the answer: the network
 * dropped it, or a 5xx came back carrying no Hezo error (a proxy or gateway in
 * front of Hezo answered, or a fault Hezo did not handle). Asking again can get
 * a different answer. Every other failure is the server's verdict.
 */
export function isTransientFailure(e: unknown): boolean {
	if (!(e instanceof ApiError)) return true;
	return e.status >= 500 && e.code === UNKNOWN_ERROR_CODE;
}

export interface PaginationMeta {
	page: number;
	per_page: number;
	total: number;
}

/**
 * `getNextPageParam` for offset-paginated `useInfiniteQuery` lists: returns the
 * next page number while more rows remain, or `undefined` once the accumulated
 * pages cover `total`. Shared by every infinite list hook.
 */
export function nextOffsetPageParam(lastPage: { meta: PaginationMeta }): number | undefined {
	const { page, per_page, total } = lastPage.meta;
	return page * per_page < total ? page + 1 : undefined;
}

/**
 * Meta for keyset-paginated feeds. Used where the collection only grows and a
 * total would cost a full-table `COUNT(*)` per page load to render a number
 * nobody acts on - and where rows landing mid-read would drift every later
 * offset. The cursor is opaque; pass it straight back.
 */
export interface CursorMeta {
	has_more: boolean;
	next_cursor: string | null;
}

/** `getNextPageParam` for cursor-paginated `useInfiniteQuery` lists. */
export function nextCursorPageParam(lastPage: { meta: CursorMeta }): string | undefined {
	return lastPage.meta.has_more ? (lastPage.meta.next_cursor ?? undefined) : undefined;
}

class ApiClient {
	private token: string | null = readStored(TOKEN_KEY);

	getToken(): string | null {
		return this.token;
	}

	setToken(token: string) {
		this.token = token;
		writeStored(TOKEN_KEY, token);
	}

	clearToken() {
		this.token = null;
		removeStored(TOKEN_KEY);
	}

	private authHeaders(contentType = 'application/json'): Record<string, string> {
		const headers: Record<string, string> = { 'Content-Type': contentType };
		if (this.token) headers.Authorization = `Bearer ${this.token}`;
		return headers;
	}

	private async extractError(res: Response): Promise<ApiError> {
		const json = await res.json().catch(() => null);
		return new ApiError(
			json?.error?.code ?? UNKNOWN_ERROR_CODE,
			json?.error?.message ?? res.statusText,
			res.status,
		);
	}

	private async fetchJson<T>(method: string, path: string, body?: unknown): Promise<T> {
		const res = await fetch(path, {
			method,
			headers: this.authHeaders(),
			body: body !== undefined ? JSON.stringify(body) : undefined,
		});

		if (!res.ok) throw await this.extractError(res);
		return (await res.json()) as T;
	}

	private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
		const json = await this.fetchJson<{ data?: T } & Record<string, unknown>>(method, path, body);
		return json.data !== undefined ? json.data : (json as T);
	}

	private withQuery(path: string, params?: Record<string, string | undefined>): string {
		if (!params) return path;
		const qs = new URLSearchParams();
		for (const [k, v] of Object.entries(params)) {
			if (v !== undefined) qs.set(k, v);
		}
		const str = qs.toString();
		return str ? `${path}?${str}` : path;
	}

	get<T>(path: string, params?: Record<string, string | undefined>) {
		return this.request<T>('GET', this.withQuery(path, params));
	}

	/** GET a keyset-paginated list (see `CursorMeta`). */
	async getCursorPaginated<TItem>(
		path: string,
		params?: Record<string, string | undefined>,
	): Promise<{ data: TItem[]; meta: CursorMeta }> {
		const json = await this.fetchJson<{ data?: TItem[]; meta?: CursorMeta }>(
			'GET',
			this.withQuery(path, params),
		);
		const data = json.data ?? [];
		return { data, meta: json.meta ?? { has_more: false, next_cursor: null } };
	}

	/** GET that preserves `{ data, meta }` offset-pagination envelopes from the API. */
	async getPaginated<TItem>(
		path: string,
		params?: Record<string, string | undefined>,
	): Promise<{ data: TItem[]; meta: PaginationMeta }> {
		const json = await this.fetchJson<{ data?: TItem[]; meta?: PaginationMeta }>(
			'GET',
			this.withQuery(path, params),
		);
		const data = json.data ?? [];
		return {
			data,
			meta: json.meta ?? { page: 1, per_page: data.length, total: data.length },
		};
	}

	post<T>(path: string, body?: unknown) {
		return this.request<T>('POST', path, body);
	}

	patch<T>(path: string, body: unknown) {
		return this.request<T>('PATCH', path, body);
	}

	put<T>(path: string, body: unknown) {
		return this.request<T>('PUT', path, body);
	}

	delete<T>(path: string) {
		return this.request<T>('DELETE', path);
	}

	async postForm<T>(path: string, formData: FormData): Promise<T> {
		return this.sendForm<T>('POST', path, formData);
	}

	async putForm<T>(path: string, formData: FormData): Promise<T> {
		return this.sendForm<T>('PUT', path, formData);
	}

	private async sendForm<T>(method: string, path: string, formData: FormData): Promise<T> {
		const headers: Record<string, string> = {};
		if (this.token) headers.Authorization = `Bearer ${this.token}`;

		const res = await fetch(path, {
			method,
			headers,
			body: formData,
		});
		if (!res.ok) throw await this.extractError(res);
		const json = await res.json();
		return json.data !== undefined ? json.data : json;
	}
}

export const api = new ApiClient();
