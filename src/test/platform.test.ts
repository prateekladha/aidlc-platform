// Platform tests — the REAL HTTP routes on an ephemeral port, with local fakes standing in for the three
// outside systems: GitHub (web + API), Google's token endpoint, and the Kubernetes API. Nothing here needs
// a network, a model key, or a cluster. Runs execute through the real sandbox providers with the scripted
// ('fake') engine, so the runner / callback / isolation plumbing is exercised for real.

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { it } from './harness';
import { InMemoryDataStore } from '../db/store';
import { createApp, type App } from '../http/app';
import { signToken } from '../auth/auth';
import { newState } from '../auth/oauth';
import { redactSecrets } from '../runs/job';
import { RunnerHub } from '../sandbox/hub';
import { ProcessSandboxProvider, scrubbedEnv } from '../sandbox/process';
import { K8sJobSandboxProvider, FallbackSandboxProvider, SandboxStartError, k8sName } from '../sandbox/k8s';
import type { SandboxSpec } from '../sandbox/provider';
import { PLATFORM_DEFAULTS } from '../tenancy/config';
import { setting, clearSettingsCache } from '../config/secrets';
import { startFakeIdp, listen, readBody as body, type FakeIdp } from './fakes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | null | undefined | false>, ms = 15_000, label = 'condition'): Promise<T> {
    const end = Date.now() + ms;
    for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${label}`); await sleep(100); }
}

// ── the app under test ──────────────────────────────────────────────────────────────────────────────────
interface Harness { app: App; base: string; store: InMemoryDataStore; idp: FakeIdp }
let shared: Promise<Harness> | null = null;
function harness(): Promise<Harness> {
    shared ??= (async () => {
        const idp = await startFakeIdp();
        const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
        Object.assign(process.env, {
            MASTER_KEK: crypto.randomBytes(32).toString('base64'),
            GOOGLE_OAUTH_CLIENT_ID: 'google-client', GOOGLE_OAUTH_CLIENT_SECRET: 'google-secret',
            GOOGLE_OAUTH_AUTH_URL: `http://127.0.0.1:${idp.port}/google/auth`, GOOGLE_OAUTH_TOKEN_URL: `http://127.0.0.1:${idp.port}/google/token`,
            AIDLC_GITHUB_CLIENT_ID: 'gh-client', AIDLC_GITHUB_CLIENT_SECRET: 'gh-secret',
            AIDLC_GITHUB_APP_ID: '12345', AIDLC_GITHUB_APP_SLUG: 'aidlc-test', AIDLC_GITHUB_APP_KEY: Buffer.from(key).toString('base64'),
            AIDLC_GITHUB_WEBHOOK_SECRET: 'whsec-test',
            GITHUB_WEB_URL: `http://127.0.0.1:${idp.port}`, GITHUB_API_URL: `http://127.0.0.1:${idp.port}`,
            AIDLC_FAKE_STEP_MS: '40',
            AIDLC_SANDBOX_BASE: fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-test-sbx-')),
            // A platform secret that must NEVER reach a run:
            ORACLE_PASSWORD: 'platform-db-password-DO-NOT-LEAK',
        });
        delete process.env.APP_PUBLIC_BASE_URL; delete process.env.AIDLC_SANDBOX; delete process.env.AIDLC_OPENAI_COMPAT_API_KEY; delete process.env.GITHUB_TOKEN;
        const store = new InMemoryDataStore();
        const app = createApp({ store, engine: 'fake', rateLimit: false, sandbox: (hub, cb) => new ProcessSandboxProvider({ hub, callbackBaseUrl: cb }) });
        const port = await listen(app.server);
        return { app, base: `http://127.0.0.1:${port}`, store, idp };
    })();
    return shared;
}

