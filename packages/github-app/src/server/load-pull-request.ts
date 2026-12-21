import { classifyPath, schemaRootOf, type SchemaFile } from '@az-umbraco-preview/core';
import { mapLimit, type GitHubClient } from './github.js';

/** Everything the preview page and the check run summary need. Plain JSON, so the API can return it as is. */
export interface PullRequestFiles {
	owner: string;
	repo: string;
	number: number;
	title: string;
	htmlUrl: string;
	baseRef: string;
	headRef: string;
	/** Merge base of the PR, i.e. what the target branch looked like when the PR branched (same as Azure DevOps). */
	baseSha: string;
	headSha: string;
	baseFiles: SchemaFile[];
	headFiles: SchemaFile[];
	/** Changed schema file paths (renames include the old path). */
	changedPaths: string[];
	/** `Directory.Packages.props` / `*.csproj` contents above the schema roots, for Umbraco version detection. */
	projectFiles: string[];
}

interface TreeEntry {
	path: string;
	type: 'blob' | 'tree' | 'commit';
	sha: string;
}

const MAX_FILE_PAGES = 30; // GitHub lists at most 3000 files per PR.
const CONCURRENCY = 8;
const PROJECT_FILE = /(^|\/)(Directory\.Packages\.props|[^/]+\.csproj)$/i;

/**
 * Blob contents by SHA. Blobs are content-addressed, and a SHA only reaches this cache through a tree listing the
 * caller was allowed to read, so sharing it across requests and users exposes nothing.
 */
const blobCache = new Map<string, string>();
const BLOB_CACHE_MAX = 20_000;

/** Changed paths of a PR, with the old path of each rename so the base side of the file is loaded too. */
export async function changedPaths(gh: GitHubClient, owner: string, repo: string, number: number): Promise<string[]> {
	const out: string[] = [];
	for (let page = 1; page <= MAX_FILE_PAGES; page++) {
		const files = await gh.request<{ filename: string; previous_filename?: string }[]>(
			`/repos/${owner}/${repo}/pulls/${number}/files?per_page=100&page=${page}`,
		);
		for (const f of files) {
			out.push(f.filename);
			if (f.previous_filename) out.push(f.previous_filename);
		}
		if (files.length < 100) break;
	}
	return [...new Set(out)];
}

export async function loadPullRequest(
	gh: GitHubClient,
	owner: string,
	repo: string,
	number: number,
	known?: { paths?: string[] },
): Promise<PullRequestFiles> {
	const pr = await gh.request<{
		title: string;
		html_url: string;
		base: { sha: string; ref: string };
		head: { sha: string; ref: string };
	}>(`/repos/${owner}/${repo}/pulls/${number}`);

	const paths = known?.paths ?? (await changedPaths(gh, owner, repo, number));
	const schemaPaths = paths.filter((p) => classifyPath(p));
	const roots = [...new Set(schemaPaths.map(schemaRootOf).filter((r): r is string => !!r))];

	const result: PullRequestFiles = {
		owner,
		repo,
		number,
		title: pr.title,
		htmlUrl: pr.html_url,
		baseRef: pr.base.ref,
		headRef: pr.head.ref,
		baseSha: pr.base.sha,
		headSha: pr.head.sha,
		baseFiles: [],
		headFiles: [],
		changedPaths: schemaPaths,
		projectFiles: [],
	};
	if (!roots.length) return result;

	// Compare against the merge base so commits merged into the target branch after branching don't show up.
	// The PR head lives in the base repository (refs/pull/N/head), so this works for forks too.
	const compare = await gh.request<{ merge_base_commit: { sha: string } }>(
		`/repos/${owner}/${repo}/compare/${pr.base.sha}...${pr.head.sha}?per_page=1`,
	);
	result.baseSha = compare.merge_base_commit.sha;

	const trees = new TreeReader(gh, owner, repo);
	const [base, head] = await Promise.all([
		filesAt(trees, result.baseSha, roots),
		filesAt(trees, result.headSha, roots),
	]);
	result.baseFiles = base.files;
	result.headFiles = head.files;
	result.projectFiles = await projectFiles(trees, head.projectCandidates);
	return result;
}

