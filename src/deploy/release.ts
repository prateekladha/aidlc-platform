// Releases — what happens AFTER the pull request is merged, run by the control plane (never by a step's sandbox).
//
//   merged ─┬─ no deploy target ───────────────────────────────▶ done: "Merged — not deployed by Sliploop"
//           ├─ staging? → deploy staging → verify ─┐
//           └──────────────────────────────────────┴▶ Deploy-to-production gate (a person: Authorize deploy / Hold)
//                → deploy production → verify ─┬─ pass ─▶ Analytics & Observability (measure) ─▶ done
//                                              └─ fail ─▶ Rollback gate (a person) ─▶ re-dispatch last good / revert PR
//
// Sliploop never holds cloud credentials: the deploy runs in the customer's own pipeline — a GitHub Actions workflow it
// starts (workflow), the platform that deploys on merge (push), or a GitOps pull request (gitops). Sliploop starts it,
// observes it, verifies it with a SEPARATE verifier, and records every step on the work item (the release record) and on
// the audit log. Gates opened here are decided through the workspace's ordinary gate rules (who decides, no self-
// approval, several approvers) — app.ts gateDecision applies them before calling decide().

import { docMutate, docListAll, type DataStore } from '../db/store';
import { DeployGitHub, GithubPermissionError, prRef } from './github';
import { DEPLOY_DOC } from './config';
import { verifyRelease } from './verify';
import { linkMetrics, baselineOf, judge, overall, type WsMetric } from './measure';
import type { AnalyticsResult, ChecklistItem, DeployConfig, EnvRelease, Release, RollbackRecord } from './types';

const ENGINE = 'engine';
const PLATFORM = '_platform';
export const ACTIVE_DOC = 'release_active';          // _platform: `${tid}__${wid}` → a release or measurement still in progress
export const HISTORY_DOC = 'release_history';        // per workspace, key = repository id → the last verified commit per environment
export const RELEASE_PROPOSALS_DOC = 'release_proposals';
export const RELEASE_GATES = ['deploy_approval', 'rollback'] as const;

export interface ReleaseActor { id: string; email: string; role: string; name?: string }
const SYSTEM: ReleaseActor = { id: 'sliploop', email: 'sliploop', role: 'system' };

export interface ReleaseDeps {
    store: DataStore;
    /** A client for the repository with the release permissions, minted for the control plane only. Throws
     *  GithubPermissionError when the installation has not granted them. `also` = more repositories the token must reach. */
    github(tid: string, repoId: string, also?: string[]): Promise<DeployGitHub>;
    repo(tid: string, repoId: string): Promise<{ id: string; fullName: string; defaultBranch: string } | null>;
    workItem(tid: string, wid: string): Promise<{ id: string; repoId: string; createdAt: string; title: string } | null>;
    audit(tid: string, actor: ReleaseActor, action: string, target: string, detail: Record<string, unknown>): Promise<void>;
    publish(tid: string, wid: string): void;
    /** a pipeline step is running for this work item (its saved state is about to be replaced: wait) */
    busy(tid: string, wid: string): Promise<boolean>;
    metrics(tid: string): Promise<WsMetric[]>;
    secret(tid: string, name: string): Promise<string | null>;
    now?: () => number;
    fetch?: typeof fetch;
    /** Overrides the measurement window (tests). */
    measureMs?: () => number | undefined;
    /** A person is needed, or the release ended, outside any pipeline step (the sweep opened a gate): tell the team's channel. */
    changed?(tid: string, wid: string): void;
}

type Outcome = { status: number; body: any };
const iso = (ms: number) => new Date(ms).toISOString();
const short = (sha?: string) => String(sha || '').slice(0, 7);
const TERMINAL_ENV = new Set(['verified', 'inconclusive', 'failed', 'rolled_back']);

/** What the release looks like from outside — the status shown for the work item while it is past the merge. */
export function releaseStatusOf(engine: any): 'deploying' | 'verifying' | 'measuring' | null {
    const st = String(engine?.status?.state || '');
    if (st === 'releasing') return (engine?.release?.envs || []).some((x: any) => x.status === 'verifying') && !(engine?.release?.envs || []).some((x: any) => x.status === 'deploying') ? 'verifying' : 'deploying';
    if (st === 'measuring') return 'measuring';
    return null;
}

/** The build stage's declared live checks, made safe: plain GET paths on the environment's own site only. */
export function cleanLiveChecks(raw: unknown): Array<{ path: string; expect: number; contains?: string }> {
    if (!Array.isArray(raw)) return [];
    const out: Array<{ path: string; expect: number; contains?: string }> = [];
    for (const x of raw.slice(0, 5)) {
        const path = String((x as any)?.path || '').trim(), expect = Number((x as any)?.expect ?? 200), contains = typeof (x as any)?.contains === 'string' ? (x as any).contains.slice(0, 200) : '';
        if (!/^\/[A-Za-z0-9_\-./~%?=&+,:]*$/.test(path) || path.startsWith('//') || path.includes('..') || path.length > 300) continue;
        if (!(Number.isInteger(expect) && expect >= 200 && expect <= 599)) continue;
        out.push({ path, expect, ...(contains ? { contains } : {}) });
    }
    return out;
}

export class ReleaseEngine {
    private locks = new Set<string>();
    constructor(private readonly d: ReleaseDeps) {}
    private now(): number { return (this.d.now || Date.now)(); }

    private async engine(tid: string, wid: string): Promise<any | null> { return this.d.store.docGet<any>(tid, ENGINE, wid); }
    private async mut(tid: string, wid: string, fn: (e: any) => void | false): Promise<any | null> {
        const out = await docMutate<any>(this.d.store, tid, ENGINE, wid, (cur) => { if (!cur) return undefined; const r = fn(cur); return r === false ? undefined : cur; });
        this.d.publish(tid, wid);
        return out;
    }
    private async active(tid: string, wid: string, on: boolean, repo?: string): Promise<void> {
        const key = `${tid}__${wid}`;
        if (on) await this.d.store.docPut(PLATFORM, ACTIVE_DOC, key, { tid, wid, repo: (repo || '').toLowerCase(), at: iso(this.now()) });
        else await this.d.store.docDelete(PLATFORM, ACTIVE_DOC, key).catch(() => undefined);
    }
    async config(tid: string, repoId: string): Promise<DeployConfig | null> { return this.d.store.docGet<DeployConfig>(tid, DEPLOY_DOC, repoId); }

    // ── after the merge ──────────────────────────────────────────────────────────────────────────────────
    /** Called whenever a pipeline step ends: a freshly merged work item starts its release (exactly once). */
    async afterStep(tid: string, wid: string): Promise<void> {
        const e = await this.engine(tid, wid);
        if (!e || !e.deploy?.mergedAt || e.status?.stage !== 'deploy' || e.status?.state !== 'passed') return;
        if (e.release && e.release.mergedAt === e.deploy.mergedAt) return;   // this merge already has its release
        if (e.release) {   // the work was revised and merged again: the earlier release is kept as history, the new merge gets its own
            await this.mut(tid, wid, (x) => { if (!x.release || x.release.mergedAt === x.deploy?.mergedAt) return false; x.pastReleases = [...(x.pastReleases || []), x.release].slice(-5); delete x.release; delete x.analyticsResult; });
        }
        await this.begin(tid, wid);
    }

