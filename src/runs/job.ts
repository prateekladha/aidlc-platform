// RunJob — everything ONE run needs, as plain data. This is the contract between the control plane and the
// isolated runner (src/runs/runner.ts): the control plane resolves the tenant's config + JIT secrets + a
// repo-scoped git token into a job, hands it to a sandbox, and the runner executes it with NO database
// access and NO platform secrets — it only knows this job and a run-scoped callback URL.

import type { ResolvedConfig, RunState } from '../types';

export interface RunJob {
    runId: string;
    tenantId: string;
    workItem: { title: string; rawRequest: string; createdBy: string };
    repo: { fullName: string; defaultBranch: string };
    config: ResolvedConfig;
    /** JIT, already resolved by the control plane: MODEL_API_KEY and GITHUB_TOKEN (repo-scoped). */
    secrets: Record<string, string>;
    /** 'fake' is a scripted no-model engine for tests + UI development. Never selected in production. */
    engine: 'aidlc' | 'fake';
}

export interface JobOutput { state: RunState; costTokens: number; prUrl?: string; stage?: string }
export type JobEmit = (type: string, payload?: Record<string, unknown>) => Promise<void> | void;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Scripted engine: emits the same event shapes as the real one, with no model and no git. */
async function runFakeJob(job: RunJob, emit: JobEmit): Promise<JobOutput> {
    const step = Number(process.env.AIDLC_FAKE_STEP_MS) || 350;
    const wid = `wi_${job.runId}`;
    await emit('local.clone_ready', { repo: job.repo.fullName, auth: job.secrets.GITHUB_TOKEN ? 'token' : 'none' });
    const failAt = /\[fail:(\w+)\]/.exec(job.workItem.rawRequest)?.[1];
    const holdAt = /\[hold:(\w+)\]/.exec(job.workItem.rawRequest)?.[1];   // stop at a coverage gate, no PR
    for (const stage of ['triage', 'prd', 'dev', 'testing', 'deploy']) {
        await emit('stage_start', { type: 'stage_start', stage, workItemId: wid });
        await sleep(step);
        if (failAt === stage) {
            await emit('error', { type: 'error', stage, workItemId: wid, error: `scripted failure in ${stage}` });
            throw new Error(`scripted failure in ${stage}`);
        }
        if (holdAt === stage) {
            await emit('gate_open', { type: 'gate_open', stage, workItemId: wid, gate: { stage, kind: 'coverage_review', summary: `${stage.toUpperCase()} did not cover 2 required instruction(s): Add a regression test. | Follow the existing route style.` } });
            return { state: 'awaiting_gate', costTokens: 21007, stage };
        }
        if (stage === 'deploy') await emit('local.deploy_gate_approve', { note: 'open PR, then hold at merge-confirmation' });
        await emit('stage_done', { type: 'stage_done', stage, workItemId: wid });
    }
    await emit('gate_open', { type: 'gate_open', stage: 'deploy', workItemId: wid, gate: { kind: 'merge_confirmation' } });
    return { state: 'awaiting_gate', costTokens: 48213, prUrl: `https://github.com/${job.repo.fullName}/pull/1`, stage: 'deploy' };
}

/** Execute one job. The real engine is imported lazily so the fake path (tests) stays light. */
export async function executeJob(job: RunJob, emit: JobEmit): Promise<JobOutput> {
    if (job.engine === 'fake') return runFakeJob(job, emit);
    // Tell the engine which repository this run is about BEFORE it loads (its triage prompt is built at
    // import time). A runner process handles exactly one job, so this is safe to set process-wide.
    process.env.AIDLC_REPO_CATALOG = JSON.stringify([{ repo: job.repo.fullName, purpose: 'The repository connected to this workspace. Every change in this run belongs here.' }]);
    const { runAidlcJob } = await import('./engine.aidlc.local');
    return runAidlcJob(job, emit);
}

/** Replace every secret value that appears in `value` with ***, so a run's event trail can never carry a key. */
export function redactSecrets<T>(value: T, secrets: Record<string, string>): T {
    const needles = Object.values(secrets).filter((v) => typeof v === 'string' && v.length >= 8);
    if (!needles.length || value == null) return value;
    let s = JSON.stringify(value);
    for (const n of needles) {
        // A secret can appear raw or JSON-escaped inside the serialized payload; cover both.
        for (const form of new Set([n, JSON.stringify(n).slice(1, -1)])) s = s.split(form).join('***');
    }
    try { return JSON.parse(s) as T; } catch { return value; }
}
