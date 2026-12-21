import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import type { Config } from './config.js';
import { AppAuth, GitHubClient, GitHubError, type FetchLike } from './github.js';
import { loadPullRequest } from './load-pull-request.js';
import {
	authorizeUrl,
	cookie,
	exchangeCode,
	freshSession,
	parseCookies,
	safeReturnPath,
	seal,
	unseal,
	type OAuthConfig,
	type UserSession,
} from './session.js';
import { handleWebhook, verifySignature } from './webhook.js';

const SESSION_COOKIE = 'upr_session';
const STATE_COOKIE = 'upr_oauth';
const SESSION_MAX_AGE = 60 * 60 * 24 * 30;
const MAX_WEBHOOK_BYTES = 25 * 1024 * 1024;

/** GitHub owner and repository names. Anything else in the URL is refused before it reaches an API path. */
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;
const PREVIEW_ROUTE = /^\/([^/]+)\/([^/]+)\/pull\/(\d{1,9})\/?$/;
const API_ROUTE = /^\/api\/pulls\/([^/]+)\/([^/]+)\/(\d{1,9})$/;

const MIME: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.ico': 'image/x-icon',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.ttf': 'font/ttf',
	'.map': 'application/json; charset=utf-8',
	'.wasm': 'application/wasm',
};

export interface AppDeps {
	fetchImpl?: FetchLike;
	log?: (message: string) => void;
	/** Called with each webhook's background work; tests use it to wait for completion. */
	onWebhookWork?: (work: Promise<void>) => void;
}

export function createHandler(config: Config, deps: AppDeps = {}) {
	const log = deps.log ?? ((m: string) => console.log(m));
	const auth = new AppAuth(config.appId, config.privateKey, config.apiUrl, deps.fetchImpl);
	const oauth: OAuthConfig = { webUrl: config.webUrl, clientId: config.clientId, clientSecret: config.clientSecret, fetchImpl: deps.fetchImpl };
	const secure = config.publicUrl.startsWith('https:');
	const callbackUrl = `${config.publicUrl}/auth/callback`;

	return async function handler(req: IncomingMessage, res: ServerResponse) {
		const url = new URL(req.url ?? '/', 'http://localhost');
		const path = url.pathname;
		res.setHeader('x-content-type-options', 'nosniff');
		res.setHeader('referrer-policy', 'same-origin');
		try {
			if (path === '/healthz') return send(res, 200, 'ok', 'text/plain');

			if (path === '/api/webhook' && req.method === 'POST') {
				const body = await readBody(req, MAX_WEBHOOK_BYTES);
				if (!verifySignature(config.webhookSecret, body, header(req, 'x-hub-signature-256'))) {
					return send(res, 401, 'bad signature', 'text/plain');
				}
				const event = header(req, 'x-github-event') ?? '';
				const payload = JSON.parse(body.toString('utf8'));
				send(res, 202, 'accepted', 'text/plain');
				const work = handleWebhook(event, payload, {
					auth,
					appId: config.appId,
					publicUrl: config.publicUrl,
					checkName: config.checkName,
					log,
				}).catch((e: Error) => log(`webhook ${event}: ${e.message}`));
				deps.onWebhookWork?.(work);
				return;
			}

			if (path === '/auth/login') {
				const state = randomBytes(16).toString('hex');
				res.setHeader('set-cookie', cookie(STATE_COOKIE, seal({ state, ret: safeReturnPath(url.searchParams.get('return')) }, config.sessionSecret), { maxAge: 600, secure }));
				return redirect(res, authorizeUrl(oauth, callbackUrl, state));
			}

			if (path === '/auth/callback') {
				const saved = unseal<{ state: string; ret: string }>(parseCookies(req.headers.cookie)[STATE_COOKIE], config.sessionSecret);
				const code = url.searchParams.get('code');
				if (!saved || !code || url.searchParams.get('state') !== saved.state) {
					return send(res, 400, 'Sign-in expired or was not started here. Go back and try again.', 'text/plain');
				}
				const session = await exchangeCode(oauth, code, callbackUrl);
				res.setHeader('set-cookie', [
					cookie(SESSION_COOKIE, seal(session, config.sessionSecret), { maxAge: SESSION_MAX_AGE, secure }),
					cookie(STATE_COOKIE, '', { maxAge: 0, secure }),
				]);
				return redirect(res, safeReturnPath(saved.ret));
			}

			if (path === '/auth/logout') {
				res.setHeader('set-cookie', cookie(SESSION_COOKIE, '', { maxAge: 0, secure }));
				return redirect(res, '/');
			}

			const api = API_ROUTE.exec(path);
			if (api && req.method === 'GET') {
				const [, owner, repo, number] = api;
				if (!NAME.test(owner) || !NAME.test(repo)) return json(res, 400, { error: 'Invalid repository name' });
				const fresh = await freshSession(oauth, unseal<UserSession>(parseCookies(req.headers.cookie)[SESSION_COOKIE], config.sessionSecret));
				if (!fresh) return json(res, 401, { error: 'Sign in with GitHub', login: `/auth/login?return=${encodeURIComponent(`/${owner}/${repo}/pull/${number}`)}` });
				if (fresh.refreshed) res.setHeader('set-cookie', cookie(SESSION_COOKIE, seal(fresh.session, config.sessionSecret), { maxAge: SESSION_MAX_AGE, secure }));
				// The user's own token: GitHub only returns what both the user and the App installation can read.
				const gh = new GitHubClient(fresh.session.token, config.apiUrl, deps.fetchImpl);
				try {
					const data = await loadPullRequest(gh, owner, repo, Number(number));
					res.setHeader('cache-control', 'private, no-store');
					return json(res, 200, data);
				} catch (e) {
					if (e instanceof GitHubError && (e.status === 404 || e.status === 403)) {
						return json(res, 404, {
							error: `Pull request not found, or the Umbraco preview app isn't installed on ${owner}/${repo} for your account.`,
						});
					}
					if (e instanceof GitHubError && e.status === 401) {
						res.setHeader('set-cookie', cookie(SESSION_COOKIE, '', { maxAge: 0, secure }));
						return json(res, 401, { error: 'Sign in with GitHub', login: `/auth/login?return=${encodeURIComponent(`/${owner}/${repo}/pull/${number}`)}` });
					}
					throw e;
				}
			}

			if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed', 'text/plain');

			const preview = PREVIEW_ROUTE.exec(path);
			if (preview && NAME.test(preview[1]) && NAME.test(preview[2])) return serveFile(res, join(config.staticDir, 'preview.html'));

			if (path === '/') return send(res, 200, landingPage(config), 'text/html; charset=utf-8');

			return serveStatic(res, config.staticDir, path);
		} catch (e) {
			log(`${req.method} ${path}: ${(e as Error).stack ?? e}`);
			if (!res.headersSent) json(res, 500, { error: 'Internal error' });
		}
	};
}

