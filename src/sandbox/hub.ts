// RunnerHub — the control-plane end of the runner callback channel. A sandboxed runner has no database and
// no platform secrets; it reports progress by POSTing to /internal/runs/:rid/{events,result} with a
// RUN-SCOPED token (role 'runner', sub = the run id, short TTL). The hub maps that run id to the in-flight
// dispatch: events go to its emit() (after secret redaction), the result resolves its promise.

import { signToken, verifyToken } from '../auth/auth';
import { redactSecrets, type JobEmit, type JobOutput } from '../runs/job';

interface Pending {
    tenantId: string;
    emit: JobEmit;
    secrets: Record<string, string>;
    resolve: (o: JobOutput) => void;
    reject: (e: Error) => void;
    chain: Promise<void>;       // serializes event batches so the trail keeps the runner's order
    settled: boolean;
}

const MAX_EVENT_BYTES = 256 * 1024;
const STATES = new Set(['queued', 'running', 'awaiting_gate', 'awaiting_input', 'passed', 'failed']);

export class RunnerHub {
    private pending = new Map<string, Pending>();

    /** Register an in-flight run. Returns the run-scoped token for the runner + a promise of its output. */
    register(runId: string, tenantId: string, emit: JobEmit, secrets: Record<string, string>, ttlSeconds = 45 * 60): { token: string; done: Promise<JobOutput> } {
        let resolve!: (o: JobOutput) => void, reject!: (e: Error) => void;
        const done = new Promise<JobOutput>((res, rej) => { resolve = res; reject = rej; });
        done.catch(() => { /* observed by the sandbox; avoid an unhandled rejection if it raced */ });
        this.pending.set(runId, { tenantId, emit, secrets, resolve, reject, chain: Promise.resolve(), settled: false });
        return { token: signToken({ sub: runId, tid: tenantId, role: 'runner' }, ttlSeconds), done };
    }

    /** Verify a runner's bearer token for THIS run id. A runner token is valid for nothing else. */
    authorize(runId: string, authHeader?: string): boolean {
        const m = /^Bearer\s+(.+)$/i.exec((authHeader || '').trim());
        const c = verifyToken(m?.[1]);
        const p = this.pending.get(runId);
        return !!c && !!p && c.role === 'runner' && c.sub === runId && c.tid === p.tenantId;
    }

    has(runId: string): boolean { return this.pending.has(runId); }

    /** Append a batch of runner events, in order. */
    async events(runId: string, events: Array<{ type?: unknown; payload?: unknown }>): Promise<void> {
        const p = this.pending.get(runId);
        if (!p || p.settled) return;
        p.chain = p.chain.then(async () => {
            for (const e of events) {
                const type = String(e?.type || '').slice(0, 80);
                if (!type) continue;
                let payload = e?.payload && typeof e.payload === 'object' ? (e.payload as Record<string, unknown>) : undefined;
                if (payload && JSON.stringify(payload).length > MAX_EVENT_BYTES) payload = { truncated: true };
                await p.emit(type, payload ? redactSecrets(payload, p.secrets) : undefined);
            }
        }).catch(() => { /* a failed append must not break the chain */ });
        await p.chain;
    }

    /** The runner's final word: an output, or an error. */
    async result(runId: string, body: { output?: Partial<JobOutput>; error?: unknown }): Promise<void> {
        const p = this.pending.get(runId);
        if (!p || p.settled) return;
        await p.chain;
        p.settled = true;
        if (body?.error != null || !body?.output) {
            p.reject(new Error(redactSecrets(String(body?.error || 'runner reported no output'), p.secrets).slice(0, 2000)));
            return;
        }
        const o = body.output;
        const state = STATES.has(String(o.state)) ? (o.state as JobOutput['state']) : 'failed';
        const prUrl = typeof o.prUrl === 'string' ? redactSecrets(o.prUrl, p.secrets).slice(0, 2000) : undefined;
        p.resolve({ state, costTokens: Math.max(0, Number(o.costTokens) || 0), prUrl, stage: typeof o.stage === 'string' ? o.stage.slice(0, 80) : undefined });
    }

    /** The sandbox died / timed out before the runner reported. */
    fail(runId: string, err: Error): void {
        const p = this.pending.get(runId);
        if (!p || p.settled) return;
        p.settled = true;
        p.reject(new Error(redactSecrets(err.message, p.secrets)));
    }

    release(runId: string): void { this.pending.delete(runId); }
}