interface Resp { status: number; json: any; text: string; headers: Headers; cookies: Record<string, string>; setCookie: string[] }
async function call(base: string, method: string, p: string, o: { token?: string; body?: unknown; cookie?: string; headers?: Record<string, string>; raw?: string } = {}): Promise<Resp> {
    const r = await fetch(base + p, {
        method, redirect: 'manual',
        headers: { ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}), ...(o.cookie ? { Cookie: o.cookie } : {}), ...(o.headers || {}) },
        body: o.raw ?? (o.body !== undefined ? JSON.stringify(o.body) : undefined),
    });
    const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* html */ }
    const cookies: Record<string, string> = {};
    for (const c of r.headers.getSetCookie?.() || []) { const [kv] = c.split(';'); const i = kv.indexOf('='); cookies[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1)); }
    return { status: r.status, json, text, headers: r.headers, cookies, setCookie: r.headers.getSetCookie?.() || [] };
}
let n = 0;
async function newWorkspace(h: Harness, name = 'Acme'): Promise<{ token: string; tid: string; uid: string; email: string }> {
    const email = `owner${++n}@ws${n}.test`;
    // An API client asks for the token itself; a browser would only get the HttpOnly cookie.
    const r = await call(h.base, 'POST', '/v1/auth/signup', { body: { email, password: 'correct-horse-1', workspaceName: name }, headers: { 'X-Auth-Mode': 'token' } });
    assert.strictEqual(r.status, 201, r.text);
    return { token: r.json.token, tid: r.json.tenant.id, uid: r.json.user.id, email };
}
async function connectTokenRepo(h: Harness, w: { token: string; tid: string }, fullName = 'acme/app') {
    const inst = await call(h.base, 'POST', `/v1/tenants/${w.tid}/installations`, { token: w.token, body: { accountLogin: fullName.split('/')[0] } });
    const repo = await call(h.base, 'POST', `/v1/tenants/${w.tid}/repos`, { token: w.token, body: { installationId: inst.json.id, fullName, defaultBranch: 'main' } });
    assert.strictEqual(repo.status, 201, repo.text);
    return repo.json as { id: string };
}
async function runToEnd(h: Harness, w: { token: string; tid: string }, repoId: string, rawRequest = 'Add a health-check endpoint with a regression test') {
    const sub = await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items`, { token: w.token, body: { repoId, rawRequest } });
    assert.strictEqual(sub.status, 202, sub.text);
    const run = await until(async () => {
        const r = await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items/${sub.json.workItemId}/runs`, { token: w.token });
        const x = r.json.runs?.[0]; return x && x.state !== 'running' && x.state !== 'queued' ? x : null;
    }, 30_000, 'the run to finish');
    const events = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/runs/${run.id}/events`, { token: w.token })).json.events as Array<{ seq: number; type: string; payload?: any }>;
    return { run, events };
}

// ── sessions + tenancy over HTTP ────────────────────────────────────────────────────────────────────────
it('http: a password hash is never sent to the browser (signup, login, me)', async () => {
    const h = await harness(); const w = await newWorkspace(h);
    const me = await call(h.base, 'GET', '/v1/auth/me', { token: w.token });
    const login = await call(h.base, 'POST', '/v1/auth/login', { body: { email: w.email, password: 'correct-horse-1' } });
    for (const r of [me, login]) { assert.strictEqual(r.status, 200); assert.ok(!r.text.includes('passwordHash') && !r.text.includes('scrypt$'), 'no hash in the response'); }
});

it('http: a session for one workspace is refused on another workspace', async () => {
    const h = await harness(); const a = await newWorkspace(h, 'Alpha'); const b = await newWorkspace(h, 'Beta');
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${b.tid}/repos`, { token: a.token })).status, 403);
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${a.tid}/repos`)).status, 401);
});

it('http: narrower tokens (a runner callback token, OAuth state) are NOT user sessions', async () => {
    const h = await harness(); const w = await newWorkspace(h);
    const runnerTok = signToken({ sub: 'run_x', tid: w.tid, role: 'runner' });
    const { state } = newState('install', { tid: w.tid, uid: w.uid });
    for (const t of [runnerTok, state]) {
        assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/repos`, { token: t })).status, 401, 'refused as a bearer');
        assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/repos?token=${encodeURIComponent(t)}`)).status, 401, 'refused as ?token=');
        assert.strictEqual((await call(h.base, 'GET', '/v1/auth/me', { token: t })).status, 401);
    }
});

it('http: a client cannot claim a GitHub App installation id, or set platform-controlled config', async () => {
    const h = await harness(); const w = await newWorkspace(h);
    const inst = await call(h.base, 'POST', `/v1/tenants/${w.tid}/installations`, { token: w.token, body: { installationId: 4242, accountLogin: 'acme', kind: 'app' } });
    assert.strictEqual(inst.json.installationId, 0); assert.strictEqual(inst.json.kind, 'token');
    await call(h.base, 'POST', `/v1/tenants/${w.tid}/config`, { token: w.token, body: { overrides: { model: 'm1', sandboxProvider: 'mock', egressAllowlist: ['evil.test'], maxConcurrentRuns: 99 } } });
    const cfg = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/config`, { token: w.token })).json.config;
    assert.deepStrictEqual(cfg, { model: 'm1', maxConcurrentRuns: 3 });
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/secrets`, { token: w.token, body: { name: 'MASTER_KEK', value: 'whatever-123' } })).status, 400);
});

it('http: validation errors are 400 with a message; unknown routes 404', async () => {
    const h = await harness();
    const bad = await call(h.base, 'POST', '/v1/auth/signup', { body: { email: 'nope', password: 'x', workspaceName: 'W' } });
    assert.strictEqual(bad.status, 400); assert.match(bad.json.error, /valid email/);
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/login', { body: { email: 'ghost@x.test', password: 'whatever1' } })).status, 400);
    assert.strictEqual((await call(h.base, 'POST', '/v1/tenants', { body: { slug: 'x', name: 'x', ownerEmail: 'squat@x.test' } })).status, 404, 'the unauthenticated tenant-create route is gone');
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/login', { raw: '{not json', headers: { 'Content-Type': 'application/json' } })).status, 400);
});

it('http: sign-up and sign-in are throttled per client address', async () => {
    await harness();
    const app = createApp({ store: new InMemoryDataStore(), engine: 'fake', sandbox: (hub, cb) => new ProcessSandboxProvider({ hub, callbackBaseUrl: cb }) });
    const base = `http://127.0.0.1:${await listen(app.server)}`;
    try {
        const codes: number[] = [];
        for (let i = 0; i < 22; i++) codes.push((await call(base, 'POST', '/v1/auth/login', { body: { email: 'a@b.test', password: 'guess-number-' + i } })).status);
        assert.deepStrictEqual([...new Set(codes.slice(0, 20))], [400], 'the first 20 attempts are answered');
        assert.deepStrictEqual(codes.slice(20), [429, 429], 'then the address is throttled');
    } finally { app.server.close(); }
});

// ── isolated runs ───────────────────────────────────────────────────────────────────────────────────────
it('sandbox(process): a run executes in a separate process and reports back in order', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    await call(h.base, 'POST', `/v1/tenants/${w.tid}/secrets`, { token: w.token, body: { name: 'GITHUB_TOKEN', value: 'github_pat_TENANT_TOKEN_VALUE' } });
    const { run, events } = await runToEnd(h, w, repo.id);
    assert.strictEqual(run.state, 'awaiting_gate'); assert.strictEqual(run.prUrl, 'https://github.com/acme/app/pull/1'); assert.strictEqual(run.costTokens, 48213);
    assert.deepStrictEqual(events.map((e) => e.seq), events.map((_, i) => i), 'event sequence is gapless + ordered');
    const types = events.map((e) => e.type);
    assert.deepStrictEqual(types.filter((t) => t === 'stage_start' || t === 'stage_done').length, 10, '5 stages started + finished');
    assert.ok(types.indexOf('sandbox.created') < types.indexOf('stage_start') && types.indexOf('sandbox.destroyed') < types.indexOf('run.finished'));
    assert.strictEqual(events.find((e) => e.type === 'sandbox.created')!.payload.kind, 'process');
    assert.strictEqual(events.find((e) => e.type === 'local.clone_ready')!.payload.auth, 'token', 'the tenant token reached the run');
    assert.ok(!JSON.stringify(events).includes('github_pat_TENANT_TOKEN_VALUE'), 'the token never appears in the event trail');
    assert.deepStrictEqual(fs.readdirSync(process.env.AIDLC_SANDBOX_BASE!), [], 'the run\'s work dir is wiped');
});

it('sandbox(process): the run\'s environment carries no platform secrets', async () => {
    const env = scrubbedEnv('/tmp/x', '/tmp/x/job.json', { PATH: '/bin', MASTER_KEK: 'k', ORACLE_PASSWORD: 'p', RAZORPAY_KEY_SECRET: 'r', AIDLC_GITHUB_APP_KEY: 'pem', AIDLC_OPENAI_COMPAT_API_KEY: 'sk', GITHUB_TOKEN: 't', AIDLC_MODEL_MAX_TOKENS: '9' });
    for (const k of ['MASTER_KEK', 'ORACLE_PASSWORD', 'RAZORPAY_KEY_SECRET', 'AIDLC_GITHUB_APP_KEY', 'AIDLC_OPENAI_COMPAT_API_KEY', 'GITHUB_TOKEN']) assert.ok(!(k in env), `${k} is dropped`);
    assert.strictEqual(env.AIDLC_MODEL_MAX_TOKENS, '9', 'tuning knobs pass through'); assert.strictEqual(env.HOME, '/tmp/x');
});

