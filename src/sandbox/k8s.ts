// Kubernetes Job sandbox — the production isolation boundary. Every run gets its OWN pod:
//   • its own filesystem (an emptyDir that dies with the pod) — no other run's clone, no control-plane disk
//   • none of the control plane's secrets — the pod mounts ONE Secret holding this run's job, nothing else
//   • a service account with no permissions and no API token mounted
//   • non-root, no privilege escalation, all capabilities dropped, CPU/memory limits, a hard deadline
// The control plane talks to the cluster API with its own in-cluster service account, which may only
// create/delete Jobs + Secrets and read Pods in its namespace (deploy/k8s/rbac.yaml).
//
// Zero-dependency: the handful of REST calls we need are made with node:https directly.

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import type { Sandbox, SandboxProvider, SandboxSpec } from './provider';
import type { RunnerHub } from './hub';
import type { RunJob, JobEmit, JobOutput } from '../runs/job';

const cbUrl = (u: string | (() => string)): string => (typeof u === 'function' ? u() : u).replace(/\/+$/, '');
const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

export interface K8sSandboxOptions {
    hub: RunnerHub;
    callbackBaseUrl: string | (() => string);            // how a runner pod reaches the control plane that started it (its own pod address)
    /** Any control-plane instance (the Service). The runner switches to it if the one that started it is gone. */
    fallbackUrl?: string;
    image: string;                      // the runner image (the platform image)
    namespace?: string;
    apiBase?: string;                   // default: the in-cluster API
    token?: string;                     // default: the mounted service-account token
    ca?: string | Buffer;
    imagePullSecret?: string;
    serviceAccount?: string;            // the runner pods' (powerless) service account
    resources?: { requests?: Record<string, string>; limits?: Record<string, string> };
    startTimeoutMs?: number;            // how long a pod may take to start before we give up
    pollMs?: number;
    env?: Record<string, string>;       // extra non-secret tuning env for the runner
}

/** DNS-1123 name for a run's Job/Secret. */
export function k8sName(runId: string): string {
    return ('aidlc-run-' + runId.toLowerCase().replace(/[^a-z0-9-]+/g, '-')).replace(/-+$/g, '').slice(0, 63);
}

/** Raised when the sandbox could not even START the run (API refused, pod never scheduled, image pull
 *  failed). Distinguishes "no isolation available" from "the run itself failed". */
export class SandboxStartError extends Error {}

class K8sApi {
    private readonly base: URL;
    private readonly token: string;
    private readonly ca?: string | Buffer;
    readonly namespace: string;
    constructor(o: K8sSandboxOptions) {
        this.base = new URL(o.apiBase || `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT || 443}`);
        this.token = o.token ?? (fs.existsSync(`${SA_DIR}/token`) ? fs.readFileSync(`${SA_DIR}/token`, 'utf8').trim() : '');
        this.ca = o.ca ?? (fs.existsSync(`${SA_DIR}/ca.crt`) ? fs.readFileSync(`${SA_DIR}/ca.crt`) : undefined);
        this.namespace = o.namespace || (fs.existsSync(`${SA_DIR}/namespace`) ? fs.readFileSync(`${SA_DIR}/namespace`, 'utf8').trim() : 'default');
    }
    request(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
        return new Promise((resolve, reject) => {
            const data = body == null ? undefined : JSON.stringify(body);
            const lib = this.base.protocol === 'http:' ? http : https;
            const req = lib.request({
                method, host: this.base.hostname, port: this.base.port, path,
                headers: {
                    Accept: 'application/json',
                    ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
                    ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
                },
                ca: this.ca, timeout: 20_000,
            }, (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    const raw = Buffer.concat(chunks).toString('utf8');
                    let json: any = null; try { json = raw ? JSON.parse(raw) : null; } catch { json = { raw }; }
                    resolve({ status: res.statusCode || 0, json });
                });
            });
            req.on('timeout', () => req.destroy(new Error('kubernetes API timeout')));
            req.on('error', reject);
            if (data) req.write(data);
            req.end();
        });
    }
}

