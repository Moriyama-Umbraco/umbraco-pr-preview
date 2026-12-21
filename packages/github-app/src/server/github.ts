import { createSign } from 'node:crypto';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class GitHubError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** Minimal REST client: one token, JSON in and out. */
export class GitHubClient {
	constructor(
		readonly token: string,
		readonly apiUrl: string,
		private readonly fetchImpl: FetchLike = fetch,
	) {}

	async request<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
		const res = await this.fetchImpl(this.apiUrl.replace(/\/$/, '') + path, {
			method: init.method ?? 'GET',
			headers: {
				accept: 'application/vnd.github+json',
				authorization: `Bearer ${this.token}`,
				'x-github-api-version': '2022-11-28',
				'user-agent': 'umbraco-pr-preview',
				...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
			},
			body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
		});
		if (!res.ok) {
			let message = res.statusText;
			try {
				message = ((await res.json()) as { message?: string }).message ?? message;
			} catch {
				/* not JSON */
			}
			throw new GitHubError(res.status, `GitHub ${init.method ?? 'GET'} ${path}: ${res.status} ${message}`);
		}
		return (res.status === 204 ? undefined : await res.json()) as T;
	}
}

/** A JWT signed with the App's private key, valid for nine minutes; used only to mint installation tokens. */
export function createAppJwt(appId: string, privateKeyPem: string, now = Math.floor(Date.now() / 1000)): string {
	const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
	const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: appId })}`;
	const signature = createSign('RSA-SHA256').update(unsigned).sign(privateKeyPem).toString('base64url');
	return `${unsigned}.${signature}`;
}

/** Mints and caches installation access tokens for the App. */
export class AppAuth {
	#cache = new Map<number, { token: string; expires: number }>();

	constructor(
		private readonly appId: string,
		private readonly privateKeyPem: string,
		private readonly apiUrl: string,
		private readonly fetchImpl: FetchLike = fetch,
	) {}

	async installationClient(installationId: number): Promise<GitHubClient> {
		const cached = this.#cache.get(installationId);
		if (cached && cached.expires - Date.now() > 5 * 60_000) return new GitHubClient(cached.token, this.apiUrl, this.fetchImpl);
		const app = new GitHubClient(createAppJwt(this.appId, this.privateKeyPem), this.apiUrl, this.fetchImpl);
		const { token, expires_at } = await app.request<{ token: string; expires_at: string }>(
			`/app/installations/${installationId}/access_tokens`,
			{ method: 'POST' },
		);
		this.#cache.set(installationId, { token, expires: Date.parse(expires_at) });
		return new GitHubClient(token, this.apiUrl, this.fetchImpl);
	}
}

/** Runs `fn` over `items` with at most `limit` in flight, keeping order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}