it('sandbox(process): a failing run ends failed with the reason; a hung run is killed at its deadline', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const failed = await runToEnd(h, w, repo.id, 'please break [fail:dev] in the dev stage');
    assert.strictEqual(failed.run.state, 'failed');
    assert.match(failed.events.find((e) => e.type === 'run.error')!.payload.error, /scripted failure in dev/);

    // The engine can also stop ITSELF at a gate without opening a PR — that is a held run, not a failure.
    const held = await runToEnd(h, w, repo.id, 'do the thing but [hold:dev] at the coverage gate');
    assert.strictEqual(held.run.state, 'awaiting_gate'); assert.strictEqual(held.run.prUrl, undefined);
    assert.strictEqual(held.events.find((e) => e.type === 'gate_open')!.payload.gate.kind, 'coverage_review');

    // Deadline: drive the provider directly with a 1.2s limit and a 5s-per-stage engine.
    const prev = process.env.AIDLC_FAKE_STEP_MS; process.env.AIDLC_FAKE_STEP_MS = '5000';
    try {
        const prov = new ProcessSandboxProvider({ hub: h.app.hub, callbackBaseUrl: h.base });
        const spec: SandboxSpec = { tenantId: w.tid, runId: 'run_deadline', repoFullName: 'acme/app', branch: 'main', cloneToken: '', secrets: {}, egressAllowlist: [], timeoutMs: 1200 };
        const sbx = await prov.create(spec);
        const t0 = Date.now();
        await assert.rejects(sbx.runJob!({ runId: 'run_deadline', tenantId: w.tid, engine: 'fake', config: PLATFORM_DEFAULTS, secrets: {}, workItem: { title: 't', rawRequest: 'r', createdBy: 'u' }, repo: { fullName: 'acme/app', defaultBranch: 'main' } }, () => undefined), /limit and was stopped/);
        assert.ok(Date.now() - t0 < 4000, 'stopped at the deadline, not at the end of the work');
        await sbx.destroy();
    } finally { process.env.AIDLC_FAKE_STEP_MS = prev; }
});

it('runner callbacks: only the run\'s own token is accepted, and secrets are redacted from events', async () => {
    const h = await harness();
    const got: Array<{ type: string; payload?: any }> = [];
    const { token, done } = h.app.hub.register('run_cb', 'ten_cb', (type, payload) => { got.push({ type, payload }); }, { MODEL_API_KEY: 'sk-live-ABCDEFGH12345' });
    const other = signToken({ sub: 'run_other', tid: 'ten_cb', role: 'runner' });
    const user = signToken({ sub: 'usr', tid: 'ten_cb', role: 'owner' });
    for (const t of [other, user, 'garbage']) assert.strictEqual((await call(h.base, 'POST', '/internal/runs/run_cb/events', { token: t, body: { events: [{ type: 'x' }] } })).status, 401);
    assert.strictEqual((await call(h.base, 'POST', '/internal/runs/run_nope/events', { token, body: { events: [] } })).status, 410);
    await call(h.base, 'POST', '/internal/runs/run_cb/events', { token, body: { events: [{ type: 'log', payload: { line: 'curl -H "Authorization: Bearer sk-live-ABCDEFGH12345"' } }] } });
    await call(h.base, 'POST', '/internal/runs/run_cb/result', { token, body: { output: { state: 'passed', costTokens: 7, prUrl: 'https://x.test/pr?k=sk-live-ABCDEFGH12345' } } });
    const out = await done; h.app.hub.release('run_cb');
    assert.strictEqual(got[0].payload.line, 'curl -H "Authorization: Bearer ***"');
    assert.strictEqual(out.prUrl, 'https://x.test/pr?k=***'); assert.strictEqual(out.state, 'passed');
    assert.deepStrictEqual(redactSecrets({ a: ['tok-12345678'] }, { T: 'tok-12345678' }), { a: ['***'] });
});

it('boot: runs left "running" by a previous process are marked failed (they no longer block the tenant)', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const wi = await h.store.createWorkItem({ tenantId: w.tid, repoId: repo.id, title: 't', rawRequest: 'r', createdBy: w.uid });
    const stuck = await h.store.createRun({ tenantId: w.tid, workItemId: wi.id, state: 'running', costTokens: 0 });
    await h.app.reapInterruptedRuns();
    assert.strictEqual((await h.store.getRun(w.tid, stuck.id))!.state, 'failed');
    assert.match((await h.store.listEvents(w.tid, stuck.id)).pop()!.payload!.error as string, /interrupted/);
    assert.strictEqual((await runToEnd(h, w, repo.id)).run.state, 'awaiting_gate', 'the tenant can run again');
});

// ── browser sessions ────────────────────────────────────────────────────────────────────────────────────
const XHR = { 'X-Requested-With': 'aidlc' };
async function browserLogin(h: Harness, email: string, password = 'correct-horse-1'): Promise<{ resp: Resp; cookie: string }> {
    const resp = await call(h.base, 'POST', '/v1/auth/login', { body: { email, password } });
    assert.strictEqual(resp.status, 200, resp.text);
    return { resp, cookie: `aidlc_session=${encodeURIComponent(resp.cookies.aidlc_session)}` };
}

it('session: sign-in sets an HttpOnly SameSite cookie and never hands the token to page JavaScript', async () => {
    const h = await harness(); const w = await newWorkspace(h);
    const { resp, cookie } = await browserLogin(h, w.email);
    const raw = resp.setCookie.find((c) => c.startsWith('aidlc_session='))!;
    assert.match(raw, /; HttpOnly/); assert.match(raw, /; SameSite=Lax/); assert.match(raw, /; Path=\//); assert.match(raw, /; Max-Age=604800/);
    assert.ok(!/; Secure/.test(raw), 'not marked Secure on plain http (it is on https)');
    assert.strictEqual(resp.json.token, undefined, 'no token in the response body for a browser');
    const me = await call(h.base, 'GET', '/v1/auth/me', { cookie });
    assert.strictEqual(me.json.user.email, w.email); assert.strictEqual(me.json.user.hasPassword, true);
    const now = Math.floor(Date.now() / 1000);
    assert.ok(Math.abs(me.json.session.expiresAt - (now + 7 * 86400)) < 60, 'expires 7 days out');
    assert.ok(Math.abs(me.json.session.absoluteExpiresAt - (now + 30 * 86400)) < 60, 'hard cap 30 days after sign-in');
    assert.ok(!me.text.includes('sessionVersion') && !me.text.includes('passwordHash'));
});

it('session: a cookie-authenticated request that changes state needs the CSRF header; reads do not', async () => {
    const h = await harness(); const w = await newWorkspace(h); const { cookie } = await browserLogin(h, w.email);
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/repos`, { cookie })).status, 200);
    const forged = await call(h.base, 'POST', `/v1/tenants/${w.tid}/workspace`, { cookie, body: { name: 'Renamed by another site' } });
    assert.strictEqual(forged.status, 403, 'a cross-site form post carries the cookie but cannot set the header');
    assert.strictEqual((await h.store.getTenant(w.tid))!.name, 'Acme', 'nothing changed');
    const ok = await call(h.base, 'POST', `/v1/tenants/${w.tid}/workspace`, { cookie, headers: XHR, body: { name: 'Acme Robotics' } });
    assert.strictEqual(ok.status, 200); assert.strictEqual(ok.json.tenant.name, 'Acme Robotics');
    // An API client using a bearer token is not a browser and needs no CSRF header.
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/workspace`, { token: w.token, body: { name: 'Acme' } })).status, 200);
});

