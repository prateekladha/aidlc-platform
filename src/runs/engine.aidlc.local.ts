// LOCAL-MODE AIDLC engine adapter — the self-hosted / dev / E2E-test git-auth mode.
//
// The production AidlcEngine (engine.aidlc.ts) uses the GIT ports: it clones the tenant's repo with a
// short-lived GitHub-App installation token, pushes, and opens the PR as the App. That is the multi-tenant
// SaaS path, and connecting the App is an ONBOARDING capability (one platform App the tenant installs).
//
// This LOCAL-mode engine is the other git-auth mode: it runs on a LOCAL CLONE of the target repo and
// pushes / opens the PR via the machine's own `gh` / git auth — no App. It is how the platform operator
// self-hosts, and how we test the whole platform end-to-end (control plane → dispatch → engine → gated PR)
// without standing up the App. The port contracts are identical; only the git-auth differs.

import { setInlineFiles } from '../engine/orchestrator/dispatcher';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import type { Engine, EngineRunInput, EngineRunOutput } from './dispatch';
import type { RunJob, JobEmit, JobOutput } from './job';
import type { RunState } from '../types';
import { buildSpine, briefFor, withFeature, type Spine } from '../context/spine';
import type { Model } from '../engine/types';
import { Supervisor, type AidlcEvent } from '../engine/orchestrator/orchestrator';
import { LocalDispatcher } from '../engine/orchestrator/dispatcher';
import { InMemoryWorkItemStore } from '../engine/orchestrator/workItemStore.memory';
import { InMemoryDecisionLog } from '../engine/stores';
import { makeLocalAidlcPorts } from '../engine/orchestrator/ports.local';
import type { AidlcServicePorts, DeployPort, Stage, WorkItem, SandboxInfo } from '../engine/orchestrator/types';
import { ClaudeModel } from '../engine/model/claude';
import { OpenAICompatModel, OPENAI_COMPAT_PROVIDERS } from '../engine/model/openai-compat';

