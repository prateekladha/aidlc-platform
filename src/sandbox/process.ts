// Process sandbox — one child process per run. The runner starts with a SCRUBBED environment (none of the
// control plane's secrets: no master key, no database credentials, no billing keys), a private HOME + work
// dir that is wiped on destroy(), and a hard wall-clock timeout that kills the whole process group.
//
// Honest scope: this keeps platform secrets out of the run's environment and keeps runs out of each
// other's work dirs. It is NOT a kernel or filesystem boundary — the run shares the host with the control
// plane. Use it for local dev and as the fallback; production uses the Kubernetes Job sandbox (k8s.ts).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, exec as execCb, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type { Sandbox, SandboxProvider, SandboxSpec } from './provider';
import type { RunnerHub } from './hub';
import type { RunJob, JobEmit, JobOutput } from '../runs/job';

const exec = promisify(execCb);
const cbUrl = (u: string | (() => string)): string => (typeof u === 'function' ? u() : u).replace(/\/+$/, '');

/** Engine tuning knobs that are safe to pass through. Everything else in the parent env is dropped. */
const PASS_ENV = [
    'PATH', 'LANG', 'LC_ALL', 'TZ', 'NODE_ENV', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'AIDLC_MODEL_MAX_TOKENS', 'AIDLC_GIT_AUTHOR_NAME', 'AIDLC_GIT_AUTHOR_EMAIL', 'AIDLC_E2E_LOG',
    'AIDLC_SANDBOX_CMD_TIMEOUT_MS', 'AIDLC_SANDBOX_NPM_CI', 'AIDLC_QUALITY_BAR', 'AIDLC_MAX_QUALITY_REVISIONS',
    'AIDLC_CODE_READ_MAX', 'AIDLC_HARD_WRITE_CAP', 'AIDLC_FORCE_WRITE_AFTER', 'AIDLC_FAKE_STEP_MS',
    'AGENT_MAX_CONTEXT_MSGS', 'AGENT_MODEL_ESCALATION',
    'AIDLC_CONTEXT', 'PLAYWRIGHT_BROWSERS_PATH', 'PIP_BREAK_SYSTEM_PACKAGES', 'PIP_NO_CACHE_DIR',   // what the image sets for browser tests and Python installs
];

export function scrubbedEnv(dir: string, jobFile: string, parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const env: Record<string, string> = {};
    for (const k of PASS_ENV) if (parent[k] != null) env[k] = String(parent[k]);
    env.HOME = dir;
    env.TMPDIR = path.join(dir, 'tmp');
    env.AIDLC_JOB_FILE = jobFile;
    env.AIDLC_LOCAL_REPO_ROOT = path.join(dir, 'repos');
    env.AIDLC_SANDBOX_ROOT = path.join(dir, 'worktrees');
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_CONFIG_NOSYSTEM = '1';
    return env;
}

export interface ProcessSandboxOptions {
    hub: RunnerHub;
    callbackBaseUrl: string | (() => string);         // e.g. http://127.0.0.1:8787
    baseDir?: string;                // where per-run dirs live
    appDir?: string;                 // the platform checkout (where src/runs/runner.ts is)
}

class ProcessSandbox implements Sandbox {
    readonly ref: string;
    private child?: ChildProcess;
    private destroyed = false;
    constructor(private readonly spec: SandboxSpec, private readonly dir: string, private readonly o: ProcessSandboxOptions) {
        this.ref = `proc_${spec.runId}`;
    }

    private resolve(p: string): string {
        const full = path.resolve(this.dir, p);
        if (full !== this.dir && !full.startsWith(this.dir + path.sep)) throw new Error('path escapes the sandbox');
        return full;
    }
    async exec(cmd: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
        if (this.destroyed) throw new Error('sandbox destroyed');
        try {
            const { stdout, stderr } = await exec(cmd, { cwd: this.dir, env: scrubbedEnv(this.dir, ''), timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024 });
            return { exitCode: 0, stdout: String(stdout), stderr: String(stderr) };
        } catch (e: any) {
            return { exitCode: typeof e?.code === 'number' ? e.code : 1, stdout: String(e?.stdout || ''), stderr: String(e?.stderr || e?.message || '') };
        }
    }
    async writeFile(p: string, content: string): Promise<void> {
        if (this.destroyed) throw new Error('sandbox destroyed');
        const full = this.resolve(p);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    }
    async readFile(p: string): Promise<string> {
        if (this.destroyed) throw new Error('sandbox destroyed');
        return fs.readFileSync(this.resolve(p), 'utf8');
    }