function header(req: IncomingMessage, name: string): string | undefined {
	const v = req.headers[name];
	return Array.isArray(v) ? v[0] : v;
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on('data', (c: Buffer) => {
			size += c.length;
			if (size > limit) {
				reject(new Error('payload too large'));
				req.destroy();
			} else chunks.push(c);
		});
		req.on('end', () => resolve(Buffer.concat(chunks)));
		req.on('error', reject);
	});
}

function send(res: ServerResponse, status: number, body: string, type: string) {
	res.writeHead(status, { 'content-type': type });
	res.end(body);
}

function json(res: ServerResponse, status: number, body: unknown) {
	send(res, status, JSON.stringify(body), 'application/json; charset=utf-8');
}

function redirect(res: ServerResponse, location: string) {
	res.writeHead(302, { location });
	res.end();
}

function serveStatic(res: ServerResponse, root: string, path: string) {
	let decoded: string;
	try {
		decoded = decodeURIComponent(path);
	} catch {
		return send(res, 400, 'bad path', 'text/plain');
	}
	const file = normalize(join(root, decoded));
	if (!file.startsWith(normalize(root) + sep)) return send(res, 404, 'not found', 'text/plain');
	let target = file;
	if (existsSync(target) && statSync(target).isDirectory()) target = join(target, 'index.html');
	return serveFile(res, target);
}

function serveFile(res: ServerResponse, file: string) {
	if (!existsSync(file) || !statSync(file).isFile()) return send(res, 404, 'not found', 'text/plain');
	const ext = extname(file).toLowerCase();
	res.writeHead(200, {
		'content-type': MIME[ext] ?? 'application/octet-stream',
		// Vite's hashed assets never change; HTML must be revalidated so new builds are picked up.
		'cache-control': ext === '.html' ? 'no-cache' : /[-.][A-Za-z0-9_-]{8,}\.\w+$/.test(file) ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
		'content-length': statSync(file).size,
	});
	createReadStream(file).pipe(res);
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function landingPage(config: Config): string {
	const install = config.appSlug ? `${config.webUrl}/apps/${encodeURIComponent(config.appSlug)}/installations/new` : null;
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Umbraco PR Preview</title>
<style>body{font:16px/1.5 -apple-system,'Segoe UI',system-ui,sans-serif;max-width:640px;margin:64px auto;padding:0 16px;color:#1f2328}a{color:#0969da}code{background:#f6f8fa;padding:2px 4px;border-radius:4px}</style>
</head><body>
<h1>Umbraco PR Preview</h1>
<p>Adds an <strong>${escapeHtml(config.checkName)}</strong> check to pull requests that change uSync or Umbraco Deploy schema files. Its <em>Details</em> link opens the changed data types and document types in the real Umbraco backoffice editors, side by side with the target branch.</p>
${install ? `<p><a href="${escapeHtml(install)}">Install the app on your repositories</a></p>` : ''}
<p>Previews live at <code>${escapeHtml(config.publicUrl)}/&lt;owner&gt;/&lt;repo&gt;/pull/&lt;number&gt;</code>.</p>
</body></html>`;
}
