import { buildComparison } from '@az-umbraco-preview/compare-ui';
import type { SchemaFile } from '@az-umbraco-preview/core';

/** Shape of GET /api/pulls/:owner/:repo/:number (PullRequestFiles in src/server). */
interface PullRequestFiles {
	owner: string;
	repo: string;
	number: number;
	title: string;
	htmlUrl: string;
	baseRef: string;
	headRef: string;
	baseFiles: SchemaFile[];
	headFiles: SchemaFile[];
	changedPaths: string[];
	projectFiles: string[];
}

const app = document.querySelector('upr-compare-app')!;
const heading = document.querySelector<HTMLElement>('#pr')!;
// Renderers are built next to this page, one per supported Umbraco major.
app.rendererUrls = {
	17: new URL('/renderer-v17/index.html', location.origin).href,
	18: new URL('/renderer-v18/index.html', location.origin).href,
};

async function load() {
	const m = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/.exec(location.pathname);
	if (!m) throw new Error('Open this page as /<owner>/<repo>/pull/<number>.');
	const [, owner, repo, number] = m;
	heading.textContent = `${owner}/${repo}#${number}`;
	app.status = 'Loading pull request…';

	const res = await fetch(`/api/pulls/${owner}/${repo}/${number}`, { credentials: 'same-origin' });
	const body = await res.json();
	if (res.status === 401 && body.login) {
		location.href = body.login;
		return;
	}
	if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);

	const pr = body as PullRequestFiles;
	document.title = `${pr.title} · ${owner}/${repo}#${number} · Umbraco preview`;
	const link = document.createElement('a');
	link.href = pr.htmlUrl;
	link.textContent = `${owner}/${repo}#${number}`;
	heading.replaceChildren(link, document.createTextNode(` ${pr.title} `), Object.assign(document.createElement('span'), {
		className: 'refs',
		textContent: `${pr.baseRef} ← ${pr.headRef}`,
	}));
	app.data = buildComparison({
		title: pr.title,
		baseFiles: pr.baseFiles,
		headFiles: pr.headFiles,
		changedPaths: pr.changedPaths,
		versionHints: { projectFiles: pr.projectFiles },
	});
}

load().catch((e: Error) => {
	console.error(e);
	app.error = `Could not load the Umbraco preview: ${e.message}`;
});
