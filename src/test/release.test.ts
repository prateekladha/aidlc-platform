// Release tests that need no HTTP: the engine's honesty at the Deploy stage (the false greens that are gone), the
// verifier's private-address guard, DORA arithmetic, the measurement verdicts and the missing-permission message.
// The full flow over HTTP (merge → gate → dispatch → verify → analytics, staging, rollback, push, permissions,
// governance) is in platform.test.ts.

import assert from 'node:assert';
import { it } from './harness';
import { Supervisor } from '../engine/orchestrator/orchestrator';
import { InMemoryWorkItemStore } from '../engine/orchestrator/workItemStore.memory';
import type { DeployPort, WorkItem } from '../engine/orchestrator/types';
import { verifyRelease } from '../deploy/verify';
import { doraOf } from '../deploy/dora';
import { judge, overall, linkMetrics } from '../deploy/measure';
import { DeployGitHub, GithubPermissionError } from '../deploy/github';
import { cleanDeployConfig } from '../deploy/config';

/** A Supervisor whose Deploy stage writes a PR body, with a scripted deploy port. The item starts at Deploy (verified green). */
async function atDeploy(deploy: Partial<DeployPort>, o: { autoMerge?: boolean; autoApprove?: boolean } = {}) {
    const store = new InMemoryWorkItemStore();
    const port: DeployPort = { openPr: async () => ({ prUrl: 'https://github.com/acme/app/pull/7' }), merge: async () => ({ merged: false }), trigger: async () => ({ deployRef: '' }), watch: async () => ({ healthy: true }), rollback: async () => ({ rolledBack: false }), ...deploy };
    const ports: any = { deploy: port, sandbox: { teardown: async () => undefined, diff: async () => '' }, feature: { recordChange: async () => undefined, history: async () => null, search: async () => [], upsert: async () => ({}) } };
    const dispatcher = { isAsync: () => false, run: async () => ({ kind: 'done' as const, artifact: { prTitle: 'Add health', prBody: 'Evidence pack' } }) };
    const model: any = { id: 'none', generate: async () => { throw new Error('no model in this test'); } };
    const sup = new Supervisor({ store, portsFactory: () => ports, dispatcher, log: { record() { /* none */ } } as any, model, targetRepo: 'acme/app', qualityOn: false,
        config: { autoApproveStages: o.autoApprove ? ['deploy'] : [], maxConcurrentWorkItems: 5, autoMerge: o.autoMerge } });
    const wi = await store.create({ title: 'Add health', status: { stage: 'deploy', state: 'pending' }, origin: { requester: 'a', channel: 'api', rawRequest: 'Add a health endpoint' }, trace: { perStageCost: {} }, artifacts: { gcsRefs: [] },
        dev: { workerRunId: 'w', worktree: '/x', branch: 'aidlc/sbx_1', diffSummary: 'adds /health', filesTouched: ['a.py'] }, tests: { functional: { passed: 1, failed: 0 }, visual: { diffRefs: [], regressions: 0 }, lighthouse: {}, verdict: 'green', attempts: 0 } } as Omit<WorkItem, 'id' | 'createdAt' | 'updatedAt'>);
    return { sup, store, wid: wi.id };
}

it('deploy (engine): a failed push or an unconfirmed pull request fails the stage with its reason — it never opens a gate over a placeholder', async () => {
    for (const openPr of [async () => { throw new Error('could not push the work branch aidlc/sbx_1: remote rejected'); }, async () => ({ prUrl: 'push-failed://aidlc/sbx_1 :: denied' }), async () => ({ prUrl: 'pr-open-unconfirmed://aidlc/sbx_1' })]) {
        const { sup, wid } = await atDeploy({ openPr });
        const wi = await sup.advance(wid);
        assert.strictEqual(wi.status.state, 'failed', 'the Deploy stage failed'); assert.strictEqual(wi.gate ?? null, null, 'no gate was opened');
        assert.ok(!wi.deploy?.prUrl, 'no placeholder link was recorded as the pull request');
    }
});