it('session: refreshes itself while in use, and ends for good 30 days after sign-in', async () => {
    const h = await harness(); const w = await newWorkspace(h);
    const now = Math.floor(Date.now() / 1000);
    const mint = (iat: number, s0: number) => `aidlc_session=${encodeURIComponent(signToken({ sub: w.uid, tid: w.tid, role: 'owner', email: w.email, iat, s0, ver: 0 }))}`;
    const fresh = await call(h.base, 'GET', '/v1/auth/me', { cookie: mint(now - 3600, now - 3600) });
    assert.strictEqual(fresh.status, 200); assert.strictEqual(fresh.setCookie.length, 0, 'an hour-old session is left alone');
    const stale = await call(h.base, 'GET', '/v1/auth/me', { cookie: mint(now - 2 * 86400, now - 2 * 86400) });
    assert.strictEqual(stale.status, 200);
    const renewed = stale.cookies.aidlc_session; assert.ok(renewed, 'a two-day-old session is renewed on use');
    const me = await call(h.base, 'GET', '/v1/auth/me', { cookie: `aidlc_session=${encodeURIComponent(renewed)}` });
    assert.ok(Math.abs(me.json.session.expiresAt - (now + 7 * 86400)) < 60, 'renewed for another 7 days');
    assert.ok(Math.abs(me.json.session.absoluteExpiresAt - (now + 28 * 86400)) < 60, 'but the 30-day cap still counts from the ORIGINAL sign-in');
    const nearCap = await call(h.base, 'GET', '/v1/auth/me', { cookie: mint(now - 2 * 86400, now - 29 * 86400) });
    const capped = await call(h.base, 'GET', '/v1/auth/me', { cookie: `aidlc_session=${encodeURIComponent(nearCap.cookies.aidlc_session)}` });
    assert.ok(capped.json.session.expiresAt - now <= 86400 + 60, 'a renewal never extends past the cap');
    const maxAge = Number(/Max-Age=(\d+)/.exec(nearCap.setCookie[0])![1]);
    assert.ok(maxAge > 86000 && maxAge <= 86400, 'and the cookie itself expires at the cap');
    assert.strictEqual((await call(h.base, 'GET', '/v1/auth/me', { cookie: mint(now - 3600, now - 31 * 86400) })).status, 401, 'past the cap → sign in again');
});

it('session: sign out, sign out everywhere, and a password change all end the right sessions', async () => {
    const h = await harness(); const w = await newWorkspace(h);
    const laptop = (await browserLogin(h, w.email)).cookie; const phone = (await browserLogin(h, w.email)).cookie;
    // Sign out (this browser): the cookie is cleared.
    const out = await call(h.base, 'POST', '/v1/auth/logout', { cookie: laptop, headers: XHR });
    assert.match(out.setCookie[0], /^aidlc_session=; .*Max-Age=0/);
    // Sign out everywhere: every existing session — cookie or bearer — stops working.
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/logout-all', { cookie: phone })).status, 403, 'needs the CSRF header');
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/logout-all', { cookie: phone, headers: XHR })).status, 200);
    for (const o of [{ cookie: laptop }, { cookie: phone }, { token: w.token }]) assert.strictEqual((await call(h.base, 'GET', '/v1/auth/me', o)).status, 401);
    // Password change: wrong current is refused; success keeps THIS session (new cookie) and ends the others.
    const a = (await browserLogin(h, w.email)).cookie; const b = (await browserLogin(h, w.email)).cookie;
    const bad = await call(h.base, 'POST', '/v1/auth/password', { cookie: a, headers: XHR, body: { current: 'not-it', next: 'a-brand-new-pass' } });
    assert.strictEqual(bad.status, 400); assert.match(bad.json.error, /current password is not correct/);
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/password', { cookie: a, headers: XHR, body: { current: 'correct-horse-1', next: 'short' } })).status, 400);
    const changed = await call(h.base, 'POST', '/v1/auth/password', { cookie: a, headers: XHR, body: { current: 'correct-horse-1', next: 'a-brand-new-pass' } });
    assert.strictEqual(changed.status, 200);
    assert.strictEqual((await call(h.base, 'GET', '/v1/auth/me', { cookie: b })).status, 401, 'the other device is signed out');
    assert.strictEqual((await call(h.base, 'GET', '/v1/auth/me', { cookie: a })).status, 401, 'the old cookie itself is dead too');
    assert.strictEqual((await call(h.base, 'GET', '/v1/auth/me', { cookie: `aidlc_session=${encodeURIComponent(changed.cookies.aidlc_session)}` })).status, 200, 'this browser continues on its new cookie');
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/login', { body: { email: w.email, password: 'correct-horse-1' } })).status, 400, 'the old password no longer works');
    await browserLogin(h, w.email, 'a-brand-new-pass');
});

