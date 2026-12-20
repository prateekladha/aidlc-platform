// Characterisation tests for the multi-tenant foundation. Zero external deps — run: `npm test`.
// These pin the platform's load-bearing GUARANTEES: tenant isolation, config→DB resolution, secret
// encryption-at-rest + JIT + non-persistence, webhook HMAC, real RS256 App-JWT, and the dispatch flow
// (repo-scoped token → JIT secrets → isolated sandbox → engine → teardown → meter).

import assert from 'node:assert';
import crypto from 'node:crypto';
import { InMemoryDataStore } from '../db/store';
import { TenantContext } from '../tenancy/context';
import { resolveConfig, mergeConfig, PLATFORM_DEFAULTS } from '../tenancy/config';
import { EnvelopeSecretProvider } from '../secrets/envelope';
import { MockSandboxProvider } from '../sandbox/mock';
import { InMemoryMeter } from '../billing/meter';
import { mintAppJwt, verifyWebhookSignature, tenantForInstallation, LEAST_PRIV_PERMISSIONS } from '../onboarding/github';
import { onboardTenant, connectInstallation, whitelistRepo, storeSecret, submitWorkItem, costSummary, signup, login } from '../service';
import { hashPassword, verifyPassword, signToken, verifyToken, bearer } from '../auth/auth';
import type { DispatchDeps, Engine } from '../runs/dispatch';
import { parseJsonLoose, salvagePrArtifact } from '../engine/orchestrator/dispatcher';
import { sanitizeConversation, sanitizeToolName } from '../engine/model/openai-compat';
import { PostgresDataStore } from '../db/store.postgres';
import { newDb } from 'pg-mem';
import { RazorpayBilling, InMemoryCreditsLedger, CreditsMeter } from '../billing/razorpay';

import { it, runAll } from './harness';

// ── tenant isolation ──────────────────────────────────────────────────────────
it('tenant isolation: one tenant cannot read another tenant\'s records', async () => {
    const store = new InMemoryDataStore();
    const a = await onboardTenant(store, { slug: 'acme', name: 'Acme', ownerEmail: 'o@acme.com' });
    const b = await onboardTenant(store, { slug: 'globex', name: 'Globex', ownerEmail: 'o@globex.com' });
    const instA = await connectInstallation(a.ctx, { installationId: 111, accountLogin: 'acme' });
    const repoA = await whitelistRepo(a.ctx, { installationId: instA.id, fullName: 'acme/app', defaultBranch: 'main' });
    const wiA = await a.ctx.createWorkItem({ repoId: repoA.id, title: 'x', rawRequest: 'x', createdBy: a.owner.id });

    // B's context must NOT see A's work item or repo, even with the real id.
    assert.strictEqual(await b.ctx.getWorkItem(wiA.id), null, 'cross-tenant work item read must be null');
    assert.strictEqual(await b.ctx.getRepo(repoA.id), null, 'cross-tenant repo read must be null');
    assert.strictEqual((await b.ctx.listWorkItems()).total, 0, 'B sees none of A\'s work items');
    // A still sees its own.
    assert.ok(await a.ctx.getWorkItem(wiA.id), 'A sees its own work item');
});

it('tenant isolation: a context always stamps its OWN tenantId on creates', async () => {
    const store = new InMemoryDataStore();
    const a = await onboardTenant(store, { slug: 'a1', name: 'A1', ownerEmail: 'o@a1.com' });
    const u = await a.ctx.createUser({ email: 'm@a1.com', role: 'member' } as any);
    assert.strictEqual(u.tenantId, a.tenant.id, 'created user is stamped with the context tenant');
});

// ── config → DB ─────────────────────────────────────────────────────────────────
it('config resolution: platform defaults + tenant overrides merge; billing folded in', async () => {
    const store = new InMemoryDataStore();
    const a = await onboardTenant(store, { slug: 'cfg', name: 'Cfg', ownerEmail: 'o@c.com', modelBilling: 'managed' });
    await store.setConfigRow({ tenantId: a.tenant.id, overrides: { maxConcurrentRuns: 5, features: { betaMobile: true } }, updatedAt: '' });
    const cfg = await resolveConfig(store, a.tenant.id, a.tenant.modelBilling);
    assert.strictEqual(cfg.maxConcurrentRuns, 5, 'override wins');
    assert.strictEqual(cfg.autoMerge, false, 'untouched default preserved (honest deploy)');
    assert.strictEqual(cfg.features.betaMobile, true, 'feature flag merged');
    assert.strictEqual(cfg.modelBilling, 'managed', 'billing folded from tenant');
    // no override → pure defaults
    const base = mergeConfig(PLATFORM_DEFAULTS, undefined);
    assert.strictEqual(base.model, PLATFORM_DEFAULTS.model);
});

// ── secrets: encryption-at-rest + JIT + non-persistence ──────────────────────────
it('secrets: ciphertext at rest (never plaintext), JIT decrypt, tamper fails closed', async () => {
    const store = new InMemoryDataStore();
    const a = await onboardTenant(store, { slug: 'sec', name: 'Sec', ownerEmail: 'o@s.com' });
    const sp = new EnvelopeSecretProvider();
    const PLAINTEXT = 'sk-ant-SUPER-SECRET-123';
    await storeSecret(a.ctx, sp, 'ANTHROPIC_API_KEY', PLAINTEXT);

    const rec = await a.ctx.getSecret('ANTHROPIC_API_KEY');
    assert.ok(rec, 'secret stored');
    assert.ok(!rec!.ciphertext.includes(PLAINTEXT), 'plaintext is NEVER stored at rest');
    assert.strictEqual(await sp.get(a.ctx, 'ANTHROPIC_API_KEY'), PLAINTEXT, 'JIT decrypt returns plaintext');
    const bundle = await sp.bundleForRun(a.ctx);
    assert.strictEqual(bundle.ANTHROPIC_API_KEY, PLAINTEXT, 'bundle for run has the plaintext (for injection)');
    // tamper the ciphertext → decrypt fails closed (no plaintext leaks)
    await a.ctx.putSecret({ name: 'ANTHROPIC_API_KEY', ciphertext: rec!.ciphertext.slice(0, -4) + 'AAAA' });
    assert.strictEqual(await sp.get(a.ctx, 'ANTHROPIC_API_KEY'), null, 'tampered ciphertext → null, fail closed');
});

// ── webhook HMAC ─────────────────────────────────────────────────────────────────
it('webhook HMAC: valid signature passes, tampered/wrong fails', async () => {
    const secret = 'whsec_test';
    const body = JSON.stringify({ action: 'created', installation: { id: 42 } });
    const good = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
    assert.strictEqual(verifyWebhookSignature(secret, body, good), true, 'valid HMAC accepted');
    assert.strictEqual(verifyWebhookSignature(secret, body + ' ', good), false, 'tampered body rejected');
    assert.strictEqual(verifyWebhookSignature('wrong', body, good), false, 'wrong secret rejected');
    assert.strictEqual(verifyWebhookSignature(secret, body, undefined), false, 'missing signature rejected');
});

it('webhook → tenant resolution uses OUR recorded installation, never the payload', async () => {
    const store = new InMemoryDataStore();
    const a = await onboardTenant(store, { slug: 'wh', name: 'Wh', ownerEmail: 'o@w.com' });
    await connectInstallation(a.ctx, { installationId: 999, accountLogin: 'wh' });
    assert.strictEqual(await tenantForInstallation(store, 999), a.tenant.id, 'known installation → its tenant');
    assert.strictEqual(await tenantForInstallation(store, 12345), null, 'unknown installation → null (reject)');
});

