import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHandler } from '../src/server/app.js';
import type { Config } from '../src/server/config.js';
import { createAppJwt, GitHubClient } from '../src/server/github.js';
import { loadPullRequest } from '../src/server/load-pull-request.js';
import { safeReturnPath, seal, unseal } from '../src/server/session.js';
import { checkOutput, comparisonOf } from '../src/server/summary.js';
import { verifySignature } from '../src/server/webhook.js';
import { FakeGitHub, fixtureRepo } from './fake-github.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const SECRET = 'webhook-secret';

function fake(set: 'usync' | 'deploy' = 'usync') {
	return new FakeGitHub({ base: fixtureRepo(set, 'base'), head: fixtureRepo(set, 'head') });
}

describe('crypto helpers', () => {
	it('verifies webhook signatures', () => {
		const body = Buffer.from('{"a":1}');
		const sig = 'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex');
		expect(verifySignature(SECRET, body, sig)).toBe(true);
		expect(verifySignature(SECRET, Buffer.from('{"a":2}'), sig)).toBe(false);
		expect(verifySignature('other', body, sig)).toBe(false);
		expect(verifySignature(SECRET, body, undefined)).toBe(false);
		expect(verifySignature(SECRET, body, 'sha256=short')).toBe(false);
	});

	it('seals and unseals session cookies, rejecting tampering and other secrets', () => {
		const s = seal({ token: 'ghu_x' }, 'a'.repeat(32));
		expect(unseal(s, 'a'.repeat(32))).toEqual({ token: 'ghu_x' });
		expect(unseal(s, 'b'.repeat(32))).toBeNull();
		const flipped = Buffer.from(s, 'base64url');
		flipped[flipped.length - 1] ^= 1;
		expect(unseal(flipped.toString('base64url'), 'a'.repeat(32))).toBeNull();
		expect(unseal('garbage', 'a'.repeat(32))).toBeNull();
	});

	it('only accepts relative return paths', () => {
		expect(safeReturnPath('/acme/site/pull/7')).toBe('/acme/site/pull/7');
		expect(safeReturnPath('//evil.example')).toBe('/');
		expect(safeReturnPath('/\\evil.example')).toBe('/');
		expect(safeReturnPath('https://evil.example')).toBe('/');
		expect(safeReturnPath(null)).toBe('/');
	});

	it('creates an RS256 App JWT', async () => {
		const jwt = createAppJwt('123', PEM, 1_700_000_000);
		const [h, p, s] = jwt.split('.');
		expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual({ iat: 1_699_999_940, exp: 1_700_000_540, iss: '123' });
		const { createVerify } = await import('node:crypto');
		expect(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(s, 'base64url'))).toBe(true);
	});
});

describe('loadPullRequest', () => {
	it.each(['usync', 'deploy'] as const)('loads both sides of a %s PR from the GitHub API', async (set) => {
		const gh = fake(set);
		const pr = await loadPullRequest(new GitHubClient('ghu_good', 'https://api.github.com', gh.fetch), 'acme', 'site', 7);
		expect(pr.title).toBe('Add quote block');
		expect(pr.baseSha).toBe(gh.baseCommit);
		expect(pr.headSha).toBe(gh.headCommit);
		expect(pr.changedPaths.length).toBeGreaterThan(0);
		expect(pr.baseFiles.length).toBeGreaterThan(0);
		expect(pr.headFiles.length).toBeGreaterThan(0);
		// Only schema files, never the README or the project file.
		expect([...pr.baseFiles, ...pr.headFiles].every((f) => /\.(config|uda)$/.test(f.path))).toBe(true);
		expect(pr.projectFiles).toHaveLength(1);

		const data = comparisonOf(pr);
		expect(data.major).toBe(17);
		expect(data.diff.entities.length).toBeGreaterThan(0);
		expect(data.diff.entities.some((e) => e.status === 'added')).toBe(true);

		const out = checkOutput(data, 'https://preview.example/acme/site/pull/7');
		expect(out.title).toMatch(/added|changed|removed/);
		expect(out.summary).toContain('https://preview.example/acme/site/pull/7');
		expect(out.summary).toContain('| Type | Name | Change | Details |');
	});

	it('returns no files when the PR has no schema changes', async () => {
		const files = fixtureRepo('usync', 'base');
		const gh = new FakeGitHub({ base: files, head: { ...files, 'README.md': 'changed' } });
		const pr = await loadPullRequest(new GitHubClient('ghu_good', 'https://api.github.com', gh.fetch), 'acme', 'site', 7);
		expect(pr.changedPaths).toEqual([]);
		expect(pr.headFiles).toEqual([]);
		expect(gh.requests.some((r) => r.url.includes('/git/'))).toBe(false);
	});
});

