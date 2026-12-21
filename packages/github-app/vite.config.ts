import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// Web client only. The server is bundled separately by scripts/build-server.mjs.
export default defineConfig({
	base: '/',
	server: {
		port: 5190,
		fs: { allow: [resolve(import.meta.dirname, '../..')] },
		// `npm run dev`: API, auth and webhook from the Node server on :3000.
		proxy: { '/api': 'http://localhost:3000', '/auth': 'http://localhost:3000' },
	},
	build: {
		outDir: 'dist/web',
		emptyOutDir: true,
		target: 'es2022',
		rollupOptions: { input: { preview: resolve(import.meta.dirname, 'preview.html') } },
	},
	esbuild: { tsconfigRaw: { compilerOptions: { experimentalDecorators: true, useDefineForClassFields: false } } },
});