// ── GitHub App JWT (real RS256) ──────────────────────────────────────────────────
it('GitHub App JWT: real RS256 signature verifies with the public key', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const jwt = mintAppJwt({ appId: '123456', privateKeyPem: privateKey, webhookSecret: 'x' });
    const parts = jwt.split('.');
    assert.strictEqual(parts.length, 3, 'JWT has 3 parts');
    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString());
    assert.strictEqual(header.alg, 'RS256');
    const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2]!, 'base64url'));
    assert.ok(ok, 'signature verifies with the App public key');
    assert.strictEqual(LEAST_PRIV_PERMISSIONS.contents, 'write');
});

// ── dispatch flow (mocks) ────────────────────────────────────────────────────────
it('dispatch: repo-scoped token → JIT secrets injected → isolated sandbox → engine → teardown → meter', async () => {
    const store = new InMemoryDataStore();
    const a = await onboardTenant(store, { slug: 'run', name: 'Run', ownerEmail: 'o@r.com' });
    const inst = await connectInstallation(a.ctx, { installationId: 777, accountLogin: 'run', kind: 'app' });
    const repo = await whitelistRepo(a.ctx, { installationId: inst.id, fullName: 'run/app', defaultBranch: 'main' });
    const sp = new EnvelopeSecretProvider();
    await storeSecret(a.ctx, sp, 'ANTHROPIC_API_KEY', 'sk-ant-xyz');

    const sandboxProvider = new MockSandboxProvider();
    const meter = new InMemoryMeter();
    let sawSecretAtRun = false; let mintedFor = '';
    const engine: Engine = {
        async run({ sandbox, config, emit }) {
            sawSecretAtRun = (sandbox as any).hasSecret?.('ANTHROPIC_API_KEY') ?? false;
            await emit('fix.done');
            assert.strictEqual(config.autoMerge, false, 'engine sees resolved config');
            return { state: 'passed', costTokens: 12345, prUrl: 'https://github.com/run/app/pull/1' };
        },
    };
    const deps: DispatchDeps = {
        store, sandbox: sandboxProvider, secrets: sp, meter, engine,
        github: { async mintRepoToken(ghId, full) { mintedFor = `${ghId}:${full}`; return 'ghs_fake'; } },
    };

    const { run } = await submitWorkItem(deps, a.ctx, { repoId: repo.id, title: 'Fix X', rawRequest: 'fix X', userId: a.owner.id });

    assert.strictEqual(run.state, 'passed', 'run completes');
    assert.strictEqual(run.costTokens, 12345, 'cost recorded on the run');
    assert.strictEqual(run.prUrl, 'https://github.com/run/app/pull/1');
    assert.strictEqual(mintedFor, '777:run/app', 'token minted scoped to THIS repo + installation');
    assert.ok(sawSecretAtRun, 'JIT secret was present inside the sandbox during the run');
    assert.strictEqual((sandboxProvider.last as any).destroyed, true, 'sandbox torn down (secrets die with it)');
    const summary = await costSummary(meter, a.tenant.id);
    assert.strictEqual(summary.runs, 1); assert.strictEqual(summary.tokens, 12345);
    const events = await a.ctx.listEvents(run.id);
    assert.ok(events.some((e) => e.type === 'run.finished'), 'events emitted for the run');
});

it('dispatch: per-tenant concurrency cap is enforced', async () => {
    const store = new InMemoryDataStore();
    const a = await onboardTenant(store, { slug: 'cap', name: 'Cap', ownerEmail: 'o@cap.com' });
    await store.setConfigRow({ tenantId: a.tenant.id, overrides: { maxConcurrentRuns: 1 }, updatedAt: '' });
    const inst = await connectInstallation(a.ctx, { installationId: 1, accountLogin: 'cap' });
    const repo = await whitelistRepo(a.ctx, { installationId: inst.id, fullName: 'cap/app', defaultBranch: 'main' });
    // seed a running run to fill the cap
    await a.ctx.createRun({ workItemId: 'seed', state: 'running', costTokens: 0 });
    const deps: DispatchDeps = {
        store, sandbox: new MockSandboxProvider(), secrets: new EnvelopeSecretProvider(), meter: new InMemoryMeter(),
        engine: { async run() { return { state: 'passed', costTokens: 0 }; } },
        github: { async mintRepoToken() { return 't'; } },
    };
    const wi = await a.ctx.createWorkItem({ repoId: repo.id, title: 't', rawRequest: 't', createdBy: a.owner.id });
    await assert.rejects(() => import('../runs/dispatch').then((m) => m.dispatchRun(deps, a.ctx, wi.id)), /concurrency cap/);
});

// ── engine robustness on cheap OpenAI-compatible models (regression guards) ─────
it('json-repair: parses a deploy artifact with literal newlines inside a string value', async () => {
    const malformed = '{"prTitle":"Add endpoint","prBody":"## Problem\nLine two\n- a bullet"}'; // real newlines inside the JSON string = invalid JSON
    assert.throws(() => JSON.parse(malformed), 'baseline: raw JSON.parse must fail on this');
    const v = parseJsonLoose<any>(malformed);
    assert.ok(v, 'repaired JSON parses');
    assert.strictEqual(v.prTitle, 'Add endpoint');
    assert.ok(v.prBody.includes('Line two'), 'multi-line body preserved');
});
it('deploy salvage: a PR description wrapped in broken JSON is recovered, not thrown away', async () => {
    // 1) unescaped double quotes inside the Markdown body (the production failure)
    const quoted = '{"prTitle":"feat(server): emit X-Request-ID on every response","prBody":"# Evidence Pack\\n\\n## 1. Problem\\n\\nThe API returns {"status": "ok"} with no "X-Request-ID" header, so errors cannot be traced.\\n\\n- adds `RequestIDMiddleware`\\n"}';
    assert.strictEqual(parseJsonLoose(quoted), null, 'generic JSON repair cannot parse this');
    const a = salvagePrArtifact(quoted)!;
    assert.strictEqual(a.prTitle, 'feat(server): emit X-Request-ID on every response');
    assert.ok(a.prBody.startsWith('# Evidence Pack\n\n## 1. Problem'), 'escaped newlines become real ones');
    assert.ok(a.prBody.includes('{"status": "ok"} with no "X-Request-ID" header'), 'the quoted text survives intact');
    assert.ok(a.prBody.endsWith('- adds `RequestIDMiddleware`'), 'the closing "} is not part of the body');
    // 2) a reply cut off mid-body (no closing quote or brace)
    const cut = salvagePrArtifact('{"prTitle":"fix: default page to 1","prBody":"## What\\n\\nDefaults the page parameter to 1 when it is missing. Adds a regression te')!;
    assert.strictEqual(cut.prTitle, 'fix: default page to 1'); assert.ok(cut.prBody.endsWith('Adds a regression te'));
    // 3) fenced, fields in the other order
    const rev = salvagePrArtifact('```json\n{"prBody":"## Summary\\n\\nAdds a "health" route and its test.","prTitle":"feat: health route"}\n```')!;
    assert.strictEqual(rev.prTitle, 'feat: health route'); assert.strictEqual(rev.prBody, '## Summary\n\nAdds a "health" route and its test.');
    // 4) nothing recoverable → still null (the stage fails honestly)
    assert.strictEqual(salvagePrArtifact('I could not write a description.'), null);
    assert.strictEqual(salvagePrArtifact('{"prTitle":"x","prBody":""}'), null);
});

