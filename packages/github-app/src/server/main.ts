import { createServer } from 'node:http';
import { join } from 'node:path';
import { createHandler } from './app.js';
import { loadConfig } from './config.js';

// Bundled to dist/server/main.js; the web client and renderers are built to dist/web.
const config = loadConfig(process.env, { staticDir: join(import.meta.dirname, '..', 'web') });
createServer(createHandler(config)).listen(config.port, () => {
	console.log(`Umbraco PR Preview listening on :${config.port} (public URL ${config.publicUrl})`);
});