it('pages: the server decides who sees what — no client-side auth check', async () => {
    const h = await harness(); const w = await newWorkspace(h); const { cookie } = await browserLogin(h, w.email);
    // Signed out: the app is never served; you are sent to sign in and brought back to where you were going.
    for (const [path, next] of [['/app', '/app'], ['/app/settings', '/app/settings'], ['/app/runs/run_abc_1', '/app/runs/run_abc_1']]) {
        const r = await call(h.base, 'GET', path);
        assert.strictEqual(r.status, 302); assert.strictEqual(r.headers.get('location'), `/signin?next=${encodeURIComponent(next)}`);
    }
    assert.strictEqual((await call(h.base, 'GET', '/signin')).status, 200);
    // Signed in: the sign-in page sends you on; `next` can only ever be a path inside the app.
    assert.strictEqual((await call(h.base, 'GET', '/signin', { cookie })).headers.get('location'), '/app');
    assert.strictEqual((await call(h.base, 'GET', '/signin?next=/app/settings', { cookie })).headers.get('location'), '/app/settings');
    for (const evil of ['//evil.test', 'https://evil.test/app', '/app/../../x', '/appx', '/app?x=//evil.test']) {
        assert.strictEqual((await call(h.base, 'GET', `/signin?next=${encodeURIComponent(evil)}`, { cookie })).headers.get('location'), '/app', `next=${evil} is ignored`);
    }
    // Every app URL serves the app, with the user's workspace already in the page.
    for (const path of ['/app', '/app/tasks', '/app/settings', '/app/runs/run_abc_1']) {
        const page = await call(h.base, 'GET', path, { cookie });
        assert.strictEqual(page.status, 200, path);
        const boot = JSON.parse(/window\.__BOOT__=(\{.*?\})<\/script>/.exec(page.text)![1]);
        assert.strictEqual(boot.user.email, w.email); assert.strictEqual(boot.tenant.id, w.tid); assert.deepStrictEqual(boot.repos, []); assert.ok(boot.session.expiresAt);
        assert.ok(!page.text.includes('passwordHash') && !page.text.includes('scrypt$') && !page.text.includes(decodeURIComponent(cookie.split('=')[1])), 'no credential in the page');
    }
    assert.match((await call(h.base, 'GET', '/', { cookie })).text, /window\.__BOOT__=\{"signedIn":true\}/);
    assert.match((await call(h.base, 'GET', '/')).text, /window\.__BOOT__=\{"signedIn":false\}/);
});

it('settings: rename the workspace, list members, usage from run records; members cannot change workspace settings', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    await runToEnd(h, w, repo.id);
    const usage = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/usage`, { token: w.token })).json;
    assert.deepStrictEqual(usage.last30Days, { runs: 1, tokens: 48213, pullRequests: 1, failed: 0 }); assert.deepStrictEqual(usage.allTime, { runs: 1, tokens: 48213 });
    const member = await h.store.createUser({ tenantId: w.tid, email: 'dev@ws.test', role: 'member' });
    const memberTok = signToken({ sub: member.id, tid: w.tid, role: 'member', ver: 0 });
    const users = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/users`, { token: memberTok })).json.users;
    assert.deepStrictEqual(users.map((u: any) => [u.email, u.role]).sort(), [['dev@ws.test', 'member'], [w.email, 'owner']].sort());
    assert.ok(!JSON.stringify(users).includes('passwordHash'));
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/workspace`, { token: memberTok, body: { name: 'Hijacked' } })).status, 403);
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/workspace`, { token: w.token, body: { name: 'x' } })).status, 400);
    // A role in the token is not trusted: the user row decides (a demoted owner loses admin immediately).
    const forgedAdmin = signToken({ sub: member.id, tid: w.tid, role: 'owner', ver: 0 });
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/workspace`, { token: forgedAdmin, body: { name: 'Hijacked' } })).status, 403);
    // An account created through Google has no password; it can set one without a current password.
    h.idp.google = { email: 'sso-only@example.test', verified: true };
    const sso = sessionOf(await googleRoundTrip(h));
    assert.strictEqual((await call(h.base, 'GET', '/v1/auth/me', { cookie: sso })).json.user.hasPassword, false);
    const set = await call(h.base, 'POST', '/v1/auth/password', { cookie: sso, headers: XHR, body: { next: 'now-i-have-one' } });
    assert.strictEqual(set.status, 200); await browserLogin(h, 'sso-only@example.test', 'now-i-have-one');
    h.idp.google = { email: 'ada@example.test', verified: true };
});

// ── single sign-on ──────────────────────────────────────────────────────────────────────────────────────
async function googleRoundTrip(h: Harness, o: { cookieNonce?: string } = {}) {
    const start = await call(h.base, 'GET', '/auth/google/start');
    assert.strictEqual(start.status, 302);
    const to = new URL(start.headers.get('location')!);
    assert.ok(to.href.startsWith(`http://127.0.0.1:${h.idp.port}/google/auth`));
    assert.strictEqual(to.searchParams.get('redirect_uri'), `${h.base}/auth/google/callback`);
    h.idp.lastGoogleNonce = to.searchParams.get('nonce')!;
    const nonce = o.cookieNonce ?? start.cookies.aidlc_oauth;
    return call(h.base, 'GET', `/auth/google/callback?code=abc&state=${encodeURIComponent(to.searchParams.get('state')!)}`, { cookie: `aidlc_oauth=${nonce}` });
}
/** A provider sign-in ends with a redirect into the app and a session cookie. */
const sessionOf = (r: Resp): string => { assert.strictEqual(r.status, 302, r.text); assert.strictEqual(r.headers.get('location'), '/app'); return `aidlc_session=${encodeURIComponent(r.cookies.aidlc_session)}`; };

it('sso: /v1/auth/providers reports only configured providers', async () => {
    const h = await harness();
    assert.deepStrictEqual((await call(h.base, 'GET', '/v1/auth/providers')).json, { google: true, github: true, password: true });
    const keep = process.env.GOOGLE_OAUTH_CLIENT_SECRET; delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    try {
        assert.strictEqual((await call(h.base, 'GET', '/v1/auth/providers')).json.google, false);
        const r = await call(h.base, 'GET', '/auth/google/start');
        assert.match(decodeURIComponent(r.headers.get('location')!), /^\/signin\?error=Google sign-in is not enabled/);
    } finally { process.env.GOOGLE_OAUTH_CLIENT_SECRET = keep; }
});

it('sso(google): first sign-in creates a workspace; the next one returns to it', async () => {
    const h = await harness(); h.idp.google = { email: 'grace@example.test', verified: true };
    const first = await googleRoundTrip(h);
    const me = await call(h.base, 'GET', '/v1/auth/me', { cookie: sessionOf(first) });
    assert.ok(!first.text.includes('aidlc_session') && !/token/i.test(first.text), 'the session never appears in a page or URL');
    assert.strictEqual(me.json.user.email, 'grace@example.test'); assert.strictEqual(me.json.user.role, 'owner'); assert.strictEqual(me.json.user.authProvider, 'google');
    const again = await call(h.base, 'GET', '/v1/auth/me', { cookie: sessionOf(await googleRoundTrip(h)) });
    assert.strictEqual(again.json.tenant.id, me.json.tenant.id, 'same workspace on return');
    // An SSO-only account has no password to guess.
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/login', { body: { email: 'grace@example.test', password: '' } })).status, 400);
});