it('json-repair: handles ```json fences, surrounding prose, and trailing commas', async () => {
    const v = parseJsonLoose<any>('Here you go:\n```json\n{"a":1,"b":[1,2,],}\n```\nthanks');
    assert.ok(v && v.a === 1 && Array.isArray(v.b) && v.b.length === 2, 'fenced + trailing-comma JSON parses');
});
it('openai-compat: tool-call parity sanitizer pads missing results + drops orphans', async () => {
    const msgs: any = [
        { role: 'system', content: 's' },
        { role: 'assistant', content: null, tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'code.read', arguments: '{}' } },
            { id: 'c2', type: 'function', function: { name: 'code.search', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },          // c2 result MISSING (gated/truncated)
        { role: 'user', content: 'next' },
        { role: 'tool', tool_call_id: 'orphan', content: 'x' },       // orphan → must be dropped
    ];
    const out = sanitizeConversation(msgs);
    const userIdx = out.findIndex((m) => m.role === 'user');
    const toolsBefore = out.slice(0, userIdx).filter((m) => m.role === 'tool').map((m) => m.tool_call_id).sort();
    assert.deepStrictEqual(toolsBefore, ['c1', 'c2'], 'both tool_calls answered before the next user turn (c2 padded)');
    assert.ok(!out.some((m) => m.role === 'tool' && m.tool_call_id === 'orphan'), 'orphan tool message dropped');
});
it('openai-compat: dotted tool names are sanitized to the required pattern', async () => {
    assert.strictEqual(sanitizeToolName('code.search'), 'code_search');
    assert.ok(/^[a-zA-Z0-9_-]+$/.test(sanitizeToolName('feature.history')), 'matches ^[a-zA-Z0-9_-]+$');
});

// ── Postgres persistence (real SQL via in-process pg-mem; same code runs on OCI Postgres) ───────
it('postgres store: tenant isolation + persistence round-trip through real SQL (pg-mem)', async () => {
    const pg = newDb().adapters.createPg();
    const store = new PostgresDataStore(new pg.Pool());
    await store.init();
    const a = await onboardTenant(store, { slug: 'acme-pg', name: 'Acme', ownerEmail: 'o@acme.com' });
    const b = await onboardTenant(store, { slug: 'globex-pg', name: 'Globex', ownerEmail: 'o@globex.com' });
    const instA = await connectInstallation(a.ctx, { installationId: 9911, accountLogin: 'acme' });
    const repoA = await whitelistRepo(a.ctx, { installationId: instA.id, fullName: 'acme/app', defaultBranch: 'main' });
    const wiA = await a.ctx.createWorkItem({ repoId: repoA.id, title: 'x', rawRequest: 'x', createdBy: a.owner.id });
    // cross-tenant isolation enforced by the SQL WHERE tenant_id filter
    assert.strictEqual(await b.ctx.getWorkItem(wiA.id), null, 'cross-tenant work item read is null');
    assert.strictEqual(await b.ctx.getRepo(repoA.id), null, 'cross-tenant repo read is null');
    assert.ok(await a.ctx.getWorkItem(wiA.id), 'A reads its own back from SQL');
    assert.strictEqual(await store.getTenantBySlug('acme-pg').then((t) => t?.id), a.tenant.id, 'getTenantBySlug');
    // run + event persistence (jsonb round-trip + ordering)
    const run = await a.ctx.createRun({ workItemId: wiA.id, state: 'queued', costTokens: 0 });
    await a.ctx.appendEvent({ runId: run.id, seq: 0, ts: new Date().toISOString(), type: 'run.started' });
    await a.ctx.appendEvent({ runId: run.id, seq: 1, ts: new Date().toISOString(), type: 'stage_start', payload: { stage: 'prd' } });
    const evs = await a.ctx.listEvents(run.id);
    assert.strictEqual(evs.length, 2, 'events persisted + ordered');
    assert.strictEqual((evs[1].payload as any)?.stage, 'prd', 'jsonb payload round-trips');
    // secret upsert keeps a single row per (tenant,name)
    await store.putSecret({ tenantId: a.tenant.id, name: 'K', ciphertext: 'c1' } as any);
    await store.putSecret({ tenantId: a.tenant.id, name: 'K', ciphertext: 'c2' } as any);
    assert.strictEqual((await store.listSecrets(a.tenant.id)).length, 1, 'secret upsert kept one row');
    // compare-and-swap through the real SQL: a stale version is refused, the right one wins once, readers never see _v
    await store.docPut(a.tenant.id, 'credits', 'wallet', { balance: 5 });
    assert.deepStrictEqual(await store.docGetV(a.tenant.id, 'credits', 'wallet'), { data: { balance: 5 }, v: 0 });
    assert.strictEqual(await store.docSwap(a.tenant.id, 'credits', 'wallet', 0, { balance: 6, _v: 1 }), true);
    assert.strictEqual(await store.docSwap(a.tenant.id, 'credits', 'wallet', 0, { balance: 99, _v: 1 }), false, 'stale version refused');
    assert.deepStrictEqual(await store.docGet(a.tenant.id, 'credits', 'wallet'), { balance: 6 });
    assert.strictEqual(await store.docSwap(a.tenant.id, 'credits', 'nope', 0, { x: 1 }), false, 'nothing to swap');
    const { docMutate } = await import('../db/store');
    await store.docPut(a.tenant.id, 'credits', 'wallet2', { n: 0 });   // (pg-mem misreports ON CONFLICT DO NOTHING, so the create race is covered by the in-memory test; this exercises the swap SQL)
    await Promise.all(Array.from({ length: 12 }, (_, i) => docMutate<{ n: number }>(store, a.tenant.id, 'credits', 'wallet2', (cur) => ({ n: (cur?.n || 0) + 1 }))));
    assert.deepStrictEqual(await store.docGet(a.tenant.id, 'credits', 'wallet2'), { n: 12 }, 'twelve concurrent increments, none lost');
    // A plain write moves the version on, so a compare-and-swap that read before it cannot overwrite it.
    const before = (await store.docGetV(a.tenant.id, 'credits', 'wallet2'))!.v;
    await store.docPut(a.tenant.id, 'credits', 'wallet2', { n: 99 });
    assert.strictEqual((await store.docGetV(a.tenant.id, 'credits', 'wallet2'))!.v, before + 1);
    assert.strictEqual(await store.docSwap(a.tenant.id, 'credits', 'wallet2', before, { n: 1, _v: before + 1 }), false, 'a stale swap after a plain write is refused');
});