const pexec = promisify(exec);
/** Quote a value for the shell. Single quotes: nothing inside is expanded — not $(…), not backticks, not $VAR. */
export const shq = (v: string): string => `'${String(v).replace(/'/g, `'\\''`)}'`;
/** A git command line can carry the auth header; never let it out in an error message. */
const scrub = (t: string): string => String(t).replace(/(authorization:\s*(?:basic|bearer)\s+)[A-Za-z0-9+/=._-]+/gi, '$1***').replace(/extraheader=("[^"]*"|'[^']*'|\S+)/gi, 'extraheader=***').replace(/x-access-token:[^@\s'"]+/gi, 'x-access-token:***');
const AUTHOR = (): string => `-c user.name=${shq(process.env.AIDLC_GIT_AUTHOR_NAME || 'Sliploop Agent')} -c user.email=${shq(process.env.AIDLC_GIT_AUTHOR_EMAIL || 'agent@sliploop.dev')}`;

async function sh(cwd: string, cmd: string, timeoutMs = 5 * 60_000): Promise<{ code: number; out: string }> {
    try {
        const { stdout, stderr } = await pexec(cmd, { cwd, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: process.env });
        return { code: 0, out: String(stdout || stderr) };
    } catch (e: any) {
        return { code: typeof e?.code === 'number' ? e.code : 1, out: scrub(String(e?.stdout || '') + String(e?.stderr || e?.message || '')) };
    }
}

/** A git `-c http.extraheader=…` flag that authenticates HTTPS git ops with a GitHub token WITHOUT writing
 *  the token into .git/config on disk. Works for a GitHub-App installation token or a fine-grained PAT. */
function ghAuth(token?: string): string {
    if (!token) return '';
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    return `-c http.extraheader="AUTHORIZATION: basic ${basic}"`;
}

/** Open a PR via the GitHub REST API (no `gh` CLI — so this works on a headless server). Idempotent: if a
 *  PR already exists for the branch, returns its URL; falls back to a non-draft PR if drafts are unsupported. */
async function openPrRest(fullName: string, token: string, head: string, base: string, title: string, body: string): Promise<string | null> {
    const [owner, repo] = fullName.split('/');
    const H = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' };
    const create = (draft: boolean) => fetch(`https://api.github.com/repos/${owner}/${repo}/pulls`, { method: 'POST', headers: H, body: JSON.stringify({ title, head, base, body: body.slice(0, 60000), draft }) });
    let res = await create(true);
    if (res.status === 422) {
        const q = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls?head=${owner}:${head}&state=open`, { headers: H });
        const arr: any = await q.json().catch(() => []);
        if (Array.isArray(arr) && arr[0]?.html_url) return arr[0].html_url;
        res = await create(false); // e.g. drafts unsupported on the plan
    }
    if (!res.ok) return null;
    const j: any = await res.json().catch(() => ({}));
    return j.html_url || null;
}

/** Ensure a local clone of `fullName` exists under the runs root. With a token → clone/fetch over HTTPS using
 *  the auth header (headless, no gh). Without → `gh` (local-operator dev mode). */
export async function ensureLocalClone(fullName: string, token?: string): Promise<string> {
    const root = process.env.AIDLC_LOCAL_REPO_ROOT || path.join(os.homedir(), 'git', 'aidlc-runs');
    const dir = path.join(root, fullName.split('/').pop()!);
    const fs = await import('node:fs');
    await sh(root, `mkdir -p "${root}"`);
    if (fs.existsSync(path.join(dir, '.git'))) {
        await sh(dir, `git ${ghAuth(token)} fetch --all --prune`);
    } else if (token) {
        if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(fullName)) throw new Error('unexpected repository name');
        const r = await sh(root, `git ${ghAuth(token)} clone ${shq(`https://github.com/${fullName}.git`)} ${shq(dir)}`);
        if (!fs.existsSync(path.join(dir, '.git'))) throw new Error(`token clone failed for ${fullName}: ${r.out.slice(-400)}`);
    } else {
        const r = await sh(root, `gh repo clone ${shq(fullName)} ${shq(dir)}`);
        if (!fs.existsSync(path.join(dir, '.git'))) throw new Error(`clone failed for ${fullName} (no GITHUB_TOKEN and gh not authenticated): ${r.out.slice(-400)}`);
    }
    return dir;
}

/** Real push/PR deploy port for LOCAL mode: commit the worktree, push the branch to origin (via local gh),
 *  open a DRAFT PR (honest: PR open, NOT merged — that is the human gate). Replaces the no-push local port. */
async function preparePythonDeps(repoRoot: string, emit: (type: string, payload?: Record<string, unknown>) => Promise<void> | void): Promise<void> {
    const reqs = ['requirements.txt', 'requirements-dev.txt', 'requirements_dev.txt', 'dev-requirements.txt'].filter((f) => fs.existsSync(path.join(repoRoot, f)));
    const pyproject = fs.existsSync(path.join(repoRoot, 'pyproject.toml'));
    if (!reqs.length && !pyproject) return;
    if ((await sh(repoRoot, 'python3 --version', 10_000)).code !== 0) return;
    const t0 = Date.now();
    const cmds = [...reqs.map((f) => `python3 -m pip install -q --user -r ${shq(f)}`), ...(!reqs.length && pyproject ? ['python3 -m pip install -q --user -e .'] : []),
        // tests are run with pytest almost everywhere; harmless when it is already there
        ...(fs.existsSync(path.join(repoRoot, 'tests')) ? ['python3 -c "import pytest" 2>/dev/null || python3 -m pip install -q --user pytest'] : [])];
    const r = await sh(repoRoot, cmds.join(' && '), 5 * 60_000);
    await emit('deps.installed', { python: true, ok: r.code === 0, files: reqs, seconds: Math.round((Date.now() - t0) / 1000), ...(r.code === 0 ? {} : { tail: String(r.out).slice(-300) }) });
}

/** Where a fresh repository token comes from (the runner sets it: the control plane mints one for this run's repository).
 *  A GitHub App installation token lasts ONE hour; a step can run longer — and its final save must still push. */
let tokenSource: (() => Promise<string | null>) | null = null;
export function setGithubTokenSource(fn: (() => Promise<string | null>) | null): void { tokenSource = fn; }
export class RepoToken {
    private at = Date.now();
    constructor(private t?: string) {}
    /** The token, renewed first when it is older than 45 minutes (no-op for a token that never expires: no source). */
    async get(): Promise<string | undefined> {
        if (this.t && tokenSource && Date.now() - this.at > 45 * 60_000) {
            const fresh = await tokenSource().catch(() => null);
            if (fresh) { this.t = fresh; this.at = Date.now(); }
        }
        return this.t;
    }
}
function makePushDeployPort(baseBranch: string, fullName: string, tok: RepoToken): DeployPort {
    const sbxRoot = process.env.AIDLC_SANDBOX_ROOT || path.join(os.tmpdir(), 'aidlc-sandboxes');
    return {
        async openPr(branch: string, body: string): Promise<{ prUrl: string }> {
            if (!SAFE_BRANCH.test(branch) || branch.includes('..') || !SAFE_REF(baseBranch)) throw new Error('refusing to open a pull request: unexpected branch name');
            const sandboxId = branch.replace(/^aidlc\//, '');
            const wt = path.join(sbxRoot, sandboxId);
            // The engine sometimes emits escaped newlines (literal "\n") in the PR body — unescape so the
            // Markdown renders.
            const md = body.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\t/g, '  ').trim();
            const title = (md.split('\n').find((l) => l.trim()) || `AIDLC: ${branch}`).replace(/^#+\s*/, '').replace(/^(.{0,72})(\s.*)?$/s, (all, head, rest) => (rest ? `${head}…` : all)).slice(0, 73);
            await sh(wt, 'git add -A');
            await sh(wt, `git ${AUTHOR()} commit -m ${shq(title)} --no-verify`);
            const token = await tok.get();
            const push = await sh(wt, `git ${ghAuth(token)} push -u origin ${shq(branch)} --force-with-lease`);
            // A failed push or an unconfirmed open is a FAILURE with its reason — never a placeholder link behind a gate.
            if (push.code !== 0) throw new Error(`could not push the work branch ${branch}: ${scrub(push.out).slice(-300)}`);
            // Token present → open the PR via REST (works headless). Else fall back to the gh CLI (local dev).
            if (token) {
                const url = await openPrRest(fullName, token, branch, baseBranch, title, md);
                if (!url) throw new Error(`GitHub did not confirm a pull request for ${branch}`);
                return { prUrl: url };
            }
            const bodyFile = path.join(os.tmpdir(), `aidlc-pr-${sandboxId}.md`);
            fs.writeFileSync(bodyFile, md.slice(0, 60000));
            const pr = await sh(wt, `gh pr create --base ${shq(baseBranch)} --head ${shq(branch)} --title ${shq(title)} --body-file ${shq(bodyFile)} --draft`);
            try { fs.unlinkSync(bodyFile); } catch { /* ignore */ }
            const url = (pr.out.match(/https:\/\/github\.com\/\S+\/pull\/\d+/) || [])[0];
            if (!url) throw new Error(`the pull request for ${branch} could not be confirmed: ${pr.out.slice(-300)}`);
            return { prUrl: url };
        },
        // Reached only with auto-merge switched on for the workspace (an explicit opt-in) and after the PR gate was
        // approved. Merges through GitHub — its branch rules and required checks still apply — and reports what GitHub said.
        async merge(prUrl: string) {
            const token = await tok.get();
            const m = /^https:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(String(prUrl));
            if (!token || !m || `${m[1]}/${m[2]}`.toLowerCase() !== fullName.toLowerCase()) return { merged: false };
            const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
            const H = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json', 'User-Agent': 'sliploop' };
            const cur: any = await (await fetch(`${api}/repos/${m[1]}/${m[2]}/pulls/${m[3]}`, { headers: H })).json().catch(() => ({}));
            if (cur?.merged) return { merged: true };
            if (cur?.draft && cur?.node_id) await fetch(`${api}/graphql`, { method: 'POST', headers: H, body: JSON.stringify({ query: 'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}', variables: { id: cur.node_id } }) }).catch(() => undefined);
            const r = await fetch(`${api}/repos/${m[1]}/${m[2]}/pulls/${m[3]}/merge`, { method: 'PUT', headers: H, body: JSON.stringify({ merge_method: 'squash', ...(cur?.head?.sha ? { sha: cur.head.sha } : {}) }) });
            const j: any = await r.json().catch(() => ({}));
            if (!r.ok || !j?.merged) throw new Error(String(j?.message || `GitHub answered ${r.status}`).slice(0, 300));
            return { merged: true };
        },
        // Deploys, verification and rollbacks are run by the CONTROL PLANE after the merge (src/deploy/release.ts), with
        // the release permissions — never from a step's sandbox. An empty deployRef says "nothing observed here".
        async trigger() { return { deployRef: '' }; },
        async watch() { return { healthy: true }; },
        async rollback() { return { rolledBack: false }; },
    };
}

function buildModel(provider: string, modelId: string, baseURL: string | undefined, apiKey: string): Model {
    if (provider === 'anthropic' || provider === 'claude') return new ClaudeModel({ apiKey, model: modelId });
    const known = OPENAI_COMPAT_PROVIDERS[provider];
    const url = baseURL || known?.baseURL;
    if (!url) throw new Error(`AIDLC local engine: unknown provider '${provider}' and no modelBaseURL`);
    // Generous output cap: deepseek-v4-pro etc. are reasoning models (reasoning tokens draw from the output budget).
    const maxTokens = Number(process.env.AIDLC_MODEL_MAX_TOKENS) || 16000;
    return new OpenAICompatModel({ baseURL: url, apiKey, model: modelId, maxTokens, providerLabel: known?.label || provider });
}

function withTokenCounter(m: Model, add: (n: number, input?: number, cached?: number) => void): Model {
    const w: Model = { id: m.id, generate: async (i) => { const t = await m.generate(i); add(t.usage?.totalTokens || 0, t.usage?.promptTokens || 0, t.usage?.cachedTokens || 0); return t; } };
    if (m.generateStream) w.generateStream = async (i, cb) => { const t = await m.generateStream!(i, cb); add(t.usage?.totalTokens || 0, t.usage?.promptTokens || 0, t.usage?.cachedTokens || 0); return t; };
    return w;
}

// The in-process CLI adapter (below) runs unattended, so it auto-approves the pre-deploy gates. The
// platform never does this: it passes the tenant's governance setting (default: approve nothing).
const CLI_AUTO_APPROVE: Stage[] = ['prd', 'ux', 'dev', 'fix', 'testing', 'analytics', 'gtm'];

const sbxRoot = (): string => process.env.AIDLC_SANDBOX_ROOT || path.join(os.tmpdir(), 'aidlc-sandboxes');

/** Commit whatever the stage changed and push the work branch. This is what lets the NEXT step — in a
 *  brand-new sandbox, possibly days later after a human approves a gate — pick the work up again. */
export async function commitAndPushBranch(sandboxId: string, branch: string, message: string, token?: string, o: { publishIfAbsent?: boolean } = {}): Promise<{ branch: string; pushed: boolean; head?: string }> {
    if (!SAFE_ID.test(sandboxId) || !SAFE_BRANCH.test(branch) || branch.includes('..')) throw new Error('refusing to push: unexpected branch or sandbox name');
    const wt = path.join(sbxRoot(), sandboxId);
    if (!fs.existsSync(path.join(wt, '.git'))) return { branch, pushed: false };
    await sh(wt, 'git add -A');
    // Commit only when something is staged; a failed commit is an error, never "nothing to do".
    if ((await sh(wt, 'git diff --cached --quiet')).code !== 0) {
        const c = await sh(wt, `git ${AUTHOR()} commit -m ${shq(message.slice(0, 200))} --no-verify`);
        if (c.code !== 0) throw new Error(`could not commit the work: ${c.out.slice(-300)}`);
    }
    const head = String((await sh(wt, 'git rev-parse HEAD')).out).trim();
    const unpushed = async (): Promise<number> => Number(String((await sh(wt, 'git rev-list --count HEAD --not --remotes=origin')).out).trim()) || 0;
    // Ask the remote itself what the work branch holds, by exact ref. Exit 2 = it is not there; anything else = could not ask.
    const ls = await sh(wt, `git ${ghAuth(token)} ls-remote --exit-code origin ${shq(`refs/heads/${branch}`)}`);
    const remoteHead = ls.code === 0 ? String(ls.out).trim().split(/\s+/)[0] : '';
    if (remoteHead && remoteHead === head) return { branch, pushed: true, head };                       // already there
    if (ls.code !== 0 && ls.code !== 2 && (await unpushed()) === 0) return { branch, pushed: true, head };   // could not ask, and nothing here is new
    // A branch that is absent and has nothing of its own is only published when a later step will need to find it.
    // Once a pull request holds the work (it may be merged and its branch deleted), an empty branch is just litter.
    if (ls.code === 2 && o.publishIfAbsent === false && (await unpushed()) === 0) return { branch, pushed: true, head };
    if (remoteHead) {
        // The remote branch has moved on from what we hold (a person pushed to it). If everything here is already in it,
        // there is nothing to send — and the commit to look for next time is still ours.
        await sh(wt, `git ${ghAuth(token)} fetch origin ${shq(`refs/heads/${branch}`)}`);
        if ((await sh(wt, 'git merge-base --is-ancestor HEAD FETCH_HEAD')).code === 0) return { branch, pushed: true, head };
    }
    // Push HEAD to the work branch by name — what was committed is what arrives, whatever branch is checked out —
    // and WITHOUT force: the remote only moves forward. If someone pushed to the branch during this step, or HEAD has
    // wandered off the branch's history, git refuses and the step says so, rather than overwriting anything.
    const push = await sh(wt, `git ${ghAuth(token)} push origin ${shq(`HEAD:refs/heads/${branch}`)}`);
    if (push.code !== 0) throw new Error(/non-fast-forward|fetch first|rejected/i.test(push.out)
        ? `the work branch ${branch} on the repository has commits this step does not have (someone pushed to it, or the work was moved off the branch). Nothing was overwritten. Use "Revise" to continue from what is there.`
        : `could not push the work branch ${branch} (check the token or app can write to this repository, and that no rule blocks aidlc/* branches): ${push.out.slice(-300)}`);
    return { branch, pushed: true, head };
}
/** A URL that is really a pull request — not one of the "push-failed://…" markers a failed open leaves behind. */
const realPr = (u: unknown): boolean => typeof u === 'string' && /^https:\/\/\S+\/pull\/\d+/.test(u);
/** A ref name we will pass to git inside single quotes: nothing that could end the quote, start an option or hide a path trick. */
const SAFE_REF = (v: string): boolean => !!v && v.length <= 250 && !/['\s\\\u0000-\u001f]/.test(v) && !v.startsWith('-') && !v.includes('..');
const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,200}$/, SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** Resuming in a fresh sandbox: bring the work branch back as a worktree at the path the engine expects. */
/** "Bring your code": make an existing remote branch available locally and return the ref to build on. */
export async function prepareStartBranch(repoRoot: string, branch: string, token?: string): Promise<string> {
    if (!SAFE_BRANCH.test(branch) || branch.includes('..')) throw new Error(`"${branch}" is not a valid branch name`);
    const r = await sh(repoRoot, `git ${ghAuth(token)} fetch origin "+refs/heads/${branch}:refs/remotes/origin/${branch}"`);
    if (r.code !== 0) throw new Error(`the branch "${branch}" does not exist on the repository — push it first, or start from the default branch`);
    return `origin/${branch}`;
}

export async function restoreWorktree(repoRoot: string, info: SandboxInfo, baseBranch: string, token?: string, o: { mustExist?: boolean; verifyHead?: boolean } = {}): Promise<SandboxInfo> {
    if (!SAFE_ID.test(info.sandboxId) || !SAFE_BRANCH.test(info.branch) || info.branch.includes('..')) throw new Error('the saved work branch has an unexpected name — submit the work item again');
    const wt = path.join(sbxRoot(), info.sandboxId);
    const next: SandboxInfo = { ...info, worktree: wt, repoRoot };
    if (fs.existsSync(path.join(wt, '.git'))) return next;
    await sh(repoRoot, `mkdir -p ${shq(sbxRoot())}`);
    const fetched = await sh(repoRoot, `git ${ghAuth(token)} fetch origin ${shq(`${info.branch}:${info.branch}`)}`);
    if (fetched.code === 0) {
        // Existing is not enough: it must contain what the last step ended on. A branch that is behind (a push that
        // was refused after the branch had been published) would otherwise be built on as if the work were there.
        if (o.verifyHead !== false && info.head && /^[0-9a-f]{7,64}$/.test(info.head) && (await sh(repoRoot, `git merge-base --is-ancestor ${info.head} ${shq(info.branch)}`)).code !== 0)
            throw new Error(`the work branch ${info.branch} on the repository does not contain the latest work (its last push did not arrive). Use "Revise" on the build stage to redo it.`);
        const r = await sh(repoRoot, `git worktree add ${shq(wt)} ${shq(info.branch)}`);
        if (r.code !== 0) throw new Error(`could not restore the work branch ${info.branch}: ${r.out.slice(-300)}`);
    } else {
        // The branch is not on the remote. That is fine only if nothing was ever built on it; otherwise starting
        // again from the base would silently throw the earlier work away.
        if (o.mustExist) throw new Error(`the work branch ${info.branch} is not on the repository, so the earlier changes cannot be restored. Use "Revise" on the build stage to redo them.`);
        const r2 = await sh(repoRoot, `git worktree add -B ${shq(info.branch)} ${shq(wt)} ${baseBranch ? shq(`origin/${baseBranch}`) : ''}`);
        if (r2.code !== 0) throw new Error(`could not restore the work branch ${info.branch}: ${r2.out.slice(-300)}`);
    }
    // Same convenience a fresh worktree gets: reuse the clone's installed dependencies if it has any.
    const nm = path.join(wt, 'node_modules');
    if (!fs.existsSync(nm) && fs.existsSync(path.join(repoRoot, 'node_modules'))) await fs.promises.symlink(path.join(repoRoot, 'node_modules'), nm, 'dir').catch(() => undefined);
    return next;
}

/** Run ONE step of a work item on the real engine. Pure with respect to the platform: no DataStore, no
 *  TenantContext — only the job (work item + repo + config + JIT secrets + the persisted engine document
 *  + the action to take) and an emit callback. This is what the isolated runner executes. */
export async function runAidlcJob(job: RunJob, emit: JobEmit): Promise<JobOutput> {
    const { config } = job;
    const apiKey = job.secrets.MODEL_API_KEY || job.secrets.ANTHROPIC_API_KEY || '';
    if (!apiKey) throw new Error('no model API key for this workspace (add one in Settings)');

    // GitHub auth for clone/push/PR: the repo-scoped token the control plane resolved (a GitHub-App
    // installation token, or the tenant's fine-grained PAT). Without one, fall back to local `gh`
    // (operator dev mode only — a sandbox has no gh auth).
    const ghToken = job.secrets.GITHUB_TOKEN || undefined;
    const gh = new RepoToken(ghToken);   // renewed when a long step needs it later (pushes, the pull request)
    const repoRoot = await ensureLocalClone(job.repo.fullName, ghToken);
    await emit('local.clone_ready', { repo: job.repo.fullName, auth: ghToken ? 'token' : 'gh-cli' });
    // A Python project's dependencies, installed once here — otherwise every step's agent spends turns discovering that
    // pytest (or the app's own packages) is missing and installing them itself. Best effort, time-boxed, never fails the step.
    await preparePythonDeps(repoRoot, emit);

    // The context index: refreshed from the fresh clone (only files whose content changed are re-read), then
    // used to hand every stage the code map and the files most relevant to THIS work item — so the agents do
    // not pay to rediscover the repository on every run. No model calls are involved.
    let spine: Spine | null = null;
    try {
        const t0 = Date.now();
        spine = await buildSpine(repoRoot, { repo: job.repo.fullName, previous: job.spine });
        await emit('context.indexed', { files: spine.stats.indexed, reused: spine.stats.reused, read: spine.stats.read, ms: Date.now() - t0, commit: spine.commit.slice(0, 12) });
    } catch (e: any) { await emit('context.index_failed', { error: String(e?.message || e).slice(0, 200) }); }
    const prior = job.engineItem as WorkItem | undefined;
    const workText = [job.workItem.title, job.workItem.rawRequest, prior?.prd?.problem, ...(prior?.prd?.acceptanceCriteria || []), ...((prior?.conversation || []).filter((c) => c.role === 'user').slice(-4).map((c) => c.text)), job.action?.type === 'message' || job.action?.type === 'revise' ? job.action.text : ''].filter(Boolean).join('\n');
    // AIDLC_CONTEXT=0 runs a step WITHOUT the index in its brief — only for measuring what the index saves.
    const ctxBrief = process.env.AIDLC_CONTEXT === '0' ? { map: '', relevant: '', hits: [] } : briefFor(spine, workText, 12, (job.semanticPaths || []).filter((p) => typeof p === 'string').slice(0, 60));
    if (ctxBrief.hits.length) await emit('context.retrieved', { files: ctxBrief.hits.map((h) => h.path), byMeaning: (job.semanticPaths || []).length });

    const provider = config.modelProvider || 'deepseek';
    let costTokens = 0, inputTokens = 0, cachedTokens = 0;
    const add = (n: number, input = 0, cached = 0) => { costTokens += n; inputTokens += input; cachedTokens += cached; };
    // A model per stage (tenant config): each override is built once; a stage on a different provider uses
    // that provider's own key (MODEL_API_KEY_<PROVIDER>), falling back to the workspace key for the default one.
    const stageModels = new Map<string, Model>();
    const modelFor = (stage: Stage): Model | undefined => {
        const o = config.stageModels?.[stage];
        if (!o?.model) return undefined;
        const prov = o.provider || provider, id = `${prov}:${o.model}`;
        if (!stageModels.has(id)) {
            const key = job.secrets[`MODEL_API_KEY_${prov.toUpperCase()}`] || (prov === provider ? apiKey : '');
            if (!key) throw new Error(`no API key saved for the ${prov} model chosen for ${stage} (add it in Settings → Models)`);
            stageModels.set(id, withTokenCounter(buildModel(prov, o.model, prov === provider ? config.modelBaseURL : undefined, key), add));
        }
        return stageModels.get(id);
    };
    const model = withTokenCounter(buildModel(provider, config.model, config.modelBaseURL, apiKey), add);
    const criticModel = withTokenCounter(buildModel(provider, config.criticModel || config.model, config.modelBaseURL, apiKey), add);

    // The engine's work-item document lives in memory for this step and is CHECKPOINTED to the control
    // plane on every change, so the console's stage panels update live and the next step can resume.
    const store = new InMemoryWorkItemStore();
    let latest: WorkItem | null = null, sentAt = 0, timer: NodeJS.Timeout | null = null;
    const checkpoint = (force = false): void => {
        if (!latest) return;
        if (timer) { clearTimeout(timer); timer = null; }
        const wait = 1500 - (Date.now() - sentAt);
        if (force || wait <= 0) { sentAt = Date.now(); void emit('engine.checkpoint', { item: latest as unknown as Record<string, unknown> }); }
        else timer = setTimeout(() => checkpoint(true), wait);
    };
    store.onChange = (wi) => { latest = wi; checkpoint(); };

    let itemId = '';
    if (job.engineItem) {
        const wi = JSON.parse(JSON.stringify(job.engineItem)) as WorkItem;
        wi.targetRepo = repoRoot;   // LOCAL mode: the target is the clone path in THIS sandbox
        // The spend ceiling follows the workspace setting: raising it lets an item that reached the old ceiling continue.
        if (config.tokenBudgetPerRun && wi.budget && (wi.budget.ceilingTokens || 0) < config.tokenBudgetPerRun) wi.budget = { ...wi.budget, ceilingTokens: config.tokenBudgetPerRun };
        if (job.startBranch) await prepareStartBranch(repoRoot, job.startBranch, ghToken);
        // Once a building stage has produced a branch, that branch MUST come back — never a fresh one off the base.
        // The work branch must come back — never a fresh one off the base — while it is the ONLY copy of the work:
        // something was built and no pull request holds it yet. It may legitimately be gone once a pull request
        // exists (merged, branch deleted), and a revise is exactly the way to rebuild it.
        const rebuilds = job.action?.type === 'revise' && ['triage', 'research', 'prd', 'ux', 'dev', 'fix', 'infra_plan', 'infra_change'].includes(job.action.stage);   // these re-do the build
        const onlyCopy = !!wi.dev?.branch && !realPr(wi.deploy?.prUrl) && !rebuilds;
        if (wi.sandbox) wi.sandbox = await restoreWorktree(repoRoot, wi.sandbox, job.startBranch || job.repo.defaultBranch, ghToken, { mustExist: onlyCopy, verifyHead: !rebuilds });   // a rebuild may start from a branch that is behind; nothing else may
        // A previous step that died mid-stage leaves the stage marked as in progress. Nothing is in progress now.
        if (['running', 'dispatched'].includes(String(wi.status?.state))) wi.status = { ...wi.status, state: 'pending' };
        store.seed(wi); itemId = wi.id;
    }

    const log = new InMemoryDecisionLog();
    const pushDeploy = makePushDeployPort(job.repo.defaultBranch, job.repo.fullName, gh);
    const portsFactory = (_repoFullName: string): AidlcServicePorts => {
        const ports = makeLocalAidlcPorts(store, repoRoot);
        // After a building stage the engine commits + pushes the work branch (so the PR has a head, and so a
        // later step can restore it).
        ports.sandbox.commitAndPush = async (sandboxId, message) => commitAndPushBranch(sandboxId, `aidlc/${sandboxId}`, message, await gh.get());
        return { ...ports, deploy: pushDeploy };   // real push/PR deploy port
    };

    const onEvent = (e: AidlcEvent): void => {
        if (process.env.AIDLC_E2E_LOG) console.log(`   · ${e.type}${(e as any).stage ? ' [' + (e as any).stage + ']' : ''}`);
        void emit(e.type, e as unknown as Record<string, unknown>);
    };

    const sup = new Supervisor({
        store, portsFactory, dispatcher: new LocalDispatcher(), log, model, criticModel,
        targetRepo: repoRoot, baseBranch: job.startBranch ? await prepareStartBranch(repoRoot, job.startBranch, ghToken) : job.repo.defaultBranch,   // targetRepo = the local clone PATH (sandbox.create uses it as repoRoot)
        config: {
            autoApproveStages: (job.autoApproveStages || []) as Stage[],   // default: a human approves every gate
            maxConcurrentWorkItems: Math.max(1, config.maxConcurrentRuns),
            autoMerge: config.autoMerge === true,                           // the workspace's setting (default off: a person merges)
            defaultBudgetTokens: config.tokenBudgetPerRun || 0,            // fail-closed spend ceiling per work item
        },
        onEvent,
        sinks: { bus: (e) => { void emit(`obs.${e.type}`, e as unknown as Record<string, unknown>); } },
        qualityOn: true, tokensSoFar: () => costTokens,
        modelFor, rules: job.rules, memories: job.memories, memoryBudget: job.memoryBudget, contextMap: ctxBrief.map || undefined,
        reference: [referenceFrom(job.attachments, job.config.modelProvider), ctxBrief.relevant, job.knowledge].filter(Boolean).join('\n\n') || undefined,
    });

    const a = job.action || { type: 'start' as const };
    if (a.type !== 'start' && !itemId) throw new Error('this work item has no saved state to continue from — submit it again');
    let done: WorkItem | null = null; let thrown: unknown = null;
    // Stop a few minutes BEFORE the sandbox's hard limit, so the save below (push the worktree, persist the document) runs:
    // a step killed by the cluster at its deadline would lose everything it did.
    const softLimit = job.timeLimitMs ? Math.max(60_000, job.timeLimitMs - 4 * 60_000) : 0;
    let limitTimer: NodeJS.Timeout | undefined;
    const body = async (): Promise<void> => {
        if (a.type === 'start') {
            const wi = job.workItem;
            const created = await sup.submit({ requester: wi.createdBy || 'platform', channel: 'api', rawRequest: wi.rawRequest }, wi.title || wi.rawRequest.slice(0, 60), repoRoot, undefined, job.workflow as WorkItem['workflow']);
            itemId = created.id;
            done = await sup.advance(itemId);
        } else if (a.type === 'gate') done = await sup.decideGate(itemId, a.decision, a.note, a.by);
        else if (a.type === 'answer') done = await sup.answerClarify(itemId, a.answers, a.by);
        else if (a.type === 'message') { done = await sup.message(itemId, a.text, undefined, a.by); if (['pending', 'running', 'dispatched'].includes(String(done.status?.state))) done = await sup.advance(itemId); }
        else if (a.type === 'revise') done = await sup.reviseStage(itemId, a.stage as Stage, a.text, undefined, a.by);
        else if (a.type === 'merged') done = await sup.markMerged(itemId, a.by, a.note, a.mergedBy, a.recordOnly);
        else done = await sup.deferRequirement(itemId, a.reqId, a.reason, a.by);
    };
    try {
        await (softLimit ? Promise.race([body(), new Promise<never>((_, rej) => { limitTimer = setTimeout(() => rej(new Error(`the step reached its ${Math.round((job.timeLimitMs || 0) / 60000)}-minute limit and was stopped; re-run the stage to continue from where it got to`)), softLimit); limitTimer.unref?.(); })]) : body());
    } catch (e) { thrown = e; } finally { if (limitTimer) clearTimeout(limitTimer); }

    // Whatever happened, the work must outlive this sandbox: push what is in the worktree and persist the
    // latest document — also when the engine threw part-way through a stage.
    const final = (itemId ? await store.get(itemId) : null) || done;
    let pushError = '';
    if (final?.sandbox) {
        // Publish an absent, empty branch only while no pull request holds the work.
        const res = await commitAndPushBranch(final.sandbox.sandboxId, final.sandbox.branch, `Sliploop: checkpoint (${final.status.stage})`, await gh.get(), { publishIfAbsent: !realPr(final.deploy?.prUrl) }).catch((e) => { pushError = String(e?.message || e); return null; });
        // Remember the commit the work reached (pushed or not): the next sandbox must find it on the branch.
        const wtDir = path.join(sbxRoot(), final.sandbox.sandboxId);
        const head = res?.head || (fs.existsSync(path.join(wtDir, '.git')) ? String((await sh(wtDir, 'git rev-parse HEAD')).out).trim() : '');
        if (/^[0-9a-f]{7,64}$/.test(head)) final.sandbox = { ...final.sandbox, head };
    }
    if (final) { latest = final; checkpoint(true); }
    const fail = (message: string): never => { throw Object.assign(new Error(message), { spent: { costTokens, inputTokens, cachedTokens } }); };
    if (thrown) fail(`${(thrown as any)?.message || thrown}${pushError ? ` — and the work in progress could not be saved: ${pushError}` : ''}`);
    if (!final) return fail('the engine produced no state for this step');
    if (pushError) fail(pushError);

    const st = String(final.status?.state || '');
    const prUrl: string | undefined = final.deploy?.prUrl || undefined;
    // Only a real terminal/pausing state is reported as such. Anything else (pending, running, dispatched)
    // means the step ended without the engine reaching a stopping point — that is a failure, not a pass.
    if (!['awaiting_input', 'awaiting_gate', 'failed', 'passed', 'skipped'].includes(st)) fail(`the step ended while ${final.status?.stage || 'a stage'} was still ${st || 'unfinished'} — nothing was decided. Use "Revise" on that stage to run it again.`);
    const state: RunState = st === 'awaiting_input' ? 'awaiting_input' : st === 'awaiting_gate' ? 'awaiting_gate' : st === 'failed' ? 'failed' : 'passed';
    // Remember what this work item changed, so later ones in the same area start from it.
    if (spine && final.dev?.filesTouched?.length && final.deploy?.prUrl) spine = withFeature(spine, { title: job.workItem.title, paths: final.dev.filesTouched, summary: String(final.dev.diffSummary || ''), workItemId: final.id });
    return { state, costTokens, prUrl, stage: String(final.status?.stage || ''), engineItem: final, spine: spine || undefined, inputTokens, cachedTokens };
}

/** Build (or refresh) the repository's context index and stop. Runs when a repository is connected, so the
 *  first work item already starts grounded. No model, no tokens. */
export async function runIndexJob(job: RunJob, emit: JobEmit): Promise<JobOutput> {
    const ghToken = job.secrets.GITHUB_TOKEN || undefined;
    const repoRoot = await ensureLocalClone(job.repo.fullName, ghToken);
    const t0 = Date.now();
    const spine = await buildSpine(repoRoot, { repo: job.repo.fullName, previous: job.spine });
    await emit('context.indexed', { files: spine.stats.indexed, reused: spine.stats.reused, read: spine.stats.read, ms: Date.now() - t0, commit: spine.commit.slice(0, 12) });
    return { state: 'passed', costTokens: 0, spine };
}

/** In-process adapter: builds the job from the tenant context and runs it in THIS process. Used by the
 *  operator CLI / e2e slice (unattended, so pre-deploy gates are auto-approved). The HTTP control plane
 *  does not use it — it runs jobs in a sandbox instead (see sandbox/process.ts and sandbox/k8s.ts). */
export class LocalAidlcEngine implements Engine {
    async run(input: EngineRunInput): Promise<EngineRunOutput> {
        const { ctx, run, config } = input;
        const wi = await ctx.getWorkItem(run.workItemId);
        if (!wi) throw new Error(`work item not found: ${run.workItemId}`);
        const repo = await ctx.getRepo(wi.repoId);
        if (!repo) throw new Error(`repo not found: ${wi.repoId}`);
        const secrets: Record<string, string> = { ...input.secrets };
        if (!secrets.MODEL_API_KEY && process.env.AIDLC_OPENAI_COMPAT_API_KEY) secrets.MODEL_API_KEY = process.env.AIDLC_OPENAI_COMPAT_API_KEY;
        if (!secrets.GITHUB_TOKEN && process.env.GITHUB_TOKEN) secrets.GITHUB_TOKEN = process.env.GITHUB_TOKEN;
        return runAidlcJob({
            runId: run.id, tenantId: ctx.tenantId, engine: 'aidlc', config, secrets,
            action: input.action || { type: 'start' }, engineItem: input.engineItem, autoApproveStages: CLI_AUTO_APPROVE,
            workItem: { title: wi.title, rawRequest: wi.rawRequest, createdBy: wi.createdBy },
            repo: { fullName: repo.fullName, defaultBranch: repo.defaultBranch },
        }, input.emit);
    }
}

/** Turn the human's attached files into something every stage can use. Text files are inlined into the brief
 *  (works with any model). Images and PDFs are handed to the model as files when the provider can read them
 *  (Anthropic); otherwise the agent is told they exist but cannot be viewed, so it asks instead of guessing. */
export function referenceFrom(attachments: RunJob['attachments'], _provider?: string): string {
    const list = attachments || [];
    if (!list.length) { setInlineFiles([]); return ''; }
    const isText = (m: string, n: string) => /^text\//.test(m) || /^application\/(json|xml|x-yaml|yaml)$/.test(m) || /\.(md|txt|json|ya?ml|csv)$/i.test(n);
    const parts: string[] = ['REFERENCE FILES attached by the human — treat them as part of the request:'];
    const binary: Array<{ mimeType: string; dataBase64: string; name?: string }> = [];
    let budget = 60_000;
    for (const a of list) {
        if (isText(a.mimeType, a.name)) {
            if (budget < 200) { parts.push(`- ${a.name} was attached but is not shown here (the reference text limit was reached). Ask the human for the part that matters.`); continue; }
            const full = Buffer.from(a.dataBase64, 'base64').toString('utf8'), text = full.slice(0, Math.min(20_000, budget));
            budget -= text.length;
            parts.push(`--- ${a.name} ---\n${text}${text.length < full.length ? '\n… (cut here)' : ''}\n--- end of ${a.name} ---`);
        } else {
            // Stages can run on different models, and only some can view images or PDFs. Say what is true for all.
            binary.push({ mimeType: a.mimeType, dataBase64: a.dataBase64, name: a.name });
            parts.push(`- ${a.name} (${a.mimeType}) was attached. If you can see it alongside your first message, use it. If you cannot see it, do NOT guess its contents — ask the human to describe what matters in it.`);
        }
    }
    setInlineFiles(binary.slice(0, 4));
    return parts.join('\n');
}
