// Scripted engine — a small, deterministic stand-in for the real AIDLC engine, used by tests and the
// offline demo. It keeps the SAME contract the real one does: a durable work-item document (the engine's
// `WorkItem` shape), human gates that hold until someone decides, clarifying questions, conversation,
// revise-and-re-run, requirement deferral — and it resumes from a persisted document in a fresh process.
// No model, no git. Never selected in production.
//
// Markers in the request steer it:  [ask:prd]  ask a clarifying question at PRD
//                                   [hold:dev] stop at a requirements-coverage gate after Dev
//                                   [fail:<stage>] fail that stage
//                                   [pushfail] the work branch cannot be pushed: Deploy fails with the reason
//                                   [metric:<name>] the PRD's success metric names that metric
// Like the real engine it stops once the pull request is merged: the release (deploy → verify → rollback) and the
// Analytics & Observability stage are run by the control plane (src/deploy/release.ts), for both engines alike.

import { pickForStage, DEFAULT_MEMORY_BUDGET } from '../memory/pick';
import { putArtifact } from '../engine/orchestrator/artifacts';
import { briefFor, withFeature, type Spine } from '../context/spine';
import type { RunJob, JobEmit, JobOutput, RunAction } from './job';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();

const PATH = ['triage', 'prd', 'dev', 'testing', 'deploy'] as const;
type FStage = (typeof PATH)[number];
const GATE_KIND: Partial<Record<FStage, string>> = { prd: 'prd_approval', deploy: 'pr_approval' };
const COST: Record<FStage, number> = { triage: 5128, prd: 9100, dev: 21007, testing: 9870, deploy: 3108 };

const HEALTH_DIFF = ['diff --git a/server/routers/health.py b/server/routers/health.py', 'new file mode 100644', 'index 0000000..3b1c9d2', '--- /dev/null', '+++ b/server/routers/health.py', '@@ -0,0 +1,8 @@',
    '+from fastapi import APIRouter', '+', '+router = APIRouter()', '+', '+', '+@router.get("/api/health")', '+def health() -> dict:', '+    return {"status": "ok"}', ''].join('\n');
const MAIN_DIFF = ['diff --git a/server/main.py b/server/main.py', 'index 7a1e0c4..e2b9f31 100644', '--- a/server/main.py', '+++ b/server/main.py', '@@ -66,7 +66,7 @@ app.add_middleware(SessionMiddleware, secret_key=SECRET)',
    ' ', '-from .routers import (alerts, brokers, charts, family, insights,', '+from .routers import (alerts, brokers, charts, family, health, insights,', '                      simulation, stream, support, symbols, trading, watchlist)',
    '@@ -81,3 +81,4 @@ app.include_router(support.router)', ' app.include_router(simulation.router)', ' app.include_router(swing_router.router)', '+app.include_router(health.router)', ''].join('\n');

function newItem(job: RunJob): any {
    return {
        id: `wi_${job.runId.replace(/^run_/, '')}`, title: job.workItem.title, createdAt: now(), updatedAt: now(),
        status: { stage: 'triage', state: 'pending' }, targetRepo: job.repo.fullName,
        origin: { requester: job.workItem.createdBy, channel: 'api', rawRequest: job.workItem.rawRequest },
        trace: { perStageCost: {} }, artifacts: { gcsRefs: [] }, conversation: [], questions: [], requirements: [], quality: {}, coverage: {}, gate: null,
        workflow: { ...(job.workflow || {}) }, rulesApplied: job.rules || [], knowledgeSeen: job.knowledge || null, attachmentsSeen: (job.attachments || []).map((a) => a.name), startBranch: job.startBranch || null, contextSeen: ((given) => ({ hadIndex: !!job.spine, map: given.map.split('\n')[0] || '', relevant: given.hits.map((h) => h.path) }))(briefFor(job.spine || null, `${job.workItem.title}\n${job.workItem.rawRequest}`, 5, job.semanticPaths || [])),
    };
}