// ── Razorpay billing (signature verification + credits wallet) ──────────────────
it('razorpay: payment + webhook signatures verify; wrong/tampered fail', async () => {
    const secret = 'rzp_secret_test';
    const rp = new RazorpayBilling('rzp_test_x', secret);
    const o = 'order_ABC', p = 'pay_XYZ';
    const good = crypto.createHmac('sha256', secret).update(`${o}|${p}`).digest('hex');
    assert.ok(rp.verifyPaymentSignature(o, p, good), 'valid payment signature verifies');
    const wrong = crypto.createHmac('sha256', 'OTHER').update(`${o}|${p}`).digest('hex');
    assert.ok(!rp.verifyPaymentSignature(o, p, wrong), 'wrong-secret signature fails');
    assert.ok(!rp.verifyPaymentSignature(o, p, 'deadbeef'), 'garbage signature fails');
    const body = '{"event":"payment.captured"}', ws = 'whsec';
    const wsig = crypto.createHmac('sha256', ws).update(body).digest('hex');
    assert.ok(RazorpayBilling.verifyWebhookSignature(body, wsig, ws), 'webhook signature verifies');
    assert.ok(!RazorpayBilling.verifyWebhookSignature(body + 'x', wsig, ws), 'tampered webhook body fails');
});
it('credits ledger: top-up, debit per run, floors at zero', async () => {
    const l = new InMemoryCreditsLedger();
    assert.strictEqual(await l.balance('t1'), 0);
    assert.strictEqual(await l.credit('t1', 5000, 'pay_1'), 5000, 'top-up credits');
    assert.strictEqual(await l.debit('t1', 1200, 'run_1'), 3800, 'run debits credits');
    assert.strictEqual(await l.debit('t1', 999999, 'run_2'), 0, 'balance floors at 0');
});
it('credits meter: a run debits the wallet as it burns tokens', async () => {
    const l = new InMemoryCreditsLedger();
    await l.credit('t1', 10000, 'topup');
    const meter = new CreditsMeter(new InMemoryMeter(), l, 0.01); // 1 credit / 100 tokens
    await meter.record({ tenantId: 't1', runId: 'r1', kind: 'tokens', quantity: 50000 } as any);
    await meter.record({ tenantId: 't1', runId: 'r1', kind: 'run', quantity: 1 } as any); // non-token: no debit
    assert.strictEqual(await l.balance('t1'), 9500, 'wallet debited 500 credits for 50k tokens');
    assert.strictEqual((await meter.summary('t1')).tokens, 50000, 'base meter still accounts tokens');
});

// ── auth ──────────────────────────────────────────────────────────────────────
it('password hashing: scrypt round-trips, rejects wrong, rejects < 8 chars', async () => {
    const h = hashPassword('correct-horse');
    assert.ok(h.startsWith('scrypt$'), 'stored format is scrypt$…');
    assert.ok(!h.includes('correct-horse'), 'plaintext never stored');
    assert.ok(verifyPassword('correct-horse', h), 'correct password verifies');
    assert.ok(!verifyPassword('wrong', h), 'wrong password rejected');
    assert.ok(!verifyPassword('correct-horse', undefined), 'missing hash rejected');
    assert.throws(() => hashPassword('short'), /8 characters/, 'short password rejected');
});
it('session token: signs, verifies, rejects tamper + expiry + wrong key', async () => {
    const t = signToken({ sub: 'usr_1', tid: 'ten_1', role: 'owner' }, 3600, 'secretA');
    const c = verifyToken(t, 'secretA'); assert.ok(c && c.tid === 'ten_1' && c.sub === 'usr_1', 'round-trips claims');
    assert.strictEqual(verifyToken(t, 'secretB'), null, 'wrong signing key rejected');
    assert.strictEqual(verifyToken(t.slice(0, -2) + 'xx', 'secretA'), null, 'tampered signature rejected');
    assert.strictEqual(verifyToken(signToken({ sub: 'u', tid: 't', role: 'owner' }, -10, 'secretA'), 'secretA'), null, 'expired token rejected');
    const dt = signToken({ sub: 'u', tid: 't', role: 'owner' }); // default secret, so bearer() can verify it
    assert.ok(bearer('Bearer ' + dt) && !bearer('Basic xyz') && !bearer(undefined), 'bearer parsing');
});
it('signup → login: creates workspace + owner, authenticates, rejects dup + bad creds', async () => {
    process.env.AIDLC_AUTH_SECRET = 'test-auth-secret';
    const store = new InMemoryDataStore();
    const s = await signup(store, { email: 'Owner@Acme.test', password: 'hunter2pw', workspaceName: 'Acme Trading' });
    assert.strictEqual(s.tenant.name, 'Acme Trading'); assert.strictEqual(s.user.role, 'owner');
    assert.strictEqual(s.user.email, 'owner@acme.test', 'email normalised to lowercase');
    assert.ok(!(s.user as any).passwordHash || typeof s.user.passwordHash === 'string');
    const claims = verifyToken(s.token); assert.ok(claims && claims.tid === s.tenant.id, 'token targets the new tenant');
    await assert.rejects(signup(store, { email: 'owner@acme.test', password: 'another1', workspaceName: 'Dup' }), /already exists/, 'duplicate email rejected');
    const l = await login(store, { email: 'owner@acme.test', password: 'hunter2pw' });
    assert.strictEqual(l.tenant.id, s.tenant.id, 'login resolves same workspace');
    await assert.rejects(login(store, { email: 'owner@acme.test', password: 'nope' }), /invalid email or password/, 'bad password rejected generically');
    await assert.rejects(login(store, { email: 'ghost@acme.test', password: 'hunter2pw' }), /invalid email or password/, 'unknown email rejected generically');
});
it('getUserByEmail: global, case-insensitive, unique per tenant membership', async () => {
    const store = new InMemoryDataStore();
    await signup(store, { email: 'a@x.test', password: 'password1', workspaceName: 'Xavier Co' });
    assert.ok(await store.getUserByEmail('A@X.test'), 'case-insensitive lookup');
    assert.strictEqual(await store.getUserByEmail('nobody@x.test'), null, 'unknown email → null');
});

// ── platform tests (HTTP surface, SSO, GitHub App, sandboxes) register themselves ──
import './platform.test';
import './api.test';   // the public API: REST v1, personal access tokens, MCP, OAuth for connectors
import './release.test';   // releases: deploy, verify, roll back, measure (engine-level and unit checks)

void runAll('aidlc-platform');

// ── review loop economics: reviewers see platform-recorded evidence; a redo that does not improve stops the loop ──
it('review loop: reviewers get the commands the stage really ran; a non-improving redo stops; triage redoes at most once', async () => {
    const { Supervisor } = await import('../engine/orchestrator/orchestrator');
    const seen: string[] = []; let critiques = 0, dispatches = 0;
    // A reviewer that never gives a passing grade and never finds the requirement met (the worst case that used to burn every redo).
    const model: any = { id: 'fake', async generate(g: any) {
        const user = String(g.messages?.[0]?.text || ''); seen.push(user);
        if (/"items"/.test(String(g.system))) return { text: JSON.stringify({ items: [{ reqId: 'R1', status: 'partial', evidence: 'not shown' }] }) };
        critiques++; return { text: JSON.stringify({ criteria: [{ name: 'evidence', score: 70, feedback: 'No test output.' }], strengths: '', weaknesses: 'no test output', improvements: ['run the tests'] }) };
    } };
    const dispatcher: any = { isAsync: () => false, async run(_wi: any, stage: string, _brief: string, ctx: any) {
        dispatches++;
        ctx.sink?.emit({ type: 'sandbox.output', level: 'debug', actor: 'worker', stage, stageRunId: ctx.stageRunId, payload: { cmd: 'python -m pytest -q tests/test_place_auto_order.py', exitCode: 0, chunk: '....\n46 passed in 3.21s' } });
        return { kind: 'done', artifact: { diffSummary: 'fixture fixed', rootCause: 'x' }, costTokens: 10 };
    } };
    const sup: any = new Supervisor({ store: {} as any, portsFactory: () => ({ sandbox: { diff: async () => 'diff --git a/x b/x' } }) as any, dispatcher, log: { record() {} } as any, model, criticModel: model, targetRepo: 'acme/x', config: { autoApproveStages: [], maxConcurrentWorkItems: 1 } } as any);
    const tracer: any = { emit() {} };
    const wi: any = { id: 'wi_t', origin: { rawRequest: 'Fix the failing tests' }, triage: {}, requirements: [{ id: 'R1', text: 'Tests pass', mustHave: true, source: 'request' }], sandbox: { sandboxId: 'sb' } };
    // First pass of the stage, as the dispatcher would have run it (so its command is recorded), then the review loop.
    const ctx = sup.ctx({ sandbox: { diff: async () => 'diff --git a/x b/x' } }, tracer, 'wi_t:fix', 'fix');
    await dispatcher.run(wi, 'fix', '', ctx); dispatches = 0;
    await sup.runQuality(wi, 'fix', { diffSummary: 'fixture fixed' }, ctx, tracer);
    assert.ok(seen.some((t) => /PLATFORM-RECORDED EVIDENCE[\s\S]*pytest -q tests\/test_place_auto_order\.py  → exit 0[\s\S]*46 passed/.test(t)), 'the reviewers are shown the real test run and its result');
    assert.strictEqual(dispatches, 1, 'one redo; the second would not have improved anything, so the loop stops (was 2)');
    // Triage: at most one redo, whatever the grade.
    dispatches = 0; critiques = 0;
    await sup.runQuality({ ...wi, requirements: [] }, 'triage', { kind: 'bug' }, sup.ctx({}, tracer, 'wi_t:triage', 'triage'), tracer);
    assert.ok(dispatches <= 1, 'triage is redone at most once');
});