class K8sJobSandbox implements Sandbox {
    readonly ref: string;
    private readonly name: string;
    private created = false;
    constructor(private readonly spec: SandboxSpec, private readonly api: K8sApi, private readonly o: K8sSandboxOptions) {
        this.name = k8sName(spec.runId);
        this.ref = `k8s:${api.namespace}/${this.name}`;
    }
    async exec(): Promise<{ exitCode: number; stdout: string; stderr: string }> { throw new Error('exec is not supported on the k8s-job sandbox; the run executes as a Job'); }
    async writeFile(): Promise<void> { throw new Error('writeFile is not supported on the k8s-job sandbox'); }
    async readFile(): Promise<string> { throw new Error('readFile is not supported on the k8s-job sandbox'); }

    private manifest(): any {
        const { spec, o } = this;
        const labels = { app: 'aidlc-runner', 'aidlc/run': this.name, 'aidlc/tenant': spec.tenantId.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 63) };
        const env = Object.entries({
            AIDLC_JOB_FILE: '/job/job.json', HOME: '/work', TMPDIR: '/work/tmp',
            AIDLC_LOCAL_REPO_ROOT: '/work/repos', AIDLC_SANDBOX_ROOT: '/work/worktrees',
            GIT_TERMINAL_PROMPT: '0', NODE_ENV: 'production', ...(o.env || {}),
        }).map(([name, value]) => ({ name, value }));
        return {
            apiVersion: 'batch/v1', kind: 'Job',
            metadata: { name: this.name, labels },
            spec: {
                backoffLimit: 0,                                             // a run is never silently retried
                ttlSecondsAfterFinished: 120,
                activeDeadlineSeconds: Math.ceil(spec.timeoutMs / 1000),
                template: {
                    metadata: { labels },
                    spec: {
                        restartPolicy: 'Never',
                        serviceAccountName: o.serviceAccount || 'aidlc-runner',
                        automountServiceAccountToken: false,                 // the run cannot talk to the cluster API
                        enableServiceLinks: false,
                        ...(o.imagePullSecret ? { imagePullSecrets: [{ name: o.imagePullSecret }] } : {}),
                        securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: 'RuntimeDefault' } },
                        containers: [{
                            name: 'runner', image: o.image, imagePullPolicy: 'IfNotPresent',
                            command: ['sh', '-c', 'mkdir -p /work/tmp /work/repos /work/worktrees && exec npx tsx src/runs/runner.ts'],
                            env,
                            resources: o.resources || { requests: { cpu: '100m', memory: '256Mi' }, limits: { memory: '1536Mi' } },
                            securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
                            volumeMounts: [{ name: 'job', mountPath: '/job', readOnly: true }, { name: 'work', mountPath: '/work' }],
                        }],
                        volumes: [
                            { name: 'job', secret: { secretName: this.name, defaultMode: 0o440 } },
                            { name: 'work', emptyDir: { sizeLimit: '4Gi' } },
                        ],
                    },
                },
            },
        };
    }

    /** Why is the pod not running? (ImagePullBackOff, Unschedulable, OOMKilled, …) */
    private async podStatus(): Promise<{ phase: string; reason: string }> {
        const ns = this.api.namespace;
        const r = await this.api.request('GET', `/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent(`aidlc/run=${this.name}`)}`);
        const pod = r.json?.items?.[0];
        if (!pod) return { phase: 'Missing', reason: 'no pod yet' };
        const cs = pod.status?.containerStatuses?.[0];
        const reason = cs?.state?.waiting?.reason || cs?.state?.terminated?.reason
            || (pod.status?.conditions || []).find((c: any) => c.status === 'False' && c.reason)?.reason || '';
        const msg = cs?.state?.waiting?.message || cs?.state?.terminated?.message
            || (pod.status?.conditions || []).find((c: any) => c.status === 'False' && c.message)?.message || '';
        return { phase: String(pod.status?.phase || 'Unknown'), reason: [reason, msg].filter(Boolean).join(': ').slice(0, 300) };
    }

    async runJob(full: RunJob, emit: JobEmit): Promise<JobOutput> {
        const { api, o } = this;
        const ns = api.namespace;
        const { engineItem, attachments, spine, ...slim } = full;   // large parts travel over the callback: a Secret is capped at 1 MiB
        const { token, done } = o.hub.register(full.runId, full.tenantId, emit, full.secrets, Math.ceil(this.spec.timeoutMs / 1000) + 120);
        o.hub.setInput(full.runId, { engineItem, attachments, spine });
        const job = slim as RunJob;
        try {
            // 1) the Job (its pod waits in ContainerCreating until the job Secret exists)
            const j = await api.request('POST', `/apis/batch/v1/namespaces/${ns}/jobs`, this.manifest()).catch((e) => { throw new SandboxStartError(`kubernetes API unreachable: ${e.message}`); });
            if (j.status >= 300) throw new SandboxStartError(`could not create the run's Job (${j.status}): ${String(j.json?.message || '').slice(0, 300)}`);
            this.created = true;
            // 2) the run's ONE secret, owned by the Job so the cluster garbage-collects it with the Job
            const s = await api.request('POST', `/api/v1/namespaces/${ns}/secrets`, {
                apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
                metadata: {
                    name: this.name, labels: { app: 'aidlc-runner', 'aidlc/run': this.name },
                    ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: this.name, uid: j.json?.metadata?.uid, blockOwnerDeletion: false, controller: false }],
                },
                // The Secret holds only a one-time code. The runner trades it for the job (keys, tokens) over the callback
                // as it starts; code that runs later in the pod finds a spent code in the mounted file.
                stringData: { 'job.json': JSON.stringify((() => { const url = `${cbUrl(o.callbackBaseUrl)}/internal/runs/${job.runId}`, fallbackUrl = o.fallbackUrl ? `${o.fallbackUrl.replace(/\/+$/, '')}/internal/runs/${job.runId}` : undefined;
                    return { bootstrap: { url, fallbackUrl, code: o.hub.bootstrap(job.runId, { job, callback: { url, token, fallbackUrl } }) } }; })()) },
            });
            if (s.status >= 300) throw new SandboxStartError(`could not create the run's secret (${s.status}): ${String(s.json?.message || '').slice(0, 300)}`);

            await emit('sandbox.created', { kind: 'k8s-job' });

            // 3) watch the Job + its pod while the runner reports over the callback channel
            const t0 = Date.now();
            const startBy = t0 + (o.startTimeoutMs ?? 150_000);
            const FATAL_WAITING = /ErrImagePull|ImagePullBackOff|InvalidImageName|CreateContainerConfigError|CreateContainerError/;
            let started = false, stop = false;
            const died = (why: string): Error => (started
                ? new Error(/DeadlineExceeded/.test(why) ? `the step reached its ${Math.round(this.spec.timeoutMs / 60000)}-minute limit and was stopped` : `the run's sandbox stopped unexpectedly${why ? ` (${why})` : ''}`)
                : new SandboxStartError(`the run's sandbox failed to start${why ? ` (${why})` : ''}`));
            const watch = (async () => {
                const hardStop = Date.now() + this.spec.timeoutMs + 120_000;   // the step's own limit, plus grace — whatever the cluster API is doing
                while (!stop) {
                    await new Promise((z) => setTimeout(z, o.pollMs ?? 3000));
                    if (stop) return;
                    if (Date.now() > hardStop) { o.hub.fail(job.runId, new Error(`run exceeded its ${Math.round(this.spec.timeoutMs / 60000)} minute limit and was stopped`)); return; }
                    let st: { phase: string; reason: string }; let jobFailed = '';
                    try {
                        const jr = await api.request('GET', `/apis/batch/v1/namespaces/${ns}/jobs/${this.name}`);
                        if (jr.status === 404) jobFailed = 'the Job was deleted';
                        const failed = (jr.json?.status?.conditions || []).find((c: any) => c.type === 'Failed' && c.status === 'True');
                        if (failed) jobFailed = String(failed.reason || 'Job failed');
                        st = await this.podStatus();
                    } catch { continue; }
                    if (st.phase === 'Running' || st.phase === 'Succeeded') started = true;
                    if (st.phase === 'Failed' || jobFailed) {
                        // give an in-flight /result a moment to land, then report why the pod died
                        await new Promise((z) => setTimeout(z, o.pollMs ? 200 : 2000));
                        const err = died([jobFailed, st.reason].filter(Boolean).join(' — '));
                        if (!started) throw err;
                        o.hub.fail(job.runId, err); return;
                    }
                    if (!started && FATAL_WAITING.test(st.reason) && Date.now() - t0 > (o.pollMs ? 0 : 20_000)) throw died(st.reason);
                    if (!started && Date.now() > startBy) throw new SandboxStartError(`the run's sandbox did not start in time${st.reason ? ` (${st.reason})` : ''}`);
                }
            })();
            try {
                return await Promise.race([done, watch.then(() => done)]);
            } finally { stop = true; watch.catch(() => { /* observed above */ }); }
        } finally { o.hub.release(job.runId); }
    }

    async destroy(): Promise<void> {
        if (!this.created) return;
        const ns = this.api.namespace;
        // Background propagation deletes the pod; the Secret is owned by the Job and goes with it. Delete the
        // Secret explicitly too, so the run's keys are gone immediately rather than at the next GC pass.
        await this.api.request('DELETE', `/apis/batch/v1/namespaces/${ns}/jobs/${this.name}`, { propagationPolicy: 'Background' }).catch(() => undefined);
        await this.api.request('DELETE', `/api/v1/namespaces/${ns}/secrets/${this.name}`).catch(() => undefined);
    }
}