it('deploy (engine): auto-merge is honest — a merge that did not happen holds at the merge gate, a red post-merge check fails, a real merge keeps the deploy record', async () => {
    // 1) the merge did not happen (e.g. the stub port): NOT green, no "merge-skipped" pass — it waits for a person's merge.
    let t = await atDeploy({ merge: async () => ({ merged: false }) }, { autoMerge: true });
    let wi = await t.sup.advance(t.wid);
    assert.strictEqual(wi.gate?.kind, 'pr_approval');
    wi = await t.sup.decideGate(t.wid, 'approve', undefined, 'lead@acme.test');
    assert.strictEqual(wi.status.state, 'awaiting_gate'); assert.strictEqual(wi.gate?.kind, 'merge_confirmation'); assert.match(wi.gate!.summary, /Auto-merge did not merge/);
    assert.ok(!wi.deploy?.mergedBy && !wi.deploy?.mergedAt, 'nothing is recorded as merged');
    // 2) merged, but the merge commit's checks are red: the stage FAILS (a rollback was attempted) — never green.
    t = await atDeploy({ merge: async () => ({ merged: true }), trigger: async () => ({ deployRef: 'm3rg3' }), watch: async () => ({ healthy: false, logsRef: 'ci://red' }), rollback: async () => ({ rolledBack: true }) }, { autoMerge: true });
    await t.sup.advance(t.wid); wi = await t.sup.decideGate(t.wid, 'approve', undefined, 'lead@acme.test');
    assert.strictEqual(wi.status.state, 'failed'); assert.strictEqual(wi.deploy?.postDeploy?.verdict, 'red'); assert.strictEqual(wi.deploy?.rolledBack, true);
    // 3) merged for real: green, and the record written by the merge is the one kept (approver, PR and merge all there).
    t = await atDeploy({ merge: async () => ({ merged: true }) }, { autoMerge: true });
    await t.sup.advance(t.wid); wi = await t.sup.decideGate(t.wid, 'approve', undefined, 'lead@acme.test');
    assert.strictEqual(wi.status.state, 'passed');
    assert.deepStrictEqual([wi.deploy?.prUrl, wi.deploy?.approvedBy, wi.deploy?.mergedBy], ['https://github.com/acme/app/pull/7', 'lead@acme.test', 'aidlc (auto-merge)']);
    assert.ok(wi.deploy?.mergedAt);
    // 4) a person's "I merged it" at the merge gate records the merge on the CURRENT record (not a stale copy).
    t = await atDeploy({});
    await t.sup.advance(t.wid); await t.sup.decideGate(t.wid, 'approve', undefined, 'lead@acme.test');
    await t.store.update(t.wid, { deploy: { ...(await t.store.get(t.wid))!.deploy!, reviewers: ['rev'] } });
    wi = await t.sup.decideGate(t.wid, 'approve', undefined, 'merger@acme.test');
    assert.strictEqual(wi.status.state, 'passed'); assert.deepStrictEqual(wi.deploy?.reviewers, ['rev'], 'what changed meanwhile is kept'); assert.strictEqual(wi.deploy?.mergedBy, 'merger@acme.test');
});

it('verifier: a health or smoke URL on a private network is refused (never fetched) — the verdict is inconclusive, never a pass', async () => {
    let fetched = 0;
    const f: typeof fetch = (async () => { fetched++; return new Response('ok', { status: 200 }); }) as any;
    const v = await verifyRelease({ deployOk: true, deployDetail: 'run ok', config: { healthUrl: 'https://10.0.0.5/health', smoke: [{ url: 'https://169.254.169.254/latest/meta-data', expect: 200 }] }, final: true, fetch: f });
    assert.strictEqual(fetched, 0, 'nothing on a private address was fetched');
    assert.strictEqual(v.verdict, 'inconclusive');
    assert.ok(v.checks.filter((c) => c.name !== 'Deploy run').every((c) => c.ok === null && /private network/.test(c.detail)));
    // No health checks at all: inconclusive too (a successful run alone is not verification).
    assert.strictEqual((await verifyRelease({ deployOk: true, deployDetail: 'run ok', config: { smoke: [] }, final: true, fetch: f })).verdict, 'inconclusive');
    // A failed deploy run is a fail whatever else happens.
    assert.strictEqual((await verifyRelease({ deployOk: false, deployDetail: 'run failed', config: { smoke: [] }, final: false, fetch: f })).verdict, 'fail');
    // Saving such a URL is refused with the reason.
    await assert.rejects(() => cleanDeployConfig({ target: 'workflow', workflow: { file: 'deploy.yml' }, smoke: [{ url: 'https://10.0.0.5/health', expect: 200 }] }, []), /private network/);
    await assert.rejects(() => cleanDeployConfig({ target: 'workflow', workflow: { file: '../../evil' } }, []), /deploy workflow file/);
});

