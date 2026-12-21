# Umbraco PR Preview: GitHub App

The GitHub version of the Azure DevOps **Umbraco** PR tab. It uses the same parsers, diff, compare view and renderers.

GitHub has no custom pull request tabs, so the app works in two parts:

1. **A check run on every PR that changes schema files.** When a pull request touching `uSync/v*/…` or `umbraco/Deploy/Revision/*.uda` is opened or updated, the app adds an **Umbraco preview** check. Its summary lists each added, changed, removed and renamed type with the properties, tabs and config that changed. The check's conclusion is always *neutral*, so it never blocks a merge.
2. **A preview page behind the check's *Details* link**, at `https://<your host>/<owner>/<repo>/pull/<number>`. It shows the same side-by-side view as the Azure DevOps tab: the target branch (merge base) on the left and the PR head on the right, rendered by the Umbraco 17 or 18 backoffice editors, with a raw diff toggle.

![The preview page for a pull request, served from the fixtures](../../docs/github-app-preview.png)

```
GitHub ──webhook──▶ POST /api/webhook ── installation token ──▶ list PR files, load schema, POST/PATCH check run
Browser ─────────▶ /<owner>/<repo>/pull/<n>  (preview.html + compare-ui + renderer iframes)
                   GET /api/pulls/<owner>/<repo>/<n> ── user's token ──▶ schema files at merge base and head (JSON)
```

## Access

The preview page asks people to sign in with GitHub, using the App's user authorization (OAuth). It then reads the repository with **that person's** token. GitHub only returns what both the person and the App installation can read. Someone without access to the repository sees "not found", even if they have the link. The installation token is only used for webhooks and check runs.

The session is an AES-256-GCM encrypted, `HttpOnly`, `SameSite=Lax` cookie holding the user token and refresh token. Nothing is stored on the server. Blob contents are cached in memory by SHA. A SHA is only reached through a tree listing fetched with the caller's own token.

## Permissions

| Permission | Access | Why |
|---|---|---|
| Checks | Read & write | Create and update the **Umbraco preview** check run |
| Contents | Read | Read trees and blobs at the merge base and PR head |
| Pull requests | Read | PR details and changed files |
| Metadata | Read | Required by GitHub |

Webhook events: **Pull request**, **Check run** and **Check suite** (for *Re-run*).

## Setting up

### 1. Register the GitHub App

On GitHub: **Settings → Developer settings → GitHub Apps → New GitHub App** (or the same under an organization's settings). Where `https://preview.example.com` is where you will host the server:

- **Homepage URL**: `https://preview.example.com`
- **Callback URL**: `https://preview.example.com/auth/callback`
- Leave **Expire user authorization tokens** on (the server refreshes them)
- **Webhook URL**: `https://preview.example.com/api/webhook`, and a **Webhook secret** (`openssl rand -hex 32`)
- The **permissions** and **events** in the tables above
- **Where can this GitHub App be installed?** *Only on this account* is enough for one organization

[`app-manifest.json`](app-manifest.json) has the same settings, for the [manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest).

After creating it, note the **App ID** and **Client ID**, generate a **client secret**, and generate and download a **private key**.

### 2. Configure and run the server

Copy [`.env.example`](.env.example) to `.env` and fill it in:

| Variable | |
|---|---|
| `PUBLIC_URL` | Where the server is reachable, used for check run links and the OAuth callback |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG` | From the App's settings page. The slug is only used for the landing page's install link |
| `GITHUB_APP_PRIVATE_KEY_PATH` or `GITHUB_APP_PRIVATE_KEY` | The downloaded `.pem`, or its contents |
| `GITHUB_WEBHOOK_SECRET` | The webhook secret you chose |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | For signing in on the preview page |
| `SESSION_SECRET` | At least 32 random characters. It encrypts session cookies |
| `GITHUB_URL`, `GITHUB_API_URL` | GitHub Enterprise Server only |
| `CHECK_NAME` | Optional, defaults to `Umbraco preview` |

Then either build and run it directly (Node 22+):

```sh
npm install                                    # from the repository root
npm run build:renderers                        # both renderers
npm run build -w packages/github-app           # web client + renderers → dist/web, server → dist/server
cd packages/github-app && node --env-file=.env dist/server/main.js
```

or with Docker, from the repository root:

```sh
docker build -f packages/github-app/Dockerfile -t umbraco-pr-preview .
docker run -p 3000:3000 --env-file packages/github-app/.env -v $PWD/key.pem:/app/key.pem:ro \
  -e GITHUB_APP_PRIVATE_KEY_PATH=/app/key.pem umbraco-pr-preview
```

It's a single Node process with no database. Put it behind HTTPS (any reverse proxy, Azure App Service, Fly.io, Cloud Run and so on). `GET /healthz` returns `ok`.

### 3. Install it

Install the App on the repositories that hold your Umbraco site (`https://github.com/apps/<slug>/installations/new`). Open or push to a PR that changes schema files, and the **Umbraco preview** check appears. Select **Details** to open the preview.

## Developing

```sh
npm test -w packages/github-app                # webhook, OAuth, loader and server tests against a fake GitHub API
npm run typecheck -w packages/github-app
```

To try the preview page without registering an App, build everything, then serve the fixtures through the real server and a fake GitHub API (sign-in is skipped):

```sh
npm run build:renderers && npm run build -w packages/github-app
npm run serve:fixtures -w packages/github-app  # http://localhost:3000/acme/site/pull/7
SET=deploy npm run serve:fixtures -w packages/github-app
```

| Path | What |
|---|---|
| `src/server/app.ts` | HTTP routes: webhook, OAuth, PR API, preview page, static files |
| `src/server/webhook.ts` | Signature check, `pull_request` / re-run handling, check runs |
| `src/server/load-pull-request.ts` | Changed files, merge base, schema folders and project files via the REST API |
| `src/server/summary.ts` | Check run title and markdown table |
| `src/server/session.ts` | Encrypted cookies, OAuth code exchange and token refresh |
| `src/web/preview.ts` | Preview page: fetches the PR's files and hands them to `upr-compare-app` from `packages/compare-ui` |

## Limits

- GitHub lists at most 3,000 changed files per PR. Schema files beyond that are not seen.
- A preview makes one REST request per schema file not yet cached, against the viewer's own rate limit (5,000 an hour). A first view of a large uSync folder can take a few seconds.
- The same [known limitations](../../README.md#known-limitations) as the Azure DevOps extension apply.
