import { createHmac, timingSafeEqual } from 'node:crypto';
import { classifyPath } from '@az-umbraco-preview/core';
import type { AppAuth, GitHubClient } from './github.js';
import { changedPaths, loadPullRequest } from './load-pull-request.js';
import { checkOutput, comparisonOf } from './summary.js';

/** Checks `X-Hub-Signature-256` against the raw request body. */
export function verifySignature(secret: string, body: Buffer, header: string | undefined): boolean {
	if (!header?.startsWith('sha256=')) return false;
	const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(body).digest('hex'));
	const actual = Buffer.from(header);
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export interface WebhookDeps {
	auth: Pick<AppAuth, 'installationClient'>;
	appId: string;
	publicUrl: string;
	checkName: string;
	log?: (message: string) => void;
}

interface Repo {
	name: string;
	owner: { login: string };
}

const PR_ACTIONS = new Set(['opened', 'synchronize', 'reopened', 'ready_for_review']);

export function previewUrl(publicUrl: string, owner: string, repo: string, number: number): string {
	return `${publicUrl.replace(/\/$/, '')}/${owner}/${repo}/pull/${number}`;
}

/**
 * Handles one webhook delivery. Returns the work as a promise so tests can await it; the server answers GitHub
 * first and lets it run (GitHub expects a response within 10 seconds).
 */
export async function handleWebhook(event: string, payload: any, deps: WebhookDeps): Promise<void> {
	const installationId: number | undefined = payload.installation?.id;
	if (!installationId) return;
	const repo: Repo | undefined = payload.repository;
	if (!repo) return;

	if (event === 'pull_request' && PR_ACTIONS.has(payload.action)) {
		await runCheck(deps, installationId, repo, payload.pull_request.number, payload.pull_request.head.sha);
		return;
	}

	// "Re-run" on our check run, or on the whole suite.
	const rerun =
		event === 'check_run' && payload.action === 'rerequested' && String(payload.check_run?.app?.id) === deps.appId
			? payload.check_run
			: event === 'check_suite' && payload.action === 'rerequested'
				? payload.check_suite
				: null;
	if (!rerun) return;
	const gh = await deps.auth.installationClient(installationId);
	let numbers: number[] = (rerun.pull_requests ?? []).map((p: { number: number }) => p.number);
	if (!numbers.length) {
		// `pull_requests` is empty for PRs from forks; look them up by commit instead.
		const prs = await gh.request<{ number: number; state: string }[]>(
			`/repos/${repo.owner.login}/${repo.name}/commits/${rerun.head_sha}/pulls`,
		);
		numbers = prs.filter((p) => p.state === 'open').map((p) => p.number);
	}
	for (const n of numbers) await runCheck(deps, installationId, repo, n, rerun.head_sha, gh);
}

async function runCheck(deps: WebhookDeps, installationId: number, repo: Repo, number: number, headSha: string, client?: GitHubClient) {
	const gh = client ?? (await deps.auth.installationClient(installationId));
	const owner = repo.owner.login;
	const name = repo.name;
	const log = deps.log ?? (() => {});

	const paths = await changedPaths(gh, owner, name, number);
	if (!paths.some((p) => classifyPath(p))) {
		log(`${owner}/${name}#${number}: no uSync or Deploy schema changes`);
		return;
	}

	const url = previewUrl(deps.publicUrl, owner, name, number);
	const check = await gh.request<{ id: number }>(`/repos/${owner}/${name}/check-runs`, {
		method: 'POST',
		body: {
			name: deps.checkName,
			head_sha: headSha,
			status: 'in_progress',
			details_url: url,
			external_id: String(number),
			output: { title: 'Building preview…', summary: `[Open the visual preview](${url})` },
		},
	});

	let output: { title: string; summary: string };
	try {
		const pr = await loadPullRequest(gh, owner, name, number, { paths });
		output = checkOutput(comparisonOf(pr), url);
	} catch (e) {
		log(`${owner}/${name}#${number}: ${(e as Error).message}`);
		output = {
			title: 'Could not build the schema summary',
			summary: `The summary failed: ${(e as Error).message}\n\nThe [visual preview](${url}) may still work.`,
		};
	}

	await gh.request(`/repos/${owner}/${name}/check-runs/${check.id}`, {
		method: 'PATCH',
		body: {
			status: 'completed',
			// Informational: the preview never blocks a merge.
			conclusion: 'neutral',
			completed_at: new Date().toISOString(),
			details_url: url,
			output,
		},
	});
	log(`${owner}/${name}#${number}: check run ${check.id} – ${output.title}`);
}