/** The scripted engine has no clone to index: it carries a small fixed index forward so the plumbing is exercised. */
function fakeSpine(job: RunJob): Spine {
    const prev = job.spine;
    const files = prev?.files?.length ? prev.files : [
        { path: 'src/api/health.py', blob: 'a1', lang: 'Python', bytes: 120, lines: 6, symbols: ['health'], summary: 'Liveness endpoint' },
        { path: 'src/billing/invoice.py', blob: 'b2', lang: 'Python', bytes: 900, lines: 40, symbols: ['Invoice', 'total'], summary: 'Invoice totals and tax' },
        { path: 'tests/test_health.py', blob: 'c3', lang: 'Python', bytes: 200, lines: 9, symbols: ['test_health'], summary: '' },
    ];
    return { version: 1, repo: job.repo.fullName, commit: 'fake0000', builtAt: new Date().toISOString(), commands: { install: 'pip install -r requirements.txt', test: 'pytest -q' }, docs: [], files,
        stats: { files: files.length, indexed: files.length, bytes: 1220, languages: { Python: files.length }, reused: prev ? files.length : 0, read: prev ? 0 : files.length },
        map: `REPOSITORY MAP — ${job.repo.fullName}\nLanguages: Python (${files.length} files)\nCommands — install: \`pip install -r requirements.txt\` · test: \`pytest -q\``, features: prev?.features };
}