it('DORA: deployment frequency, lead time, change failure rate and time to restore come from release records only', async () => {
    const now = Date.parse('2026-12-19T12:00:00Z');
    const rel = (deployedAt: string, status: string, rollbackEnd?: string): any => ({ envs: [{ name: 'production', status, deployedAt, endedAt: deployedAt }], rollbacks: rollbackEnd ? [{ environment: 'production', state: 'done', endedAt: rollbackEnd }] : [] });
    const d = doraOf([
        { createdAt: '2026-12-10T12:00:00Z', release: rel('2026-12-11T12:00:00Z', 'verified') },                          // 24 h lead time
        { createdAt: '2026-12-12T12:00:00Z', release: rel('2026-12-12T18:00:00Z', 'rolled_back', '2026-12-12T19:30:00Z') }, // 6 h, failed, restored in 1.5 h
        { createdAt: '2026-12-13T00:00:00Z', release: { envs: [{ name: 'production', status: 'awaiting_approval' }], rollbacks: [] } as any }, // never deployed
        { createdAt: '2026-10-01T00:00:00Z', release: rel('2026-10-02T00:00:00Z', 'verified') },                           // older than 30 days
        { createdAt: '2026-12-01T00:00:00Z', release: null },
    ], now);
    assert.strictEqual(d.productionDeploys, 3); assert.strictEqual(d.deploysLast30d, 2); assert.strictEqual(d.deploysPerWeek, 0.5);
    assert.strictEqual(d.leadTimeHours, 24); assert.strictEqual(d.changeFailureRate, 33); assert.strictEqual(d.timeToRestoreHours, 1.5);
    assert.strictEqual(doraOf([]).deploysPerWeek, null, 'no deploys: no numbers made up');
});

it('analytics measurement: baseline vs after decides improved / no change / regressed / not enough data, in the metric\'s own direction', async () => {
    const r = '2026-12-10T00:00:00Z', until = '2026-12-17T00:00:00Z';
    const m = (points: Array<[string, number]>, goodWhen: 'above' | 'below' = 'above', target?: number) => ({ name: 'x', goodWhen, target, points: points.map(([at, value]) => ({ at, value })) });
    assert.strictEqual(judge(m([['2026-12-11T00:00:00Z', 110]]), 100, r, until).verdict, 'improved');
    assert.strictEqual(judge(m([['2026-12-11T00:00:00Z', 101]]), 100, r, until).verdict, 'no_change', 'within 2 % is no change');
    assert.strictEqual(judge(m([['2026-12-11T00:00:00Z', 110]], 'below'), 100, r, until).verdict, 'regressed', 'up is bad for a latency');
    assert.strictEqual(judge(m([['2026-12-18T00:00:00Z', 110]]), 100, r, until).verdict, 'not_enough_data', 'readings after the window do not count');
    const off = judge(m([['2026-12-11T00:00:00Z', 105]], 'above', 120), 100, r, until);
    assert.deepStrictEqual([off.verdict, off.onTarget], ['improved', false]);
    assert.strictEqual(overall([{ verdict: 'improved' }, { verdict: 'regressed' }] as any), 'regressed');
    assert.deepStrictEqual(linkMetrics([{ name: 'signup_rate', feature: 'Onboarding', points: [] }, { name: 'p95_latency', label: 'checkout latency', points: [] }, { name: 'other', points: [] }], { featureKeys: ['onboarding'], successMetric: 'Checkout latency falls below 300ms' }).map((x) => x.name), ['signup_rate', 'p95_latency']);
});

it('github permissions: an installation that has not granted the release permissions gets a clear "grant the new permissions" message, not a stack trace', async () => {
    const f: typeof fetch = (async () => new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), { status: 403 })) as any;
    const gh = new DeployGitHub({ api: 'https://api.github.test', token: 't', repo: 'acme/app', fetch: f });
    await assert.rejects(() => gh.dispatch('deploy.yml', 'main', { sha: 'abc' }), (e: any) => e instanceof GithubPermissionError && /Grant the new permissions in GitHub/.test(e.message) && /Actions: read and write/.test(e.message));
});

// ── races and stale decisions (fresh-review findings, 19 Dec) ────────────────────────────────────────────────
import { InMemoryDataStore } from '../db/store';
import { ReleaseEngine } from '../deploy/release';