describe('server', () => {
	let server: Server;
	let origin: string;
	let gh: FakeGitHub;
	let work: Promise<void>[] = [];
	let staticDir: string;

	const config = (): Config => ({
		port: 0,
		publicUrl: 'https://preview.example',
		appId: '42',
		appSlug: 'umbraco-preview',
		privateKey: PEM,
		webhookSecret: SECRET,
		clientId: 'Iv1.client',
		clientSecret: 'client-secret',
		sessionSecret: 's'.repeat(40),
		webUrl: 'https://github.com',
		apiUrl: 'https://api.github.com',
		checkName: 'Umbraco preview',
		staticDir,
	});

	beforeAll(async () => {
		staticDir = mkdtempSync(join(tmpdir(), 'upr-static-'));
		writeFileSync(join(staticDir, 'preview.html'), '<upr-compare-app></upr-compare-app>');
		mkdirSync(join(staticDir, 'assets'));
		writeFileSync(join(staticDir, 'assets', 'preview-AbCdEf12.js'), 'console.log(1)');
		server = createServer((req, res) => handler(req, res));
		await new Promise<void>((r) => server.listen(0, r));
		origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});
	afterAll(() => server.close());

	let handler: ReturnType<typeof createHandler>;
	beforeEach(() => {
		gh = fake();
		work = [];
		handler = createHandler(config(), { fetchImpl: gh.fetch, log: () => {}, onWebhookWork: (w) => work.push(w) });
	});

	async function deliver(event: string, payload: unknown, secret = SECRET) {
		const body = JSON.stringify(payload);
		const res = await fetch(`${origin}/api/webhook`, {
			method: 'POST',
			headers: {
				'x-github-event': event,
				'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
				'content-type': 'application/json',
			},
			body,
		});
		await Promise.all(work);
		return res;
	}

	const prPayload = (action = 'opened') => ({
		action,
		installation: { id: 99 },
		repository: { name: 'site', owner: { login: 'acme' } },
		pull_request: { number: 7, head: { sha: gh.headCommit } },
	});

	it('rejects unsigned webhooks', async () => {
		const res = await deliver('pull_request', prPayload(), 'wrong');
		expect(res.status).toBe(401);
		expect(gh.checkRuns).toHaveLength(0);
	});

	it('creates and completes a check run for a PR with schema changes', async () => {
		const res = await deliver('pull_request', prPayload());
		expect(res.status).toBe(202);
		expect(gh.checkRuns).toHaveLength(1);
		const run = gh.checkRuns[0];
		expect(run.body).toMatchObject({
			name: 'Umbraco preview',
			head_sha: gh.headCommit,
			status: 'in_progress',
			details_url: 'https://preview.example/acme/site/pull/7',
		});
		expect(run.updates).toHaveLength(1);
		expect(run.updates[0]).toMatchObject({ status: 'completed', conclusion: 'neutral' });
		expect(run.updates[0].output.summary).toContain('Open the visual preview');
		// Repository calls use the installation token.
		expect(gh.requests.filter((r) => r.url.startsWith('/repos/')).every((r) => r.auth === 'Bearer ghs_install_99')).toBe(true);
	});

	it('skips PRs without schema changes and ignores other actions', async () => {
		const files = fixtureRepo('usync', 'base');
		gh = new FakeGitHub({ base: files, head: { ...files, 'README.md': 'x' } });
		handler = createHandler(config(), { fetchImpl: gh.fetch, log: () => {}, onWebhookWork: (w) => work.push(w) });
		await deliver('pull_request', prPayload());
		await deliver('pull_request', prPayload('closed'));
		expect(gh.checkRuns).toHaveLength(0);
	});

	it('re-runs on check_run rerequested, finding fork PRs by commit', async () => {
		await deliver('check_run', {
			action: 'rerequested',
			installation: { id: 99 },
			repository: { name: 'site', owner: { login: 'acme' } },
			check_run: { app: { id: 42 }, head_sha: gh.headCommit, pull_requests: [] },
		});
		expect(gh.checkRuns).toHaveLength(1);
		await deliver('check_run', {
			action: 'rerequested',
			installation: { id: 99 },
			repository: { name: 'site', owner: { login: 'acme' } },
			check_run: { app: { id: 1 }, head_sha: gh.headCommit, pull_requests: [{ number: 7 }] },
		});
		expect(gh.checkRuns).toHaveLength(1); // another app's check run
	});

	it('asks anonymous visitors to sign in', async () => {
		const res = await fetch(`${origin}/api/pulls/acme/site/7`);
		expect(res.status).toBe(401);
		expect((await res.json()).login).toBe('/auth/login?return=%2Facme%2Fsite%2Fpull%2F7');
	});

	it('signs in with OAuth and serves PR files with the user token', async () => {
		const login = await fetch(`${origin}/auth/login?return=/acme/site/pull/7`, { redirect: 'manual' });
		expect(login.status).toBe(302);
		const authorize = new URL(login.headers.get('location')!);
		expect(authorize.origin + authorize.pathname).toBe('https://github.com/login/oauth/authorize');
		expect(authorize.searchParams.get('redirect_uri')).toBe('https://preview.example/auth/callback');
		const state = authorize.searchParams.get('state')!;
		const stateCookie = login.headers.get('set-cookie')!.split(';')[0];
		expect(login.headers.get('set-cookie')).toContain('Secure');

		// Wrong state is refused.
		const bad = await fetch(`${origin}/auth/callback?code=good-code&state=nope`, { headers: { cookie: stateCookie }, redirect: 'manual' });
		expect(bad.status).toBe(400);

		const cb = await fetch(`${origin}/auth/callback?code=good-code&state=${state}`, { headers: { cookie: stateCookie }, redirect: 'manual' });
		expect(cb.status).toBe(302);
		expect(cb.headers.get('location')).toBe('/acme/site/pull/7');
		const session = cb.headers.getSetCookie().find((c) => c.startsWith('upr_session='))!.split(';')[0];

		const api = await fetch(`${origin}/api/pulls/acme/site/7`, { headers: { cookie: session } });
		expect(api.status).toBe(200);
		expect(api.headers.get('cache-control')).toBe('private, no-store');
		const body = await api.json();
		expect(body.headFiles.length).toBeGreaterThan(0);
		expect(gh.requests.filter((r) => r.url.startsWith('/repos/')).every((r) => r.auth === 'Bearer ghu_good')).toBe(true);
	});

	it('reports a PR the user cannot see as not found', async () => {
		const session = `upr_session=${encodeURIComponent(seal({ token: 'ghu_other' }, 's'.repeat(40)))}`;
		const res = await fetch(`${origin}/api/pulls/acme/site/7`, { headers: { cookie: session } });
		expect(res.status).toBe(404);
	});

	it('refreshes an expired user token', async () => {
		const session = `upr_session=${encodeURIComponent(seal({ token: 'ghu_expired', expires: Date.now() - 1000, refresh: 'ghr_refresh' }, 's'.repeat(40)))}`;
		const res = await fetch(`${origin}/api/pulls/acme/site/7`, { headers: { cookie: session } });
		expect(res.status).toBe(200);
		expect(res.headers.get('set-cookie')).toContain('upr_session=');
	});

	it('serves the preview page and static assets, and refuses traversal and bad names', async () => {
		expect((await fetch(`${origin}/acme/site/pull/7`)).status).toBe(200);
		const asset = await fetch(`${origin}/assets/preview-AbCdEf12.js`);
		expect(asset.status).toBe(200);
		expect(asset.headers.get('cache-control')).toContain('immutable');
		expect((await fetch(`${origin}/assets/..%2f..%2fetc%2fpasswd`)).status).toBe(404);
		expect((await fetch(`${origin}/api/pulls/acme/..%2f..%2fuser/7`)).status).toBe(400);
		expect((await fetch(`${origin}/api/pulls/-acme/site/7`, { headers: { cookie: 'x=1' } })).status).toBe(400);
		const landing = await fetch(`${origin}/`);
		expect(await landing.text()).toContain('https://github.com/apps/umbraco-preview/installations/new');
	});
});
