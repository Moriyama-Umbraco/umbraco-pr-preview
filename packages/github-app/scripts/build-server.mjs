// Bundles the Node server (and the pure-TS core it uses) into one ESM file per entry.
// `--fixtures` also bundles the local fixtures harness (scripts/serve-fixtures.ts → dist/server/fixtures.js).
import { build } from 'esbuild';
import { resolve } from 'node:path';

const here = import.meta.dirname;
const entryPoints = { main: resolve(here, '../src/server/main.ts') };
if (process.argv.includes('--fixtures')) entryPoints.fixtures = resolve(here, 'serve-fixtures.ts');
await build({
	entryPoints,
	outdir: resolve(here, '../dist/server'),
	bundle: true,
	platform: 'node',
	format: 'esm',
	target: 'node22',
	sourcemap: true,
	logLevel: 'info',
});