function releaseRig(o: { fetch?: any; verifyFetch?: any } = {}) {
    const store = new InMemoryDataStore() as any, dispatches: any[] = [];
    const J = (x: any, s = 200) => new Response(JSON.stringify(x), { status: s });
    const ghFetch: any = o.fetch || (async (url: string, init: any) => {
        const u = String(url); await new Promise((r) => setTimeout(r, 15));
        if (u.includes('/dispatches')) { dispatches.push(JSON.parse(init.body)); return J({ workflow_run_id: dispatches.length, html_url: 'x' }); }
        if (/\/pulls\/\d+$/.test(u)) return J({ merged: true, merge_commit_sha: 'abc1234567', node_id: 'n', state: 'closed' });
        if (u.includes('/actions/runs/')) return J({ id: 1, status: 'in_progress' });
        if (u.includes('/commits/')) return J({ parents: [{ sha: 'p' }] });
        if (u.includes('/compare/')) return J({ files: [] });
        return J({});
    });
    const gh = () => new DeployGitHub({ api: 'https://api.github.test', token: 't', repo: 'acme/app', fetch: ghFetch });
    const mk = (verifyFetch?: any) => new ReleaseEngine({ store, github: async () => gh(), repo: async () => ({ id: 'r1', fullName: 'acme/app', defaultBranch: 'main' }),
        workItem: async () => ({ id: 'wi_1', repoId: 'r1', createdAt: new Date().toISOString(), title: 'x' }),
        audit: async () => undefined, publish: () => undefined, busy: async () => false, metrics: async () => [], secret: async () => null, fetch: verifyFetch });
    return { store, dispatches, mk };
}

it('release: two approvals at once deploy once; the loser is told the gate was already decided', async () => {
    const { store, dispatches, mk } = releaseRig(); const rel = mk();
    await store.docPut('t1', 'deploy_config', 'r1', { target: 'workflow', workflow: { file: 'deploy.yml', shaInput: 'sha', envInput: 'environment' }, environments: ['production'], smoke: [], windowMinutes: 15, measureDays: 7, approverGroups: [] });
    await store.docPut('t1', 'engine', 'wi_1', { status: { stage: 'deploy', state: 'passed' }, deploy: { prUrl: 'https://github.com/acme/app/pull/7', mergedAt: '2026-01-01' } });
    await rel.afterStep('t1', 'wi_1');
    assert.strictEqual((await store.docGet('t1', 'engine', 'wi_1')).gate.kind, 'deploy_approval');
    const r = await Promise.all([rel.decide('t1', 'wi_1', 'deploy_approval', 'approve', { id: 'u1', email: 'a@x', role: 'owner' }), rel.decide('t1', 'wi_1', 'deploy_approval', 'approve', { id: 'u2', email: 'b@x', role: 'owner' })]);
    assert.deepStrictEqual(r.map((x) => x.status).sort(), [202, 409]);
    assert.strictEqual(dispatches.length, 1, 'one production deploy');
});

it('release: a pull request link naming another repository is never deployed', async () => {
    const { store, dispatches, mk } = releaseRig(); const rel = mk();
    await store.docPut('t1', 'deploy_config', 'r1', { target: 'workflow', workflow: { file: 'deploy.yml' }, environments: ['production'], smoke: [], windowMinutes: 15, measureDays: 7, approverGroups: [] });
    await store.docPut('t1', 'engine', 'wi_1', { status: { stage: 'deploy', state: 'passed' }, deploy: { prUrl: 'https://github.com/someone/else/pull/7', mergedAt: '2026-01-01' } });
    await rel.afterStep('t1', 'wi_1');
    const e = await store.docGet('t1', 'engine', 'wi_1');
    assert.strictEqual(e.release.state, 'blocked'); assert.match(e.release.note, /not in acme\/app/); assert.strictEqual(dispatches.length, 0);
});

