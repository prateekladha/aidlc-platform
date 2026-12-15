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

void runAll('aidlc-platform');
