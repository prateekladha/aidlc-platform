// The isolated runner — the ONLY thing that executes a tenant's run. It is started inside a sandbox (a
// Kubernetes Job pod, or a scrubbed child process) with a job file and nothing else: no database
// credentials, no platform master key, no other tenant's data. It runs the engine and reports events + the
// result to the control plane over a run-scoped callback (see sandbox/hub.ts).
//
//   AIDLC_JOB_FILE   path to {"job": RunJob, "callback": {"url": "...", "token": "..."}}

import fs from 'node:fs';
import { executeJob, type RunJob } from './job';
import { setArtifactSink } from '../engine/orchestrator/artifacts';
import { setGithubTokenSource } from './engine.aidlc.local';

interface JobFile { job: RunJob; callback: { url: string; token: string; fallbackUrl?: string } }

// The control plane that started this run answers at callback.url. If it goes away (a deploy replaced it, or it
// crashed), any other instance can finish the run: from the first failure to reach it, everything goes to
// callback.fallbackUrl instead — for the rest of the run.
let switched = false;
const base = (cb: { url: string; fallbackUrl?: string }): string => (switched && cb.fallbackUrl ? cb.fallbackUrl : cb.url);
async function reach(cb: { url: string; fallbackUrl?: string }, path: string, init: RequestInit): Promise<Response> {
    try { return await fetch(`${base(cb)}${path}`, init); }
    catch (e) { if (!cb.fallbackUrl || switched) throw e; switched = true; console.error('runner: the control plane that started this run is unreachable — reporting to another instance'); return fetch(`${base(cb)}${path}`, init); }
}

async function post(cb: JobFile['callback'], path: string, body: unknown): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            const r = await reach(cb, path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cb.token}` },
                body: JSON.stringify(body),
            });
            if (r.ok) return true;
            if (r.status === 401 || r.status === 403 || r.status === 404 || r.status === 410) return false;   // run is gone — stop
        } catch { /* control plane briefly unreachable — retry */ }
        await new Promise((z) => setTimeout(z, 400 * 2 ** attempt));
    }
    return false;
}

async function main(): Promise<number> {
    const file = process.env.AIDLC_JOB_FILE;
    if (!file) { console.error('runner: AIDLC_JOB_FILE is not set'); return 2; }
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<JobFile> & { bootstrap?: { url: string; code: string; fallbackUrl?: string } };
    try { fs.unlinkSync(file); } catch { /* read-only mount (k8s secret volume) — it holds only a one-time code */ }
    // The file holds a one-time code. Trade it for the job now, before any repository code runs in this sandbox.
    let job!: RunJob, callback!: JobFile['callback'];
    if (onDisk.bootstrap) {
        let got: JobFile | null = null;
        for (let attempt = 0; attempt < 5 && !got; attempt++) {
            try { const r = await reach(onDisk.bootstrap, '/bootstrap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: onDisk.bootstrap.code }), signal: AbortSignal.timeout(15_000) });
                if (r.ok) got = (await r.json()) as JobFile; else if (r.status === 401 || r.status === 410) break; } catch { /* retry */ }
            if (!got) await new Promise((z) => setTimeout(z, 400 * 2 ** attempt));
        }
        if (!got) { console.error('runner: could not collect the job from the control plane'); return 2; }
        job = got.job; callback = got.callback;
    } else { job = onDisk.job as RunJob; callback = onDisk.callback as JobFile['callback']; }

    // A repository token lasts an hour; a long step asks the control plane for a fresh one (scoped to this step's repo).
    setGithubTokenSource(async () => {
        try {
            const r = await reach(callback, '/github-token', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${callback.token}` }, body: '{}' });
            return r.status === 200 ? String(((await r.json()) as { token?: string }).token || '') || null : null;
        } catch { return null; }
    });
    // Screenshots / test video / reports go to the control plane over the same run-scoped callback.
    setArtifactSink(async (a) => {
        try {
            const r = await reach(callback, '/artifacts', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${callback.token}` },
                body: JSON.stringify({ name: a.name, contentType: a.contentType, dataBase64: a.data.toString('base64') }) });
            return r.ok ? (await r.json()) as { ref: string; url: string } : null;
        } catch { return null; }
    });

    // The large parts of the job (saved engine document, attached files) come over the callback.
    try {
        const r = await reach(callback, '/input', { headers: { Authorization: `Bearer ${callback.token}` } });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        Object.assign(job, await r.json());
    } catch (e: any) { await post(callback, '/result', { error: `could not load this step's inputs from the control plane: ${e?.message || e}` }); return 1; }

    // No model key of its own: model calls go to the control plane's proxy, authorised by this run's token.
    if (job.modelViaProxy) { job.config = { ...job.config, modelBaseURL: `${callback.fallbackUrl || callback.url}/model` }; job.secrets = { ...job.secrets, MODEL_API_KEY: callback.token }; }

    // Events are queued and flushed strictly in order, in batches the control plane accepts whole.
    let queue: Array<{ type: string; payload?: Record<string, unknown> }> = [];
    let flushing: Promise<void> = Promise.resolve();
    let alive = true;
    // The engine's document is STATE, not history: only the newest matters, and it must never be dropped.
    let pendingState: unknown = null, stateOk = true;
    const flush = (): Promise<void> => {
        flushing = flushing.then(async () => {
            while (queue.length && alive) {
                const batch = queue.splice(0, 200);
                if (!(await post(callback, '/events', { events: batch }))) alive = false;   // history is lost from here; state below is still attempted
            }
            if (pendingState) { const item = pendingState; pendingState = null; stateOk = await post(callback, '/state', { item }); }
        });
        return flushing;
    };
    const timer = setInterval(() => { void flush(); }, 300);
    const emit = (type: string, payload?: Record<string, unknown>): void => {
        if (type === 'engine.checkpoint') { if (payload?.item) pendingState = payload.item; return; }
        queue.push({ type, payload });
    };

    let code = 0;
    try {
        const output = await executeJob(job, emit);
        if (output.engineItem) pendingState = output.engineItem;
        clearInterval(timer); await flush();
        // The refreshed context index. Losing it only means the next step re-reads more files, so it never fails the step.
        if (output.spine) await post(callback, '/context', { spine: output.spine });
        // If the final document did not reach the control plane, the stored state is behind what this step did.
        // Say so, rather than report a clean stop that the next action would build on.
        if (!stateOk) await post(callback, '/result', { error: 'this step finished, but its final state could not be saved — run the action again', spent: { costTokens: output.costTokens, inputTokens: output.inputTokens, cachedTokens: output.cachedTokens } });
        else { const { engineItem: _sent, spine: _spine, ...rest } = output; await post(callback, '/result', { output: rest }); }
    } catch (e: any) {
        clearInterval(timer); await flush();
        await post(callback, '/result', { error: String(e?.message || e), spent: e?.spent });
        code = 1;
    }
    return code;
}

main().then((c) => process.exit(c), (e) => { console.error('runner crashed:', e?.message || e); process.exit(1); });
