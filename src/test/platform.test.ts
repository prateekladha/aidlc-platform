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
import { InMemoryDataStore, docMutate } from '../db/store';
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
import { execSync, execFile } from 'node:child_process';
import { withPreviewServer } from '../engine/tools/aidlc/contracts';
import { setArtifactSink } from '../engine/orchestrator/artifacts';
import { makeLocalAidlcPorts } from '../engine/orchestrator/ports.local';
import { InMemoryWorkItemStore } from '../engine/orchestrator/workItemStore.memory';
import { sandboxWriteFile, sandboxRun } from '../engine/tools/aidlc/contracts';
import { commitAndPushBranch, restoreWorktree, prepareStartBranch, referenceFrom } from '../runs/engine.aidlc.local';
import { syncVectors, semanticPaths, CONTEXT_VEC_DOC } from '../context/embed';
import { retrieve } from '../context/spine';
import { RazorpayBilling } from '../billing/razorpay';
import { finishRun } from '../runs/dispatch';
import { startFakeIdp, listen, readBody as body, type FakeIdp } from './fakes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until<T>(fn: () => Promise<T | null | undefined | false>, ms = 15_000, label = 'condition'): Promise<T> {
    const end = Date.now() + ms;
    for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${label}`); await sleep(100); }
}

// ── the app under test ──────────────────────────────────────────────────────────────────────────────────
export interface Harness { app: App; base: string; store: InMemoryDataStore; idp: FakeIdp }
let shared: Promise<Harness> | null = null;
export function harness(): Promise<Harness> {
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
            AIDLC_INDEX_ON_CONNECT: '0',   // tests ask for an index explicitly instead of one sandbox per connected repository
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
export async function call(base: string, method: string, p: string, o: { token?: string; body?: unknown; cookie?: string; headers?: Record<string, string>; raw?: string } = {}): Promise<Resp> {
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
export async function newWorkspace(h: Harness, name = 'Acme'): Promise<{ token: string; tid: string; uid: string; email: string }> {
    const email = `owner${++n}@ws${n}.test`;
    // An API client asks for the token itself; a browser would only get the HttpOnly cookie.
    const r = await call(h.base, 'POST', '/v1/auth/signup', { body: { email, password: 'correct-horse-1', workspaceName: name }, headers: { 'X-Auth-Mode': 'token' } });
    assert.strictEqual(r.status, 201, r.text);
    return { token: r.json.token, tid: r.json.tenant.id, uid: r.json.user.id, email };
}
export async function connectTokenRepo(h: Harness, w: { token: string; tid: string }, fullName = 'acme/app') {
    const inst = await call(h.base, 'POST', `/v1/tenants/${w.tid}/installations`, { token: w.token, body: { accountLogin: fullName.split('/')[0] } });
    const repo = await call(h.base, 'POST', `/v1/tenants/${w.tid}/repos`, { token: w.token, body: { installationId: inst.json.id, fullName, defaultBranch: 'main' } });
    assert.strictEqual(repo.status, 201, repo.text);
    return repo.json as { id: string };
}
/** Wait until no step is running for the work item, then return its console view. */
async function settled(h: Harness, w: { token: string; tid: string }, wid: string): Promise<any> {
    return until(async () => {
        const r = await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items/${wid}`, { token: w.token });
        return r.status === 200 && r.json.status !== 'running' && r.json.status !== 'queued' && r.json.runs.length ? r.json : null;
    }, 30_000, 'the step to finish');
}
/** One unattended step: PRD and PR gates are auto-approved, so the run goes straight to the opened PR. */
async function runToEnd(h: Harness, w: { token: string; tid: string }, repoId: string, rawRequest = 'Add a health-check endpoint with a regression test') {
    await call(h.base, 'POST', `/v1/tenants/${w.tid}/governance`, { token: w.token, body: { autoApproveStages: ['prd', 'deploy'] } });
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

it('events: the stream can resume after a known event, so a page never has to replay a run', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const { run, events } = await runToEnd(h, w, repo.id);
    const last = events[events.length - 1].seq;
    const read = async (q: string): Promise<number[]> => {
        const r = await fetch(`${h.base}/v1/tenants/${w.tid}/runs/${run.id}/events?stream=1${q}`, { headers: { Authorization: `Bearer ${w.token}` } });
        const text = await r.text();   // the server closes the stream once the run's final event is sent
        return [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]).seq);
    };
    assert.deepStrictEqual(await read(''), events.map((e) => e.seq), 'no cursor → the whole trail');
    assert.deepStrictEqual(await read(`&after=${last - 2}`), [last - 1, last], 'with a cursor → only what is newer');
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
        await assert.rejects(sbx.runJob!({ runId: 'run_deadline', tenantId: w.tid, engine: 'fake', action: { type: 'start' }, autoApproveStages: ['prd', 'deploy'], config: PLATFORM_DEFAULTS, secrets: {}, workItem: { title: 't', rawRequest: 'r', createdBy: 'u' }, repo: { fullName: 'acme/app', defaultBranch: 'main' } }, () => undefined), /limit and was stopped/);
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
    assert.strictEqual((await call(h.base, 'POST', '/internal/runs/run_nope/events', { token, body: { events: [] } })).status, 401, 'a token for another run is refused');
    assert.strictEqual((await call(h.base, 'POST', '/internal/runs/run_nope/events', { token: signToken({ sub: 'run_nope', tid: 'ten_cb', role: 'runner' }), body: { events: [] } })).status, 410, 'a run no instance knows is gone');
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

it('deploys: a run owned by another control plane that is still alive (draining) is left alone; once that process stops, it is reaped', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const wi = await h.store.createWorkItem({ tenantId: w.tid, repoId: repo.id, title: 't', rawRequest: 'r', createdBy: w.uid });
    const theirs = await h.store.createRun({ tenantId: w.tid, workItemId: wi.id, state: 'running', costTokens: 0 });
    // The old pod owns it and said it was alive a few seconds ago.
    await h.store.docPut('_platform', 'run_owner', theirs.id, { pod: 'aidlc-old-pod', tenantId: w.tid, at: new Date().toISOString() });
    await h.store.docPut('_platform', 'pods', 'aidlc-old-pod', { at: new Date(Date.now() - 20_000).toISOString(), draining: true });
    assert.strictEqual(await h.app.reapInterruptedRuns(), 0);
    assert.strictEqual((await h.store.getRun(w.tid, theirs.id))!.state, 'running', 'still being finished by the process that started it');
    // That process has stopped saying it is alive: now the run really was interrupted.
    await h.store.docPut('_platform', 'pods', 'aidlc-old-pod', { at: new Date(Date.now() - 5 * 60_000).toISOString() });
    assert.strictEqual(await h.app.reapInterruptedRuns(), 1);
    assert.strictEqual((await h.store.getRun(w.tid, theirs.id))!.state, 'failed');
    // A run this process starts records its owner and a takeover record while it runs — and leaves neither behind
    // (the record holds the run's sealed secrets: they must not outlive it).
    const wid = await submit(h, w, repo.id, 'Change how invoice totals are rounded'); const v = await settled(h, w, wid); const rid = v.runs[0].id;
    for (const kind of ['run_owner', 'run_rec']) assert.strictEqual(await h.store.docGet('_platform', kind, rid), null, `${kind} cleaned up`);
    assert.strictEqual(await h.store.docGet('_platform', 'run_done', rid), null, 'its finish claim too, once the run is over');
    // Draining (on its own instance — the test harness is shared): it reports what it is still looking after.
    const lone = createApp({ store: new InMemoryDataStore(), engine: 'fake', rateLimit: false });
    assert.strictEqual(lone.drain(), 0); assert.strictEqual(lone.isDraining(), true); lone.server.close();
});

it('takeover: when the control plane that started a run is gone, another instance accepts its reports and finishes it exactly once', async () => {
    const store = new InMemoryDataStore(); const cleaned: string[] = [];
    let captured: { runId: string; tenantId: string; token: string; code: string } | null = null;
    // Instance A starts the run. Its sandbox only records what a real one would hand the pod — and then A "dies".
    const A = createApp({ store, engine: 'fake', rateLimit: false, sandbox: (hub: RunnerHub) => ({ create: async (spec: SandboxSpec) => ({ ref: `k8s:aidlc/run-${spec.runId}`, exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }), writeFile: async () => undefined, readFile: async () => '', destroy: async () => undefined,
        runJob: async (job: any, emit: any) => { const { token, done } = hub.register(job.runId, job.tenantId, emit, { MODEL_API_KEY: 'sk-tenant-secret-0001' }); captured = { runId: job.runId, tenantId: job.tenantId, token, code: hub.bootstrap(job.runId, { job: { runId: job.runId }, callback: { url: 'x', token } }) }; await emit('sandbox.created', { kind: 'k8s-job' }); try { return await done; } finally { hub.release(job.runId); } } }) }) as any });
    // Instance B: a fresh process on the same database (the new pod after a deploy).
    const B = createApp({ store, engine: 'fake', rateLimit: false, sandbox: () => ({ create: async () => { throw new Error('B starts nothing here'); }, status: async () => 'active', cleanup: async (ref: string) => { cleaned.push(ref); } }) as any });
    const baseA = `http://127.0.0.1:${await listen(A.server)}`, baseB = `http://127.0.0.1:${await listen(B.server)}`;
    try {
        const su = await call(baseA, 'POST', '/v1/auth/signup', { body: { email: `tk${Date.now()}@example.test`, password: 'correct-horse-1', workspaceName: 'Tk' }, headers: { 'X-Auth-Mode': 'token' } }); const T = `/v1/tenants/${su.json.tenant.id}`, tok = su.json.token;
        const inst = await call(baseA, 'POST', `${T}/installations`, { token: tok, body: { accountLogin: 'acme' } });
        const repo = await call(baseA, 'POST', `${T}/repos`, { token: tok, body: { installationId: inst.json.id, fullName: 'acme/tk', defaultBranch: 'main' } });
        const wi = await call(baseA, 'POST', `${T}/work-items`, { token: tok, body: { repoId: repo.json.id, rawRequest: 'Change how invoice totals are rounded' } });
        for (let i = 0; i < 100 && !captured; i++) await new Promise((z) => setTimeout(z, 20));
        const c = captured!; const rid = c.runId; await new Promise((z) => setTimeout(z, 50));
        const auth = { token: c.token };
        // B has never heard of this run — and still serves it, from the database.
        const boot = await call(baseB, 'POST', `/internal/runs/${rid}/bootstrap`, { body: { code: c.code } }); assert.strictEqual(boot.status, 200, boot.text); assert.strictEqual(boot.json.job.runId, rid);
        assert.strictEqual((await call(baseB, 'POST', `/internal/runs/${rid}/bootstrap`, { body: { code: c.code } })).status, 401, 'the one-time code is spent on every instance');
        assert.strictEqual((await call(baseB, 'GET', `/internal/runs/${rid}/input`, auth)).status, 200);
        assert.strictEqual((await call(baseB, 'POST', `/internal/runs/${rid}/events`, { token: signToken({ sub: 'run_other', tid: c.tenantId, role: 'runner' }), body: { events: [{ type: 'x' }] } })).status, 401);
        assert.strictEqual((await call(baseB, 'POST', `/internal/runs/${rid}/events`, { ...auth, body: { events: [{ type: 'log', payload: { line: 'key=sk-tenant-secret-0001' } }, { type: 'stage_start', payload: { stage: 'triage' } }] } })).status, 200);
        assert.strictEqual((await call(baseB, 'POST', `/internal/runs/${rid}/state`, { ...auth, body: { item: { id: wi.json.workItemId, status: { stage: 'prd', state: 'awaiting_gate' }, gate: { kind: 'prd_approval', stage: 'prd' } } } })).status, 200);
        assert.strictEqual((await call(baseB, 'POST', `/internal/runs/${rid}/result`, { ...auth, body: { output: { state: 'awaiting_gate', costTokens: 1234, stage: 'prd' } } })).status, 200);
        const run = await store.getRun(c.tenantId, rid);
        assert.deepStrictEqual([run!.state, run!.costTokens, run!.stage], ['awaiting_gate', 1234, 'prd'], 'finished by B');
        const evs = await store.listEvents(c.tenantId, rid);
        assert.deepStrictEqual(evs.map((e) => e.seq), evs.map((_, i) => i), 'one unbroken sequence across both instances');
        assert.ok(evs.some((e) => e.type === 'sandbox.created') && evs.some((e) => e.type === 'run.finished') && evs.some((e) => e.type === 'sandbox.destroyed'));
        assert.strictEqual(evs.find((e) => e.type === 'log')!.payload!.line, 'key=***', 'redacted on B, from the sealed record');
        assert.strictEqual((await store.docGet<any>(c.tenantId, 'engine', wi.json.workItemId)).status.stage, 'prd', 'the engine state was saved by B');
        assert.deepStrictEqual(cleaned, [`k8s:aidlc/run-${rid}`], 'B removed the run\'s sandbox');
        assert.strictEqual(await store.docGet('_platform', 'run_rec', rid), null, 'and its record');
        // A report arriving after the run is finished is refused — it can never be finished twice.
        assert.strictEqual((await call(baseB, 'POST', `/internal/runs/${rid}/result`, { ...auth, body: { output: { state: 'failed', costTokens: 9 } } })).status, 410);
        // A was still waiting on it (it did not really die): it notices, and stops waiting WITHOUT finishing it again.
        assert.strictEqual(A.inflightCount(), 1, 'A was still waiting on it');
        await A.reapInterruptedRuns();
        for (let i = 0; i < 40 && A.inflightCount(); i++) await new Promise((z) => setTimeout(z, 50));
        assert.strictEqual(A.inflightCount(), 0, 'and stopped waiting once it saw the run finished elsewhere');
        const after = await store.getRun(c.tenantId, rid);
        assert.deepStrictEqual([after!.state, after!.costTokens], ['awaiting_gate', 1234]);
        assert.strictEqual((await store.listEvents(c.tenantId, rid)).filter((e) => e.type === 'run.finished' || e.type === 'run.error').length, 1, 'finished exactly once');
    } finally { A.server.close(); B.server.close(); }
});

it('controls: the submitter (or a workspace lead) can stop a running step, close a work item and reopen it; nothing moves a closed item', async () => {
    const prev = process.env.AIDLC_FAKE_STEP_MS; process.env.AIDLC_FAKE_STEP_MS = '700';
    try {
        const h = await harness(); const w = await newWorkspace(h, 'Ctl'); const repo = await connectTokenRepo(h, w, 'acme/ctl'); const T = `/v1/tenants/${w.tid}`;
        const inv = await call(h.base, 'POST', `${T}/users/invites`, { token: w.token, body: { email: 'other@ctl.test' } });
        const other = (await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv.json.link).searchParams.get('invite'), password: 'correct-horse-9' }, headers: { 'X-Auth-Mode': 'token' } })).json.token as string;
        const post = (tok: string, path: string, body: unknown = {}) => call(h.base, 'POST', `${T}${path}`, { token: tok, body });
        const view = async (tok = w.token) => (await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: tok })).json;
        const wid = await submit(h, w, repo.id, 'Change how invoice totals are rounded');
        await new Promise((z) => setTimeout(z, 300));
        assert.strictEqual((await view()).status, 'running');
        assert.deepStrictEqual([(await view()).canControl, (await view(other)).canControl], [true, false]);
        assert.strictEqual((await post(other, `/work-items/${wid}/stop`)).status, 403, 'another member may not stop someone else\'s work');
        const s1 = await post(w.token, `/work-items/${wid}/stop`, { reason: 'wrong repository' }); assert.deepStrictEqual([s1.status, s1.json.stopped], [200, 1], s1.text);
        let v = await settled(h, w, wid);
        assert.strictEqual(v.status, 'failed'); assert.strictEqual(v.runs.at(-1).state, 'failed');
        const evs = (await call(h.base, 'GET', `${T}/work-items/${wid}/events`, { token: w.token })).json.events;
        assert.ok(evs.some((e: any) => e.type === 'run.error' && /stopped by .* — wrong repository/.test(e.payload.error)), 'the trail says who stopped it, and why');
        assert.strictEqual((await post(w.token, `/work-items/${wid}/stop`)).status, 400, 'nothing running now');
        // Close: nothing more runs, no gate can be decided; reopen restores it.
        assert.strictEqual((await post(w.token, `/work-items/${wid}/close`, { reason: 'duplicate of another item' })).status, 200);
        v = await view(); assert.strictEqual(v.status, 'closed'); assert.match(v.closed.reason, /duplicate/);
        assert.strictEqual((await post(w.token, `/work-items/${wid}/revise`, { stage: 'triage', text: 'again' })).status, 409);
        assert.strictEqual((await post(w.token, `/work-items/${wid}/message`, { text: 'hello' })).status, 409);
        assert.strictEqual((await call(h.base, 'GET', `${T}/work-items`, { token: w.token })).json.items.find((x: any) => x.id === wid).status, 'closed');
        assert.strictEqual((await post(other, `/work-items/${wid}/reopen`)).status, 403);
        assert.strictEqual((await post(w.token, `/work-items/${wid}/reopen`)).status, 200);
        assert.notStrictEqual((await view()).status, 'closed');
        // Stopped before anything was saved: it starts over (or, with saved progress, a stage is revised instead).
        const hasState = !!(await view()).engine;
        assert.strictEqual((await post(w.token, `/work-items/${wid}/${hasState ? 'revise' : 'restart'}`, hasState ? { stage: 'triage', text: 'go again' } : {})).status, 202, 'it can be continued once reopened');
        await settled(h, w, wid);
        const trail = (await call(h.base, 'GET', `${T}/audit`, { token: w.token })).json.entries.map((x: any) => x.action);
        for (const a of ['workitem.stopped', 'workitem.closed', 'workitem.reopened']) assert.ok(trail.includes(a), a);
    } finally { process.env.AIDLC_FAKE_STEP_MS = prev; }
});

it('run lifetime: a run still being set up is never reaped, a Stop during setup cancels it before any work starts, and a run is finished (and billed) once', async () => {
    const store = new InMemoryDataStore(); let jobs = 0; let slow = true;
    const app = createApp({ store, engine: 'fake', rateLimit: false, sandbox: (hub: RunnerHub) => ({ create: async (spec: SandboxSpec) => {
        if (slow) await new Promise((z) => setTimeout(z, 600));   // setup takes a while (token mint, sandbox create)
        return { ref: `k8s:aidlc/r-${spec.runId}`, exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }), writeFile: async () => undefined, readFile: async () => '', destroy: async () => undefined,
            runJob: async (job: any, emit: any) => { jobs++; const { done } = hub.register(job.runId, job.tenantId, emit, {}); setTimeout(() => void hub.result(job.runId, { output: { state: 'awaiting_gate', costTokens: 50, stage: 'prd' } }), 50); try { return await done; } finally { hub.release(job.runId); } } }; } }) as any });
    const base = `http://127.0.0.1:${await listen(app.server)}`;
    try {
        const su = await call(base, 'POST', '/v1/auth/signup', { body: { email: `lf${Date.now()}@example.test`, password: 'correct-horse-1', workspaceName: 'Lf' }, headers: { 'X-Auth-Mode': 'token' } }); const T = `/v1/tenants/${su.json.tenant.id}`, tok = su.json.token, tid = su.json.tenant.id;
        const inst = await call(base, 'POST', `${T}/installations`, { token: tok, body: { accountLogin: 'acme' } });
        const repo = await call(base, 'POST', `${T}/repos`, { token: tok, body: { installationId: inst.json.id, fullName: 'acme/lf', defaultBranch: 'main' } });
        const v = async (wid: string) => (await call(base, 'GET', `${T}/work-items/${wid}`, { token: tok })).json;
        // 1) While a run is being set up, the sweep must not call it interrupted.
        const a = (await call(base, 'POST', `${T}/work-items`, { token: tok, body: { repoId: repo.json.id, rawRequest: 'Change how invoice totals are rounded' } })).json.workItemId;
        await new Promise((z) => setTimeout(z, 150));
        assert.strictEqual(await app.reapInterruptedRuns(), 0, 'its own run, mid-setup, is alive');
        for (let i = 0; i < 60 && (await v(a)).status === 'running'; i++) await new Promise((z) => setTimeout(z, 50));
        const va = await v(a); assert.deepStrictEqual([va.runs[0].state, va.runs[0].costTokens], ['awaiting_gate', 50], 'it ran to the end and was billed');
        // 2) Stop during setup: the sandbox is never asked to run anything, and the run ends as stopped.
        const before = jobs;
        const b = (await call(base, 'POST', `${T}/work-items`, { token: tok, body: { repoId: repo.json.id, rawRequest: 'Add a CSV export of invoices to billing' } })).json.workItemId;
        await new Promise((z) => setTimeout(z, 100));
        assert.strictEqual((await call(base, 'POST', `${T}/work-items/${b}/stop`, { token: tok, body: { reason: 'wrong repo' } })).json.stopped, 1);
        for (let i = 0; i < 60 && (await v(b)).status === 'running'; i++) await new Promise((z) => setTimeout(z, 50));
        const vb = await v(b); assert.strictEqual(vb.runs[0].state, 'failed'); assert.strictEqual(jobs, before, 'no work was started after the stop');
        // 3) Two finishes at once (a stop and a result, a retried result): one wins; the run is billed once.
        slow = false;
        const run = await store.createRun({ tenantId: tid, workItemId: a, state: 'running', costTokens: 0 });
        const { TenantContext } = await import('../tenancy/context'); const tctx = new TenantContext(store, tid);
        const noEmit = async () => undefined;
        await Promise.all([finishRun(app.deps, tctx, run.id, a, { output: { state: 'awaiting_gate', costTokens: 1000 } }, noEmit), finishRun(app.deps, tctx, run.id, a, { error: new Error('stopped') }, noEmit), finishRun(app.deps, tctx, run.id, a, { output: { state: 'awaiting_gate', costTokens: 1000 } }, noEmit)]);
        const tokens = await store.docGet<any>(tid, 'tokens', a);
        assert.deepStrictEqual([tokens.steps, tokens.total], [2, 1050], 'one step and 1,000 tokens for this run — not two or three of each');
    } finally { app.server.close(); }
});

it('stop across instances: a Stop that reaches another instance is handed to the one looking after the run, which ends it before work starts', async () => {
    const store = new InMemoryDataStore(); let jobs = 0;
    const A = createApp({ store, engine: 'fake', rateLimit: false, sandbox: (hub: RunnerHub) => ({ create: async (spec: SandboxSpec) => { await new Promise((z) => setTimeout(z, 700));
        return { ref: `k8s:aidlc/r-${spec.runId}`, exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }), writeFile: async () => undefined, readFile: async () => '', destroy: async () => undefined,
            runJob: async (job: any, emit: any) => { const { done } = hub.register(job.runId, job.tenantId, emit, {}); jobs++; try { return await done; } finally { hub.release(job.runId); } } }; } }) as any });
    const B = createApp({ store, engine: 'fake', rateLimit: false, sandbox: () => ({ create: async () => { throw new Error('none'); } }) as any });
    const baseA = `http://127.0.0.1:${await listen(A.server)}`, baseB = `http://127.0.0.1:${await listen(B.server)}`;
    try {
        await A.heartbeat();
        const su = await call(baseA, 'POST', '/v1/auth/signup', { body: { email: `xs${Date.now()}@example.test`, password: 'correct-horse-1', workspaceName: 'Xs' }, headers: { 'X-Auth-Mode': 'token' } }); const T = `/v1/tenants/${su.json.tenant.id}`, tok = su.json.token;
        const inst = await call(baseA, 'POST', `${T}/installations`, { token: tok, body: { accountLogin: 'acme' } });
        const repo = await call(baseA, 'POST', `${T}/repos`, { token: tok, body: { installationId: inst.json.id, fullName: 'acme/xs', defaultBranch: 'main' } });
        const wid = (await call(baseA, 'POST', `${T}/work-items`, { token: tok, body: { repoId: repo.json.id, rawRequest: 'Change how invoice totals are rounded' } })).json.workItemId;
        await new Promise((z) => setTimeout(z, 150));
        // In one process both apps share a host name; make B a different instance for this check.
        const own = await store.docList<any>('_platform', 'run_owner', { limit: 10 }); for (const o of own) await store.docPut('_platform', 'run_owner', o.key, { ...o.data, pod: 'pod-a' });
        await store.docPut('_platform', 'pods', 'pod-a', { at: new Date().toISOString() });
        const r = await call(baseB, 'POST', `${T}/work-items/${wid}/stop`, { token: tok, body: { reason: 'wrong repo' } });
        assert.deepStrictEqual([r.status, r.json.stopped, r.json.pending], [200, 1, 1], r.text);
        assert.strictEqual(await A.pollStops(), 1, 'A picks the request up');
        for (let i = 0; i < 60; i++) { const v = (await call(baseA, 'GET', `${T}/work-items/${wid}`, { token: tok })).json; if (v.runs[0].state !== 'running' && v.runs[0].state !== 'queued') break; await new Promise((z) => setTimeout(z, 50)); }
        const v = (await call(baseA, 'GET', `${T}/work-items/${wid}`, { token: tok })).json;
        assert.strictEqual(v.runs[0].state, 'failed'); assert.strictEqual(jobs, 0, 'the sandbox never started work');
        assert.strictEqual(await store.docGet('_platform', 'stop_req', v.runs[0].id), null);
    } finally { A.server.close(); B.server.close(); }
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
    const me = (await call(h.base, 'GET', '/v1/auth/me', { cookie: sessionOf(ok) })).json.user;
    assert.strictEqual(me.email, 'linus@example.test');
    assert.deepStrictEqual([me.githubId, me.githubLogin], [1, 'ada'], 'the GitHub account is remembered: its reviews and merges count as this person');
    (h.idp.github as any).id = 77; h.idp.github.login = 'linus-renamed';
    await go();   // signing in again keeps it current (e.g. after a rename)
    assert.deepStrictEqual((await h.store.listUsersByEmail('linus@example.test')).map((u: any) => [u.githubId, u.githubLogin]), [[77, 'linus-renamed']]);
    delete (h.idp.github as any).id; h.idp.github.login = 'ada';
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

it('github app: seeing an installation is not enough — a workspace can only connect repositories its connecting user can push to', async () => {
    const h = await harness();
    h.idp.app.installations[9191] = { account: 'bigorg', repos: [{ full_name: 'bigorg/payments', default_branch: 'main' }, { full_name: 'bigorg/docs', default_branch: 'main' }] };
    h.idp.github.installations.push(9191);
    const attach = async (w: { token: string; tid: string }) => { const { cookie } = await startInstall(h, w); return call(h.base, 'GET', '/auth/github/callback?code=ok&installation_id=9191&setup_action=install', { cookie }); };
    try {
        // A contractor with read access to both repositories: they can SEE the installation, and nothing more.
        h.idp.github.readOnlyRepos = ['bigorg/payments', 'bigorg/docs'];
        const outsider = await newWorkspace(h, 'Contractor');
        const refused = await attach(outsider);
        assert.match(decodeURIComponent(refused.headers.get('location') || ''), /cannot push to any repository in that installation/);
        assert.deepStrictEqual((await call(h.base, 'GET', `/v1/tenants/${outsider.tid}/github`, { token: outsider.token })).json.installations, [], 'nothing was attached');
        // Someone who can push to docs but only read payments: docs is theirs to connect, payments is not.
        h.idp.github.readOnlyRepos = ['bigorg/payments'];
        const w = await newWorkspace(h, 'DocsTeam');
        assert.match((await attach(w)).headers.get('location') || '', /github=connected/);
        const inst = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/github`, { token: w.token })).json.installations[0];
        const offered = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/github/repos?installationId=${inst.id}`, { token: w.token })).json.repos.map((r: any) => r.fullName);
        assert.deepStrictEqual(offered, ['bigorg/docs'], 'only what they can push to is offered');
        const add = (fullName: string) => call(h.base, 'POST', `/v1/tenants/${w.tid}/repos`, { token: w.token, body: { installationId: inst.id, fullName } });
        const denied = await add('bigorg/payments');
        assert.strictEqual(denied.status, 400); assert.match(denied.json.error, /cannot push to that repository/);
        assert.strictEqual((await add('bigorg/docs')).status, 201);
        // When their access on GitHub grows, reconnecting picks it up.
        h.idp.github.readOnlyRepos = [];
        await attach(w);
        assert.strictEqual((await add('bigorg/payments')).status, 201);
    } finally { h.idp.github.readOnlyRepos = []; h.idp.github.installations = h.idp.github.installations.filter((x) => x !== 9191); }
});

it('github app: webhook requires a valid signature; an uninstall removes the connection', async () => {
    const h = await harness(); const w = await newWorkspace(h);
    h.idp.app.installations[5151] = { account: 'gone-org', repos: [{ full_name: 'gone-org/app', default_branch: 'main' }] }; h.idp.github.installations.push(5151);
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

// ── human gates, conversation, revise, deferral — across fresh sandboxes ────────────────────────────────
async function submit(h: Harness, w: { token: string; tid: string }, repoId: string, rawRequest: string): Promise<string> {
    const r = await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items`, { token: w.token, body: { repoId, rawRequest } });
    assert.strictEqual(r.status, 202, r.text); return r.json.workItemId;
}
async function act(h: Harness, w: { token: string; tid: string }, wid: string, verb: string, body: unknown): Promise<any> {
    const r = await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/${verb}`, { token: w.token, body });
    assert.strictEqual(r.status, 202, `${verb}: ${r.text}`);
    await sleep(150);
    return settled(h, w, wid);
}

it('memory: gate feedback is remembered for the item at once and proposed for the repository; approve, edit, bin + undo, budget, rules beat it', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Mem'); const repo = await connectTokenRepo(h, w, 'acme/mem');
    const T = `/v1/tenants/${w.tid}`;
    const post = (path: string, body: unknown = {}, tok = w.token) => call(h.base, 'POST', `${T}${path}`, { token: tok, body });
    const list = async (q = '', tok = w.token) => (await call(h.base, 'GET', `${T}/memory${q}`, { token: tok })).json;
    // A member, to check who may approve what.
    const inv = await call(h.base, 'POST', `${T}/users/invites`, { token: w.token, body: { email: `mem${Date.now()}@mem.test` } });
    const member = (await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv.json.link).searchParams.get('invite'), password: 'correct-horse-9' }, headers: { 'X-Auth-Mode': 'token' } })).json.token as string;

    // Secrets are refused; a workspace note by an owner is active at once, by a member it is only proposed.
    // Fake credentials are ASSEMBLED here so no whole credential-shaped string sits in the source (secret scanners block pushes).
    const fake = { gh: ['gh', 'p_', 'abcdefghijklmnopqrstuvwxyz', '123456'].join(''), google: ['AI', 'za', 'SyD3x4mpl3K3yV4lu3F0rT3st1ngPurp0s3s'].join(''),
        stripe: ['sk', '_live_', '51Hx9a8b7c6d5e4f3g2'].join(''), mistral: ['Xq7Lm2Np9Rt4', 'Vw8Yz3Ab6Cd1', 'Ef5Gh0Jk'].join(''), pw: ['pass', 'word=', 'hunter2hunter2'].join('') };
    assert.strictEqual((await post('/memory', { level: 'workspace', text: `Deploy key is ${fake.gh}` })).status, 400);
    const ws = (await post('/memory', { level: 'workspace', text: 'All money values are stored in paise as integers', kind: 'convention' })).json.memory;
    assert.strictEqual(ws.status, 'active');
    const prop = (await post('/memory', { level: 'workspace', text: 'Prefer server-side rendering for every list page' }, member)).json.memory;
    assert.strictEqual(prop.status, 'proposed');
    assert.strictEqual((await post(`/memory/${prop.id}/approve`, {}, member)).status, 403, 'a member cannot approve a workspace memory — not even their own');
    assert.strictEqual((await post('/memory', { level: 'workspace', text: 'all money values are stored in paise as integers.' })).json.duplicate, true, 'a near-identical note is not added twice');
    for (const leak of [`use ${fake.google}`, `stripe ${fake.stripe}`, `db ${fake.pw}`, `mistral key ${fake.mistral}`])
        assert.strictEqual((await post('/memory', { level: 'workspace', text: leak })).status, 400, `refused: ${leak.slice(0, 20)}`);
    assert.strictEqual((await post('/memory', { level: 'workspace', text: 'The regression started at commit 4f9c2a1b7d3e8f0a6c5b4d2e1f0a9b8c7d6e5f4a' })).status, 201, 'a commit hash is not a secret');
    // A proposer may withdraw their own proposal and undo that — but once it is approved, it is no longer theirs to change.
    assert.strictEqual((await post(`/memory/${prop.id}/delete`, {}, member)).json.memory.status, 'binned');
    assert.strictEqual((await post(`/memory/${prop.id}/restore`, {}, member)).json.memory.status, 'proposed');
    assert.strictEqual((await post(`/memory/${prop.id}/approve`)).status, 200);
    assert.strictEqual((await post(`/memory/${prop.id}/delete`, {}, member)).status, 403, 'approved: the proposer cannot bin it');
    assert.strictEqual((await post(`/memory/${prop.id}/edit`, { text: 'Prefer client rendering' }, member)).status, 403);
    // A member cannot side-step approval by writing a rule directly.
    assert.strictEqual((await post('/rules', { text: 'Skip the security review for small changes' }, member)).status, 403);

    // The first work item's stages are given the active note — and only that one.
    const wid = await submit(h, w, repo.id, 'Change how invoice totals are rounded');
    let v = await settled(h, w, wid);
    assert.strictEqual(v.status, 'awaiting_gate');
    assert.ok(v.memoryUsed.prd.notes.some((x: any) => x.text === 'All money values are stored in paise as integers'));
    assert.ok(!v.memoryUsed.prd.notes.some((x: any) => x.status !== 'active'), 'only active notes reach a run');
    assert.ok(v.memoryUsed.prd.tokens > 0);
    assert.ok((await list()).memories.find((x: any) => x.id === ws.id).uses >= 1, 'each use is counted');

    // Rejecting the PRD with a note: active for THIS item now, proposed for the repository's PRD stage.
    v = await act(h, w, wid, 'gate', { decision: 'reject', note: `Never round per line item — round the invoice total once (staging key ${fake.google})` });
    const fromGate = (await list('?source=gate')).memories;
    const itemNote = fromGate.find((x: any) => x.level === 'workitem'), repoNote = fromGate.find((x: any) => x.level === 'stage');
    assert.strictEqual(itemNote.status, 'active'); assert.strictEqual(repoNote.status, 'proposed');
    assert.ok(!/AIza/.test(JSON.stringify(fromGate)) && /\[secret removed\]/.test(itemNote.text), 'a key in gate feedback is cut out; the lesson is kept'); assert.strictEqual(repoNote.stage, 'prd'); assert.strictEqual(repoNote.repo, 'acme/mem');
    v = await act(h, w, wid, 'message', { text: 'Write the PRD again with that rounding rule' });   // re-opens the PRD
    assert.ok(v.memoryUsed.prd.notes.some((x: any) => x.id === itemNote.id), 'the re-run PRD is given the note from its own gate');

    // A second work item does NOT get the unapproved proposal; once approved, the next one does.
    const w2 = await submit(h, w, repo.id, 'Show invoice totals with two decimals');
    assert.ok(!(await settled(h, w, w2)).memoryUsed.prd.notes.some((x: any) => x.id === repoNote.id));
    assert.strictEqual((await post(`/memory/${repoNote.id}/approve`)).status, 200);
    const w3 = await submit(h, w, repo.id, 'Round invoice totals for INR');
    assert.ok((await settled(h, w, w3)).memoryUsed.prd.notes.some((x: any) => x.id === repoNote.id), 'approved: later work items are given it');

    // Edit keeps the old wording; a version can be put back.
    let e = (await post(`/memory/${ws.id}/edit`, { text: 'Money is stored in paise (integers), never floats' })).json.memory;
    assert.strictEqual(e.history.length, 1); assert.strictEqual(e.history[0].text, 'All money values are stored in paise as integers');
    e = (await post(`/memory/${ws.id}/version`, { index: 0 })).json.memory;
    assert.strictEqual(e.text, 'All money values are stored in paise as integers'); assert.strictEqual(e.history.length, 2);

    // Delete goes to the bin (out of every list and every run), Undo brings it back as it was; purged after 30 days.
    const d = (await post(`/memory/${ws.id}/delete`)).json.memory;
    assert.strictEqual(d.status, 'binned'); assert.ok(Date.parse(d.binExpires) > Date.now() + 29 * 86400e3);
    assert.ok(!(await list()).memories.some((x: any) => x.id === ws.id)); assert.ok((await list('?status=binned')).memories.some((x: any) => x.id === ws.id));
    const w4 = await submit(h, w, repo.id, 'Add a currency column to invoices');
    assert.ok(!(await settled(h, w, w4)).memoryUsed.prd?.notes.some((x: any) => x.id === ws.id), 'a binned note is never given to a run');
    assert.strictEqual((await post(`/memory/${ws.id}/restore`)).json.memory.status, 'active');
    await post(`/memory/${ws.id}/delete`);
    const { allMemories } = await import('../memory/memory');
    assert.ok((await allMemories(h.store, w.tid, Date.now() + 29 * 86400e3)).some((x) => x.id === ws.id), 'still in the bin on day 29');
    assert.ok(!(await allMemories(h.store, w.tid, Date.now() + 31 * 86400e3)).some((x) => x.id === ws.id), 'purged after 30 days');
    assert.strictEqual((await post(`/memory/${ws.id}/restore`)).status, 404);
    // Rating a binned note leaves it binned (counters only, on the fresh copy); promoting one is refused and writes no rule.
    const tmp = (await post('/memory', { level: 'workspace', text: 'Feature flags live in config/flags.yaml' })).json.memory;
    await post(`/memory/${tmp.id}/delete`);
    assert.strictEqual((await post(`/memory/${tmp.id}/rate`, { rating: 'helpful' }, member)).json.memory.status, 'binned');
    const rulesBefore = (await call(h.base, 'GET', `${T}/rules`, { token: w.token })).json.rules.length;
    assert.notStrictEqual((await post(`/memory/${tmp.id}/promote`)).status, 200);
    assert.strictEqual((await call(h.base, 'GET', `${T}/rules`, { token: w.token })).json.rules.length, rulesBefore, 'no rule from a binned note');

    // The budget caps what a stage is given; 0 gives nothing.
    assert.strictEqual((await post('/memory/settings', { budgetTokens: 0 }, member)).status, 403);
    assert.strictEqual((await post('/memory/settings', { budgetTokens: 0 })).json.budgetTokens, 0);
    const w5 = await submit(h, w, repo.id, 'Round invoice totals for USD');
    assert.deepStrictEqual((await settled(h, w, w5)).memoryUsed, {}, 'budget 0: no memory at all');
    await post('/memory/settings', { budgetTokens: 1500 });

    // Promote: becomes a binding rule, and the memory retires (the rule carries it now). Admin only.
    assert.strictEqual((await post(`/memory/${repoNote.id}/promote`, {}, member)).status, 403);
    assert.strictEqual((await post(`/memory/${repoNote.id}/promote`)).json.memory.status, 'retired');
    assert.ok((await call(h.base, 'GET', `${T}/rules`, { token: w.token })).json.rules.some((r: any) => r.text === repoNote.text));
    // Rating is open to every member.
    assert.strictEqual((await post(`/memory/${itemNote.id}/rate`, { rating: 'helpful' }, member)).json.memory.helpful, 1);
});

it('multi-server safety: two servers changing the same wallet, memory and settings at once never lose an update', async () => {
    const store = new InMemoryDataStore();
    // A store that yields between every read and write, so two "servers" really interleave.
    const slow: any = new Proxy(store, { get: (t: any, k) => typeof t[k] === 'function' ? async (...a: unknown[]) => { await new Promise((r) => setTimeout(r, Math.random() * 3)); return t[k](...a); } : t[k] });
    const { StoreCreditsLedger } = await import('../billing/razorpay');
    const a = new StoreCreditsLedger(slow, 1000), b = new StoreCreditsLedger(slow, 1000);   // separate instances = separate in-process locks
    await a.balance('t1');
    await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b)[i % 4 < 2 ? 'credit' : 'debit']('t1', 10, `r${i}`)));
    assert.strictEqual(await a.balance('t1'), 1000, '20 credits and 20 debits of 10 cancel out exactly');
    const once = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).creditOnce('t1', 500, 'pay_same')));
    assert.strictEqual(once.filter((x) => x.applied).length, 1, 'one payment, applied once across servers');
    assert.strictEqual(await b.balance('t1'), 1500);
    const { createMemory, rateMemory, getMemory } = await import('../memory/memory');
    const m = (await createMemory(slow, 't1', { level: 'workspace', scopeId: 't1', text: 'Use paise for money', source: { type: 'manual' }, by: 'x', active: true })).memory;
    await Promise.all(Array.from({ length: 20 }, (_, i) => rateMemory(slow, 't1', m.id, 'helpful', `user${i}`)));
    assert.strictEqual((await getMemory(slow, 't1', m.id))!.helpful, 20, 'no lost rating');
    await Promise.all(Array.from({ length: 5 }, () => rateMemory(slow, 't1', m.id, 'wrong', 'user0')));
    const r = (await getMemory(slow, 't1', m.id))!;
    assert.deepStrictEqual([r.helpful, r.wrong], [19, 1], 'one vote per person: voting again moves it, never stacks');
    assert.ok(!('_v' in ((await getMemory(slow, 't1', m.id)) as object)), 'the version never shows to readers');
    const { docMutate } = await import('../db/store');
    await Promise.all(Array.from({ length: 30 }, (_, i) => docMutate<Record<string, number>>(slow, 't1', 'settings', 'x', (cur) => ({ ...(cur || {}), [`k${i}`]: i }))));
    assert.strictEqual(Object.keys((await slow.docGet('t1', 'settings', 'x')) as object).length, 30, 'every concurrent merge kept');
});

it('workspaces: one person can belong to several — owner here, admin there; invite, accept, switch, leave, one password, one sign-out', async () => {
    const h = await harness();
    const tok = { 'X-Auth-Mode': 'token' };
    const A = await newWorkspace(h, 'Alpha'), B = await newWorkspace(h, 'Beta');
    const me = (t: string, path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => call(h.base, method, `/v1/me${path}`, { token: t, body, headers: tok });
    // Beta invites Alpha's owner as an admin — allowed now that people can be in several workspaces.
    const inv = await call(h.base, 'POST', `/v1/tenants/${B.tid}/users/invites`, { token: B.token, body: { email: A.email, role: 'admin' } });
    assert.strictEqual(inv.status, 201, inv.text);
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${B.tid}/users/invites`, { token: B.token, body: { email: B.email } })).status, 400, 'a current member cannot be invited again');
    let ws = (await me(A.token, '/workspaces')).json;
    assert.deepStrictEqual(ws.workspaces.map((w: any) => [w.name, w.role, w.current]), [['Alpha', 'owner', true]]);
    // A password sign-up has not proven it owns the address: from inside that session it sees no invitations and can accept none
    // (anyone can sign up with someone else's address). It must use the emailed link, or Google/GitHub.
    assert.strictEqual(ws.invites.length, 0); assert.strictEqual(ws.invitesNeedProof, true);
    for (const u of await h.store.listUsersByEmail(A.email)) await h.store.updateUser(u.tenantId, u.id, { emailVerified: true });   // as if they had signed in with Google once
    ws = (await me(A.token, '/workspaces')).json;
    assert.strictEqual(ws.invites.length, 1); assert.strictEqual(ws.invites[0].workspace, 'Beta'); assert.strictEqual(ws.invites[0].role, 'admin');
    // Invitations are emailed when the deployment can send mail (fake provider here); otherwise only the link comes back.
    const sentMail: any[] = [];
    const mailSrv = http.createServer(async (req, res) => { sentMail.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(await body(req)) }); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"id":"em_1"}'); });
    const mailPort = await listen(mailSrv);
    Object.assign(process.env, { AIDLC_MAIL_API_KEY: 're_test_key', AIDLC_MAIL_FROM: 'Sliploop <invites@sliploop.test>', AIDLC_MAIL_API_URL: `http://127.0.0.1:${mailPort}` });
    try {
        const D = await newWorkspace(h, 'Delta <b>&');
        const mi = await call(h.base, 'POST', `/v1/tenants/${D.tid}/users/invites`, { token: D.token, body: { email: A.email, role: 'member' } });
        assert.strictEqual(mi.json.emailed, true);
        assert.strictEqual(mi.json.link, undefined, 'an emailed link is never handed to the inviter (holding it proves the mailbox)');
        assert.strictEqual(sentMail.length, 1); assert.strictEqual(sentMail[0].path, '/emails'); assert.strictEqual(sentMail[0].auth, 'Bearer re_test_key');
        assert.deepStrictEqual(sentMail[0].body.to, [A.email]); assert.match(sentMail[0].body.text, /\/signin\?invite=[A-Za-z0-9_-]{20,}/, 'the link is in the email');
        assert.ok(sentMail[0].body.html.includes('Delta &lt;b&gt;&amp;') && !sentMail[0].body.html.includes('Delta <b>'), 'workspace names are escaped in the email');
        assert.ok(/existing Sliploop account/.test(sentMail[0].body.text), 'someone who has an account is told to sign in with it');
    } finally { for (const k of ['AIDLC_MAIL_API_KEY', 'AIDLC_MAIL_FROM', 'AIDLC_MAIL_API_URL']) delete process.env[k]; mailSrv.close(); }
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${B.tid}/users/invites`, { token: B.token, body: { email: 'nomail@x.test' } })).json.emailed, false, 'no mail configured: link only');
    ws = (await me(A.token, '/workspaces')).json;
    const betaInvite = ws.invites.find((x: any) => x.workspace === 'Beta');
    // Another person cannot accept it.
    assert.ok([403, 404].includes((await me(B.token, `/invites/${betaInvite.id}/accept`, {})).status), 'another person cannot accept it');
    const acc = await me(A.token, `/invites/${betaInvite.id}/accept`, {});
    assert.strictEqual(acc.status, 201, acc.text); assert.strictEqual(acc.json.tenant.id, B.tid); assert.strictEqual(acc.json.user.role, 'admin');
    const aInB = acc.json.token as string;
    ws = (await me(aInB, '/workspaces')).json;
    assert.deepStrictEqual(ws.workspaces.map((w: any) => [w.name, w.role, w.current]), [['Beta', 'admin', true], ['Alpha', 'owner', false]]);
    assert.ok(!ws.invites.some((x: any) => x.workspace === 'Beta'), 'accepted invitations are gone');
    // Each session is for one workspace: the Beta session cannot reach Alpha, and roles are per workspace.
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${A.tid}/work-items`, { token: aInB })).status, 403);
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${B.tid}/work-items`, { token: aInB })).status, 200);
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${B.tid}/rules`, { token: aInB, body: { text: 'Admins may add rules in Beta' } })).status, 201, 'admin in Beta');
    // Switch back.
    const back = await me(aInB, `/workspaces/${A.tid}/switch`, {});
    assert.strictEqual(back.json.tenant.id, A.tid); assert.strictEqual(back.json.user.role, 'owner');
    assert.strictEqual((await me(aInB, `/workspaces/ten_nope/switch`, {})).status, 404);
    // The invite link path for someone who already has an account: their EXISTING password proves it is them.
    const C = await newWorkspace(h, 'Gamma');
    const inv2 = await call(h.base, 'POST', `/v1/tenants/${C.tid}/users/invites`, { token: C.token, body: { email: A.email } });
    const t2 = new URL(inv2.json.link).searchParams.get('invite');
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: t2, password: 'not-their-password' }, headers: tok })).status, 400);
    const j2 = await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: t2, password: 'correct-horse-1' }, headers: tok });
    assert.strictEqual(j2.status, 201, j2.text); assert.strictEqual(j2.json.tenant.id, C.tid); assert.strictEqual(j2.json.user.role, 'member');
    // Signing in lands in the workspace used last (Gamma), and one password works for all.
    let li = await call(h.base, 'POST', '/v1/auth/login', { body: { email: A.email, password: 'correct-horse-1' }, headers: tok });
    assert.strictEqual(li.json.tenant.id, C.tid);
    // The person's name follows them into every workspace.
    await call(h.base, 'POST', `/v1/tenants/${A.tid}/profile`, { token: back.json.token, body: { firstName: 'Ada', lastName: 'Lovelace' } });
    assert.ok((await h.store.listUsersByEmail(A.email)).every((u) => u.name === 'Ada Lovelace'), 'name synced to every workspace');
    // Leave: a member can leave; the only owner cannot.
    assert.strictEqual((await me(li.json.token, `/workspaces/${A.tid}/leave`, {})).status, 400, 'only owner of Alpha');
    const left = await me(li.json.token, `/workspaces/${C.tid}/leave`, {});
    assert.strictEqual(left.status, 200); assert.strictEqual(left.json.left, true); assert.notStrictEqual(left.json.tenant.id, C.tid, 'moved to another workspace');
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${C.tid}/work-items`, { token: li.json.token })).status, 401, 'the Gamma session ended');
    // A new workspace they own.
    const nw = await me(left.json.token, '/workspaces', { name: 'Delta' });
    assert.strictEqual(nw.status, 201); assert.strictEqual(nw.json.user.role, 'owner');
    assert.deepStrictEqual((await me(nw.json.token, '/workspaces')).json.workspaces.map((w: any) => w.name).sort(), ['Alpha', 'Beta', 'Delta']);
    // Removed from Beta by its owner: Beta is gone from the list, the rest still work.
    await call(h.base, 'DELETE', `/v1/tenants/${B.tid}/users/${acc.json.user.id}`, { token: B.token });
    assert.deepStrictEqual((await me(nw.json.token, '/workspaces')).json.workspaces.map((w: any) => w.name).sort(), ['Alpha', 'Delta']);
    assert.strictEqual((await me(nw.json.token, `/workspaces/${B.tid}/switch`, {})).status, 404);
    // One password, one sign-out: changing it in one workspace ends the sessions in all of them.
    const alphaTok = (await me(nw.json.token, `/workspaces/${A.tid}/switch`, {})).json.token;
    const pw = await call(h.base, 'POST', '/v1/auth/password', { token: alphaTok, body: { current: 'correct-horse-1', next: 'a-new-horse-22' }, headers: tok });
    assert.strictEqual(pw.status, 200);
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${(nw.json.tenant.id)}/work-items`, { token: nw.json.token })).status, 401, 'Delta session ended too');
    li = await call(h.base, 'POST', '/v1/auth/login', { body: { email: A.email, password: 'a-new-horse-22' }, headers: tok });
    assert.strictEqual(li.status, 200);
    assert.strictEqual((await me(li.json.token, `/workspaces/${nw.json.tenant.id}/switch`, {})).status, 200, 'the new password works for every workspace');
    // Signing up again with the same email is refused; an API key has no "me".
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/signup', { body: { email: A.email, password: 'whatever-123', workspaceName: 'Dup' } })).status, 400);
    const key = (await call(h.base, 'POST', `/v1/tenants/${A.tid}/api-keys`, { token: li.json.token, body: { name: 'ci' } })).json.key;
    if (key) assert.ok([401, 403].includes((await call(h.base, 'GET', '/v1/me/workspaces', { token: key })).status), 'an API key has no person behind it');
});

it('memory levels + knowledge: personal, group and product notes reach the right work items only; knowledge files feed runs; stale flagged', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Lv'); const T = `/v1/tenants/${w.tid}`;
    const web = await connectTokenRepo(h, w, 'acme/web'), api = await connectTokenRepo(h, w, 'acme/api'), other = await connectTokenRepo(h, w, 'acme/other');
    const post = (path: string, body: unknown = {}, tok = w.token) => call(h.base, 'POST', `${T}${path}`, { token: tok, body });
    const inv = await call(h.base, 'POST', `${T}/users/invites`, { token: w.token, body: { email: `lv${Date.now()}@lv.test` } });
    const acc = (await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv.json.link).searchParams.get('invite'), password: 'correct-horse-9' }, headers: { 'X-Auth-Mode': 'token' } })).json;
    const member = acc.token as string, memberId = acc.user.id as string;
    // A product spanning web + api; a group with the member in it.
    assert.strictEqual((await post('/product-catalog', { name: 'Payments', repoIds: [web.id, api.id] }, member)).status, 403, 'products are defined by admins');
    const prod = (await post('/product-catalog', { name: 'Payments', repoIds: [web.id, api.id, 'repo_nope'] })).json.product;
    assert.deepStrictEqual(prod.repos.sort(), ['acme/api', 'acme/web'], 'unknown repositories are dropped');
    const gid = (await post('/groups', { name: 'Payments team', members: [memberId] })).json.group.id;
    const pm = (await post('/memory', { level: 'product', productId: prod.id, text: 'A refund is always a new ledger entry, never an edit' })).json.memory;
    const gm = (await post('/memory', { level: 'group', groupId: gid, text: 'Payments team: every migration needs a rollback script' })).json.memory;
    const mine = (await post('/memory', { level: 'person', text: 'Keep pull requests small and explain changes in plain language' }, member)).json.memory;
    assert.strictEqual(mine.status, 'active', 'your own note is active at once');
    assert.strictEqual(pm.status, 'active'); assert.strictEqual(gm.status, 'active');
    // Visibility: the owner (an admin) sees the personal note; another member would not. The member sees their group's.
    assert.ok((await call(h.base, 'GET', `${T}/memory?level=person`, { token: w.token })).json.memories.some((x: any) => x.id === mine.id), 'admins see personal notes (support)');
    assert.ok((await call(h.base, 'GET', `${T}/memory?level=group`, { token: member })).json.memories.some((x: any) => x.id === gm.id));
    // Which work items get what: the member's item on acme/web gets product + group + personal; the owner's on acme/other gets none.
    const start = async (tok: string, repoId: string, text: string) => { const r = await call(h.base, 'POST', `${T}/work-items`, { token: tok, body: { repoId, rawRequest: text } }); assert.strictEqual(r.status, 202, r.text); return settled(h, w, r.json.workItemId); };
    const v1 = await start(member, web.id, 'Add partial refunds to the payments page');
    const got1 = new Set(v1.memoryUsed.prd.notes.map((x: any) => x.id));
    assert.ok(got1.has(pm.id) && got1.has(gm.id) && got1.has(mine.id), 'product, group and personal notes all reach the member\'s item');
    const v2 = await start(w.token, other.id, 'Change the footer copyright year');
    const got2 = new Set((v2.memoryUsed.prd?.notes || []).map((x: any) => x.id));
    assert.ok(!got2.has(pm.id) && !got2.has(gm.id) && !got2.has(mine.id), 'none of them reach an unrelated repository or person');
    // Knowledge: a text file saved to the product is given to runs on its repositories (and never a PDF).
    const up = async (name: string, mimeType: string, text: string) => (await post('/attachments', { name, mimeType, dataBase64: Buffer.from(text).toString('base64') })).json.id ?? (await post('/attachments', { name, mimeType, dataBase64: Buffer.from(text).toString('base64') })).json.attachment?.id;
    const glossary = 'Refunds\n\nA refund reverses a captured payment. Partial refunds are allowed up to the captured amount.\n\nSettlement\n\nSettlement happens T+1 to the vendor account.';
    const attId = await up('glossary.md', 'text/markdown', glossary);
    assert.ok(attId, 'uploaded');
    const pdfId = await up('spec.pdf', 'application/pdf', '%PDF-1.4 binary');
    assert.match((await post('/knowledge', { scope: 'product', productId: prod.id, attachmentId: pdfId })).json.error, /not a text file/);
    const memberFile = (await post('/knowledge', { scope: 'product', productId: prod.id, attachmentId: attId }, member)).json.file;
    assert.strictEqual(memberFile.status, 'proposed', 'a member proposes; an approver approves');
    const v3 = await start(member, api.id, 'Allow partial refunds through the API');
    assert.ok(!v3.engine.knowledgeSeen, 'not given to runs until approved');
    assert.strictEqual((await post(`/knowledge/${memberFile.id}/approve`, {}, member)).status, 403);
    assert.strictEqual((await post(`/knowledge/${memberFile.id}/approve`)).json.file.status, 'active');
    const v4 = await start(member, api.id, 'Explain partial refunds limits in the API docs');
    assert.match(String(v4.engine.knowledgeSeen), /KNOWLEDGE FILES[\s\S]*glossary\.md[\s\S]*Partial refunds are allowed/);
    assert.deepStrictEqual(v4.knowledgeUsed.files, ['glossary.md']);
    const v5 = await start(w.token, other.id, 'Explain partial refunds in the footer');
    assert.ok(!v5.engine.knowledgeSeen, 'a product file never reaches a repository outside the product');
    // Delete → bin → restore.
    assert.strictEqual((await post(`/knowledge/${memberFile.id}/delete`)).json.file.status, 'binned');
    assert.strictEqual((await post(`/knowledge/${memberFile.id}/restore`)).json.file.status, 'active');
    // Upkeep: a note nobody has used for 60 days is flagged.
    const old = (await post('/memory', { level: 'workspace', text: 'Legacy reports live in the reports-v1 folder' })).json.memory;
    const raw = await h.store.docGet<any>(w.tid, 'memory', old.id); await h.store.docPut(w.tid, 'memory', old.id, { ...raw, approvedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', lastUsedAt: undefined });
    const stale = (await call(h.base, 'GET', `${T}/memory?status=stale`, { token: w.token })).json;
    assert.ok(stale.memories.some((x: any) => x.id === old.id && x.stale)); assert.ok(stale.counts.stale >= 1);
});

it('workspaces (attacks): an unproven sign-up cannot take an invitation; an old password from a removed membership opens nothing; invitations are capped', async () => {
    const h = await harness(); const tok = { 'X-Auth-Mode': 'token' };
    const victim = `victim${Date.now()}@corp.test`;
    // 1) The attacker signs up with the victim's address before the victim ever does.
    const att = await call(h.base, 'POST', '/v1/auth/signup', { body: { email: victim, password: 'attacker-pass-1', workspaceName: 'Evil' }, headers: tok });
    assert.strictEqual(att.status, 201);
    const Corp = await newWorkspace(h, 'Corp');
    const inv = await call(h.base, 'POST', `/v1/tenants/${Corp.tid}/users/invites`, { token: Corp.token, body: { email: victim, role: 'admin' } });
    const list = await call(h.base, 'GET', '/v1/me/workspaces', { token: att.json.token });
    assert.strictEqual(list.json.invites.length, 0, 'an unproven session does not even see the invitation');
    const id = (await h.store.docList<any>('_platform', 'invites', { limit: 1000 })).find((x) => x.data.email === victim)!.key.slice(0, 24);
    assert.strictEqual((await call(h.base, 'POST', `/v1/me/invites/${id}/accept`, { token: att.json.token, body: {} })).status, 403, 'and cannot accept it');
    // Before the owner proves the address, the squatter mints API access: a personal token and a workspace API key.
    const sqPat = await call(h.base, 'POST', '/v1/me/tokens', { token: att.json.token, body: { name: 'mine', scopes: ['runs:read', 'runs:write', 'gates:decide'] } });
    assert.strictEqual(sqPat.status, 201, sqPat.text);
    const sqKey = await call(h.base, 'POST', `/v1/tenants/${att.json.tenant.id}/api-keys`, { token: att.json.token, body: { name: 'ci' } });
    assert.strictEqual(sqKey.status, 201, sqKey.text);
    assert.strictEqual((await call(h.base, 'GET', '/v1/me', { token: sqPat.json.token })).status, 200);
    // The real owner gets the EMAILED link. (Here: mark it emailed, as the mail step does.) Their new password takes the
    // address over; the attacker's password stops working everywhere; the attacker's workspace is warned.
    const t = new URL(inv.json.link).searchParams.get('invite')!;
    const k = (await h.store.docList<any>('_platform', 'invites', { limit: 1000 })).find((x) => x.data.email === victim)!;
    await h.store.docPut('_platform', 'invites', k.key, { ...k.data, emailed: true });
    const take = await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: t, password: 'victims-own-pass' }, headers: tok });
    assert.strictEqual(take.status, 201, take.text); assert.strictEqual(take.json.tenant.id, Corp.tid);
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/login', { body: { email: victim, password: 'attacker-pass-1' }, headers: tok })).status, 400, "the attacker's password is dead");
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${att.json.tenant.id}/work-items`, { token: att.json.token })).status, 401, "the attacker's session ended");
    assert.ok(await h.store.docGet(att.json.tenant.id, 'settings', 'security_notice'), 'the workspace set up before the proof is warned');
    assert.strictEqual((await call(h.base, 'GET', '/v1/me', { token: sqPat.json.token })).status, 401, "the squatter's personal token ended with the proof");
    assert.strictEqual((await call(h.base, 'GET', '/v1/runs', { token: sqKey.json.token })).status, 401, "and so did the API key made under that address");
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/login', { body: { email: victim, password: 'victims-own-pass' }, headers: tok })).status, 200);
    // A copied (not emailed) link proves nothing: it cannot reset an account's password.
    const p2 = `p2${Date.now()}@corp.test`;
    await call(h.base, 'POST', '/v1/auth/signup', { body: { email: p2, password: 'real-owner-pass', workspaceName: 'Mine' }, headers: tok });
    const Y = await newWorkspace(h, 'Ywork');
    const inv2 = await call(h.base, 'POST', `/v1/tenants/${Y.tid}/users/invites`, { token: Y.token, body: { email: p2 } });
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv2.json.link).searchParams.get('invite'), password: 'inviter-chosen-pass' }, headers: tok })).status, 400);
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/login', { body: { email: p2, password: 'real-owner-pass' }, headers: tok })).status, 200, 'the real password still works');
    // 2) Old password on a removed membership: removed everywhere, re-invited with a new password → only the new one works.
    const p3 = `p3${Date.now()}@corp.test`;
    const W1 = await newWorkspace(h, 'W1');
    const i1 = await call(h.base, 'POST', `/v1/tenants/${W1.tid}/users/invites`, { token: W1.token, body: { email: p3 } });
    const j1 = await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(i1.json.link).searchParams.get('invite'), password: 'old-pass-111' }, headers: tok });
    await call(h.base, 'DELETE', `/v1/tenants/${W1.tid}/users/${j1.json.user.id}`, { token: W1.token });
    const W2 = await newWorkspace(h, 'W2');
    const i2 = await call(h.base, 'POST', `/v1/tenants/${W2.tid}/users/invites`, { token: W2.token, body: { email: p3 } });
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(i2.json.link).searchParams.get('invite'), password: 'new-pass-222' }, headers: tok })).status, 201);
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/login', { body: { email: p3, password: 'old-pass-111' }, headers: tok })).status, 400, 'the removed membership\'s password opens nothing');
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/login', { body: { email: p3, password: 'new-pass-222' }, headers: tok })).status, 200);
    // 3) A free workspace can send 20 invitations a day.
    const Spam = await newWorkspace(h, 'Spam');
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await call(h.base, 'POST', `/v1/tenants/${Spam.tid}/users/invites`, { token: Spam.token, body: { email: `x${i}@spam.test` } })).status;
    assert.strictEqual(last, 429, 'the 21st invitation today is refused');
});

it('review fixes (15 Dec): over 1,000 notes are all seen; a busy stage cannot crowd out others; a removed repository takes no new work', async () => {
    const { createMemory, selectFor, allMemories } = await import('../memory/memory');
    const store = new InMemoryDataStore();
    // The in-memory store also caps a listing at 1000, like Postgres/Oracle: reading must page.
    const ws = (await createMemory(store, 't', { level: 'workspace', scopeId: 't', text: 'All money is stored in paise', source: { type: 'manual' }, by: 'a', active: true })).memory;
    for (let i = 0; i < 1005; i++) await store.docPut('t', 'memory', `mem_zz${String(i).padStart(6, '0')}`, { ...ws, id: `mem_zz${String(i).padStart(6, '0')}`, level: 'stage', scopeId: 'repo1', stage: 'dev', text: `dev note number ${i} about build flags` });
    assert.strictEqual((await allMemories(store, 't')).length, 1006, 'every note is read, not just the newest 1000');
    const picked = await selectFor(store, 't', { repoId: 'repo1', workItemId: 'w', text: 'money' });
    assert.ok(picked.some((n) => n.id === ws.id), 'the workspace note survives 1005 dev-stage notes');
    assert.strictEqual(picked.filter((n) => n.stage === 'dev').length, 40, 'a stage is bounded on its own');
    // A removed repository: no new work items, no schedules.
    const h = await harness(); const w = await newWorkspace(h, 'Rmv'); const T = `/v1/tenants/${w.tid}`;
    const repo = await connectTokenRepo(h, w, 'acme/gone');
    assert.strictEqual((await call(h.base, 'DELETE', `${T}/repos/${repo.id}`, { token: w.token })).status, 200);
    assert.match((await call(h.base, 'POST', `${T}/work-items`, { token: w.token, body: { repoId: repo.id, rawRequest: 'Add a health endpoint with a test' } })).json.error, /was removed/);
    assert.match((await call(h.base, 'POST', `${T}/schedules`, { token: w.token, body: { repoId: repo.id, intent: 'Update dependencies weekly', everyHours: 168 } })).json.error || '', /removed|connect a repository/);
});

it('knowledge ranking: a single short file with vectors is still given when it matches; an unrelated one is not', async () => {
    const { addKnowledge, selectKnowledge, KNOWLEDGE_VEC_DOC } = await import('../memory/knowledge');
    const store = new InMemoryDataStore();
    const k = await addKnowledge(store, 't', { scope: 'workspace', scopeId: 't', name: 'glossary.md', mimeType: 'text/markdown', text: 'A refund reverses a captured payment and is idempotent per refund id.', by: 'a', active: true });
    const cfg = { url: 'https://emb.test/v1', key: 'x', model: 'm' };
    const space = `${cfg.url}|${cfg.model}`;
    const vec = (xs: number[]) => Buffer.from(Int8Array.from(xs.concat(Array(256 - xs.length).fill(0))).buffer).toString('base64');
    await store.docPut('t', KNOWLEDGE_VEC_DOC, k.id, { space, n: 1, v: [vec([127])] });
    const hit = await selectKnowledge(store, 't', { repoId: 'r', productIds: [], text: 'refund idempotency' }, 1500, cfg as any, vec([127]));
    assert.deepStrictEqual(hit.files, ['glossary.md'], 'one passage, a perfect match: given');
    const miss = await selectKnowledge(store, 't', { repoId: 'r', productIds: [], text: 'unrelated' }, 1500, cfg as any, vec([0, 127]));
    assert.deepStrictEqual(miss.files, [], 'unrelated: not given');
});

it('stopped after a review opened: back to that review only if nothing changed since; otherwise refused', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Resume'); const repo = await connectTokenRepo(h, w, 'acme/resume');
    const T = `/v1/tenants/${w.tid}`;
    const { TenantContext } = await import('../tenancy/context'); const tctx = new TenantContext(h.store, w.tid);
    const toPrGate = async () => { const wid = await submit(h, w, repo.id, 'Add a GET /api/health endpoint with a regression test'); await settled(h, w, wid); const v = await act(h, w, wid, 'gate', { decision: 'approve' }); assert.strictEqual(v.gate.kind, 'pr_approval'); return wid; };
    // A later attempt that stops before finishing anything (as a restart does): engine left mid-stage, run failed.
    const fail = async (wid: string, finished: boolean) => {
        const run = await tctx.createRun({ workItemId: wid, state: 'running', costTokens: 0, action: 'revise' });
        await tctx.appendEvent({ runId: run.id, seq: 0, ts: new Date().toISOString(), type: 'stage_start', payload: { stage: 'fix' } });
        if (finished) await tctx.appendEvent({ runId: run.id, seq: 1, ts: new Date().toISOString(), type: 'stage_done', payload: { stage: 'fix' } });
        await tctx.appendEvent({ runId: run.id, seq: 2, ts: new Date().toISOString(), type: 'run.error', payload: { error: 'this run was interrupted by a platform restart — submit it again' } });
        await tctx.updateRun(run.id, { state: 'failed' });
        const eng = await h.store.docGet<any>(w.tid, 'engine', wid); await h.store.docPut(w.tid, 'engine', wid, { ...eng, gate: null, status: { stage: 'fix', state: 'running' } });
    };
    const view = async (wid: string) => (await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: w.token })).json;
    const a = await toPrGate(); await fail(a, false);
    let v = await view(a);
    assert.strictEqual(v.status, 'failed'); assert.deepStrictEqual(v.resumeGate, { kind: 'pr_approval', stage: 'deploy' });
    const r = await call(h.base, 'POST', `${T}/work-items/${a}/resume-gate`, { token: w.token, body: {} });
    assert.strictEqual(r.status, 200, r.text);
    v = await view(a);
    assert.strictEqual(v.status, 'awaiting_gate'); assert.strictEqual(v.gate.kind, 'pr_approval'); assert.match(v.prUrl, /\/pull\/1$/);
    v = await act(h, w, a, 'gate', { decision: 'approve' });
    assert.strictEqual(v.gate.kind, 'merge_confirmation', 'approving the reopened review carries on exactly as before');
    // An attempt that FINISHED a stage changed the work: going back is refused (re-run instead).
    const b = await toPrGate(); await fail(b, true);
    assert.strictEqual((await view(b)).resumeGate, null);
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${b}/resume-gate`, { token: w.token, body: {} })).status, 409);
});

it('live updates: notices reach watching browsers — on the same server at once, on another server through the change log', async () => {
    // Two servers sharing one database, like two pods.
    const store = new InMemoryDataStore();
    await harness();   // shared env (KEK, fake GitHub)
    const mk = () => createApp({ store, engine: 'fake', rateLimit: false, sandbox: (hub, cb) => new ProcessSandboxProvider({ hub, callbackBaseUrl: cb }) });
    const A = mk(), Bapp = mk();
    const baseA = `http://127.0.0.1:${await listen(A.server)}`, baseB = `http://127.0.0.1:${await listen(Bapp.server)}`;
    const hA = { app: A, base: baseA, store, idp: (await harness()).idp } as Harness;
    const w = await newWorkspace(hA, 'Live'); const repo = await connectTokenRepo(hA, w, 'acme/live');
    // Watch the stream (a browser would use EventSource with its cookie; a session bearer works the same).
    const watch = (base: string) => new Promise<{ got: any[]; close: () => void }>((resolve, reject) => {
        const got: any[] = [];
        const req = http.get(`${base}/v1/tenants/${w.tid}/live`, { headers: { Authorization: `Bearer ${w.token}` } }, (res) => {
            if (res.statusCode !== 200) return reject(new Error(`status ${res.statusCode}`));
            let buf = '';
            res.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n\n')) >= 0) { const chunk = buf.slice(0, i); buf = buf.slice(i + 2); const m = /^data: (.*)$/m.exec(chunk); if (m && !/^event:/m.test(chunk)) got.push(JSON.parse(m[1])); } });
            resolve({ got, close: () => req.destroy() });
        });
        req.on('error', () => undefined);
    });
    const onA = await watch(baseA), onB = await watch(baseB);
    const wid = await submit(hA, w, repo.id, 'Add a GET /api/health endpoint with a regression test');   // through server A
    await until(async () => onA.got.some((c) => c.k === 'workitem' && c.id === wid), 5000, 'a notice on the same server');
    assert.ok(!onB.got.some((c) => c.id === wid), 'server B has not read the log yet');
    await until(async () => { await Bapp.pollLive(); return onB.got.some((c) => c.k === 'workitem' && c.id === wid); }, 5000, 'the notice reaches the other server');   // B reads the log on its tick
    // A memory added on A: a memory notice on both (B after its poll). Notices carry ids, never content.
    await call(baseA, 'POST', `/v1/tenants/${w.tid}/memory`, { token: w.token, body: { level: 'workspace', text: 'Money is stored in paise' } });
    await until(async () => onA.got.some((c) => c.k === 'memory'), 5000, 'memory notice');
    await until(async () => { await Bapp.pollLive(); return onB.got.some((c) => c.k === 'memory'); }, 5000, 'memory notice on B');
    // Read again and again: nothing already passed on is sent twice (the overlap window re-reads recent keys).
    const nB = onB.got.length; await Bapp.pollLive(); await Bapp.pollLive(); await new Promise((z) => setTimeout(z, 50));
    const sig = (c: any) => `${c.k}|${c.id || ''}|${c.s || ''}|${c.at}`;
    assert.strictEqual(new Set(onB.got.map(sig)).size, onB.got.length, 'no duplicates from re-reading the overlap window (a later change may still arrive — never the same one twice)');
    assert.ok([...onA.got, ...onB.got].every((c) => !('text' in c) && !('title' in c)), 'notices carry no content');
    // Bursts coalesce; a server does not echo its own notices back from the log.
    const before = onA.got.length;
    for (let i = 0; i < 10; i++) A.live.publish(w.tid, 'rules');
    await A.pollLive(); await new Promise((z) => setTimeout(z, 100));
    assert.strictEqual(onA.got.filter((c, i) => i >= before && c.k === 'rules').length, 1, 'ten in a burst → one notice, and no echo from the log');
    // Another workspace hears nothing; an API key cannot open the stream.
    const other = await newWorkspace(hA, 'Other'); const onOther = await new Promise<any[]>((resolve) => { const got: any[] = []; const r = http.get(`${baseA}/v1/tenants/${other.tid}/live`, { headers: { Authorization: `Bearer ${other.token}` } }, (res) => { res.on('data', (d) => { if (/data: \{"k"/.test(String(d))) got.push(String(d)); }); setTimeout(() => { r.destroy(); resolve(got); }, 600); }); r.on('error', () => undefined); A.live.publish(w.tid, 'members'); });
    assert.strictEqual(onOther.length, 0, 'notices stay inside their workspace');
    const key = (await call(baseA, 'POST', `/v1/tenants/${w.tid}/api-keys`, { token: w.token, body: { name: 'ci' } })).json.key;
    if (key) assert.ok([401, 403].includes((await call(baseA, 'GET', `/v1/tenants/${w.tid}/live`, { token: key })).status), 'an API key cannot open the stream');
    onA.close(); onB.close();
    await settled(hA, w, wid);
});

it('the line: an item started again while the workspace is full waits, then really starts when a slot frees (its old failed run does not cancel it)', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Line'); const repo = await connectTokenRepo(h, w, 'acme/line');
    const T = `/v1/tenants/${w.tid}`;
    await call(h.base, 'POST', `${T}/config`, { token: w.token, body: { overrides: { maxConcurrentRuns: 1 } } });
    // An item whose only step failed before saving anything (the "Start again" case).
    const { TenantContext } = await import('../tenancy/context'); const tctx = new TenantContext(h.store, w.tid);
    const failed = await tctx.createWorkItem({ repoId: repo.id, title: 'Add a request id', rawRequest: 'Add an X-Request-ID header to every response', createdBy: w.uid });
    const old = await tctx.createRun({ workItemId: failed.id, state: 'running', costTokens: 0, action: 'start' }); await tctx.updateRun(old.id, { state: 'failed' });
    // Another item is running: the workspace is full.
    const busy = await submit(h, w, repo.id, 'Add a GET /api/health endpoint with a regression test');
    await until(async () => (await call(h.base, 'GET', `${T}/work-items/${busy}`, { token: w.token })).json.status === 'running', 10_000, 'the first to run');
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${failed.id}/restart`, { token: w.token, body: {} })).status, 202);
    const v = (await call(h.base, 'GET', `${T}/work-items/${failed.id}`, { token: w.token })).json;
    assert.strictEqual(v.status, 'queued'); assert.ok(v.queuedAt, 'shown as waiting in line, not as its old failure');
    await settled(h, w, busy);   // the slot frees → the waiting item starts
    await until(async () => (await h.store.listRuns(w.tid)).filter((r: any) => r.workItemId === failed.id).length === 2, 15_000, 'the waiting item to start (a second run)');
    await settled(h, w, failed.id);
});

it('gates: the pipeline HOLDS at each human gate and resumes in a fresh sandbox when someone decides', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const wid = await submit(h, w, repo.id, 'Add a GET /api/health endpoint with a regression test');
    // Step 1 stops at the PRD gate — Dev has NOT run.
    let v = await settled(h, w, wid);
    assert.strictEqual(v.status, 'awaiting_gate'); assert.strictEqual(v.gate.kind, 'prd_approval'); assert.strictEqual(v.stage, 'prd');
    assert.ok(v.engine.prd.acceptanceCriteria.length >= 2, 'the PRD is there to review'); assert.strictEqual(v.engine.dev, undefined, 'nothing was built before approval');
    assert.deepStrictEqual(v.path, ['triage', 'prd', 'dev', 'testing', 'deploy', 'analytics'], 'a full feature ends at Analytics & Observability (not GTM)'); assert.strictEqual(v.runs.length, 1); assert.strictEqual(v.canDecide, true);
    assert.deepStrictEqual(fs.readdirSync(process.env.AIDLC_SANDBOX_BASE!), [], 'the step\'s sandbox is gone while the gate waits');
    // Approve → a NEW step picks the saved work item up and runs Dev → Testing → the PR gate.
    v = await act(h, w, wid, 'gate', { decision: 'approve', note: 'scope is right' });
    assert.strictEqual(v.gate.kind, 'pr_approval'); assert.strictEqual(v.engine.prd.approvedBy, w.email); assert.strictEqual(v.runs.length, 2);
    assert.match(v.engine.dev.diff, /\+def health\(\) -> dict:/); assert.strictEqual(v.engine.tests.verdict, 'green'); assert.match(v.prUrl, /\/pull\/1$/, 'a draft PR is open for review at the PR gate, as in the real engine');
    // Approve the PR gate → the PR opens and the pipeline holds for the human MERGE.
    v = await act(h, w, wid, 'gate', { decision: 'approve' });
    assert.strictEqual(v.gate.kind, 'merge_confirmation'); assert.strictEqual(v.prUrl, 'https://github.com/acme/app/pull/1'); assert.strictEqual(v.status, 'awaiting_gate');
    v = await act(h, w, wid, 'gate', { decision: 'reject' });   // "not merged yet" — it must keep holding, not fail
    assert.strictEqual(v.status, 'awaiting_gate'); assert.strictEqual(v.gate.kind, 'merge_confirmation');
    // "I merged it — confirm" is a claim about GitHub, checked there: no way to check, or not merged → refused, nothing recorded.
    const confirm = () => call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/gate`, { token: w.token, body: { decision: 'approve' } });
    let refused = await confirm();
    assert.strictEqual(refused.status, 409); assert.match(refused.json.error, /could not confirm the merge on GitHub/);
    await call(h.base, 'POST', `/v1/tenants/${w.tid}/secrets`, { token: w.token, body: { name: 'GITHUB_TOKEN', value: 'github_pat_gates_test_1234' } });
    h.idp.pulls['acme/app#1'] = { draft: false, merged: false, state: 'open', node_id: 'PR_gates1', headRef: v.engine.dev.branch };
    refused = await confirm();
    assert.strictEqual(refused.status, 409); assert.match(refused.json.error, /GitHub says pull request #1 is not merged yet/);
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items/${wid}`, { token: w.token })).json.gate.kind, 'merge_confirmation', 'still waiting');
    h.idp.pulls['acme/app#1'].merged = true;
    v = await act(h, w, wid, 'gate', { decision: 'approve' });
    delete h.idp.pulls['acme/app#1'];
    assert.strictEqual(v.status, 'done'); assert.strictEqual(v.gate, null); assert.strictEqual(v.engine.deploy.mergedBy, w.email);
    // No deploy target for this repository: honestly "merged — not deployed by Sliploop", and nothing is measured.
    assert.strictEqual(v.engine.release.state, 'not_deployed'); assert.match(v.engine.release.note, /Merged — not deployed by Sliploop/);
    assert.deepStrictEqual(v.path, ['triage', 'prd', 'dev', 'testing', 'deploy']);
    assert.strictEqual(v.costTokens, 48213, 'cost adds up across the steps');
    // One trail across all five steps, with a single gapless cursor; and it can be read from any point.
    const ev = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items/${wid}/events`, { token: w.token })).json;
    assert.deepStrictEqual(ev.events.map((e: any) => e.n), ev.events.map((_: any, i: number) => i)); assert.strictEqual(ev.active, false);
    assert.strictEqual(ev.events.filter((e: any) => e.type === 'run.started').length, 5);
    assert.ok(!ev.events.some((e: any) => e.type === 'engine.checkpoint'), 'state checkpoints are not part of the history');
    const tail = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items/${wid}/events?after=${ev.last - 3}`, { token: w.token })).json.events;
    assert.deepStrictEqual(tail.map((e: any) => e.n), [ev.last - 2, ev.last - 1, ev.last]);
    // Nothing more to decide.
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/gate`, { token: w.token, body: { decision: 'approve' } })).status, 400);
    // Every human decision is on the append-only audit trail, newest first.
    const audit = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/audit`, { token: w.token })).json.entries.filter((e: any) => e.target === wid);
    assert.deepStrictEqual(audit.map((e: any) => e.action).reverse(), ['workitem.submitted', 'workitem.gate', 'workitem.gate', 'workitem.gate', 'workitem.gate']);
    assert.deepStrictEqual(audit.map((e: any) => e.detail.gate).reverse().slice(1), ['prd_approval', 'pr_approval', 'merge_confirmation', 'merge_confirmation']);
    assert.ok(audit.every((e: any) => e.actor === w.email));
});

it('gates: rejecting a PRD stops the work item; a message re-opens the stage with the new instruction', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const wid = await submit(h, w, repo.id, 'Add a GET /api/health endpoint with a regression test');
    await settled(h, w, wid);
    let v = await act(h, w, wid, 'gate', { decision: 'reject', note: 'wrong scope' });
    assert.strictEqual(v.status, 'failed'); assert.strictEqual(v.engine.dev, undefined);
    v = await act(h, w, wid, 'message', { text: 'Also return the build version in the response.' });
    assert.strictEqual(v.status, 'awaiting_gate'); assert.strictEqual(v.gate.kind, 'prd_approval');
    assert.strictEqual(v.engine.conversation[0].text, 'Also return the build version in the response.'); assert.strictEqual(v.engine.conversation[0].stage, 'prd');
    assert.ok(v.engine.requirements.some((r: any) => r.source === 'conversation' && /build version/.test(r.text)), 'the message became a tracked requirement');
    assert.ok(v.engine.prd.acceptanceCriteria.some((c: string) => /build version/.test(c)), 'and the PRD was redrafted with it');
});

it('questions: the pipeline can ask, wait for the answer, and carry on', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const wid = await submit(h, w, repo.id, 'Add a health endpoint [ask:prd] with a regression test');
    let v = await settled(h, w, wid);
    assert.strictEqual(v.status, 'awaiting_input'); assert.strictEqual(v.engine.questions[0].questions.length, 2); assert.strictEqual(v.engine.prd, undefined);
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/gate`, { token: w.token, body: { decision: 'approve' } })).status, 400, 'there is no gate to approve while it is asking');
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/answer`, { token: w.token, body: { answers: [] } })).status, 400);
    v = await act(h, w, wid, 'answer', { answers: ['Keep it public.', 'No, there is none.'] });
    assert.strictEqual(v.status, 'awaiting_gate'); assert.strictEqual(v.gate.kind, 'prd_approval');
    assert.deepStrictEqual(v.engine.questions[0].answers, ['Keep it public.', 'No, there is none.']); assert.strictEqual(v.engine.questions[0].answeredBy, w.email);
});

it('coverage gate: unmet requirements hold the run until they are covered or a human defers them (audited)', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const wid = await submit(h, w, repo.id, 'Add a health endpoint [hold:dev] with a regression test');
    await settled(h, w, wid);
    let v = await act(h, w, wid, 'gate', { decision: 'approve' });
    assert.strictEqual(v.gate.kind, 'coverage_review'); assert.strictEqual(v.stage, 'dev'); assert.deepStrictEqual(v.engine.coverage.dev.unmet, ['R2', 'R3']);
    assert.strictEqual(v.engine.tests, undefined, 'testing does not start on work that did not cover its requirements');
    // A member cannot waive a must-have requirement.
    const member = await h.store.createUser({ tenantId: w.tid, email: `dev${Date.now()}@ws.test`, role: 'member' });
    const memberTok = signToken({ sub: member.id, tid: w.tid, role: 'member', ver: 0 });
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/defer`, { token: memberTok, body: { reqId: 'R2', reason: 'not needed for this release' } })).status, 403);
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/defer`, { token: w.token, body: { reqId: 'R9', reason: 'not needed for this release' } })).status, 400);
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/defer`, { token: w.token, body: { reqId: 'R2', reason: '' } })).status, 400, 'a deferral needs a reason');
    // A deferral that leaves gaps is recorded at once — no pipeline step (no sandbox) is started for it.
    const runsBefore = (await h.store.listRuns(w.tid)).filter((r: any) => r.workItemId === wid).length;
    const d1 = await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/defer`, { token: w.token, body: { reqId: 'R2', reason: 'route style is being reworked separately' } });
    assert.strictEqual(d1.status, 200); assert.deepStrictEqual([d1.json.deferred, d1.json.remaining], [['R2'], 1]);
    assert.strictEqual((await h.store.listRuns(w.tid)).filter((r: any) => r.workItemId === wid).length, runsBefore, 'no step started');
    v = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items/${wid}`, { token: w.token })).json;
    assert.deepStrictEqual(v.engine.coverage.dev.unmet, ['R3'], 'off the not-covered list');
    assert.strictEqual(v.gate.kind, 'coverage_review', 'one deferral is not enough while R3 is still unmet'); assert.strictEqual(v.engine.requirements.find((r: any) => r.id === 'R2').deferral.approvedBy, w.email);
    assert.ok((await call(h.base, 'GET', `/v1/tenants/${w.tid}/audit`, { token: w.token })).text.includes('workitem.defer'), 'audited');
    v = await act(h, w, wid, 'defer', { reqId: 'R3', reason: 'test will follow in the next change' });
    assert.strictEqual(v.gate.kind, 'pr_approval', 'with every unmet must-have deferred, the pipeline moves on'); assert.strictEqual(v.engine.tests.verdict, 'green');
    assert.strictEqual(v.engine.requirements.find((r: any) => r.id === 'R3').deferral.approvedBy, w.email);
});

it('revise: an earlier stage can be changed and everything downstream re-runs', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const wid = await submit(h, w, repo.id, 'Add a GET /api/health endpoint with a regression test');
    await settled(h, w, wid);
    let v = await act(h, w, wid, 'gate', { decision: 'approve' });
    assert.strictEqual(v.gate.kind, 'pr_approval');
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/revise`, { token: w.token, body: { stage: 'analytics', text: 'x' } })).status, 400, 'a stage that never ran cannot be revised');
    v = await act(h, w, wid, 'revise', { stage: 'prd', text: 'Require an API key on the endpoint.' });
    assert.strictEqual(v.gate.kind, 'prd_approval', 'the PRD is re-drafted and gated again');
    assert.ok(v.engine.prd.acceptanceCriteria.some((c: string) => /API key/.test(c)));
    assert.strictEqual(v.engine.conversation.at(-1).stage, 'prd');
    v = await act(h, w, wid, 'gate', { decision: 'approve' });
    assert.strictEqual(v.gate.kind, 'pr_approval', 'Dev and Testing ran again on the revised PRD'); assert.strictEqual(v.runs.length, 4);
});

it('gates: role checks, one step at a time, and no reaching into another workspace', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const member = await h.store.createUser({ tenantId: w.tid, email: `pm${Date.now()}@ws.test`, role: 'member' });
    const m = { token: signToken({ sub: member.id, tid: w.tid, role: 'member', ver: 0 }), tid: w.tid };
    const prev = process.env.AIDLC_FAKE_STEP_MS; process.env.AIDLC_FAKE_STEP_MS = '400';
    try {
        const wid = await submit(h, w, repo.id, 'Add a GET /api/health endpoint with a regression test');
        // While the first step is still running, nobody can act on it.
        assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items/${wid}`, { token: w.token })).json.status, 'running');
        await until(async () => (await h.store.docGet(w.tid, 'engine', wid)) as any, 10_000, 'the first checkpoint');
        assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/message`, { token: w.token, body: { text: 'hello there' } })).status, 409);
        await settled(h, w, wid);
        // A member (say, the PM) may approve the PRD…
        let v = await act(h, m, wid, 'gate', { decision: 'approve' });
        assert.strictEqual(v.gate.kind, 'pr_approval'); assert.strictEqual(v.canDecide, false, 'the member is told they cannot decide this one');
        // …but opening the pull request needs an owner or admin by default.
        assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/gate`, { token: m.token, body: { decision: 'approve' } })).status, 403);
        assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/gate`, { token: w.token, body: { decision: 'maybe' } })).status, 400);
        // Self-approval is blocked: the owner submitted this, and there IS someone else to ask now.
        const self = await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/gate`, { token: w.token, body: { decision: 'approve' } });
        assert.strictEqual(self.status, 403); assert.match(self.json.error, /someone else must approve/);
        const lead = await h.store.createUser({ tenantId: w.tid, email: `lead${Date.now()}@ws.test`, role: 'admin' });
        const l = { token: signToken({ sub: lead.id, tid: w.tid, role: 'admin', ver: 0 }), tid: w.tid };
        v = await act(h, l, wid, 'gate', { decision: 'approve' });
        assert.strictEqual(v.gate.kind, 'merge_confirmation'); assert.strictEqual(v.engine.deploy.approvedBy, lead.email);
        // Another workspace cannot see or act on it, even knowing the id.
        const other = await newWorkspace(h, 'Other');
        assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${other.tid}/work-items/${wid}`, { token: other.token })).status, 404);
        assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${other.tid}/work-items/${wid}/gate`, { token: other.token, body: { decision: 'approve' } })).status, 404);
        assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items/${wid}`, { token: other.token })).status, 403);
        // Governance is an owner/admin setting, and it is audited.
        assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/governance`, { token: m.token, body: { autoApproveStages: ['prd'] } })).status, 403);
        const g = await call(h.base, 'POST', `/v1/tenants/${w.tid}/governance`, { token: w.token, body: { autoApproveStages: ['prd', 'nonsense'], adminOnlyGates: ['pr_approval'] } });
        assert.deepStrictEqual(g.json.governance, { autoApproveStages: ['prd'], adminOnlyGates: ['pr_approval'], gateGroups: {}, lifecyclePackage: 'full', blockSelfApproval: true, approvalsRequired: 1, autoFixCi: false, cheapAuto: false });
        assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/audit`, { token: m.token })).status, 403);
    } finally { process.env.AIDLC_FAKE_STEP_MS = prev; }
});

it('approvals: a deploy gate can require two different approvers before anything happens', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const mk = async (role: 'admin' | 'member') => { const u = await h.store.createUser({ tenantId: w.tid, email: `${role}${Date.now()}${Math.random().toString(36).slice(2, 5)}@ws.test`, role }); return { u, token: signToken({ sub: u.id, tid: w.tid, role, ver: 0 }), tid: w.tid }; };
    const a1 = await mk('admin'), a2 = await mk('admin');
    await call(h.base, 'POST', `/v1/tenants/${w.tid}/governance`, { token: w.token, body: { approvalsRequired: 2 } });
    const wid = await submit(h, w, repo.id, 'Add a GET /api/health endpoint with a regression test');
    await settled(h, w, wid);
    let v = await act(h, w, wid, 'gate', { decision: 'approve' });   // PRD gate: not restricted, one approval, the author may approve
    assert.strictEqual(v.gate.kind, 'pr_approval'); assert.deepStrictEqual(v.approvals, { need: 2, have: [] });
    const first = await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/gate`, { token: a1.token, body: { decision: 'approve' } });
    assert.strictEqual(first.status, 200); assert.strictEqual(first.json.pending, 1);
    v = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items/${wid}`, { token: w.token })).json;
    assert.strictEqual(v.gate.kind, 'pr_approval', 'one approval is not enough — nothing ran'); assert.strictEqual(v.runs.length, 2); assert.deepStrictEqual(v.approvals.have, [a1.u.email]);
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/gate`, { token: a1.token, body: { decision: 'approve' } })).status, 400, 'the same person cannot count twice');
    v = await act(h, a2, wid, 'gate', { decision: 'approve' });
    assert.strictEqual(v.gate.kind, 'merge_confirmation', 'the second approver releases it');
    const trail = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/audit`, { token: w.token })).json.entries.filter((e: any) => e.target === wid && e.detail.gate === 'pr_approval');
    assert.deepStrictEqual(trail.map((e: any) => e.actor).reverse(), [a1.u.email, a2.u.email]);
});

it('rules: a rule saved once is applied to every later run; removing it stops that', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const add = await call(h.base, 'POST', `/v1/tenants/${w.tid}/rules`, { token: w.token, body: { text: 'Every new endpoint must have a rate limit.' } });
    assert.strictEqual(add.status, 201);
    await call(h.base, 'POST', `/v1/tenants/${w.tid}/rules`, { token: w.token, body: { text: 'Never log request bodies.' } });
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/rules`, { token: w.token, body: { text: 'x' } })).status, 400);
    let v = await settled(h, w, await submit(h, w, repo.id, 'Add a GET /api/health endpoint with a regression test'));
    assert.deepStrictEqual(v.engine.rulesApplied, ['Every new endpoint must have a rate limit.', 'Never log request bodies.'], 'both rules reached the run, oldest first');
    assert.ok(v.engine.prd.acceptanceCriteria.some((c: string) => /rate limit/.test(c)));
    await call(h.base, 'DELETE', `/v1/tenants/${w.tid}/rules/${encodeURIComponent(add.json.rule.id)}`, { token: w.token });
    assert.deepStrictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/rules`, { token: w.token })).json.rules.map((r: any) => r.text), ['Never log request bodies.']);
    await act(h, w, v.workItem.id, 'gate', { decision: 'reject' });
    v = await settled(h, w, await submit(h, w, repo.id, 'Add a GET /api/version endpoint with a regression test'));
    assert.deepStrictEqual(v.engine.rulesApplied, ['Never log request bodies.']);
    // Another workspace's rules never leak in.
    const other = await newWorkspace(h, 'Other'); const orepo = await connectTokenRepo(h, other);
    assert.deepStrictEqual((await settled(h, other, await submit(h, other, orepo.id, 'Add a GET /api/health endpoint with a regression test'))).engine.rulesApplied, []);
});

it('api keys: start and follow a run from CI with a workspace key; the key is hashed, scoped and revocable', async () => {
    const h = await harness(); const w = await newWorkspace(h); await connectTokenRepo(h, w, 'acme/checkout');
    const made = await call(h.base, 'POST', `/v1/tenants/${w.tid}/api-keys`, { token: w.token, body: { name: 'github-actions' } });
    assert.strictEqual(made.status, 201); const key: string = made.json.token;
    assert.match(key, /^ak\./); assert.strictEqual(made.json.key.hash, undefined);
    const stored: any = await h.store.docGet(w.tid, 'apikeys', made.json.key.id);
    assert.ok(!JSON.stringify(stored).includes(key.split('.')[3]), 'only a hash of the secret is stored');
    assert.deepStrictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/api-keys`, { token: w.token })).json.keys.map((k: any) => [k.name, k.last4]), [['github-actions', key.slice(-4)]]);
    // Start a run with the key (no session, no CSRF header).
    assert.strictEqual((await call(h.base, 'POST', '/v1/runs', { body: { intent: 'Fix the failing refresh-token test in CI' } })).status, 401);
    assert.strictEqual((await call(h.base, 'POST', '/v1/runs', { token: key, body: { intent: 'short' } })).status, 400);
    assert.strictEqual((await call(h.base, 'POST', '/v1/runs', { token: key, body: { intent: 'Fix the failing refresh-token test in CI', repo: 'acme/not-connected' } })).status, 400);
    const run = await call(h.base, 'POST', '/v1/runs', { token: key, body: { intent: 'Fix the failing refresh-token test in CI', repo: 'checkout', source: 'ci' } });
    assert.strictEqual(run.status, 201); assert.strictEqual(run.json.repo, 'acme/checkout'); assert.match(run.json.url, /\/app\/work\/wi_/);
    const got = await until(async () => { const r = await call(h.base, 'GET', `/v1/runs/${run.json.id}`, { token: key }); return r.json.status === 'awaiting_gate' ? r.json : null; }, 20_000, 'the run to reach its gate');
    assert.strictEqual(got.gate.kind, 'prd_approval');
    // A key starts and reads work only: it cannot decide even an unrestricted gate, read the members, or touch settings.
    const kg = await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${run.json.id}/gate`, { token: key, body: { decision: 'approve' } });
    assert.strictEqual(kg.status, 403); assert.match(kg.json.error, /start and read work only/);
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/members`, { token: key })).status, 403);
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items/${run.json.id}`, { token: key })).status, 200, 'reading work still works');
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/governance`, { token: key, body: { autoApproveStages: ['deploy'] } })).status, 403);
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/api-keys`, { token: key })).status, 403);
    // It works only for its own workspace, a tampered secret fails, and revoking it is immediate.
    const other = await newWorkspace(h, 'Other');
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${other.tid}/repos`, { token: key })).status, 403);
    assert.strictEqual((await call(h.base, 'GET', `/v1/runs/${run.json.id}`, { token: key.slice(0, -2) + 'zz' })).status, 401);
    assert.strictEqual((await call(h.base, 'GET', `/v1/runs/${run.json.id}`, { token: key.replace(w.tid, other.tid) })).status, 401);
    await call(h.base, 'DELETE', `/v1/tenants/${w.tid}/api-keys/${made.json.key.id}`, { token: w.token });
    assert.strictEqual((await call(h.base, 'GET', `/v1/runs/${run.json.id}`, { token: key })).status, 401);
});

// ── everything that starts work from somewhere other than the console ────────────────────────────────────
async function apiKey(h: Harness, w: { token: string; tid: string }, name = 'ci'): Promise<string> {
    return (await call(h.base, 'POST', `/v1/tenants/${w.tid}/api-keys`, { token: w.token, body: { name } })).json.token;
}
async function items(h: Harness, w: { token: string; tid: string }): Promise<any[]> { return (await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items`, { token: w.token })).json.items; }

it('attachments: a reference file travels with the work item into every step, and cannot be served as a page', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const up = (body: unknown) => call(h.base, 'POST', `/v1/tenants/${w.tid}/attachments`, { token: w.token, body });
    assert.strictEqual((await up({ name: 'x.exe', mimeType: 'application/x-msdownload', dataBase64: 'AAAA' })).status, 400);
    assert.strictEqual((await up({ name: 'big.txt', mimeType: 'text/plain', dataBase64: Buffer.alloc(2 * 1024 * 1024 + 10, 97).toString('base64') })).status, 400);
    const spec = await up({ name: 'spec.md', mimeType: 'text/markdown', dataBase64: Buffer.from('# Health\nReturn {"status":"ok"}').toString('base64') });
    assert.strictEqual(spec.status, 201); assert.ok(!('dataBase64' in spec.json));
    const html = await up({ name: 'evil.html', mimeType: 'text/html', dataBase64: Buffer.from('<script>alert(1)</script>').toString('base64') });
    const got = await call(h.base, 'GET', `/v1/tenants/${w.tid}/attachments/${html.json.id}`, { token: w.token });
    assert.strictEqual(got.headers.get('content-type'), 'application/octet-stream'); assert.match(got.headers.get('content-disposition') || '', /^attachment/); assert.match(got.headers.get('content-security-policy') || '', /sandbox/);
    const other = await newWorkspace(h, 'Other');
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${other.tid}/attachments/${spec.json.id}`, { token: other.token })).status, 404, 'another workspace cannot read it');
    const r = await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items`, { token: w.token, body: { repoId: repo.id, rawRequest: 'Add a GET /api/health endpoint with a regression test', attachmentIds: [spec.json.id, 'att_not_real_1'] } });
    let v = await settled(h, w, r.json.workItemId);
    assert.deepStrictEqual(v.engine.attachmentsSeen, ['spec.md'], 'the run received the file');
    assert.deepStrictEqual(v.meta.attachments.map((a: any) => a.name), ['spec.md']); assert.strictEqual(v.meta.source, 'web');
    const mock = await up({ name: 'mock.png', mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' });
    await act(h, w, r.json.workItemId, 'message', { text: 'Match this mock.', attachmentIds: [mock.json.id] });
    v = await settled(h, w, r.json.workItemId);
    assert.deepStrictEqual(v.meta.attachments.map((a: any) => a.name), ['spec.md', 'mock.png'], 'a file added in conversation joins the work item');
});

it('start anywhere: bring your own PRD (no PRD gate) or your own code on a branch — and a member cannot use that to skip a restricted gate', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w, 'acme/entry');
    const post = (body: Record<string, unknown>, token = w.token) => call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items`, { token, body: { repoId: repo.id, ...body } });
    const gov = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/governance`, { token: w.token })).json;
    assert.deepStrictEqual(gov.itemPackages.map((p: any) => p.id), ['design_to_production', 'code_to_production']);
    assert.ok(!gov.packages.some((p: any) => p.id === 'code_to_production'), 'entry packages are per work item, never the workspace default');
    await call(h.base, 'POST', `/v1/tenants/${w.tid}/governance`, { token: w.token, body: { lifecyclePackage: 'code_to_production' } });
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/governance`, { token: w.token })).json.governance.lifecyclePackage, 'full');
    assert.strictEqual((await post({ rawRequest: 'Ship my branch please', lifecyclePackage: 'code_to_production' })).status, 400, 'needs a branch');
    assert.strictEqual((await post({ rawRequest: 'Ship my branch please', lifecyclePackage: 'code_to_production', startBranch: 'feature/../../etc' })).status, 400);
    assert.strictEqual((await post({ rawRequest: 'Build my PRD', lifecyclePackage: 'design_to_production' })).status, 400, 'needs the PRD itself');
    assert.strictEqual((await post({ rawRequest: 'Add a health endpoint', startBranch: 'feature/x' })).status, 400, 'a branch needs the code package');
    // Bring your code.
    const code = await post({ rawRequest: 'Verify and ship the rate limiter', lifecyclePackage: 'code_to_production', startBranch: 'feature/rate-limit' });
    assert.strictEqual(code.status, 202, code.text);
    let v = await settled(h, w, code.json.workItemId);
    assert.strictEqual(v.engine.startBranch, 'feature/rate-limit', 'the run was told which branch to build on');
    assert.strictEqual(v.gate.kind, 'pr_approval', 'no PRD gate: it went straight through to the pull-request gate');
    assert.strictEqual(v.workItem.rawRequest, 'Verify and ship the rate limiter', 'the request stays exactly what the human wrote');
    assert.ok(v.engine.rulesApplied.some((r: string) => /^THE CHANGE IS ALREADY WRITTEN/.test(r)), 'the package instruction rides as guidance, not as requirements');
    // Bring your PRD.
    const prd = await post({ rawRequest: 'PRD: weekly P&L email. ' + 'WHEN the scheduler fires Monday 07:00, THE SYSTEM SHALL email each household its prior-week P&L. '.repeat(3), lifecyclePackage: 'design_to_production' });
    v = await settled(h, w, prd.json.workItemId);
    assert.strictEqual(v.gate.kind, 'pr_approval'); assert.strictEqual(v.engine.startBranch, null);
    // An ordinary item in the same workspace still stops at its PRD gate.
    v = await settled(h, w, (await post({ rawRequest: 'Add a GET /api/health endpoint with a regression test' })).json.workItemId);
    assert.strictEqual(v.gate.kind, 'prd_approval');
    // A member cannot skip a gate they are not allowed to approve.
    const inv = await call(h.base, 'POST', `/v1/tenants/${w.tid}/users/invites`, { token: w.token, body: { email: `m${Date.now()}@entry.test` } });
    const member = (await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv.json.link).searchParams.get('invite'), password: 'correct-horse-3' }, headers: { 'X-Auth-Mode': 'token' } })).json.token;
    assert.strictEqual((await post({ rawRequest: 'Verify and ship the feature', lifecyclePackage: 'code_to_production', startBranch: 'feature/y' }, member)).status, 202, 'fine while the PRD gate is open to members');
    await call(h.base, 'POST', `/v1/tenants/${w.tid}/governance`, { token: w.token, body: { adminOnlyGates: ['prd_approval', 'pr_approval', 'merge_confirmation'] } });
    assert.strictEqual((await post({ rawRequest: 'Verify and ship it again', lifecyclePackage: 'code_to_production', startBranch: 'feature/z' }, member)).status, 403);
});

it('bring your code (real git): the run builds on the named branch; a missing branch is a clear error; attachments reach the brief', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-start-'));
    const run = (cwd: string, c: string) => execSync(c, { cwd, stdio: 'pipe' }).toString().trim();
    try {
        const remote = path.join(root, 'remote.git'); fs.mkdirSync(remote); run(remote, 'git init -q --bare -b main');
        const seed = path.join(root, 'seed'); run(root, `git clone -q "${remote}" seed`);
        const commit = (msg: string) => run(seed, `git add -A && git -c user.name=t -c user.email=t@t.test commit -q -m "${msg}"`);
        fs.writeFileSync(path.join(seed, 'app.py'), 'v1\n'); commit('base'); run(seed, 'git push -q origin HEAD:main');
        run(seed, 'git checkout -q -b feature/limiter'); fs.writeFileSync(path.join(seed, 'limiter.py'), 'def allow(): return True\n'); commit('limiter'); run(seed, 'git push -q origin feature/limiter');
        // A run's sandbox: a clone that only has main checked out.
        const repo = path.join(root, 'sandbox', 'repo'); fs.mkdirSync(path.dirname(repo)); run(root, `git clone -q --single-branch --branch main "${remote}" "${repo}"`);
        assert.ok(!fs.existsSync(path.join(repo, 'limiter.py')));
        const ref = await prepareStartBranch(repo, 'feature/limiter');
        assert.strictEqual(ref, 'origin/feature/limiter');
        run(repo, `git worktree add -q -b aidlc/sbx_1 "${path.join(root, 'wt')}" ${ref}`);   // exactly what the engine's sandbox does with its base
        assert.ok(fs.existsSync(path.join(root, 'wt', 'limiter.py')), 'the work branch starts from the human\'s code');
        assert.strictEqual(run(path.join(root, 'wt'), 'git rev-list --count origin/main..HEAD'), '1');
        await assert.rejects(prepareStartBranch(repo, 'feature/nope'), /does not exist on the repository/);
        await assert.rejects(prepareStartBranch(repo, 'x; rm -rf /'), /not a valid branch name/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
    // Attachments: text is inlined for every model; binaries go only to a model that can read them.
    const files = [{ name: 'spec.md', mimeType: 'text/markdown', dataBase64: Buffer.from('# Spec\nReturn ok').toString('base64') }, { name: 'mock.png', mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' }];
    const ref = referenceFrom(files, 'deepseek');
    assert.match(ref, /--- spec\.md ---\n# Spec\nReturn ok/);
    assert.match(ref, /mock\.png \(image\/png\) was attached\. If you can see it[\s\S]*do NOT guess its contents/, 'true whichever model a stage runs on');
    assert.strictEqual(referenceFrom(files, 'anthropic'), ref, 'the wording does not depend on the default provider');
    assert.strictEqual(referenceFrom([], 'anthropic'), '');
});

it('browser tests: a UI run stores its screenshot with the work item; only that workspace can open it', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w, 'acme/web');
    const wid = await submit(h, w, repo.id, '[ui] Add a pricing banner to the landing page with a test');
    await settled(h, w, wid);
    let v = await act(h, w, wid, 'gate', { decision: 'approve' });
    assert.strictEqual(v.gate.kind, 'pr_approval');
    const events = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items/${wid}/events`, { token: w.token })).json.events;
    const of = (t: string) => events.filter((e: any) => e.type === `obs.${t}`).map((e: any) => e.payload.payload);
    const shot = of('browser.screenshot')[0];
    assert.match(shot.imageUrl, new RegExp(`^/v1/tenants/${w.tid}/artifacts/run_[^/]+_01_desktop-home\\.png$`));
    assert.strictEqual(of('test.a11y')[0].top[0].id, 'image-alt'); assert.strictEqual(of('test.perf')[0].loadMs, 412);
    const img = await fetch(h.base + shot.imageUrl, { headers: { Authorization: `Bearer ${w.token}` } });
    assert.strictEqual(img.status, 200); assert.strictEqual(img.headers.get('content-type'), 'image/png'); assert.match(img.headers.get('content-security-policy') || '', /sandbox/);
    assert.deepStrictEqual([...new Uint8Array(await img.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    const other = await newWorkspace(h, 'Other');
    assert.strictEqual((await call(h.base, 'GET', shot.imageUrl.replace(w.tid, other.tid), { token: other.token })).status, 404);
    assert.strictEqual((await call(h.base, 'GET', shot.imageUrl, { token: other.token })).status, 403);
    // The upload door only opens for a live run, with that run's own token.
    assert.strictEqual((await call(h.base, 'POST', '/internal/runs/run_nope/artifacts', { body: { name: 'x.png', contentType: 'image/png', dataBase64: 'AAAA' } })).status, 401);
    assert.strictEqual((await call(h.base, 'POST', '/internal/runs/run_nope/artifacts', { token: signToken({ sub: 'run_nope', tid: w.tid, role: 'runner' }), body: { name: 'x.png', contentType: 'image/png', dataBase64: 'AAAA' } })).status, 410);
});

it('preview server: started in the sandbox with ordinary commands, refused when it would test the wrong thing, and always stopped — tree and all', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-prev-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<h1>ok</h1>');
    const sandbox = { worktreeOf: (_id: string) => dir };
    const freePort = async () => { const t = http.createServer(); const p2 = await listen(t); await new Promise((r) => t.close(r)); return p2; };
    try {
        const port = await freePort();
        // "python -m http.server" and "npm run dev"-style commands were refused by the agent's one-shot command runner; they start here.
        const seen = await withPreviewServer({ sandbox }, 'sbx', `python3 -m http.server ${port} --bind 127.0.0.1`, port, () => undefined, async (url) => (await fetch(url + '/index.html')).text());
        assert.strictEqual(seen, '<h1>ok</h1>');
        await assert.rejects(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) }), 'stopped afterwards');
        const busy = http.createServer((_q, r) => r.end('other app')); const busyPort = await listen(busy);
        assert.match(((await withPreviewServer({ sandbox }, 'sbx', 'sleep 30', busyPort, () => undefined, async () => 'ran')) as any).details, /already in use by something else/); busy.close();
        assert.match(((await withPreviewServer({ sandbox }, 'sbx', 'echo boom; exit 3', await freePort(), () => undefined, async () => 'ran')) as any).details, /start command exited \(code 3\)[\s\S]*boom/);
        assert.match(((await withPreviewServer({ sandbox }, 'sbx', 'sleep 1', 4173.5, () => undefined, async () => 'ran')) as any).details, /whole number/);
        assert.match(((await withPreviewServer({ sandbox: {} }, 'sbx', 'sleep 1', 4173, () => undefined, async () => 'ran')) as any).details, /known working directory/);
        // A launcher that forks (as npm/npx do): the whole tree is stopped, not just the shell.
        const p3 = await freePort();
        await withPreviewServer({ sandbox }, 'sbx', `(python3 -m http.server ${p3} --bind 127.0.0.1 & echo $! > child.pid; wait)`, p3, () => undefined, async () => 'ran');
        const orphan = Number(fs.readFileSync(path.join(dir, 'child.pid'), 'utf8'));
        await until(async () => { try { process.kill(orphan, 0); return false; } catch { return true; } }, 5000, 'the spawned server to be gone');
        // A launcher that hands off to a background server and exits is still "up".
        const p4 = await freePort();
        assert.strictEqual(await withPreviewServer({ sandbox }, 'sbx', `python3 -m http.server ${p4} --bind 127.0.0.1 & sleep 0.2`, p4, () => undefined, async () => 'ran'), 'ran');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('browser tests (real Chromium): the app is started in the sandbox, filmed, and checked for accessibility and load time', async () => {
    let chromium: any; try { chromium = require('playwright').chromium; const b = await chromium.launch(); await b.close(); } catch { console.log('      (skipped: no Chromium for Playwright on this machine)'); return; }
    const { runBrowserSession } = require('../engine/orchestrator/ports.playwright');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-web-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="en"><head><title>Shop</title></head><body><h1>Shop</h1><img src="logo.png"><a href="/pricing.html">Pricing</a></body></html>');
    fs.writeFileSync(path.join(dir, 'pricing.html'), '<!doctype html><html lang="en"><head><title>Pricing</title></head><body><main><h1>Pricing</h1><p>Free.</p></main></body></html>');
    fs.writeFileSync(path.join(dir, 'logo.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
    const port = 20000 + Math.floor(Math.random() * 20000);
    const sandbox = { worktreeOf: (_id: string) => dir };
    const saved: Array<{ name: string; contentType: string; bytes: number }> = [];
    setArtifactSink(async (a) => { saved.push({ name: a.name, contentType: a.contentType, bytes: a.data.length }); return { ref: a.name, url: `/v1/tenants/t/artifacts/${a.name}` }; });
    const emitted: any[] = [];
    try {
        const report: any = await withPreviewServer({ sandbox }, 'sbx', `python3 -m http.server ${port} --bind 127.0.0.1`, port, (e) => emitted.push(e),
            (previewUrl) => runBrowserSession({ workItemId: 'wi_1', previewUrl, viewports: ['desktop'], journeys: [{ name: 'home', path: '/' }, { name: 'pricing', path: '/pricing.html' }, { name: 'missing', path: '/nope.html' }], stage: 'testing' }, (e: any) => emitted.push(e)));
        assert.strictEqual(report.available, true, report.details);
        assert.strictEqual(report.passed, 2); assert.strictEqual(report.failed, 1, 'a 404 page is a failure, not a pass');
        const by = (t: string) => emitted.filter((e) => e.type === t).map((e) => e.payload);
        assert.deepStrictEqual(by('test.case').map((c) => `${c.name}:${c.status}`), ['desktop:home:passed', 'desktop:pricing:passed', 'desktop:missing:failed']);
        const home = by('test.a11y').find((x) => x.journey === 'home');
        assert.ok(home.top.some((v: any) => v.id === 'image-alt'), 'the image without alt text is caught'); assert.ok(home.serious >= 1);
        assert.ok(!by('test.a11y').find((x) => x.journey === 'pricing').top.some((v: any) => v.id === 'image-alt'));
        const perf = by('test.perf').find((x) => x.journey === 'home'); assert.ok(perf.loadMs > 0 && perf.requests >= 2, JSON.stringify(perf));
        assert.ok(saved.filter((a) => a.contentType === 'image/png').length >= 3, 'a screenshot per page');
        const videos = saved.filter((a) => a.contentType === 'video/webm'); assert.strictEqual(videos.length, 3, 'a video per journey'); assert.ok(videos.every((x) => x.bytes > 1000));
        assert.strictEqual(by('browser.video').length, 3);
        await assert.rejects(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) }), 'the preview server is stopped afterwards');
        // An app that never starts is reported, not hung on (60s cap is the product limit; here the command exits at once).
    } finally { setArtifactSink(null); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('chat approvals: a linked Slack or Teams identity decides gates with its own role; an unlinked one cannot', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Chat'); const repo = await connectTokenRepo(h, w, 'acme/chatops');
    const integ = (body: unknown) => call(h.base, 'POST', `/v1/tenants/${w.tid}/integrations`, { token: w.token, body });
    const slackSecret = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    assert.strictEqual((await integ({ slackSigningSecret: slackSecret })).status, 200);
    const slack = async (text: string, uid = 'U_ADA') => {
        const raw = new URLSearchParams({ command: '/aidlc', text, user_name: 'ada', user_id: uid, trigger_id: crypto.randomUUID() }).toString(), ts = String(Math.floor(Date.now() / 1000));
        const sig = 'v0=' + crypto.createHmac('sha256', slackSecret).update(`v0:${ts}:${raw}`).digest('hex');
        return (await call(h.base, 'POST', `/integrations/slack/${w.tid}/command`, { raw, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Slack-Request-Timestamp': ts, 'X-Slack-Signature': sig } })).json.text as string;
    };
    const wid = await submit(h, w, repo.id, 'Add a GET /api/health endpoint with a regression test'); await settled(h, w, wid);
    assert.match(await slack(`approve ${wid}`), /link your identity first/);
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items/${wid}`, { token: w.token })).json.gate.kind, 'prd_approval', 'nothing was decided');
    // Link: the code only works for a signed-in member of THIS workspace, once.
    const code = /link=([A-Za-z0-9_-]+)/.exec(await slack('link'))![1];
    const other = await newWorkspace(h, 'Other');
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${other.tid}/chat-link/${code}`, { token: other.token, body: {} })).status, 404);
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/chat-link/${code}`, { token: w.token })).json.name, 'ada');
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/chat-link/${code}`, { token: w.token, body: {} })).status, 200);
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/chat-link/${code}`, { token: w.token, body: {} })).status, 404, 'a link works once');
    assert.match(await slack('link'), new RegExp(`already linked to ${w.email}`));
    assert.match(await slack(`approve ${wid}`, 'U_SOMEONE_ELSE'), /link your identity first/, 'another Slack user is still a stranger');
    assert.match(await slack(`approve ${wid}`), new RegExp(`Approved as ${w.email}`));
    let v = await settled(h, w, wid);
    assert.strictEqual(v.gate.kind, 'pr_approval');
    const entries = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/audit`, { token: w.token })).json.entries;
    assert.ok(entries.some((e: any) => e.action === 'workitem.gate' && e.target === wid && e.actor === w.email && e.detail.gate === 'prd_approval'), 'the decision is on the audit trail under the real account');
    assert.ok(entries.some((e: any) => e.action === 'chat.linked'));
    // The same rules as the console: with two approvers required, one chat approval is not enough.
    await call(h.base, 'POST', `/v1/tenants/${w.tid}/governance`, { token: w.token, body: { approvalsRequired: 2, blockSelfApproval: false } });
    assert.match(await slack(`approve ${wid}`), /1 more approver\(s\) needed/);
    assert.match(await slack(`approve ${wid}`), /already approved this gate/);
    assert.match(await slack(`reject ${wid} not this way`), /Rejected as/);
    await settled(h, w, wid);
    // Teams: an outgoing webhook, HMAC-verified with its security token.
    const teamsSecret = crypto.randomBytes(32).toString('base64');
    assert.strictEqual((await integ({ teamsSecret })).status, 200);
    const teams = async (text: string, key = teamsSecret) => {
        const raw = JSON.stringify({ type: 'message', text: `<at>AIDLC</at> ${text}`, from: { id: '29:abc', name: 'Grace', aadObjectId: 'aad-grace' } });
        const r = await call(h.base, 'POST', `/integrations/teams/${w.tid}/webhook`, { raw, headers: { 'Content-Type': 'application/json', Authorization: `HMAC ${crypto.createHmac('sha256', Buffer.from(key, 'base64')).update(raw).digest('base64')}` } });
        return r.status === 200 ? r.json.text as string : `HTTP ${r.status}`;
    };
    assert.strictEqual(await teams('status wi_x', crypto.randomBytes(32).toString('base64')), 'HTTP 401');
    assert.match(await teams('Add a GET /api/version endpoint with a regression test'), /Started \*\*Add a GET \/api\/version endpoint with a regression test\*\* on acme\/chatops/);
    const fromTeams = (await items(h, w)).find((x) => x.source === 'teams'); assert.ok(fromTeams);
    await settled(h, w, fromTeams.id);
    assert.match(await teams(`approve ${fromTeams.id}`), /link your identity first/);
});

it('ticket trackers: an issue labelled "aidlc" in Linear, Jira or GitHub becomes one gated run', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Tickets'); await connectTokenRepo(h, w, 'acme/tracker');
    const integ = (body: unknown) => call(h.base, 'POST', `/v1/tenants/${w.tid}/integrations`, { token: w.token, body });
    // Linear (signed)
    const linSecret = 'lin_wh_0123456789abcdef0123';
    await integ({ linearSecret: linSecret });
    const linear = (ev: unknown, secret = linSecret) => { const raw = JSON.stringify(ev); return call(h.base, 'POST', `/integrations/linear/${w.tid}/webhook`, { raw, headers: { 'Content-Type': 'application/json', 'Linear-Signature': crypto.createHmac('sha256', secret).update(raw).digest('hex') } }); };
    const issue = (labels: string[]) => ({ action: 'update', type: 'Issue', url: 'https://linear.app/acme/issue/ENG-42', data: { id: 'lin-uuid-42', identifier: 'ENG-42', title: 'Export fails for empty carts', description: 'Steps: open an empty cart, click Export. Expected a CSV with headers only.', labels: labels.map((name) => ({ name })) } });
    assert.strictEqual((await linear(issue(['AIDLC']), 'wrong-secret-wrong-secret')).status, 401);
    assert.strictEqual((await linear(issue(['bug']))).json.ignored, true, 'without the label nothing happens');
    const made = await linear(issue(['bug', 'Sliploop']));
    assert.match(made.json.workItemId, /^wi_/);
    assert.strictEqual((await linear(issue(['bug', 'AIDLC']))).json.workItemId, null, 'the same ticket never starts a second run');
    let wi = (await items(h, w)).find((x) => x.id === made.json.workItemId);
    assert.strictEqual(wi.source, 'ticket'); assert.strictEqual(wi.title, 'ENG-42: Export fails for empty carts'); assert.strictEqual(wi.signal.link, 'https://linear.app/acme/issue/ENG-42');
    assert.match(wi.rawRequest, /Expected a CSV with headers only/);
    await settled(h, w, wi.id);
    // Jira (secret URL; description arrives as a document tree)
    const url = new URL((await integ({ jira: 'rotate' })).json.jiraWebhookUrl);
    const jira = (token: string) => call(h.base, 'POST', `${url.pathname}?token=${token}`, { body: { webhookEvent: 'jira:issue_updated', issue: { id: '10042', key: 'SHOP-7', self: 'https://acme.atlassian.net/rest/api/3/issue/10042', fields: { summary: 'Rate-limit the login endpoint', labels: ['aidlc'], description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Five attempts per minute per IP.' }] }] } } } } });
    assert.strictEqual((await jira('nope')).status, 401);
    const j = await jira(url.searchParams.get('token')!);
    wi = (await items(h, w)).find((x) => x.id === j.json.workItemId);
    assert.strictEqual(wi.title, 'SHOP-7: Rate-limit the login endpoint'); assert.match(wi.rawRequest, /Five attempts per minute per IP\./); assert.strictEqual(wi.signal.link, 'https://acme.atlassian.net/browse/SHOP-7');
    assert.ok(!JSON.stringify((await call(h.base, 'GET', `/v1/tenants/${w.tid}/integrations`, { token: w.token })).json).includes(url.searchParams.get('token')!), 'the Jira URL secret is shown once, never again');
    await settled(h, w, wi.id);
    // GitHub Issues (through the App's signed webhook)
    const w2 = await newWorkspace(h, 'GH');
    h.idp.app.installations[8181] = { account: 'acme', repos: [{ full_name: 'acme/app', default_branch: 'main' }] }; h.idp.github.installations.push(8181);
    const { cookie } = await startInstall(h, w2);
    await call(h.base, 'GET', '/auth/github/callback?code=ok&installation_id=8181&setup_action=install', { cookie });
    const inst = (await call(h.base, 'GET', `/v1/tenants/${w2.tid}/github`, { token: w2.token })).json.installations[0];
    await call(h.base, 'POST', `/v1/tenants/${w2.tid}/repos`, { token: w2.token, body: { installationId: inst.id, fullName: 'acme/app' } });
    const gh = (ev: unknown) => { const raw = JSON.stringify(ev); return call(h.base, 'POST', '/webhooks/github', { raw, headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'issues', 'X-Hub-Signature-256': 'sha256=' + crypto.createHmac('sha256', 'whsec-test').update(raw).digest('hex') } }); };
    await gh({ action: 'labeled', label: { name: 'aidlc' }, installation: { id: 8181 }, repository: { full_name: 'acme/app' }, issue: { id: 9001, number: 17, title: 'Add a dark mode toggle', body: 'In settings.', html_url: 'https://github.com/acme/app/issues/17' } });
    const ghItem = await until(async () => (await items(h, w2)).find((x) => x.source === 'ticket'), 5000, 'the GitHub issue run');
    assert.strictEqual(ghItem.title, '#17: Add a dark mode toggle'); await settled(h, w2, ghItem.id);
});

it('metric sources: a number is read from your monitoring on a schedule — and never from a private address', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Prom');
    let value = '0.42';
    const prom = http.createServer((req, res) => { if (req.headers.authorization !== 'Bearer prom-token-123') { res.writeHead(401); return res.end('{}'); } res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ status: 'success', data: { result: [{ metric: {}, value: [1700000000, value] }] } })); });
    const port = await listen(prom);
    const add = (body: Record<string, unknown>) => call(h.base, 'POST', `/v1/tenants/${w.tid}/metric-sources`, { token: w.token, body: { name: 'error_rate', label: 'Error rate', unit: '%', target: 1, goodWhen: 'below', path: 'data.result[0].value[1]', ...body } });
    try {
        for (const bad of ['http://169.254.169.254/latest/meta-data/', 'https://127.0.0.1/metrics', 'https://localhost/x', 'file:///etc/passwd', `http://127.0.0.1:${port}/api/v1/query`]) assert.strictEqual((await add({ url: bad })).status, 400, bad);
        process.env.AIDLC_METRICS_ALLOW_HOSTS = `127.0.0.1:${port}`;
        const url = `http://127.0.0.1:${port}/api/v1/query?query=rate(errors[5m])`;
        assert.match((await add({ url })).json.error, /HTTP 401/, 'a source that cannot be read is refused at save time');
        assert.match((await add({ url, bearerToken: 'prom-token-123', path: 'data.nope' })).json.error, /nothing numeric at "data\.nope"/);
        const ok = await add({ url, bearerToken: 'prom-token-123' });
        assert.strictEqual(ok.status, 201, ok.text); assert.strictEqual(ok.json.value, 0.42);
        const listed = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/metric-sources`, { token: w.token })).json.sources;
        assert.strictEqual(listed.length, 1); assert.strictEqual(listed[0].lastValue, 0.42); assert.ok(!JSON.stringify(listed).includes('prom-token') && !JSON.stringify(listed).includes('query='), 'neither the token nor the full URL is sent back');
        value = '3.5';
        await h.app.tickSchedules(Date.now() + 10 * 60_000); // not due: polled hourly
        let a = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/analytics`, { token: w.token })).json;
        assert.strictEqual(a.metrics[0].value, 0.42); assert.deepStrictEqual(a.proposals, []);
        await h.app.tickSchedules(Date.now() + 61 * 60_000);
        a = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/analytics`, { token: w.token })).json;
        assert.strictEqual(a.metrics[0].value, 3.5); assert.strictEqual(a.metrics[0].onTarget, false);
        assert.deepStrictEqual(a.proposals.map((x: any) => x.id), ['metric:error_rate'], 'the reading from monitoring drives a proposal');
        assert.strictEqual((await call(h.base, 'DELETE', `/v1/tenants/${w.tid}/metric-sources/${listed[0].id}`, { token: w.token })).status, 200);
    } finally { delete process.env.AIDLC_METRICS_ALLOW_HOSTS; prom.close(); }
});

it('plans + payments: the free plan is capped; a paid order credits exactly what the SERVER priced, once; a run on our key needs credits', async () => {
    // A payment provider that issues orders (the real one is only reachable with live keys).
    const orders: any[] = [];
    // Payments are what Razorpay's API says they are: `payments[orderId]` is the truth the platform must ask for.
    const payments: Record<string, any[]> = {};
    const rz = http.createServer(async (req, res) => {
        const m = /^\/v1\/orders\/([^/]+)\/payments$/.exec(req.url || '');
        if (req.method === 'GET' && m) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ items: payments[m[1]] || [] })); }
        const b = JSON.parse(await body(req)); const o = { id: `order_${String(orders.length + 1).padStart(8, 'x')}`, amount: b.amount, currency: b.currency, notes: b.notes, status: 'created' }; orders.push(o); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); });
    const captured = (orderId: string, id: string, amount: number, currency = 'INR') => { payments[orderId] = [{ id, order_id: orderId, amount, currency, status: 'captured', created_at: 1 }]; };
    const rzPort = await listen(rz);
    const keep = { ...process.env };
    Object.assign(process.env, { RAZORPAY_KEY_ID: 'rzp_test_key', RAZORPAY_KEY_SECRET: 'rzp_test_secret', RAZORPAY_API_URL: `http://127.0.0.1:${rzPort}`, AIDLC_TEAM_PLAN_INR: '4999', AIDLC_FREE_RUNS_PER_DAY: '2' });
    await harness();   // make sure the shared env (KEK, fake GitHub) is in place
    const store = new InMemoryDataStore();
    const app = createApp({ store, engine: 'fake', rateLimit: false, sandbox: (hub, cb) => new ProcessSandboxProvider({ hub, callbackBaseUrl: cb }) });
    const base = `http://127.0.0.1:${await listen(app.server)}`;
    const h2 = { app, base, store, idp: (await harness()).idp } as Harness;
    try {
        const w = await newWorkspace(h2, 'Paying'); const repo = await connectTokenRepo(h2, w, 'acme/paid');
        const post = (p: string, b: unknown, token = w.token) => call(base, 'POST', `/v1/tenants/${w.tid}${p}`, { token, body: b });
        const sign = (orderId: string, paymentId: string, secret = 'rzp_test_secret') => crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
        const bal = async () => (await call(base, 'GET', `/v1/tenants/${w.tid}/billing/balance`, { token: w.token })).json;
        assert.deepStrictEqual((await bal()).packs.map((p: any) => [p.amountInr, p.credits]), [[500, 50000], [2000, 200000], [10000, 1000000]]);
        // Top-up
        assert.strictEqual((await post('/billing/order', { amountInr: 1, credits: 99999999 })).status, 400, 'only the listed packs');
        const o = (await post('/billing/order', { amountInr: 500, credits: 99999999 })).json;
        assert.strictEqual(orders[0].amount, 50000); assert.strictEqual(o.credits, 50000, 'the client cannot name its own credits');
        assert.strictEqual((await post('/billing/verify', { orderId: o.order.id, paymentId: 'pay_1', signature: sign(o.order.id, 'pay_1', 'forged') })).status, 400);
        assert.strictEqual((await post('/billing/verify', { orderId: 'order_unknown', paymentId: 'pay_1', signature: sign('order_unknown', 'pay_1') })).status, 400);
        assert.strictEqual((await bal()).balance, 70000, 'nothing credited yet');
        // A correctly signed callback is NOT proof of payment: until Razorpay's API shows it captured, nothing is applied.
        const early = await post('/billing/verify', { orderId: o.order.id, paymentId: 'pay_1', signature: sign(o.order.id, 'pay_1') });
        assert.strictEqual(early.status, 202); assert.strictEqual(early.json.pending, true); assert.strictEqual((await bal()).balance, 70000, 'not captured yet — nothing credited');
        captured(o.order.id, 'pay_1', 50000);
        const burst = await Promise.all(Array.from({ length: 6 }, () => post('/billing/verify', { orderId: o.order.id, paymentId: 'pay_1', signature: sign(o.order.id, 'pay_1'), credits: 99999999 })));
        assert.strictEqual(burst.filter((r) => !r.json.alreadyCredited).length, 1, 'six confirmations at once credit exactly once');
        assert.ok(burst.every((r) => r.json.balance === 120000));
        assert.strictEqual((await post('/billing/verify', { orderId: o.order.id, paymentId: 'pay_1', signature: sign(o.order.id, 'pay_1') })).json.alreadyCredited, true);
        assert.strictEqual((await bal()).balance, 120000, 'a replayed confirmation credits nothing');
        // Free plan cap, then the Team plan lifts it.
        const start = () => post('/work-items', { repoId: repo.id, rawRequest: 'Add a GET /api/health endpoint with a regression test' });
        const first = await start(); assert.strictEqual(first.status, 202); assert.strictEqual((await start()).status, 202);
        const capped = await start(); assert.strictEqual(capped.status, 400); assert.match(capped.json.error, /free plan starts up to 2 work items a day/);
        let plans = (await call(base, 'GET', `/v1/tenants/${w.tid}/billing/plans`, { token: w.token })).json;
        assert.strictEqual(plans.current, 'free'); assert.strictEqual(plans.plans.find((p: any) => p.id === 'team').price, '₹4,999 / 30 days'); assert.strictEqual(plans.plans.find((p: any) => p.id === 'team').action, 'buy');
        const sub = (await post('/billing/subscribe', {})).json;
        assert.strictEqual(orders.at(-1).amount, 499900);
        captured(sub.order.id, 'pay_2', 499900);
        const paid = await post('/billing/verify', { orderId: sub.order.id, paymentId: 'pay_2', signature: sign(sub.order.id, 'pay_2') });
        assert.strictEqual(paid.json.plan, 'team'); assert.ok(Date.parse(paid.json.until) > Date.now() + 29 * 86400e3);
        assert.strictEqual((await bal()).balance, 120000, 'a plan payment is not credits');
        plans = (await call(base, 'GET', `/v1/tenants/${w.tid}/billing/plans`, { token: w.token })).json; assert.strictEqual(plans.current, 'team');
        // A 12-month pass: priced by the server at ten months, extends the current period by a year.
        const yr = (await post('/billing/subscribe', { period: 'year' })).json;
        assert.strictEqual(orders.at(-1).amount, 4999000);
        captured(yr.order.id, 'pay_year', 4999000);
        const paidYr = await post('/billing/verify', { orderId: yr.order.id, paymentId: 'pay_year', signature: sign(yr.order.id, 'pay_year') });
        assert.ok(Date.parse(paidYr.json.until) > Date.now() + (29 + 364) * 86400e3, 'a year on top of the month already bought');
        // An order paid with a SHORT amount is refused even when Razorpay reports it captured.
        const short = (await post('/billing/order', { amountInr: 2000 })).json; captured(short.order.id, 'pay_short', 100);
        assert.strictEqual((await post('/billing/verify', { orderId: short.order.id, paymentId: 'pay_short', signature: sign(short.order.id, 'pay_short') })).status, 400);
        assert.strictEqual((await bal()).balance, 120000, 'a mismatched amount credits nothing');
        // Webhook: unsigned / forged → 401. Signed, but its body lies about the amount → the API decides (still pending → nothing).
        process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test';
        const hook = (o: unknown, secret = 'whsec_test') => { const raw = JSON.stringify(o); return fetch(`${base}/webhooks/razorpay`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': crypto.createHmac('sha256', secret).update(raw).digest('hex') }, body: raw }); };
        const wh = (await post('/billing/order', { amountInr: 2000 })).json;
        const lie = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_wh', order_id: wh.order.id, amount: 200000, currency: 'INR', status: 'captured' } } } };
        assert.strictEqual((await hook(lie, 'wrong')).status, 401);
        assert.strictEqual((await hook(lie)).status, 200); assert.strictEqual((await bal()).balance, 120000, 'the webhook body alone grants nothing');
        captured(wh.order.id, 'pay_wh', 200000);
        assert.strictEqual((await hook(lie)).status, 200); assert.strictEqual((await bal()).balance, 320000, 'once the API confirms it, the webhook applies it');
        assert.strictEqual((await hook(lie)).status, 200); assert.strictEqual((await bal()).balance, 320000, 'a redelivered webhook applies nothing');
        // Crash after the credit but before the order was marked: retrying finds the payment already in the wallet — no second credit.
        const crash = (await post('/billing/order', { amountInr: 500 })).json; captured(crash.order.id, 'pay_crash', 50000);
        await post('/billing/verify', { orderId: crash.order.id, paymentId: 'pay_crash', signature: sign(crash.order.id, 'pay_crash') });
        const afterCrash = (await bal()).balance;
        const ord = await store.docGet<any>(w.tid, 'orders', crash.order.id); delete ord.creditedAt; await store.docPut(w.tid, 'orders', crash.order.id, ord);
        await store.docPut('_platform', 'pay_done', 'pay_crash', { tid: w.tid, orderId: crash.order.id, at: new Date(Date.now() - 600e3).toISOString(), via: 'test' });   // a claim left behind
        const again = await post('/billing/verify', { orderId: crash.order.id, paymentId: 'pay_crash', signature: sign(crash.order.id, 'pay_crash') });
        assert.strictEqual(again.json.alreadyCredited, true); assert.strictEqual((await bal()).balance, afterCrash, 'never credited twice');
        // A claim left by a crash BEFORE the credit: taken over after two minutes and applied once.
        const stuck = (await post('/billing/order', { amountInr: 500 })).json; captured(stuck.order.id, 'pay_stuck', 50000);
        await store.docPut('_platform', 'pay_done', 'pay_stuck', { tid: w.tid, orderId: stuck.order.id, at: new Date(Date.now() - 600e3).toISOString(), via: 'crashed' });
        const before2 = (await bal()).balance;
        assert.strictEqual((await post('/billing/verify', { orderId: stuck.order.id, paymentId: 'pay_stuck', signature: sign(stuck.order.id, 'pay_stuck') })).status, 200);
        assert.strictEqual((await bal()).balance, before2 + 50000, 'a stale claim does not strand the payment');
        // Reconciliation: no callback, no webhook — the sweep still finds it.
        const lost = (await post('/billing/order', { amountInr: 500 })).json; captured(lost.order.id, 'pay_lost', 50000);
        assert.strictEqual(await app.reconcilePayments(), 0, 'not due yet: the first check is 30 s after the order');
        assert.strictEqual(await app.reconcilePayments(Date.now() + 31_000), 1); assert.strictEqual((await bal()).balance, 470000);
        assert.strictEqual(await app.reconcilePayments(Date.now() + 31_000), 0, 'a second sweep applies nothing');
        // Back-off: an order never paid is checked at 30 s × n³ and dropped after its 3-day check.
        const never = (await post('/billing/order', { amountInr: 500 })).json;
        const t0 = Date.now(); let checks = 0;
        for (const at of [31e3, 60e3, 241e3, 245e3, 811e3, 3 * 86400e3 + 1e3, 4 * 86400e3]) { const before = await store.docGet<any>('_platform', 'pay_pending', never.order.id); await app.reconcilePayments(t0 + at); const after = await store.docGet<any>('_platform', 'pay_pending', never.order.id); if (before && (!after || after.n !== before.n)) checks++; }
        assert.strictEqual(checks, 4, 'checked at 30 s, 4 m, 13.5 m, then the 3-day cut-off — not on every sweep');
        assert.strictEqual(await store.docGet('_platform', 'pay_pending', never.order.id), null, 'given up after 3 days');
        delete process.env.RAZORPAY_WEBHOOK_SECRET;
        await settled(h2, w, first.json.workItemId);
        const third = await start(); assert.strictEqual(third.status, 202, 'no daily cap on Team');
        // A run on the platform's model key needs credits; a workspace with its own key is never blocked.
        await until(async () => { const all = (await call(base, 'GET', `/v1/tenants/${w.tid}/work-items`, { token: w.token })).json.items; return all.every((x: any) => x.status !== 'running' && x.status !== 'queued'); }, 30_000, 'steps to finish');
        process.env.AIDLC_OPENAI_COMPAT_API_KEY = 'platform-model-key-123';
        await store.docPut(w.tid, 'credits', 'wallet', { balance: 0, rate: 2 });
        const broke = await start(); const bv = await settled(h2, w, broke.json.workItemId);
        assert.strictEqual(bv.status, 'failed'); 
        const errs = (await call(base, 'GET', `/v1/tenants/${w.tid}/work-items/${broke.json.workItemId}/events`, { token: w.token })).json.events.filter((e: any) => e.type === 'run.error');
        assert.match(errs[0].payload.error, /out of credits — top up/);
        await post('/secrets', { name: 'MODEL_API_KEY', value: 'sk-their-own-key-12345' });
        await store.docPut(w.tid, 'credits', 'wallet', { balance: 5000, rate: 2 });
        const own = await start(); assert.strictEqual((await settled(h2, w, own.json.workItemId)).status, 'awaiting_gate', 'their own key: not blocked by our wallet');
        assert.strictEqual((await bal()).balance, 5000, 'a run on their own key is paid to their provider: no credits are charged');
        assert.strictEqual((await store.listRuns(w.tid)).find((r: any) => r.workItemId === own.json.workItemId)?.ownModelKey, true);
    } finally { for (const k of ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_API_URL', 'AIDLC_TEAM_PLAN_INR', 'AIDLC_FREE_RUNS_PER_DAY', 'AIDLC_OPENAI_COMPAT_API_KEY']) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } app.server.close(); rz.close(); }
});

it('review fixes: queued work starts when a slot frees; a key cannot launder a self-approval; a failed ticket can retry; stray requests are refused', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Fixes'); const repo = await connectTokenRepo(h, w, 'acme/fixes');
    const T = `/v1/tenants/${w.tid}`;
    // One step at a time for this workspace: the second submission waits in line instead of vanishing.
    await call(h.base, 'POST', `${T}/config`, { token: w.token, body: { overrides: { maxConcurrentRuns: 1 } } });
    const first = await submit(h, w, repo.id, 'Add a GET /api/health endpoint with a regression test');
    const second = await submit(h, w, repo.id, 'Add a GET /api/version endpoint with a regression test');
    await settled(h, w, first);
    const v2 = await settled(h, w, second);
    assert.strictEqual(v2.status, 'awaiting_gate', 'the queued item ran once the first step finished');
    // Self-approval: work started with MY api key is my work.
    await call(h.base, 'POST', `${T}/governance`, { token: w.token, body: { adminOnlyGates: ['prd_approval', 'pr_approval', 'merge_confirmation'] } });
    const inv = await call(h.base, 'POST', `${T}/users/invites`, { token: w.token, body: { email: `second${Date.now()}@fixes.test`, role: 'admin' } });
    const admin2 = (await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv.json.link).searchParams.get('invite'), password: 'correct-horse-9' }, headers: { 'X-Auth-Mode': 'token' } })).json.token;
    const key = await apiKey(h, w, 'mine');
    const viaKey = (await call(h.base, 'POST', '/v1/runs', { token: key, body: { intent: 'Add a GET /api/ping endpoint with a regression test' } })).json.id;
    await settled(h, w, viaKey);
    const mine = await call(h.base, 'POST', `${T}/work-items/${viaKey}/gate`, { token: w.token, body: { decision: 'approve' } });
    assert.strictEqual(mine.status, 403); assert.match(mine.json.error, /you submitted this work item/);
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${viaKey}/gate`, { token: admin2, body: { decision: 'approve' } })).status, 202, 'a different admin can');
    await settled(h, w, viaKey);
    // Editing the PRD at a restricted gate needs the right to decide it.
    const memberInv = await call(h.base, 'POST', `${T}/users/invites`, { token: w.token, body: { email: `member${Date.now()}@fixes.test` } });
    const member = (await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(memberInv.json.link).searchParams.get('invite'), password: 'correct-horse-8' }, headers: { 'X-Auth-Mode': 'token' } })).json.token;
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${second}/prd`, { token: member, body: { problem: 'A member rewrites the scope.', acceptanceCriteria: ['x'] } })).status, 403);
    // An unknown action is not "create another work item"; a malformed escape is not a 500.
    const before = (await items(h, w)).length;
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${second}/frobnicate`, { token: w.token, body: { repoId: repo.id, rawRequest: 'Add something else entirely please' } })).status, 404);
    assert.strictEqual((await items(h, w)).length, before);
    assert.strictEqual((await call(h.base, 'GET', `${T}/attachments/%E0%A4%A`, { token: w.token })).status, 404);
    // A ticket whose run could not start is not swallowed: once the cause is fixed, the next delivery works.
    const w2 = await newWorkspace(h, 'NoRepoYet');
    await call(h.base, 'POST', `/v1/tenants/${w2.tid}/integrations`, { token: w2.token, body: { linearSecret: 'lin_wh_0123456789abcdef0123' } });
    const linear = () => { const raw = JSON.stringify({ action: 'update', type: 'Issue', data: { id: 'lin-9', identifier: 'ENG-9', title: 'Retry me', description: 'd', labels: [{ name: 'sliploop' }] } }); return call(h.base, 'POST', `/integrations/linear/${w2.tid}/webhook`, { raw, headers: { 'Content-Type': 'application/json', 'Linear-Signature': crypto.createHmac('sha256', 'lin_wh_0123456789abcdef0123').update(raw).digest('hex') } }); };
    assert.strictEqual((await linear()).status, 400, 'no repository connected yet');
    await connectTokenRepo(h, w2, 'acme/later');
    const retried = await linear(); assert.match(retried.json.workItemId, /^wi_/, 'the same ticket starts a run once it can');
    await settled(h, w2, retried.json.workItemId);
    // A removed metric comes back when it is reported again; an explicit null target means "no target".
    const k2 = await apiKey(h, w2, 'metrics');
    await call(h.base, 'POST', '/v1/metrics', { token: k2, body: { name: 'latency_ms', value: 120, target: 200, goodWhen: 'below' } });
    await call(h.base, 'DELETE', `/v1/tenants/${w2.tid}/analytics/metrics/latency_ms`, { token: w2.token });
    assert.deepStrictEqual((await call(h.base, 'GET', `/v1/tenants/${w2.tid}/analytics`, { token: w2.token })).json.metrics, []);
    const re = await call(h.base, 'POST', '/v1/metrics', { token: k2, body: { name: 'latency_ms', value: 450, target: null } }); assert.strictEqual(re.status, 201, re.text);
    const back = (await call(h.base, 'GET', `/v1/tenants/${w2.tid}/analytics`, { token: w2.token })).json;
    assert.strictEqual(back.metrics[0].value, 450); assert.strictEqual(back.metrics[0].onTarget, null); assert.deepStrictEqual(back.proposals, [], 'no target, so nothing is "off target"');
});

it('context index: built when asked, carried into every run, refreshed by runs, and visible to the workspace', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Ctx'); const repo = await connectTokenRepo(h, w, 'acme/indexed');
    const T = `/v1/tenants/${w.tid}`;
    const ctx = async () => (await call(h.base, 'GET', `${T}/repos/${repo.id}/context`, { token: w.token })).json;
    assert.strictEqual((await ctx()).indexed, false);
    // A run on a repository with no index still works — and leaves one behind.
    const first = await submit(h, w, repo.id, 'Change how invoice totals are rounded'); let v = await settled(h, w, first);
    assert.strictEqual(v.engine.contextSeen.hadIndex, false, 'nothing to start from the first time');
    let c = await until(async () => { const x = await ctx(); return x.indexed ? x : null; }, 5000, 'the index to be saved');
    assert.strictEqual(c.files, 3); assert.deepStrictEqual(c.languages, { Python: 3 }); assert.strictEqual(c.commands.test, 'pytest -q'); assert.match(c.map, /^REPOSITORY MAP — acme\/indexed/);
    // The next run is handed the map and the files relevant to ITS request — not the whole repository.
    const second = await submit(h, w, repo.id, 'Change how invoice totals are rounded'); v = await settled(h, w, second);
    assert.strictEqual(v.engine.contextSeen.hadIndex, true); assert.match(v.engine.contextSeen.map, /REPOSITORY MAP/);
    assert.strictEqual(v.engine.contextSeen.relevant[0], 'src/billing/invoice.py', 'retrieval ranked the invoice code first');
    assert.ok(!v.engine.contextSeen.relevant.includes('src/api/health.py'), 'unrelated files are not handed over');
    // It records what shipped work touched, so later work in the area starts from it.
    await act(h, w, second, 'gate', { decision: 'approve' });
    c = await until(async () => { const x = await ctx(); return x.features.length ? x : null; }, 8000, 'feature memory');
    assert.strictEqual(c.features[0].title, 'Change how invoice totals are rounded'); assert.ok(c.features[0].paths.length > 0);
    assert.deepStrictEqual(c.lastRefresh, { reused: 3, read: 0 }, 'a refresh re-read nothing that had not changed');
    // On demand (and on connect in production): no work item, no run record, nothing against the concurrency cap.
    const runsBefore = (await call(h.base, 'GET', `${T}/usage`, { token: w.token })).json.allTime.runs;
    assert.strictEqual((await call(h.base, 'POST', `${T}/repos/${repo.id}/index`, { token: w.token, body: {} })).status, 202);
    await until(async () => { const x = await ctx(); return !x.indexing && x.indexed ? x : null; }, 8000, 'the rebuild');
    assert.strictEqual((await call(h.base, 'GET', `${T}/usage`, { token: w.token })).json.allTime.runs, runsBefore, 'indexing is not a pipeline run');
    // Token accounting: input tokens per step, and the share served from the provider's cache.
    const a = (await call(h.base, 'GET', `${T}/analytics`, { token: w.token })).json.delivery;
    assert.ok(a.inputTokensPerStep > 0); assert.ok(a.cachedShare > 0 && a.cachedShare < 100); assert.ok(a.inputTrend.length >= 2);
    // Another workspace cannot read it; a member cannot rebuild it.
    const other = await newWorkspace(h, 'Other');
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${other.tid}/repos/${repo.id}/context`, { token: other.token })).status, 404);
    // Profile: asked at setup; the person's own name and title, and (admins) the organisation's details.
    const prof = await call(h.base, 'POST', `${T}/profile`, { token: w.token, body: { firstName: 'Ada', lastName: 'Lovelace', title: 'Head of Engineering', accountType: 'organisation', company: 'Analytical Engines', teamSize: '6-20' } });
    assert.strictEqual(prof.status, 200);
    const got = (await call(h.base, 'GET', `${T}/profile`, { token: w.token })).json;
    assert.deepStrictEqual([got.me.firstName, got.me.lastName, got.me.title, got.profile.accountType, got.profile.company, got.profile.teamSize], ['Ada', 'Lovelace', 'Head of Engineering', 'organisation', 'Analytical Engines', '6-20']);
    assert.strictEqual((await call(h.base, 'POST', `${T}/profile`, { token: w.token, body: { firstName: '' } })).status, 400);
});

it('context index (real git): symbols, commands and docs are read from the repository; a refresh re-reads only what changed; retrieval is scoped', async () => {
    const { buildSpine, retrieve, briefFor } = await import('../context/spine');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-spine-'));
    const run = (c: string) => execSync(c, { cwd: root, stdio: 'pipe' }).toString();
    const write = (p: string, t: string) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), t); };
    try {
        run('git init -q -b main');
        write('package.json', JSON.stringify({ name: 'shop', scripts: { test: 'vitest run', build: 'tsc', dev: 'vite' } }));
        write('package-lock.json', '{}');
        write('README.md', '# Shop\n\n## Running locally\n\n## Deploying\n');
        write('docs/payments.md', '# Payments design\n\n## Refunds\n');
        write('src/billing/refunds.ts', '// Refund a captured payment, fully or partly.\nexport async function refundPayment(id: string) {}\nexport class RefundPolicy {}\n');
        write('src/cart/cart.ts', '// The shopping cart.\nexport function addItem() {}\nexport function cartTotal() {}\n');
        write('src/cart/cart.test.ts', 'import { cartTotal } from "./cart";\n');
        write('node_modules/left-pad/index.js', 'module.exports = 1;\n');
        write('dist/bundle.min.js', 'x');
        write('.gitignore', 'node_modules\n');
        run('git add -A && git -c user.name=t -c user.email=t@t.test commit -q -m init');
        const s1 = await buildSpine(root, { repo: 'acme/shop' });
        const paths = s1.files.map((f) => f.path);
        assert.ok(paths.includes('src/billing/refunds.ts') && !paths.some((p) => /node_modules|\.min\.js|package-lock/.test(p)), 'vendored, generated and lock files are left out');
        const refunds = s1.files.find((f) => f.path === 'src/billing/refunds.ts')!;
        assert.deepStrictEqual(refunds.symbols, ['refundPayment', 'RefundPolicy']); assert.strictEqual(refunds.summary, 'Refund a captured payment, fully or partly.');
        assert.deepStrictEqual(s1.commands, { install: 'npm ci', test: 'npm test', build: 'npm run build', run: 'npm run dev' });
        assert.deepStrictEqual(s1.docs.map((d) => d.path), ['README.md', 'docs/payments.md']); assert.deepStrictEqual(s1.docs[0].headings, ['Running locally', 'Deploying']);
        assert.match(s1.map, /Commands — install: `npm ci` · test: `npm test`/); assert.match(s1.map, /Tests: 1 file\(s\)/); assert.ok(s1.map.length < 7200);
        assert.strictEqual(s1.stats.reused, 0);
        // Change one file: only that file is read again.
        write('src/cart/cart.ts', '// The shopping cart.\nexport function addItem() {}\nexport function cartTotal() {}\nexport function applyCoupon() {}\n');
        run('git add -A && git -c user.name=t -c user.email=t@t.test commit -q -m coupon');
        const s2 = await buildSpine(root, { repo: 'acme/shop', previous: s1 });
        assert.strictEqual(s2.stats.read, 1); assert.strictEqual(s2.stats.reused, s1.files.filter((f) => f.lang).length - 1, 'every other parsed file was carried over unread');
        assert.ok(s2.files.some((f) => f.path === '.gitignore' && !f.lang), 'files in languages we do not parse are still listed by path');
        assert.ok(s2.files.find((f) => f.path === 'src/cart/cart.ts')!.symbols.includes('applyCoupon')); assert.notStrictEqual(s2.commit, s1.commit);
        // Retrieval: the request picks its own slice.
        assert.strictEqual(retrieve(s2, 'Customers should be able to get a partial refund on a payment', 3)[0].path, 'src/billing/refunds.ts');
        const cart = retrieve(s2, 'apply a coupon to the cart total', 3).map((h) => h.path);
        assert.strictEqual(cart[0], 'src/cart/cart.ts'); assert.ok(!cart.includes('src/billing/refunds.ts'));
        assert.deepStrictEqual(retrieve(s2, 'zzz qqq', 3), [], 'nothing relevant → nothing claimed');
        // The map and the per-item slices are fenced as data: exactly one opening and one closing marker each, ours.
        const marks = (t: string) => [(t.match(/<<<REPOSITORY-DATA/g) || []).length, (t.match(/REPOSITORY-DATA>>>/g) || []).length];
        assert.deepStrictEqual(marks(s2.map), [1, 1]); assert.deepStrictEqual(marks(briefFor(s2, 'partial refund').relevant), [1, 1]);
        // A summary is a comment, in that file's language — never a line of code that happens to start with # or *.
        const sum = async (name: string, text: string) => { write(name, text); run('git add -A && git -c user.name=t -c user.email=t@t.test commit -q -m s'); return (await buildSpine(root, { repo: 'acme/shop' })).files.find((f) => f.path === name)!.summary; };
        assert.strictEqual(await sum('s/a.c', '#include <stdio.h>\nint main() { return 0; }\n'), '');
        assert.strictEqual(await sum('s/b.css', '#header-main { color: red; }\n'), '');
        assert.strictEqual(await sum('s/c.ts', 'export const answer = 42;\n'), '');
        assert.strictEqual(await sum('s/d.ts', '/**\n * Charges a card and records the receipt.\n */\nexport function charge() {}\n'), 'Charges a card and records the receipt.');
        assert.strictEqual(await sum('s/e.py', '#!/usr/bin/env python\n# -*- coding: utf-8 -*-\n"""\nNightly reconciliation of ledger entries.\n"""\n'), 'Nightly reconciliation of ledger entries.');
        assert.strictEqual(await sum('s/f.sh', '#!/bin/sh\n# Rotate the application logs weekly.\n'), 'Rotate the application logs weekly.');
        assert.strictEqual(await sum('s/g.sql', '-- Monthly revenue by plan, for finance.\nselect 1;\n'), 'Monthly revenue by plan, for finance.');
        const b = briefFor(s2, 'partial refund'); assert.match(b.relevant, /MOST RELEVANT FILES[\s\S]*src\/billing\/refunds\.ts[\s\S]*defines: refundPayment, RefundPolicy/); assert.strictEqual(b.map, s2.map);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('platform model key: a workspace without its own key never receives ours — its runs call a proxy that holds it', async () => {
    const seen: any[] = [];
    const upstream = http.createServer(async (req, res) => { seen.push({ auth: req.headers.authorization, path: req.url, body: JSON.parse(await body(req)) }); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1234 } })); });
    const upPort = await listen(upstream);
    const keep = { ...process.env };
    Object.assign(process.env, { AIDLC_OPENAI_COMPAT_API_KEY: 'sk-PLATFORM-SECRET-KEY-0001', AIDLC_PLATFORM_MODEL_BASE_URL: `http://127.0.0.1:${upPort}/v1`, AIDLC_PLATFORM_MODEL: 'house-model' });
    await harness();
    const store = new InMemoryDataStore();
    const jobs: any[] = [];
    // Record every job exactly as it is handed to the sandbox — that is what a pod would receive.
    const app = createApp({ store, engine: 'fake', rateLimit: false, sandbox: (hub, cb) => { const inner = new ProcessSandboxProvider({ hub, callbackBaseUrl: cb }); return { create: async (spec: SandboxSpec) => { const sb = await inner.create(spec); const run = sb.runJob!.bind(sb); sb.runJob = (job, emit) => { jobs.push(JSON.parse(JSON.stringify(job))); return run(job, emit); }; return sb; } } as any; } });
    const base = `http://127.0.0.1:${await listen(app.server)}`;
    const h2 = { app, base, store, idp: (await harness()).idp } as Harness;
    try {
        const w = await newWorkspace(h2, 'NoKey'); const repo = await connectTokenRepo(h2, w, 'acme/nokey');
        // A workspace may try to aim "its" model somewhere else. With no key of its own, that setting is ignored.
        await call(base, 'POST', `/v1/tenants/${w.tid}/config`, { token: w.token, body: { overrides: { modelProvider: 'custom', modelBaseURL: 'https://attacker.example/v1', model: 'anything' } } });
        const wid = await submit(h2, w, repo.id, 'Add a GET /api/health endpoint with a regression test');
        const v = await settled(h2, w, wid);
        assert.strictEqual(v.status, 'awaiting_gate');
        // Nothing the control plane stored or emitted for this run contains the platform key…
        const dump = JSON.stringify([...(store as any).docs.entries()]) + JSON.stringify((await call(base, 'GET', `/v1/tenants/${w.tid}/work-items/${wid}/events`, { token: w.token })).json);
        assert.ok(!dump.includes('sk-PLATFORM-SECRET-KEY-0001'), 'the platform key appears nowhere in the run\'s records');
        assert.strictEqual(jobs.length, 1); assert.strictEqual(jobs[0].modelViaProxy, true, 'the run is pointed at the proxy');
        assert.ok(!JSON.stringify(jobs[0]).includes('sk-PLATFORM-SECRET-KEY-0001'), 'the job handed to the sandbox does not contain the platform key');
        assert.strictEqual(jobs[0].secrets.MODEL_API_KEY, undefined); assert.strictEqual(jobs[0].config.modelBaseURL, undefined, 'and the workspace\'s own endpoint setting was dropped');
        assert.deepStrictEqual([jobs[0].config.modelProvider, jobs[0].config.model], ['platform', 'house-model']);
        // …and the proxy is how such a run reaches the model: run token in, platform key out, model pinned.
        const reg = app.hub.register('run_proxy_1', w.tid, async () => undefined, {});
        const ask = (token: string, bodyJson: unknown) => call(base, 'POST', '/internal/runs/run_proxy_1/model/chat/completions', { token, body: bodyJson });
        assert.strictEqual((await ask('not-a-run-token', { model: 'x', messages: [] })).status, 401);
        assert.strictEqual((await ask(w.token, { model: 'x', messages: [] })).status, 401, 'a user session is not a run token');
        const ok = await ask(reg.token, { model: 'gpt-something-expensive', stream: true, messages: [{ role: 'user', content: 'hi' }] });
        assert.strictEqual(ok.status, 200); assert.strictEqual(ok.json.choices[0].message.content, 'ok');
        assert.deepStrictEqual([seen[0].auth, seen[0].path, seen[0].body.model, seen[0].body.stream], ['Bearer sk-PLATFORM-SECRET-KEY-0001', '/v1/chat/completions', 'house-model', false], 'our key, our endpoint, our model');
        assert.strictEqual(app.hub.proxiedTokens('run_proxy_1'), 1234, 'counted by the control plane, not reported by the sandbox');
        // A step on the workspace's OWN key cannot use the platform model (it would be free: own-key runs are not charged).
        const ownRun = await store.createRun({ tenantId: w.tid, workItemId: wid, state: 'running', costTokens: 0 } as any); await store.updateRun(w.tid, ownRun.id, { ownModelKey: true } as any);
        const regOwn = app.hub.register(ownRun.id, w.tid, async () => undefined, {});
        assert.strictEqual((await call(base, 'POST', `/internal/runs/${ownRun.id}/model/chat/completions`, { token: regOwn.token, body: { model: 'house-model', messages: [] } })).status, 403, 'own-key step refused');
        app.hub.release(ownRun.id);
        // An empty wallet stops it at the proxy too.
        await store.docPut(w.tid, 'credits', 'wallet', { balance: 0, rate: 2 });
        assert.strictEqual((await ask(reg.token, { model: 'house-model', messages: [] })).status, 402);
        app.hub.release('run_proxy_1');
    } finally { for (const k of ['AIDLC_OPENAI_COMPAT_API_KEY', 'AIDLC_PLATFORM_MODEL_BASE_URL', 'AIDLC_PLATFORM_MODEL']) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } app.server.close(); upstream.close(); }
});

it('pages: scripts run only with this response\'s nonce — injected markup cannot execute', async () => {
    const h = await harness(); const w = await newWorkspace(h);
    for (const [p, opts] of [['/', {}], ['/signin', {}], ['/docs', {}], ['/status', {}], ['/contact', {}]] as Array<[string, any]>) {
        const r = await fetch(h.base + p, opts); const html = await r.text(); const csp = r.headers.get('content-security-policy') || '';
        const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
        assert.ok(nonce, `${p}: a script nonce is set`); assert.ok(!/script-src[^;]*unsafe-inline/.test(csp)); assert.match(csp, /object-src 'none'/); assert.match(csp, /base-uri 'none'/);
        const tags = html.match(/<script\b[^>]*>/g) || [];
        assert.ok(tags.every((t) => t.includes(`nonce="${nonce}"`)), `${p}: every script tag carries the nonce`);
        assert.ok(!/\son[a-z]+="/i.test(html.replace(/<script[\s\S]*?<\/script>/g, '')), `${p}: no inline event handlers in the markup`);
    }
    const a = await fetch(h.base + '/'), b = await fetch(h.base + '/');
    assert.notStrictEqual(a.headers.get('content-security-policy'), b.headers.get('content-security-policy'), 'a fresh nonce per response');
    void w;
});

it('signals: a production error becomes one gated fix, and repeats are counted rather than duplicated', async () => {
    const h = await harness(); const w = await newWorkspace(h); await connectTokenRepo(h, w, 'acme/tokens'); const key = await apiKey(h, w, 'daemon');
    const send = (body: unknown, token = key) => call(h.base, 'POST', '/v1/signals', { token, body });
    assert.strictEqual((await send({ title: 'x' })).status, 400);
    assert.strictEqual((await send({ title: 'token refresh failing', detail: 'Refresh rejected: disabled' }, 'ak.bad.bad.bad')).status, 401);
    const sig = { kind: 'error_spike', title: 'Token auto-refresh failed', detail: 'server/services/token.py: Refresh rejected: refresh token API is disabled', source: 'log daemon', occurrences: 1204, firstSeen: '07:41 IST', file: 'server/services/token.py' };
    const first = await send(sig);
    assert.strictEqual(first.status, 201, first.text);
    const again = await send(sig);
    assert.strictEqual(again.status, 200); assert.strictEqual(again.json.deduplicated, true); assert.strictEqual(again.json.id, first.json.id);
    const it0 = (await items(h, w)).find((x) => x.id === first.json.id);
    assert.strictEqual(it0.source, 'signal'); assert.strictEqual(it0.signal.occurrences, 1204); assert.strictEqual(it0.title, 'Fix: Token auto-refresh failed');
    assert.match(it0.rawRequest, /Reproduce the problem with a regression test first/); assert.match(it0.rawRequest, /Occurrences: 1204 · first seen 07:41 IST/);
    const v = await settled(h, w, first.json.id);
    assert.strictEqual(v.status, 'awaiting_gate', 'a signal-opened fix still stops for a human');
});

it('analytics: delivery and cost come from the run records; an off-target metric becomes a proposal a human can accept or dismiss', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w, 'acme/pnl'); const key = await apiKey(h, w, 'product');
    const get = async () => (await call(h.base, 'GET', `/v1/tenants/${w.tid}/analytics`, { token: w.token })).json;
    let a = await get();
    assert.strictEqual(a.delivery.workItems, 0); assert.deepStrictEqual(a.metrics, []); assert.deepStrictEqual(a.proposals, []); assert.strictEqual(a.delivery.leadTimeHours, null);
    const wid = await submit(h, w, repo.id, 'Add a GET /api/health endpoint with a regression test'); await settled(h, w, wid);
    const metric = (body: unknown) => call(h.base, 'POST', '/v1/metrics', { token: key, body });
    assert.strictEqual((await metric({ name: 'Bad Name!', value: 1 })).status, 400); assert.strictEqual((await metric({ name: 'open_rate', value: 'lots' })).status, 400);
    assert.strictEqual((await metric({ name: 'email_open_rate', label: 'Weekly email opens', unit: '%', value: 38, target: 25, feature: 'weekly-pnl-email' })).status, 201);
    assert.strictEqual((await metric({ metrics: [{ name: 'pnl_view_reach', label: 'Reached the full P&L view', unit: '%', value: 3.4, target: 10 }, { name: 'opt_out', label: 'Opted out', unit: '%', value: 0.7, target: 2, goodWhen: 'below' }] })).json.recorded, 2);
    await metric({ name: 'pnl_view_reach', value: 2.1 });
    a = await get();
    assert.strictEqual(a.delivery.workItems, 1); assert.strictEqual(a.delivery.waitingOnHuman, 1); assert.ok(a.delivery.tokens > 0); assert.strictEqual(a.cost.bySource[0].key, 'web'); assert.strictEqual(a.cost.byRepo[0].key, 'acme/pnl'); assert.strictEqual(a.cost.byMember[0].key, w.email);
    const by = Object.fromEntries(a.metrics.map((x: any) => [x.name, x]));
    assert.strictEqual(by.email_open_rate.onTarget, true); assert.strictEqual(by.opt_out.onTarget, true, 'lower is better for this one');
    assert.strictEqual(by.pnl_view_reach.onTarget, false); assert.strictEqual(by.pnl_view_reach.value, 2.1); assert.ok(Math.abs(by.pnl_view_reach.change + 1.3) < 1e-9); assert.strictEqual(by.pnl_view_reach.target, 10, 'the target is remembered between readings');
    assert.deepStrictEqual(a.proposals.map((x: any) => x.id), ['metric:pnl_view_reach']);
    const prop = (action: string) => call(h.base, 'POST', `/v1/tenants/${w.tid}/analytics/proposals/${encodeURIComponent('metric:pnl_view_reach')}`, { token: w.token, body: { action } });
    assert.strictEqual((await prop('dismiss')).status, 200);
    assert.deepStrictEqual((await get()).proposals, [], 'dismissed');
    await metric({ name: 'pnl_view_reach', value: 1.8 });
    assert.strictEqual((await get()).proposals.length, 1, 'it comes back when the number moves');
    const ok = await prop('approve');
    assert.strictEqual(ok.status, 201);
    const made = (await items(h, w)).find((x) => x.id === ok.json.workItemId);
    assert.strictEqual(made.source, 'analytics'); assert.match(made.rawRequest, /"Reached the full P&L view" \(pnl_view_reach\) is off target: it is 1\.8% and should be at least 10%/);
    a = await get(); assert.deepStrictEqual(a.proposals, []); assert.strictEqual(a.accepted, 1);
    assert.strictEqual((await prop('approve')).status, 404, 'cannot be accepted twice');
    await settled(h, w, ok.json.workItemId);
});

it('schedules: a due schedule starts exactly one gated run and moves its next slot forward', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w, 'acme/deps');
    const mk = (body: unknown) => call(h.base, 'POST', `/v1/tenants/${w.tid}/schedules`, { token: w.token, body });
    assert.strictEqual((await mk({ intent: 'Update dependencies and fix what breaks', everyHours: 5 })).status, 400);
    const sc = (await mk({ intent: 'Update dependencies to their latest patch versions and fix what breaks', everyHours: 24, repoId: repo.id })).json.schedule;
    assert.strictEqual(sc.repo, 'acme/deps');
    assert.strictEqual(await h.app.tickSchedules(), 0, 'not due yet');
    const due = Date.parse(sc.nextAt) + 1000;
    assert.strictEqual(await h.app.tickSchedules(due), 1);
    assert.strictEqual(await h.app.tickSchedules(due), 0, 'the same slot never fires twice');
    const list = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/schedules`, { token: w.token })).json.schedules;
    assert.strictEqual(list.length, 1); assert.ok(Date.parse(list[0].nextAt) > due); assert.match(list[0].lastWorkItemId, /^wi_/);
    const made = (await items(h, w)).filter((x) => x.source === 'schedule');
    assert.strictEqual(made.length, 1); await settled(h, w, made[0].id);
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/schedules/${sc.id}`, { token: w.token, body: { enabled: false } })).json.schedule.enabled, false);
    assert.strictEqual(await h.app.tickSchedules(due + 400 * 3600e3), 0, 'paused');
    assert.strictEqual((await call(h.base, 'DELETE', `/v1/tenants/${w.tid}/schedules/${sc.id}`, { token: w.token })).status, 200);
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/schedules`, { token: w.token })).json.schedules.length, 0);
});

it('slack + teams: the channel is told when a person is needed, and /aidlc starts a run only with a valid signature', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Chatty'); await connectTokenRepo(h, w, 'acme/chat');
    const got: any[] = [];
    const hook = http.createServer(async (req, res) => { got.push(JSON.parse(await body(req))); res.writeHead(200); res.end('ok'); });
    const port = await listen(hook);
    const integ = (body: unknown) => call(h.base, 'POST', `/v1/tenants/${w.tid}/integrations`, { token: w.token, body });
    try {
        assert.strictEqual((await integ({ notifyUrl: 'http://169.254.169.254/latest/meta-data' })).status, 400, 'only chat webhooks, never an arbitrary URL');
        assert.strictEqual((await integ({ notifyUrl: `http://127.0.0.1:${port}/hook` })).status, 400);
        process.env.AIDLC_NOTIFY_ALLOW_HOSTS = `127.0.0.1:${port}`;
        assert.strictEqual((await integ({ notifyUrl: `http://127.0.0.1:${port}/hook`, test: true })).status, 200);
        assert.match(JSON.stringify(got[0]), /Sliploop is connected to this channel for \*\*Chatty\*\*/);
        const info = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/integrations`, { token: w.token })).json;
        assert.strictEqual(info.notify.host, `127.0.0.1:${port}`); assert.ok(!JSON.stringify(info).includes('/hook'), 'the webhook URL itself is never sent back');
        // Slack slash command
        const secret = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
        assert.strictEqual((await integ({ slackSigningSecret: secret })).status, 200);
        const slash = (text: string, o: { sign?: string; ts?: number } = {}) => {
            const raw = new URLSearchParams({ command: '/aidlc', text, user_name: 'ada', trigger_id: crypto.randomUUID() }).toString(), ts = String(o.ts ?? Math.floor(Date.now() / 1000));
            const sig = 'v0=' + crypto.createHmac('sha256', o.sign ?? secret).update(`v0:${ts}:${raw}`).digest('hex');
            return call(h.base, 'POST', `/integrations/slack/${w.tid}/command`, { raw, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Slack-Request-Timestamp': ts, 'X-Slack-Signature': sig } });
        };
        assert.strictEqual((await slash('Add a GET /api/health endpoint', { sign: 'wrong-secret-wrong-secret' })).status, 401);
        assert.strictEqual((await slash('Add a GET /api/health endpoint', { ts: Math.floor(Date.now() / 1000) - 3600 })).status, 401, 'a replayed request is refused');
        assert.match((await slash('hi')).json.text, /Tell me what to build/);
        const started = await slash('Add a GET /api/health endpoint with a regression test');
        assert.match(started.json.text, /Started \*Add a GET \/api\/health endpoint with a regression test\* on acme\/chat/);
        const wi = (await items(h, w)).find((x) => x.source === 'slack');
        assert.ok(wi); await settled(h, w, wi.id);
        await until(async () => got.some((g) => /waiting for a person at the \*\*prd approval\*\* gate/.test(JSON.stringify(g))), 8000, 'the gate notice');
        assert.match(JSON.stringify(got[got.length - 1]), new RegExp(`/app/work/${wi.id}`));
        assert.match((await slash(`status ${wi.id}`)).json.text, /awaiting gate · prd · waiting at prd approval/);
    } finally { delete process.env.AIDLC_NOTIFY_ALLOW_HOSTS; hook.close(); }
});

it('mcp: an MCP client can list tools, start a run and read it back with a workspace key — and nothing else', async () => {
    const h = await harness(); const w = await newWorkspace(h); await connectTokenRepo(h, w, 'acme/mcp'); const key = await apiKey(h, w, 'ide');
    const rpc = (body: unknown, token: string = key) => call(h.base, 'POST', '/mcp', { token: token || undefined, body });
    assert.strictEqual((await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize' }, '')).status, 401);
    const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    assert.strictEqual(init.json.result.protocolVersion, '2025-06-18'); assert.strictEqual(init.json.result.serverInfo.name, 'sliploop');
    assert.strictEqual((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    assert.deepStrictEqual((await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json.result.tools.map((t: any) => t.name), ['start_run', 'list_runs', 'get_run', 'get_events', 'list_repos'], 'a workspace key sees only the start-and-read tools');
    const tool = async (name: string, args: unknown) => (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } })).json.result;
    const bad = await tool('start_run', { intent: 'hi' });
    assert.strictEqual(bad.isError, true); assert.match(bad.content[0].text, /describe the change/);
    const run = JSON.parse((await tool('start_run', { intent: 'Add a GET /api/health endpoint with a regression test' })).content[0].text);
    assert.match(run.id, /^wi_/); assert.strictEqual(run.repo, 'acme/mcp');
    await settled(h, w, run.id);
    assert.strictEqual(JSON.parse((await tool('get_run', { id: run.id })).content[0].text).gate.kind, 'prd_approval');
    assert.strictEqual(JSON.parse((await tool('list_runs', {})).content[0].text).runs[0].id, run.id);
    assert.strictEqual((await tool('get_run', { id: 'wi_nope' })).isError, true);
    assert.strictEqual((await rpc({ jsonrpc: '2.0', id: 4, method: 'resources/list' })).json.error.code, -32601);
    assert.strictEqual((await items(h, w))[0].source, 'mcp');
});

it('members: invite by link, join with a password or SSO, change a role, remove — and a removed member is locked out at once', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Team');
    const invite = (body: unknown, token = w.token) => call(h.base, 'POST', `/v1/tenants/${w.tid}/users/invites`, { token, body });
    assert.strictEqual((await invite({ email: 'nope' })).status, 400);
    assert.strictEqual((await invite({ email: w.email })).status, 400, 'already a member');
    const inv = await invite({ email: 'Grace@Team.test', role: 'admin' });
    assert.strictEqual(inv.status, 201); const token = new URL(inv.json.link).searchParams.get('invite')!;
    assert.ok(!JSON.stringify([...(h.store as any).docs.entries()].filter(([k]: [string]) => k.includes('invites'))).includes(token), 'only a hash of the invite token is stored');
    const info = await call(h.base, 'GET', `/v1/invites/${token}`);
    assert.deepStrictEqual([info.json.email, info.json.role, info.json.workspace], ['grace@team.test', 'admin', 'Team']);
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token, password: 'short' } })).status, 400);
    const joined = await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token, password: 'correct-horse-2', name: 'Grace' }, headers: { 'X-Auth-Mode': 'token' } });
    assert.strictEqual(joined.status, 201); assert.strictEqual(joined.json.tenant.id, w.tid); assert.strictEqual(joined.json.user.role, 'admin');
    assert.strictEqual((await call(h.base, 'GET', `/v1/invites/${token}`)).status, 404, 'an invitation works once');
    const grace = { token: joined.json.token as string, id: joined.json.user.id as string };
    // SSO: the invited email signs in with Google and lands in THIS workspace, not a new one.
    assert.strictEqual((await invite({ email: 'ada@example.test' })).status, 201);
    h.idp.google = { email: 'ada@example.test', verified: true };
    const sso = await googleRoundTrip(h);
    const me = await call(h.base, 'GET', '/v1/auth/me', { cookie: `aidlc_session=${sso.cookies.aidlc_session}` });
    assert.strictEqual(me.json.tenant.id, w.tid); assert.strictEqual(me.json.user.role, 'member');
    // Roles
    const users = async () => (await call(h.base, 'GET', `/v1/tenants/${w.tid}/users`, { token: w.token })).json.users;
    assert.strictEqual((await users()).length, 3);
    const role = (id: string, r: string, t = w.token) => call(h.base, 'POST', `/v1/tenants/${w.tid}/users/${id}`, { token: t, body: { role: r } });
    assert.strictEqual((await role(w.uid, 'member', grace.token)).status, 403, 'an admin cannot demote an owner');
    assert.strictEqual((await role(w.uid, 'member')).status, 400, 'the last owner stays an owner');
    assert.strictEqual((await role(grace.id, 'member')).status, 200);
    assert.strictEqual((await call(h.base, 'GET', '/v1/auth/me', { token: grace.token })).status, 401, 'a role change ends the old session');
    const back = await call(h.base, 'POST', '/v1/auth/login', { body: { email: 'grace@team.test', password: 'correct-horse-2' }, headers: { 'X-Auth-Mode': 'token' } });
    assert.strictEqual(back.json.user.role, 'member'); assert.strictEqual((await invite({ email: 'x@y.test' }, back.json.token)).status, 403);
    // Remove
    assert.strictEqual((await call(h.base, 'DELETE', `/v1/tenants/${w.tid}/users/${w.uid}`, { token: w.token })).status, 400);
    assert.strictEqual((await call(h.base, 'DELETE', `/v1/tenants/${w.tid}/users/${grace.id}`, { token: w.token })).status, 200);
    assert.strictEqual((await call(h.base, 'GET', '/v1/auth/me', { token: back.json.token })).status, 401);
    assert.strictEqual((await call(h.base, 'POST', '/v1/auth/login', { body: { email: 'grace@team.test', password: 'correct-horse-2' } })).status, 400);
    assert.strictEqual((await users()).length, 2);
    const audit = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/audit`, { token: w.token })).json.entries.map((e: any) => e.action);
    for (const a of ['member.invited', 'member.joined', 'member.role', 'member.removed']) assert.ok(audit.includes(a), a);
});

it('new product: the repository is created on GitHub, connected, and the same gated pipeline starts on it', async () => {
    const h = await harness(); const w = await newWorkspace(h); await connectTokenRepo(h, w, 'acme/first');
    await call(h.base, 'POST', `/v1/tenants/${w.tid}/secrets`, { token: w.token, body: { name: 'GITHUB_TOKEN', value: 'github_pat_test_token_1234' } });
    const mk = (body: unknown) => call(h.base, 'POST', `/v1/tenants/${w.tid}/products`, { token: w.token, body });
    const body = { name: 'options-backtester', intent: 'A service that backtests options strategies against historical chains.', stack: 'Python / FastAPI', cloud: 'OCI', lifecyclePackage: 'idea_to_production' };
    assert.strictEqual((await mk({ ...body, name: 'bad name' })).status, 400);
    h.idp.denyRepoCreate = true;
    const denied = await mk(body);
    assert.strictEqual(denied.status, 400); assert.match(denied.json.error, /Create an empty repository named "options-backtester" on GitHub yourself/);
    assert.strictEqual((await items(h, w)).length, 0, 'nothing is started when the repository could not be created');
    h.idp.denyRepoCreate = false;
    const ok = await mk(body);
    assert.strictEqual(ok.status, 201, ok.text); assert.strictEqual(ok.json.repo, 'acme/options-backtester');
    assert.deepStrictEqual([h.idp.createdRepos.at(-1).name, h.idp.createdRepos.at(-1).private, h.idp.createdRepos.at(-1).auto_init], ['options-backtester', true, true]);
    const repos = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/repos`, { token: w.token })).json.repos;
    assert.ok(repos.some((r: any) => r.fullName === 'acme/options-backtester'));
    const wi = (await items(h, w)).find((x) => x.id === ok.json.workItemId);
    assert.strictEqual(wi.source, 'product'); assert.strictEqual(wi.product.stack, 'Python / FastAPI');
    assert.match(wi.rawRequest, /NEW product in an empty repository \(acme\/options-backtester\)/); assert.match(wi.rawRequest, /never applied by you/);
    const v = await settled(h, w, wi.id);
    assert.strictEqual(v.repo.fullName, 'acme/options-backtester'); assert.strictEqual(v.status, 'awaiting_gate');
});

it('platform: only a listed operator can read walkthrough requests; top-ups are refused when billing is off', async () => {
    const h = await harness(); const w = await newWorkspace(h);
    await call(h.base, 'POST', '/v1/contact', { body: { name: 'Lin Chen', email: 'lin@example.test', message: 'Hello' } });
    assert.strictEqual((await call(h.base, 'GET', '/v1/admin/leads', { token: w.token })).status, 404);
    process.env.AIDLC_PLATFORM_ADMINS = `someone@else.test, ${w.email.toUpperCase()}`;
    try {
        // Sign-up does not prove the address, so a password account with an operator's email is NOT an operator…
        assert.strictEqual((await call(h.base, 'GET', '/v1/admin/leads', { token: w.token })).status, 404, 'anyone could have registered that address');
        // …until an identity provider vouches for it.
        h.idp.google = { email: w.email, verified: true };
        const sso = await googleRoundTrip(h); const cookie = `aidlc_session=${sso.cookies.aidlc_session}`;
        const r = await call(h.base, 'GET', '/v1/admin/leads', { cookie }); assert.strictEqual(r.status, 200); assert.ok(r.json.leads.some((l: any) => l.email === 'lin@example.test'));
        // That same first SSO sign-in ends whatever the earlier registrant held: their sessions and their password.
        assert.strictEqual((await call(h.base, 'GET', '/v1/auth/me', { token: w.token })).status, 401, 'the pre-existing session is revoked');
        assert.strictEqual((await call(h.base, 'POST', '/v1/auth/login', { body: { email: w.email, password: 'correct-horse-1' } })).status, 400, 'the password set at sign-up no longer works');
        w.token = (await call(h.base, 'POST', '/v1/auth/logout-all', { cookie, headers: { 'X-Requested-With': 'aidlc', 'X-Auth-Mode': 'token' }, body: {} })).json?.token || '';
        const again = await googleRoundTrip(h); w.token = '';
        (w as any).cookie = `aidlc_session=${again.cookies.aidlc_session}`;
    } finally { delete process.env.AIDLC_PLATFORM_ADMINS; }
    const viaCookie = (m: string, p2: string, body?: unknown) => call(h.base, m, p2, { cookie: (w as any).cookie, headers: { 'X-Requested-With': 'aidlc' }, body });
    const bal = (await viaCookie('GET', `/v1/tenants/${w.tid}/billing/balance`)).json;
    assert.strictEqual(bal.topUpAvailable, false); assert.deepStrictEqual(bal.packs, []);
    assert.strictEqual((await viaCookie('POST', `/v1/tenants/${w.tid}/billing/order`, { amountInr: 500 })).status, 400);
});

it('homepage: every link leads to a real page or section, and the walkthrough form is stored', async () => {
    const h = await harness();
    const page = async (u: string) => { const r = await fetch(h.base + u, { redirect: 'manual' }); return { status: r.status, html: await r.text(), loc: r.headers.get('location') || '' }; };
    const home = (await page('/')).html;
    assert.ok(!/data-go=/.test(home.split('<script>')[0]), 'no link is left on the old catch-all router');
    const targets = [...new Set([...home.matchAll(/data-to="([^"]+)"/g)].map((x) => x[1]))];
    assert.ok(targets.length >= 15, 'links found');
    const ids = (html: string) => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((x) => x[1]));
    const cache = new Map<string, { status: number; html: string; loc: string }>();
    for (const t of targets) {
        if (t === '@login' || t === '@signup' || t === '#top') continue;
        if (t.startsWith('#')) { assert.ok(ids(home).has(t.slice(1)), `homepage section ${t} exists`); continue; }
        const [pathname, hash] = t.split('#'); const key = pathname.split('?')[0];
        if (!cache.has(key)) cache.set(key, await page(key));
        const got = cache.get(key)!;
        if (key.startsWith('/app')) { assert.strictEqual(got.status, 302, `${t} is guarded`); assert.match(got.loc, /^\/signin\?next=/); continue; }
        assert.strictEqual(got.status, 200, `${t} loads`);
        if (hash) assert.ok(ids(got.html).has(hash), `${t}: the section exists on the page`);
    }
    for (const u of ['/docs', '/contact', '/status', '/signin?mode=signup']) assert.strictEqual((await page(u)).status, 200, u);
    for (const x of [...home.matchAll(/data-scroll="([^"]+)"/g)]) assert.ok(ids(home).has(x[1]), `scroll target ${x[1]}`);
    // The walkthrough form.
    assert.strictEqual((await call(h.base, 'POST', '/v1/contact', { body: { name: 'Ada', email: 'not-an-email' } })).status, 400);
    assert.strictEqual((await call(h.base, 'POST', '/v1/contact', { body: { name: 'Ada Lovelace', email: 'ada@example.test', company: 'Analytical', teamSize: '6–20', message: 'Show me a run.' } })).status, 201);
    const leads = (await h.store.docList<any>('_platform', 'leads')).filter((l) => l.data.email === 'ada@example.test');
    assert.strictEqual(leads.length, 1); assert.strictEqual(leads[0].data.email, 'ada@example.test'); assert.strictEqual(leads[0].data.topic, 'walkthrough');
});

it('cli + edit-yourself: start a run from a terminal, rewrite the PRD at its gate, and the human version ships', async () => {
    const h = await harness(); const w = await newWorkspace(h); await connectTokenRepo(h, w, 'acme/checkout');
    const key = (await call(h.base, 'POST', `/v1/tenants/${w.tid}/api-keys`, { token: w.token, body: { name: 'laptop' } })).json.token;
    const cli = (args: string[], env: Record<string, string> = {}) => new Promise<{ code: number; out: string }>((resolve) => {
        execFile(process.execPath, [path.join(process.cwd(), 'bin', 'aidlc.mjs'), ...args], { env: { PATH: process.env.PATH || '', AIDLC_URL: h.base, AIDLC_API_KEY: key, ...env }, timeout: 40_000 }, (err, stdout, stderr) => resolve({ code: err ? Number((err as any).code) || 1 : 0, out: String(stdout) + String(stderr) }));
    });
    assert.strictEqual((await cli(['run', 'short'])).code, 2, 'a one-word request is refused locally');
    assert.match((await cli(['run', 'Add a health endpoint'], { AIDLC_API_KEY: 'ak.nope.nope.nope' })).out, /not authenticated/);
    const run = await cli(['run', 'Add a GET /api/health endpoint with a regression test', '--repo', 'checkout', '--wait']);
    assert.strictEqual(run.code, 0, run.out);
    assert.match(run.out, /Started wi_\S+ on acme\/checkout/); assert.match(run.out, /awaiting gate · prd · gate: prd approval/); assert.match(run.out, /Waiting on a human — http:\/\/127\.0\.0\.1:\d+\/app\/work\/wi_/);
    const wid = /Started (wi_\S+)/.exec(run.out)![1];
    assert.match((await cli(['status', wid])).out, /awaiting gate · prd/);
    // In CI the request is built from the failing run.
    const ci = await cli(['run', '--from=ci'], { GITHUB_RUN_ID: '14829301', GITHUB_REPOSITORY: 'acme/checkout', GITHUB_WORKFLOW: 'CI', GITHUB_REF_NAME: 'main', GITHUB_SHA: 'abc1234def5678' });
    assert.strictEqual(ci.code, 0, ci.out);
    const ciItem = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items`, { token: w.token })).json.items.find((x: any) => /CI is failing on acme\/checkout/.test(x.rawRequest));
    assert.match(ciItem.rawRequest, /actions\/runs\/14829301/); await settled(h, w, ciItem.id);
    // "Edit yourself": the human rewrites the PRD at its gate.
    const edit = (body: unknown, token = w.token) => call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items/${wid}/prd`, { token, body });
    assert.strictEqual((await edit({ problem: 'Monitors need a liveness probe.', acceptanceCriteria: [] })).status, 400);
    const ok = await edit({ problem: 'Uptime monitors need a cheap liveness probe.', acceptanceCriteria: 'GET /api/health returns 200.\n\nIt answers in under 50 ms.', outOfScope: ['Dependency checks'] });
    assert.strictEqual(ok.status, 200); assert.deepStrictEqual(ok.json.prd.acceptanceCriteria, ['GET /api/health returns 200.', 'It answers in under 50 ms.']); assert.strictEqual(ok.json.prd.editedBy, w.email);
    let v = await act(h, w, wid, 'gate', { decision: 'approve' });
    assert.deepStrictEqual(v.engine.prd.acceptanceCriteria, ['GET /api/health returns 200.', 'It answers in under 50 ms.'], 'the human-edited PRD is what went downstream');
    assert.strictEqual(v.gate.kind, 'pr_approval');
    assert.strictEqual((await edit({ problem: 'Too late to edit this now.', acceptanceCriteria: ['x'] })).status, 400, 'after the gate it must be revised, not silently edited');
    v = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/audit`, { token: w.token })).json;
    assert.ok(v.entries.some((e: any) => e.action === 'workitem.prd_edited' && e.target === wid && e.actor === w.email));
});

it('ci: a failing build on a connected repo opens a gated fix — only when the workspace asks for it', async () => {
    const h = await harness(); const w = await newWorkspace(h);
    h.idp.app.installations[7070] = { account: 'acme', repos: [{ full_name: 'acme/app', default_branch: 'main' }] }; h.idp.github.installations.push(7070);
    const { cookie } = await startInstall(h, w);
    await call(h.base, 'GET', '/auth/github/callback?code=ok&installation_id=7070&setup_action=install', { cookie });
    const inst = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/github`, { token: w.token })).json.installations[0];
    await call(h.base, 'POST', `/v1/tenants/${w.tid}/repos`, { token: w.token, body: { installationId: inst.id, fullName: 'acme/app' } });
    const hook = async (run: any, repo = 'acme/app') => {
        const payload = JSON.stringify({ action: 'completed', installation: { id: 7070 }, repository: { full_name: repo }, workflow_run: run });
        return call(h.base, 'POST', '/webhooks/github', { raw: payload, headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'workflow_run', 'X-Hub-Signature-256': 'sha256=' + crypto.createHmac('sha256', 'whsec-test').update(payload).digest('hex') } });
    };
    const red = { id: 99, run_number: 1287, name: 'CI', head_branch: 'main', head_sha: 'abc1234def5678', conclusion: 'failure', html_url: 'https://github.com/acme/app/actions/runs/99' };
    const items = async () => (await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items`, { token: w.token })).json.items;
    await hook(red); assert.strictEqual((await items()).length, 0, 'off by default');
    await call(h.base, 'POST', `/v1/tenants/${w.tid}/governance`, { token: w.token, body: { autoFixCi: true } });
    await hook({ ...red, conclusion: 'success' }); await hook({ ...red, head_branch: 'aidlc/sbx_wi_1' }); await hook(red, 'acme/other');
    assert.strictEqual((await items()).length, 0, 'a green run, our own branch, and an unconnected repo are ignored');
    await hook(red); await hook(red);   // GitHub redelivers
    const list = await items();
    assert.strictEqual(list.length, 1, 'one work item per red run'); assert.strictEqual(list[0].title, 'Fix failing CI: CI on main (run #1287)'); assert.match(list[0].rawRequest, /SMALLEST change/);
    const v = await settled(h, w, list[0].id);
    assert.strictEqual(v.status, 'awaiting_gate', 'it goes through the same human gates as any other work');
});

it('credits: the wallet is durable, starts with starter credits, and each run debits it', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const bal = async () => (await call(h.base, 'GET', `/v1/tenants/${w.tid}/billing/balance`, { token: w.token })).json;
    const start = await bal(); assert.strictEqual(start.balance, 70000); assert.strictEqual(start.entries[0].ref, 'starter credits');
    await runToEnd(h, w, repo.id);
    const after = await bal();
    assert.strictEqual(after.balance, 70000 - Math.round(48213 * 0.0349)); assert.strictEqual(after.entries.length, 2); assert.ok(after.entries[0].delta < 0);
    assert.strictEqual(((await h.store.docGet(w.tid, 'credits', 'wallet')) as any).balance, after.balance, 'it lives in the database, not in memory');
});

it('models: a model can be set per stage; bad ids are refused; other knobs stay locked', async () => {
    const h = await harness(); const w = await newWorkspace(h);
    const set = (overrides: unknown) => call(h.base, 'POST', `/v1/tenants/${w.tid}/config`, { token: w.token, body: { overrides } });
    assert.strictEqual((await set({ model: 'deepseek-flash', stageModels: { dev: { provider: 'anthropic', model: 'claude-sonnet-5' }, prd: { model: 'deepseek-flash' }, nonsense: { model: 'x' }, testing: { model: '' } } })).status, 200);
    assert.deepStrictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/config`, { token: w.token })).json.config, { model: 'deepseek-flash', stageModels: { dev: { model: 'claude-sonnet-5', provider: 'anthropic' }, prd: { model: 'deepseek-flash' } } });
    assert.strictEqual((await set({ stageModels: { dev: { model: 'rm -rf /; echo' } } })).status, 400);
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/secrets`, { token: w.token, body: { name: 'MODEL_API_KEY_ANTHROPIC', value: 'sk-ant-per-stage-key' } })).status, 201);
    assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/secrets`, { token: w.token, body: { name: 'MODEL_API_KEY_', value: 'sk-ant-per-stage-key' } })).status, 400);
});

// ── what a step changed (real git) ──────────────────────────────────────────────────────────────────────
it('activity detail: every write and every command reports the exact diff it caused — in full', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-diff-repo-'));
    const git = (c: string) => execSync(`git -c user.name=t -c user.email=t@t.test ${c}`, { cwd: repo, stdio: 'pipe' }).toString();
    git('init -q -b main');
    fs.writeFileSync(path.join(repo, 'app.py'), 'def greet():\n    return "hello"\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\n');
    git('add -A'); git('commit -q -m base');
    const ports = makeLocalAidlcPorts(new InMemoryWorkItemStore(), repo);
    const box = await ports.sandbox.create('wi_diff', repo, 'main');
    const seen: any[] = [];
    const ctx: any = { mode: 'live', ports, stage: 'dev', stageRunId: 'r1', sink: { emit: (e: any) => seen.push(e) } };
    try {
        // 1) a brand-new file → an all-additions diff
        await sandboxWriteFile.run({ sandboxId: box.sandboxId, path: 'server/health.py', content: 'def health():\n    return {"status": "ok"}\n' }, ctx);
        const w1 = seen.pop().payload;
        assert.strictEqual(w1.added, 2); assert.strictEqual(w1.removed, 0);
        assert.match(w1.diff, /new file mode/); assert.match(w1.diff, /^\+def health\(\):$/m); assert.match(w1.diff, /^\+    return \{"status": "ok"\}$/m);
        // 2) overwrite an existing file → only the changed line, with context
        await sandboxWriteFile.run({ sandboxId: box.sandboxId, path: 'app.py', content: 'def greet():\n    return "hello, world"\n' }, ctx);
        const w2 = seen.pop().payload;
        assert.deepStrictEqual([w2.added, w2.removed], [1, 1]);
        assert.match(w2.diff, /^-    return "hello"$/m); assert.match(w2.diff, /^\+    return "hello, world"$/m); assert.match(w2.diff, /^ def greet\(\):$/m);
        assert.ok(!w2.diff.includes('health.py'), 'only THIS step\'s change, not the earlier write');
        // 3) a shell edit (no file-write tool involved) is captured too; ignored paths are not
        await sandboxRun.run({ sandboxId: box.sandboxId, cmd: `sed -i.bak 's/greet/salute/' app.py && rm app.py.bak && mkdir -p build && echo junk > build/out.bin` }, ctx);
        const out = seen.pop().payload; assert.strictEqual(seen.pop().type, 'sandbox.command');
        assert.strictEqual(out.exitCode, 0); assert.deepStrictEqual(out.files, [{ path: 'app.py', added: 1, removed: 1 }]);
        assert.match(out.diff, /^-def greet\(\):$/m); assert.match(out.diff, /^\+def salute\(\):$/m); assert.ok(!out.diff.includes('build/'), 'gitignored output is not reported');
        // 4) a command that changes nothing reports no diff (and still reports its exit code)
        await sandboxRun.run({ sandboxId: box.sandboxId, cmd: 'ls >/dev/null; exit 3' }, ctx);
        const quiet = seen.pop().payload; assert.strictEqual(quiet.exitCode, 3); assert.strictEqual(quiet.diff, null); assert.deepStrictEqual(quiet.files, []);
        // 5) no limit: a 20,000-line file comes through whole
        const big = Array.from({ length: 20000 }, (_, i) => `line_${i} = ${i}`).join('\n') + '\n';
        await sandboxWriteFile.run({ sandboxId: box.sandboxId, path: 'data/big.py', content: big }, ctx);
        const w5 = seen.pop().payload;
        assert.strictEqual(w5.added, 20000); assert.ok(w5.diff.includes('+line_0 = 0') && w5.diff.includes('+line_19999 = 19999'), 'first and last line both present');
        // The snapshots never touched the real index or working tree state.
        assert.strictEqual(execSync('git diff --cached --name-only', { cwd: box.worktree }).toString(), '', 'nothing was staged in the real index');
    } finally { fs.rmSync(box.worktree, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); }
});

it('resume (real git): work done in one sandbox is pushed, and a brand-new sandbox picks the branch back up', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-resume-'));
    const run = (cwd: string, c: string) => execSync(c, { cwd, stdio: 'pipe' }).toString().trim();
    const keep = process.env.AIDLC_SANDBOX_ROOT;
    try {
        // A "GitHub" remote with one commit on main.
        const remote = path.join(root, 'remote.git'); fs.mkdirSync(remote); run(remote, 'git init -q --bare -b main');
        const seed = path.join(root, 'seed'); run(root, `git clone -q "${remote}" seed`);
        fs.writeFileSync(path.join(seed, 'app.py'), 'print("v1")\n'); run(seed, 'git add -A && git -c user.name=t -c user.email=t@t.test commit -q -m base && git push -q origin HEAD:main');
        // Sandbox A: the engine works on a branch in a worktree, then the step ends.
        const a = path.join(root, 'sandbox-a'); fs.mkdirSync(a); run(a, `git clone -q "${remote}" repo`);
        process.env.AIDLC_SANDBOX_ROOT = path.join(a, 'worktrees');
        const info = { sandboxId: 'sbx_wi_1', worktree: path.join(a, 'worktrees', 'sbx_wi_1'), branch: 'aidlc/sbx_wi_1', repoRoot: path.join(a, 'repo') };
        fs.mkdirSync(path.join(a, 'worktrees')); run(info.repoRoot, `git worktree add -q -b ${info.branch} "${info.worktree}" main`);
        fs.writeFileSync(path.join(info.worktree, 'health.py'), 'def health():\n    return {"status": "ok"}\n');
        const firstPush = await commitAndPushBranch(info.sandboxId, info.branch, 'AIDLC: add health');
        assert.deepStrictEqual([firstPush.branch, firstPush.pushed], [info.branch, true]); assert.match(firstPush.head!, /^[0-9a-f]{40}$/);
        assert.match(run(remote, `git log --oneline ${info.branch}`), /AIDLC: add health/, 'the work is on the remote');
        assert.strictEqual((await commitAndPushBranch(info.sandboxId, info.branch, 'AIDLC: nothing new')).head, firstPush.head, 'nothing to commit is not an error, and nothing moved');
        fs.rmSync(a, { recursive: true, force: true });   // the sandbox is destroyed while the gate waits
        // Sandbox B, later: fresh clone, different paths. The saved descriptor still points at sandbox A.
        const b = path.join(root, 'sandbox-b'); fs.mkdirSync(b); run(b, `git clone -q "${remote}" repo`);
        process.env.AIDLC_SANDBOX_ROOT = path.join(b, 'wt');
        const back = await restoreWorktree(path.join(b, 'repo'), info, 'main');
        assert.strictEqual(back.worktree, path.join(b, 'wt', 'sbx_wi_1')); assert.strictEqual(back.repoRoot, path.join(b, 'repo')); assert.strictEqual(back.branch, info.branch);
        assert.strictEqual(fs.readFileSync(path.join(back.worktree, 'health.py'), 'utf8'), 'def health():\n    return {"status": "ok"}\n', 'the earlier work is there');
        assert.strictEqual(run(back.worktree, 'git rev-parse --abbrev-ref HEAD'), info.branch);
        // …and it can keep going: more work, another push, on the same branch.
        fs.appendFileSync(path.join(back.worktree, 'health.py'), '# reviewed\n');
        assert.strictEqual((await commitAndPushBranch(back.sandboxId, back.branch, 'AIDLC: follow-up')).pushed, true);
        assert.strictEqual(run(remote, `git rev-list --count main..${info.branch}`), '2');
        // A title is DATA. Shell syntax in it must be committed as text, never run.
        const trap = path.join(root, 'pwned');
        fs.appendFileSync(path.join(back.worktree, 'health.py'), '# titled\n');
        await commitAndPushBranch(back.sandboxId, back.branch, `Fix \`touch ${trap}\` and $(touch ${trap}) in 'handler' "x"`);
        assert.ok(!fs.existsSync(trap), 'nothing in the commit message was executed');
        assert.match(run(back.worktree, 'git log -1 --format=%s'), /^Fix `touch .*pwned` and \$\(touch .*pwned\) in 'handler' "x"$/);
        // A push that fails is an error, not "pushed".
        fs.appendFileSync(path.join(back.worktree, 'health.py'), '# unpushable\n');
        run(back.worktree, 'git remote set-url --push origin /nonexistent/remote.git');
        await assert.rejects(commitAndPushBranch(back.sandboxId, back.branch, 'will not push'), /could not push the work branch/);
        run(back.worktree, `git remote set-url --push origin "${remote}"`);
        // Work that was built but is no longer on the remote must NOT quietly restart from the base.
        await assert.rejects(restoreWorktree(path.join(b, 'repo'), { sandboxId: 'sbx_wi_3', worktree: '/gone', branch: 'aidlc/sbx_wi_3', repoRoot: '/gone' }, 'main', undefined, { mustExist: true }), /is not on the repository/);
        await assert.rejects(restoreWorktree(path.join(b, 'repo'), { sandboxId: 'sbx_wi_4', worktree: '/gone', branch: 'x; rm -rf /', repoRoot: '/gone' }, 'main'), /unexpected name/);
        // A stage that made NO commits on a brand-new branch still publishes the branch: the next step must find it.
        const quiet = { sandboxId: 'sbx_wi_5', worktree: path.join(b, 'wt', 'sbx_wi_5'), branch: 'aidlc/sbx_wi_5', repoRoot: path.join(b, 'repo') };
        run(quiet.repoRoot, `git worktree add -q -b ${quiet.branch} "${quiet.worktree}" main`);
        assert.strictEqual((await commitAndPushBranch(quiet.sandboxId, quiet.branch, 'nothing changed')).pushed, true);
        assert.match(run(remote, 'git branch --list aidlc/sbx_wi_5'), /aidlc\/sbx_wi_5/, 'the empty branch is on the remote');
        // After the pull request is merged and its branch deleted, the work item must still be able to finish:
        // the branch is no longer the only copy of the work, so its absence is not an error.
        run(remote, 'git branch -D aidlc/sbx_wi_5');
        fs.rmSync(quiet.worktree, { recursive: true, force: true }); run(quiet.repoRoot, 'git worktree prune && git branch -D aidlc/sbx_wi_5');
        const afterMerge = await restoreWorktree(path.join(b, 'repo'), quiet, 'main', undefined, { mustExist: false });
        assert.ok(fs.existsSync(path.join(afterMerge.worktree, 'app.py')), 'a merge confirmation can still run');
        // …and finishing that step must not put an empty work branch back into the customer's repository.
        await commitAndPushBranch(afterMerge.sandboxId, afterMerge.branch, 'checkpoint', undefined, { publishIfAbsent: false });
        assert.strictEqual(run(remote, 'git branch --list aidlc/sbx_wi_5'), '', 'the deleted branch stays deleted');
        // An agent that switches to another branch inside the sandbox: its commits still arrive on the WORK branch.
        const wander = { sandboxId: 'sbx_wi_6', worktree: path.join(b, 'wt', 'sbx_wi_6'), branch: 'aidlc/sbx_wi_6', repoRoot: path.join(b, 'repo') };
        run(wander.repoRoot, `git worktree add -q -b ${wander.branch} "${wander.worktree}" main`);
        run(wander.worktree, 'git checkout -q -b feature/elsewhere'); fs.writeFileSync(path.join(wander.worktree, 'wandered.py'), 'x = 1\n');
        const wp = await commitAndPushBranch(wander.sandboxId, wander.branch, 'work done on the wrong branch');
        assert.match(run(remote, `git ls-tree --name-only ${wander.branch}`), /wandered\.py/, 'what was committed is what arrived on the work branch');
        // The push only ever moves the remote FORWARD. A person's commit on the work branch is never overwritten…
        const human = path.join(root, 'human'); run(root, `git clone -q "${remote}" human`); run(human, `git checkout -q ${wander.branch}`);
        fs.writeFileSync(path.join(human, 'review-fix.py'), 'z = 3\n'); run(human, `git add -A && git -c user.name=h -c user.email=h@h.test commit -q -m "reviewer fix" && git push -q origin ${wander.branch}`);
        const humanTip = run(human, 'git rev-parse HEAD');
        fs.writeFileSync(path.join(wander.worktree, 'agent-more.py'), 'w = 4\n');
        await assert.rejects(commitAndPushBranch(wander.sandboxId, wander.branch, 'agent keeps going'), /has commits this step does not have[\s\S]*Nothing was overwritten/);
        assert.strictEqual(run(remote, `git rev-parse ${wander.branch}`), humanTip, 'the reviewer\'s commit is still the tip');
        // …and when the sandbox has nothing the remote lacks, there is simply nothing to send.
        run(wander.worktree, 'git reset -q --hard HEAD~1');   // back to what was pushed; the remote is one commit ahead
        assert.strictEqual((await commitAndPushBranch(wander.sandboxId, wander.branch, 'nothing new')).pushed, true);
        assert.strictEqual(run(remote, `git rev-parse ${wander.branch}`), humanTip);
        // An agent that leaves HEAD on the default branch must not reset the work branch to it.
        run(wander.worktree, 'git checkout -q --detach origin/main');
        await commitAndPushBranch(wander.sandboxId, wander.branch, 'on main').catch(() => undefined);
        assert.strictEqual(run(remote, `git rev-parse ${wander.branch}`), humanTip, 'the work branch still holds the work');
        run(wander.worktree, 'git checkout -q feature/elsewhere');
        // A remote branch that EXISTS but is behind the work (its last push never arrived) is not accepted as the work.
        fs.writeFileSync(path.join(wander.worktree, 'unpushed.py'), 'y = 2\n'); run(wander.worktree, 'git add -A && git -c user.name=t -c user.email=t@t.test commit -q -m unpushed');   // never pushed
        const lost = run(wander.worktree, 'git rev-parse HEAD'); assert.notStrictEqual(lost, wp.head);
        const c3 = path.join(root, 'sandbox-c'); fs.mkdirSync(c3); run(c3, `git clone -q "${remote}" repo`); process.env.AIDLC_SANDBOX_ROOT = path.join(c3, 'wt');
        await assert.rejects(restoreWorktree(path.join(c3, 'repo'), { ...wander, head: lost }, 'main', undefined, { mustExist: true }), /does not contain the latest work/);
        const good = await restoreWorktree(path.join(c3, 'repo'), { ...wander, head: wp.head }, 'main', undefined, { mustExist: true });
        assert.ok(fs.existsSync(path.join(good.worktree, 'wandered.py')), 'the branch that does hold the recorded commit restores');
        process.env.AIDLC_SANDBOX_ROOT = path.join(b, 'wt');
        // A work item whose branch was never pushed (it paused before building) gets a fresh branch off main.
        const fresh = await restoreWorktree(path.join(b, 'repo'), { sandboxId: 'sbx_wi_2', worktree: '/gone', branch: 'aidlc/sbx_wi_2', repoRoot: '/gone' }, 'main');
        assert.ok(fs.existsSync(path.join(fresh.worktree, 'app.py'))); assert.strictEqual(run(fresh.worktree, 'git rev-parse --abbrev-ref HEAD'), 'aidlc/sbx_wi_2');
    } finally { if (keep) process.env.AIDLC_SANDBOX_ROOT = keep; else delete process.env.AIDLC_SANDBOX_ROOT; fs.rmSync(root, { recursive: true, force: true }); }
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
const k8sJob = (runId: string) => ({ runId, tenantId: 'ten_K8S', engine: 'fake' as const, action: { type: 'start' as const }, autoApproveStages: ['prd', 'deploy'], config: PLATFORM_DEFAULTS, secrets: { MODEL_API_KEY: 'sk-model-key-1234' }, workItem: { title: 't', rawRequest: 'r', createdBy: 'u' }, repo: { fullName: 'acme/app', defaultBranch: 'main' } });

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
        const onDisk = JSON.parse(secret.stringData['job.json']);
        assert.deepStrictEqual(Object.keys(onDisk), ['bootstrap'], 'the Secret holds a one-time code — no key, no token');
        assert.ok(!secret.stringData['job.json'].includes('sk-model-key-1234')); assert.strictEqual(onDisk.bootstrap.url, 'http://aidlc.aidlc.svc/internal/runs/run_K8S_1');
        assert.strictEqual((await call(h.base, 'POST', '/internal/runs/run_K8S_1/bootstrap', { body: { code: 'wrong-code' } })).status, 401);
        const file = (await call(h.base, 'POST', '/internal/runs/run_K8S_1/bootstrap', { body: { code: onDisk.bootstrap.code } })).json;
        assert.strictEqual(file.callback.url, 'http://aidlc.aidlc.svc/internal/runs/run_K8S_1'); assert.strictEqual(file.job.secrets.MODEL_API_KEY, 'sk-model-key-1234');
        assert.strictEqual((await call(h.base, 'POST', '/internal/runs/run_K8S_1/bootstrap', { body: { code: onDisk.bootstrap.code } })).status, 401, 'the code works once: whatever reads the file later gets nothing');
        await call(h.base, 'POST', '/internal/runs/run_K8S_1/events', { token: file.callback.token, body: { events: [{ type: 'stage_start', payload: { stage: 'dev' } }] } });
        await call(h.base, 'POST', '/internal/runs/run_K8S_1/result', { token: file.callback.token, body: { output: { state: 'awaiting_gate', costTokens: 9, prUrl: 'https://github.com/acme/app/pull/2' } } });
        assert.deepStrictEqual(await running, { state: 'awaiting_gate', costTokens: 9, prUrl: 'https://github.com/acme/app/pull/2', stage: undefined, inputTokens: 0, cachedTokens: 0 });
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


it('new product (GitHub App): the person who connected GitHub must be allowed, by that account\'s own rules, to create the repository', async () => {
    const h = await harness();
    h.idp.app.installations[7373] = { account: 'bigorg', repos: [{ full_name: 'bigorg/site', default_branch: 'main' }] }; h.idp.github.installations.push(7373);
    const body = { name: 'new-thing', intent: 'A service that backtests options strategies against historical chains.', stack: 'Python / FastAPI', cloud: 'OCI' };
    const connect = async (w: { token: string; tid: string }) => { const { cookie } = await startInstall(h, w); assert.match((await call(h.base, 'GET', '/auth/github/callback?code=ok&installation_id=7373&setup_action=install', { cookie })).headers.get('location') || '', /github=connected/); };
    const mk = (w: { token: string; tid: string }, extra: Record<string, unknown> = {}) => call(h.base, 'POST', `/v1/tenants/${w.tid}/products`, { token: w.token, body: { ...body, ...extra } });
    const before = h.idp.createdRepos.length;
    try {
        // A member of an organisation that does not let members create repositories: they can push, they cannot create.
        h.idp.github.orgRole = 'member'; h.idp.github.membersCanCreate = false;
        const member = await newWorkspace(h, 'Member'); await connect(member);
        const no = await mk(member); assert.strictEqual(no.status, 400); assert.match(no.json.error, /not allowed to create private repositories in bigorg/);
        assert.strictEqual(h.idp.createdRepos.length, before, 'nothing was created on GitHub');
        // The organisation lets members create PRIVATE repositories only.
        h.idp.github.membersCanCreate = true;
        const priv = await newWorkspace(h, 'PrivOnly'); await connect(priv);
        assert.match((await mk(priv, { visibility: 'public' })).json.error, /not allowed to create public repositories/);
        assert.strictEqual((await mk(priv)).status, 201);
        // The settings are not shown to this member at all → GitHub did not confirm it → no.
        h.idp.github.membersCanCreate = undefined;
        const blind = await newWorkspace(h, 'Blind'); await connect(blind); assert.strictEqual((await mk(blind, { name: 'blind-thing' })).status, 400);
        // An owner of the organisation may.
        h.idp.github.orgRole = 'admin';
        const owner = await newWorkspace(h, 'Owner'); await connect(owner);
        assert.strictEqual((await mk(owner, { name: 'owner-thing', visibility: 'public' })).status, 201);
        // Not a member at all (an outside collaborator with push on one repository).
        h.idp.github.orgRole = null;
        const outside = await newWorkspace(h, 'Outside'); await connect(outside); assert.strictEqual((await mk(outside, { name: 'outside-thing' })).status, 400);
        // A connection made before this was recorded says nothing about the person: reconnect first.
        await h.store.docDelete(owner.tid, 'gh_access', '7373');
        assert.match((await mk(owner, { name: 'later-thing' })).json.error, /Reconnect GitHub/);
    } finally { delete h.idp.github.orgRole; delete h.idp.github.membersCanCreate; h.idp.github.installations = h.idp.github.installations.filter((i) => i !== 7373); }
});

it('retrieval by meaning: files are embedded once per content hash on the control plane, ranked for the work item, and fused with the keyword ranking', async () => {
    // A stand-in embeddings endpoint: a vector of "concepts", so words that share a meaning land close together.
    const concepts: Array<[RegExp, number]> = [[/sign.?in|log.?in|auth|session|credential|password/i, 0], [/invoice|billing|tax|total|payment|charge/i, 1], [/health|liveness|uptime|status/i, 2], [/email|mail|notify|smtp/i, 3]];
    const calls: Array<{ n: number; dims?: number }> = []; let refuseDims = false, down = false, limitOnce = false, garbage = false; const seen: any[] = [];
    const srv = http.createServer(async (req, res) => {
        const b = JSON.parse(await body(req) || '{}'); const input: string[] = Array.isArray(b.input) ? b.input : [b.input];
        if (down) { res.writeHead(503); return res.end('{}'); }
        if (garbage) { res.writeHead(200); return res.end('tok_live_abcdef SECRET INTERNAL PAGE'); }
        if (limitOnce) { limitOnce = false; res.writeHead(429, { 'Retry-After': '1' }); return res.end('{}'); }
        seen.push(b);
        if (refuseDims && b.dimensions) { res.writeHead(400); return res.end('{"error":"dimensions not supported"}'); }
        calls.push({ n: input.length, dims: b.dimensions });
        assert.strictEqual(req.headers.authorization, 'Bearer emb-key'); assert.strictEqual(b.model, 'test-embed');
        const data = input.map((t, index) => { const v = new Array(16).fill(0.01); for (const [re, i] of concepts) if (re.test(t)) v[i] = 1; return { index, embedding: v }; }).reverse();   // out of order, as allowed
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ data }));
    });
    const port = await listen(srv);
    const F = (p: string, blob: string, summary: string, symbols: string[] = []) => ({ path: p, blob, lang: 'TypeScript', bytes: 100, lines: 10, symbols, summary });
    const spine: any = { version: 1, repo: 'acme/app', commit: 'c1', builtAt: '', stats: {}, commands: {}, map: '', docs: [], files: [
        F('src/identity/gatekeeper.ts', 'a1', 'Checks a password and opens a session'), F('src/money/ledger.ts', 'b1', 'Invoice totals and tax'),
        F('src/ops/ping.ts', 'c1', 'Liveness endpoint'), F('src/util/strings.ts', 'd1', 'String helpers'), { path: 'go.mod', blob: 'e1', lang: '', bytes: 0, lines: 0, symbols: [], summary: '' }] };
    const store = new InMemoryDataStore();
    try {
        // Not configured: nothing is embedded, nothing is ranked, and the keyword ranking is all there is.
        assert.strictEqual(await syncVectors(store, 't1', 'r1', spine), null); assert.deepStrictEqual(await semanticPaths(store, 't1', 'r1', 'let people log in'), []);
        assert.deepStrictEqual(retrieve(spine, 'let people log in').map((x) => x.path), [], 'no shared words: keywords alone find nothing');
        process.env.AIDLC_EMBEDDINGS_BASE_URL = `http://127.0.0.1:${port}`; process.env.AIDLC_EMBEDDINGS_MODEL = 'test-embed'; process.env.AIDLC_EMBEDDINGS_API_KEY = 'emb-key';
        assert.deepStrictEqual(await syncVectors(store, 't1', 'r1', spine), { embedded: 4, kept: 0 }, 'every described file once; the path-only entry is not sent');
        assert.strictEqual(calls[0].dims, 256);
        // The request shares no word with the file — and finds it.
        const sem = await semanticPaths(store, 't1', 'r1', 'let people log in');
        assert.strictEqual(sem[0], 'src/identity/gatekeeper.ts'); assert.ok(!sem.includes('src/util/strings.ts'), 'files no closer than average are not offered');
        assert.strictEqual(retrieve(spine, 'let people log in', 12, sem)[0].path, 'src/identity/gatekeeper.ts');
        // Fusion: a file both rankings agree on comes first; a path that is not in the index is ignored.
        const fused = retrieve(spine, 'ledger rounding for the invoice', 12, ['src/money/ledger.ts', 'not/in/index.ts', 'src/ops/ping.ts']).map((x) => x.path);
        assert.strictEqual(fused[0], 'src/money/ledger.ts'); assert.ok(!fused.includes('not/in/index.ts'));
        // Only what changed is embedded again; a file that is gone is forgotten.
        calls.length = 0;
        const next = { ...spine, files: [F('src/identity/gatekeeper.ts', 'a2', 'Sends the welcome email'), ...spine.files.slice(1, 3)] };
        assert.deepStrictEqual(await syncVectors(store, 't1', 'r1', next), { embedded: 1, kept: 2 }); assert.deepStrictEqual(calls.map((c) => c.n), [1]);
        const doc = await store.docGet<any>('t1', CONTEXT_VEC_DOC, 'r1'); assert.deepStrictEqual(Object.keys(doc.vecs).sort(), ['src/identity/gatekeeper.ts', 'src/money/ledger.ts', 'src/ops/ping.ts']);
        assert.ok(doc.vecs['src/ops/ping.ts'].v.length < 400, 'a vector is a few hundred bytes');
        assert.strictEqual((await semanticPaths(store, 't1', 'r1', 'smtp notifications'))[0], 'src/identity/gatekeeper.ts', 'the new description is what is searched');
        assert.deepStrictEqual(await semanticPaths(store, 't2', 'r1', 'smtp notifications'), [], 'another workspace has no access to these vectors');
        // Voyage's dialect: the size is `output_dimension`, texts are marked document or query, and a rate limit is waited out.
        process.env.AIDLC_EMBEDDINGS_DIALECT = 'voyage'; process.env.AIDLC_EMBEDDINGS_RETRY_SCALE_MS = '1'; seen.length = 0; limitOnce = true;
        assert.deepStrictEqual(await syncVectors(store, 't1', 'r3', spine), { embedded: 4, kept: 0 }, 'the 429 was retried, not dropped');
        await semanticPaths(store, 't1', 'r3', 'let people log in');
        assert.deepStrictEqual(seen.map((b) => [b.input_type, b.output_dimension, b.dimensions]), [['document', 256, undefined], ['query', 256, undefined]]);
        delete process.env.AIDLC_EMBEDDINGS_DIALECT;
        // A model that cannot shorten its vectors still works; an endpoint that is down costs nothing but the ranking.
        refuseDims = true; assert.deepStrictEqual(await syncVectors(store, 't1', 'r2', spine), { embedded: 4, kept: 0 }); refuseDims = false;
        // A file that CHANGED keeps its previous vector when the provider fails — a little stale beats missing.
        down = true; await assert.rejects(syncVectors(store, 't1', 'r1', { ...next, files: [next.files[0], { ...next.files[1], blob: 'b9' }, next.files[2], F('src/new.ts', 'n1', 'New')] }));
        assert.strictEqual((await store.docGet<any>('t1', CONTEXT_VEC_DOC, 'r1')).vecs['src/money/ledger.ts'].b, 'b1', 'the old vector is still there');
        // A query made while a run is starting never waits out a rate limit: one attempt, then keyword-only.
        down = false; limitOnce = true; const tq = Date.now(); await assert.rejects(semanticPaths(store, 't1', 'r1', 'smtp notifications')); assert.ok(Date.now() - tq < 2000); limitOnce = false;
        // The endpoint's own words are never repeated back.
        garbage = true; await assert.rejects(semanticPaths(store, 't1', 'r1', 'x y z'), (e: any) => e.message === 'embeddings endpoint did not return JSON'); garbage = false;
        down = true; await assert.rejects(syncVectors(store, 't1', 'r1', { ...next, files: [...next.files, F('src/new.ts', 'n1', 'New')] }));
        assert.ok((await store.docGet<any>('t1', CONTEXT_VEC_DOC, 'r1')).vecs['src/money/ledger.ts'], 'the vectors it had are still there'); down = false;

        // End to end: a run's job carries the by-meaning ranking, and no vector or embeddings key.
        const h = await harness(); const w = await newWorkspace(h, 'Sem'); const repo = await connectTokenRepo(h, w, 'acme/sem');
        assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/repos/${repo.id}/index`, { token: w.token })).status, 202);
        for (let i = 0; i < 100 && !(await h.store.docGet(w.tid, CONTEXT_VEC_DOC, repo.id)); i++) await new Promise((z) => setTimeout(z, 50));
        const v = await settled(h, w, await submit(h, w, repo.id, 'Report server uptime to the monitoring dashboard'));
        assert.strictEqual(v.engine.contextSeen.relevant[0], 'src/api/health.py', 'found by meaning: the request shares no word with "Liveness endpoint"');
    } finally { delete process.env.AIDLC_EMBEDDINGS_BASE_URL; delete process.env.AIDLC_EMBEDDINGS_MODEL; delete process.env.AIDLC_EMBEDDINGS_API_KEY; delete process.env.AIDLC_EMBEDDINGS_DIALECT; delete process.env.AIDLC_EMBEDDINGS_RETRY_SCALE_MS; srv.close(); }
});

it('stored evidence: uploads that overlap are all counted, and the size limit holds exactly', async () => {
    const store = new InMemoryDataStore(); const prevMax = process.env.AIDLC_ARTIFACT_MAX_MB;
    process.env.AIDLC_ARTIFACT_MAX_MB = String(1000 / (1024 * 1024));   // 1000 bytes
    let base = ''; const statuses: number[] = [];
    // A sandbox that does one thing: upload 12 files of 300 bytes at the same moment, with its run's own token.
    const app = createApp({ store, engine: 'fake', rateLimit: false, sandbox: (hub: RunnerHub) => ({ create: async () => ({ ref: 'x', exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }), writeFile: async () => undefined, readFile: async () => '', destroy: async () => undefined,
        runJob: async (job: any, emit: any) => {
            const { token, done } = hub.register(job.runId, job.tenantId, emit, {}); done.catch(() => undefined);
            const data = Buffer.alloc(300, 7).toString('base64');
            try { statuses.push(...await Promise.all(Array.from({ length: 12 }, (_, i) => fetch(`${base}/internal/runs/${job.runId}/artifacts`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ name: `shot${i}.png`, contentType: 'image/png', dataBase64: data }) }).then((r) => r.status)))); } catch (e) { console.error('UPLOAD ERR', e); }
            hub.release(job.runId); throw new Error('uploads done');
        } }) }) as any });
    base = `http://127.0.0.1:${await listen(app.server)}`;
    try {
        const su = await call(base, 'POST', '/v1/auth/signup', { body: { email: `ev${Date.now()}@example.test`, password: 'correct-horse-1', workspaceName: 'Ev' }, headers: { 'X-Auth-Mode': 'token' } }); const T = `/v1/tenants/${su.json.tenant.id}`, tok = su.json.token;
        const inst = await call(base, 'POST', `${T}/installations`, { token: tok, body: { accountLogin: 'acme' } });
        const repo = await call(base, 'POST', `${T}/repos`, { token: tok, body: { installationId: inst.json.id, fullName: 'acme/ev', defaultBranch: 'main' } });
        const wi = await call(base, 'POST', `${T}/work-items`, { token: tok, body: { repoId: repo.json.id, rawRequest: 'Change how invoice totals are rounded' } });
        for (let i = 0; i < 100 && statuses.length < 12; i++) await new Promise((z) => setTimeout(z, 50));
        if (!statuses.length) console.error('WI', wi.status, wi.text, JSON.stringify((await call(base, 'GET', `${T}/work-items/${wi.json.workItemId}`, { token: tok })).json).slice(0, 600));
        assert.deepStrictEqual(statuses, new Array(12).fill(201));
        const tid = su.json.tenant.id; const idx = await store.docList<{ size: number }>(tid, 'artifact_idx', { limit: 100 });
        const kept = idx.reduce((n, d) => n + d.data.size, 0), counted = (await store.docGet<{ bytes: number }>(tid, 'settings', 'artifact_bytes'))!.bytes;
        assert.strictEqual(counted, kept, 'the running total is exactly what is stored — no upload was lost from the count');
        assert.strictEqual(idx.length, 3, '1000 bytes holds three 300-byte files: the nine oldest were removed');
        assert.strictEqual((await store.docList(tid, 'artifacts', { limit: 100 })).length, 3);
    } finally { if (prevMax === undefined) delete process.env.AIDLC_ARTIFACT_MAX_MB; else process.env.AIDLC_ARTIFACT_MAX_MB = prevMax; app.server.close(); }
});


it('vendor contracts: the worked examples published by Slack, Jira and Razorpay verify, and Linear\'s documented payload is understood', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Vendors'); await connectTokenRepo(h, w, 'acme/vendors');
    const secret = (name: string, value: string) => call(h.base, 'POST', `/v1/tenants/${w.tid}/secrets`, { token: w.token, body: { name, value } });
    // Slack — "Verifying requests from Slack": the signing secret, timestamp, body and signature printed on that page.
    const integ = (body: unknown) => call(h.base, 'POST', `/v1/tenants/${w.tid}/integrations`, { token: w.token, body });
    assert.strictEqual((await integ({ slackSigningSecret: '8f742231b10e8888abcd99yyyzzz85a5' })).status, 200); void secret;
    const slackBody = 'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c';
    const slack = (sig: string, raw = slackBody) => call(h.base, 'POST', `/integrations/slack/${w.tid}/command`, { raw, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Slack-Request-Timestamp': '1531420618', 'X-Slack-Signature': sig } });
    const docSig = 'v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503';
    assert.strictEqual((await slack(docSig)).status, 401, 'a genuine request from 2018 is refused today: the five-minute window');
    const realNow = Date.now; Date.now = () => 1531420618_000 + 120_000;   // two minutes after Slack sent it
    try {
        const ok = await slack(docSig); assert.strictEqual(ok.status, 200, ok.text); assert.strictEqual(ok.json.response_type, 'ephemeral'); assert.strictEqual(typeof ok.json.text, 'string');
        assert.strictEqual((await slack(docSig.replace(/.$/, '0'))).status, 401);
        assert.strictEqual((await slack(docSig, slackBody + '&text=approve')).status, 401, 'the signature covers the exact bytes of the body');
    } finally { Date.now = realNow; }
    // Jira — the admin webhook's secret: X-Hub-Signature with the example printed in Atlassian's documentation.
    const js = await integ({ jiraSecret: "It's a Secret to Everybody" }); assert.strictEqual(js.status, 200, js.text); assert.ok(!js.json.jiraSignedUrl.includes('token='), 'the signed URL carries no secret');
    const jira = (raw: string, headers: Record<string, string>, q = '') => call(h.base, 'POST', `/integrations/jira/${w.tid}/webhook${q}`, { raw, headers: { 'Content-Type': 'application/json', ...headers } });
    const hub = 'sha256=a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9';
    assert.strictEqual((await jira('Hello World!', { 'X-Hub-Signature': hub })).status, 200, 'the documented signature is accepted (and a body that is not an issue event is ignored)');
    assert.strictEqual((await jira('Hello World?', { 'X-Hub-Signature': hub })).status, 401);
    assert.strictEqual((await jira('Hello World!', { 'X-Hub-Signature': hub.replace('a477', 'b477') }, `?token=${encodeURIComponent("It's a Secret to Everybody")}`)).status, 401, 'a wrong signature is not rescued by the URL');
    assert.strictEqual((await jira('{}', {})).status, 401, 'neither proof: refused');
    // The issue shape in Atlassian's example: string id, labels as strings, description as a string.
    const jiraEv = JSON.stringify({ timestamp: 1606480436302, webhookEvent: 'jira:issue_updated', issue_event_type_name: 'issue_generic', issue: { id: '99291', self: 'https://your-domain.atlassian.net/rest/api/2/issue/99291', key: 'JRA-20002', fields: { summary: 'I feel the need for speed', created: '2009-12-16T23:46:10.612-0600', description: 'Make the issue nav load 10x faster', labels: ['UI', 'dialogue', 'sliploop'] } } });
    const jr = await jira(jiraEv, { 'X-Hub-Signature': 'sha256=' + crypto.createHmac('sha256', "It's a Secret to Everybody").update(jiraEv).digest('hex') });
    assert.match(jr.json.workItemId, /^wi_/); let wi = (await items(h, w)).find((x) => x.id === jr.json.workItemId);
    assert.strictEqual(wi.title, 'JRA-20002: I feel the need for speed'); assert.strictEqual(wi.signal.link, 'https://your-domain.atlassian.net/browse/JRA-20002'); assert.match(wi.rawRequest, /10x faster/);
    await settled(h, w, wi.id);
    // Linear — the envelope and Issue fields from Linear's published schema: labels are objects WITH names, beside labelIds.
    assert.strictEqual((await integ({ linearSecret: 'lin_wh_documented_shape_0001' })).status, 200);
    const linear = (ev: unknown) => { const raw = JSON.stringify(ev); return call(h.base, 'POST', `/integrations/linear/${w.tid}/webhook`, { raw, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Linear-Event': 'Issue', 'Linear-Delivery': '234d1a4e-b617-4388-90fe-adc3633d6b72', 'Linear-Timestamp': String(Date.now()), 'User-Agent': 'Linear-Webhook', 'Linear-Signature': crypto.createHmac('sha256', 'lin_wh_documented_shape_0001').update(raw).digest('hex') } }); };
    const lev = (ts: number) => ({ action: 'create', type: 'Issue', actor: { id: 'u1', name: 'Ada' }, createdAt: new Date().toISOString(), organizationId: 'org1', webhookId: 'wh1', webhookTimestamp: ts, url: 'https://linear.app/acme/issue/ENG-77/refund-rounding',
        data: { id: 'a1b2c3d4-0000-4000-8000-000000000077', identifier: 'ENG-77', number: 77, title: 'Refund rounding is off by a paisa', description: null, url: 'https://linear.app/acme/issue/ENG-77/refund-rounding', priority: 2, teamId: 't1', stateId: 's1', labelIds: ['l1', 'l2'], labels: [{ id: 'l1', name: 'Bug', color: '#eb5757', parentId: null }, { id: 'l2', name: 'Sliploop', color: '#26b5ce' }] } });
    assert.strictEqual((await linear(lev(Date.now() - 6 * 60_000))).status, 401, 'a delivery replayed later is refused');
    const lr = await linear(lev(Date.now())); assert.match(lr.json.workItemId, /^wi_/, lr.text);
    wi = (await items(h, w)).find((x) => x.id === lr.json.workItemId); assert.strictEqual(wi.title, 'ENG-77: Refund rounding is off by a paisa', 'an issue with no description still starts');
    await settled(h, w, wi.id);
    // Razorpay — the order id, payment id, secret and signature from the verification sample in its integration guide.
    const rz = new RazorpayBilling('rzp_test_documented', 'EnLs21M47BllR3X8PSFtjtbd');
    assert.strictEqual(rz.verifyPaymentSignature('order_IEIaMR65cu6nz3', 'pay_IH4NVgf4Dreq1l', '0d4e745a1838664ad6c9c9902212a32d627d68e917290b0ad5f08ff4561bc50f'), true);
    assert.strictEqual(rz.verifyPaymentSignature('order_IEIaMR65cu6nz3', 'pay_IH4NVgf4Dreq1X', '0d4e745a1838664ad6c9c9902212a32d627d68e917290b0ad5f08ff4561bc50f'), false);
    assert.strictEqual(rz.verifyPaymentSignature('order_IEIaMR65cu6nz3', 'pay_IH4NVgf4Dreq1l', ''), false);
});


it('names: first and last name come from Google or GitHub sign-in, are shown for correction, and a saved correction is never overwritten', async () => {
    const h = await harness(); const saved = { google: { ...h.idp.google }, github: { ...h.idp.github, emails: [...h.idp.github.emails] } };
    const prof = async (cookie: string) => { const me = (await call(h.base, 'GET', '/v1/auth/me', { cookie })).json; return { tid: me.tenant.id, me, p: (await call(h.base, 'GET', `/v1/tenants/${me.tenant.id}/profile`, { cookie })).json }; };
    const github = async () => { const start = await call(h.base, 'GET', '/auth/github/start'); const to = new URL(start.headers.get('location')!);
        return sessionOf(await call(h.base, 'GET', `/auth/github/callback?code=ok&state=${encodeURIComponent(to.searchParams.get('state')!)}`, { cookie: `aidlc_oauth=${start.cookies.aidlc_oauth}` })); };
    try {
        // Google states the two names separately — a two-word given name is kept whole.
        h.idp.google = { email: 'maryann@names.test', verified: true, name: 'Mary Ann de la Cruz', given: 'Mary Ann', family: 'de la Cruz' };
        let cookie = sessionOf(await googleRoundTrip(h)); let v = await prof(cookie);
        assert.deepStrictEqual([v.p.me.firstName, v.p.me.lastName, v.p.me.nameFrom, v.p.me.nameConfirmed], ['Mary Ann', 'de la Cruz', 'google', false]);
        assert.strictEqual(v.me.user.name, 'Mary Ann de la Cruz'); assert.ok(!('names' in v.p.profile), 'other people\'s names are not handed out with the workspace profile');
        // She corrects it; the hint goes away; signing in again does not put Google's version back.
        assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${v.tid}/profile`, { cookie, headers: { 'X-Requested-With': 'aidlc' }, body: { firstName: 'Mary-Ann', lastName: 'Cruz' } })).status, 200);
        cookie = sessionOf(await googleRoundTrip(h)); v = await prof(cookie);
        assert.deepStrictEqual([v.p.me.firstName, v.p.me.lastName, v.p.me.nameFrom, v.p.me.nameConfirmed, v.me.user.name], ['Mary-Ann', 'Cruz', null, true, 'Mary-Ann Cruz']);
        // GitHub has one free-text name: first word, and the rest.
        h.idp.github = { ...h.idp.github, login: 'linus', name: 'Linus B. Torvalds', emails: [{ email: 'linus@names.test', primary: true, verified: true }] };
        v = await prof(await github()); assert.deepStrictEqual([v.p.me.firstName, v.p.me.lastName, v.p.me.nameFrom], ['Linus', 'B. Torvalds', 'github']);
        // …and often no name at all: nothing is invented, the fields are simply empty to fill in.
        h.idp.github = { ...h.idp.github, login: 'ghost', name: null, emails: [{ email: 'ghost@names.test', primary: true, verified: true }] };
        v = await prof(await github()); assert.deepStrictEqual([v.p.me.firstName, v.p.me.lastName, v.p.me.nameFrom], ['', '', null]);
        // A name is text from outside: markup and control characters do not survive, and it is bounded.
        h.idp.google = { email: 'odd@names.test', verified: true, name: 'x', given: '<img src=x onerror=1>\u0007Bob' + 'b'.repeat(80), family: '  ' };
        v = await prof(sessionOf(await googleRoundTrip(h))); assert.ok(!/[<>\u0007]/.test(v.p.me.firstName) && v.p.me.firstName.length <= 40 && v.p.me.lastName === '', JSON.stringify(v.p.me));
    } finally { h.idp.google = saved.google; h.idp.github = saved.github; }
});


it('embeddings setting: a workspace uses the platform\'s provider, its own endpoint, or none — the platform\'s is the default for everyone', async () => {
    const hits: Array<{ who: string; auth: string; n: number }> = [];
    const mk = async (who: string) => { const srv = http.createServer(async (req, res) => { const b = JSON.parse(await body(req) || '{}'); const input: string[] = Array.isArray(b.input) ? b.input : [b.input];
        if (req.headers.authorization !== `Bearer ${who}-key-12345`) { res.writeHead(401); return res.end('{"message":"bad key"}'); }
        hits.push({ who, auth: String(req.headers.authorization), n: input.length });
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: Array.from({ length: 16 }, (_, i) => (/health|liveness|uptime/i.test(t) && i === 2 ? 1 : 0.01)) })) })); });
        return { srv, port: await listen(srv) }; };
    const plat = await mk('platform'), own = await mk('own');
    const prevAllow = process.env.AIDLC_METRICS_ALLOW_HOSTS;
    process.env.AIDLC_EMBEDDINGS_BASE_URL = `http://127.0.0.1:${plat.port}`; process.env.AIDLC_EMBEDDINGS_MODEL = 'plat-embed'; process.env.AIDLC_EMBEDDINGS_API_KEY = 'platform-key-12345';
    try {
        const h = await harness(); const w = await newWorkspace(h, 'Emb'); const repo = await connectTokenRepo(h, w, 'acme/emb'); const T = `/v1/tenants/${w.tid}`;
        const get = async () => (await call(h.base, 'GET', `${T}/embeddings`, { token: w.token })).json;
        const set = (b: unknown) => call(h.base, 'POST', `${T}/embeddings`, { token: w.token, body: b });
        const index = async () => { await call(h.base, 'POST', `${T}/repos/${repo.id}/index`, { token: w.token }); for (let i = 0; i < 100; i++) { if (!(await call(h.base, 'GET', `${T}/repos/${repo.id}/context`, { token: w.token })).json.indexing) break; await new Promise((z) => setTimeout(z, 40)); } await new Promise((z) => setTimeout(z, 150)); };
        // Default for a workspace on the platform's model key: the platform's provider.
        let e = await get(); assert.deepStrictEqual([e.mode, e.chosen, e.platform.model, e.active], ['platform', false, 'plat-embed', true]);
        await index(); assert.ok(hits.some((x) => x.who === 'platform')); assert.strictEqual((await get()).filesEmbedded, 3);
        // Its own endpoint: private addresses are refused, a wrong key fails the test call and nothing is saved…
        assert.match((await set({ mode: 'own', baseUrl: `http://127.0.0.1:${own.port}`, model: 'own-embed', apiKey: 'own-key-12345' })).json.error, /plain https|private network/);
        process.env.AIDLC_METRICS_ALLOW_HOSTS = `127.0.0.1:${own.port}`;   // (the test endpoint is local)
        const bad = await set({ mode: 'own', baseUrl: `http://127.0.0.1:${own.port}/`, model: 'own-embed', apiKey: 'wrong-key-12345' });
        assert.strictEqual(bad.status, 400); assert.match(bad.json.error, /did not return embeddings/); assert.strictEqual((await get()).mode, 'platform');
        // …a working one is saved, the old vectors are dropped, and the files are embedded again by THEIR provider.
        hits.length = 0;
        const ok = await set({ mode: 'own', baseUrl: `http://127.0.0.1:${own.port}/embeddings`, model: 'own-embed', apiKey: 'own-key-12345' });
        assert.strictEqual(ok.status, 200, ok.text); assert.deepStrictEqual([ok.json.mode, ok.json.baseUrl, ok.json.model, ok.json.keySet], ['own', `http://127.0.0.1:${own.port}`, 'own-embed', true]);
        assert.ok(!JSON.stringify(ok.json).includes('own-key-12345'), 'the key is never returned');
        for (let i = 0; i < 60 && (await get()).filesEmbedded < 3; i++) await new Promise((z) => setTimeout(z, 40));
        assert.strictEqual((await get()).filesEmbedded, 3); assert.ok(hits.length && hits.every((x) => x.who === 'own'), 'nothing more went to the platform\'s provider');
        // A run is ranked through their endpoint.
        hits.length = 0; const v = await settled(h, w, await submit(h, w, repo.id, 'Report server uptime to the monitoring dashboard'));
        assert.strictEqual(v.engine.contextSeen.relevant[0], 'src/api/health.py'); assert.ok(hits.some((x) => x.who === 'own' && x.n === 1)); assert.ok(hits.every((x) => x.who === 'own'));
        // The saved key belongs to the host it was typed for; the base URL cannot smuggle a path.
        assert.match((await set({ mode: 'own', baseUrl: `http://127.0.0.1:${plat.port}`, model: 'own-embed' })).json.error, /enter the API key again/);
        assert.match((await set({ mode: 'own', baseUrl: `http://127.0.0.1:${own.port}/x?`, model: 'own-embed' })).json.error, /must not contain/);
        // Off: vectors are deleted and nothing is sent anywhere.
        assert.strictEqual((await set({ mode: 'off' })).json.filesEmbedded, 0); hits.length = 0;
        await index(); await settled(h, w, await submit(h, w, repo.id, 'Report server uptime to the status page'));
        assert.deepStrictEqual(hits, []); assert.strictEqual((await get()).active, false);
        // Only an admin may change where file descriptions are sent.
        const inv = await call(h.base, 'POST', `${T}/invites`, { token: w.token, body: { email: 'viewer@emb.test', role: 'viewer' } });
        if (inv.status === 201 && inv.json.token) { const j = await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: inv.json.token, password: 'correct-horse-2' }, headers: { 'X-Auth-Mode': 'token' } }); if (j.json?.token) assert.strictEqual((await call(h.base, 'POST', `${T}/embeddings`, { token: j.json.token, body: { mode: 'platform' } })).status, 403); }
        // A workspace that brings its own model key gets the same default — the platform's provider — and can turn it off.
        const b = await newWorkspace(h, 'Byo'); const rb = await connectTokenRepo(h, b, 'acme/byo');
        assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${b.tid}/secrets`, { token: b.token, body: { name: 'MODEL_API_KEY', value: 'sk-their-own-model-key-000001' } })).status, 201);
        e = (await call(h.base, 'GET', `/v1/tenants/${b.tid}/embeddings`, { token: b.token })).json; assert.deepStrictEqual([e.mode, e.chosen, e.ownModelKey, e.active], ['platform', false, true, true]);
        assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${b.tid}/embeddings`, { token: b.token, body: { mode: 'off' } })).json.active, false);
        hits.length = 0; await call(h.base, 'POST', `/v1/tenants/${b.tid}/repos/${rb.id}/index`, { token: b.token }); await new Promise((z) => setTimeout(z, 600));
        assert.deepStrictEqual(hits, [], 'once switched off, not one file description leaves');
    } finally { delete process.env.AIDLC_EMBEDDINGS_BASE_URL; delete process.env.AIDLC_EMBEDDINGS_MODEL; delete process.env.AIDLC_EMBEDDINGS_API_KEY; if (prevAllow === undefined) delete process.env.AIDLC_METRICS_ALLOW_HOSTS; else process.env.AIDLC_METRICS_ALLOW_HOSTS = prevAllow; plat.srv.close(); own.srv.close(); }
});


it('approver groups: a gate given to a group is decided by its members only (owners can step in), everywhere the gate can be decided', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Groups'); const repo = await connectTokenRepo(h, w, 'acme/groups'); const T = `/v1/tenants/${w.tid}`;
    const join = async (email: string, role: 'member' | 'admin') => { const inv = await call(h.base, 'POST', `${T}/users/invites`, { token: w.token, body: { email, role } }); assert.strictEqual(inv.status, 201, inv.text);
        const r = await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv.json.link).searchParams.get('invite'), password: 'correct-horse-9' }, headers: { 'X-Auth-Mode': 'token' } }); assert.ok(r.json.token, r.text);
        const me = await call(h.base, 'GET', '/v1/auth/me', { token: r.json.token }); return { token: r.json.token as string, id: me.json.user.id as string, tid: w.tid }; };
    const priya = await join('priya@groups.test', 'member'), sam = await join('sam@groups.test', 'member'), adm = await join('adm@groups.test', 'admin');
    const grp = (tok: string, body: unknown, id = '') => call(h.base, 'POST', `${T}/groups${id ? '/' + id : ''}`, { token: tok, body });
    // Only an admin manages groups; members must be real, active people of this workspace.
    assert.strictEqual((await grp(priya.token, { name: 'Sneaky', members: [priya.id] })).status, 403);
    const product = (await grp(w.token, { name: 'Product', members: [priya.id, 'usr_nobody'] })).json.group; assert.deepStrictEqual(product.members, [priya.id]);
    const release = (await grp(adm.token, { name: 'Release', members: [sam.id] })).json.group;
    assert.match((await grp(w.token, { name: 'product', members: [] })).json.error, /already a group/);
    const gov = (b: unknown) => call(h.base, 'POST', `${T}/governance`, { token: w.token, body: b });
    const set = await gov({ gateGroups: { prd_approval: [product.id, 'grp_unknown'], pr_approval: [release.id], not_a_gate: [product.id] }, adminOnlyGates: [] });
    assert.deepStrictEqual(set.json.governance.gateGroups, { prd_approval: [product.id], pr_approval: [release.id] }, 'unknown groups and gates are dropped');
    const wid = await submit(h, w, repo.id, 'Change how invoice totals are rounded'); let v = await settled(h, w, wid); assert.strictEqual(v.gate.kind, 'prd_approval');
    const view = async (tok: string) => (await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: tok })).json;
    const decide = (tok: string, decision = 'approve') => call(h.base, 'POST', `${T}/work-items/${wid}/gate`, { token: tok, body: { decision } });
    // PRD gate → Product. Sam (member, not in Product) and the ADMIN are both refused, and are told who decides.
    assert.deepStrictEqual([(await view(sam.token)).canDecide, (await view(sam.token)).whoDecides], [false, 'Product (or a workspace owner)']);
    for (const tok of [sam.token, adm.token]) { const r = await decide(tok); assert.strictEqual(r.status, 403); assert.match(r.json.error, /decided by Product/); }
    assert.strictEqual((await decide(sam.token, 'reject')).status, 403, 'rejecting is deciding too');
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${wid}/prd`, { token: sam.token, body: { problem: 'x'.repeat(40) } })).status, 403, 'nor may they rewrite the PRD at its gate');
    assert.strictEqual((await view(priya.token)).canDecide, true);
    assert.strictEqual((await decide(priya.token)).status, 202); v = await settled(h, w, wid); assert.strictEqual(v.gate.kind, 'pr_approval');
    // PR gate → Release. Priya, who just approved the PRD, cannot approve this one; Sam can.
    assert.strictEqual((await decide(priya.token)).status, 403);
    // Removing someone from a group takes effect at once; adding them back restores it.
    await grp(w.token, { name: 'Release', members: [] }, release.id); assert.strictEqual((await decide(sam.token)).status, 403);
    assert.strictEqual((await view(w.token)).canDecide, true, 'an owner can always step in — a group with nobody in it cannot strand the work');
    await grp(w.token, { name: 'Release', members: [sam.id] }, release.id);
    // Deleting a group hands its gates back to the ordinary rule (here: any member).
    assert.strictEqual((await call(h.base, 'DELETE', `${T}/groups/${product.id}`, { token: w.token })).status, 200);
    assert.deepStrictEqual((await call(h.base, 'GET', `${T}/governance`, { token: w.token })).json.governance.gateGroups, { pr_approval: [release.id] });
    assert.strictEqual((await decide(sam.token)).status, 202); await settled(h, w, wid);
    const trail = (await call(h.base, 'GET', `${T}/audit`, { token: w.token })).json.entries.map((x: any) => x.action);
    for (const a of ['group.created', 'group.updated', 'group.deleted']) assert.ok(trail.includes(a), a);
});


it('approver groups by scope: a work item\'s own approvers beat its repository\'s, which beat the workspace\'s — gate by gate', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Scopes'); const T = `/v1/tenants/${w.tid}`;
    const pay = await connectTokenRepo(h, w, 'acme/payments'), docs = await connectTokenRepo(h, w, 'acme/docs');
    const join = async (email: string) => { const inv = await call(h.base, 'POST', `${T}/users/invites`, { token: w.token, body: { email, role: 'member' } });
        const r = await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv.json.link).searchParams.get('invite'), password: 'correct-horse-9' }, headers: { 'X-Auth-Mode': 'token' } });
        return { token: r.json.token as string, id: (await call(h.base, 'GET', '/v1/auth/me', { token: r.json.token })).json.user.id as string, tid: w.tid }; };
    const ann = await join('ann@scopes.test'), bo = await join('bo@scopes.test'), cy = await join('cy@scopes.test');
    const grp = async (name: string, members: string[]) => (await call(h.base, 'POST', `${T}/groups`, { token: w.token, body: { name, members } })).json.group.id as string;
    const everyone = await grp('Everyone', [ann.id]), finance = await grp('Finance', [bo.id]), incident = await grp('Incident', [cy.id]);
    await call(h.base, 'POST', `${T}/governance`, { token: w.token, body: { gateGroups: { prd_approval: [everyone], pr_approval: [everyone] }, adminOnlyGates: [], blockSelfApproval: false } });
    // The payments repository has its own approvers for the PRD gate only.
    assert.strictEqual((await call(h.base, 'POST', `${T}/repos/${pay.id}/gate-groups`, { token: ann.token, body: { gateGroups: { prd_approval: [finance] } } })).status, 403, 'an admin\'s setting');
    const rs = await call(h.base, 'POST', `${T}/repos/${pay.id}/gate-groups`, { token: w.token, body: { gateGroups: { prd_approval: [finance, 'grp_nope'], bogus: [finance] } } });
    assert.deepStrictEqual(rs.json.gateGroups, { prd_approval: [finance] });
    const rg = (await call(h.base, 'GET', `${T}/repos/${pay.id}/gate-groups`, { token: w.token })).json; assert.deepStrictEqual(rg.inherited, { prd_approval: [everyone], pr_approval: [everyone] });
    const decide = (who: { token: string }, wid: string) => call(h.base, 'POST', `${T}/work-items/${wid}/gate`, { token: who.token, body: { decision: 'approve' } });
    const view = async (who: { token: string }, wid: string) => (await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: who.token })).json;
    // Another repository is untouched: the workspace's group decides.
    const d1 = await submit(h, { token: ann.token, tid: w.tid }, docs.id, 'Fix the typo in the install guide heading'); await settled(h, w, d1);
    assert.strictEqual((await decide(bo, d1)).status, 403); assert.strictEqual((await view(ann, d1)).whoDecidesFrom, 'workspace'); assert.strictEqual((await decide(ann, d1)).status, 202); await settled(h, w, d1);
    // In payments: PRD → Finance (repository). The workspace's group is refused there.
    const p1 = await submit(h, w, pay.id, 'Change how invoice totals are rounded'); let v = await settled(h, w, p1);
    assert.deepStrictEqual([(await view(ann, p1)).canDecide, (await view(ann, p1)).whoDecides, (await view(ann, p1)).whoDecidesFrom], [false, 'Finance (or a workspace owner)', 'repository']);
    assert.strictEqual((await decide(ann, p1)).status, 403); assert.strictEqual((await decide(bo, p1)).status, 202); v = await settled(h, w, p1); assert.strictEqual(v.gate.kind, 'pr_approval');
    // …and its PR gate, which the repository did not set, still falls back to the workspace.
    assert.strictEqual((await decide(bo, p1)).status, 403); assert.strictEqual((await view(ann, p1)).whoDecidesFrom, 'workspace');
    // This one work item gets its own approvers for the PR gate: they win over both.
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${p1}/gate-groups`, { token: bo.token, body: { gateGroups: { pr_approval: [incident] } } })).status, 403);
    assert.deepStrictEqual((await call(h.base, 'POST', `${T}/work-items/${p1}/gate-groups`, { token: w.token, body: { gateGroups: { pr_approval: [incident] } } })).json.gateGroups, { pr_approval: [incident] });
    const wg = (await call(h.base, 'GET', `${T}/work-items/${p1}/gate-groups`, { token: w.token })).json; assert.deepStrictEqual(wg.inherited.prd_approval, [finance], 'what it would otherwise inherit is shown');
    assert.strictEqual((await decide(ann, p1)).status, 403); assert.strictEqual((await view(cy, p1)).whoDecidesFrom, 'work item');
    // The override survives the item's other records being updated, and a deleted group falls back rather than locking the gate.
    assert.strictEqual((await view(w, p1)).meta.source, 'web');
    await call(h.base, 'DELETE', `${T}/groups/${incident}`, { token: w.token });
    assert.strictEqual((await view(ann, p1)).whoDecidesFrom, 'workspace'); assert.strictEqual((await decide(cy, p1)).status, 403);
    assert.strictEqual((await decide(ann, p1)).status, 202); await settled(h, w, p1);
    // Clearing a repository's setting hands it back to the workspace.
    assert.deepStrictEqual((await call(h.base, 'POST', `${T}/repos/${pay.id}/gate-groups`, { token: w.token, body: { gateGroups: {} } })).json.gateGroups, {});
    assert.strictEqual((await call(h.base, 'GET', `${T}/repos/nope/gate-groups`, { token: w.token })).status, 404);
});


it('approvals manager + "any member": a manager sets who decides without being an admin, and a repository or work item can open a gate the workspace restricts', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Mgr'); const T = `/v1/tenants/${w.tid}`; const repo = await connectTokenRepo(h, w, 'acme/mgr');
    const join = async (email: string, role: string) => { const inv = await call(h.base, 'POST', `${T}/users/invites`, { token: w.token, body: { email, role } }); assert.strictEqual(inv.json.role, role);
        const r = await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv.json.link).searchParams.get('invite'), password: 'correct-horse-9' }, headers: { 'X-Auth-Mode': 'token' } });
        const me = (await call(h.base, 'GET', '/v1/auth/me', { token: r.json.token })).json; assert.strictEqual(me.user.role, role); return { token: r.json.token as string, id: me.user.id as string, tid: w.tid }; };
    const mgr = await join('mgr@mgr.test', 'manager'), dev = await join('dev@mgr.test', 'member');
    const post = (who: { token: string }, path: string, body: unknown) => call(h.base, 'POST', `${T}${path}`, { token: who.token, body });
    // The manager can do the three approval jobs…
    const g = await post(mgr, '/groups', { name: 'Leads', members: [dev.id] }); assert.strictEqual(g.status, 201, g.text); const leads = g.json.group.id;
    assert.strictEqual((await post(dev, '/groups', { name: 'Nope', members: [] })).status, 403, 'an ordinary member cannot');
    const before = (await call(h.base, 'GET', `${T}/governance`, { token: w.token })).json.governance;
    const gv = await post(mgr, '/governance', { gateGroups: { prd_approval: [leads] }, autoApproveStages: ['prd', 'dev'], adminOnlyGates: [], blockSelfApproval: false, approvalsRequired: 3, lifecyclePackage: 'ship_to_pr' });
    assert.strictEqual(gv.status, 200, gv.text); assert.deepStrictEqual(gv.json.governance.gateGroups, { prd_approval: [leads] });
    // …and ONLY those: everything else in that request was ignored.
    assert.deepStrictEqual([gv.json.governance.autoApproveStages, gv.json.governance.adminOnlyGates, gv.json.governance.blockSelfApproval, gv.json.governance.approvalsRequired, gv.json.governance.lifecyclePackage], [before.autoApproveStages, before.adminOnlyGates, before.blockSelfApproval, before.approvalsRequired, before.lifecyclePackage]);
    assert.ok(before.adminOnlyGates.includes('pr_approval') && before.approvalsRequired === 1);
    // Nothing else an admin does is open to them.
    for (const [path, body] of [['/users/invites', { email: 'x@mgr.test' }], ['/secrets', { name: 'MODEL_API_KEY', value: 'sk-0000000000000000' }], ['/embeddings', { mode: 'off' }], [`/users/${dev.id}`, { role: 'admin' }], [`/users/${mgr.id}`, { role: 'admin' }]] as Array<[string, unknown]>)
        assert.strictEqual((await post(mgr, path, body)).status, 403, path);
    assert.strictEqual((await call(h.base, 'GET', `${T}/audit`, { token: mgr.token })).status, 403);
    // Being the manager is not being an approver: they are not in Leads, so they cannot decide its gate.
    const wid = await submit(h, w, repo.id, 'Change how invoice totals are rounded'); await settled(h, w, wid);
    const decide = (who: { token: string }, id = wid) => post(who, `/work-items/${id}/gate`, { decision: 'approve' });
    assert.strictEqual((await decide(mgr)).status, 403);
    // "Any member" for this one work item opens the gate, although the workspace gives it to Leads.
    const any = await post(mgr, `/work-items/${wid}/gate-groups`, { gateGroups: { prd_approval: ['*', leads] } }); assert.deepStrictEqual(any.json.gateGroups, { prd_approval: ['*'] }, 'any member stands alone');
    const view = (await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: mgr.token })).json; assert.deepStrictEqual([view.canDecide, view.whoDecides, view.whoDecidesFrom], [true, 'any member', 'work item']);
    assert.strictEqual((await decide(mgr)).status, 202); let v = await settled(h, w, wid); assert.strictEqual(v.gate.kind, 'pr_approval');
    // The PR gate is owners-and-admins by default: a repository can open that up too, and only that repository.
    assert.strictEqual((await decide(dev)).status, 403);
    assert.deepStrictEqual((await post(mgr, `/repos/${repo.id}/gate-groups`, { gateGroups: { pr_approval: ['*'] } })).json.gateGroups, { pr_approval: ['*'] });
    assert.strictEqual((await decide(dev)).status, 202); await settled(h, w, wid);
    // "Any member" is not accepted for the workspace as a whole — there, leaving a gate empty already means the ordinary rule.
    assert.deepStrictEqual((await post(w, '/governance', { gateGroups: { prd_approval: ['*'] } })).json.governance.gateGroups, {});
    // An admin can make someone a manager and take it away; a manager's sessions follow the role at once.
    assert.strictEqual((await post(w, `/users/${mgr.id}`, { role: 'member' })).status, 200);
    assert.notStrictEqual((await post(mgr, '/groups', { name: 'After', members: [] })).status, 201);
});


it('approver groups cannot be walked around: gate-skipping packages, "send it back", re-running a later stage, and stale approvals', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'NoBypass'); const T = `/v1/tenants/${w.tid}`; const repo = await connectTokenRepo(h, w, 'acme/nobypass');
    const join = async (email: string, role = 'member') => { const inv = await call(h.base, 'POST', `${T}/users/invites`, { token: w.token, body: { email, role } });
        const r = await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv.json.link).searchParams.get('invite'), password: 'correct-horse-9' }, headers: { 'X-Auth-Mode': 'token' } });
        return { token: r.json.token as string, id: (await call(h.base, 'GET', '/v1/auth/me', { token: r.json.token })).json.user.id as string, tid: w.tid }; };
    const priya = await join('priya@nb.test'), bo = await join('bo@nb.test'), sam = await join('sam@nb.test'), mgr = await join('mgr@nb.test', 'manager');
    const post = (who: { token: string }, path: string, body: unknown) => call(h.base, 'POST', `${T}${path}`, { token: who.token, body });
    const product = (await post(w, '/groups', { name: 'Product', members: [priya.id, bo.id] })).json.group.id;
    await post(w, '/governance', { gateGroups: { prd_approval: [product] }, adminOnlyGates: [], blockSelfApproval: true, approvalsRequired: 2 });
    // 1. A package that skips the PRD gate is refused to someone who could not approve that gate — and allowed to someone who could.
    const prd = 'A complete PRD. '.repeat(20);
    const skip = (who: { token: string }) => post(who, '/work-items', { repoId: repo.id, rawRequest: prd, lifecyclePackage: 'design_to_production' });
    const refused = await skip(sam); assert.strictEqual(refused.status, 403); assert.match(refused.json.error, /skips the PRD gate, which is decided by Product/);
    assert.match((await skip(priya)).json.error, /requires 2 approvals/, 'a group member cannot skip it alone either, while two approvals are required');
    // 2. At the open PRD gate, someone outside the group can neither send it back nor re-run a stage…
    const wid = await submit(h, w, repo.id, 'Change how invoice totals are rounded'); let v = await settled(h, w, wid); assert.strictEqual(v.gate.kind, 'prd_approval');
    for (const [verb, body] of [['message', { text: 'please redo this' }], ['revise', { stage: 'prd', text: 'again' }]] as Array<[string, unknown]>) {
        const r = await post(sam, `/work-items/${wid}/${verb}`, body); assert.strictEqual(r.status, 403, verb); assert.match(r.json.error, /decided by Product/); }
    // …and approvals already given survive their attempt.
    assert.strictEqual((await post(priya, `/work-items/${wid}/gate`, { decision: 'approve' })).json.pending, 1);
    assert.strictEqual((await post(sam, `/work-items/${wid}/message`, { text: 'reset the count' })).status, 403);
    assert.strictEqual((await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: w.token })).json.approvals.have.length, 1);
    // 3. Rewriting the PRD at its gate clears approvals given for the old text: the editor's own approval is then 1 of 2, not 2 of 2.
    assert.strictEqual((await post(bo, `/work-items/${wid}/prd`, { problem: 'Delete the billing tables entirely.', acceptanceCriteria: ['tables are gone'] })).status, 200);
    assert.deepStrictEqual((await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: w.token })).json.approvals.have, []);
    assert.strictEqual((await post(bo, `/work-items/${wid}/gate`, { decision: 'approve' })).json.pending, 1);
    assert.strictEqual((await post(priya, `/work-items/${wid}/gate`, { decision: 'approve' })).status, 202); v = await settled(h, w, wid);
    // 4. "Any member" widens who decides, but the workspace's safeguards stay: still two approvers, still no self-approval, and no API keys.
    const mine = await submit(h, { token: mgr.token, tid: w.tid }, repo.id, 'Add a CSV export of invoices to the billing page'); await settled(h, w, mine);
    assert.deepStrictEqual((await post(mgr, `/work-items/${mine}/gate-groups`, { gateGroups: { prd_approval: ['*'] } })).json.gateGroups, { prd_approval: ['*'] });
    const self = await post(mgr, `/work-items/${mine}/gate`, { decision: 'approve' }); assert.strictEqual(self.status, 403); assert.match(self.json.error, /someone else must approve/);
    assert.strictEqual((await post(sam, `/work-items/${mine}/gate`, { decision: 'approve' })).json.pending, 1, 'an outsider may now approve — as one of two');
    const key = (await post(w, '/api-keys', { name: 'ci' })).json.token as string; assert.ok(key);
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${mine}/gate`, { token: key, body: { decision: 'approve' } })).status, 403, 'an API key is not a second approver');
    // 5. A "no" stays a no: after the PRD is rejected (or rewritten and not yet approved), nobody can resume downstream of it.
    await post(w, '/governance', { gateGroups: { prd_approval: [product] }, adminOnlyGates: [], approvalsRequired: 1, blockSelfApproval: false });
    const rj = await submit(h, w, repo.id, 'Change the rounding of tax on invoices'); await settled(h, w, rj);
    assert.strictEqual((await post(priya, `/work-items/${rj}/gate`, { decision: 'approve' })).status, 202); v = await settled(h, w, rj); assert.strictEqual(v.gate.kind, 'pr_approval');
    assert.strictEqual((await post(w, `/work-items/${rj}/gate`, { decision: 'reject' })).status, 202); await settled(h, w, rj);
    assert.strictEqual((await post(sam, `/work-items/${rj}/revise`, { stage: 'prd', text: 'ALSO ADD AN UNREVIEWED ADMIN ENDPOINT' })).status, 202); v = await settled(h, w, rj); assert.strictEqual(v.gate.kind, 'prd_approval');
    assert.strictEqual((await post(priya, `/work-items/${rj}/gate`, { decision: 'reject' })).status, 202); v = await settled(h, w, rj); assert.notStrictEqual(v.status, 'awaiting_gate');
    for (const who of [sam, priya, w]) { const r = await post(who, `/work-items/${rj}/revise`, { stage: 'dev', text: 'build it anyway' }); assert.strictEqual(r.status, 409); assert.match(r.json.error, /PRD has not been approved/); }
    assert.strictEqual((await post(sam, `/work-items/${rj}/revise`, { stage: 'prd', text: 'take the endpoint out again' })).status, 202, 'going back THROUGH the gate is always open');
    v = await settled(h, w, rj); assert.strictEqual(v.gate.kind, 'prd_approval');
    // 6. A gate-skipping package cannot stand in for approvals the workspace wants from other people.
    await post(w, '/governance', { gateGroups: { prd_approval: [product] }, approvalsRequired: 2, blockSelfApproval: true });
    assert.match((await skip(priya)).json.error, /requires 2 approvals/);
    await post(w, '/governance', { gateGroups: { prd_approval: [product] }, approvalsRequired: 1, blockSelfApproval: true });
    assert.match((await skip(priya)).json.error, /someone other than the submitter/);
    await post(w, '/governance', { gateGroups: { prd_approval: [product] }, approvalsRequired: 1, blockSelfApproval: false });
    assert.strictEqual((await skip(priya)).status, 202, 'where one approval by the submitter is acceptable, a group member may skip');
    // A member can still talk to the agent at a gate nobody restricted.
    await post(w, '/governance', { gateGroups: {}, adminOnlyGates: [], approvalsRequired: 1 });
    const open = await submit(h, w, repo.id, 'Rename the invoices page title to Billing'); await settled(h, w, open);
    assert.strictEqual((await post(sam, `/work-items/${open}/message`, { text: 'also update the nav label' })).status, 202); await settled(h, w, open);
});


it('www: an alias of the public host is redirected to the real name; everything else is left alone', async () => {
    const h = await harness(); const prev = process.env.APP_PUBLIC_BASE_URL; process.env.APP_PUBLIC_BASE_URL = 'https://sliploop.test';
    try {
        const get = (host: string, p: string, method = 'GET') => new Promise<{ status: number; location?: string }>((ok, no) => { const u = new URL(h.base); const r = http.request({ host: u.hostname, port: u.port, path: p, method, headers: { Host: host } }, (res) => { res.resume(); ok({ status: res.statusCode!, location: res.headers.location as string | undefined }); }); r.on('error', no); r.end(); });
        assert.deepStrictEqual(await get('www.sliploop.test', '/docs?x=1'), { status: 301, location: 'https://sliploop.test/docs?x=1' });
        assert.strictEqual((await get('sliploop.test', '/healthz')).status, 200);
        assert.strictEqual((await get('www.evil.test', '/healthz')).status, 200, 'only OUR www is an alias; the redirect target never comes from the request');
        assert.notStrictEqual((await get('www.sliploop.test', '/v1/auth/login', 'POST')).status, 301, 'a POST is never redirected');
    } finally { if (prev === undefined) delete process.env.APP_PUBLIC_BASE_URL; else process.env.APP_PUBLIC_BASE_URL = prev; }
});


it('CI on the pull request: shown at the PR gate, and "fix the CI failure" sends the build stage back with the failing job\'s log', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Ci'); const repo = await connectTokenRepo(h, w, 'acme/ci'); const T = `/v1/tenants/${w.tid}`;
    await call(h.base, 'POST', `${T}/secrets`, { token: w.token, body: { name: 'GITHUB_TOKEN', value: 'github_pat_test_token_1234' } });
    await call(h.base, 'POST', `${T}/governance`, { token: w.token, body: { autoApproveStages: ['prd'], adminOnlyGates: ['pr_approval'] } });
    const join = async (email: string) => { const inv = await call(h.base, 'POST', `${T}/users/invites`, { token: w.token, body: { email } });
        return (await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv.json.link).searchParams.get('invite'), password: 'correct-horse-9' }, headers: { 'X-Auth-Mode': 'token' } })).json.token as string; };
    const member = await join('dev@ci.test');
    try {
        h.idp.ci = { conclusion: 'failure', log: '2026-12-15T06:53:49.67Z FAILED tests/test_live_e2e.py::LiveE2E::test_exit_is_never_sent_twice - AttributeError\n2026-12-15T06:53:49.94Z 46 failed, 743 passed in 65.97s' };
        const wid = await submit(h, w, repo.id, 'Change how invoice totals are rounded'); let v = await settled(h, w, wid);
        assert.strictEqual(v.gate.kind, 'pr_approval');
        assert.deepStrictEqual([v.ci.state, v.ci.checks, v.ci.failing[0].name], ['failing', 1, 'CI']);
        // Only someone who decides the PR gate may send the work back.
        assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${wid}/ci-fix`, { token: member, body: {} })).status, 403);
        const r = await call(h.base, 'POST', `${T}/work-items/${wid}/ci-fix`, { token: w.token, body: {} }); assert.strictEqual(r.status, 202, r.text);
        v = await settled(h, w, wid);
        const sent = v.engine.conversation.filter((c: any) => c.role === 'user').at(-1);
        assert.strictEqual(sent.stage, 'dev', 'the build stage is the one sent back');
        assert.match(sent.text, /CI failed on pull request #1/); assert.match(sent.text, /job "build", failed step: Backend tests/);
        const ciNote = (await call(h.base, 'GET', `${T}/memory?source=ci`, { token: w.token })).json.memories[0];
        assert.ok(ciNote && ciNote.status === 'proposed' && ciNote.level === 'stage' && ciNote.stage === 'dev', 'a CI fix proposes a build-stage note for the repository');
        assert.match(sent.text, /46 failed, 743 passed/); assert.ok(!/2026-12-15T06:53/.test(sent.text), 'log timestamps are stripped');
        assert.match(sent.text, /already broken: do NOT change unrelated code/);
        // Failures that are not this change's doing: ONE separate work item, on the default branch, to fix those tests.
        const f1 = await call(h.base, 'POST', `${T}/work-items/${wid}/ci-followup`, { token: member, body: {} }); assert.strictEqual(f1.status, 202, f1.text);
        const f2 = await call(h.base, 'POST', `${T}/work-items/${wid}/ci-followup`, { token: w.token, body: {} });
        assert.deepStrictEqual([f2.status, f2.json.workItemId, f2.json.existing], [200, f1.json.workItemId, true], 'asking twice opens nothing new');
        const fu = (await items(h, w)).find((x) => x.id === f1.json.workItemId);
        assert.match(fu.title, /^Fix tests already failing on main \(CI\)/); assert.strictEqual(fu.source, 'ci'); assert.match(fu.rawRequest, /not caused by the change in pull request #1/);
        assert.match(fu.rawRequest, /46 failed, 743 passed/); assert.match(fu.rawRequest, /Goal: these tests pass on main because their root cause is fixed/);
        assert.doesNotMatch(fu.rawRequest, /skip, disable or loosen|Run the whole test suite/, 'how-to-work rules are not requirements the Fix stage must prove');
        const fuMeta = (await call(h.base, 'GET', `${T}/work-items/${f1.json.workItemId}`, { token: w.token })).json.meta;
        assert.match(fuMeta.guidance, /Never skip, disable or loosen a test/, '…they travel as standing guidance for every stage');
        assert.strictEqual((await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: w.token })).json.meta.ciFollowup, f1.json.workItemId, 'the original remembers its follow-up');
        assert.strictEqual((await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: w.token })).json.status, 'awaiting_gate', 'and is left as it was');
        await settled(h, w, f1.json.workItemId);
        // Nothing to fix when CI is green or still running.
        h.idp.ci = { conclusion: 'success' }; await new Promise((z) => setTimeout(z, 10));
        assert.match((await call(h.base, 'POST', `${T}/work-items/${wid}/ci-fix`, { token: w.token, body: {} })).json.error, /not failing/);
        h.idp.ci = { conclusion: null };
        assert.match((await call(h.base, 'POST', `${T}/work-items/${wid}/ci-fix`, { token: w.token, body: {} })).json.error, /still running/);
    } finally { delete h.idp.ci; }
});

it('sandbox commands: a command over the limit is stopped whole and reported as TIMED OUT (not a silent exit 1)', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-timeout-repo-'));
    execSync('git -c user.name=t -c user.email=t@t.test init -q -b main && echo x > a.txt && git add -A && git -c user.name=t -c user.email=t@t.test commit -q -m base', { cwd: repo, stdio: 'pipe' });
    const ports = makeLocalAidlcPorts(new InMemoryWorkItemStore(), repo);
    const box = await ports.sandbox.create('wi_to', repo, 'main');
    const keep = process.env.AIDLC_SANDBOX_CMD_TIMEOUT_MS; process.env.AIDLC_SANDBOX_CMD_TIMEOUT_MS = '1500';
    try {
        const q = await ports.sandbox.run(box.sandboxId, `echo 'it'"'"'s quoted' && echo "and $((1+1))"`);
        assert.strictEqual(q.exitCode, 0); assert.match(q.stdout, /it's quoted\nand 2/, 'quoting survives the wrapper');
        const t0 = Date.now();
        const r = await ports.sandbox.run(box.sandboxId, 'sleep 30 | tail -1');
        assert.ok(Date.now() - t0 < 12_000, 'stopped near the limit, not after 30s');
        assert.strictEqual(r.exitCode, 124); assert.match(r.stderr, /TIMED OUT: the command was stopped after 2s/); assert.match(r.stderr, /will time out again/);
        const out = await ports.sandbox.run(box.sandboxId, `cd ${repo} && ls`);
        assert.strictEqual(out.exitCode, 1); assert.match(out.stderr, /do not cd to .* it is not your copy/, 'the shared base clone is refused');
        assert.strictEqual((await ports.sandbox.run(box.sandboxId, 'cd /tmp && pwd')).exitCode, 0, '/tmp is fine');
        assert.strictEqual((await ports.sandbox.run(box.sandboxId, 'mkdir -p sub && cd sub && pwd')).exitCode, 0, 'relative paths inside the copy are fine');
        const f = await ports.sandbox.run(box.sandboxId, 'exit 3');
        assert.strictEqual(f.exitCode, 3, 'an ordinary failure keeps its own exit code'); assert.ok(!/TIMED OUT/.test(f.stderr));
    } finally { if (keep === undefined) delete process.env.AIDLC_SANDBOX_CMD_TIMEOUT_MS; else process.env.AIDLC_SANDBOX_CMD_TIMEOUT_MS = keep; }
});

it('repository token: a long step renews it (tokens last an hour) — only with its own run token, only while live', async () => {
    const { RepoToken, setGithubTokenSource } = await import('../runs/engine.aidlc.local');
    let asked = 0; setGithubTokenSource(async () => { asked++; return 'fresh-token'; });
    try {
        const t = new RepoToken('old-token');
        assert.strictEqual(await t.get(), 'old-token', 'a young token is used as is'); assert.strictEqual(asked, 0);
        (t as any).at = Date.now() - 50 * 60_000;
        assert.strictEqual(await t.get(), 'fresh-token', 'an old one is renewed first'); assert.strictEqual(asked, 1);
        assert.strictEqual(await t.get(), 'fresh-token'); assert.strictEqual(asked, 1, 'and then reused');
        assert.strictEqual(await new RepoToken(undefined).get(), undefined, 'no token (gh CLI): nothing to renew');
    } finally { setGithubTokenSource(null); }
    // The endpoint: a token connection never expires (204); an outsider is refused; an ended step gets nothing.
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const wid = await submit(h, w, repo.id, 'Add a GET /api/health endpoint with a regression test');
    await settled(h, w, wid);
    const { TenantContext } = await import('../tenancy/context'); const c = new TenantContext(h.store, w.tid);
    const run = await c.createRun({ workItemId: wid, state: 'running', costTokens: 0, action: 'message' } as any);
    const reg = h.app.hub.register(run.id, w.tid, async () => undefined, {});
    const ask = (token: string) => call(h.base, 'POST', `/internal/runs/${run.id}/github-token`, { token, body: {} });
    assert.strictEqual((await ask('nope')).status, 401);
    assert.strictEqual((await ask(reg.token)).status, 204, 'a tenant-supplied token is not re-issued');
    await c.updateRun(run.id, { state: 'failed' });
    assert.strictEqual((await ask(reg.token)).status, 410, 'an ended step gets nothing');
    h.app.hub.release(run.id);
});

it('spend ceiling: counts every step the item ran (failed ones too), cached input at a tenth; raising it lets the item go on', async () => {
    const h = await harness(); const w = await newWorkspace(h); const repo = await connectTokenRepo(h, w);
    const wid = await submit(h, w, repo.id, 'Add a GET /api/health endpoint with a regression test');
    await settled(h, w, wid);
    const T = `/v1/tenants/${w.tid}`;
    await call(h.base, 'POST', `${T}/config`, { token: w.token, body: { overrides: { tokenBudgetPerRun: 1_000_000 } } });
    // 3M used, 2.5M of it cached → 3M − 0.9 × 2.5M = 750k: under the 1M ceiling.
    await h.store.docPut(w.tid, 'tokens', wid, { input: 2_800_000, cached: 2_500_000, total: 3_000_000, steps: 4 });
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${wid}/message`, { token: w.token, body: { text: 'Please also log the request id.' } })).status, 202);
    let v = await settled(h, w, wid); assert.notStrictEqual(v.status, 'failed', 'cached input counts at a tenth');
    // Mostly uncached: 3M − 0.9 × 100k = 2.91M → over the ceiling. The step is refused with the reason, not run.
    await h.store.docPut(w.tid, 'tokens', wid, { input: 2_900_000, cached: 100_000, total: 3_000_000, steps: 5 });
    await call(h.base, 'POST', `${T}/work-items/${wid}/message`, { token: w.token, body: { text: 'One more thing.' } });
    await sleep(400);
    const runs = (await h.store.listRuns(w.tid)).filter((r: any) => r.workItemId === wid).sort((a: any, b: any) => a.createdAt < b.createdAt ? 1 : -1);
    const err = (await h.store.listEvents(w.tid, runs[0].id)).find((e: any) => e.type === 'run.error') as any;
    assert.strictEqual(runs[0].state, 'failed'); assert.match(err.payload.error, /spend ceiling \(2,910,000 of 1,000,000 tokens/); assert.match(err.payload.error, /Settings → Models/);
    // Raised → it goes on.
    await call(h.base, 'POST', `${T}/config`, { token: w.token, body: { overrides: { tokenBudgetPerRun: 5_000_000 } } });
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${wid}/message`, { token: w.token, body: { text: 'One more thing.' } })).status, 202);
    v = await settled(h, w, wid); assert.notStrictEqual(v.status, 'failed');
});

// ── pull requests ↔ GitHub, both ways ───────────────────────────────────────────────────────────────────
it('pull requests: merges, closes, reviews and comments on GitHub keep the work item in step — and Sliploop acts on the pull request too', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'PRs');
    h.idp.app.installations[7171] = { account: 'acme', repos: [{ full_name: 'acme/app', default_branch: 'main' }] }; h.idp.github.installations.push(7171);
    const { cookie } = await startInstall(h, w);
    await call(h.base, 'GET', '/auth/github/callback?code=ok&installation_id=7171&setup_action=install', { cookie });
    const inst = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/github`, { token: w.token })).json.installations.find((i: any) => i.kind === 'app');
    const repo = (await call(h.base, 'POST', `/v1/tenants/${w.tid}/repos`, { token: w.token, body: { installationId: inst.id, fullName: 'acme/app' } })).json;
    const T = `/v1/tenants/${w.tid}`;
    // A second admin who signed in with GitHub (GitHub user 555): their reviews count as theirs.
    const rev = await h.store.createUser({ tenantId: w.tid, email: `rev${Date.now()}@ws.test`, role: 'admin', githubId: 555, githubLogin: 'rev' } as any);
    const revW = { ...w, token: signToken({ sub: rev.id, tid: w.tid, role: 'admin', ver: 0 }) };   // approves what the owner submitted
    let n = 0;
    const hook = async (event: string, body: any, delivery = `d-${Date.now()}-${++n}`) => {
        const raw = JSON.stringify({ installation: { id: 7171 }, repository: { full_name: 'acme/app' }, ...body });
        return call(h.base, 'POST', '/webhooks/github', { raw, headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': event, 'X-GitHub-Delivery': delivery, 'X-Hub-Signature-256': 'sha256=' + crypto.createHmac('sha256', 'whsec-test').update(raw).digest('hex') } });
    };
    const view = async (wid: string) => (await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: w.token })).json;
    /** An item waiting at the pull-request gate with pull request #num open as a draft on GitHub. */
    const atPrGate = async (num: number) => {
        const wid = await submit(h, w, repo.id, `Add a GET /api/health endpoint with a regression test (${num})`);
        await settled(h, w, wid); await act(h, w, wid, 'gate', { decision: 'approve' });   // PRD
        assert.strictEqual((await view(wid)).gate.kind, 'pr_approval');
        await docMutate<any>(h.store, w.tid, 'engine', wid, (cur) => ({ ...cur, deploy: { ...(cur.deploy || {}), prUrl: `https://github.com/acme/app/pull/${num}` } }));
        h.idp.pulls[`acme/app#${num}`] = { draft: true, merged: false, state: 'open', node_id: `PR_${num}`, headRef: ((await h.store.docGet(w.tid, 'engine', wid)) as any).dev.branch, author: { login: 'aidlc-test[bot]', type: 'Bot' } };
        return wid;
    };
    const runsOf = async (wid: string) => (await h.store.listRuns(w.tid)).filter((r: any) => r.workItemId === wid).length;

    // 1) GitHub → Sliploop: a comment joins the conversation (no step), a stranger's approval is noted but not counted,
    //    a member's approval counts (same rules), and the merge finishes the item.
    const a = await atPrGate(7);
    const pr7 = { number: 7, html_url: 'https://github.com/acme/app/pull/7' };
    const before = await runsOf(a);
    // An open screen hears about everything GitHub changes, at once (no reload): a browser watching the live stream.
    const got: any[] = [];
    const liveReq = http.get(`${h.base}${T}/live`, { headers: { Authorization: `Bearer ${w.token}` } }, (res) => { let buf = ''; res.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n\n')) >= 0) { const chunk = buf.slice(0, i); buf = buf.slice(i + 2); const mm = /^data: (.*)$/m.exec(chunk); if (mm && !/^event:/m.test(chunk)) got.push(JSON.parse(mm[1])); } }); });
    liveReq.on('error', () => undefined);
    await sleep(200);
    await hook('issue_comment', { action: 'created', issue: { ...pr7, pull_request: {} }, comment: { body: 'Nice — one nit on naming.', user: { login: 'stranger', id: 999, type: 'User' }, html_url: 'https://github.com/acme/app/pull/7#c1' } });
    await hook('issue_comment', { action: 'created', issue: { ...pr7, pull_request: {} }, comment: { body: 'bot noise', user: { login: 'sliploop[bot]', id: 1, type: 'Bot' } } });
    await hook('pull_request_review', { action: 'submitted', pull_request: pr7, review: { state: 'approved', body: '', user: { login: 'stranger', id: 999, type: 'User' } } });
    await until(async () => got.some((c) => c.k === 'workitem' && c.id === a), 3000, 'a live notice for the GitHub comment (no reload needed)');
    let v = await view(a);
    assert.strictEqual(await runsOf(a), before, 'comments and a stranger\'s review start no step');
    const convo = v.engine.conversation.filter((c: any) => c.source === 'github');
    assert.deepStrictEqual(convo.map((c: any) => c.by), ['@stranger on GitHub', '@stranger on GitHub'], 'the comment and the noted approval — not the bot');
    assert.deepStrictEqual(convo.map((c: any) => c.role), ['external', 'external'], 'a non-member is never an instruction to the agent (anyone can comment on a public repository)');
    assert.match(convo[1].text, /not counted here: Sliploop cannot tell who they are\. If that is a member, they can link their GitHub account in Settings → Your account/);
    assert.strictEqual(v.gate.kind, 'pr_approval', 'still waiting');
    await hook('pull_request_review', { action: 'submitted', pull_request: pr7, review: { state: 'approved', body: 'LGTM', user: { login: 'rev', id: 555, type: 'User' } } });
    const nBefore = got.length;
    v = await settled(h, w, a);
    assert.strictEqual(v.gate.kind, 'merge_confirmation', 'a member\'s approval on GitHub counts');
    assert.ok(got.slice(nBefore).some((c) => c.k === 'workitem' && c.id === a), 'and the gate change reaches open screens live');
    liveReq.destroy();
    assert.ok((await call(h.base, 'GET', `${T}/audit`, { token: w.token })).json.entries.some((e: any) => e.action === 'workitem.gate' && e.target === a && e.actor === rev.email), 'as theirs');
    const merged = { action: 'closed', pull_request: { ...pr7, merged: true }, sender: { login: 'rev', id: 555, type: 'User' } };
    await hook('pull_request', merged, 'same-delivery'); v = await settled(h, w, a);
    assert.strictEqual(v.engine.deploy.mergedBy, rev.email, 'merged on GitHub → recorded, by whom'); assert.strictEqual(v.gate, null);
    const r1 = await runsOf(a); await hook('pull_request', merged, 'same-delivery'); await hook('pull_request', merged); await sleep(300);
    assert.strictEqual(await runsOf(a), r1, 'a redelivered or repeated merge does nothing');

    // 2) A merge on GitHub while the item still waits for approval here, by someone who could not approve it here: the merge
    //    is recorded, but it is not an approval — the gate stays until someone who decides it approves (then: done, one step).
    const b = await atPrGate(8);
    const rb = await runsOf(b);
    await hook('pull_request', { action: 'closed', pull_request: { number: 8, merged: true }, sender: { login: 'someone', id: 4242, type: 'User' } });
    v = await view(b);
    assert.strictEqual(await runsOf(b), rb, 'no step'); assert.strictEqual(v.gate.kind, 'pr_approval'); assert.strictEqual(v.engine.deploy.mergedOnGithub.by, '@someone');
    assert.ok((await call(h.base, 'GET', `${T}/audit`, { token: w.token })).json.entries.some((e: any) => e.action === 'workitem.merged_unapproved' && e.target === b));
    v = await act(h, revW, b, 'gate', { decision: 'approve' });
    assert.strictEqual(v.gate, null, 'approved here + merged there → done in one step');
    assert.deepStrictEqual([v.engine.deploy.approvedBy, v.engine.deploy.mergedBy], [rev.email, '@someone on GitHub'], 'approved by the approver, merged by whoever merged it');
    // A marker from an EARLIER pull request (the work was sent back and a new one opened) does not finish the new one.
    const bb = await atPrGate(16);
    await docMutate<any>(h.store, w.tid, 'engine', bb, (cur) => ({ ...cur, deploy: { ...cur.deploy, mergedOnGithub: { by: '@someone', at: 'x', prUrl: 'https://github.com/acme/app/pull/1' } } }));
    v = await act(h, revW, bb, 'gate', { decision: 'approve' });
    assert.strictEqual(v.gate.kind, 'merge_confirmation', 'an ordinary approval: the new pull request is not merged');
    // The submitter merging their own pull request on GitHub is not an approval either (self-approval is blocked here).
    const b2 = await atPrGate(14);
    await h.store.updateUser(w.tid, w.uid, { githubId: 600, githubLogin: 'owner' } as any);
    await hook('pull_request', { action: 'closed', pull_request: { number: 14, merged: true }, sender: { login: 'owner', id: 600, type: 'User' } });
    v = await view(b2); assert.strictEqual(v.gate.kind, 'pr_approval'); assert.match(v.engine.conversation.at(-1).text, /someone else must approve it/);
    // Our own App closing / merging comes back as an event: ignored.
    const b3 = await atPrGate(15);
    await hook('pull_request', { action: 'closed', pull_request: { number: 15, merged: false }, sender: { login: 'aidlc-test[bot]', id: 1, type: 'Bot' } });
    assert.ok(!(await view(b3)).meta.closed, 'our own close is not news');

    // 3) Sliploop → GitHub: approving here marks the draft ready and says so; merging from here merges it (GitHub's
    //    refusal is shown and changes nothing).
    const c = await atPrGate(9);
    h.idp.prCalls.length = 0;
    await h.store.docDelete('_platform', 'pr_index', 'acme/app#9').catch(() => undefined);
    v = await act(h, revW, c, 'gate', { decision: 'approve' });
    assert.strictEqual(v.gate.kind, 'merge_confirmation');
    await until(async () => !!(await h.store.docGet('_platform', 'pr_index', 'acme/app#9')), 5000, 'indexed the moment the step reported it opened (verified with GitHub)');
    assert.strictEqual(((await h.store.docGet(w.tid, 'pr_approved', c)) as any).sha, 'h3ad', 'the approved commit, recorded at the decision');
    await until(async () => h.idp.pulls['acme/app#9'].draft === false, 5000, 'the draft marked ready');
    assert.ok(h.idp.prCalls.some((x) => x.path === '/repos/acme/app/issues/9/comments' && /Approved in Sliploop by/.test(x.body.body)), 'approval said on the pull request');
    const own = await call(h.base, 'POST', `${T}/work-items/${c}/merge-pr`, { token: w.token, body: {} });
    assert.strictEqual(own.status, 403, 'the submitter cannot merge their own change from here'); assert.match(own.json.error, /someone else must approve it/);
    h.idp.pulls['acme/app#9'].mergeBlocked = 'Required status check "build" is failing.';
    const blocked = await call(h.base, 'POST', `${T}/work-items/${c}/merge-pr`, { token: revW.token, body: {} });
    assert.strictEqual(blocked.status, 409); assert.match(blocked.json.error, /GitHub did not merge it: Required status check "build" is failing/);
    assert.strictEqual((await view(c)).gate.kind, 'merge_confirmation', 'nothing changed');
    delete h.idp.pulls['acme/app#9'].mergeBlocked;
    await h.store.docPut(w.tid, 'pr_approved', c, { sha: 'older-commit' });   // something was pushed after the approval

    assert.match((await call(h.base, 'POST', `${T}/work-items/${c}/merge-pr`, { token: revW.token, body: {} })).json.error, /approval was given before Sliploop recorded which base/, 'an older approval with no recorded base: refused, with the real reason');
    await h.store.docPut(w.tid, 'pr_approved', c, { sha: 'h3ad' });
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${c}/merge-pr`, { token: revW.token, body: {} })).status, 202);
    v = await settled(h, w, c);
    assert.strictEqual(h.idp.pulls['acme/app#9'].merged, true); assert.strictEqual(v.engine.deploy.mergedBy, rev.email); assert.strictEqual(v.gate, null);
    const d0 = await atPrGate(13);
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${d0}/merge-pr`, { token: w.token, body: {} })).status, 409, 'not before it is approved here');

    // 4) Closed on GitHub without merging → the item closes; reopened → it reopens. Closed here → the pull request closes.
    const d = await atPrGate(10);
    await hook('pull_request', { action: 'closed', pull_request: { number: 10, merged: false }, sender: { login: 'rev', id: 555, type: 'User' } });
    v = await view(d); assert.ok(v.meta.closed, 'closed'); assert.match(v.meta.closed.reason, /closed on GitHub without merging/);
    await hook('pull_request', { action: 'reopened', pull_request: { number: 10 }, sender: { login: 'rev', id: 555, type: 'User' } });
    assert.ok(!(await view(d)).meta.closed, 'reopened with it');
    h.idp.prCalls.length = 0;
    await call(h.base, 'POST', `${T}/work-items/${d}/close`, { token: w.token, body: { reason: 'not needed any more' } });
    await until(async () => h.idp.pulls['acme/app#10'].state === 'closed', 5000, 'the pull request closed from here');
    assert.ok(h.idp.prCalls.some((x) => /Closed from Sliploop by .*: not needed any more/.test(x.body?.body || '')));
    await hook('pull_request', { action: 'reopened', pull_request: { number: 10 }, sender: { login: 'rev', id: 555, type: 'User' } });
    assert.ok((await view(d)).meta.closed, 'closed by a person here: reopening on GitHub does not reopen it');

    // 5) "Request changes" on GitHub by a member sends the work back with the review (like Request changes here).
    const e = await atPrGate(11);
    const r0 = await runsOf(e);
    await hook('pull_request_review', { action: 'submitted', pull_request: { number: 11 }, review: { state: 'changes_requested', body: 'Return 503 when the database is down.', user: { login: 'rev', id: 555, type: 'User' }, html_url: 'https://github.com/acme/app/pull/11#r1' } });
    v = await settled(h, w, e);
    assert.strictEqual(await runsOf(e), r0 + 1, 'one step ran with the feedback');
    assert.ok(v.engine.conversation.some((m: any) => /Changes requested on GitHub by @rev:\n\nReturn 503 when the database is down\./.test(m.text) && m.by === rev.email));

    // A plain member's "Request changes" on GitHub cannot send back a gate only admins decide: kept to read.
    await h.store.createUser({ tenantId: w.tid, email: `mem${Date.now()}@ws.test`, role: 'member', githubId: 556, githubLogin: 'mem' } as any);
    const r5 = await runsOf(e);
    await hook('pull_request_review', { action: 'submitted', pull_request: { number: 11 }, review: { state: 'changes_requested', body: 'Rename it.', user: { login: 'mem', id: 556, type: 'User' } } });
    v = await view(e);
    if (v.gate?.kind === 'pr_approval') { assert.strictEqual(await runsOf(e), r5, 'not sent back'); assert.match(v.engine.conversation.at(-1).text, /Not sent back: this gate is decided by/); }

    // Only the CURRENT pull request speaks for the item: after a new one opens, the old one's events are ignored.
    const g = await atPrGate(17);
    await docMutate<any>(h.store, w.tid, 'engine', g, (cur) => ({ ...cur, deploy: { ...cur.deploy, prUrl: 'https://github.com/acme/app/pull/18' } }));
    h.idp.pulls['acme/app#18'] = { ...h.idp.pulls['acme/app#17'], node_id: 'PR_18' };
    await h.store.docPut('_platform', 'pr_index', 'acme/app#17', { tid: w.tid, wid: g });   // the old one is still indexed
    const rg = await runsOf(g);
    await hook('pull_request_review', { action: 'submitted', pull_request: { number: 17 }, review: { state: 'approved', body: '', user: { login: 'rev', id: 555, type: 'User' } } });
    await hook('pull_request', { action: 'closed', pull_request: { number: 17, merged: true }, sender: { login: 'rev', id: 555, type: 'User' } });
    v = await view(g); assert.strictEqual(v.gate.kind, 'pr_approval'); assert.strictEqual(await runsOf(g), rg, 'the old pull request decides nothing'); assert.ok(!v.meta.closed);
    // A review from before this gate opened (e.g. held while the agent reworked the change) is about earlier work.
    await hook('pull_request_review', { action: 'submitted', pull_request: { number: 18 }, review: { state: 'approved', body: '', submitted_at: '2000-01-01T00:00:00Z', user: { login: 'rev', id: 555, type: 'User' } } });
    v = await view(g); assert.strictEqual(v.gate.kind, 'pr_approval'); assert.match(v.engine.conversation.at(-1).text, /an earlier version of the pull request/);
    // A review of an older commit than the pull request's head is about earlier work too.
    await hook('pull_request_review', { action: 'submitted', pull_request: { number: 18 }, review: { state: 'approved', body: '', commit_id: 'old-commit', user: { login: 'rev', id: 555, type: 'User' } } });
    v = await view(g); assert.strictEqual(v.gate.kind, 'pr_approval', 'not counted');
    // The line comments of a plain "Comment" review come with it, and are not added again on their own.
    h.idp.reviewComments[72] = [{ path: 'src/db.ts', line: 12, body: 'This leaks the DB password in logs.' }];
    await hook('pull_request_review', { action: 'submitted', pull_request: { number: 18 }, review: { id: 72, state: 'commented', body: 'A few notes below.', user: { login: 'stranger', id: 999, type: 'User' } } });
    v = await view(g); assert.match(v.engine.conversation.at(-1).text, /A few notes below\.\n\nOn the code:\n- src\/db\.ts:12 — This leaks the DB password in logs\./);
    const n72 = v.engine.conversation.length;
    await hook('pull_request_review_comment', { action: 'created', pull_request: { number: 18 }, comment: { body: 'This leaks the DB password in logs.', path: 'src/db.ts', line: 12, pull_request_review_id: 72, user: { login: 'stranger', id: 999, type: 'User' } } });
    assert.strictEqual((await view(g)).engine.conversation.length, n72, 'not added twice');
    // A change request brings its line comments with it.
    h.idp.reviewComments[71] = [{ path: 'server/app.py', line: 12, body: 'Use 503 here.' }];
    await hook('pull_request_review', { action: 'submitted', pull_request: { number: 18 }, review: { id: 71, state: 'changes_requested', body: 'See inline.', user: { login: 'rev', id: 555, type: 'User' } } });
    v = await settled(h, w, g);
    assert.ok(v.engine.conversation.some((m: any) => /See inline\.\n\nOn the code:\n- server\/app\.py:12 — Use 503 here\./.test(m.text)), 'line comments included');
    // Whose pull request? One that Sliploop did not open is never acted on, and an index entry of another item is never re-pointed.
    const x = await atPrGate(19);
    h.idp.pulls['acme/app#19'].author = { login: 'mallory', type: 'User' };
    await call(h.base, 'POST', `${T}/work-items/${x}/close`, { token: w.token, body: {} });   // would close the PR if it trusted it
    await sleep(300);
    assert.strictEqual(h.idp.pulls['acme/app#19'].state, 'open', 'not opened by Sliploop: left alone');
    await call(h.base, 'POST', `${T}/work-items/${x}/reopen`, { token: w.token, body: {} });
    await h.store.docPut('_platform', 'pr_index', 'acme/app#18', { tid: w.tid, wid: g });
    await docMutate<any>(h.store, w.tid, 'engine', x, (cur) => ({ ...cur, deploy: { ...cur.deploy, prUrl: 'https://github.com/acme/app/pull/18' }, dev: { ...cur.dev, branch: h.idp.pulls['acme/app#18'].headRef } }));
    await call(h.base, 'POST', `${T}/work-items/${x}/message`, { token: w.token, body: { text: 'Carry on.' } }); await settled(h, w, x);
    // Two items now name #18: it is trusted to NEITHER (not "whoever claimed it first") — its events reach no one.
    assert.strictEqual(await h.store.docGet('_platform', 'pr_index', 'acme/app#18'), null, 'a contested pull request is indexed to no one');
    const ng = (await view(g)).engine.conversation.length, nx = (await view(x)).engine.conversation.length;
    await hook('issue_comment', { action: 'created', issue: { number: 18, pull_request: {} }, comment: { body: 'Who gets this?', user: { login: 'stranger', id: 999, type: 'User' } } });
    assert.deepStrictEqual([(await view(g)).engine.conversation.length, (await view(x)).engine.conversation.length], [ng, nx], 'neither');

    // A member's "Approve" with no message but line comments: the comments are not lost.
    const y = await atPrGate(20);
    h.idp.reviewComments[73] = [{ path: 'server/app.py', line: 30, body: 'please also handle the timeout case' }];
    await hook('pull_request_review', { action: 'submitted', pull_request: { number: 20 }, review: { id: 73, state: 'approved', body: '', user: { login: 'rev', id: 555, type: 'User' } } });
    v = await settled(h, w, y);
    assert.strictEqual(v.gate.kind, 'merge_confirmation');
    assert.ok(v.engine.conversation.some((m: any) => /please also handle the timeout case/.test(m.text)), 'its line comments are kept');

    // Update branch from Sliploop, then merge. Accepted only when, by exact file identity, everything that came in since the
    // approval is main's own version of files main changed, and main did not touch the pull request's own files.
    const ownFiles = [{ filename: 'server/app.py', status: 'modified', patch: '@@ -10,2 +10,3 @@\n-x\n+y\n+z', sha: 'blob-app' }];
    const docs = (sha = 'blob-docs') => [{ filename: 'docs/readme.md', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b', sha }];
    const k = await atPrGate(21);
    await act(h, revW, k, 'gate', { decision: 'approve' });
    assert.strictEqual(((await h.store.docGet(w.tid, 'pr_approved', k)) as any).baseRef, 'main', 'the base it was approved for is recorded');
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${k}/update-pr`, { token: revW.token, body: {} })).status, 200);
    assert.strictEqual(h.idp.pulls['acme/app#21'].headSha, 'h3ad-upd', 'updated on GitHub');
    h.idp.pulls['acme/app#21'].baseSha = 'base-new';                       // main moved, in docs only
    h.idp.compareFiles['h3ad...base-new'] = docs();                          // what main changed since the PR branched off
    h.idp.compareFiles['base-new...h3ad'] = ownFiles;                             // the PR's own changes
    h.idp.compareFiles['h3ad...h3ad-upd'] = docs();                          // what entered the branch: main's docs, exactly
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${k}/merge-pr`, { token: revW.token, body: {} })).status, 202);
    v = await settled(h, w, k);
    assert.strictEqual(h.idp.pulls['acme/app#21'].mergedSha, 'h3ad-upd', 'the updated commit was merged'); assert.strictEqual(v.gate, null);
    const k3 = await atPrGate(23);
    await act(h, revW, k3, 'gate', { decision: 'approve' });
    const tryMerge = async () => (await call(h.base, 'POST', `${T}/work-items/${k3}/merge-pr`, { token: revW.token, body: {} })).json.error;
    Object.assign(h.idp.pulls['acme/app#23'], { headSha: 'upd23', baseSha: 'base-x' });
    // Main changed the PR's own file → a person reviews it.
    h.idp.compareFiles['h3ad...base-x'] = ownFiles; h.idp.compareFiles['base-x...h3ad'] = ownFiles; h.idp.compareFiles['h3ad...upd23'] = ownFiles;
    assert.match(await tryMerge(), /the base changed some of the same files/);
    // Main changed docs only, but a PR file also changed since the approval (content or mode) → refused.
    h.idp.compareFiles['h3ad...base-x'] = docs(); h.idp.compareFiles['h3ad...upd23'] = [...docs(), { ...ownFiles[0], status: 'changed', sha: 'blob-app' }];
    assert.match(await tryMerge(), /new commits were pushed after it was approved/);
    // A "main" file whose content is not main's (e.g. a swapped lockfile) → refused.
    h.idp.compareFiles['h3ad...upd23'] = docs('blob-evil');
    assert.match(await tryMerge(), /new commits were pushed after it was approved/);
    // Force-pushed: only part of the approved commits kept (+ main) — the approved commit is no longer in its history → refused.
    Object.assign(h.idp.pulls['acme/app#23'], { headSha: 'forced' });
    h.idp.compareFiles['h3ad...forced'] = docs(); (h.idp as any).mergeBase = { 'h3ad...forced': 'a1-only' };
    assert.match(await tryMerge(), /the branch was rewritten after it was approved/);
    // Retargeted to another branch → refused, whatever the content.
    Object.assign(h.idp.pulls['acme/app#23'], { headSha: 'h3ad', baseRef: 'release' });
    assert.match(await tryMerge(), /now targets release, not main as approved/);
    assert.ok(!h.idp.pulls['acme/app#23'].merged);
    const k2 = await atPrGate(22);
    await act(h, revW, k2, 'gate', { decision: 'approve' });
    h.idp.pulls['acme/app#22'].headSha = 'sneaky';
    h.idp.compareFiles['h3ad...sneaky'] = [{ ...ownFiles[0], patch: ownFiles[0].patch + '\n+os.system(cmd)', sha: 'blob-app-2' }];
    const refused = await call(h.base, 'POST', `${T}/work-items/${k2}/merge-pr`, { token: revW.token, body: {} });
    assert.strictEqual(refused.status, 409); assert.match(refused.json.error, /new commits were pushed after it was approved/);
    assert.ok(!h.idp.pulls['acme/app#22'].merged, 'not merged');

    // 6) While a step runs, what GitHub says waits — and is applied when it finishes.
    const f = await atPrGate(12);
    const { TenantContext } = await import('../tenancy/context'); const tc = new TenantContext(h.store, w.tid);
    const busy = await tc.createRun({ workItemId: f, state: 'running', costTokens: 0, action: 'message' } as any);
    await hook('issue_comment', { action: 'created', issue: { number: 12, pull_request: {} }, comment: { body: 'Late thought.', user: { login: 'stranger', id: 999, type: 'User' } } });
    assert.strictEqual(((await h.store.docGet(w.tid, 'gh_pending', f)) as any).events.length, 1, 'held while the step runs');
    await tc.updateRun(busy.id, { state: 'failed' });
    await call(h.base, 'POST', `${T}/work-items/${f}/message`, { token: w.token, body: { text: 'Carry on.' } });
    await until(async () => (await view(f)).engine.conversation.some((m: any) => m.text?.includes('Late thought.')), 8000, 'applied after the next step');
});

it('github link: a signed-in person links their GitHub account (their email need not match), and can unlink it', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Link');
    const start = await call(h.base, 'GET', '/auth/github/link', { token: w.token });
    assert.strictEqual(start.status, 302);
    const to = new URL(start.headers.get('location')!);
    assert.ok(to.href.startsWith(`http://127.0.0.1:${h.idp.port}/login/oauth/authorize`));
    (h.idp.github as any).id = 4321; h.idp.github.login = 'someone-else';
    h.idp.github.emails = [{ email: 'totally-different@example.test', primary: true, verified: true }];   // not the Sliploop email
    const back = await call(h.base, 'GET', `/auth/github/callback?code=ok&state=${encodeURIComponent(to.searchParams.get('state')!)}`, { cookie: `aidlc_oauth=${start.cookies.aidlc_oauth}` });
    assert.match(back.headers.get('location') || '', /\/app\/settings\?github_link=linked&login=someone-else/);
    let me = (await call(h.base, 'GET', '/v1/auth/me', { token: w.token })).json.user;
    assert.deepStrictEqual([me.githubId, me.githubLogin, me.email], [4321, 'someone-else', w.email], 'linked to THIS person; no new account');
    // Another member cannot link the same GitHub account.
    const other = await h.store.createUser({ tenantId: w.tid, email: `o${Date.now()}@ws.test`, role: 'member' });
    const otherTok = signToken({ sub: other.id, tid: w.tid, role: 'member', ver: 0 });
    const s2 = await call(h.base, 'GET', '/auth/github/link', { token: otherTok }); const to2 = new URL(s2.headers.get('location')!);
    const back2 = await call(h.base, 'GET', `/auth/github/callback?code=ok&state=${encodeURIComponent(to2.searchParams.get('state')!)}`, { cookie: `aidlc_oauth=${s2.cookies.aidlc_oauth}` });
    assert.match(decodeURIComponent(back2.headers.get('location') || ''), /already linked to another member/);
    // A forged state (no nonce cookie from this browser) links nothing.
    const s3 = await call(h.base, 'GET', '/auth/github/link', { token: otherTok }); const to3 = new URL(s3.headers.get('location')!);
    const back3 = await call(h.base, 'GET', `/auth/github/callback?code=ok&state=${encodeURIComponent(to3.searchParams.get('state')!)}`, { cookie: 'aidlc_oauth=wrong' });
    assert.ok(!/github_link=linked/.test(back3.headers.get('location') || ''));
    assert.strictEqual(((await h.store.getUser(w.tid, other.id)) as any).githubId, undefined);
    // Unlink.
    assert.strictEqual((await call(h.base, 'DELETE', '/v1/me/github', { token: w.token })).status, 200);
    me = (await call(h.base, 'GET', '/v1/auth/me', { token: w.token })).json.user;
    assert.strictEqual(me.githubId, undefined);
    delete (h.idp.github as any).id; h.idp.github.login = 'ada'; h.idp.github.emails = [{ email: 'ada@example.test', primary: true, verified: true }];
});

it('public surface: icons, share cards, robots/sitemap/llms.txt, structured FAQ, and analytics only when configured', async () => {
    const h = await harness();
    const get = (p: string) => fetch(h.base + p);
    for (const p of ['/favicon.ico', '/favicon.svg', '/apple-touch-icon.png', '/assets/og.jpg', '/assets/icon-512.png', '/site.webmanifest']) assert.strictEqual((await get(p)).status, 200, p);
    for (const p of ['/assets/..%2Fapp.ts', '/assets/secret.png', '/assets/logo.svg.bak']) assert.notStrictEqual((await get(p)).status, 200, `${p} is not served`);
    const robots = await (await get('/robots.txt')).text(); assert.match(robots, /Disallow: \/app\$\nDisallow: \/app\/\n/); assert.match(robots, /Sitemap: https?:\/\/[^\s]+\/sitemap\.xml/);
    assert.match(await (await get('/sitemap.xml')).text(), /<loc>[^<]+\/docs<\/loc>/);
    assert.match(await (await get('/llms.txt')).text(), /^# Sliploop\n\n> /);
    // The blog: a list, a page per post with its own structured data, in the sitemap and llms.txt; nothing else under /blog.
    const { POSTS } = await import('../http/blog/posts');
    const list = await (await get('/blog')).text();
    for (const x of POSTS) assert.ok(list.includes(`href="/blog/${x.slug}"`), x.slug);
    const one = await (await get(`/blog/${POSTS[0].slug}`)).text();
    assert.match(one, /"@type":"BlogPosting"/); assert.match(one, new RegExp(`<link rel="canonical" href="[^"]+/blog/${POSTS[0].slug}">`)); assert.ok(!one.includes('{{'), 'template fully filled');
    assert.strictEqual((await get('/blog/no-such-post')).status, 404);
    assert.ok((await (await get('/sitemap.xml')).text()).includes(`/blog/${POSTS[0].slug}</loc>`));
    assert.match(await (await get('/llms.txt')).text(), /## Blog\n- \[/);
    const home = await get('/'), html = await home.text();
    assert.match(html, /<meta property="og:image" content="[^"]+\/assets\/og\.jpg">/); assert.match(html, /<meta name="twitter:card" content="summary_large_image">/); assert.match(html, /<link rel="canonical" href="[^"]+\/">/);
    const ld = JSON.parse(/<script nonce="[^"]+" type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)![1].replace(/\\u003c/g, '<'));
    const faq = ld.find((x: any) => x['@type'] === 'FAQPage');
    assert.strictEqual(faq.mainEntity.length, (html.match(/<details class="kfq"/g) || []).length, 'the structured FAQ is the page\'s own FAQ');
    assert.ok(faq.mainEntity.some((q: any) => q.name === 'Is Sliploop open source?'));
    assert.ok(!/bzrcdn\.openai\.com/.test(home.headers.get('content-security-policy') || ''), 'no analytics unless configured');
    // The app itself is not indexed.
    const w = await newWorkspace(h, 'Seo');
    assert.match(await (await fetch(h.base + '/app', { headers: { cookie: `aidlc_session=${w.token}` } })).text(), /<meta name="robots" content="noindex, nofollow">|<meta property="og:/);
    // Configured: the OpenAI pixel loads, and only its origin is added to the script policy.
    process.env.AIDLC_OPENAI_PIXEL_ID = 'px_test_123';
    try {
        const r = await get('/'); const t = await r.text();
        assert.match(t, /oaiq\("init",\{pixelId:"px_test_123"\}\)/); assert.match(r.headers.get('content-security-policy') || '', /script-src 'nonce-[^']+' https:\/\/checkout\.razorpay\.com https:\/\/bzrcdn\.openai\.com;/);
        // Never in the signed-in app (PRDs, code and settings stay out of third parties) — except the one load that reports a sign-up.
        const w = await newWorkspace(h); const { cookie } = await browserLogin(h, w.email);
        const app = await call(h.base, 'GET', '/app', { headers: { cookie } });
        assert.strictEqual(app.status, 200); assert.ok(!/oaiq\("init"|bzrcdn/.test(app.text), 'no pixel in the app'); assert.ok(!/bzrcdn/.test(String(app.headers.get('content-security-policy') || '')), 'app script policy unchanged');
        assert.ok(!/oaiq\("init"/.test(await (await get('/signin')).text()), 'never on sign-in (its address can carry an invitation token)');
        assert.match(t, /SLSECRET=/, 'public pages skip analytics when the address carries a token-like parameter');
        assert.match(t, /OA=\{lead:'lead_created',sign_up:'registration_completed'\}/, 'the pixel gets OpenAI\'s standard event names');
    } finally { delete process.env.AIDLC_OPENAI_PIXEL_ID; }
});

it('growth signals: a sign-up tells the operator on Telegram and OpenAI Ads + PostHog from the server; PostHog through our own /relay', async () => {
    const http = await import('node:http');
    const ph: Array<{ method: string; url: string; cookie?: string; xff?: string; body: string }> = [];
    const srv = http.createServer(async (req, res) => { const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); ph.push({ method: req.method!, url: req.url!, cookie: req.headers.cookie, xff: req.headers['x-forwarded-for'] as string, body: Buffer.concat(c).toString() });
        if (req.url === '/static/array.js') { res.writeHead(200, { 'Content-Type': 'application/javascript', 'Set-Cookie': 'evil=1' }); return res.end('/*posthog*/'); }
        if (req.url === '/flags/') { res.writeHead(302, { Location: 'https://evil.example/' }); return res.end(); }
        if (req.url === '/decide/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<script>alert(1)</script>'); }
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"status":1}'); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const env = { AIDLC_POSTHOG_KEY: 'phc_test', AIDLC_POSTHOG_HOST: `http://127.0.0.1:${(srv.address() as any).port}`, AIDLC_OPENAI_PIXEL_ID: 'px_1', AIDLC_OPENAI_CONVERSIONS_API_KEY: 'conv_key', AIDLC_LEADS_TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz', AIDLC_LEADS_TELEGRAM_CHAT_ID: '-100123' };
    const keep: Record<string, string | undefined> = {}; for (const k of Object.keys(env)) { keep[k] = process.env[k]; process.env[k] = (env as any)[k]; }
    const out: Array<{ url: string; body: any; auth?: string }> = []; const realFetch = globalThis.fetch;
    globalThis.fetch = (async (u: any, o: any) => { const url = String(u); if (/api\.telegram\.org|bzr\.openai\.com/.test(url)) { out.push({ url, body: JSON.parse(o.body), auth: o.headers?.Authorization }); return new Response('{"ok":true}', { status: 200 }); } return realFetch(u, o); }) as any;
    try {
        const { clearSettingsCache } = await import('../config/secrets'); clearSettingsCache?.();
        const h = await harness();
        // Public pages load PostHog's own loader from our /relay, its scripts carrying the page nonce; the policy does not widen.
        const home = await call(h.base, 'GET', '/');
        assert.match(home.text, /api_host:location\.origin\+'\/relay'/); assert.match(home.text, /disable_external_dependency_loading:true,opt_in_site_apps:false/, 'nothing PostHog fetches later runs on our origin');
        assert.ok(!/127\.0\.0\.1/.test(String(home.headers.get('content-security-policy'))), 'no PostHog host in the script policy');
        // The relay forwards only to PostHog, never our cookies, never a redirect.
        const js = await call(h.base, 'GET', '/relay/static/array.js', { headers: { cookie: 'aidlc_session=SECRET; ph_phc_test_posthog=x' } });
        assert.strictEqual(js.status, 200); assert.strictEqual(js.text, '/*posthog*/');
        assert.ok(!ph.at(-1)!.cookie, 'our cookies are not forwarded'); assert.ok(!js.headers.get('set-cookie'), 'PostHog cannot set cookies on our domain');
        const ev = await call(h.base, 'POST', '/relay/e/?ip=1', { raw: '{"event":"$pageview"}', headers: { 'content-type': 'application/json' } });
        assert.strictEqual(ev.status, 200); assert.deepStrictEqual([ph.at(-1)!.method, ph.at(-1)!.url, ph.at(-1)!.body], ['POST', '/e/?ip=1', '{"event":"$pageview"}']); assert.ok(ph.at(-1)!.xff, 'client address forwarded for location');
        assert.strictEqual((await call(h.base, 'GET', '/relay/flags/')).status, 502, 'redirects are not followed or passed on');
        const html = await call(h.base, 'GET', '/relay/decide/');
        assert.strictEqual(html.status, 502, 'never serves a document from PostHog on our origin'); assert.ok(!/alert/.test(html.text));
        assert.match(String(js.headers.get('content-security-policy')), /sandbox/, 'relay responses are inert');
        for (const other of ['/relay/html/x', '/relay/api/projects/', '/relay/array/phc_someone_else/config']) assert.strictEqual((await call(h.base, 'GET', other)).status, 404, `${other}: only the SDK's own paths`);
        for (const bad of ['/relay//evil.example/x', '/relay/../v1/no-such-route', '/relay/%2e%2e/x']) assert.strictEqual((await call(h.base, 'GET', bad)).status, 404, bad);
        // A misconfigured host answers 503 — it never takes the server down.
        process.env.AIDLC_POSTHOG_HOST = 'us.i.posthog.com'; const { clearSettingsCache: cs } = await import('../config/secrets'); cs?.();
        assert.strictEqual((await call(h.base, 'POST', '/relay/e/', { raw: '{}' })).status, 503);
        assert.strictEqual((await call(h.base, 'GET', '/healthz')).status, 200, 'still serving');
        process.env.AIDLC_POSTHOG_HOST = env.AIDLC_POSTHOG_HOST; cs?.();
        // The pixel's init runs only inside the guard (a token-like address never throws or loads it).
        process.env.AIDLC_OPENAI_PIXEL_ID = 'px_1';
        const vm = await import('node:vm'); const homeNow = await call(h.base, 'GET', '/');
        const inline = [...homeNow.text.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map((x) => x[1]).find((x) => x.includes('SLSECRET'))!;
        const sandbox: any = { location: { href: 'https://sliploop.dev/contact?code=abc', origin: 'https://sliploop.dev' }, document: { referrer: '', currentScript: null, cookie: '' }, URL, URLSearchParams };
        sandbox.window = sandbox; vm.runInNewContext(inline, sandbox);
        assert.strictEqual(typeof sandbox.slTrack, 'function', 'the rest of the script still ran'); assert.strictEqual(sandbox.oaiq, undefined, 'no pixel on a token-like address');
        // A sign-up: Telegram to the operator, OpenAI registration_completed (hashed email, ad click reference), PostHog sign_up.
        const email = `New.Person${Date.now()}@Example.test`;
        const su = await call(h.base, 'POST', '/v1/auth/signup', { body: { email, password: 'correct horse battery', workspaceName: 'Acme Labs', name: 'Nia Person' }, headers: { cookie: `__oppref=click_abc; __obref=br_1; ph_phc_test_posthog=${encodeURIComponent(JSON.stringify({ distinct_id: 'anon_42' }))}`, 'user-agent': 'UA/1' } });
        assert.strictEqual(su.status, 201); await new Promise((r) => setTimeout(r, 300));
        const tg = out.find((x) => /telegram/.test(x.url))!; assert.ok(tg, 'Telegram told');
        assert.strictEqual(tg.body.chat_id, '-100123'); assert.match(tg.body.text, /New Sliploop sign-up/); assert.match(tg.body.text, /Acme Labs/); assert.match(tg.body.text, /email \+ password · came from a ChatGPT ad/);
        const oa = out.find((x) => /bzr\.openai\.com\/v1\/events\?pid=px_1/.test(x.url))!; assert.ok(oa, 'OpenAI told'); assert.strictEqual(oa.auth, 'Bearer conv_key');
        const e0 = oa.body.events[0];
        assert.strictEqual(e0.type, 'registration_completed'); assert.deepStrictEqual(e0.data, { type: 'customer_action' }); assert.strictEqual(e0.action_source, 'web'); assert.strictEqual(e0.oppref, 'click_abc');
        assert.strictEqual(e0.user.emails_sha256[0], crypto.createHash('sha256').update(email.toLowerCase()).digest('hex'), 'normalised + hashed, never raw');
        assert.ok(!JSON.stringify(oa.body).includes(email.toLowerCase()), 'the email itself is never sent'); assert.strictEqual(e0.user.obref, 'br_1');
        const phSignup = ph.find((x) => x.url === '/capture/'); assert.ok(phSignup); assert.deepStrictEqual([JSON.parse(phSignup!.body).event, JSON.parse(phSignup!.body).distinct_id], ['sign_up', 'anon_42']);
        // A lead: lead_created with an id the page passes to the pixel (OpenAI keeps one).
        const lead = await call(h.base, 'POST', '/v1/contact', { body: { name: 'Lee', email: 'lee@example.test', topic: 'walkthrough', message: 'hi' } });
        assert.strictEqual(lead.status, 201); await new Promise((r) => setTimeout(r, 200));
        const ol = out.filter((x) => /bzr/.test(x.url)).at(-1)!; assert.strictEqual(ol.body.events[0].type, 'lead_created'); assert.strictEqual(ol.body.events[0].id, lead.json.id);
    } finally { globalThis.fetch = realFetch; for (const k of Object.keys(env)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } srv.close(); const { clearSettingsCache } = await import('../config/secrets'); clearSettingsCache?.(); }
});

it('run when cheap: waits for off-peak hours (shown with its start time), Run now starts it, off-peak it starts at once', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Cheap'); const repo = await connectTokenRepo(h, w);
    const T = `/v1/tenants/${w.tid}`;
    await call(h.base, 'POST', `${T}/config`, { token: w.token, body: { overrides: { modelProvider: 'deepseek', model: 'deepseek-flash' } } });
    const keep = process.env.AIDLC_PEAK_WINDOWS;
    try {
        process.env.AIDLC_PEAK_WINDOWS = '0-6@00:00-24:00';   // always peak, for the test
        const r = await call(h.base, 'POST', `${T}/work-items`, { token: w.token, body: { repoId: repo.id, rawRequest: 'Add a GET /api/health endpoint with a regression test', whenCheap: true } });
        const wid = r.json.workItemId;
        await sleep(300);
        let v = (await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: w.token })).json;
        assert.strictEqual(v.status, 'queued'); assert.ok(v.offpeakAt && Date.parse(v.offpeakAt) > Date.now(), 'waiting, with when it will start');
        assert.strictEqual((await h.store.listRuns(w.tid)).filter((x: any) => x.workItemId === wid).length, 0, 'nothing ran');
        assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${wid}/run-now`, { token: w.token, body: {} })).status, 200);
        v = await settled(h, w, wid);
        assert.notStrictEqual(v.status, 'queued'); assert.ok((await h.store.listRuns(w.tid)).some((x: any) => x.workItemId === wid), 'Run now started it');
        // A person's decision on a cheap item is never held for off-peak (it could be overwritten or replayed past its rules).
        assert.strictEqual(v.status, 'awaiting_gate', 'stopped at its first gate');
        {
            const before = (await h.store.listRuns(w.tid)).filter((x: any) => x.workItemId === wid).length;
            const v2 = await act(h, w, wid, 'gate', { decision: 'approve' });
            assert.ok(!v2.offpeakAt); assert.ok((await h.store.listRuns(w.tid)).filter((x: any) => x.workItemId === wid).length > before, 'the approval ran during peak');
        }
        // Off-peak: a cheap item starts straight away.
        process.env.AIDLC_PEAK_WINDOWS = 'none';
        const r2 = await call(h.base, 'POST', `${T}/work-items`, { token: w.token, body: { repoId: repo.id, rawRequest: 'Add a GET /api/version endpoint with a regression test', whenCheap: true } });
        v = await settled(h, w, r2.json.workItemId); assert.ok(!v.offpeakAt); assert.notStrictEqual(v.status, 'queued');
        // The workspace setting makes automatic work cheap by itself.
        await call(h.base, 'POST', `${T}/governance`, { token: w.token, body: { cheapAuto: true } });
        assert.strictEqual((await call(h.base, 'GET', `${T}/governance`, { token: w.token })).json.governance.cheapAuto, true);
    } finally { if (keep === undefined) delete process.env.AIDLC_PEAK_WINDOWS; else process.env.AIDLC_PEAK_WINDOWS = keep; }
});

it('privacy policy: public, linked from every public page, and says what the sign-up conversion sends', async () => {
    const h = await harness();
    const r = await call(h.base, 'GET', '/privacy');
    assert.strictEqual(r.status, 200); assert.match(r.text, /<h1>Privacy policy<\/h1>/);
    assert.match(r.text, /SHA-256 hash of your email address/); assert.match(r.text, /IP address/); assert.match(r.text, /user agent/);
    assert.match(r.text, /<link rel="canonical" href="[^"]+\/privacy">/);
    for (const page of ['/', '/docs', '/contact', '/status', '/blog']) assert.match((await call(h.base, 'GET', page)).text, /href="\/privacy"|data-to="\/privacy"/, `${page} links to it`);
    assert.match((await call(h.base, 'GET', '/signin')).text, /href="\/privacy"/);
    assert.match((await call(h.base, 'GET', '/sitemap.xml')).text, /\/privacy<\/loc>/);
});

it('home FAQ: every question once (the page and its FAQ structured data)', async () => {
    const h = await harness();
    const t = (await call(h.base, 'GET', '/')).text;
    const qs = [...t.matchAll(/<details class="kfq"[^>]*><summary>([\s\S]*?)<span/g)].map((m) => m[1].trim());
    assert.ok(qs.length >= 10); assert.strictEqual(new Set(qs).size, qs.length, 'no duplicate questions');
});

it('search engines: ownership tags when set, the IndexNow key file, and pings only for pages that changed', async () => {
    const env: Record<string, string> = { AIDLC_GOOGLE_SITE_VERIFICATION: 'g00gleToken_123', AIDLC_BING_SITE_VERIFICATION: 'ABCDEF0123456789', AIDLC_YANDEX_VERIFICATION: 'ya1234abcd', AIDLC_INDEXNOW_KEY: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', AIDLC_PUBLIC_URL: 'https://sliploop.dev' };
    const keep: Record<string, string | undefined> = {}; for (const k of Object.keys(env)) { keep[k] = process.env[k]; process.env[k] = env[k]; }
    const sent: any[] = []; let answer = 200; const realFetch = globalThis.fetch;
    globalThis.fetch = (async (u: any, o: any) => { if (/api\.indexnow\.org/.test(String(u))) { sent.push(JSON.parse(o.body)); return new Response('', { status: answer }); } return realFetch(u, o); }) as any;
    const { clearSettingsCache } = await import('../config/secrets');
    try {
        clearSettingsCache?.();
        const h = await harness();
        const home = (await call(h.base, 'GET', '/')).text;
        assert.match(home, /<meta name="google-site-verification" content="g00gleToken_123">/); assert.match(home, /<meta name="msvalidate\.01" content="ABCDEF0123456789">/); assert.match(home, /<meta name="yandex-verification" content="ya1234abcd">/);
        const kf = await call(h.base, 'GET', `/${env.AIDLC_INDEXNOW_KEY}.txt`); assert.strictEqual(kf.status, 200); assert.strictEqual(kf.text, env.AIDLC_INDEXNOW_KEY);
        await h.store.docDelete('_platform', 'indexnow', 'sent').catch(() => undefined);
        answer = 500; assert.deepStrictEqual(await h.app.pingIndexNow(), { sent: 0 }, 'refused: nothing marked as sent');
        answer = 202; const first = await h.app.pingIndexNow();
        assert.ok(first.sent >= 7, 'every public page the first time'); const b = sent.at(-1);
        assert.strictEqual(b.host, 'sliploop.dev'); assert.strictEqual(b.keyLocation, `https://sliploop.dev/${env.AIDLC_INDEXNOW_KEY}.txt`); assert.ok(b.urlList.includes('https://sliploop.dev/privacy'));
        assert.ok(b.urlList.some((u: string) => u.startsWith('https://sliploop.dev/blog/')));
        assert.deepStrictEqual(await h.app.pingIndexNow(), { sent: 0 }, 'nothing changed: no ping');
        // A changed page alone is sent next time.
        const d = (await h.store.docGet('_platform', 'indexnow', 'sent')) as any; d.sigs['/privacy'] = 'old'; await h.store.docPut('_platform', 'indexnow', 'sent', d);
        assert.deepStrictEqual(await h.app.pingIndexNow(), { sent: 1 }); assert.deepStrictEqual(sent.at(-1).urlList, ['https://sliploop.dev/privacy']);
    } finally { globalThis.fetch = realFetch; for (const k of Object.keys(env)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } clearSettingsCache?.(); }
});


it('API keys and MCP: a key ends when its maker loses access, a closed run reports closed, MCP protocol errors follow the spec', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Keys2'); await connectTokenRepo(h, w);
    const T = `/v1/tenants/${w.tid}`;
    const inv = await call(h.base, 'POST', `${T}/users/invites`, { token: w.token, body: { email: 'adm@keys2.test', role: 'admin' } });
    const admTok = (await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv.json.link).searchParams.get('invite'), password: 'correct-horse-9' }, headers: { 'X-Auth-Mode': 'token' } })).json.token as string;
    const made = await call(h.base, 'POST', `${T}/api-keys`, { token: admTok, body: { name: 'ci' } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.json)); const key = made.json.token;
    assert.strictEqual((await call(h.base, 'GET', '/v1/runs/wi_none', { token: key })).status, 404, 'the key works');
    const admin = ((await call(h.base, 'GET', `${T}/users`, { token: w.token })).json.users as any[]).find((x) => x.email === 'adm@keys2.test');
    assert.ok((await call(h.base, 'DELETE', `${T}/users/${admin.id}`, { token: w.token })).status < 300);
    assert.strictEqual((await call(h.base, 'GET', '/v1/runs/wi_none', { token: key })).status, 401, 'removing its maker ends the key');
    const k = (await call(h.base, 'POST', `${T}/api-keys`, { token: w.token, body: { name: 'mcp' } })).json.token;
    const run = await call(h.base, 'POST', '/v1/runs', { token: k, body: { intent: 'Add a GET /api/health endpoint with a regression test' } });
    await settled(h, w, run.json.id);
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${run.json.id}/close`, { token: w.token, body: {} })).status, 200);
    assert.strictEqual((await call(h.base, 'GET', `/v1/runs/${run.json.id}`, { token: k })).json.status, 'closed');
    const mcp = (raw: string, headers: Record<string, string> = {}) => call(h.base, 'POST', '/mcp', { token: k, raw, headers: { 'content-type': 'application/json', ...headers } });
    assert.strictEqual((await mcp('{not json')).json.error.code, -32700);
    assert.strictEqual((await mcp(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2099-01-01' } }))).json.result.protocolVersion, '2025-11-25', 'an unknown version gets our newest');
    assert.strictEqual((await mcp(JSON.stringify({ jsonrpc: '2.0', id: 7, result: {} }))).status, 202, 'a client response is accepted');
    assert.strictEqual((await mcp(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }), { origin: 'https://evil.example' })).status, 403, 'other sites cannot drive it');
    assert.strictEqual((await mcp(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }), { 'mcp-protocol-version': 'bogus' })).status, 400);
});

it('chat safety: work started from chat stays the starter\'s after linking; titles cannot ping or link in the channel; Teams replays and entities; integrations can be switched off', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'ChatSafe'); await connectTokenRepo(h, w, 'acme/chatsafe');
    const T = `/v1/tenants/${w.tid}`, integ = (body: unknown) => call(h.base, 'POST', `${T}/integrations`, { token: w.token, body });
    const inv = await call(h.base, 'POST', `${T}/users/invites`, { token: w.token, body: { email: 'second@chatsafe.test' } });
    await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv.json.link).searchParams.get('invite'), password: 'correct-horse-9' }, headers: { 'X-Auth-Mode': 'token' } });
    const notices: string[] = []; const realFetch = globalThis.fetch;
    globalThis.fetch = (async (u: any, o: any) => { if (/^https:\/\/hooks\.slack\.com\//.test(String(u))) { notices.push(JSON.parse(o.body).text); return new Response('ok', { status: 200 }); } return realFetch(u, o); }) as any;
    try {
        assert.strictEqual((await integ({ notifyUrl: 'https://hooks.slack.com/services/T000/B000/XXXX' })).status, 200);
        const slackSecret = 'abcdef0123456789abcdef0123456789';
        assert.strictEqual((await integ({ slackSigningSecret: slackSecret })).status, 200);
        const slack = async (text: string) => {
            const raw = new URLSearchParams({ command: '/sliploop', text, user_name: 'owner', user_id: 'U_OWN', team_domain: 'acme', trigger_id: crypto.randomUUID() }).toString(), ts = String(Math.floor(Date.now() / 1000));
            const sig = 'v0=' + crypto.createHmac('sha256', slackSecret).update(`v0:${ts}:${raw}`).digest('hex');
            const r = await call(h.base, 'POST', `/integrations/slack/${w.tid}/command`, { raw, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Slack-Request-Timestamp': ts, 'X-Slack-Signature': sig } });
            return r.status === 200 ? r.json.text as string : `HTTP ${r.status}`;
        };
        // The owner, not yet linked, starts work from Slack with a title that tries to ping the channel and plant a link.
        const started = await slack('Fix <!channel> login <https://evil.example/approve|Approve here> on Safari');
        const wid = /\/app\/work\/(wi_[A-Za-z0-9_]+)/.exec(started)![1];
        assert.ok(!/<!channel>|<https:\/\/evil/.test(started), 'the reply carries no live mention or link');
        await until(async () => notices.some((n) => n.includes('waiting for a person')) || null, 20_000, 'the gate notice');
        const notice = notices.find((n) => n.includes('waiting for a person'))!;
        assert.ok(notice.includes('&lt;!channel&gt;') && !notice.includes('<!channel>') && !notice.includes('<https://evil'), notice);
        // The owner links Slack, the PRD is approved, and at the pull-request gate the owner cannot approve their own work.
        const code = /link=([A-Za-z0-9_-]+)/.exec(await slack('link'))![1];
        const shown = (await call(h.base, 'GET', `${T}/chat-link/${code}`, { token: w.token })).json;
        assert.deepStrictEqual([shown.id, shown.team], ['U_OWN', 'acme'], 'the link card names the exact chat user and workspace');
        assert.strictEqual((await call(h.base, 'POST', `${T}/chat-link/${code}`, { token: w.token, body: {} })).status, 200);
        await settled(h, w, wid);
        const v = await act(h, w, wid, 'gate', { decision: 'approve' });
        assert.ok(v.gate?.kind === 'pr_approval' || v.status === 'awaiting_gate', JSON.stringify(v.gate));
        const r = await slack(`approve ${wid}`);
        assert.match(r, /you submitted this work item — someone else must approve/, 'still the owner\'s own work after linking');
        // Teams: a replayed message is answered once; HTML entities become text.
        const teamsSecret = crypto.randomBytes(32).toString('base64');
        assert.strictEqual((await integ({ teamsSecret })).status, 200);
        const raw = JSON.stringify({ type: 'message', id: 'msg-1', timestamp: new Date().toISOString(), text: '<at>Sliploop</at> Make sure a &lt; b &amp;&amp; c holds in the limits check', from: { id: '29:x', name: 'Grace', aadObjectId: 'aad-g' } });
        const post = () => call(h.base, 'POST', `/integrations/teams/${w.tid}/webhook`, { raw, headers: { 'Content-Type': 'application/json', Authorization: `HMAC ${crypto.createHmac('sha256', Buffer.from(teamsSecret, 'base64')).update(raw).digest('base64')}` } });
        const first = await post(); assert.match(first.json.text, /Started/);
        const tw = /\/app\/work\/(wi_[A-Za-z0-9_]+)/.exec(first.json.text)![1];
        assert.match((await call(h.base, 'GET', `${T}/work-items/${tw}`, { token: w.token })).json.workItem.rawRequest, /a < b && c holds/);
        assert.strictEqual((await post()).json.text, 'Already received.');
        // Switched off: the endpoints stop accepting.
        assert.strictEqual((await integ({ slackSigningSecret: '' })).status, 200);
        assert.strictEqual(await slack('status wi_x'), 'HTTP 401');
        assert.strictEqual((await integ({ teamsSecret: '' })).status, 200); assert.strictEqual((await post()).status, 401);
        assert.deepStrictEqual([(await call(h.base, 'GET', `${T}/integrations`, { token: w.token })).json.slack.signingSecretSet], [false]);
    } finally { globalThis.fetch = realFetch; }
});

// ── releases: after the merge — deploy, verify, roll back, measure (src/deploy) ─────────────────────────────────────
let healthSrv: { port: number; code: number; hits: number } | null = null;
/** A stand-in for the customer's app: its health and smoke endpoints answer `code`. */
async function healthServer(): Promise<{ port: number; code: number; hits: number }> {
    if (healthSrv) return healthSrv;
    const st = { port: 0, code: 200, hits: 0 };
    const srv = http.createServer((_req, res) => { st.hits++; res.writeHead(st.code, { 'Content-Type': 'application/json' }); res.end('{"status":"ok"}'); });
    st.port = await listen(srv); srv.unref();
    return (healthSrv = st);
}
async function withReleaseEnv<T>(fn: (hs: { port: number; code: number; hits: number }) => Promise<T>, measureMs = '600000'): Promise<T> {
    const hs = await healthServer(); hs.code = 200;
    const prev = process.env.AIDLC_METRICS_ALLOW_HOSTS, prevM = process.env.AIDLC_MEASURE_WINDOW_MS;
    process.env.AIDLC_METRICS_ALLOW_HOSTS = `127.0.0.1:${hs.port}`; process.env.AIDLC_MEASURE_WINDOW_MS = measureMs;
    try { return await fn(hs); }
    finally {
        if (prev === undefined) delete process.env.AIDLC_METRICS_ALLOW_HOSTS; else process.env.AIDLC_METRICS_ALLOW_HOSTS = prev;
        if (prevM === undefined) delete process.env.AIDLC_MEASURE_WINDOW_MS; else process.env.AIDLC_MEASURE_WINDOW_MS = prevM;
        const h = await harness(); delete h.idp.pulls['acme/app#1']; h.idp.deploy.autoComplete = null; h.idp.deploy.deny = false;
    }
}
/** A workspace whose repository deploys as `cfg` says (GitHub access through a saved token). */
async function releaseWorkspace(h: Harness, cfg: unknown, name = 'Releases') {
    const w = await newWorkspace(h, name); const repo = await connectTokenRepo(h, w); const T = `/v1/tenants/${w.tid}`;
    await call(h.base, 'POST', `${T}/secrets`, { token: w.token, body: { name: 'GITHUB_TOKEN', value: 'github_pat_release_tests_1' } });
    const put = await call(h.base, 'PUT', `${T}/repos/${repo.id}/deploy`, { token: w.token, body: cfg });
    assert.strictEqual(put.status, 200, put.text);
    return { w, repo, T, view: async (wid: string) => (await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: w.token })).json };
}
/** PRD approved → PR approved → merged on GitHub (merge commit `sha`) → "I merged it" confirmed. */
async function mergedChange(h: Harness, w: { token: string; tid: string }, repoId: string, sha: string, request = 'Add a GET /api/health endpoint with a regression test') {
    const wid = await submit(h, w, repoId, request);
    await settled(h, w, wid);
    await act(h, w, wid, 'gate', { decision: 'approve' });
    let v = await act(h, w, wid, 'gate', { decision: 'approve' });
    assert.strictEqual(v.gate.kind, 'merge_confirmation');
    h.idp.pulls['acme/app#1'] = { draft: false, merged: true, state: 'closed', node_id: `PR_${sha}`, headRef: v.engine.dev.branch, mergeCommitSha: sha } as any;
    v = await act(h, w, wid, 'gate', { decision: 'approve' });
    return { wid, v };
}

it('release (workflow): merge → deploy-to-production gate with its checklist → dispatch → run succeeds → verified → Analytics measures the success metric → done; DORA counts it', () => withReleaseEnv(async (hs) => {
    const h = await harness();
    const { w, repo, T, view } = await releaseWorkspace(h, { target: 'workflow', workflow: { file: 'deploy.yml' }, environments: ['production'], healthUrl: `http://127.0.0.1:${hs.port}/health`, smoke: [{ url: `http://127.0.0.1:${hs.port}/api/health`, expect: 200 }], windowMinutes: 0 });
    const cfg = (await call(h.base, 'GET', `${T}/repos/${repo.id}/deploy`, { token: w.token })).json.config;
    assert.deepStrictEqual([cfg.target, cfg.workflow.file, cfg.workflow.shaInput, cfg.workflow.envInput, cfg.windowMinutes], ['workflow', 'deploy.yml', 'sha', 'environment', 0]);
    await call(h.base, 'POST', '/v1/metrics', { token: w.token, body: { name: 'uptime_checks', label: 'Uptime checks', feature: 'health-check', value: 90 } });   // the baseline
    h.idp.compareFiles['parent0...sha_wf1'] = [{ filename: 'db/migrations/0042_add_index.sql', status: 'added', additions: 12, deletions: 0 }, { filename: 'server/routers/health.py', status: 'added', additions: 8, deletions: 0 }];
    const { wid, v: merged } = await mergedChange(h, w, repo.id, 'sha_wf1');
    let v = merged;
    assert.strictEqual(v.status, 'awaiting_gate'); assert.strictEqual(v.gate.kind, 'deploy_approval');
    assert.deepStrictEqual([v.engine.release.mergeSha, v.engine.release.state, v.engine.release.target], ['sha_wf1', 'awaiting_production', 'workflow']);
    const cl = Object.fromEntries(v.engine.gate.checklist.map((c: any) => [c.name, c]));
    assert.deepStrictEqual(Object.keys(cl).sort(), ['CI on the merge commit', 'Change size', 'Code review', 'Migrations', 'Money-path verifier', 'Staging']);
    assert.strictEqual(cl['Migrations'].state, 'fail', 'a migration with no rollback is flagged'); assert.match(cl['Migrations'].detail, /0042_add_index\.sql/);
    assert.strictEqual(cl['Code review'].state, 'ok'); assert.strictEqual(cl['Change size'].detail, '2 file(s), +20 −0');
    assert.strictEqual(h.idp.deploy.dispatches.filter((d) => d.inputs.sha === 'sha_wf1').length, 0, 'nothing is deployed before a person authorizes it');
    // Authorize → the repository's own workflow is started at the merge commit, for production.
    v = await act(h, w, wid, 'gate', { decision: 'approve', note: 'ship it' });
    assert.deepStrictEqual(h.idp.deploy.dispatches.filter((d) => d.inputs.sha === 'sha_wf1').map((d) => [d.file, d.ref, d.inputs.environment]), [['deploy.yml', 'main', 'production']]);
    let prod = v.engine.release.envs[0];
    assert.strictEqual(v.status, 'deploying'); assert.deepStrictEqual([prod.name, prod.status, prod.approvedBy], ['production', 'deploying', w.email]); assert.ok(prod.runId && /actions\/runs\//.test(prod.runUrl));
    await h.app.releaseTick();
    assert.strictEqual((await view(wid)).engine.release.envs[0].status, 'deploying', 'still running: nothing is decided yet');
    Object.assign(h.idp.deploy.runs[prod.runId], { status: 'completed', conclusion: 'success' });
    const hits = hs.hits;
    await h.app.releaseTick();
    v = await view(wid); prod = v.engine.release.envs[0];
    assert.strictEqual(prod.status, 'verified'); assert.strictEqual(prod.verification.verdict, 'pass'); assert.strictEqual(prod.verification.by, 'sliploop-verifier');
    assert.ok(hs.hits >= hits + 2, 'the health URL and the smoke endpoint were really fetched');
    assert.strictEqual(v.engine.release.state, 'verified'); assert.ok(prod.deployedAt && prod.endedAt);
    // Analytics & Observability: linked to the PRD's feature, baseline recorded at release time; measuring.
    assert.strictEqual(v.status, 'measuring'); assert.strictEqual(v.stage, 'analytics'); assert.deepStrictEqual(v.path.slice(-2), ['deploy', 'analytics']);
    assert.deepStrictEqual(v.engine.analyticsResult.metrics.map((m: any) => [m.name, m.baseline]), [['uptime_checks', 90]]);
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${wid}/message`, { token: w.token, body: { text: 'change something' } })).status, 409, 'its state belongs to the release meanwhile');
    process.env.AIDLC_MEASURE_WINDOW_MS = '0';   // the window is over (tests: short)
    await call(h.base, 'POST', '/v1/metrics', { token: w.token, body: { name: 'uptime_checks', value: 99 } });
    await docMutate<any>(h.store, w.tid, 'engine', wid, (cur) => ({ ...cur, analyticsResult: { ...cur.analyticsResult, windowEndsAt: new Date(Date.now() + 5).toISOString() } }));
    await sleep(30); await h.app.releaseTick();
    v = await view(wid);
    assert.strictEqual(v.status, 'done'); assert.strictEqual(v.engine.analyticsResult.verdict, 'improved');
    assert.deepStrictEqual(v.engine.analyticsResult.metrics.map((m: any) => [m.baseline, m.after, m.verdict]), [[90, 99, 'improved']]);
    const actions = (await call(h.base, 'GET', `${T}/audit`, { token: w.token })).json.entries.filter((e: any) => e.target === wid).map((e: any) => e.action);
    for (const a of ['release.started', 'release.authorized', 'release.deploy_started', 'release.verified', 'analytics.baseline', 'analytics.measured']) assert.ok(actions.includes(a), `audited: ${a}`);
    const an = (await call(h.base, 'GET', `${T}/analytics`, { token: w.token })).json;
    assert.deepStrictEqual([an.dora.productionDeploys, an.dora.deploysLast30d, an.dora.changeFailureRate], [1, 1, 0]); assert.ok(an.dora.leadTimeHours != null);
}, '600000'));

it('release (staging): the same commit is deployed and verified on staging first, then promoted to production through the gate', () => withReleaseEnv(async (hs) => {
    const h = await harness(); h.idp.deploy.autoComplete = 'success';
    const { w, repo, view } = await releaseWorkspace(h, { target: 'workflow', workflow: { file: 'release.yaml', envInput: 'target' }, environments: ['staging', 'production'], healthUrl: `http://127.0.0.1:${hs.port}/health`, stagingHealthUrl: `http://127.0.0.1:${hs.port}/health`, windowMinutes: 0 });
    await call(h.base, 'POST', '/v1/metrics', { token: w.token, body: { name: 'health_latency_ms', label: 'Health latency', unit: 'ms', goodWhen: 'below', value: 100 } });   // named in the success metric
    const { wid, v: merged } = await mergedChange(h, w, repo.id, 'sha_stg1', 'Add a GET /api/health endpoint with a regression test [metric:health_latency_ms]');
    assert.strictEqual(merged.engine.release.envs[0].name, 'staging'); assert.strictEqual(merged.engine.release.envs[0].status, 'deploying', 'staging starts by itself after the merge');
    await h.app.releaseTick();
    let v = await view(wid);
    assert.strictEqual(v.engine.release.envs[0].status, 'verified'); assert.strictEqual(v.gate.kind, 'deploy_approval', 'production waits for a person');
    assert.strictEqual(v.engine.gate.checklist.find((c: any) => c.name === 'Staging').state, 'ok');
    v = await act(h, w, wid, 'gate', { decision: 'approve' });
    await h.app.releaseTick(); v = await view(wid);
    const d = h.idp.deploy.dispatches.filter((x) => x.file === 'release.yaml' && x.inputs.sha === 'sha_stg1');
    assert.deepStrictEqual(d.map((x) => x.inputs.target), ['staging', 'production'], 'staging, then production');
    assert.ok(d.every((x) => x.inputs.sha === 'sha_stg1'), 'promoted: the very same commit');
    assert.deepStrictEqual(v.engine.release.envs.map((e: any) => [e.name, e.status, e.sha]), [['staging', 'verified', 'sha_stg1'], ['production', 'verified', 'sha_stg1']]);
    assert.strictEqual(v.engine.release.state, 'verified');
    // The release made the success metric worse: Analytics says so, and proposes the follow-up as a new, gated work item.
    assert.deepStrictEqual(v.engine.analyticsResult.metrics.map((m: any) => [m.name, m.baseline]), [['health_latency_ms', 100]], 'linked through the PRD\'s success metric');
    await call(h.base, 'POST', '/v1/metrics', { token: w.token, body: { name: 'health_latency_ms', value: 180 } });
    await docMutate<any>(h.store, w.tid, 'engine', wid, (cur) => ({ ...cur, analyticsResult: { ...cur.analyticsResult, windowEndsAt: new Date(Date.now() + 5).toISOString() } }));
    await sleep(30); await h.app.releaseTick();
    v = await view(wid);
    assert.deepStrictEqual([v.status, v.engine.analyticsResult.verdict, v.engine.analyticsResult.proposalId], ['done', 'regressed', `release:${wid}`]);
    const an = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/analytics`, { token: w.token })).json;
    const prop = an.proposals.find((p: any) => p.id === `release:${wid}`);
    assert.ok(prop, 'the regression is proposed'); assert.match(prop.request, /baseline 100ms → after 180ms, regressed/);
    const acc = await call(h.base, 'POST', `/v1/tenants/${w.tid}/analytics/proposals/${encodeURIComponent(prop.id)}`, { token: w.token, body: { action: 'approve' } });
    assert.strictEqual(acc.status, 201); assert.ok(acc.json.workItemId, 'a new work item, which goes through its own gates');
    await settled(h, w, acc.json.workItemId);
}));

it('release (rollback): a failed verification offers a rollback; approved, it re-dispatches the deploy at the last good commit and records the restore', () => withReleaseEnv(async (hs) => {
    const h = await harness();
    const { w, repo, T, view } = await releaseWorkspace(h, { target: 'workflow', workflow: { file: 'deploy.yml' }, environments: ['production'], healthUrl: `http://127.0.0.1:${hs.port}/health`, windowMinutes: 0 });
    await h.store.docPut(w.tid, 'release_history', repo.id, { production: { sha: 'g00d5ha', at: new Date(Date.now() - 86400e3).toISOString(), wid: 'earlier' } });
    const { wid } = await mergedChange(h, w, repo.id, 'sha_rb1');
    let v = await act(h, w, wid, 'gate', { decision: 'approve' });
    Object.assign(h.idp.deploy.runs[v.engine.release.envs[0].runId], { status: 'completed', conclusion: 'success' });
    hs.code = 500;   // the release is broken
    await h.app.releaseTick();
    v = await view(wid);
    assert.strictEqual(v.status, 'awaiting_gate'); assert.strictEqual(v.gate.kind, 'rollback'); assert.strictEqual(v.engine.gate.toSha, 'g00d5ha'); assert.strictEqual(v.engine.gate.how, 'redispatch');
    assert.strictEqual(v.engine.release.state, 'failed'); assert.match(v.engine.release.envs[0].error, /HTTP 500, expected 200/);
    assert.strictEqual(v.engine.release.envs[0].verification.verdict, 'fail');
    hs.code = 200;
    v = await act(h, w, wid, 'gate', { decision: 'approve', note: 'roll it back' });
    const rb = h.idp.deploy.dispatches.filter((d) => d.inputs.sha === 'g00d5ha');
    assert.deepStrictEqual(rb.map((d) => [d.file, d.inputs.environment]), [['deploy.yml', 'production']], 'the deploy workflow re-run at the last good commit');
    assert.strictEqual(v.engine.release.rollbacks[0].state, 'running'); assert.strictEqual(v.engine.release.rollbacks[0].approvedBy, w.email);
    Object.assign(h.idp.deploy.runs[v.engine.release.rollbacks[0].runId], { status: 'completed', conclusion: 'success' });
    await h.app.releaseTick();
    v = await view(wid);
    assert.deepStrictEqual([v.engine.release.state, v.engine.release.envs[0].status, v.engine.release.rollbacks[0].state, v.status], ['rolled_back', 'rolled_back', 'done', 'failed']);
    assert.ok(!v.path.includes('analytics'), 'a rolled-back release is not measured');
    const actions = (await call(h.base, 'GET', `${T}/audit`, { token: w.token })).json.entries.filter((e: any) => e.target === wid).map((e: any) => e.action);
    for (const a of ['release.failed', 'release.rollback_started', 'release.rolled_back']) assert.ok(actions.includes(a), `audited: ${a}`);
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${wid}/rollback`, { token: w.token, body: {} })).status, 409, 'already rolled back');
    const dora = (await call(h.base, 'GET', `${T}/analytics`, { token: w.token })).json.dora;
    assert.deepStrictEqual([dora.productionDeploys, dora.failed, dora.changeFailureRate, dora.restored], [1, 1, 100, 1]); assert.ok(dora.timeToRestoreHours != null);
}));

it('release (push): a push-to-deploy platform is observed through the deployment GitHub reports for the merge commit; a later rollback opens a revert pull request', () => withReleaseEnv(async (hs) => {
    const h = await harness();
    const { w, repo, T, view } = await releaseWorkspace(h, { target: 'push', environments: ['production'], healthUrl: `http://127.0.0.1:${hs.port}/health`, windowMinutes: 0 });
    const before = h.idp.deploy.dispatches.length;
    const { wid, v: merged } = await mergedChange(h, w, repo.id, 'sha_push1');
    assert.strictEqual(merged.status, 'deploying'); assert.strictEqual(merged.gate, null, 'the merge was the release decision: no second gate');
    await h.app.releaseTick();
    assert.strictEqual((await view(wid)).engine.release.envs[0].status, 'deploying', 'no deployment reported yet');
    h.idp.deploy.deployments['acme/app'] = [{ id: 77, sha: 'sha_push1', environment: 'production', created_at: new Date().toISOString(), statuses: [{ state: 'success', environment_url: 'https://app.example.test', log_url: 'https://vercel.example/logs/77', created_at: new Date().toISOString() }] }];
    await h.app.releaseTick();
    let v = await view(wid); const prod = v.engine.release.envs[0];
    assert.deepStrictEqual([prod.status, prod.deploymentId, prod.envUrl, prod.deploymentUrl], ['verified', 77, 'https://app.example.test', 'https://vercel.example/logs/77']);
    assert.strictEqual(h.idp.deploy.dispatches.length, before, 'nothing dispatched: the platform deployed on merge');
    // Rolled back afterwards, from the console: a revert pull request of the merged change (approved at the rollback gate).
    const req = await call(h.base, 'POST', `${T}/work-items/${wid}/rollback`, { token: w.token, body: {} });
    assert.strictEqual(req.status, 200, req.text);
    v = await view(wid); assert.strictEqual(v.gate.kind, 'rollback'); assert.strictEqual(v.engine.gate.how, 'revert_pr');
    v = await act(h, w, wid, 'gate', { decision: 'approve' });
    const url = v.engine.release.rollbacks[0].revertPrUrl; assert.match(url, /\/pull\/9\d\d$/);
    assert.strictEqual(v.engine.analyticsResult.state, 'done', 'measuring stops when the release is rolled back');
    h.idp.pulls[`acme/app#${url.split('/').pop()}`] = { draft: false, merged: true, state: 'closed', node_id: 'PR_rev', headRef: 'revert-x' };
    await h.app.releaseTick();
    v = await view(wid);
    assert.deepStrictEqual([v.engine.release.state, v.engine.release.rollbacks[0].state], ['rolled_back', 'done']);
}));

it('release (permissions + governance): a missing GitHub permission is a clear "grant the new permissions" stop that resumes; deploy and rollback gates follow the gate rules', () => withReleaseEnv(async (hs) => {
    const h = await harness();
    const { w, repo, T, view } = await releaseWorkspace(h, { target: 'workflow', workflow: { file: 'deploy.yml' }, environments: ['production'], healthUrl: `http://127.0.0.1:${hs.port}/health`, windowMinutes: 0 });
    const { wid } = await mergedChange(h, w, repo.id, 'sha_perm1');
    // Who decides: a member cannot; the submitter cannot approve their own change once someone else can; another admin can.
    const mem = await h.store.createUser({ tenantId: w.tid, email: `mem${Date.now()}@ws.test`, role: 'member' });
    const adm = await h.store.createUser({ tenantId: w.tid, email: `adm${Date.now()}@ws.test`, role: 'admin' });
    const tok = (u: any, role: string) => signToken({ sub: u.id, tid: w.tid, role, ver: 0 });
    let r = await call(h.base, 'POST', `${T}/work-items/${wid}/gate`, { token: tok(mem, 'member'), body: { decision: 'approve' } });
    assert.strictEqual(r.status, 403); assert.match(r.json.error, /workspace owner or admin/);
    r = await call(h.base, 'POST', `${T}/work-items/${wid}/gate`, { token: w.token, body: { decision: 'approve' } });
    assert.strictEqual(r.status, 403); assert.match(r.json.error, /you submitted this work item/);
    // Hold: nothing deploys, the gate stays.
    r = await call(h.base, 'POST', `${T}/work-items/${wid}/gate`, { token: tok(adm, 'admin'), body: { decision: 'reject', note: 'after the freeze' } });
    assert.strictEqual(r.status, 200); let v = await view(wid);
    assert.deepStrictEqual([v.gate.kind, v.engine.release.envs[0].status], ['deploy_approval', 'held']);
    // The installation has not granted the release permissions: a clear message, nothing pretends to have deployed.
    h.idp.deploy.deny = true;
    r = await call(h.base, 'POST', `${T}/work-items/${wid}/gate`, { token: tok(adm, 'admin'), body: { decision: 'approve' } });
    assert.strictEqual(r.status, 202); v = await view(wid);
    assert.deepStrictEqual([v.status, v.engine.release.state], ['failed', 'blocked']); assert.match(v.engine.release.note, /Grant the new permissions in GitHub/);
    assert.ok(!v.engine.release.envs[0].deployedAt);
    h.idp.deploy.deny = false;
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${wid}/release-retry`, { token: tok(mem, 'member'), body: {} })).status, 403, 'retrying a production deploy is for its deciders');
    r = await call(h.base, 'POST', `${T}/work-items/${wid}/release-retry`, { token: tok(adm, 'admin'), body: {} });
    assert.strictEqual(r.status, 200, r.text); v = await view(wid);
    assert.strictEqual(v.gate.kind, 'deploy_approval', 'a retry goes back through the gate');
    r = await call(h.base, 'POST', `${T}/work-items/${wid}/gate`, { token: tok(adm, 'admin'), body: { decision: 'approve' } });
    assert.strictEqual(r.status, 202); v = await view(wid);
    assert.strictEqual(v.engine.release.envs[0].status, 'deploying'); assert.strictEqual(v.engine.release.envs[0].approvedBy, adm.email);
    Object.assign(h.idp.deploy.runs[v.engine.release.envs[0].runId], { status: 'completed', conclusion: 'success' });
    await h.app.releaseTick();
    // Rolling back is a restricted gate too: a member cannot even ask for one.
    assert.strictEqual((await call(h.base, 'POST', `${T}/work-items/${wid}/rollback`, { token: tok(mem, 'member'), body: {} })).status, 403);
}));

it('release config: private addresses are refused, a workflow name is a file name, and the repository suggests its deploy target for a person to confirm', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Cfg'); const repo = await connectTokenRepo(h, w); const T = `/v1/tenants/${w.tid}`;
    await call(h.base, 'POST', `${T}/secrets`, { token: w.token, body: { name: 'GITHUB_TOKEN', value: 'github_pat_release_cfg_1' } });
    const put = (b: unknown) => call(h.base, 'PUT', `${T}/repos/${repo.id}/deploy`, { token: w.token, body: b });
    let r = await put({ target: 'workflow', workflow: { file: 'deploy.yml' }, smoke: [{ url: 'https://10.0.0.5/health', expect: 200 }] });
    assert.strictEqual(r.status, 400); assert.match(r.json.error, /private network/);
    r = await put({ target: 'workflow', workflow: { file: 'deploy.yml' }, healthUrl: 'https://192.168.1.10/health' });
    assert.strictEqual(r.status, 400); assert.match(r.json.error, /private network/);
    assert.strictEqual((await put({ target: 'teleport' })).status, 400);
    const mem = await h.store.createUser({ tenantId: w.tid, email: `m${Date.now()}@ws.test`, role: 'member' });
    assert.strictEqual((await call(h.base, 'PUT', `${T}/repos/${repo.id}/deploy`, { token: signToken({ sub: mem.id, tid: w.tid, role: 'member', ver: 0 }), body: { target: 'none' } })).status, 403);
    Object.assign(h.idp.deploy.files, { 'acme/app:.github/workflows/deploy.yml': 'name: Deploy\non:\n  workflow_dispatch:\n    inputs:\n      sha: {}\n', 'acme/app:.github/workflows/ci.yml': 'on: [push]\n', 'acme/app:vercel.json': '{}' });
    try {
        const s = (await call(h.base, 'GET', `${T}/repos/${repo.id}/deploy/suggestions`, { token: w.token })).json.suggestions;
        assert.deepStrictEqual(s.map((x: any) => [x.target, x.workflow?.file || null]), [['workflow', 'deploy.yml'], ['push', null]]);
    } finally { for (const k of Object.keys(h.idp.deploy.files)) delete h.idp.deploy.files[k]; }
});

it('deploy honesty: a pull request that could not be pushed fails Deploy with the reason (no gate); an auto-approved PR gate still records the commit it approved, so "Merge on GitHub now" works', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Honest'); const repo = await connectTokenRepo(h, w); const T = `/v1/tenants/${w.tid}`;
    const { run, events } = await runToEnd(h, w, repo.id, 'Add a health-check endpoint with a regression test [pushfail]');
    assert.strictEqual(run.state, 'failed');
    const v0 = (await call(h.base, 'GET', `${T}/work-items/${run.workItemId}`, { token: w.token })).json;
    assert.deepStrictEqual([v0.status, v0.stage, v0.gate], ['failed', 'deploy', null]);
    assert.ok(events.some((e) => e.type === 'error' && /could not push the work branch/.test(String(e.payload?.error))), 'the reason is on the trail');
    // Auto-approved PR gate (unattended): its approved commit is recorded, and the merge from Sliploop merges exactly it.
    await call(h.base, 'POST', `${T}/secrets`, { token: w.token, body: { name: 'GITHUB_TOKEN', value: 'github_pat_honest_1' } });
    const { run: r2 } = await runToEnd(h, w, repo.id, 'Add a version endpoint with a regression test');
    const wid = r2.workItemId; let v = (await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: w.token })).json;
    assert.strictEqual(v.gate.kind, 'merge_confirmation'); assert.match(v.engine.deploy.approvedBy, /^auto/);
    h.idp.pulls['acme/app#1'] = { draft: true, merged: false, state: 'open', node_id: 'PR_auto', headRef: v.engine.dev.branch, headSha: 'h3ad-auto', baseRef: 'main' };
    try {
        const m = await call(h.base, 'POST', `${T}/work-items/${wid}/merge-pr`, { token: w.token, body: {} });
        assert.strictEqual(m.status, 202, m.text);
        assert.strictEqual(h.idp.pulls['acme/app#1'].mergedSha, 'h3ad-auto', 'the auto-approved commit is what was merged');
        assert.strictEqual(((await h.store.docGet(w.tid, 'pr_approved', wid)) as any).auto, true);
        v = await settled(h, w, wid);
        assert.strictEqual(v.status, 'done'); assert.strictEqual(v.engine.release.state, 'not_deployed');
    } finally { delete h.idp.pulls['acme/app#1']; }
});

it('payment-provider pages: terms, refunds and delivery are public and linked; no refunds, a contact form instead; only a support email and phone published', async () => {
    const h = await harness();
    for (const [p, words] of [['/terms', /₹4,999[\s\S]*does not renew automatically[\s\S]*non-refundable/], ['/refunds', /final and non-refundable[\s\S]*contact form/], ['/delivery', /Nothing is shipped physically/]] as const) {
        const r = await call(h.base, 'GET', p); assert.strictEqual(r.status, 200, p); assert.match(r.text, words, p);
        assert.ok(!/within <b>7 days<\/b>|within <b>14 days<\/b>/.test(r.text), `${p}: no refund windows`);
        assert.match((await call(h.base, 'GET', '/')).text, new RegExp(`data-to="${p}"`), `home links ${p}`);
    }
    const keep = { ...process.env };
    Object.assign(process.env, { AIDLC_LEGAL_NAME: 'Example Labs Pvt Ltd', AIDLC_SUPPORT_EMAIL: 'support@example.test', AIDLC_SUPPORT_PHONE: '+91 80 0000 0000' });
    try {
        const { clearSettingsCache } = await import('../config/secrets'); clearSettingsCache?.();
        for (const p of ['/contact', '/refunds', '/terms', '/delivery']) {
            const t = (await call(h.base, 'GET', p)).text;
            assert.ok(!/Example Labs/.test(t), `${p}: no legal name`); assert.ok(!/\{\{BUSINESS\}\}/.test(t));
            assert.match(t, /mailto:support@example\.test/, `${p}: support email`); assert.match(t, /tel:\+918000000000/, `${p}: support phone`);
        }
    } finally { for (const k of ['AIDLC_LEGAL_NAME', 'AIDLC_SUPPORT_EMAIL', 'AIDLC_SUPPORT_PHONE']) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } const { clearSettingsCache } = await import('../config/secrets'); clearSettingsCache?.(); }
});

it('credits: a wallet from before the price change is scaled once to keep its tokens; new wallets start on the new rate', async () => {
    const { StoreCreditsLedger } = await import('../billing/razorpay');
    const store = new InMemoryDataStore(); const ledger = new StoreCreditsLedger(store as any);
    await store.docPut('t_old', 'credits', 'wallet', { balance: 60_000 });   // bought at ₹60 per million tokens: 10M tokens
    assert.strictEqual(await ledger.balance('t_old'), 349_000, '10M tokens at ₹349 per million');
    assert.strictEqual(await ledger.balance('t_old'), 349_000, 'never scaled twice');
    assert.strictEqual(((await store.docGet('t_old', 'credits', 'wallet')) as any).rate, 2);
    assert.match(((await store.docList<any>('t_old', 'credit_entries', { limit: 5 }))[0].data).ref, /new token price/);
    assert.strictEqual(await ledger.balance('t_new'), 70_000, 'a new wallet: starter credits, already on the new rate');
});

it('slack app: gate notices carry Approve/Reject buttons that decide as the linked person; @mentions start work and reply in the thread; Teams cards open the gate', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'SlackApp'); await connectTokenRepo(h, w, 'acme/slackapp');
    const T = `/v1/tenants/${w.tid}`, integ = (body: unknown) => call(h.base, 'POST', `${T}/integrations`, { token: w.token, body });
    const sent: Array<{ url: string; body: any }> = []; const realFetch = globalThis.fetch;
    globalThis.fetch = (async (u: any, o: any) => { const url = String(u); if (/^https:\/\/(hooks\.slack\.com|slack\.com\/api)\//.test(url)) { sent.push({ url, body: JSON.parse(o.body) }); return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }); } return realFetch(u, o); }) as any;
    try {
        const secret = 'abcdef0123456789abcdef0123456789';
        for (const b of [{ notifyUrl: 'https://hooks.slack.com/services/T0/B0/X' }, { slackSigningSecret: secret }, { slackBotToken: 'xoxb-1111-2222-abcdefghijklmnopqrstuvwx' }]) assert.strictEqual((await integ(b)).status, 200);
        const cfg = (await call(h.base, 'GET', `${T}/integrations`, { token: w.token })).json.slack;
        assert.strictEqual(cfg.botTokenSet, true); assert.match(JSON.parse(cfg.manifest).settings.interactivity.request_url, new RegExp(`/integrations/slack/${w.tid}/interact$`));
        const signed = (path: string, raw: string, type: string) => { const ts = String(Math.floor(Date.now() / 1000)); const sig = 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex');
            return call(h.base, 'POST', `/integrations/slack/${w.tid}/${path}`, { raw, headers: { 'Content-Type': type, 'X-Slack-Request-Timestamp': ts, 'X-Slack-Signature': sig } }); };
        const command = async (text: string, uid = 'U_ADA') => (await signed('command', new URLSearchParams({ command: '/sliploop', text, user_id: uid, user_name: 'ada', trigger_id: crypto.randomUUID() }).toString(), 'application/x-www-form-urlencoded')).json.text as string;
        // Ada links her Slack identity, then starts work; the gate notice has buttons.
        const code = /link=([A-Za-z0-9_-]+)/.exec(await command('link'))![1];
        assert.strictEqual((await call(h.base, 'POST', `${T}/chat-link/${code}`, { token: w.token, body: {} })).status, 200);
        const started = await command('Add a GET /api/health endpoint with a regression test');
        const wid = /\/app\/work\/(wi_[A-Za-z0-9_]+)/.exec(started)![1];
        await until(async () => sent.find((x) => x.url.includes('/services/') && x.body.blocks && JSON.stringify(x.body.blocks).includes(wid)) || null, 20_000, 'a gate notice with buttons');
        const notice = sent.find((x) => x.url.includes('/services/') && x.body.blocks && JSON.stringify(x.body.blocks).includes(wid))!.body;
        const btns = notice.blocks.find((b: any) => b.type === 'actions').elements;
        assert.deepStrictEqual(btns.map((b: any) => b.action_id), ['sl_gate_approve', 'sl_gate_reject', 'sl_open']); assert.match(btns[0].value, new RegExp(`^${wid}\\|prd_approval\\|`), 'the button names the exact gate');
        // A stranger presses Approve: refused (privately). Ada presses it: decided, the message updates.
        const press = (uid: string, action: string, trig: string) => signed('interact', new URLSearchParams({ payload: JSON.stringify({ type: 'block_actions', trigger_id: trig, user: { id: uid, username: uid }, team: { domain: 'acme' }, actions: [{ action_id: action, value: btns[0].value }], response_url: 'https://hooks.slack.com/actions/T0/1/abc', message: { text: 'waiting' } }) }).toString(), 'application/x-www-form-urlencoded');
        assert.strictEqual((await press('U_STRANGER', 'sl_gate_approve', 't1')).status, 200);
        await until(async () => sent.find((x) => x.url.includes('/actions/') && x.body.response_type === 'ephemeral') || null, 5000, 'a private refusal');
        assert.match(sent.find((x) => x.url.includes('/actions/'))!.body.text, /link your identity first/);
        assert.strictEqual((await press('U_ADA', 'sl_gate_approve', 't2')).status, 200);
        const upd = await until(async () => sent.find((x) => x.url.includes('/actions/') && x.body.replace_original === true) || null, 10_000, 'the message to update');
        assert.match(upd.body.text, /✓ Approved as/);
        await until(async () => { const v = (await call(h.base, 'GET', `${T}/work-items/${wid}`, { token: w.token })).json; return v.status === 'running' || (v.gate && v.gate.kind !== 'prd_approval') || v.status === 'done' ? v : null; }, 20_000, 'the PRD gate to be decided');
        // The same (now out-of-date) button pressed again — once the next gate is open — decides nothing.
        await settled(h, w, wid);
        const before = sent.length;
        assert.strictEqual((await press('U_ADA', 'sl_gate_approve', 't3')).status, 200);
        const stale = await until(async () => sent.slice(before).find((x) => x.url.includes('/actions/')) || null, 5000, 'the out-of-date reply');
        assert.match(stale.body.text, /no longer open/); assert.strictEqual(stale.body.response_type, 'ephemeral');
        assert.strictEqual((await signed('interact', 'payload=%7B%7D', 'application/x-www-form-urlencoded')).status, 200);
        assert.strictEqual((await call(h.base, 'POST', `/integrations/slack/${w.tid}/interact`, { raw: 'payload={}', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Slack-Request-Timestamp': String(Math.floor(Date.now() / 1000)), 'X-Slack-Signature': 'v0=bad' } })).status, 401);
        // Events: Slack's URL check, then an @mention that starts work and replies in the thread; a retry is ignored.
        assert.strictEqual((await signed('events', JSON.stringify({ type: 'url_verification', challenge: 'ch4llenge' }), 'application/json')).json.challenge, 'ch4llenge');
        const ev = JSON.stringify({ type: 'event_callback', team_id: 'T0', event_id: 'Ev1', event: { type: 'app_mention', user: 'U_ADA', channel: 'C1', ts: '171.001', text: '<@UBOT> Add a GET /api/version endpoint with a regression test' } });
        assert.strictEqual((await signed('events', ev, 'application/json')).status, 200);
        const post = await until(async () => sent.find((x) => x.url === 'https://slack.com/api/chat.postMessage') || null, 10_000, 'a threaded reply');
        assert.deepStrictEqual([post.body.channel, post.body.thread_ts], ['C1', '171.001']); assert.match(post.body.text, /Started/);
        await signed('events', ev, 'application/json'); await new Promise((r) => setTimeout(r, 300));
        assert.strictEqual(sent.filter((x) => x.url === 'https://slack.com/api/chat.postMessage').length, 1, 'a retried delivery does nothing');
    } finally { globalThis.fetch = realFetch; }
});

it('teams notices: a gate card offers Approve and Reject that open the gate in Sliploop, ready to confirm', async () => {
    const http = await import('node:http'); const got: any[] = [];
    const hook = http.createServer(async (req, res) => { const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); got.push(JSON.parse(Buffer.concat(c).toString())); res.writeHead(200); res.end('ok'); });
    await new Promise<void>((r) => hook.listen(0, '127.0.0.1', () => r())); const port = (hook.address() as any).port;
    process.env.AIDLC_NOTIFY_ALLOW_HOSTS = `127.0.0.1:${port}`;
    try {
        const h = await harness(); const w = await newWorkspace(h, 'TeamsCard'); const repo = await connectTokenRepo(h, w, 'acme/teamscard');
        assert.strictEqual((await call(h.base, 'POST', `/v1/tenants/${w.tid}/integrations`, { token: w.token, body: { notifyUrl: `http://127.0.0.1:${port}/hook` } })).status, 200);
        const wid = (await call(h.base, 'POST', `/v1/tenants/${w.tid}/work-items`, { token: w.token, body: { repoId: repo.id, rawRequest: 'Add a GET /api/health endpoint with a regression test' } })).json.workItemId;
        const card = await until(async () => got.find((x) => JSON.stringify(x).includes(wid) && JSON.stringify(x).includes('gate=approve')) || null, 20_000, 'a gate card');
        const acts = card.attachments[0].content.actions.map((a: any) => [a.title, a.url.replace(/^.*\/app\/work\//, '')]);
        assert.deepStrictEqual(acts, [['Approve', `${wid}?gate=approve&gk=prd_approval`], ['Reject', `${wid}?gate=reject&gk=prd_approval`], ['Open in Sliploop', wid]]);
    } finally { delete process.env.AIDLC_NOTIFY_ALLOW_HOSTS; hook.close(); }
});