export async function runFakeJob(job: RunJob, emit: JobEmit): Promise<JobOutput> {
    const spine = fakeSpine(job);
    await emit('context.indexed', { files: spine.stats.indexed, reused: spine.stats.reused, read: spine.stats.read, ms: 1, commit: spine.commit });
    if (job.mode === 'index') return { state: 'passed', costTokens: 0, spine };
    const step = Number(process.env.AIDLC_FAKE_STEP_MS) || 350;
    const raw = job.workItem.rawRequest;
    const marker = (k: string): string | undefined => new RegExp(`\\[${k}:(\\w+)\\]`).exec(raw)?.[1];
    const auto = new Set<string>(((job.workflow as any)?.autoApproveStages as string[] | undefined) ?? job.autoApproveStages ?? []);   // like the engine: a per-item list replaces the workspace's
    let wi: any = job.engineItem ? JSON.parse(JSON.stringify(job.engineItem)) : newItem(job);
    let spent = 0;
    const save = async () => { wi.updatedAt = now(); await emit('engine.checkpoint', { item: wi }); };
    const obs = (stage: string, type: string, payload: Record<string, unknown> | null = null, level = 'info') =>
        emit(`obs.${type}`, { type, stage, level, workItemId: wi.id, stageRunId: `${wi.id}:${stage}:r${wi.repairAttempts || 0}`, ts: now(), payload });
    const openGate = async (stage: string, kind: string, summary: string) => {
        wi.gate = { workItemId: wi.id, stage, kind, summary, createdAt: now() };
        wi.status = { stage, state: 'awaiting_gate' };
        await emit('gate_open', { type: 'gate_open', stage, workItemId: wi.id, gate: wi.gate });
        await obs(stage, 'gate.opened', { kind, summary });
        await save();
    };
    const nextOf = (stage: string): string | null => PATH[PATH.indexOf(stage as FStage) + 1] || null;
    const out = (): JobOutput => {
        const st = wi.status.state, done = wi.status.stage === 'deploy' && st === 'passed';
        const state = st === 'awaiting_gate' ? 'awaiting_gate' : st === 'awaiting_input' ? 'awaiting_input' : st === 'failed' ? 'failed' : done ? 'passed' : 'running';
        return { state, costTokens: spent, prUrl: wi.deploy?.prUrl, stage: wi.status.stage, engineItem: wi,
            spine: wi.dev?.filesTouched?.length ? withFeature(spine, { title: job.workItem.title, paths: wi.dev.filesTouched, summary: String(wi.dev.diffSummary || ''), workItemId: wi.id }) : spine,
            inputTokens: Math.round(spent * 0.8), cachedTokens: job.spine ? Math.round(spent * 0.4) : 0 };
    };

    // ── apply the human's action to the document ──
    const a: RunAction = job.action || { type: 'start' };
    if (a.type === 'gate') {
        const g = wi.gate;
        if (!g || wi.status.state !== 'awaiting_gate') return out();
        await emit('gate_decided', { type: 'gate_decided', stage: g.stage, workItemId: wi.id, decision: a.decision, by: a.by });
        await obs(g.stage, 'gate.decided', { decision: a.decision, by: a.by });
        if (g.kind === 'merge_confirmation') {
            if (a.decision !== 'approve') return out();   // still waiting for the merge — hold
            wi.deploy = { ...wi.deploy, mergedBy: a.by, mergedAt: now() }; wi.gate = null; wi.status = { stage: 'deploy', state: 'passed' };
            await obs('deploy', 'stage.passed'); await save(); return out();
        }
        if (a.decision === 'reject') { wi.gate = null; wi.status = { stage: g.stage, state: 'failed' }; await save(); return out(); }
        if (g.kind === 'coverage_review') { wi.gate = null; wi.status = { stage: g.stage, state: 'pending' }; wi._coverageRetried = true; }
        else if (g.kind === 'pr_approval') {
            wi.deploy = { ...wi.deploy, prUrl: wi.deploy?.prUrl || `https://github.com/${job.repo.fullName}/pull/1`, approvedBy: a.by };
            await emit('local.deploy_gate_approve', { note: 'opening the pull request' });
            await emit('obs.pr.opened', { type: 'pr.opened', stage: 'deploy', payload: { prUrl: wi.deploy.prUrl } });   // as the real engine's tracer reports it
            await openGate('deploy', 'merge_confirmation', `PR opened for "${wi.title.slice(0, 60)}" — merge it on GitHub, then confirm here.`);
            return out();
        } else {
            if (g.stage === 'prd') wi.prd = { ...wi.prd, approvedBy: a.by };
            wi.gate = null; wi.status = { stage: nextOf(g.stage)!, state: 'pending' };
        }
    } else if (a.type === 'merged') {
        const g = wi.gate;
        if (!g || wi.status.state !== 'awaiting_gate' || (g.kind !== 'pr_approval' && g.kind !== 'merge_confirmation')) return out();
        await obs(g.stage, 'gate.decided', { decision: 'approve', by: a.by, note: a.note });
        wi.deploy = { ...wi.deploy, ...(g.kind === 'pr_approval' ? { approvedBy: a.by } : {}), mergedBy: a.mergedBy || a.by, mergedAt: now() }; wi.gate = null; wi.status = { stage: 'deploy', state: 'passed' };
        await obs('deploy', 'stage.passed'); await save(); return out();
    } else if (a.type === 'answer') {
        if (wi.status.state !== 'awaiting_input') return out();
        const open = [...wi.questions].reverse().find((r: any) => !r.answeredAt);
        if (open) { open.answers = a.answers; open.answeredAt = now(); open.answeredBy = a.by; }
        await obs(wi.status.stage, 'clarify.answered', { answers: a.answers, by: a.by });
        wi.status = { stage: wi.status.stage, state: 'pending' };
    } else if (a.type === 'message') {
        wi.conversation.push({ role: 'user', stage: wi.status.stage, text: a.text, at: now(), by: a.by });
        await obs(wi.status.stage, 'message', { text: a.text, by: a.by });
        wi.requirements.push({ id: `R${wi.requirements.length + 1}`, text: a.text.slice(0, 160), source: 'conversation', mustHave: true, at: now() });
        wi.gate = null; wi.status = { stage: wi.status.stage, state: 'pending' };
    } else if (a.type === 'revise') {
        if (!PATH.includes(a.stage as FStage)) throw new Error(`unknown stage: ${a.stage}`);
        wi.conversation.push({ role: 'user', stage: a.stage, text: a.text, at: now(), by: a.by });
        await obs(a.stage, 'message', { text: `[revise ${a.stage}] ${a.text}`, by: a.by });
        wi.gate = null; wi.status = { stage: a.stage, state: 'pending' }; wi._revised = (wi._revised || 0) + 1;
    } else if (a.type === 'defer') {
        const r = wi.requirements.find((x: any) => x.id === a.reqId);
        if (!r) throw new Error(`unknown requirement: ${a.reqId}`);
        r.deferral = { approvedBy: a.by, reason: a.reason, at: now() };
        await obs(wi.status.stage, 'requirement.deferred', { reqId: a.reqId, reason: a.reason, by: a.by });
        const cov = wi.coverage?.[wi.status.stage];
        if (cov) { cov.items = cov.items.map((i: any) => (i.reqId === a.reqId ? { ...i, status: 'deferred', evidence: `deferred by a human: ${a.reason}` } : i)); cov.unmet = cov.unmet.filter((x: string) => x !== a.reqId); cov.pass = cov.unmet.length === 0; }
        if (wi.gate?.kind === 'coverage_review' && cov?.pass) { const s = wi.gate.stage; wi.gate = null; wi.status = { stage: nextOf(s)!, state: 'pending' }; }
        else { await save(); return out(); }
    }
    await save();

    // ── advance until a gate, a question, a failure, or the end ──
    for (;;) {
        const stage = wi.status.stage as FStage;
        if (wi.status.state !== 'pending') return out();
        wi.status = { stage, state: 'running' }; await save();
        await emit('stage_start', { type: 'stage_start', stage, workItemId: wi.id });
        { const mem = pickForStage(job.memories, stage, job.memoryBudget ?? DEFAULT_MEMORY_BUDGET); if (mem.notes.length) { await emit('memory_used', { type: 'memory_used', stage, workItemId: wi.id, ids: mem.notes.map((n) => n.id), tokens: mem.tokens }); wi.memoriesSeen = { ...(wi.memoriesSeen || {}), [stage]: mem.notes.map((n) => n.text) }; } }
        await obs(stage, 'stage.started');
        await obs(stage, 'model.turn', { turn: 0, tokens: Math.round(COST[stage] / 3), latencyMs: 1800, text: `Planning ${stage}: reading the request, grounding in the repository, deciding the smallest change that satisfies it.`, toolCalls: ['code.search'] }, 'debug');
        await obs(stage, 'tool.called', { name: 'code.search', args: '{"query":"FastAPI router include_router"}' });
        await obs(stage, 'tool.result', { name: 'code.search', decision: 'EXECUTE', ok: true, durationMs: 41, summary: '3 matches in server/main.py' });
        await sleep(step);

        if (marker('fail') === stage) {
            await emit('error', { type: 'error', stage, workItemId: wi.id, error: `scripted failure in ${stage}` });
            await obs(stage, 'stage.failed', { error: `scripted failure in ${stage}` }, 'error');
            wi.status = { stage, state: 'failed' }; await save();
            throw new Error(`scripted failure in ${stage}`);
        }

        if (stage === 'triage') {
            await emit('local.clone_ready', { repo: job.repo.fullName, auth: job.secrets.GITHUB_TOKEN ? 'token' : 'none' });
            wi.triage = { kind: 'feature', surface: 'be', complexity: 'standard', risk: ['standard'], rationale: 'A new public endpoint with a test: a standard backend feature with no money, auth or data-shape risk.' };
            wi.requirements = [
                { id: 'R1', text: 'Add a GET /api/health endpoint that returns {"status":"ok"} with HTTP 200.', source: 'request', mustHave: true, at: now() },
                { id: 'R2', text: 'Follow the existing route style.', source: 'request', mustHave: true, at: now() },
                { id: 'R3', text: 'Add a regression test.', source: 'request', mustHave: true, at: now() },
            ];
            await obs(stage, 'requirements.extracted', { count: 3 });
        }
        if (stage === 'prd') {
            const asked = wi.questions.some((q: any) => q.stage === 'prd');
            if (marker('ask') === 'prd' && !asked) {
                const questions = ['Should the endpoint require authentication, or stay public for uptime monitors?', 'Is there an existing health route this should replace?'];
                wi.questions.push({ stage, askedAt: now(), questions }); wi.status = { stage, state: 'awaiting_input' };
                await emit('needs_input', { type: 'needs_input', stage, workItemId: wi.id, questions });
                await obs(stage, 'clarify.asked', { questions }); await save();
                return out();
            }
            const notes = wi.conversation.filter((c: any) => c.stage === 'prd' && c.role === 'user').map((c: any) => c.text);
            // Like the real engine: a PRD a person edited is revised from their version, never replaced.
            if (wi.prd?.humanEdits) { const last = notes[notes.length - 1]; wi.prd = { ...wi.prd, acceptanceCriteria: [...(wi.prd.acceptanceCriteria || []), ...(last ? [`THE SYSTEM SHALL ${last}`] : [])] }; }
            else wi.prd = {
                problem: 'Uptime monitors have no cheap, unauthenticated way to check the API is alive.',
                acceptanceCriteria: ['WHEN a client sends GET /api/health, THE SYSTEM SHALL respond 200 with {"status":"ok"}.', 'THE endpoint SHALL require no authentication.', ...notes.map((n: string) => `Human revision: ${n}`), ...(job.rules || []).map((r) => `Workspace rule: ${r}`)],
                outOfScope: ['Deep dependency checks (database, broker).'], designNeed: 'none', riskTier: 'standard',
                successMetric: marker('metric') ? `${marker('metric')} goes up after the release` : 'Uptime monitors report the API healthy', featureKey: 'health-check', featureName: 'Health check',
            };
            wi.featureId = 'health-check';
        }
        if (stage === 'dev') {
            await obs(stage, 'file.written', { path: 'server/routers/health.py', bytes: 131, lines: 9, added: 8, removed: 0, diff: HEALTH_DIFF, files: [{ path: 'server/routers/health.py', added: 8, removed: 0 }] });
            const edit = `cd /work/repos/app && perl -0pi -e 's/insights,/health, insights,/' server/main.py && echo 'app.include_router(health.router)' >> server/main.py`;
            await obs(stage, 'sandbox.command', { cmd: edit });
            await obs(stage, 'sandbox.output', { cmd: edit, exitCode: 0, chunk: '', truncated: false, diff: MAIN_DIFF, files: [{ path: 'server/main.py', added: 2, removed: 1 }] }, 'debug');
            const bad = 'cd /work/repos/app && python -m pytest tests/test_health.py -q';
            await obs(stage, 'sandbox.command', { cmd: bad });
            await obs(stage, 'sandbox.output', { cmd: bad, exitCode: 1, chunk: 'F                                                                        [100%]\nE   assert 404 == 200\n1 failed in 0.21s\n', truncated: false, diff: null, files: [] }, 'warn');
            const good = 'cd /work/repos/app && python -m pytest tests/test_health.py -q 2>&1 | tail -20';
            await obs(stage, 'sandbox.command', { cmd: good });
            await obs(stage, 'sandbox.output', { cmd: good, exitCode: 0, chunk: '.                                                                        [100%]\n1 passed in 0.19s\n', truncated: false, diff: null, files: [] }, 'debug');
            wi.sandbox = { sandboxId: `sbx_${wi.id}`, worktree: `/work/worktrees/sbx_${wi.id}`, branch: `aidlc/sbx_${wi.id}`, repoRoot: '/work/repos/app' };
            wi.dev = { workerRunId: job.runId, worktree: wi.sandbox.worktree, branch: wi.sandbox.branch, diffSummary: 'Adds a public GET /api/health route in its own router, registers it on the app, and adds a regression test.', filesTouched: ['server/routers/health.py', 'server/main.py', 'tests/test_health.py'], diff: HEALTH_DIFF + MAIN_DIFF };
            await obs(stage, 'branch.pushed', { branch: wi.sandbox.branch });
            const held = marker('hold') === 'dev' && !wi._coverageRetried;
            const items = wi.requirements.map((r: any) => (r.deferral ? { reqId: r.id, status: 'deferred', evidence: `deferred by a human: ${r.deferral.reason}` }
                : held && r.id !== 'R1' ? { reqId: r.id, status: 'missing', evidence: 'no matching change found in the diff' } : { reqId: r.id, status: 'met', evidence: 'server/routers/health.py; tests/test_health.py' }));
            const unmet = items.filter((i: any) => i.status === 'missing').map((i: any) => i.reqId);
            wi.coverage = { ...wi.coverage, dev: { stage, pass: unmet.length === 0, items, unmet, at: now(), revision: 0 } };
            await obs(stage, 'coverage.checked', { pass: unmet.length === 0, unmet, total: items.length, revision: 0 }, unmet.length ? 'warn' : 'info');
            if (unmet.length) {
                wi.quality = { ...wi.quality, dev: { score: 61, bar: 82, pass: false, criteria: [{ name: 'Requirements covered', score: 40, feedback: 'Two instructions have no matching change.' }], weaknesses: 'The regression test and the route-style instruction are not evidenced in the diff.', revision: 0 } };
                await obs(stage, 'quality.scored', { score: 61, bar: 82, pass: false, revision: 0, weaknesses: wi.quality.dev.weaknesses });
                wi.trace.perStageCost[stage] = (wi.trace.perStageCost[stage] || 0) + COST[stage]; spent += COST[stage];
                await obs(stage, 'cost.recorded', { tokens: COST[stage] }, 'debug');
                await emit('stage_done', { type: 'stage_done', stage, workItemId: wi.id });
                await openGate(stage, 'coverage_review', `DEV did not cover ${unmet.length} required instruction(s): ${unmet.map((id: string) => wi.requirements.find((r: any) => r.id === id).text).join(' | ')}`);
                return out();
            }
        }
        if (stage === 'testing') {
            wi.tests = { functional: { passed: 1, failed: 0, details: 'pytest tests/test_health.py -q → 1 passed (0.19s). Existing suite re-run: 14 passed.' }, visual: { diffRefs: [], regressions: 0 }, lighthouse: {}, verdict: 'green', attempts: 1 };
            await obs(stage, 'test.result', { verdict: 'green', passed: 1, failed: 0 });
            if (/\[ui\]/.test(job.workItem.rawRequest)) {   // a UI change: a browser session with evidence, like the real engine's
                const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
                const shot = await putArtifact(wi.id, 'desktop-home.png', png, 'image/png');
                await obs(stage, 'test.case', { name: 'desktop:home', status: 'passed', durationMs: 812, url: 'http://127.0.0.1:4173/' });
                await obs(stage, 'browser.screenshot', { viewport: 'desktop', journey: 'home', url: 'http://127.0.0.1:4173/', imageUrl: shot?.url });
                await obs(stage, 'test.a11y', { viewport: 'desktop', journey: 'home', violations: 1, serious: 1, top: [{ id: 'image-alt', impact: 'critical', help: 'Images must have alternative text', nodes: 1 }] }, 'warn');
                await obs(stage, 'test.perf', { viewport: 'desktop', journey: 'home', loadMs: 412, domContentLoadedMs: 280, ttfbMs: 31, fcpMs: 190, requests: 7, transferKb: 86 });
            }
        }
        if (stage === 'deploy' && /\[pushfail\]/.test(raw)) {   // like the real engine: a failed push fails the stage with its reason — no gate over a link that leads nowhere
            const error = `the pull request could not be opened: could not push the work branch aidlc/sbx_${wi.id}: remote rejected (protected branch)`;
            await emit('error', { type: 'error', stage, workItemId: wi.id, error });
            await obs(stage, 'stage.failed', { error }, 'error');
            wi.status = { stage, state: 'failed' }; await save();
            return out();
        }
        if (stage === 'deploy') {
            wi.deploy = { ...wi.deploy, prUrl: wi.deploy?.prUrl || `https://github.com/${job.repo.fullName}/pull/1` };   // like the real engine: a DRAFT PR is opened (or the open one on the branch reused), then the gate reviews it
            await emit('obs.pr.opened', { type: 'pr.opened', stage: 'deploy', payload: { prUrl: wi.deploy.prUrl } });
        }

        const q = { score: stage === 'testing' ? 92 : 88, bar: stage === 'testing' ? 50 : 82, pass: true, revision: 0, criteria: [{ name: 'Correctness', score: 90, feedback: 'Matches the request.' }, { name: 'Evidence', score: 86, feedback: 'Test output attached.' }], strengths: 'Small, focused, verified.', weaknesses: '' };
        wi.quality = { ...wi.quality, [stage]: q };
        await obs(stage, 'quality.scored', { score: q.score, bar: q.bar, pass: true, revision: 0, weaknesses: '' });
        wi.trace.perStageCost[stage] = (wi.trace.perStageCost[stage] || 0) + COST[stage]; spent += COST[stage];
        await obs(stage, 'cost.recorded', { tokens: COST[stage] }, 'debug');
        await emit('stage_done', { type: 'stage_done', stage, workItemId: wi.id });
        await obs(stage, 'stage.passed');

        const kind = GATE_KIND[stage];
        if (kind && !auto.has(stage)) {
            await openGate(stage, kind, kind === 'prd_approval' ? `PRD ready for "${wi.title.slice(0, 60)}" — approve the scope to start Dev.` : `PR ready for "${wi.title.slice(0, 60)}" — a draft pull request is open — approve it to continue to merge.`);
            return out();
        }
        if (stage === 'deploy') {   // auto-approved deploy: open the PR, then hold for the human merge
            wi.deploy = { ...wi.deploy, prUrl: wi.deploy?.prUrl || `https://github.com/${job.repo.fullName}/pull/1`, approvedBy: 'auto' };   // like the real engine: the open pull request on the branch is reused
            await emit('local.deploy_gate_approve', { note: 'opening the pull request' });
            await emit('obs.pr.opened', { type: 'pr.opened', stage: 'deploy', payload: { prUrl: wi.deploy.prUrl } });   // as the real engine's tracer reports it
            await openGate('deploy', 'merge_confirmation', `PR opened for "${wi.title.slice(0, 60)}" — merge it on GitHub, then confirm here.`);
            return out();
        }
        if (stage === 'prd') wi.prd = { ...wi.prd, approvedBy: 'auto' };
        wi.status = { stage: nextOf(stage)!, state: 'pending' }; await save();
    }
}
