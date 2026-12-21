import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { FetchLike } from './github.js';

/** Encrypts and authenticates a small JSON value for a cookie (AES-256-GCM, key derived from the session secret). */
export function seal(value: unknown, secret: string): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv('aes-256-gcm', key(secret), iv);
	const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
	return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

export function unseal<T>(sealed: string | undefined, secret: string): T | null {
	if (!sealed) return null;
	try {
		const raw = Buffer.from(sealed, 'base64url');
		const decipher = createDecipheriv('aes-256-gcm', key(secret), raw.subarray(0, 12));
		decipher.setAuthTag(raw.subarray(12, 28));
		return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as T;
	} catch {
		return null;
	}
}

function key(secret: string) {
	return createHash('sha256').update('upr-session:' + secret).digest();
}

export function parseCookies(header: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	for (const part of (header ?? '').split(';')) {
		const i = part.indexOf('=');
		if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
	}
	return out;
}

export function cookie(name: string, value: string, opts: { maxAge: number; secure: boolean }): string {
	return [
		`${name}=${encodeURIComponent(value)}`,
		'Path=/',
		'HttpOnly',
		'SameSite=Lax',
		`Max-Age=${opts.maxAge}`,
		...(opts.secure ? ['Secure'] : []),
	].join('; ');
}

/** A GitHub App user access token. Expiring tokens (the default) come with a refresh token. */
export interface UserSession {
	token: string;
	/** Epoch ms; absent when the App has token expiry turned off. */
	expires?: number;
	refresh?: string;
	refreshExpires?: number;
}

export interface OAuthConfig {
	webUrl: string;
	clientId: string;
	clientSecret: string;
	fetchImpl?: FetchLike;
}

interface TokenResponse {
	access_token?: string;
	expires_in?: number;
	refresh_token?: string;
	refresh_token_expires_in?: number;
	error?: string;
	error_description?: string;
}

async function tokenRequest(cfg: OAuthConfig, params: Record<string, string>): Promise<UserSession> {
	const res = await (cfg.fetchImpl ?? fetch)(`${cfg.webUrl.replace(/\/$/, '')}/login/oauth/access_token`, {
		method: 'POST',
		headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, ...params }).toString(),
	});
	const body = (await res.json()) as TokenResponse;
	if (!res.ok || !body.access_token) throw new Error(body.error_description ?? body.error ?? `token request failed (${res.status})`);
	const now = Date.now();
	return {
		token: body.access_token,
		expires: body.expires_in ? now + body.expires_in * 1000 : undefined,
		refresh: body.refresh_token,
		refreshExpires: body.refresh_token_expires_in ? now + body.refresh_token_expires_in * 1000 : undefined,
	};
}

export function authorizeUrl(cfg: OAuthConfig, redirectUri: string, state: string): string {
	const q = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: redirectUri, state });
	return `${cfg.webUrl.replace(/\/$/, '')}/login/oauth/authorize?${q}`;
}

export const exchangeCode = (cfg: OAuthConfig, code: string, redirectUri: string) =>
	tokenRequest(cfg, { code, redirect_uri: redirectUri });

/** Returns a usable session, refreshing an expired token when possible; null means sign in again. */
export async function freshSession(cfg: OAuthConfig, s: UserSession | null): Promise<{ session: UserSession; refreshed: boolean } | null> {
	if (!s) return null;
	if (!s.expires || s.expires - Date.now() > 60_000) return { session: s, refreshed: false };
	if (!s.refresh || (s.refreshExpires && s.refreshExpires < Date.now())) return null;
	try {
		return { session: await tokenRequest(cfg, { grant_type: 'refresh_token', refresh_token: s.refresh }), refreshed: true };
	} catch {
		return null;
	}
}

/** Only same-site relative paths, so `?return=` can't be used as an open redirect. */
export function safeReturnPath(value: string | null | undefined): string {
	return value && /^\/(?![/\\])[^\s]*$/.test(value) ? value : '/';
}