export class K8sJobSandboxProvider implements SandboxProvider {
    private readonly api: K8sApi;
    constructor(private readonly o: K8sSandboxOptions) { this.api = new K8sApi(o); }
    static available(): boolean { return !!process.env.KUBERNETES_SERVICE_HOST && fs.existsSync(`${SA_DIR}/token`); }
    async create(spec: SandboxSpec): Promise<Sandbox> { return new K8sJobSandbox(spec, this.api, this.o); }
    private nameOf(ref: string): string | null { const m = /^k8s:([^/]+)\/([a-z0-9-]{1,63})$/.exec(ref || ''); return m && m[1] === this.api.namespace ? m[2] : null; }
    async status(ref: string): Promise<'active' | 'succeeded' | 'failed' | 'gone' | 'unknown'> {
        const name = this.nameOf(ref); if (!name) return 'unknown';
        try {
            const r = await this.api.request('GET', `/apis/batch/v1/namespaces/${this.api.namespace}/jobs/${name}`);
            if (r.status === 404) return 'gone';
            if (r.status >= 300) return 'unknown';
            const c: any[] = r.json?.status?.conditions || [];
            if (c.some((x) => x.type === 'Failed' && x.status === 'True')) return 'failed';
            if (c.some((x) => x.type === 'Complete' && x.status === 'True')) return 'succeeded';
            return 'active';
        } catch { return 'unknown'; }
    }
    async cleanup(ref: string): Promise<void> {
        const name = this.nameOf(ref); if (!name) return;
        await this.api.request('DELETE', `/apis/batch/v1/namespaces/${this.api.namespace}/jobs/${name}`, { propagationPolicy: 'Background' }).catch(() => undefined);
        await this.api.request('DELETE', `/api/v1/namespaces/${this.api.namespace}/secrets/${name}`).catch(() => undefined);
    }
}