    async runJob(full: RunJob, emit: JobEmit): Promise<JobOutput> {
        if (this.destroyed) throw new Error('sandbox destroyed');
        const { hub } = this.o;
        const { engineItem, attachments, spine, ...slim } = full;   // large parts travel over the callback, not the job file
        const { token, done } = hub.register(full.runId, full.tenantId, emit, full.secrets, Math.ceil(this.spec.timeoutMs / 1000) + 60);
        hub.setInput(full.runId, { engineItem, attachments, spine });
        const job = slim as RunJob;
        const jobFile = path.join(this.dir, 'job.json');
        let child: ReturnType<typeof spawn>;
        try {
            const base = `${cbUrl(this.o.callbackBaseUrl)}/internal/runs/${job.runId}`;
            fs.writeFileSync(jobFile, JSON.stringify({ bootstrap: { url: base, code: hub.bootstrap(job.runId, { job, callback: { url: base, token } }) } }), { mode: 0o600 });
            const appDir = this.o.appDir || process.cwd();
            const tsxCli = require.resolve('tsx/cli');
            child = spawn(process.execPath, [tsxCli, path.join(appDir, 'src', 'runs', 'runner.ts')], {
                cwd: appDir, env: scrubbedEnv(this.dir, jobFile), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (e) { hub.release(job.runId); throw e; }   // nothing was started: do not leave the run registered
        // Attach BEFORE any await: a spawn failure (EAGAIN, EMFILE, missing cwd) is emitted on the next tick, and an
        // 'error' with no listener is an uncaught exception that would take the whole control plane down.
        child.on('error', (e) => hub.fail(job.runId, new Error(`could not start the runner: ${e.message}`)));
        this.child = child;
        await emit('sandbox.created', { kind: 'process' });
        let tail = '';
        const keep = (b: Buffer) => { tail = (tail + b.toString('utf8')).slice(-1500); };
        child.stdout?.on('data', keep); child.stderr?.on('data', keep);

        const timer = setTimeout(() => {
            hub.fail(job.runId, new Error(`run exceeded its ${Math.round(this.spec.timeoutMs / 60000)} minute limit and was stopped`));
            this.kill();
        }, this.spec.timeoutMs);
        child.on('exit', (code, signal) => {
            // The runner normally reports a result before exiting; give that request a moment to land.
            setTimeout(() => hub.fail(job.runId, new Error(`runner exited (${signal || `code ${code}`}) without reporting a result${tail ? `: ${tail.trim().slice(-400)}` : ''}`)), 1500);
        });
        try { return await done; } finally { clearTimeout(timer); hub.release(job.runId); }
    }

    private kill(): void {
        // A preview server the run started lives in its own process group: stop those too.
        try { for (const l of fs.readFileSync(path.join(this.dir, '.preview-pids'), 'utf8').split('\n')) { const pid = Number(l); if (pid > 1) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } } } } catch { /* none */ }
        const c = this.child;
        if (!c || c.exitCode != null || c.pid == null) return;
        try { process.kill(-c.pid, 'SIGKILL'); } catch { try { c.kill('SIGKILL'); } catch { /* already gone */ } }
    }
    async destroy(): Promise<void> {
        this.destroyed = true;
        this.kill();
        fs.rmSync(this.dir, { recursive: true, force: true });   // clones, worktrees, the job file — all gone
    }
}

export class ProcessSandboxProvider implements SandboxProvider {
    constructor(private readonly o: ProcessSandboxOptions) {}
    async create(spec: SandboxSpec): Promise<Sandbox> {
        const base = this.o.baseDir || process.env.AIDLC_SANDBOX_BASE || path.join(os.tmpdir(), 'aidlc-run-sandboxes');
        const dir = path.join(base, spec.runId.replace(/[^a-zA-Z0-9_-]/g, '_'));
        fs.rmSync(dir, { recursive: true, force: true });
        for (const d of ['tmp', 'repos', 'worktrees']) fs.mkdirSync(path.join(dir, d), { recursive: true, mode: 0o700 });
        return new ProcessSandbox(spec, dir, this.o);
    }
}