it('release: two servers finishing verification at once never turn a failure into "verified"', async () => {
    process.env.AIDLC_METRICS_ALLOW_HOSTS = 'app.example:443,app.example';
    try {
        const { store, mk } = releaseRig();
        const slow = (status: number, delay: number) => (async () => { await new Promise((r) => setTimeout(r, delay)); return new Response('', { status }); }) as any;
        const old = new Date(Date.now() - 3600e3).toISOString();
        await store.docPut('t1', 'engine', 'wi_1', { prd: { successMetric: 'x' }, status: { stage: 'deploy', state: 'releasing' }, deploy: { mergedAt: 'm' },
            release: { target: 'workflow', repo: 'acme/app', state: 'production', mergeSha: 'abc', createdAt: old, envs: [{ name: 'production', sha: 'abc', status: 'verifying', deployedAt: old, verifyStartedAt: old, verification: { verdict: 'inconclusive', checks: [{ name: 'Deploy run', ok: true, detail: 'ok' }] } }], rollbacks: [], lastGood: { production: 'prev' },
                config: { target: 'workflow', windowMinutes: 15, healthUrl: 'https://app.example/health', smoke: [], workflow: { file: 'deploy.yml' } } } });
        await Promise.all([mk(slow(500, 5)).reconcile('t1', 'wi_1'), mk(slow(200, 60)).reconcile('t1', 'wi_1')]);
        const e = await store.docGet('t1', 'engine', 'wi_1');
        assert.notStrictEqual(e.release.envs[0].status === 'verified' && e.gate?.kind === 'rollback', true, 'never both');
        assert.strictEqual(e.release.envs[0].status, 'failed', 'the failing probe decided it (the other server held no lease)');
        assert.ok(!(await store.docGet('t1', 'release_history', 'r1')), 'the bad commit is never recorded as good');
    } finally { delete process.env.AIDLC_METRICS_ALLOW_HOSTS; }
});

it('verifier: an unknown deploy outcome is never a pass, even when the health URL answers', async () => {
    process.env.AIDLC_METRICS_ALLOW_HOSTS = 'app.example:443,app.example';
    try {
        const v = await verifyRelease({ deployOk: null, deployDetail: 'GitOps merged', config: { healthUrl: 'https://app.example/health', smoke: [] }, final: true, fetch: (async () => new Response('', { status: 200 })) as any });
        assert.strictEqual(v.verdict, 'inconclusive');
    } finally { delete process.env.AIDLC_METRICS_ALLOW_HOSTS; }
});

it('pinned fetch: the DNS answer fits Node 20+ (a list) and older callers; an invalid status fails the check instead of crashing', async () => {
    const { pinnedLookup, toResponse } = await import('../net/public-url');
    const look = pinnedLookup('93.184.216.34', 4);
    await new Promise<void>((ok) => look('example.com', { all: true }, (err: any, list: any) => { assert.strictEqual(err, null); assert.deepStrictEqual(list, [{ address: '93.184.216.34', family: 4 }]); ok(); }));
    await new Promise<void>((ok) => look('example.com', { family: 4 }, (err: any, addr: any, fam: any) => { assert.deepStrictEqual([err, addr, fam], [null, '93.184.216.34', 4]); ok(); }));
    // Node's real https client accepts it (this is the path production takes): it connects to the pinned address.
    const https = await import('node:https'), net = await import('node:net');
    const srv = net.createServer((c) => c.end()); await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as any).port;
    const err: any = await new Promise((ok) => { const rq = https.get({ host: 'pinned.test', servername: 'pinned.test', port, path: '/', lookup: pinnedLookup('127.0.0.1', 4) as any, timeout: 3000 }, () => ok(null)); rq.on('error', ok); });
    srv.close();
    assert.ok(err && err.code !== 'ERR_INVALID_IP_ADDRESS' && !/Invalid IP address/.test(String(err.message)), `it reached the pinned address (${err?.code || err?.message})`);
    for (const st of [999, 101, 103, 0]) assert.strictEqual(toResponse(st, {}, Buffer.from('x')), null, `status ${st}`);
    assert.strictEqual(toResponse(205, {}, Buffer.from('x'))!.status, 205);
    assert.strictEqual(toResponse(200, { 'content-type': 'text/plain' }, Buffer.from('ok'))!.status, 200);
});

