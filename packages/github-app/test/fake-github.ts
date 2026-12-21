import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { FetchLike } from '../src/server/github.js';

export const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'fixtures');

type Tree = { path: string; type: 'blob' | 'tree'; sha: string }[];

/** A tiny in-memory Git object store and the slice of the GitHub REST API the app uses. */
export class FakeGitHub {
	blobs = new Map<string, string>();
	trees = new Map<string, Tree>();
	commits = new Map<string, string>(); // commit sha → root tree sha
	checkRuns: { id: number; body: any; updates: any[] }[] = [];
	requests: { method: string; url: string; auth: string | null }[] = [];
	prFiles: { filename: string; previous_filename?: string; status: string }[] = [];
	pr = { number: 7, title: 'Add quote block', base: 'main', head: 'feature/quote' };
	baseCommit = '';
	headCommit = '';
	/** Tokens the API accepts as a user. Requests with other non-installation tokens get 404, like GitHub. */
	userTokens = new Set(['ghu_good']);

	constructor(files: { base: Record<string, string>; head: Record<string, string> }) {
		this.baseCommit = this.#commit(files.base, 'base');
		this.headCommit = this.#commit(files.head, 'head');
		const paths = new Set([...Object.keys(files.base), ...Object.keys(files.head)]);
		for (const p of paths) {
			if (files.base[p] === files.head[p]) continue;
			this.prFiles.push({ filename: p, status: !(p in files.base) ? 'added' : !(p in files.head) ? 'removed' : 'modified' });
		}
	}

	#sha(s: string) {
		return createHash('sha1').update(s).digest('hex');
	}

	#commit(files: Record<string, string>, label: string): string {
		const build = (prefix: string): string => {
			const entries = new Map<string, { type: 'blob' | 'tree'; sha: string }>();
			for (const [path, content] of Object.entries(files)) {
				if (!path.startsWith(prefix)) continue;
				const rest = path.slice(prefix.length);
				const [first, ...more] = rest.split('/');
				if (more.length) {
					if (!entries.has(first)) entries.set(first, { type: 'tree', sha: build(prefix + first + '/') });
				} else {
					const sha = this.#sha('blob:' + content);
					this.blobs.set(sha, content);
					entries.set(first, { type: 'blob', sha });
				}
			}
			const tree: Tree = [...entries].map(([path, e]) => ({ path, ...e }));
			const sha = this.#sha('tree:' + JSON.stringify(tree));
			this.trees.set(sha, tree);
			return sha;
		};
		const root = build('');
		const commit = this.#sha('commit:' + label + root);
		this.commits.set(commit, root);
		return commit;
	}

	#recursive(sha: string, prefix = ''): Tree {
		return this.trees.get(sha)!.flatMap((e) =>
			e.type === 'tree' ? [{ ...e, path: prefix + e.path }, ...this.#recursive(e.sha, `${prefix}${e.path}/`)] : [{ ...e, path: prefix + e.path }],
		);
	}

	fetch: FetchLike = async (input, init) => {
		const url = new URL(input);
		const method = init?.method ?? 'GET';
		const headers = new Headers(init?.headers);
		const auth = headers.get('authorization');
		this.requests.push({ method, url: url.pathname + url.search, auth });
		const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
		const notFound = () => ok({ message: 'Not Found' }, 404);
		const p = url.pathname;

		if (url.host === 'github.com' && p === '/login/oauth/access_token') {
			const form = new URLSearchParams(String(init?.body));
			if (form.get('code') === 'good-code' || form.get('refresh_token') === 'ghr_refresh')
				return ok({ access_token: 'ghu_good', expires_in: 28800, refresh_token: 'ghr_refresh', refresh_token_expires_in: 15897600 });
			return ok({ error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' });
		}

		let m: RegExpExecArray | null;
		if ((m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p)) && method === 'POST') {
			if (!auth?.startsWith('Bearer ey')) return ok({ message: 'Bad JWT' }, 401);
			return ok({ token: `ghs_install_${m[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
		}

		const token = auth?.replace(/^Bearer /, '') ?? '';
		if (!token.startsWith('ghs_install_') && !this.userTokens.has(token)) return notFound();

		const base = '/repos/acme/site';
		if (!p.startsWith(base)) return notFound();
		const rest = p.slice(base.length);

		if (rest === `/pulls/${this.pr.number}`)
			return ok({
				number: this.pr.number,
				title: this.pr.title,
				html_url: `https://github.com/acme/site/pull/${this.pr.number}`,
				base: { sha: this.baseCommit, ref: this.pr.base },
				head: { sha: this.headCommit, ref: this.pr.head },
			});
		if (rest === `/pulls/${this.pr.number}/files`) {
			const page = Number(url.searchParams.get('page') ?? 1);
			return ok(this.prFiles.slice((page - 1) * 100, page * 100));
		}
		if (rest.startsWith('/compare/')) return ok({ merge_base_commit: { sha: this.baseCommit } });
		if ((m = /^\/git\/commits\/(\w+)$/.exec(rest))) {
			const tree = this.commits.get(m[1]);
			return tree ? ok({ sha: m[1], tree: { sha: tree } }) : notFound();
		}
		if ((m = /^\/git\/trees\/(\w+)$/.exec(rest))) {
			if (!this.trees.has(m[1])) return notFound();
			const recursive = url.searchParams.get('recursive') === '1';
			return ok({ sha: m[1], tree: recursive ? this.#recursive(m[1]) : this.trees.get(m[1]), truncated: false });
		}
		if ((m = /^\/git\/blobs\/(\w+)$/.exec(rest))) {
			const content = this.blobs.get(m[1]);
			return content === undefined ? notFound() : ok({ sha: m[1], encoding: 'base64', content: Buffer.from(content).toString('base64') });
		}
		if (rest === '/check-runs' && method === 'POST') {
			const run = { id: this.checkRuns.length + 1, body: JSON.parse(String(init?.body)), updates: [] as any[] };
			this.checkRuns.push(run);
			return ok({ id: run.id }, 201);
		}
		if ((m = /^\/check-runs\/(\d+)$/.exec(rest)) && method === 'PATCH') {
			const run = this.checkRuns.find((r) => r.id === Number(m![1]));
			if (!run) return notFound();
			run.updates.push(JSON.parse(String(init?.body)));
			return ok({ id: run.id });
		}
		if ((m = /^\/commits\/(\w+)\/pulls$/.exec(rest))) return ok([{ number: this.pr.number, state: 'open' }]);
		return notFound();
	};
}

/** Reads `fixtures/<set>/<side>` as repository paths under `src/Web/`, plus a project file pinning Umbraco 17. */
export function fixtureRepo(set: 'usync' | 'deploy', side: 'base' | 'head', fixtures = FIXTURES): Record<string, string> {
	const root = join(fixtures, set, side);
	const out: Record<string, string> = {
		'README.md': '# site',
		'src/Web/Web.csproj': '<Project><ItemGroup><PackageReference Include="Umbraco.Cms" Version="17.1.0" /></ItemGroup></Project>',
	};
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const full = join(dir, name);
			if (statSync(full).isDirectory()) walk(full);
			else out['src/Web/' + relative(root, full).replace(/\\/g, '/')] = readFileSync(full, 'utf8');
		}
	};
	walk(root);
	return out;
}