it('agent context: sent append-only so the provider prefix cache hits; shrunk once past the limit, then stable again', async () => {
    const { ContextView, windowForModel } = await import('../engine/runtime/loop');
    const cv = new ContextView();
    const msgs: any[] = [{ role: 'user', text: 'Fix the failing tests' }];
    const big = 'x'.repeat(9000);   // a large tool output (a file read, a test log)
    const sent: string[] = [];
    let slidingMisses = 0, ourMisses = 0, prevWindow = '', prevOurs = '';
    for (let t = 0; t < 40; t++) {
        msgs.push({ role: 'assistant', text: '', toolCalls: [{ id: `c${t}`, name: 'sandbox.run', args: { cmd: `step ${t}` } }] });
        msgs.push({ role: 'tool', toolResult: { callId: `c${t}`, name: 'sandbox.run', ok: true, output: big + t } });
        const ours = JSON.stringify(cv.view(msgs)), win = JSON.stringify(windowForModel(msgs));
        // A turn hits the cache only if the previous request is a prefix of this one (minus its closing bracket).
        if (prevOurs && !ours.startsWith(prevOurs.slice(0, -1))) ourMisses++;
        if (prevWindow && !win.startsWith(prevWindow.slice(0, -1))) slidingMisses++;
        prevOurs = ours; prevWindow = win; sent.push(ours);
    }
    assert.ok(slidingMisses >= 15, `the old sliding window missed the cache on most later turns (${slidingMisses})`);
    assert.ok(ourMisses <= 3, `append-only + checkpoints miss only at a checkpoint (${ourMisses})`);
    assert.ok(Math.max(...sent.map((s) => s.length)) < 200_000, 'and the context stays bounded');
    assert.match(sent[sent.length - 1], /shortened to keep the context small/, 'older outputs became stubs');
    assert.ok(sent[sent.length - 1].includes('x'.repeat(8000) + '39'), 'the newest outputs are kept whole');
});

it('file reads: a line range, never more than 400 lines at once, with a pointer to the rest', async () => {
    const { sandboxReadFile } = await import('../engine/tools/aidlc/contracts');
    const file = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n');
    const ports: any = { sandbox: { readFile: async () => file } };
    const run = async (args: any) => (await (sandboxReadFile as any).run(args, { ports, mode: 'live' })).output;
    const whole = String(await run({ sandboxId: 's', path: 'a.py' }));
    assert.match(whole, /^\[lines 1–400 of 1000\]/); assert.match(whole, /lines 401–1000 not shown/); assert.ok(!whole.includes('line 401\n'));
    const part = String(await run({ sandboxId: 's', path: 'a.py', startLine: 750, endLine: 760 }));
    assert.match(part, /^\[lines 750–760 of 1000\]\nline 750\n/); assert.ok(part.trim().endsWith('not shown (1000 lines in all). Read them with startLine/endLine if you need them.'));
    const small = String(await (async () => { ports.sandbox.readFile = async () => 'a\nb'; return run({ sandboxId: 's', path: 'b.py' }); })());
    assert.strictEqual(small, 'a\nb', 'a small file comes back exactly as it is');
});

it('billing: input served from the provider cache is charged at a tenth — in credits and in stage budgets', async () => {
    const { billableTokens, CACHED_TOKEN_RATE } = await import('../billing/meter');
    assert.strictEqual(CACHED_TOKEN_RATE(), 0.1);
    assert.strictEqual(billableTokens(100_000, 0), 100_000, 'nothing cached: every token');
    assert.strictEqual(billableTokens(100_000, 80_000), 28_000, '80k cached → 80k × 0.1 + 20k');
    assert.strictEqual(billableTokens(1000, 5000), 100, 'cached can never exceed the total');
    process.env.AIDLC_CACHED_TOKEN_RATE = '0.25'; assert.strictEqual(billableTokens(100, 100), 25); delete process.env.AIDLC_CACHED_TOKEN_RATE;
    // The credits meter debits the billable amount, while the usage keeps its true size.
    const { StoreCreditsLedger, CreditsMeter } = await import('../billing/razorpay');
    const store = new InMemoryDataStore(); const ledger = new StoreCreditsLedger(store, 100_000);
    const base = new InMemoryMeter(); const meter = new CreditsMeter(base, ledger, 1);
    await ledger.balance('t');
    await meter.record({ tenantId: 't', runId: 'r1', kind: 'tokens', quantity: 100_000, billable: billableTokens(100_000, 80_000) });
    assert.strictEqual(await ledger.balance('t'), 100_000 - 28_000, 'credits: 28k, not 100k');
    assert.strictEqual((await base.summary('t')).tokens, 100_000, 'usage still shows every token used');
});

it('agent context: big outputs and big written files still stay bounded and mostly cached', async () => {
    const { ContextView } = await import('../engine/runtime/loop');
    for (const [out, arg, maxMiss] of [[30000, 0, 20], [2000, 6000, 8], [100, 8000, 8]] as const) {
        const cv = new ContextView(); const msgs: any[] = [{ role: 'user', text: 'Fix' }]; let prev = '', miss = 0, peak = 0;
        for (let t = 0; t < 60; t++) {
            msgs.push({ role: 'assistant', text: '', toolCalls: [{ id: `c${t}`, name: 'sandbox.writeFile', args: { path: 'a.py', content: 'y'.repeat(arg) + t } }] });
            msgs.push({ role: 'tool', toolResult: { callId: `c${t}`, name: 'sandbox.run', ok: true, output: 'x'.repeat(out) + t } });
            const cur = JSON.stringify(cv.view(msgs)); peak = Math.max(peak, cur.length);
            if (prev && !cur.startsWith(prev.slice(0, -1))) miss++; prev = cur;
        }
        assert.ok(miss <= maxMiss, `outputs ${out}, args ${arg}: ${miss} cache misses in 59 turns`);
        assert.ok(peak < 200_000, `outputs ${out}, args ${arg}: peak ${peak} chars`);
    }
});