    async begin(tid: string, wid: string): Promise<void> {
        const wi = await this.d.workItem(tid, wid); if (!wi) return;
        const repo = await this.d.repo(tid, wi.repoId); if (!repo) return;
        const cfg = await this.config(tid, repo.id);
        const at = iso(this.now());
        const base = (e: any): Release => ({ target: cfg?.target || 'none', repo: repo.fullName, prUrl: e.deploy?.prUrl, mergedAt: e.deploy?.mergedAt, createdAt: at, state: 'not_deployed', envs: [], rollbacks: [],
            config: { target: cfg?.target || 'none', windowMinutes: cfg?.windowMinutes ?? 15, healthUrl: cfg?.healthUrl, smoke: cfg?.smoke || [], stagingHealthUrl: cfg?.stagingHealthUrl, stagingSmoke: cfg?.stagingSmoke || [], liveChecks: cleanLiveChecks(e.dev?.liveChecks), workflow: cfg?.workflow, gitops: cfg?.gitops, measureDays: cfg?.measureDays ?? 7, sentry: cfg?.sentry } });
        if (!cfg || cfg.target === 'none') {
            // Honest end: merged, and nothing here deployed it.
            await this.mut(tid, wid, (e) => { if (e.release) return false; e.release = { ...base(e), state: 'not_deployed', note: 'Merged — not deployed by Sliploop. No deploy target is configured for this repository (Settings → Repositories → Deploy); whatever deploys it runs outside Sliploop and is not verified here.' }; });
            return;
        }
        // Claim the release first (exactly once, across servers), then act. Swept from before the claim: a crash between
        // the claim and its setup is picked up (and blocked visibly after 10 minutes), never left silent.
        await this.active(tid, wid, true, repo.fullName);
        let claimed = false;
        await this.mut(tid, wid, (e) => { claimed = false; if (e.release) return false; claimed = true; e.release = { ...base(e), state: 'production' }; e.status = { stage: 'deploy', state: 'releasing' }; });
        if (!claimed) return;
        await this.active(tid, wid, true, repo.fullName);
        let gh: DeployGitHub; let mergeSha = '';
        try {
            gh = await this.d.github(tid, repo.id, cfg.gitops ? [cfg.gitops.repo] : []);
            const pr = prRef((await this.engine(tid, wid))?.deploy?.prUrl);
            // Only this repository's pull request: the saved link is not trusted to name another repository's change.
            if (pr && pr.fullName.toLowerCase() !== repo.fullName.toLowerCase()) throw new Error(`the work item's pull request (${pr.fullName}) is not in ${repo.fullName} — nothing to deploy`);
            const st = pr ? await gh.pull(pr.number) : null;
            if (!st?.merged || !st.mergeSha) throw new Error('GitHub does not show the pull request as merged — nothing to deploy');
            mergeSha = st.mergeSha;
        } catch (err: any) { await this.block(tid, wid, err); return; }
        const hist = (await this.d.store.docGet<Record<string, { sha: string }>>(tid, HISTORY_DOC, repo.id)) || {};
        await this.mut(tid, wid, (e) => {
            e.release.mergeSha = mergeSha;
            e.release.lastGood = Object.fromEntries(Object.entries(hist).map(([k, v]) => [k, v.sha]));
            e.release.envs = cfg.environments.map((name): EnvRelease => ({ name, sha: mergeSha, status: 'pending' }));
            e.release.state = cfg.environments.includes('staging') ? 'staging' : 'production';
        });
        await this.d.audit(tid, SYSTEM, 'release.started', wid, { title: wi.title, text: `release of ${short(mergeSha)} to ${cfg.environments.join(' → ')} (${cfg.target})` });
        if (cfg.target === 'push') {
            // The merge itself deployed it (Vercel, Netlify, Render, Argo/Flux on the default branch): the merge WAS the
            // release decision. Sliploop observes the deployment GitHub reports for the merge commit, then verifies it.
            await this.mut(tid, wid, (e) => { for (const env of e.release.envs) { env.status = 'deploying'; env.startedAt = at; } });
        } else if (cfg.environments.includes('staging')) await this.startEnv(tid, wid, 'staging', SYSTEM);
        else await this.openDeployGate(tid, wid);
        await this.reconcile(tid, wid);
    }

    /** Something stops the release before it starts (a missing permission, GitHub unreachable): say so, keep it resumable. */
    private async block(tid: string, wid: string, err: any): Promise<void> {
        const msg = String(err?.message || err).slice(0, 600);
        await this.mut(tid, wid, (e) => { if (!e.release) return false; e.release.state = 'blocked'; e.release.note = msg; e.status = { stage: 'deploy', state: 'failed' }; });
        await this.active(tid, wid, false);
        await this.d.audit(tid, SYSTEM, 'release.blocked', wid, { text: msg.slice(0, 300) });
    }

    // ── the deploy-to-production gate ─────────────────────────────────────────────────────────────────────
    private async openDeployGate(tid: string, wid: string): Promise<void> {
        const e0 = await this.engine(tid, wid); if (!e0?.release) return;
        const checklist = await this.checklist(tid, wid, e0).catch((err) => [{ name: 'Checklist', state: 'unknown', detail: `could not be read: ${String(err?.message || err).slice(0, 200)}` }] as ChecklistItem[]);
        const sha = e0.release.mergeSha;
        await this.mut(tid, wid, (e) => {
            const prod = e.release.envs.find((x: EnvRelease) => x.name === 'production'); if (!prod) return false;
            prod.status = 'awaiting_approval';
            e.release.state = 'awaiting_production'; e.release.checklist = checklist;
            e.gate = { workItemId: wid, stage: 'deploy', kind: 'deploy_approval', environment: 'production', sha, checklist, createdAt: iso(this.now()),
                summary: `Deploy ${short(sha)} to production? ${checklist.filter((c) => c.state === 'fail').length ? 'The checklist has failures — read them first.' : 'Review the checklist, then authorize the deploy or hold it.'}` };
            e.status = { stage: 'deploy', state: 'awaiting_gate' };
        });
        this.d.changed?.(tid, wid);
    }

