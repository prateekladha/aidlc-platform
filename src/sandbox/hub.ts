import crypto from 'node:crypto';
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

// Generous: an event can carry a step's full diff. (The engine itself stops inlining a diff past 4 MB.)
const MAX_EVENT_BYTES = 6 * 1024 * 1024;
const STATES = new Set(['queued', 'running', 'awaiting_gate', 'awaiting_input', 'passed', 'failed']);

/** What must outlive this process for a run to be finished by another instance (see app.ts → run takeover). */
export interface HubPersistence {
    registered(runId: string, tenantId: string, secrets: Record<string, string>): void;
    bootstrapped(runId: string, codeHash: string, payload: unknown): void;
    proxied(runId: string, tokens: number, raw?: number): void;
}
export class RunnerHub {
    private pending = new Map<string, Pending>();
    persist?: HubPersistence;
    /** A stop already requested for this run (see dispatch.requestCancel): a run registering after it ends at once. */
    cancelled?: (runId: string) => string | undefined;

    /** Register an in-flight run. Returns the run-scoped token for the runner + a promise of its output. */
    register(runId: string, tenantId: string, emit: JobEmit, secrets: Record<string, string>, ttlSeconds = 45 * 60): { token: string; done: Promise<JobOutput> } {
        let resolve!: (o: JobOutput) => void, reject!: (e: Error) => void;
        const done = new Promise<JobOutput>((res, rej) => { resolve = res; reject = rej; });
        done.catch(() => { /* observed by the sandbox; avoid an unhandled rejection if it raced */ });
        const token = signToken({ sub: runId, tid: tenantId, role: 'runner' }, ttlSeconds);
        // The run's own token is a credential too (callbacks, and the model proxy): never let it into an event or an error.
        this.pending.set(runId, { tenantId, emit, secrets: { ...secrets, RUN_TOKEN: token }, resolve, reject, chain: Promise.resolve(), settled: false });
        if (!runId.startsWith('idx_')) this.persist?.registered(runId, tenantId, { ...secrets, RUN_TOKEN: token });   // index runs are not taken over
        const why = this.cancelled?.(runId);
        if (why) { const p = this.pending.get(runId)!; p.settled = true; p.reject(new Error(why)); }
        return { token, done };
    }

    /** Verify a runner's bearer token for THIS run id. A runner token is valid for nothing else. */
    authorize(runId: string, authHeader?: string): boolean {
        const m = /^Bearer\s+(.+)$/i.exec((authHeader || '').trim());
        const c = verifyToken(m?.[1]);
        const p = this.pending.get(runId);
        return !!c && !!p && c.role === 'runner' && c.sub === runId && c.tid === p.tenantId;
    }

    has(runId: string): boolean { return this.pending.has(runId); }
    /** Runs this process is still waiting on (a draining control plane stays up until this is 0). */
    activeCount(): number { return this.pending.size; }
    activeIds(): string[] { return [...this.pending.keys()]; }
    tenantOf(runId: string): string | null { return this.pending.get(runId)?.tenantId ?? null; }