/** Try the primary provider; if it cannot START a run, run it on the fallback and say so in the event
 *  trail. A run that started and then failed is NOT retried elsewhere. */
export class FallbackSandboxProvider implements SandboxProvider {
    constructor(private readonly primary: SandboxProvider, private readonly fallback: SandboxProvider) {}
    status(ref: string) { return this.primary.status ? this.primary.status(ref) : Promise.resolve('unknown' as const); }
    async cleanup(ref: string): Promise<void> { await this.primary.cleanup?.(ref); }
    async create(spec: SandboxSpec): Promise<Sandbox> {
        const a = await this.primary.create(spec);
        let b: Sandbox | undefined;
        const fallback = this.fallback;
        return {
            get ref() { return (b || a).ref; },
            exec: (c) => (b || a).exec(c), writeFile: (p, c) => (b || a).writeFile(p, c), readFile: (p) => (b || a).readFile(p),
            async runJob(job, emit) {
                try { return await a.runJob!(job, emit); }
                catch (e) {
                    if (!(e instanceof SandboxStartError)) throw e;
                    await emit('sandbox.fallback', { reason: e.message, to: 'process' });
                    await a.destroy().catch(() => undefined);
                    b = await fallback.create(spec);
                    return b.runJob!(job, emit);
                }
            },
            async destroy() { await a.destroy().catch(() => undefined); if (b) await b.destroy(); },
        };
    }
}