it('sso(google): rejects a callback from another browser, an unverified email, and a token minted for another app', async () => {
    const h = await harness(); h.idp.google = { email: 'eve@example.test', verified: true };
    const wrongBrowser = await googleRoundTrip(h, { cookieNonce: 'not-the-nonce' });
    assert.match(decodeURIComponent(wrongBrowser.headers.get('location') || ''), /session expired/i);
    h.idp.google = { email: 'eve@example.test', verified: false };
    assert.match(decodeURIComponent((await googleRoundTrip(h)).headers.get('location') || ''), /no verified email/);
    h.idp.google = { email: 'eve@example.test', verified: true, aud: 'someone-elses-client' };
    assert.match(decodeURIComponent((await googleRoundTrip(h)).headers.get('location') || ''), /different app/);
    h.idp.google = { email: 'eve@example.test', verified: true, nonce: 'replayed' };
    assert.match(decodeURIComponent((await googleRoundTrip(h)).headers.get('location') || ''), /session mismatch/);
    assert.strictEqual(await h.store.getUserByEmail('eve@example.test'), null, 'no account was created');
    h.idp.google = { email: 'ada@example.test', verified: true };
});

it('sso(github): signs in with the verified primary email; refuses when none is verified', async () => {
    const h = await harness();
    const go = async () => {
        const start = await call(h.base, 'GET', '/auth/github/start');
        const to = new URL(start.headers.get('location')!);
        assert.ok(to.href.startsWith(`http://127.0.0.1:${h.idp.port}/login/oauth/authorize`)); assert.strictEqual(to.searchParams.get('client_id'), 'gh-client');
        return call(h.base, 'GET', `/auth/github/callback?code=ok&state=${encodeURIComponent(to.searchParams.get('state')!)}`, { cookie: `aidlc_oauth=${start.cookies.aidlc_oauth}` });
    };
    h.idp.github.emails = [{ email: 'old@example.test', primary: false, verified: true }, { email: 'Linus@Example.test', primary: true, verified: true }];
    const ok = await go();
    assert.strictEqual((await call(h.base, 'GET', '/v1/auth/me', { cookie: sessionOf(ok) })).json.user.email, 'linus@example.test');
    h.idp.github.emails = [{ email: 'unverified@example.test', primary: true, verified: false }];
    assert.match(decodeURIComponent((await go()).headers.get('location') || ''), /no verified email/);
    h.idp.github.emails = [{ email: 'ada@example.test', primary: true, verified: true }];
});

it('settings: an integration switches on when its mounted Secret files appear (no restart)', async () => {
    const h = await harness();
    const keep = { id: process.env.GOOGLE_OAUTH_CLIENT_ID, secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET, dir: process.env.AIDLC_SECRETS_DIR };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-int-'));
    delete process.env.GOOGLE_OAUTH_CLIENT_ID; delete process.env.GOOGLE_OAUTH_CLIENT_SECRET; process.env.AIDLC_SECRETS_DIR = dir; clearSettingsCache();
    try {
        assert.strictEqual((await call(h.base, 'GET', '/v1/auth/providers')).json.google, false, 'off while the files are absent');
        fs.writeFileSync(path.join(dir, 'GOOGLE_OAUTH_CLIENT_ID'), 'from-file-id\n'); fs.writeFileSync(path.join(dir, 'GOOGLE_OAUTH_CLIENT_SECRET'), 'from-file-secret\n');
        clearSettingsCache();   // (in production the 30s cache simply expires)
        assert.strictEqual((await call(h.base, 'GET', '/v1/auth/providers')).json.google, true, 'on once they exist');
        assert.strictEqual(setting('GOOGLE_OAUTH_CLIENT_ID'), 'from-file-id', 'trailing newline trimmed');
        assert.strictEqual(setting('../etc/passwd'), '', 'only plain setting names are ever read');
    } finally {
        process.env.GOOGLE_OAUTH_CLIENT_ID = keep.id; process.env.GOOGLE_OAUTH_CLIENT_SECRET = keep.secret;
        if (keep.dir) process.env.AIDLC_SECRETS_DIR = keep.dir; else delete process.env.AIDLC_SECRETS_DIR;
        clearSettingsCache();
    }
});

// ── GitHub App onboarding ───────────────────────────────────────────────────────────────────────────────
async function startInstall(h: Harness, w: { token: string; tid: string }) {
    const r = await call(h.base, 'POST', `/v1/tenants/${w.tid}/github/install`, { token: w.token, body: {} });
    assert.strictEqual(r.status, 200, r.text);
    const to = new URL(r.json.url);
    assert.strictEqual(to.pathname, '/apps/aidlc-test/installations/new');
    return { state: to.searchParams.get('state')!, cookie: `aidlc_gh_install=${encodeURIComponent(r.cookies.aidlc_gh_install)}` };
}

