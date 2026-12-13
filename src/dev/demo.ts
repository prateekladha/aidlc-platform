// Offline demo — the whole product on your laptop with NOTHING real behind it: an in-memory store, a
// scripted engine (no model, no git), and local stand-ins for GitHub and Google that "approve" instantly.
// For UI work and rehearsals:   npm run demo   →  http://localhost:8787
//
// Sign in with Google / GitHub, install the "GitHub App", pick a repository, run the pipeline — every
// screen and flow works, and no account, key, or network is needed.

import crypto from 'node:crypto';
import { InMemoryDataStore } from '../db/store';
import { createApp } from '../http/app';
import { ProcessSandboxProvider } from '../sandbox/process';
import { startFakeIdp } from '../test/fakes';

(async () => {
    const PORT = Number(process.env.PORT) || 8787;
    const idp = await startFakeIdp();
    idp.appCallback = `http://localhost:${PORT}/auth/github/callback`;
    idp.google = { email: 'demo@example.test', verified: true };
    idp.github = { login: 'demo', emails: [{ email: 'demo@example.test', primary: true, verified: true }], installations: [4242] };
    idp.app.installations = { 4242: { account: 'demo-org', repos: [{ full_name: 'demo-org/storefront', default_branch: 'main' }, { full_name: 'demo-org/payments-api', default_branch: 'main' }] } };
    const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const fake = `http://127.0.0.1:${idp.port}`;
    Object.assign(process.env, {
        APP_PUBLIC_BASE_URL: `http://localhost:${PORT}`,
        GOOGLE_OAUTH_CLIENT_ID: 'google-client', GOOGLE_OAUTH_CLIENT_SECRET: 'demo', GOOGLE_OAUTH_AUTH_URL: `${fake}/google/auth`, GOOGLE_OAUTH_TOKEN_URL: `${fake}/google/token`,
        AIDLC_GITHUB_CLIENT_ID: 'gh-client', AIDLC_GITHUB_CLIENT_SECRET: 'demo', AIDLC_GITHUB_APP_ID: '1', AIDLC_GITHUB_APP_SLUG: 'aidlc-demo',
        AIDLC_GITHUB_APP_KEY: Buffer.from(key).toString('base64'), AIDLC_GITHUB_WEBHOOK_SECRET: 'demo',
        GITHUB_WEB_URL: fake, GITHUB_API_URL: fake,
        AIDLC_FAKE_STEP_MS: process.env.AIDLC_FAKE_STEP_MS || '2500',
    });
    const app = createApp({ store: new InMemoryDataStore(), engine: 'fake', sandbox: (hub, cb) => new ProcessSandboxProvider({ hub, callbackBaseUrl: cb }) });
    app.server.listen(PORT, () => console.log(`AIDLC offline demo on http://localhost:${PORT}  — scripted engine, fake GitHub/Google, nothing persists`));
})();