    /** What a person needs to see before authorizing a production deploy. Facts only, read from GitHub and the work item. */
    async checklist(tid: string, wid: string, e: any): Promise<ChecklistItem[]> {
        const out: ChecklistItem[] = [];
        const by = String(e.deploy?.approvedBy || '');
        out.push(by ? { name: 'Code review', state: /^auto/.test(by) ? 'warn' : 'ok', detail: /^auto/.test(by) ? 'the pull request gate was auto-approved by workspace governance' : `pull request approved by ${by}${e.deploy?.mergedBy ? `, merged by ${e.deploy.mergedBy}` : ''}` }
            : { name: 'Code review', state: 'warn', detail: `merged by ${e.deploy?.mergedBy || 'someone'} without an approval recorded here` });
        const wi = await this.d.workItem(tid, wid);
        const sha = e.release?.mergeSha;
        let gh: DeployGitHub | null = null;
        try { gh = wi ? await this.d.github(tid, wi.repoId) : null; } catch (err: any) { out.push({ name: 'GitHub', state: 'unknown', detail: String(err?.message || err).slice(0, 300) }); }
        if (gh && sha) {
            const ci = await gh.ciOn(sha).catch(() => null);
            out.push(!ci ? { name: 'CI on the merge commit', state: 'unknown', detail: 'could not read CI' }
                : { name: 'CI on the merge commit', state: ci.state === 'passing' ? 'ok' : ci.state === 'failing' ? 'fail' : ci.state === 'running' ? 'warn' : 'unknown', detail: ci.state === 'failing' ? `failing: ${ci.failing.join(', ')}` : ci.state === 'none' ? `no CI ran on ${short(sha)}` : `${ci.state} on ${short(sha)}` });
        }
        const stg = e.release?.envs?.find((x: EnvRelease) => x.name === 'staging');
        out.push(!stg ? { name: 'Staging', state: 'unknown', detail: 'no staging environment is configured — production is the first place this runs' }
            : { name: 'Staging', state: stg.verification?.verdict === 'pass' ? 'ok' : stg.verification?.verdict === 'fail' ? 'fail' : 'warn', detail: `${stg.status}${stg.verification ? ` — verification ${stg.verification.verdict}` : ''}` });
        if (gh && sha) {
            const parents = await gh.commitParents(sha).catch(() => [] as string[]);
            const cmp = parents[0] ? await gh.compare(parents[0], sha).catch(() => null) : null;
            if (cmp) {
                const mig = cmp.files.filter((f) => /(^|\/)(migrations?|migrate|db\/schema)(\/|$)/i.test(f.filename) || /\.sql$/i.test(f.filename));
                const down = mig.filter((f) => /down|rollback|revert|undo/i.test(f.filename));
                out.push(!mig.length ? { name: 'Migrations', state: 'ok', detail: 'no migration or SQL files in this change' }
                    : { name: 'Migrations', state: down.length ? 'warn' : 'fail', detail: `${mig.length} migration file(s): ${mig.slice(0, 5).map((f) => f.filename).join(', ')}${down.length ? ' — rollback files are present; check they reverse it' : ' — no rollback/down migration found: a rollback of the code will not undo the data change'}` });
                const lines = cmp.additions + cmp.deletions;
                out.push({ name: 'Change size', state: lines > 800 || cmp.files.length > 40 ? 'warn' : 'ok', detail: `${cmp.files.length} file(s), +${cmp.additions} −${cmp.deletions}` });
            }
        }
        out.push(e.verifier ? { name: 'Money-path verifier', state: e.verifier.pass ? 'ok' : 'fail', detail: e.verifier.pass ? 'passed' : `failed: ${(e.verifier.findings || []).slice(0, 3).join('; ')}` }
            : { name: 'Money-path verifier', state: 'unknown', detail: 'not a money path (no verifier ran)' });
        return out;
    }