it('release: Hold after an Authorize won does nothing; two rollback requests open one gate; a console rollback of a failed release is allowed', async () => {
    const { store, dispatches, mk } = releaseRig(); const rel = mk();
    await store.docPut('t1', 'deploy_config', 'r1', { target: 'workflow', workflow: { file: 'deploy.yml' }, environments: ['production'], smoke: [], windowMinutes: 15, measureDays: 7, approverGroups: [] });
    await store.docPut('t1', 'engine', 'wi_1', { status: { stage: 'deploy', state: 'passed' }, deploy: { prUrl: 'https://github.com/acme/app/pull/7', mergedAt: '2026-01-01' } });
    await rel.afterStep('t1', 'wi_1');
    const A = { id: 'u1', email: 'a@x', role: 'owner' }, B = { id: 'u2', email: 'b@x', role: 'owner' };
    const r = await Promise.all([rel.decide('t1', 'wi_1', 'deploy_approval', 'approve', A), rel.decide('t1', 'wi_1', 'deploy_approval', 'reject', B)]);
    const e = await store.docGet('t1', 'engine', 'wi_1');
    assert.strictEqual(dispatches.length, r[0].status === 202 ? 1 : 0);
    assert.ok(!(r[0].status === 202 && e.release.envs[0].status === 'held'), 'an authorized deploy is never marked held');
    // A release that failed: its own rollback can be asked for from the console, even though an older release is the last good one.
    await store.docPut('t1', 'release_history', 'r1', { production: { sha: 'old1234', wid: 'wi_0', at: '2025-12-01T00:00:00Z' } });
    await store.docPut('t1', 'engine', 'wi_2', { status: { stage: 'deploy', state: 'failed' }, release: { target: 'workflow', repo: 'acme/app', state: 'failed', mergeSha: 'new5678', createdAt: '2026-01-02T00:00:00Z', rollbacks: [], envs: [{ name: 'production', sha: 'new5678', status: 'failed', deployedAt: '2026-01-02T00:00:00Z' }], config: { target: 'workflow', workflow: { file: 'deploy.yml' }, smoke: [] } } });
    const rel2 = new ReleaseEngine({ store, github: async () => { throw new Error('unused'); }, repo: async () => ({ id: 'r1', fullName: 'acme/app', defaultBranch: 'main' }), workItem: async () => ({ id: 'wi_2', repoId: 'r1', createdAt: '', title: 'x' }),
        audit: async () => undefined, publish: () => undefined, busy: async () => false, metrics: async () => [], secret: async () => null });
    const two = await Promise.all([rel2.requestRollback('t1', 'wi_2', A), rel2.requestRollback('t1', 'wi_2', B)]);
    assert.deepStrictEqual(two.map((x) => x.status).sort(), [200, 409], 'one rollback gate, the other told it is in progress');
    const g = (await store.docGet('t1', 'engine', 'wi_2')).gate;
    assert.strictEqual(g.kind, 'rollback'); assert.strictEqual(g.toSha, 'old1234', 'back to the last good release');
});

it('live checks: a new endpoint that the site answers with its home page fails verification; the real endpoint passes; unsafe paths are dropped', async () => {
    const { cleanLiveChecks } = await import('../deploy/release');
    assert.deepStrictEqual(cleanLiveChecks([{ path: '/api/ping', expect: 200, contains: '"ok"' }, { path: '//evil.example/x' }, { path: '/../etc' }, { path: 'https://evil.example/' }, { path: '/x', expect: 99 }]), [{ path: '/api/ping', expect: 200, contains: '"ok"' }]);
    process.env.AIDLC_METRICS_ALLOW_HOSTS = 'app.example:443,app.example';
    try {
        const site = (body: string, type = 'text/html') => (async () => new Response(body, { status: 200, headers: { 'content-type': type } })) as any;
        const base = { deployOk: true, deployDetail: 'deployed', config: { healthUrl: 'https://app.example/healthz', smoke: [] }, final: true, liveBase: 'https://app.example', liveChecks: [{ path: '/api/ping', expect: 200, contains: '"ok"' }] };
        const spa = await verifyRelease({ ...base, fetch: site('<!doctype html><title>Home</title>') });
        assert.strictEqual(spa.verdict, 'fail', 'the home page answering 200 is not the endpoint');
        assert.match(spa.checks.find((c) => /this change/.test(c.name))!.detail, /is the change in the app the site serves/);
        const real = await verifyRelease({ ...base, fetch: site('{"ok": true, "service": "x"}', 'application/json') });
        assert.strictEqual(real.verdict, 'pass');
        const noBase = await verifyRelease({ ...base, liveBase: null, fetch: site('{"ok": true}') });
        assert.strictEqual(noBase.verdict, 'inconclusive', 'cannot check without an address: never a silent pass');
    } finally { delete process.env.AIDLC_METRICS_ALLOW_HOSTS; }
});