it('file edits: exact replace for existing files; a partial read can never be written back over a big file', async () => {
    const { sandboxEditFile, sandboxWriteFile, sandboxReadFile } = await import('../engine/tools/aidlc/contracts');
    const files: Record<string, string> = { 'big.py': Array.from({ length: 900 }, (_, i) => `x${i} = ${i}`).join('\n') + '\n' };
    const ports: any = { sandbox: { readFile: async (_: string, p: string) => { if (!(p in files)) throw new Error('no such file'); return files[p]; }, writeFile: async (_: string, p: string, c: string) => { files[p] = c; return { ok: true }; }, diff: async () => '' } };
    const ctx: any = { ports, mode: 'live' };
    const run = async (t: any, a: any) => (await t.run({ sandboxId: 's', ...a }, ctx)).output;
    const part = await run(sandboxReadFile, { path: 'big.py', startLine: 300, endLine: 310 });
    assert.match(part, /^\[lines 300–310 of 900\]\nx299 = 299\n/);
    assert.match(JSON.stringify(await run(sandboxWriteFile, { path: 'big.py', content: part })), /not part of the file/, 'read notes refused');
    assert.match(JSON.stringify(await run(sandboxWriteFile, { path: 'big.py', content: 'x299 = 299\n' })), /has 900 lines/, 'a big file is not replaced by a fragment');
    assert.strictEqual(files['big.py'].split('\n').length, 901, 'untouched');
    assert.match(JSON.stringify(await run(sandboxEditFile, { path: 'big.py', oldText: '0\n', newText: 'y\n' })), /appears \d+ times/, 'ambiguous → refused');
    assert.deepStrictEqual(await run(sandboxEditFile, { path: 'big.py', oldText: 'x299 = 299\n', newText: 'x299 = 300\n' }), { ok: true, path: 'big.py', replacedLines: 1, withLines: 1 });
    assert.ok(files['big.py'].includes('\nx299 = 300\nx300 = 300\n') && files['big.py'].split('\n').length === 901, 'only that line changed');
    assert.match(JSON.stringify(await run(sandboxEditFile, { path: 'nope.py', oldText: 'a', newText: 'b' })), /does not exist/);
    assert.strictEqual(String(await run(sandboxReadFile, { path: 'big.py' })).startsWith('[lines 1–400 of 900]'), true, 'line count ignores the final newline');
    files['ten.py'] = Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join('\n') + '\n';
    assert.strictEqual(await run(sandboxReadFile, { path: 'ten.py' }), files['ten.py'], 'a small file comes back exactly');
    assert.strictEqual(await run(sandboxReadFile, { path: 'ten.py', startLine: 9, endLine: 3 }), '[lines 9–9 of 10]\nl9\n… lines 10–10 not shown (10 lines in all). Read them with startLine/endLine if you need them.', 'a reversed range reads one line');
});

it('live hub: the last change of a burst is sent; idle workspaces are forgotten; pruning never strands old notices', async () => {
    const { LiveHub } = await import('../http/live');
    const { EventEmitter } = await import('node:events');
    const store = new InMemoryDataStore();
    const fakeRes = () => { const r: any = new EventEmitter(); r.out = [] as string[]; r.writeHead = () => r; r.write = (x: string) => { r.out.push(x); return true; }; r.end = () => r.emit('close'); return r; };
    const hub = new LiveHub(store, 'podA'); const seen: string[] = []; hub.onNotice = (tid, ch) => seen.push(`${tid}:${ch.k}`);
    const res = fakeRes(); hub.subscribe('t1', res);
    hub.publish('t1', 'workitem', 'wi_1'); hub.publish('t1', 'workitem', 'wi_1');   // the second is inside the burst
    const sent = () => res.out.filter((x: string) => x.startsWith('data:')).length;
    assert.strictEqual(sent(), 1, 'first at once');
    await new Promise((r) => setTimeout(r, 500));
    assert.strictEqual(sent(), 2, 'the held-back one follows when the burst ends');
    assert.deepStrictEqual(seen, ['t1:workitem', 't1:workitem'], 'the app hears every notice (it drops cached lists)');
    // Nobody left watching → the hub forgets the workspace (no stale burst on the next visit).
    res.emit('close'); assert.strictEqual(hub.watching('t1'), 0);
    assert.strictEqual((hub as any).lastSeen.has('t1') || (hub as any).seenKeys.has('t1') || (hub as any).started.has('t1'), false);
    // Pruning: 1,200 old notices all go, and only then is the workspace dropped from the index.
    const old = Date.now() - 11 * 60_000;
    for (let i = 0; i < 1200; i++) await store.docPut('t2', 'changes', `${new Date(old).toISOString()}_x_${String(i).padStart(6, '0')}`, { k: 'workitem', at: new Date(old).toISOString() });
    await store.docPut('_platform', 'changes_t', 't2', { at: new Date(old).toISOString() });
    await hub.prune();
    assert.strictEqual((await store.docList('t2', 'changes', { limit: 2000 })).length, 0, 'every old notice removed');
    assert.strictEqual(await store.docGet('_platform', 'changes_t', 't2'), null, 'and then the index entry');
});

it('file edits: a file with Windows line endings is edited in its own endings', async () => {
    const { sandboxEditFile } = await import('../engine/tools/aidlc/contracts');
    const files: Record<string, string> = { 'w.py': 'a = 1\r\nb = 2\r\nc = 3\r\n' };
    const ports: any = { sandbox: { readFile: async (_: string, p: string) => files[p], writeFile: async (_: string, p: string, c: string) => { files[p] = c; return { ok: true }; }, diff: async () => '' } };
    const out = (await (sandboxEditFile as any).run({ sandboxId: 's', path: 'w.py', oldText: 'b = 2\nc = 3\n', newText: 'b = 20\nc = 3\n' }, { ports, mode: 'live' })).output;
    assert.strictEqual(out.ok, true); assert.strictEqual(files['w.py'], 'a = 1\r\nb = 20\r\nc = 3\r\n');
    const del = (await (sandboxEditFile as any).run({ sandboxId: 's', path: 'w.py', oldText: 'a = 1\n', newText: '' }, { ports, mode: 'live' })).output;
    assert.strictEqual(del.withLines, 0); assert.strictEqual(files['w.py'], 'b = 20\r\nc = 3\r\n');
});

it('pages: every inline script in the app\'s pages parses (a syntax error would stop the whole page)', async () => {
    const fs = await import('node:fs'); const path = await import('node:path');
    const dir = path.join(__dirname, '..', 'http');
    for (const f of fs.readdirSync(dir).filter((x: string) => x.endsWith('.html'))) {
        const html = fs.readFileSync(path.join(dir, f), 'utf8');
        const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*type="application\/(?:ld\+)?json")[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
        scripts.forEach((code, i) => { try { new Function(code); } catch (e: any) { assert.fail(`${f} script #${i + 1}: ${e.message}`); } });
    }
});