    // ── starting a deploy ───────────────────────────────────────────────────────────────────────────────
    private async startEnv(tid: string, wid: string, name: 'staging' | 'production', actor: ReleaseActor): Promise<void> {
        const e = await this.engine(tid, wid); const rel: Release | undefined = e?.release; if (!rel) return;
        const wi = await this.d.workItem(tid, wid); const repo = wi ? await this.d.repo(tid, wi.repoId) : null; if (!wi || !repo) return;
        const cfg = rel.config, sha = rel.mergeSha!, at = iso(this.now());
        const patch: Partial<EnvRelease> = { status: 'deploying', startedAt: at, error: undefined };
        try {
            const gh = await this.d.github(tid, repo.id, cfg.gitops ? [cfg.gitops.repo] : []);
            if (rel.target === 'workflow' && cfg.workflow) {
                const inputs: Record<string, string> = { [cfg.workflow.shaInput || 'sha']: sha };
                if (cfg.workflow.envInput !== '') inputs[cfg.workflow.envInput || 'environment'] = name;
                const r = await gh.dispatch(cfg.workflow.file, cfg.workflow.ref || repo.defaultBranch, inputs);
                Object.assign(patch, { dispatchedAt: at, runId: r.runId, runUrl: r.runUrl });
            } else if (rel.target === 'gitops' && cfg.gitops) {
                const g = cfg.gitops, path = name === 'staging' ? (g.stagingPath || '') : g.path;
                if (!path) throw new Error('no manifest path is configured for staging');
                const branch = g.branch || String((await gh.call('GET', `/repos/${g.repo}`, undefined, 'read the manifests repository'))?.default_branch || 'main');
                const head = await gh.branchHead(branch, g.repo);
                const f = await gh.file(path, branch, g.repo);
                if (!f) throw new Error(`${g.repo}/${path} does not exist on ${branch}`);
                // The version is the token right after a literal marker (default "tag:"), optionally quoted — spliced by position.
                const marker = g.pattern || 'tag:';
                const at0 = f.text.indexOf(marker);
                if (at0 < 0) throw new Error(`the version marker "${marker}" does not appear in ${path}`);
                const after = /^[ \t]*["']?([A-Za-z0-9._-]+)/.exec(f.text.slice(at0 + marker.length));
                if (!after || !after[1]) throw new Error(`no version follows "${marker}" in ${path}`);
                const vStart = at0 + marker.length + after[0].length - after[1].length;
                const next = f.text.slice(0, vStart) + sha + f.text.slice(vStart + after[1].length);
                const br = `sliploop/release-${short(sha)}-${name}-${Date.now().toString(36)}`;
                await gh.createBranch(br, head, g.repo);
                await gh.putFile(path, next, f.sha, br, `Release ${short(sha)} to ${name}`, g.repo);
                const pr = await gh.openPull(br, branch, `Release ${repo.fullName}@${short(sha)} to ${name}`, `Sliploop release of ${rel.prUrl || repo.fullName} at ${sha}, authorized ${actor.email === 'sliploop' ? 'by the pipeline (staging)' : `by ${actor.email}`}.`, g.repo);
                Object.assign(patch, { gitopsPrUrl: pr.url, gitopsPrNumber: pr.number, dispatchedAt: at });
                if (g.autoMerge !== false) await gh.mergePull(pr.number, g.repo).catch(() => undefined);   // refused (branch rules) → a person merges it; Sliploop waits for that
            }
        } catch (err: any) {
            const msg = String(err?.message || err).slice(0, 600);
            await this.mut(tid, wid, (x) => { const env = x.release.envs.find((v: EnvRelease) => v.name === name); Object.assign(env, { status: 'failed', error: msg, endedAt: at }); x.release.state = err instanceof GithubPermissionError ? 'blocked' : 'failed'; x.release.note = msg; x.status = { stage: 'deploy', state: 'failed' }; });
            await this.d.audit(tid, actor, 'release.deploy_failed', wid, { environment: name, text: msg.slice(0, 300) });
            await this.active(tid, wid, false);
            return;
        }
        await this.mut(tid, wid, (x) => {
            const env = x.release.envs.find((v: EnvRelease) => v.name === name); Object.assign(env, patch);
            if (actor.id !== SYSTEM.id && name === 'production') env.approvedBy = actor.email;
            x.release.state = name === 'staging' ? 'staging' : 'production';
            x.status = { stage: 'deploy', state: 'releasing' };
        });
        await this.active(tid, wid, true, repo.fullName);
        await this.d.audit(tid, actor, 'release.deploy_started', wid, { environment: name, text: `${rel.target === 'workflow' ? `${cfg.workflow?.file} dispatched` : rel.target === 'gitops' ? 'GitOps pull request opened' : 'observing'} for ${short(sha)} → ${name}` });
    }

    // ── progress (webhooks + the minute sweep) ────────────────────────────────────────────────────────────
    async reconcile(tid: string, wid: string): Promise<void> {
        const key = `${tid}/${wid}`;
        if (this.locks.has(key)) return;
        this.locks.add(key);
        // A lease across servers: every server sweeps every minute and webhooks arrive anywhere; only one may move a release.
        const lk = `${tid}__${wid}`, me = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
        let mine = false;
        try {
            await docMutate<{ by: string; until: number }>(this.d.store, PLATFORM, 'release_lease', lk, (cur) => { mine = false; if (cur && cur.until > this.now()) return undefined; mine = true; return { by: me, until: this.now() + 5 * 60_000 }; });
            if (!mine) return;
            await this.reconcileOnce(tid, wid);
        } finally {
            this.locks.delete(key);
            if (mine) await docMutate<{ by: string; until: number }>(this.d.store, PLATFORM, 'release_lease', lk, (cur) => (cur && cur.by === me ? { by: '', until: 0 } : undefined)).catch(() => undefined);
        }
    }
    private async reconcileOnce(tid: string, wid: string): Promise<void> {
        if (await this.d.busy(tid, wid)) return;   // a step owns the document right now
        const e = await this.engine(tid, wid);
        const rel: Release | undefined = e?.release;
        if (e?.analyticsResult?.state === 'measuring' && e.status?.state === 'measuring') { await this.measure(tid, wid); return; }
        if (!rel || !['staging', 'production'].includes(rel.state) && !rel.rollbacks.some((r) => r.state === 'running')) { await this.active(tid, wid, false); return; }
        if ((!rel.envs.length || rel.envs.every((x) => x.status === 'pending')) && this.now() - Date.parse(rel.createdAt) > 10 * 60_000) { await this.block(tid, wid, new Error('the release did not start (the server restarted while it was being set up) — retry it')); return; }
        const wi = await this.d.workItem(tid, wid); if (!wi) return;
        let gh: DeployGitHub;
        try { gh = await this.d.github(tid, wi.repoId, rel.config.gitops ? [rel.config.gitops.repo] : []); }
        catch (err: any) { if (err instanceof GithubPermissionError) await this.block(tid, wid, err); return; }
        for (const rb of rel.rollbacks.filter((r) => r.state === 'running')) await this.progressRollback(tid, wid, gh, rb);
        for (const env of rel.envs) {
            if (env.status === 'deploying') await this.progressDeploy(tid, wid, gh, rel, env);
            const cur = (await this.engine(tid, wid))?.release?.envs?.find((v: EnvRelease) => v.name === env.name);
            if (cur?.status === 'verifying') await this.progressVerify(tid, wid, cur);
            if (rel.target !== 'push') { const fresh = (await this.engine(tid, wid))?.release?.envs?.find((v: EnvRelease) => v.name === env.name); if (!fresh || !TERMINAL_ENV.has(fresh.status)) break; }   // one environment at a time
        }
    }

    /** `from`: apply only while the environment is still in one of these states (a transition never overwrites a later one). */
    private async setEnv(tid: string, wid: string, name: string, patch: Partial<EnvRelease>, from?: string[]): Promise<boolean> {
        let done = false;
        await this.mut(tid, wid, (e) => { done = false; const env = e.release?.envs?.find((v: EnvRelease) => v.name === name); if (!env || (from && !from.includes(env.status))) return false; Object.assign(env, patch); done = true; });
        return done;
    }

    private async progressDeploy(tid: string, wid: string, gh: DeployGitHub, rel: Release, env: EnvRelease): Promise<void> {
        const now = this.now(), at = iso(now);
        const toVerify = async (deployOk: boolean | null, detail: string, extra: Partial<EnvRelease> = {}) =>
            this.setEnv(tid, wid, env.name, { status: 'verifying', deployedAt: at, verifyStartedAt: at, ...extra, verification: { verdict: 'inconclusive', checks: [{ name: 'Deploy run', ok: deployOk, detail }], at, final: false, by: 'sliploop-verifier' } }, ['deploying']);
        // Authorized, but nothing was ever started (the server stopped between the decision and the dispatch): say so and let
        // "Retry" start it — never open a rollback gate for a deploy that did not happen.
        if (rel.target !== 'push' && !env.dispatchedAt && !env.runId && !env.gitopsPrNumber && now - Date.parse(env.startedAt || at) > 10 * 60_000) {
            await this.block(tid, wid, new Error(`the ${env.name} deploy was authorized but never started (the server restarted) — retry it`));
            await this.setEnv(tid, wid, env.name, { status: 'failed', error: 'never started' }, ['deploying']);
            return;
        }
        try {
            if (rel.target === 'workflow' && rel.config.workflow) {
                let runId = env.runId, runUrl = env.runUrl;
                if (!runId) {
                    const found = await gh.findDispatchedRun(rel.config.workflow.file, env.dispatchedAt || env.startedAt || at, env.sha);
                    if (!found) { if (now - Date.parse(env.dispatchedAt || env.startedAt || at) > 15 * 60_000) await this.envFailed(tid, wid, env.name, `${rel.config.workflow.file} was dispatched but no run appeared on GitHub within 15 minutes`); return; }
                    runId = found.id; runUrl = found.url;
                    await this.setEnv(tid, wid, env.name, { runId, runUrl });
                }
                const run = await gh.run(runId);
                if (run.status !== 'completed') return;
                if (run.conclusion === 'success') await toVerify(true, `workflow run #${runId} succeeded`, { runUrl: run.url || runUrl });
                else await this.envFailed(tid, wid, env.name, `the deploy workflow run #${runId} concluded "${run.conclusion}"`);
                return;
            }
            if (rel.target === 'push') {
                const d = await gh.latestDeployment(env.sha, env.name);
                if (d?.state === 'success') { await toVerify(true, `GitHub deployment #${d.id} to ${d.environment} succeeded`, { deploymentId: d.id, deploymentUrl: d.logUrl, envUrl: d.envUrl }); return; }
                if (d && (d.state === 'failure' || d.state === 'error')) { await this.envFailed(tid, wid, env.name, `the ${d.environment} deployment of ${short(env.sha)} reported "${d.state}"`, { deploymentId: d.id, deploymentUrl: d.logUrl }); return; }
                if (!d && now - Date.parse(env.startedAt || at) > 30 * 60_000) await toVerify(null, `no GitHub deployment to "${env.name}" was reported for ${short(env.sha)} within 30 minutes — the platform may not report deployments to GitHub, so only the health checks below speak for it`);
                return;
            }
            if (rel.target === 'gitops' && rel.config.gitops && env.gitopsPrNumber) {
                const pr = await gh.pull(env.gitopsPrNumber, rel.config.gitops.repo);
                if (pr.merged) await toVerify(null, `GitOps pull request merged; the controller syncs it (not observable from GitHub)`);
                else if (pr.state === 'closed') await this.envFailed(tid, wid, env.name, 'the GitOps pull request was closed without merging');
            }
        } catch (err: any) {
            if (err instanceof GithubPermissionError) await this.block(tid, wid, err);
            else await this.setEnv(tid, wid, env.name, { error: String(err?.message || err).slice(0, 300) });   // transient: try again next time
        }
    }

    private async progressVerify(tid: string, wid: string, env: EnvRelease): Promise<void> {
        const e = await this.engine(tid, wid); const rel: Release = e.release;
        const windowMs = (rel.config.windowMinutes ?? 15) * 60_000;
        const final = this.now() - Date.parse(env.verifyStartedAt || env.deployedAt || iso(this.now())) >= windowMs;
        const deployCheck = env.verification?.checks?.find((c) => c.name === 'Deploy run');
        const sentryTok = rel.config.sentry ? await this.d.secret(tid, rel.config.sentry.tokenSecret).catch(() => null) : null;
        const prevSha = rel.lastGood?.[env.name] || null;
        // Each environment is checked at its OWN addresses: staging never borrows production's (it would report the old version's health).
        const envCfg = env.name === 'staging' ? { healthUrl: rel.config.stagingHealthUrl, smoke: rel.config.stagingSmoke || [], sentry: undefined } : rel.config;
        const origin = (u?: string) => { try { return u ? new URL(u).origin : null; } catch { return null; } };
        const liveBase = env.name === 'staging' ? origin(rel.config.stagingHealthUrl) : (origin(rel.config.healthUrl) || origin(env.envUrl));
        const v = await verifyRelease({ deployOk: deployCheck ? deployCheck.ok : null, deployDetail: deployCheck?.detail || 'deploy observed', config: envCfg, final, fetch: this.d.fetch, now: () => this.now(),
            liveChecks: rel.config.liveChecks || [], liveBase,
            sentry: rel.config.sentry ? { token: sentryTok, release: env.sha, previous: prevSha } : undefined });
        if (v.verdict === 'fail') { await this.envFailed(tid, wid, env.name, `verification failed: ${v.checks.filter((c) => c.ok === false).map((c) => c.detail).join('; ')}`, { verification: v }); return; }
        if (!final) { await this.setEnv(tid, wid, env.name, { verification: v }, ['verifying']); return; }
        const status = v.verdict === 'pass' ? 'verified' : 'inconclusive';
        if (!(await this.setEnv(tid, wid, env.name, { status, verification: v, endedAt: iso(this.now()) }, ['verifying']))) return;   // something else decided it meanwhile
        await this.d.audit(tid, SYSTEM, 'release.verified', wid, { environment: env.name, verdict: v.verdict, text: `${env.name} ${short(env.sha)}: ${v.verdict}` });
        const repoId = (await this.d.workItem(tid, wid))?.repoId;   // the last good commit per environment: what a later rollback returns to
        if (status === 'verified' && repoId) await docMutate<Record<string, any>>(this.d.store, tid, HISTORY_DOC, repoId, (cur) => {
            const prev = cur?.[env.name];
            if (prev?.deployedAt && env.deployedAt && Date.parse(prev.deployedAt) > Date.parse(env.deployedAt)) return undefined;   // a newer release already holds this environment
            return { ...(cur || {}), [env.name]: { sha: env.sha, at: iso(this.now()), deployedAt: env.deployedAt, wid } };
        });
        await this.envDone(tid, wid, env.name);
    }

    private async envDone(tid: string, wid: string, name: string): Promise<void> {
        const e = await this.engine(tid, wid); const rel: Release = e.release;
        if (name === 'staging' && rel.target !== 'push') { await this.openDeployGate(tid, wid); return; }
        if (!rel.envs.every((x) => TERMINAL_ENV.has(x.status))) return;
        const prod = rel.envs.find((x) => x.name === 'production')!;
        const ok = prod.status === 'verified';
        await this.mut(tid, wid, (x) => { x.release.state = ok ? 'verified' : 'unverified'; if (!ok) x.release.note = 'Deployed, but the verifier could not confirm the new version is live and healthy (inconclusive). Add a health URL or smoke endpoint, and make sure the platform reports a GitHub deployment for the commit.'; x.status = { stage: 'deploy', state: 'passed' }; });
        await this.active(tid, wid, false);
        this.d.changed?.(tid, wid);
        if (ok) await this.beginAnalytics(tid, wid);
    }

    /** The last verified commit in an environment right now (read fresh — not a snapshot from when this release began). */
    private async liveGood(tid: string, repoId: string | undefined, env: string): Promise<{ sha: string; wid?: string; at?: string; deployedAt?: string } | null> {
        if (!repoId) return null;
        const h = await this.d.store.docGet<Record<string, { sha: string; wid?: string; at?: string; deployedAt?: string }>>(tid, HISTORY_DOC, repoId).catch(() => null);
        return h?.[env] || null;
    }
    private async envFailed(tid: string, wid: string, name: string, why: string, extra: Partial<EnvRelease> = {}): Promise<void> {
        const e = await this.engine(tid, wid); const rel: Release = e.release;
        const cur = rel.envs.find((v) => v.name === name);
        if (!cur || TERMINAL_ENV.has(cur.status)) return;   // already decided (another server, or an earlier pass)
        const wi = await this.d.workItem(tid, wid);
        let toSha = (await this.liveGood(tid, wi?.repoId, name))?.sha || '';
        if (!toSha && rel.target === 'workflow' && wi) {   // no verified release before this one: the commit before the merge
            try { toSha = (await (await this.d.github(tid, wi.repoId)).commitParents(rel.mergeSha!))[0] || ''; } catch { /* the gate says it cannot */ }
        }
        const how: RollbackRecord['how'] = rel.target === 'workflow' ? 'redispatch' : 'revert_pr';
        let first = false;
        await this.mut(tid, wid, (x) => {
            first = false; const env = x.release.envs.find((v: EnvRelease) => v.name === name); if (!env || TERMINAL_ENV.has(env.status)) return false; first = true;
            Object.assign(env, { status: 'failed', error: why.slice(0, 600), endedAt: iso(this.now()), ...extra });
            x.release.state = 'failed'; x.release.note = why.slice(0, 600);
            x.gate = this.rollbackGate(wid, name, how, toSha, `${name} failed: ${why}`.slice(0, 400));
            x.status = { stage: 'deploy', state: 'awaiting_gate' };
        });
        if (!first) return;
        await this.active(tid, wid, false);
        await this.d.audit(tid, SYSTEM, 'release.failed', wid, { environment: name, text: why.slice(0, 300) });
        this.d.changed?.(tid, wid);
    }

    private rollbackGate(wid: string, env: string, how: RollbackRecord['how'], toSha: string, why: string): any {
        return { workItemId: wid, stage: 'deploy', kind: 'rollback', environment: env, how, toSha: toSha || null, createdAt: iso(this.now()),
            summary: `${why} — roll ${env} back ${how === 'redispatch' ? (toSha ? `by re-running the deploy workflow at ${short(toSha)} (the last good commit)` : 'by re-running the deploy workflow (no earlier commit is known — the rollback cannot run)') : 'by opening a revert pull request of the merged change'}?` };
    }

    // ── decisions (called by app.ts gateDecision AFTER the workspace's gate rules allowed this person) ─────
    async decide(tid: string, wid: string, kind: string, decision: 'approve' | 'reject', actor: ReleaseActor, note?: string): Promise<Outcome> {
        const e = await this.engine(tid, wid);
        if (!e?.gate || e.gate.kind !== kind || e.status?.state !== 'awaiting_gate') return { status: 400, body: { error: 'there is no open release gate on this work item' } };
        const g = e.gate;
        if (kind === 'deploy_approval') {
            if (decision === 'reject') {   // "Hold": nothing deploys; the gate stays open for later
                let held = false;
                await this.mut(tid, wid, (x) => { held = false; if (x.gate?.kind !== kind || x.gate.createdAt !== g.createdAt || x.status?.state !== 'awaiting_gate') return false; held = true; const env = x.release.envs.find((v: EnvRelease) => v.name === g.environment); if (env) { env.status = 'held'; env.heldBy = actor.email; } x.release.note = `Held by ${actor.email}${note ? `: ${note}` : ''} — production is not deployed until someone authorizes it.`; });
                if (!held) return { status: 409, body: { error: 'this gate was already decided' } };
                await this.d.audit(tid, actor, 'release.held', wid, { environment: g.environment, text: note || 'held' });
                return { status: 200, body: { ok: true, held: true } };
            }
            // Claim the decision exactly once — two approvers, or a console click and a Slack button, must not deploy twice.
            let won = false;
            await this.mut(tid, wid, (x) => {
                won = false;
                if (x.gate?.kind !== kind || x.gate.createdAt !== g.createdAt || x.status?.state !== 'awaiting_gate') return false;
                won = true; x.gate = null; x.status = { stage: 'deploy', state: 'releasing' }; x.release.state = g.environment === 'staging' ? 'staging' : 'production';
                if (/^Held by /.test(String(x.release.note || ''))) delete x.release.note;
                const env = x.release.envs.find((v: EnvRelease) => v.name === g.environment); if (env) { Object.assign(env, { status: 'deploying', startedAt: iso(this.now()) }); delete env.heldBy; }   // a crash before the dispatch fails visibly, never sticks
            });
            if (!won) return { status: 409, body: { error: 'this gate was already decided' } };
            await this.active(tid, wid, true, (await this.engine(tid, wid))?.release?.repo);   // swept from here on: a crash before the dispatch fails visibly
            await this.d.audit(tid, actor, 'release.authorized', wid, { environment: g.environment, text: `${short(g.sha)} to ${g.environment}${note ? ` — ${note}` : ''}` });
            await this.startEnv(tid, wid, g.environment, actor);
            await this.reconcile(tid, wid);
            return { status: 202, body: { ok: true, action: 'deploy' } };
        }
        // rollback
        if (decision === 'reject') {
            const same = (x: any) => x.gate?.kind === kind && x.gate.createdAt === g.createdAt && x.status?.state === 'awaiting_gate';
            if (g.restore) {
                let ok = false; await this.mut(tid, wid, (x) => { ok = false; if (!same(x)) return false; ok = true; x.gate = null; x.status = g.restore; });
                if (!ok) return { status: 409, body: { error: 'this gate was already decided' } };
                if (g.restore.state === 'measuring') await this.active(tid, wid, true, (await this.engine(tid, wid))?.release?.repo);
                await this.d.audit(tid, actor, 'release.rollback_declined', wid, { environment: g.environment, text: note || '' });
                return { status: 200, body: { ok: true } };
            }
            let ok2 = false; await this.mut(tid, wid, (x) => { ok2 = false; if (!same(x)) return false; ok2 = true; x.gate = null; x.status = { stage: 'deploy', state: 'failed' }; x.release.note = `${x.release.note || ''} Rollback declined by ${actor.email}${note ? `: ${note}` : ''} — it can still be rolled back from the Release tab.`.trim(); });
            if (!ok2) return { status: 409, body: { error: 'this gate was already decided' } };
            await this.d.audit(tid, actor, 'release.rollback_declined', wid, { environment: g.environment, text: note || '' });
            return { status: 200, body: { ok: true } };
        }
        return this.executeRollback(tid, wid, g, actor);
    }

    private async executeRollback(tid: string, wid: string, g: any, actor: ReleaseActor): Promise<Outcome> {
        const e = await this.engine(tid, wid); const rel: Release = e.release; const at = iso(this.now());
        const wi = await this.d.workItem(tid, wid); const repo = wi ? await this.d.repo(tid, wi.repoId) : null;
        if (!wi || !repo) return { status: 404, body: { error: 'work item not found' } };
        const rb: RollbackRecord = { environment: g.environment, toSha: g.toSha || '', how: g.how, approvedBy: actor.email, startedAt: at, state: 'running' };
        let won = false;
        await this.mut(tid, wid, (x) => { won = false; if (x.gate?.kind !== 'rollback' || x.gate.createdAt !== g.createdAt || x.status?.state !== 'awaiting_gate') return false; won = true; x.gate = null; x.status = { stage: 'deploy', state: 'releasing' }; });
        if (!won) return { status: 409, body: { error: 'this rollback was already decided' } };
        try {
            const gh = await this.d.github(tid, repo.id, rel.config.gitops ? [rel.config.gitops.repo] : []);
            if (g.how === 'redispatch') {
                if (!g.toSha) throw new Error('no earlier commit is known to roll back to — revert the change on GitHub instead');
                const cfg = rel.config.workflow!;
                const inputs: Record<string, string> = { [cfg.shaInput || 'sha']: g.toSha };
                if (cfg.envInput !== '') inputs[cfg.envInput || 'environment'] = g.environment;
                const r = await gh.dispatch(cfg.file, cfg.ref || repo.defaultBranch, inputs);
                rb.runId = r.runId; rb.runUrl = r.runUrl;
            } else {
                // Revert what was merged: the GitOps bump for a GitOps release, else the change's own pull request.
                const env = rel.envs.find((x) => x.name === g.environment);
                const src = rel.target === 'gitops' && env?.gitopsPrNumber ? { n: env.gitopsPrNumber, repo: rel.config.gitops!.repo } : (() => { const p = prRef(rel.prUrl); return p ? { n: p.number, repo: p.fullName } : null; })();
                if (!src) throw new Error('there is no merged pull request to revert');
                const pr = await gh.pull(src.n, src.repo);
                const rev = await gh.revertPull(pr.nodeId, `Revert: roll back ${g.environment} (${short(rel.mergeSha)})`, `Rollback approved in Sliploop by ${actor.email}: ${String(g.summary || '').slice(0, 500)}`);
                rb.revertPrUrl = rev.url;
            }
        } catch (err: any) {
            const msg = String(err?.message || err).slice(0, 500);
            await this.d.audit(tid, actor, 'release.rollback_failed', wid, { environment: g.environment, text: msg });
            await this.mut(tid, wid, (x) => { if (x.gate) return false; x.gate = g; x.status = { stage: 'deploy', state: 'awaiting_gate' }; });   // nothing started: the gate is back
            return { status: err instanceof GithubPermissionError ? 403 : 409, body: { error: msg } };
        }
        await this.mut(tid, wid, (x) => {
            x.release.rollbacks.push(rb); const env = x.release.envs.find((v: EnvRelease) => v.name === g.environment); if (env) env.status = 'rolling_back'; x.status = { stage: 'deploy', state: 'releasing' };
            if (x.analyticsResult?.state === 'measuring') x.analyticsResult = { ...x.analyticsResult, state: 'done', measuredAt: at, note: 'Measurement stopped: the release was rolled back.' };   // there is nothing left to measure
        });
        await this.active(tid, wid, true, repo.fullName);
        await this.d.audit(tid, actor, 'release.rollback_started', wid, { environment: g.environment, text: g.how === 'redispatch' ? `re-dispatching the deploy at ${short(g.toSha)}` : `revert pull request ${rb.revertPrUrl}` });
        await this.reconcile(tid, wid);
        return { status: 202, body: { ok: true, action: 'rollback' } };
    }

    private async progressRollback(tid: string, wid: string, gh: DeployGitHub, rb: RollbackRecord): Promise<void> {
        const rel: Release = (await this.engine(tid, wid)).release;
        let done: 'done' | 'failed' | null = null, why = '', runId = rb.runId, runUrl = rb.runUrl;
        try {
            if (rb.how === 'redispatch' && rel.config.workflow) {
                if (!runId) { const f = await gh.findDispatchedRun(rel.config.workflow.file, rb.startedAt, rb.toSha); if (f) { runId = f.id; runUrl = f.url; } }
                if (runId) { const r = await gh.run(runId); if (r.status === 'completed') { done = r.conclusion === 'success' ? 'done' : 'failed'; why = `rollback run #${runId} concluded "${r.conclusion}"`; } }
                else if (this.now() - Date.parse(rb.startedAt) > 15 * 60_000) { done = 'failed'; why = `${rel.config.workflow.file} was dispatched for the rollback but no run for ${short(rb.toSha)} appeared within 15 minutes — give the workflow a run-name that includes the commit (e.g. run-name: deploy \${{ inputs.sha }})`; }
            } else if (rb.revertPrUrl) {
                const p = prRef(rb.revertPrUrl); if (p) { const pr = await gh.pull(p.number, p.fullName); if (pr.merged) done = 'done'; else if (pr.state === 'closed') { done = 'failed'; why = 'the revert pull request was closed without merging'; } }
            }
        } catch (err: any) { if (err instanceof GithubPermissionError) { await this.block(tid, wid, err); return; } }
        if (!done) { if (runId !== rb.runId) await this.mut(tid, wid, (x) => { const r = x.release.rollbacks.find((y: RollbackRecord) => y.startedAt === rb.startedAt && y.environment === rb.environment); if (r) Object.assign(r, { runId, runUrl }); }); return; }
        const at = iso(this.now());
        await this.mut(tid, wid, (x) => {
            const r = x.release.rollbacks.find((y: RollbackRecord) => y.startedAt === rb.startedAt && y.environment === rb.environment); Object.assign(r, { runId, runUrl, state: done, endedAt: at, ...(why && done === 'failed' ? { error: why } : {}) });
            const env = x.release.envs.find((v: EnvRelease) => v.name === rb.environment);
            if (env) env.status = done === 'done' ? 'rolled_back' : 'failed';
            x.release.state = done === 'done' ? 'rolled_back' : 'failed';
            x.release.note = done === 'done' ? `${rb.environment} rolled back${rb.toSha ? ` to ${short(rb.toSha)}` : ''} (approved by ${rb.approvedBy}).` : `The rollback did not complete: ${why}`;
            x.status = { stage: 'deploy', state: 'failed' };
        });
        await this.active(tid, wid, false);
        this.d.changed?.(tid, wid);
        await this.d.audit(tid, SYSTEM, done === 'done' ? 'release.rolled_back' : 'release.rollback_failed', wid, { environment: rb.environment, text: done === 'done' ? `rolled back${rb.toSha ? ` to ${short(rb.toSha)}` : ''}` : why });
    }

    /** "Roll back" from the console, any time after a deploy: opens the rollback gate (decided under the gate rules). */
    async requestRollback(tid: string, wid: string, actor: ReleaseActor, envName?: string): Promise<Outcome> {
        const e = await this.engine(tid, wid); const rel: Release | undefined = e?.release;
        if (!rel || !rel.envs?.length) return { status: 409, body: { error: 'nothing was deployed by Sliploop for this work item' } };
        if (e.status?.state === 'awaiting_gate' && e.gate) return { status: 409, body: { error: e.gate.kind === 'rollback' ? 'a rollback is already waiting for a decision' : 'decide the open gate first' } };
        if (rel.rollbacks.some((r) => r.state === 'running')) return { status: 409, body: { error: 'a rollback is already running' } };
        if (['staging', 'production'].includes(rel.state) && rel.envs.some((x) => x.status === 'deploying' || x.status === 'verifying')) return { status: 409, body: { error: 'a deploy is still in progress — wait for it to finish' } };
        const env = rel.envs.find((x) => x.name === (envName || 'production') && x.deployedAt) || [...rel.envs].reverse().find((x) => x.deployedAt);
        if (!env) return { status: 409, body: { error: 'nothing has been deployed yet' } };
        if (env.status === 'rolled_back') return { status: 409, body: { error: `${env.name} is already rolled back` } };
        const how: RollbackRecord['how'] = rel.target === 'workflow' ? 'redispatch' : 'revert_pr';
        const wi = await this.d.workItem(tid, wid);
        const live = await this.liveGood(tid, wi?.repoId, env.name);
        // Rolling back an older release must never undo a newer one that is live now.
        if (live && live.sha !== env.sha && live.wid && live.wid !== wid && live.deployedAt && env.deployedAt && Date.parse(live.deployedAt) > Date.parse(env.deployedAt)) return { status: 409, body: { error: `a newer release (${short(live.sha)}) is live in ${env.name} — roll back from that work item instead` } };
        // Back to the release verified before this one (the history entry is this release when it was the last verified).
        let toSha = live && live.sha !== env.sha ? live.sha : (rel.lastGood?.[env.name] && rel.lastGood[env.name] !== env.sha ? rel.lastGood[env.name] : '');
        if (!toSha && how === 'redispatch' && wi) { try { toSha = (await (await this.d.github(tid, wi.repoId)).commitParents(rel.mergeSha!))[0] || ''; } catch (err: any) { return { status: err instanceof GithubPermissionError ? 403 : 409, body: { error: String(err?.message || err) } }; } }
        // Declining a rollback someone ASKED for puts the item back exactly where it was (a healthy release stays healthy).
        let opened = false;
        await this.mut(tid, wid, (x) => {
            opened = false;
            if ((x.status?.state === 'awaiting_gate' && x.gate) || x.release?.rollbacks?.some((r: RollbackRecord) => r.state === 'running')) return false;
            opened = true; x.gate = { ...this.rollbackGate(wid, env.name, how, toSha, `Roll back requested by ${actor.email}`), restore: x.status }; x.status = { stage: 'deploy', state: 'awaiting_gate' };
        });
        if (!opened) return { status: 409, body: { error: 'a decision or a rollback is already in progress' } };
        await this.d.audit(tid, actor, 'release.rollback_requested', wid, { environment: env.name });
        return { status: 200, body: { ok: true } };
    }

    /** Try again after a missing permission was granted (or GitHub was unreachable). A production deploy goes back through
     *  its gate; nothing is deployed by a retry alone. */
    async retry(tid: string, wid: string, actor: ReleaseActor): Promise<Outcome> {
        const e = await this.engine(tid, wid); const rel: Release | undefined = e?.release;
        if (!rel || rel.state !== 'blocked' && !(rel.state === 'failed' && rel.envs.some((x) => x.status === 'failed' && !x.deployedAt && !x.runId))) return { status: 409, body: { error: 'there is nothing to retry' } };
        await this.d.audit(tid, actor, 'release.retried', wid, {});
        if (!rel.mergeSha) { await this.mut(tid, wid, (x) => { delete x.release; x.status = { stage: 'deploy', state: 'passed' }; }); await this.begin(tid, wid); return { status: 202, body: { ok: true } }; }
        const env = rel.envs.find((x) => x.status === 'failed' && !x.deployedAt) || rel.envs.find((x) => x.status !== 'verified');
        if (!env) return { status: 409, body: { error: 'there is nothing to retry' } };
        if (env.name === 'production' && rel.target !== 'push') { await this.mut(tid, wid, (x) => { x.release.state = 'awaiting_production'; }); await this.openDeployGate(tid, wid); return { status: 200, body: { ok: true, gate: 'deploy_approval' } }; }
        if (rel.target === 'push') { await this.mut(tid, wid, (x) => { const v = x.release.envs.find((y: EnvRelease) => y.name === env.name); Object.assign(v, { status: 'deploying', error: undefined, startedAt: iso(this.now()) }); x.release.state = env.name === 'staging' ? 'staging' : 'production'; x.status = { stage: 'deploy', state: 'releasing' }; }); await this.active(tid, wid, true, rel.repo); }
        else await this.startEnv(tid, wid, env.name, actor);
        await this.reconcile(tid, wid);
        return { status: 202, body: { ok: true } };
    }

    // ── Analytics & Observability: did the release move the number it was for? ─────────────────────────────
    private async beginAnalytics(tid: string, wid: string): Promise<void> {
        const e = await this.engine(tid, wid);
        if (!e?.prd || e.workflow?.skipAnalytics === true || e.workflow?.skipGtm === true) return;   // not a measured feature (bugs, chores, packages that stop at Deploy — skipGtm is their older spelling)
        const prod = (e.release as Release).envs.find((x) => x.name === 'production')!;
        const releasedAt = prod.deployedAt || iso(this.now());
        const windowMs = this.d.measureMs?.() ?? (e.release.config.measureDays ?? 7) * 86400e3;
        const linked = linkMetrics(await this.d.metrics(tid).catch(() => []), { featureKeys: [e.featureId, e.prd?.featureKey, e.prd?.featureName], successMetric: e.prd?.successMetric });
        const result: AnalyticsResult = { state: 'measuring', successMetric: e.prd?.successMetric, releasedAt, windowEndsAt: iso(Date.parse(releasedAt) + windowMs),
            metrics: linked.map((m) => { const b = baselineOf(m, releasedAt); return { ...judge(m, b.value, releasedAt, releasedAt), baselineAt: b.at, verdict: undefined }; }),
            note: linked.length ? undefined : `No workspace metric is linked to this feature yet. Report one with POST /v1/metrics tagged with feature "${e.featureId || e.prd?.featureKey || ''}" (or named in the success metric) before the window ends.` };
        await this.mut(tid, wid, (x) => { x.analyticsResult = result; x.status = { stage: 'analytics', state: 'measuring' }; });
        await this.active(tid, wid, true, e.release.repo);
        await this.d.audit(tid, SYSTEM, 'analytics.baseline', wid, { text: `${linked.length} metric(s) linked; measuring until ${result.windowEndsAt}` });
        if (windowMs <= 0) await this.measure(tid, wid);
    }

    private async measure(tid: string, wid: string): Promise<void> {
        const e = await this.engine(tid, wid); const r: AnalyticsResult = e?.analyticsResult;
        if (!r || r.state !== 'measuring' || this.now() < Date.parse(r.windowEndsAt)) return;
        const all = await this.d.metrics(tid).catch(() => []);
        const linked = linkMetrics(all, { featureKeys: [e.featureId, e.prd?.featureKey, e.prd?.featureName], successMetric: e.prd?.successMetric });
        const rows = linked.map((m) => { const b = baselineOf(m, r.releasedAt); return { ...judge(m, b.value, r.releasedAt, r.windowEndsAt), baselineAt: b.at }; });
        const verdict = overall(rows);
        const wi = await this.d.workItem(tid, wid);
        let proposalId: string | undefined;
        const bad = rows.filter((x) => x.verdict === 'regressed' || x.onTarget === false);
        if (bad.length && wi) {
            proposalId = `release:${wid}`;
            const fmt = (v: number | null, u: string) => (v == null ? '—' : `${v}${u}`);
            await this.d.store.docPut(tid, RELEASE_PROPOSALS_DOC, proposalId, { id: proposalId, kind: 'metric', basis: `${verdict}:${bad.map((x) => `${x.name}=${x.after}`).join(',')}`, workItemId: wid,
                title: `Follow up "${wi.title}": ${bad.map((x) => x.label).join(', ')} ${bad.some((x) => x.verdict === 'regressed') ? 'regressed' : 'off target'}`.slice(0, 120),
                why: bad.map((x) => `${x.label} went from ${fmt(x.baseline, x.unit)} to ${fmt(x.after, x.unit)} after the release${x.target != null ? ` (target ${x.goodWhen === 'below' ? '≤' : '≥'} ${x.target}${x.unit})` : ''}.`).join(' '),
                evidence: `Release ${short(e.release?.mergeSha)} to production at ${r.releasedAt}; measured until ${r.windowEndsAt} (${bad.map((x) => `${x.samples} reading(s) of ${x.label}`).join(', ')}).`,
                request: [`The release of "${wi.title}" (${e.deploy?.prUrl || ''}) did not move its success metric the right way.`, e.prd?.successMetric ? `Success metric in its PRD: ${e.prd.successMetric}` : '',
                    ...bad.map((x) => `- ${x.label} (${x.name}): baseline ${fmt(x.baseline, x.unit)} → after ${fmt(x.after, x.unit)}, ${x.verdict}${x.onTarget === false ? ', off target' : ''}.`), '',
                    'Find out why from the code path that produces this number and the change that was released, then propose the smallest change expected to fix it. State the hypothesis and how we will know it worked in the PRD.'].filter((x) => x !== '').join('\n'),
                at: iso(this.now()) });
        }
        await this.mut(tid, wid, (x) => { x.analyticsResult = { ...r, state: 'done', measuredAt: iso(this.now()), verdict, metrics: rows, proposalId, note: rows.length ? undefined : 'No metric linked to this feature reported any reading — nothing to compare.' }; x.status = { stage: 'analytics', state: 'passed' }; });
        await this.active(tid, wid, false);
        await this.d.audit(tid, SYSTEM, 'analytics.measured', wid, { verdict, text: rows.map((x) => `${x.label}: ${x.verdict}`).join('; ') || 'not enough data' });
    }

    // ── the sweep and GitHub events ───────────────────────────────────────────────────────────────────────
    async sweep(): Promise<number> {
        let n = 0;
        for (const d of await docListAll<{ tid: string; wid: string }>(this.d.store, PLATFORM, ACTIVE_DOC, 5000).catch(() => [])) {
            try { await this.reconcile(d.data.tid, d.data.wid); n++; } catch (err: any) { console.error(`[release] ${d.data.wid}:`, err?.message || err); }
        }
        return n;
    }
    /** A deployment_status / workflow_run / check_run event for a repository: progress the releases on it now. */
    async onRepoEvent(repoFullName: string): Promise<void> {
        const want = repoFullName.toLowerCase();
        for (const d of await docListAll<{ tid: string; wid: string; repo: string }>(this.d.store, PLATFORM, ACTIVE_DOC, 5000).catch(() => [])) {
            if (d.data.repo === want) await this.reconcile(d.data.tid, d.data.wid).catch((err) => console.error('[release] event:', err?.message || err));
        }
    }
    /** Proposals the Analytics stage raised (regressions, off-target results) — shown with the workspace's other proposals. */
    async proposals(tid: string): Promise<any[]> { return (await this.d.store.docList<any>(tid, RELEASE_PROPOSALS_DOC, { limit: 200 })).map((x) => x.data).filter(Boolean); }
}