it('github app: install → verified callback → pick a granted repo → run with a repo-scoped token', async () => {
    const h = await harness(); const w = await newWorkspace(h);
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/github`, { token: w.token })).json.appConfigured, true);
    const { state, cookie } = await startInstall(h, w);
    // GitHub redirects the user's browser back; state may be dropped, so the cookie alone must also work.
    const cb = await call(h.base, 'GET', '/auth/github/callback?code=ok&installation_id=4242&setup_action=install', { cookie });
    assert.strictEqual(cb.headers.get('location'), '/app/connect?github=connected');
    assert.ok(state.length > 20);
    const gh = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/github`, { token: w.token })).json;
    assert.deepStrictEqual(gh.installations.map((i: any) => [i.accountLogin, i.kind]), [['acme', 'app']]);
    const instId = gh.installations[0].id;
    const repos = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/github/repos?installationId=${instId}`, { token: w.token })).json.repos;
    assert.deepStrictEqual(repos.map((r: any) => r.fullName), ['acme/app', 'acme/site']);

    const notGranted = await call(h.base, 'POST', `/v1/tenants/${w.tid}/repos`, { token: w.token, body: { installationId: instId, fullName: 'acme/secret-repo' } });
    assert.strictEqual(notGranted.status, 400); assert.match(notGranted.json.error, /not included in your GitHub App installation/);
    const repo = await call(h.base, 'POST', `/v1/tenants/${w.tid}/repos`, { token: w.token, body: { installationId: instId, fullName: 'acme/app', defaultBranch: 'whatever-the-client-says' } });
    assert.strictEqual(repo.json.defaultBranch, 'trunk', 'default branch comes from GitHub, not the client');

    h.idp.tokenRequests.length = 0;
    const { run, events } = await runToEnd(h, w, repo.json.id);
    assert.strictEqual(run.state, 'awaiting_gate');
    const mint = h.idp.tokenRequests.find((t) => t.body.repositories);
    assert.deepStrictEqual(mint!.body, { repositories: ['app'], permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' } }, 'token scoped to ONE repo, least privilege');
    assert.strictEqual(events.find((e) => e.type === 'local.clone_ready')!.payload.auth, 'token');
    assert.ok(!JSON.stringify(events).includes('ghs_installation_4242_SECRET'), 'the installation token never appears in the event trail');
});

it('github app: a forged installation_id cannot attach someone else\'s installation', async () => {
    const h = await harness(); const attacker = await newWorkspace(h, 'Attacker');
    h.idp.app.installations[9001] = { account: 'victim-org', repos: [{ full_name: 'victim-org/payroll', default_branch: 'main' }] };
    const { cookie } = await startInstall(h, attacker);
    // The attacker's GitHub user has access to installation 4242 only — they forge 9001 in the URL.
    const forged = await call(h.base, 'GET', '/auth/github/callback?code=ok&installation_id=9001&setup_action=install', { cookie });
    assert.match(decodeURIComponent(forged.headers.get('location')!), /github=error.*does not have access to that installation/);
    const noCode = await call(h.base, 'GET', '/auth/github/callback?installation_id=4242&setup_action=install', { cookie });
    assert.match(decodeURIComponent(noCode.headers.get('location')!), /did not confirm your identity/);
    const notOurs = await call(h.base, 'GET', '/auth/github/callback?code=ok&installation_id=4242&setup_action=install');   // no state at all
    assert.match(decodeURIComponent(notOurs.headers.get('location')!), /^\/signin\?error=/);
    assert.deepStrictEqual((await call(h.base, 'GET', `/v1/tenants/${attacker.tid}/github`, { token: attacker.token })).json.installations, []);
    // A state minted for ANOTHER workspace's flow is useless in this browser: it is bound to that browser's cookie nonce.
    const other = await newWorkspace(h, 'Other'); const theirs = await startInstall(h, other);
    const replay = await call(h.base, 'GET', `/auth/github/callback?code=ok&installation_id=4242&setup_action=install&state=${encodeURIComponent(theirs.state)}`, { cookie });
    assert.match(decodeURIComponent(replay.headers.get('location')!), /^\/signin\?error=/);
    for (const w of [attacker, other]) assert.deepStrictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/github`, { token: w.token })).json.installations, []);
});

it('github app: webhook requires a valid signature; an uninstall removes the connection', async () => {
    const h = await harness(); const w = await newWorkspace(h);
    h.idp.app.installations[5151] = { account: 'gone-org', repos: [] }; h.idp.github.installations.push(5151);
    const { cookie } = await startInstall(h, w);
    await call(h.base, 'GET', '/auth/github/callback?code=ok&installation_id=5151&setup_action=install', { cookie });
    assert.strictEqual((await h.store.listInstallations(w.tid)).length, 1);
    const payload = JSON.stringify({ action: 'deleted', installation: { id: 5151 } });
    const sig = 'sha256=' + crypto.createHmac('sha256', 'whsec-test').update(payload).digest('hex');
    const hdr = { 'Content-Type': 'application/json', 'X-GitHub-Event': 'installation' };
    assert.strictEqual((await call(h.base, 'POST', '/webhooks/github', { raw: payload, headers: { ...hdr, 'X-Hub-Signature-256': 'sha256=' + '0'.repeat(64) } })).status, 401);
    assert.strictEqual((await call(h.base, 'POST', '/webhooks/github', { raw: payload, headers: hdr })).status, 401);
    assert.strictEqual((await h.store.listInstallations(w.tid)).length, 1, 'an unsigned webhook changed nothing');
    assert.strictEqual((await call(h.base, 'POST', '/webhooks/github', { raw: payload, headers: { ...hdr, 'X-Hub-Signature-256': sig } })).status, 200);
    assert.strictEqual((await h.store.listInstallations(w.tid)).length, 0);
});

// ── Kubernetes Job sandbox (against a fake cluster API) ─────────────────────────────────────────────────
interface FakeK8s { port: number; close(): void; jobs: Record<string, any>; secrets: Record<string, any>; deleted: string[]; podPhase: string; podWaiting?: string; rejectJobs?: number; jobFailed?: string; noPods?: boolean }
async function startFakeK8s(): Promise<FakeK8s> {
    const st: FakeK8s = { port: 0, close() { /* below */ }, jobs: {}, secrets: {}, deleted: [], podPhase: 'Running' };
    const json = (res: http.ServerResponse, code: number, o: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const srv = http.createServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://x'); const raw = await body(req); const m = req.method;
        if (req.headers.authorization !== 'Bearer sa-token') return json(res, 401, { message: 'unauthorized' });
        if (m === 'POST' && u.pathname === '/apis/batch/v1/namespaces/aidlc/jobs') {
            if (st.rejectJobs) return json(res, st.rejectJobs, { message: 'jobs.batch is forbidden' });
            const j = JSON.parse(raw); st.jobs[j.metadata.name] = j; return json(res, 201, { ...j, metadata: { ...j.metadata, uid: 'uid-1' } });
        }
        if (m === 'POST' && u.pathname === '/api/v1/namespaces/aidlc/secrets') { const s = JSON.parse(raw); st.secrets[s.metadata.name] = s; return json(res, 201, s); }
        const jobGet = /^\/apis\/batch\/v1\/namespaces\/aidlc\/jobs\/([^/]+)$/.exec(u.pathname);
        if (m === 'GET' && jobGet) return st.jobs[jobGet[1]] ? json(res, 200, { status: st.jobFailed ? { conditions: [{ type: 'Failed', status: 'True', reason: st.jobFailed }] } : {} }) : json(res, 404, {});
        if (m === 'GET' && u.pathname === '/api/v1/namespaces/aidlc/pods') {
            if (st.noPods) return json(res, 200, { items: [] });
            return json(res, 200, { items: [{ status: { phase: st.podPhase, containerStatuses: [{ state: st.podWaiting ? { waiting: { reason: st.podWaiting } } : { running: {} } }] } }] });
        }
        if (m === 'DELETE') { st.deleted.push(u.pathname); return json(res, 200, {}); }
        json(res, 404, { message: `fake k8s: ${m} ${u.pathname}` });
    });
    st.port = await listen(srv); st.close = () => srv.close();
    return st;
}
const k8sSpec = (runId: string): SandboxSpec => ({ tenantId: 'ten_K8S', runId, repoFullName: 'acme/app', branch: 'main', cloneToken: '', secrets: {}, egressAllowlist: [], timeoutMs: 60_000 });
const k8sJob = (runId: string) => ({ runId, tenantId: 'ten_K8S', engine: 'fake' as const, config: PLATFORM_DEFAULTS, secrets: { MODEL_API_KEY: 'sk-model-key-1234' }, workItem: { title: 't', rawRequest: 'r', createdBy: 'u' }, repo: { fullName: 'acme/app', defaultBranch: 'main' } });

