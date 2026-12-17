import type { MemoryNote } from '../memory/pick';
// RunJob — everything ONE run needs, as plain data. This is the contract between the control plane and the
// isolated runner (src/runs/runner.ts): the control plane resolves the tenant's config + JIT secrets + a
// repo-scoped git token into a job, hands it to a sandbox, and the runner executes it with NO database
// access and NO platform secrets — it only knows this job and a run-scoped callback URL.

import type { ResolvedConfig, RunState } from '../types';
import type { Spine } from '../context/spine';

/** What a human (or the platform) asked the pipeline to do in this step. Every step runs in a fresh
 *  sandbox, picks the work item up from its persisted document, runs until the next gate / question /
 *  failure / end, and stops. */
export type RunAction =
    | { type: 'start' }
    | { type: 'gate'; decision: 'approve' | 'reject'; note?: string; by: string }
    | { type: 'answer'; answers: string[]; by: string }
    | { type: 'message'; text: string; by: string }
    | { type: 'revise'; stage: string; text: string; by: string }
    | { type: 'defer'; reqId: string; reason: string; by: string }
    /** The pull request was merged (on GitHub, or from Sliploop): record the approval + the merge and go on. */
    | { type: 'merged'; by: string; note?: string; mergedBy?: string; /** over the spend ceiling: record the merge, run nothing after it */ recordOnly?: boolean };

export interface JobAttachment { name: string; mimeType: string; dataBase64: string }

export interface RunJob {
    /** How long this step may run in its sandbox (ms). The engine stops a few minutes earlier so its work is saved first. */
    timeLimitMs?: number;
    runId: string;
    tenantId: string;
    workItem: { title: string; rawRequest: string; createdBy: string };
    repo: { fullName: string; defaultBranch: string };
    config: ResolvedConfig;
    /** JIT, already resolved by the control plane: MODEL_API_KEY and GITHUB_TOKEN (repo-scoped). */
    secrets: Record<string, string>;
    /** 'fake' is a scripted no-model engine for tests + UI development. Never selected in production. */
    engine: 'aidlc' | 'fake';
    /** The workspace has no model key of its own: model calls go through the control plane, which holds the
     *  platform's key. The key itself is never put in the job — code running in the sandbox could read it. */
    modelViaProxy?: boolean;
    /** 'index' = build/refresh the repository's context index and stop: no model, no work item. */
    mode?: 'run' | 'index';
    /** The repository's context index as last saved (absent the first time). Refreshed incrementally each step. */
    spine?: Spine | null;
    /** Files closest in meaning to this work item, best first — ranked by the control plane when an embeddings
     *  endpoint is configured. Paths only; fused with the keyword ranking in the sandbox. */
    semanticPaths?: string[];
    action: RunAction;
    /** The engine's work-item document as last persisted (absent on 'start'). */
    engineItem?: unknown;
    /** Stages whose gate is approved automatically. Default: none — a human approves every gate. */
    autoApproveStages: string[];
    /** The workspace's standing rules — injected into every stage's brief. */
    rules?: string[];
    /** Team memories for this work item, best first; each stage takes the ones meant for it within memoryBudget tokens. */
    memories?: MemoryNote[];
    memoryBudget?: number;
    /** Passages from the team's knowledge files (reference material). */
    knowledge?: string;
    /** Reference files the human attached to this work item (text is inlined into the brief; images/PDFs are
     *  given to models that can read them). */
    attachments?: JobAttachment[];
    /** "Bring your code": build on this existing branch instead of the default branch. The PR still targets
     *  the default branch. */
    startBranch?: string;
    /** Lifecycle-package overrides applied when the work item is created (e.g. stop after Deploy). */
    workflow?: Record<string, unknown>;
}

export interface JobOutput { state: RunState; costTokens: number; prUrl?: string; stage?: string; engineItem?: unknown;
    /** The refreshed context index, when this step rebuilt it. */
    spine?: Spine;
    /** Input tokens this step sent to models, and how many of those the provider served from its prompt cache. */
    inputTokens?: number; cachedTokens?: number }
export type JobEmit = (type: string, payload?: Record<string, unknown>) => Promise<void> | void;

/** Execute one job. The real engine is imported lazily so the fake path (tests) stays light. */
export async function executeJob(job: RunJob, emit: JobEmit): Promise<JobOutput> {
    if (job.engine === 'fake') { const { runFakeJob } = await import('./engine.fake'); return runFakeJob(job, emit); }
    // Tell the engine which repository this run is about BEFORE it loads (its triage prompt is built at
    // import time). A runner process handles exactly one job, so this is safe to set process-wide.
    process.env.AIDLC_REPO_CATALOG = JSON.stringify([{ repo: job.repo.fullName, purpose: 'The repository connected to this workspace. Every change in this run belongs here.' }]);
    const { runAidlcJob, runIndexJob } = await import('./engine.aidlc.local');
    return job.mode === 'index' ? runIndexJob(job, emit) : runAidlcJob(job, emit);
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