    /** What the sandbox is handed on disk is a ONE-TIME code, not the job. The runner exchanges it for the job and
     *  its callback token the moment it starts; after that the code is worthless — so code that runs later in the
     *  same sandbox (the repository's tests, a build script) finds nothing usable in the file. */
    private boots = new Map<string, { hash: string; payload: unknown }>();
    bootstrap(runId: string, payload: unknown): string {
        const code = crypto.randomBytes(32).toString('base64url');
        const hash = crypto.createHash('sha256').update(code).digest('hex');
        this.boots.set(runId, { hash, payload });
        if (!runId.startsWith('idx_')) this.persist?.bootstrapped(runId, hash, payload);
        return code;
    }
    claim(runId: string, code: unknown): unknown | null {
        const b = this.boots.get(runId);
        if (!b || typeof code !== 'string') return null;
        const h = crypto.createHash('sha256').update(code).digest('hex');
        if (h.length !== b.hash.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(b.hash))) return null;
        this.boots.delete(runId);   // once
        return b.payload;
    }

    /** The parts of a job that can be large (the saved engine document, attached files). They are NOT put in
     *  the job file / Kubernetes Secret (1 MiB cap); the runner fetches them over its callback instead. */
    private inputs = new Map<string, unknown>();
    setInput(runId: string, input: unknown): void { this.inputs.set(runId, input); }
    input(runId: string): unknown { return this.inputs.get(runId) ?? {}; }

    /** The engine's latest document for this run. Its own channel: never queued behind events, never
     *  truncated — losing it would leave the stored state behind what the run reported. */
    async state(runId: string, item: unknown): Promise<boolean> {
        const p = this.pending.get(runId);
        if (!p || p.settled || !item || typeof item !== 'object') return false;
        let saved = true;   // a save that failed must be reported as failed: the runner then refuses to call the step clean
        p.chain = p.chain.then(() => p.emit('engine.checkpoint', { item: redactSecrets(item as Record<string, unknown>, p.secrets) })).catch(() => { saved = false; });
        await p.chain;
        return saved;
    }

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
    async result(runId: string, body: { output?: Partial<JobOutput>; error?: unknown; spent?: { costTokens?: unknown; inputTokens?: unknown; cachedTokens?: unknown } }): Promise<void> {
        const p = this.pending.get(runId);
        if (!p || p.settled) return;
        await p.chain;
        p.settled = true;
        if (body?.error != null || !body?.output) {
            // A step that failed still spent what it spent.
            p.reject(Object.assign(new Error(redactSecrets(String(body?.error || 'runner reported no output'), p.secrets).slice(0, 2000)), { spent: { costTokens: Math.max(0, Number(body?.spent?.costTokens) || 0), inputTokens: Math.max(0, Number(body?.spent?.inputTokens) || 0), cachedTokens: Math.max(0, Number(body?.spent?.cachedTokens) || 0) } }));
            return;
        }
        const o = body.output;
        const state = STATES.has(String(o.state)) ? (o.state as JobOutput['state']) : 'failed';
        const prUrl = typeof o.prUrl === 'string' ? redactSecrets(o.prUrl, p.secrets).slice(0, 2000) : undefined;
        p.resolve({ state, costTokens: Math.max(0, Number(o.costTokens) || 0), prUrl, stage: typeof o.stage === 'string' ? o.stage.slice(0, 80) : undefined,
            inputTokens: Math.max(0, Number(o.inputTokens) || 0), cachedTokens: Math.max(0, Number(o.cachedTokens) || 0) });
    }

    /** Settle a run this process was waiting on because ANOTHER instance has finished it: the waiter must not finish it twice. */
    settledElsewhere(runId: string): void {
        const p = this.pending.get(runId);
        if (!p || p.settled) return;
        p.settled = true;
        p.reject(Object.assign(new Error('this step was finished by another control-plane instance'), { elsewhere: true }));
    }

    /** The sandbox died / timed out before the runner reported. */
    fail(runId: string, err: Error): void {
        const p = this.pending.get(runId);
        if (!p || p.settled) return;
        p.settled = true;
        p.reject(new Error(redactSecrets(err.message, p.secrets)));
    }

    /** Tokens this run consumed through the model proxy (counted by the control plane, not reported by the sandbox). */
    private proxied = new Map<string, number>();
    /** `tokens`: billable (cached input at its rate); `raw`: every token, for usage figures. */
    addProxied(runId: string, tokens: number, raw = tokens): number { const n = (this.proxied.get(runId) || 0) + Math.max(0, tokens || 0); this.proxied.set(runId, n); this.proxiedRawMap.set(runId, (this.proxiedRawMap.get(runId) || 0) + Math.max(0, raw || 0)); if (tokens > 0 || raw > 0) this.persist?.proxied(runId, tokens, raw); return n; }
    proxiedTokens(runId: string): number { return this.proxied.get(runId) || 0; }
    proxiedRaw(runId: string): number { return this.proxiedRawMap.get(runId) || 0; }
    private proxiedRawMap = new Map<string, number>();

    /** The refreshed repository index from this run. Like state, it has its own channel. */
    async context(runId: string, spine: unknown): Promise<boolean> {
        const p = this.pending.get(runId);
        if (!p || p.settled || !spine || typeof spine !== 'object') return false;
        let saved = true;
        p.chain = p.chain.then(() => p.emit('context.spine', { spine: redactSecrets(spine as Record<string, unknown>, p.secrets) })).catch(() => { saved = false; });
        await p.chain;
        return saved;
    }

    release(runId: string): void { this.pending.delete(runId); this.inputs.delete(runId); this.boots.delete(runId); if (this.proxied.size > 5000) for (const k of this.proxied.keys()) { if (!this.pending.has(k)) { this.proxied.delete(k); this.proxiedRawMap.delete(k); if (this.proxied.size <= 2500) break; } } }   // counts are kept past release: dispatch reads them after, and a fallback re-registers the same id
}
