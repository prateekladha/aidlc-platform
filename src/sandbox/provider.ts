// Sandbox — the per-run isolated compute seam (THE security boundary). One sandbox per run.
//   k8s.ts      a Kubernetes Job per run: its own pod, filesystem and service account, none of the control
//               plane's secrets. The production boundary.
//   process.ts  a child process per run with a scrubbed environment and a private, wiped work dir. Local
//               dev + the fallback. Keeps platform secrets out of the run's env; NOT a kernel/FS boundary.
//   mock.ts     in-proc, for unit tests.   e2b.ts  typed stub for a managed-microVM provider.
// Swapping impls never touches run logic.

import type { RunJob, JobEmit, JobOutput } from '../runs/job';

export interface SandboxSpec {
    tenantId: string;
    runId: string;
    repoFullName: string;        // owner/name — ONLY the tenant's whitelisted repo
    branch: string;
    cloneToken: string;          // short-lived GitHub installation token, scoped to THIS repo
    secrets: Record<string, string>; // JIT tenant secrets (model key etc.), injected as env, never persisted
    egressAllowlist: string[];   // hosts the run may reach; everything else blocked
    timeoutMs: number;           // hard wall-clock cap
}

export interface Sandbox {
    readonly ref: string;        // provider handle (e.g. e2b sandbox id)
    exec(cmd: string): Promise<{ exitCode: number; stdout: string; stderr: string }>;
    writeFile(path: string, content: string): Promise<void>;
    readFile(path: string): Promise<string>;
    destroy(): Promise<void>;    // tears down the sandbox + everything in it (incl. the JIT secrets)
    /** Run a whole job INSIDE the sandbox and stream its events back. Providers that can host the runner
     *  (process, k8s-job) implement this; the control plane never executes tenant work in its own process. */
    runJob?(job: RunJob, emit: JobEmit): Promise<JobOutput>;
}

export interface SandboxProvider {
    /** Create an isolated microVM for one run: clone ONLY the whitelisted repo with the scoped token, inject
     *  JIT secrets as env, enforce the egress allow-list + timeout. Never shares a kernel/FS/net with another
     *  tenant's run. The caller MUST destroy() in a finally. */
    create(spec: SandboxSpec): Promise<Sandbox>;
    /** Is the sandbox behind this reference still working? ('unknown' = cannot tell from here.) */
    status?(ref: string): Promise<'active' | 'succeeded' | 'failed' | 'gone' | 'unknown'>;
    /** Remove the sandbox behind this reference (and its secrets) — from any instance. */
    cleanup?(ref: string): Promise<void>;
}