it('sandbox(k8s-job): one locked-down Job + one Secret per run; result arrives over the callback; both are deleted', async () => {
    const h = await harness(); const k = await startFakeK8s();
    try {
        const prov = new K8sJobSandboxProvider({ hub: h.app.hub, callbackBaseUrl: 'http://aidlc.aidlc.svc', image: 'registry.test/aidlc:abc', namespace: 'aidlc', apiBase: `http://127.0.0.1:${k.port}`, token: 'sa-token', imagePullSecret: 'ocir-pull', pollMs: 50 });
        const sbx = await prov.create(k8sSpec('run_K8S_1'));
        const events: string[] = [];
        const running = sbx.runJob!(k8sJob('run_K8S_1'), (t) => { events.push(t); });
        const name = k8sName('run_K8S_1');
        assert.strictEqual(name, 'aidlc-run-run-k8s-1');
        const secret = await until(async () => k.secrets[name], 5000, 'the job secret');
        const job = k.jobs[name]; const pod = job.spec.template.spec; const c = pod.containers[0];
        assert.strictEqual(job.spec.backoffLimit, 0); assert.strictEqual(job.spec.activeDeadlineSeconds, 60);
        assert.strictEqual(pod.automountServiceAccountToken, false, 'the run cannot reach the cluster API');
        assert.strictEqual(pod.serviceAccountName, 'aidlc-runner'); assert.strictEqual(pod.restartPolicy, 'Never');
        assert.strictEqual(pod.securityContext.runAsNonRoot, true); assert.deepStrictEqual(c.securityContext, { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } });
        assert.strictEqual(c.image, 'registry.test/aidlc:abc'); assert.ok(c.resources.limits.memory);
        assert.ok(!c.envFrom, 'no platform secret is attached to the runner');
        assert.ok(!JSON.stringify(c.env).includes('sk-model-key-1234'), 'run secrets are not in the pod spec');
        assert.deepStrictEqual(pod.volumes.map((v: any) => v.name), ['job', 'work']); assert.strictEqual(pod.volumes[0].secret.secretName, name);
        assert.strictEqual(secret.metadata.ownerReferences[0].uid, 'uid-1', 'the Secret is owned by the Job (garbage-collected with it)');
        // Play the runner: read the job file the pod would mount, call back like runner.ts does.
        const file = JSON.parse(secret.stringData['job.json']);
        assert.strictEqual(file.callback.url, 'http://aidlc.aidlc.svc/internal/runs/run_K8S_1'); assert.strictEqual(file.job.secrets.MODEL_API_KEY, 'sk-model-key-1234');
        await call(h.base, 'POST', '/internal/runs/run_K8S_1/events', { token: file.callback.token, body: { events: [{ type: 'stage_start', payload: { stage: 'dev' } }] } });
        await call(h.base, 'POST', '/internal/runs/run_K8S_1/result', { token: file.callback.token, body: { output: { state: 'awaiting_gate', costTokens: 9, prUrl: 'https://github.com/acme/app/pull/2' } } });
        assert.deepStrictEqual(await running, { state: 'awaiting_gate', costTokens: 9, prUrl: 'https://github.com/acme/app/pull/2', stage: undefined });
        assert.deepStrictEqual(events, ['sandbox.created', 'stage_start']);
        await sbx.destroy();
        assert.deepStrictEqual(k.deleted, [`/apis/batch/v1/namespaces/aidlc/jobs/${name}`, `/api/v1/namespaces/aidlc/secrets/${name}`]);
    } finally { k.close(); }
});

it('sandbox(k8s-job): a pod that dies mid-run fails the run; a pod that never starts falls back (and says so)', async () => {
    const h = await harness(); const k = await startFakeK8s();
    try {
        const mk = () => new K8sJobSandboxProvider({ hub: h.app.hub, callbackBaseUrl: h.base, image: 'i', namespace: 'aidlc', apiBase: `http://127.0.0.1:${k.port}`, token: 'sa-token', pollMs: 40, startTimeoutMs: 400 });
        // (a) started, then OOM-killed → the run fails; it is NOT silently re-run somewhere else
        const a = await mk().create(k8sSpec('run_K8S_2'));
        const p = a.runJob!(k8sJob('run_K8S_2'), () => undefined);
        await until(async () => k.secrets[k8sName('run_K8S_2')], 5000, 'secret');
        await sleep(120); k.podPhase = 'Failed';
        await assert.rejects(p, (e: Error) => !(e instanceof SandboxStartError) && /stopped unexpectedly/.test(e.message));
        // (a2) the pod is evicted/deleted mid-run and the Job gives up → the run fails (it does not hang)
        k.podPhase = 'Running';
        const a2 = (await mk().create(k8sSpec('run_K8S_2b'))).runJob!(k8sJob('run_K8S_2b'), () => undefined);
        await until(async () => k.secrets[k8sName('run_K8S_2b')], 5000, 'secret');
        await sleep(120); k.noPods = true; k.jobFailed = 'BackoffLimitExceeded';
        await assert.rejects(a2, (e: Error) => !(e instanceof SandboxStartError) && /stopped unexpectedly \(BackoffLimitExceeded/.test(e.message));
        k.noPods = false; k.jobFailed = undefined;
        // (b) image can't be pulled → SandboxStartError → fallback provider runs it, with an event
        k.podPhase = 'Pending'; k.podWaiting = 'ImagePullBackOff';
        await assert.rejects((await mk().create(k8sSpec('run_K8S_3'))).runJob!(k8sJob('run_K8S_3'), () => undefined), (e: Error) => e instanceof SandboxStartError && /ImagePullBackOff/.test(e.message));
        // (c) the API refuses (RBAC missing) → same path, via the Fallback wrapper to the process sandbox
        k.rejectJobs = 403;
        const fb = new FallbackSandboxProvider(mk(), new ProcessSandboxProvider({ hub: h.app.hub, callbackBaseUrl: h.base }));
        const sbx = await fb.create(k8sSpec('run_K8S_4'));
        const seen: Array<[string, any]> = [];
        const out = await sbx.runJob!(k8sJob('run_K8S_4'), (t, pl) => { seen.push([t, pl]); });
        await sbx.destroy();
        assert.strictEqual(out.state, 'awaiting_gate');
        assert.strictEqual(seen[0][0], 'sandbox.fallback'); assert.match(seen[0][1].reason, /could not create the run's Job \(403\)/);
        assert.ok(seen.some(([t]) => t === 'stage_done'), 'the run really executed on the fallback');
    } finally { k.close(); }
});