class TreeReader {
	#trees = new Map<string, Promise<{ tree: TreeEntry[]; truncated: boolean }>>();

	constructor(
		private readonly gh: GitHubClient,
		private readonly owner: string,
		private readonly repo: string,
	) {}

	tree(sha: string, recursive = false) {
		const key = `${sha}:${recursive}`;
		let p = this.#trees.get(key);
		if (!p) {
			p = this.gh.request(`/repos/${this.owner}/${this.repo}/git/trees/${sha}${recursive ? '?recursive=1' : ''}`);
			this.#trees.set(key, p);
		}
		return p;
	}

	async rootTree(commitSha: string): Promise<string> {
		const commit = await this.gh.request<{ tree: { sha: string } }>(`/repos/${this.owner}/${this.repo}/git/commits/${commitSha}`);
		return commit.tree.sha;
	}

	async blob(sha: string): Promise<string> {
		const hit = blobCache.get(sha);
		if (hit !== undefined) return hit;
		const blob = await this.gh.request<{ content: string; encoding: string }>(`/repos/${this.owner}/${this.repo}/git/blobs/${sha}`);
		const text = blob.encoding === 'base64' ? Buffer.from(blob.content, 'base64').toString('utf8') : blob.content;
		if (blobCache.size >= BLOB_CACHE_MAX) blobCache.delete(blobCache.keys().next().value!);
		blobCache.set(sha, text);
		return text;
	}

	/** All blobs below a tree, as paths relative to it. Falls back to walking level by level if GitHub truncates. */
	async blobsBelow(sha: string, prefix = ''): Promise<TreeEntry[]> {
		const { tree, truncated } = await this.tree(sha, true);
		if (!truncated) return tree.filter((e) => e.type === 'blob').map((e) => ({ ...e, path: prefix + e.path }));
		const out: TreeEntry[] = [];
		for (const e of (await this.tree(sha)).tree) {
			if (e.type === 'blob') out.push({ ...e, path: prefix + e.path });
			else if (e.type === 'tree') out.push(...(await this.blobsBelow(e.sha, `${prefix}${e.path}/`)));
		}
		return out;
	}
}

/** Every schema file under each root at `commit`, plus project files found in the folders above the roots. */
async function filesAt(trees: TreeReader, commit: string, roots: string[]) {
	const rootTree = await trees.rootTree(commit);
	const wanted: TreeEntry[] = [];
	const projectCandidates: { path: string; sha: string; depth: number }[] = [];

	for (const root of roots) {
		const segments = root.split('/').filter(Boolean);
		let sha: string | undefined = rootTree;
		let dir = '';
		for (let depth = 0; depth <= segments.length && sha; depth++) {
			if (depth === segments.length) {
				const blobs = await trees.blobsBelow(sha, dir);
				wanted.push(...blobs.filter((b) => classifyPath(b.path)));
				break;
			}
			const level: TreeEntry[] = (await trees.tree(sha)).tree;
			for (const e of level) {
				if (e.type === 'blob' && PROJECT_FILE.test(e.path)) projectCandidates.push({ path: dir + e.path, sha: e.sha, depth });
			}
			const next = level.find((e) => e.type === 'tree' && e.path === segments[depth]);
			sha = next?.sha; // Missing: the schema folder doesn't exist on this side (e.g. added in this PR).
			dir += segments[depth] + '/';
		}
	}

	const unique = [...new Map(wanted.map((e) => [e.path, e])).values()];
	const files: SchemaFile[] = await mapLimit(unique, CONCURRENCY, async (e) => ({ path: e.path, content: await trees.blob(e.sha) }));
	return { files, projectCandidates };
}

/** Project files nearest the schema first; stops once one references Umbraco.Cms. */
async function projectFiles(trees: TreeReader, candidates: { path: string; sha: string; depth: number }[]): Promise<string[]> {
	const ordered = [...new Map(candidates.map((c) => [c.path, c])).values()].sort((a, b) => b.depth - a.depth);
	const out: string[] = [];
	for (const c of ordered) {
		out.push(await trees.blob(c.sha));
		if (/Include="Umbraco\.Cms"/i.test(out.at(-1)!)) break;
	}
	return out;
}
