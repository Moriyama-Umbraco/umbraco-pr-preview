import type { EntityDiff, ItemDiff } from '@az-umbraco-preview/core';
import { buildComparison } from '@az-umbraco-preview/compare-ui/comparison';
import type { ComparisonData } from '@az-umbraco-preview/compare-ui/model';
import type { PullRequestFiles } from './load-pull-request.js';

export function comparisonOf(pr: PullRequestFiles): ComparisonData {
	return buildComparison({
		title: pr.title,
		baseFiles: pr.baseFiles,
		headFiles: pr.headFiles,
		changedPaths: pr.changedPaths,
		versionHints: { projectFiles: pr.projectFiles },
	});
}

const SUMMARY_MAX = 60_000; // GitHub caps check run output.summary at 65535 characters.

function kindOf(e: EntityDiff): string {
	if (e.entityType === 'data-type') return 'Data type';
	const ct = (e.after ?? e.before)!;
	if (ct.kind === 'media') return 'Media type';
	if (ct.kind === 'member') return 'Member type';
	return ct.isElement ? 'Element type' : 'Document type';
}

const SIGN = { added: '+', removed: '−', changed: '~', unchanged: '' } as const;

function items(label: string, list: ItemDiff[]): string | null {
	const changed = list.filter((i) => i.status !== 'unchanged' || i.fields.length);
	if (!changed.length) return null;
	return `${label}: ${changed.map((i) => `${SIGN[i.status] || '~'}\`${i.alias}\``).join(', ')}`;
}

function details(e: EntityDiff): string {
	if (e.status === 'added' || e.status === 'removed') return '';
	const parts: (string | null)[] = [];
	if (e.fields.length) parts.push(`fields: ${e.fields.map((f) => `\`${f.field}\``).join(', ')}`);
	if (e.entityType === 'data-type') {
		if (e.config.length) parts.push(`config: ${e.config.map((f) => `\`${f.field}\``).join(', ')}`);
	} else {
		parts.push(items('properties', e.properties), items('tabs/groups', e.containers));
	}
	return parts.filter(Boolean).join('; ');
}

const escapeCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

/** Title and markdown summary for the check run. */
export function checkOutput(data: ComparisonData, previewUrl: string): { title: string; summary: string } {
	const { entities, deletions } = data.diff;
	const count = (s: EntityDiff['status']) => entities.filter((e) => e.status === s).length;
	const counts = (['added', 'changed', 'removed'] as const).map((s) => [s, count(s)] as const).filter(([, n]) => n);
	const renamed = entities.filter((e) => e.status === 'unchanged' && e.renamed).length;

	const title = entities.length
		? [...counts.map(([s, n]) => `${n} ${s}`), ...(renamed ? [`${renamed} renamed`] : [])].join(', ')
		: 'No previewable schema changes';

	const lines = [
		`**[Open the visual preview](${previewUrl})** to see each changed type in the Umbraco ${data.major ?? 17} backoffice editors, side by side with the target branch.`,
		'',
	];
	if (entities.length) {
		lines.push('| Type | Name | Change | Details |', '|---|---|---|---|');
		for (const e of entities) {
			const status = e.status === 'unchanged' && e.renamed ? 'renamed' : e.status;
			lines.push(`| ${kindOf(e)} | ${escapeCell(e.name)} | ${status} | ${escapeCell(details(e))} |`);
		}
	}
	if (data.unmatchedPaths.length) {
		lines.push('', `**Not previewed** (could not be parsed): ${data.unmatchedPaths.map((p) => `\`${p}\``).join(', ')}`);
	}
	if (deletions.length) lines.push('', `${deletions.length} uSync delete marker(s) added.`);

	let summary = lines.join('\n');
	if (summary.length > SUMMARY_MAX) summary = summary.slice(0, SUMMARY_MAX) + `\n\n… truncated. [Open the visual preview](${previewUrl}) for the full list.`;
	return { title, summary };
}