it('agent loop: a reply cut off at the output limit runs nothing; empty replies are never kept (DeepSeek 400)', async () => {
    const { step, CUT_OFF_NOTE, EMPTY_NOTE } = await import('../engine/runtime/loop');
    const { ScriptedModel } = await import('../engine/model/scripted');
    const { InMemoryDecisionLog } = await import('../engine/stores');
    const { sanitizeConversation } = await import('../engine/model/openai-compat');
    const ran: string[] = [];
    const model = new ScriptedModel([
        { toolCalls: [{ id: 'c1', name: 'sandbox.writeFile', args: {} }], truncated: true, usage: { totalTokens: 30000, outputTokens: 16000 } },   // a big write, cut off
        {},                                                                                                                                         // thinking ate the whole budget
        { text: '{"done":true}' },
    ]);
    const agent: any = { name: 't', persona: 'p', journeys: [], tools: [], grants: {}, limits: { maxTurns: 6, maxToolCalls: 10, maxProposals: 1 } };
    const r: any = await step({ agent, userId: 'u', model, ports: { onTool: (n: string) => ran.push(n) } as any, log: new InMemoryDecisionLog() } as any, [{ role: 'user', text: 'fix it', ts: new Date().toISOString() }], 'run_t');
    assert.strictEqual(r.status, 'done', JSON.stringify(r).slice(0, 300));
    const msgs = r.messages as any[];
    assert.ok(msgs.some((m) => m.role === 'user' && m.text === CUT_OFF_NOTE), 'told it was cut off');
    assert.ok(msgs.some((m) => m.role === 'user' && m.text === EMPTY_NOTE), 'told it was empty');
    assert.ok(!msgs.some((m) => m.role === 'assistant' && m.toolCalls?.some((c: any) => c.id === 'c1')), 'the cut-off call is not kept or run');
    assert.ok(!msgs.some((m) => m.role === 'assistant' && !(m.text || '').trim() && !m.toolCalls?.length), 'no empty assistant message');
    // And a stored history that already has one (from an older run) is cleaned before it is sent.
    const wire = sanitizeConversation([{ role: 'user', content: 'a' }, { role: 'assistant', content: null }, { role: 'user', content: 'b' }] as any);
    assert.deepStrictEqual(wire.map((m: any) => m.role), ['user', 'user']);
});


it('off-peak: DeepSeek peak hours (01–04 and 06–10 UTC on weekdays) and the next cheap moment', async () => {
    const { isPeak, nextOffPeak, peakWindows, OFFPEAK_RATE } = await import('../billing/offpeak');
    const w = peakWindows('1-5@01:00-04:00,06:00-10:00');
    const at = (s: string) => new Date(s);
    assert.strictEqual(isPeak(at('2026-12-16T02:30:00Z'), w), true, 'Wednesday 02:30 UTC');
    assert.strictEqual(isPeak(at('2026-12-16T04:00:00Z'), w), false, 'the window ends at 04:00');
    assert.strictEqual(isPeak(at('2026-12-16T05:15:00Z'), w), false, 'between the windows');
    assert.strictEqual(isPeak(at('2026-12-16T09:59:00Z'), w), true);
    assert.strictEqual(isPeak(at('2026-12-19T02:30:00Z'), w), false, 'Saturday is off-peak all day');
    assert.strictEqual(nextOffPeak(at('2026-12-16T02:30:00Z'), w).toISOString(), '2026-12-16T04:00:00.000Z');
    assert.strictEqual(nextOffPeak(at('2026-12-16T07:00:00Z'), w).toISOString(), '2026-12-16T10:00:00.000Z');
    assert.strictEqual(nextOffPeak(at('2026-12-16T12:00:00Z'), w).toISOString(), '2026-12-16T12:00:00.000Z', 'already off-peak');
    assert.deepStrictEqual(peakWindows('none'), []);
    const night = peakWindows('5@22:00-02:00');   // Friday night into Saturday
    assert.strictEqual(isPeak(at('2026-12-18T23:00:00Z'), night), true); assert.strictEqual(isPeak(at('2026-12-19T01:30:00Z'), night), true);
    assert.strictEqual(nextOffPeak(at('2026-12-18T23:00:00Z'), night).toISOString(), '2026-12-19T02:00:00.000Z');
    assert.strictEqual(OFFPEAK_RATE(), 0.5);
    const { offpeakDates } = await import('../billing/offpeak');
    assert.strictEqual(isPeak(at('2027-02-08T02:30:00Z'), w), false, 'Spring Festival 2027 (a Monday) is off-peak all day');
    assert.strictEqual(isPeak(at('2027-02-15T02:30:00Z'), w), true, 'the Monday after is peak again');
    assert.strictEqual(offpeakDates().size, 3 + 9 + 3 + 5 + 1 + 1 + 7, 'the 2027 list: 29 days');
    assert.strictEqual(offpeakDates('2027-02-30').size, 0, 'an impossible date is ignored, not moved to March');
});

