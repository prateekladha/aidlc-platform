// The isolated runner — the ONLY thing that executes a tenant's run. It is started inside a sandbox (a
// Kubernetes Job pod, or a scrubbed child process) with a job file and nothing else: no database
// credentials, no platform master key, no other tenant's data. It runs the engine and reports events + the
// result to the control plane over a run-scoped callback (see sandbox/hub.ts).
//
//   AIDLC_JOB_FILE   path to {"job": RunJob, "callback": {"url": "...", "token": "..."}}

import fs from 'node:fs';
import { executeJob, type RunJob } from './job';

interface JobFile { job: RunJob; callback: { url: string; token: string } }

async function post(cb: JobFile['callback'], path: string, body: unknown): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            const r = await fetch(`${cb.url}${path}`, {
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
    const { job, callback } = JSON.parse(fs.readFileSync(file, 'utf8')) as JobFile;
    try { fs.unlinkSync(file); } catch { /* read-only mount (k8s secret volume) — it dies with the pod */ }

    // Events are queued and flushed strictly in order, in small batches.
    let queue: Array<{ type: string; payload?: Record<string, unknown> }> = [];
    let flushing: Promise<void> = Promise.resolve();
    let alive = true;
    const flush = (): Promise<void> => {
        flushing = flushing.then(async () => {
            if (!queue.length || !alive) return;
            const batch = queue; queue = [];
            if (!(await post(callback, '/events', { events: batch }))) alive = false;
        });
        return flushing;
    };
    const timer = setInterval(() => { void flush(); }, 300);
    const emit = (type: string, payload?: Record<string, unknown>): void => { queue.push({ type, payload }); };

    let code = 0;
    try {
        const output = await executeJob(job, emit);
        clearInterval(timer); await flush();
        await post(callback, '/result', { output });
    } catch (e: any) {
        clearInterval(timer); await flush();
        await post(callback, '/result', { error: String(e?.message || e) });
        code = 1;
    }
    return code;
}

main().then((c) => process.exit(c), (e) => { console.error('runner crashed:', e?.message || e); process.exit(1); });
