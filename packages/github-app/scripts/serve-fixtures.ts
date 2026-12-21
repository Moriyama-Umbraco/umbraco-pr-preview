/**
 * Local harness: the real server over a fake GitHub API built from fixtures/<set>/{base,head}, with sign-in
 * short-circuited. No GitHub App needed. Build first (`npm run build`), then `npm run serve:fixtures`, and open
 * http://localhost:3000/acme/site/pull/7 (uSync) or ?set=deploy via SET=deploy.
 */
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createHandler } from '../src/server/app.js';
import { cookie, safeReturnPath, seal } from '../src/server/session.js';
import { FakeGitHub, fixtureRepo } from '../test/fake-github.js';

const set = (process.env.SET ?? 'usync') as 'usync' | 'deploy';
const port = Number(process.env.PORT ?? 3000);
const sessionSecret = 'fixtures-only-session-secret-0123456789';
// Bundled to dist/server/fixtures.js, four levels below the repository root.
const fixtures = join(import.meta.dirname, '..', '..', '..', '..', 'fixtures');
const gh = new FakeGitHub({ base: fixtureRepo(set, 'base', fixtures), head: fixtureRepo(set, 'head', fixtures) });
const handler = createHandler(
	{
		port,
		publicUrl: `http://localhost:${port}`,
		appId: '1',
		privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
		webhookSecret: 'fixtures',
		clientId: 'fixtures',
		clientSecret: 'fixtures',
		sessionSecret,
		webUrl: 'https://github.com',
		apiUrl: 'https://api.github.com',
		checkName: 'Umbraco preview',
		staticDir: join(import.meta.dirname, '..', 'web'),
	},
	{ fetchImpl: gh.fetch },
);

createServer((req, res) => {
	const url = new URL(req.url ?? '/', 'http://localhost');
	if (url.pathname === '/auth/login') {
		res.setHeader('set-cookie', cookie('upr_session', seal({ token: 'ghu_good' }, sessionSecret), { maxAge: 3600, secure: false }));
		res.writeHead(302, { location: safeReturnPath(url.searchParams.get('return')) });
		return res.end();
	}
	return handler(req, res);
}).listen(port, () => console.log(`Fixtures (${set}): http://localhost:${port}/acme/site/pull/7`));
