#!/usr/bin/env node
// One-time setup: register the platform's GitHub App from a manifest, then store its credentials.
//
//   node scripts/github-app-setup.mjs --base https://your-aidlc-host            # → writes to OCI Vault
//   node scripts/github-app-setup.mjs --base https://your-aidlc-host --org acme # App owned by an org
//   node scripts/github-app-setup.mjs --base http://localhost:8787 --out .env.github   # → a local env file
//
// What happens: your browser opens GitHub with every setting pre-filled (permissions, callback, webhook).
// You click "Create GitHub App" once. GitHub hands this script the App's id, private key, client secret and
// webhook secret, and the script stores them — nothing is printed. Zero dependencies.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = (arg('base') || '').replace(/\/+$/, '');
if (!/^https?:\/\//.test(BASE)) { console.error('usage: github-app-setup.mjs --base https://your-aidlc-host [--org ORG] [--name "App name"] [--out FILE]'); process.exit(2); }
const ORG = arg('org');
const OUT = arg('out');
const NAME = arg('name') || `Sliploop Agent ${crypto.randomBytes(2).toString('hex')}`;   // App names are globally unique
const GH = (process.env.GITHUB_WEB_URL || 'https://github.com').replace(/\/+$/, '');
const API = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
const PORT = Number(arg('port', '8976'));
const state = crypto.randomBytes(16).toString('hex');
const here = path.dirname(fileURLToPath(import.meta.url));

const manifest = {
    name: NAME,
    url: BASE,
    description: 'Turns a plain-English request into a reviewed pull request, held at a human gate.',
    public: true,                                                  // other accounts/orgs can install it
    redirect_url: `http://localhost:${PORT}/created`,              // back to THIS script, once
    callback_urls: [`${BASE}/auth/github/callback`],               // sign-in + post-install both land here
    request_oauth_on_install: true,                                // proves WHO installed it (see app.ts)
    hook_attributes: { url: `${BASE}/webhooks/github`, active: !/localhost|127\.0\.0\.1/.test(BASE) },
    // CI fixes + label intake; merges/closes/reviews/comments on Sliploop's pull requests keep the work item in step;
    // deployment, deployment_status, workflow_run and check_run let a release (deploy → verify → rollback) follow its deploy.
    default_events: ['workflow_run', 'check_run', 'deployment', 'deployment_status', 'issues', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'issue_comment'],
    // Keep in step with APP_PERMISSIONS in src/onboarding/github.ts.
    // actions (write): start the repository's own deploy workflow (workflow_dispatch) and re-run it at the last good commit
    // to roll back; deployments (write): read and record deployments; checks + statuses (read): CI and platform status on
    // the merge commit. Sliploop never holds cloud credentials — the deploy runs in the customer's own pipeline.
    default_permissions: { contents: 'write', pull_requests: 'write', metadata: 'read', email_addresses: 'read', actions: 'write', deployments: 'write', checks: 'read', statuses: 'read', issues: 'read', administration: 'write', members: 'read' },   // members (organisation, read): confirm the connecting person may create repositories there
      // issues: label-to-run intake; administration: create a repository for a new product
};

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const page = (title, body) => `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title><body style="font-family:system-ui;background:#0b0f16;color:#e8edf4;display:grid;place-items:center;height:100vh;margin:0"><div style="max-width:520px;padding:24px;text-align:center">${body}</div></body>`;

function store(secrets) {
    if (OUT) {
        const lines = Object.entries(secrets).map(([k, v]) => `${k}=${k === 'AIDLC_GITHUB_APP_KEY' ? Buffer.from(v).toString('base64') : v}`);
        fs.writeFileSync(OUT, lines.join('\n') + '\n', { mode: 0o600 });
        return `Saved to ${OUT} (readable only by you). Load it with:  npx tsx --env-file=${OUT} src/http/server.ts`;
    }
    for (const [k, v] of Object.entries(secrets)) {
        const value = k === 'AIDLC_GITHUB_APP_KEY' ? Buffer.from(v).toString('base64') : v;   // single-line for env
        const r = spawnSync(path.join(here, 'vault-put.sh'), [k], { input: value, stdio: ['pipe', 'inherit', 'inherit'] });
        if (r.status !== 0) throw new Error(`could not store ${k} in the vault (is the oci CLI configured?)`);
    }
    return 'Stored in the vault. To switch it on (the app picks it up within a couple of minutes, no restart):\n'
        + '  gh variable set AIDLC_ENABLE_GITHUB_APP --body true\n'
        + '  gh workflow run deploy.yml --ref main';
}

const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, `http://localhost:${PORT}`);
    const html = (code, h) => { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(h); };
    if (u.pathname === '/') {
        const target = `${GH}${ORG ? `/organizations/${encodeURIComponent(ORG)}` : ''}/settings/apps/new?state=${state}`;
        return html(200, page('Create the GitHub App', `<h2>Create “${esc(NAME)}”</h2><p style="color:#9aa6b6">GitHub will show the app with everything pre-filled. Click <b>Create GitHub App</b> there.</p>`
            + `<form id="f" method="post" action="${esc(target)}"><input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest))}"><button style="font:inherit;font-weight:700;padding:10px 18px;border-radius:9px;border:0;background:#7CF29B;color:#06321d;cursor:pointer">Continue to GitHub →</button></form><script>document.getElementById('f').submit()</script>`));
    }
    if (u.pathname === '/created') {
        try {
            if (u.searchParams.get('state') !== state) throw new Error('state mismatch — start again');
            const code = u.searchParams.get('code');
            if (!code) throw new Error('GitHub did not return a code');
            const r = await fetch(`${API}/app-manifests/${encodeURIComponent(code)}/conversions`, { method: 'POST', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'aidlc-setup' } });
            const app = await r.json();
            if (!r.ok || !app.pem) throw new Error(`GitHub refused the manifest (${r.status}) ${app.message || ''}`);
            const next = store({
                AIDLC_GITHUB_APP_ID: String(app.id), AIDLC_GITHUB_APP_SLUG: app.slug, AIDLC_GITHUB_APP_KEY: app.pem,
                AIDLC_GITHUB_CLIENT_ID: app.client_id, AIDLC_GITHUB_CLIENT_SECRET: app.client_secret, AIDLC_GITHUB_WEBHOOK_SECRET: app.webhook_secret,
            });
            html(200, page('Done', `<h2>✓ ${esc(app.name)} created</h2><p style="color:#9aa6b6">Its credentials are stored. You can close this tab and return to the terminal.</p>`));
            console.log(`\n✓ GitHub App created: ${app.html_url}\n${next}\n`);
            setTimeout(() => process.exit(0), 300);
        } catch (e) {
            html(500, page('Failed', `<h2>Could not finish</h2><p style="color:#ff8a8a">${esc(e.message)}</p>`));
            console.error(`\n✗ ${e.message}`); setTimeout(() => process.exit(1), 300);
        }
        return;
    }
    html(404, page('Not found', 'Not found'));
});
server.listen(PORT, '127.0.0.1', () => {
    const url = `http://localhost:${PORT}/`;
    console.log(`Registering GitHub App “${NAME}” for ${BASE}${ORG ? ` (owned by ${ORG})` : ''}\nOpen ${url} if your browser does not open on its own.`);
    if (!process.env.AIDLC_SETUP_NO_BROWSER) spawn(process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open', process.platform === 'win32' ? ['/c', 'start', url] : [url], { stdio: 'ignore', detached: true }).on('error', () => undefined);
});