it('batch embeddings: a large backfill goes to the provider Batch API (half price), lands when the job succeeds, falls back when it fails', async () => {
    const http = await import('node:http');
    const st: any = { uploads: [] as string[], jobs: {} as Record<string, string>, out: '' };
    const srv = http.createServer(async (req, res) => {
        const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer); const body = Buffer.concat(chunks).toString('utf8');
        const j = (code: number, o: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (req.method === 'POST' && req.url === '/v1/files') { st.uploads.push(body); return j(200, { id: `file_${st.uploads.length}` }); }
        const cx = /^\/v1\/batch\/jobs\/(.+)\/cancel$/.exec(req.url || ''); if (req.method === 'POST' && cx) { (st.cancelled ||= []).push(cx[1]); st.jobs[cx[1]] = 'CANCELLED'; return j(200, { id: cx[1], status: 'CANCELLATION_REQUESTED' }); }
        if (req.method === 'POST' && req.url === '/v1/batch/jobs') { const id = `job_${Object.keys(st.jobs).length + 1}`; st.jobs[id] = 'QUEUED'; st.lastBody = JSON.parse(body); return j(200, { id, status: 'QUEUED' }); }
        const g = /^\/v1\/batch\/jobs\/(.+)$/.exec(req.url || ''); if (g && g[1] === st.missing) return j(404, { message: 'not found' }); if (g) return j(200, { id: g[1], status: st.jobs[g[1]], output_file: 'out_1' });
        if (req.url === '/v1/files/out_1/content') { res.writeHead(200); return res.end(st.out); }
        if (req.url === '/v1/embeddings') { const b = JSON.parse(body); return j(200, { data: b.input.map((_: unknown, index: number) => ({ index, embedding: Array.from({ length: 256 }, (_x, k) => (k % 7) / 7) })) }); }
        j(404, {});
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as any).port;
    const keep = { ...process.env };
    Object.assign(process.env, { AIDLC_EMBEDDINGS_API_KEY: 'k-test', AIDLC_EMBEDDINGS_BASE_URL: `http://127.0.0.1:${port}/v1`, AIDLC_EMBEDDINGS_MODEL: 'codestral-embed', AIDLC_EMBEDDINGS_DIALECT: 'mistral', AIDLC_EMBED_BATCH_MIN: '3' });
    try {
        const { clearSettingsCache } = await import('../config/secrets'); clearSettingsCache?.();
        const { syncVectors, pollEmbedBatches, CONTEXT_VEC_DOC, EMBED_BATCH_DOC } = await import('../context/embed');
        const store = new InMemoryDataStore();
        const files = (n: number, tag = 'a') => Array.from({ length: n }, (_, i) => ({ path: `src/f${i}.ts`, blob: `${tag}${i}`, lang: 'ts', summary: `file ${i}`, symbols: [`f${i}`] })) as any;
        const r = await syncVectors(store, 't1', 'r1', { files: files(70) });
        assert.strictEqual((r as any).batched, 70, 'sent as a batch');
        assert.strictEqual(st.uploads.length, 1); assert.match(st.uploads[0], /name="purpose"\r\n\r\nbatch/); assert.strictEqual(st.uploads[0].split('"custom_id"').length - 1, 2, '70 texts → 2 requests of up to 64');
        assert.deepStrictEqual([st.lastBody.endpoint, st.lastBody.model], ['/v1/embeddings', 'codestral-embed']);
        assert.deepStrictEqual(Object.keys(((await store.docGet('t1', CONTEXT_VEC_DOC, 'r1')) as any).vecs), [], 'nothing yet');
        assert.deepStrictEqual(await pollEmbedBatches(store), { applied: 0, pending: 1, failed: 0 }, 'still queued');
        const vec = Array.from({ length: 256 }, (_x, k) => k / 256);
        st.out = [0, 1].map((n) => JSON.stringify({ id: 'b', custom_id: String(n), response: { status_code: 200, body: { data: Array.from({ length: n ? 6 : 64 }, (_y, index) => ({ index, embedding: vec })) } }, error: null })).join('\n');
        st.jobs.job_1 = 'SUCCESS';
        assert.deepStrictEqual(await pollEmbedBatches(store), { applied: 1, pending: 0, failed: 0 });
        assert.strictEqual(Object.keys(((await store.docGet('t1', CONTEXT_VEC_DOC, 'r1')) as any).vecs).length, 70, 'all vectors landed');
        assert.strictEqual(((await store.docGet('t1', EMBED_BATCH_DOC, 'r1')) as any)?.jobId || '', '', 'the job is retired');
        assert.strictEqual((await store.docList('_platform', 'embed_batch_t', { limit: 50 })).some((x: any) => x.key === 't1/r1'), false);
        // A failed job is dropped (the next index pass embeds those files the ordinary way).
        await syncVectors(store, 't1', 'r2', { files: files(5, 'b') }); st.jobs.job_2 = 'FAILED';
        assert.deepStrictEqual(await pollEmbedBatches(store), { applied: 0, pending: 0, failed: 1 });
        // Indexing again while a batch is pending does not pay for the same files twice.
        await syncVectors(store, 't1', 'r3', { files: files(5, 'c') });
        const job3 = ((await store.docGet('t1', EMBED_BATCH_DOC, 'r3')) as any).jobId, ups = st.uploads.length;
        const again = await syncVectors(store, 't1', 'r3', { files: files(5, 'c') });
        assert.strictEqual(st.uploads.length, ups, 'no second upload'); assert.strictEqual((again as any).embedded, 0);
        // One file changed: only it is embedded now, and the batch's stale copy of it is never applied.
        const changed = files(5, 'c'); changed[0].blob = 'new0';
        const small = await syncVectors(store, 't1', 'r3', { files: changed });
        assert.strictEqual((small as any).embedded, 1, 'only the change, at once'); assert.strictEqual(st.uploads.length, ups);
        const vecNew = ((await store.docGet('t1', CONTEXT_VEC_DOC, 'r3')) as any).vecs['src/f0.ts'];
        st.out = JSON.stringify({ custom_id: '0', response: { status_code: 200, body: { data: Array.from({ length: 5 }, (_y, index) => ({ index, embedding: vec })) } }, error: null });
        st.jobs[job3] = 'SUCCESS';
        await pollEmbedBatches(store);
        const after = ((await store.docGet('t1', CONTEXT_VEC_DOC, 'r3')) as any).vecs;
        assert.deepStrictEqual(after['src/f0.ts'], vecNew, 'the changed file kept its fresh vector'); assert.strictEqual(Object.keys(after).length, 5);
        // A big new backfill replaces a pending batch: the old job is cancelled at the provider (no paying for both).
        await syncVectors(store, 't1', 'r4', { files: files(5, 'e') });
        const job4 = ((await store.docGet('t1', EMBED_BATCH_DOC, 'r4')) as any).jobId;
        await syncVectors(store, 't1', 'r4', { files: files(5, 'f') });
        assert.ok((st.cancelled || []).includes(job4), 'old job cancelled');
        assert.notStrictEqual(((await store.docGet('t1', EMBED_BATCH_DOC, 'r4')) as any).jobId, job4);
        // A batch that finished but was not polled yet is applied by the next pass — never cancelled and paid for again.
        await syncVectors(store, 't1', 'r5', { files: files(5, 'g') });
        const job5 = ((await store.docGet('t1', EMBED_BATCH_DOC, 'r5')) as any).jobId; st.jobs[job5] = 'SUCCESS';
        const ups5 = st.uploads.length, can5 = (st.cancelled || []).length;
        await syncVectors(store, 't1', 'r5', { files: files(5, 'h') });   // a big new change arrives
        assert.strictEqual((st.cancelled || []).length, can5, 'the finished job was not cancelled');
        assert.strictEqual(st.uploads.length, ups5 + 1, 'only the new change was sent');
        // A job the provider no longer knows (another account's key) ends, instead of blocking those files forever.
        await syncVectors(store, 't1', 'r7', { files: files(5, 'k') });
        const job7 = ((await store.docGet('t1', EMBED_BATCH_DOC, 'r7')) as any).jobId; delete st.jobs[job7];
        st.missing = job7;
        assert.strictEqual((await pollEmbedBatches(store)).failed >= 1, true);
        assert.strictEqual(((await store.docGet('t1', EMBED_BATCH_DOC, 'r7')) as any).jobId, '');
        // Retiring an old job never removes a newer batch that replaced it.
        await syncVectors(store, 't1', 'r8', { files: files(5, 'm') });
        const doc8 = (await store.docGet('t1', EMBED_BATCH_DOC, 'r8')) as any;
        await store.docPut('t1', EMBED_BATCH_DOC, 'r8', { ...doc8, jobId: 'job_newer' });
        st.jobs[doc8.jobId] = 'FAILED'; st.jobs.job_newer = 'QUEUED';
        const { pollEmbedBatches: poll2 } = await import('../context/embed');
        await store.docPut('t1', EMBED_BATCH_DOC, 'r8', { ...doc8 });   // the poller reads the old job…
        const realGet = store.docGet.bind(store); let swapped = false;
        (store as any).docGet = async (t: string, k: string, key: string) => { const v = await realGet(t, k, key); if (k === EMBED_BATCH_DOC && key === 'r8' && !swapped && (v as any)?.jobId === doc8.jobId) { swapped = true; await store.docPut('t1', EMBED_BATCH_DOC, 'r8', { ...doc8, jobId: 'job_newer' }); } return v; };
        await poll2(store); (store as any).docGet = realGet;
        assert.strictEqual(((await store.docGet('t1', EMBED_BATCH_DOC, 'r8')) as any).jobId, 'job_newer', '…a newer batch saved meanwhile survives');
        // Another server holding the claim: this one does not submit a second batch.
        await store.docPut('t1', EMBED_BATCH_DOC, 'r6', { claim: 'claim_other', jobId: '', space: 'x', url: '', model: '', chunks: [], submittedAt: new Date().toISOString() });
        const ups6 = st.uploads.length;
        await syncVectors(store, 't1', 'r6', { files: files(5, 'i') });
        assert.strictEqual(st.uploads.length, ups6, 'no duplicate batch while another server submits');
    } finally { for (const k of ['AIDLC_EMBEDDINGS_API_KEY', 'AIDLC_EMBEDDINGS_BASE_URL', 'AIDLC_EMBEDDINGS_MODEL', 'AIDLC_EMBEDDINGS_DIALECT', 'AIDLC_EMBED_BATCH_MIN']) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } srv.close(); }
});
