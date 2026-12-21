import { readFileSync } from 'node:fs';

export interface Config {
	port: number;
	/** Where this server is reachable, e.g. https://umbraco-preview.example.com. Used for links and the OAuth callback. */
	publicUrl: string;
	appId: string;
	/** Used for the "Install" link on the landing page. */
	appSlug?: string;
	privateKey: string;
	webhookSecret: string;
	clientId: string;
	clientSecret: string;
	sessionSecret: string;
	/** https://github.com, or a GitHub Enterprise Server host. */
	webUrl: string;
	/** https://api.github.com, or https://<ghes-host>/api/v3. */
	apiUrl: string;
	checkName: string;
	/** Built web client and renderers. */
	staticDir: string;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
	const v = env[name];
	if (!v) throw new Error(`Missing environment variable ${name}`);
	return v;
}

export function loadConfig(env: NodeJS.ProcessEnv, defaults: { staticDir: string }): Config {
	const privateKey = env.GITHUB_APP_PRIVATE_KEY_PATH
		? readFileSync(env.GITHUB_APP_PRIVATE_KEY_PATH, 'utf8')
		: required(env, 'GITHUB_APP_PRIVATE_KEY').replace(/\\n/g, '\n');
	const sessionSecret = required(env, 'SESSION_SECRET');
	if (sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
	return {
		port: Number(env.PORT ?? 3000),
		publicUrl: required(env, 'PUBLIC_URL').replace(/\/$/, ''),
		appId: required(env, 'GITHUB_APP_ID'),
		appSlug: env.GITHUB_APP_SLUG,
		privateKey,
		webhookSecret: required(env, 'GITHUB_WEBHOOK_SECRET'),
		clientId: required(env, 'GITHUB_CLIENT_ID'),
		clientSecret: required(env, 'GITHUB_CLIENT_SECRET'),
		sessionSecret,
		webUrl: (env.GITHUB_URL ?? 'https://github.com').replace(/\/$/, ''),
		apiUrl: (env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, ''),
		checkName: env.CHECK_NAME ?? 'Umbraco preview',
		staticDir: env.STATIC_DIR ?? defaults.staticDir,
	};
}
