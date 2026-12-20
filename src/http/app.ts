// HTTP API — the control-plane surface the web app (and tenants' own tooling) call. Thin: validate + call
// the framework-agnostic services in service.ts. Zero-dependency (node:http). Run dispatch is async (a run
// takes minutes): POST /work-items returns 202 immediately and the client follows the run's event stream.
//
// createApp() builds the server without listening, so tests can drive the real routes on an ephemeral port.

import { termsHtml, refundsHtml, deliveryHtml, businessBlock, POLICIES_UPDATED, type Business } from './legal/policies';
import { INR_PER_MILLION_TOKENS, CREDITS_PER_TOKEN } from '../billing/razorpay';
import { PRIVACY_HTML, PRIVACY_UPDATED } from './legal/privacy';
import { isPeak, nextOffPeak, OFFPEAK_RATE, platformModelIsDeepseek } from '../billing/offpeak';
import { POSTS } from './blog/posts';
import { billableTokens, CACHED_TOKEN_RATE } from '../billing/meter';
import { LiveHub, withLive, changeOfAudit } from './live';
import { createPublicApi, PRE_AUTH } from './api/public';
import { sendMail, invitationMail, mailConfigured } from '../notify/mail';
import { docMutate, docListAll } from '../db/store';
import { addKnowledge, allKnowledge, setKnowledgeStatus, knowledgeText, fillKnowledgeVectors, type Knowledge, type KScope } from '../memory/knowledge';
import { fillMemoryVectors, allMemories, getMemory, createMemory, editMemory, restoreVersion, setStatus, rateMemory, memoryBudget, knowledgeBudget, clampBudget, MemoryError, MemoryForbidden, LEVELS, BIN_DAYS, MEMORY_SETTINGS_KEY, type Memory } from '../memory/memory';
import os from 'node:os';
import zlib from 'node:zlib';
import http from 'node:http';
import crypto from 'node:crypto';
import { resolveConfig } from '../tenancy/config';
import { assertPublicUrlCore } from '../net/public-url';
import { ReleaseEngine, RELEASE_GATES, releaseStatusOf, type ReleaseActor } from '../deploy/release';
import { DEPLOY_DOC, cleanDeployConfig, detectSuggestions, type DeployConfig } from '../deploy/config';
import { doraOf } from '../deploy/dora';
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import type { DataStore } from '../db/store';
import { EnvelopeSecretProvider } from '../secrets/envelope';
import { InMemoryMeter } from '../billing/meter';
import { embedConfig, probeEmbeddings, syncVectors, cancelSyncs, CONTEXT_VEC_DOC, type EmbedCfg } from '../context/embed';
import { MEMORY_USED_DOC, KNOWLEDGE_USED_DOC, dispatchRun, finishRun, lifeOf, requestCancel, cancelReason, RUN_DONE_DOC, indexRepo, ENGINE_DOC, SETTINGS_DOC, RULES_DOC, META_DOC, ATTACH_DOC, CONTEXT_DOC, CONTEXT_STATUS_DOC, TOKENS_DOC, PACKAGES, type DispatchDeps } from '../runs/dispatch';
import type { RunAction } from '../runs/job';
import { SandboxedEngine } from '../runs/engine.sandboxed';
import { TenantContext } from '../tenancy/context';
import { connectInstallation, whitelistRepo, storeSecret, costSummary, signup, login, ssoSignIn, acceptInvite, changePassword, revokeSessions, UserError, rememberWorkspace, pickMembership, addMembership, createWorkspaceFor, syncIdentity } from '../service';
import { RazorpayBilling, StoreCreditsLedger, CreditsMeter } from '../billing/razorpay';
import type { Claims } from '../auth/auth';
import { verifyToken } from '../auth/auth';
import { sealJson, openJson } from '../secrets/envelope';
import { setting } from '../config/secrets';
import { redactSecrets } from '../runs/job';
import {
    SESSION_COOKIE, SESSION_ABSOLUTE_S, CSRF_HEADER, CSRF_VALUE, issueSession, readSession, shouldRefresh, cookieHeader, clearCookieHeader,
} from '../auth/session';
import type { User, Run } from '../types';
import {
    enabledProviders, newState, checkState, googleAuthorizeUrl, googleExchange,
    githubAuthorizeUrl, githubUserToken, githubProfile, githubIdentity, githubUserHasInstallation, githubUserWritableRepos, githubUserCanCreateRepos, splitName, type SsoProvider,
} from '../auth/oauth';
import {
    githubAppFromEnv, installUrl, getInstallation, listInstallationRepos, mintInstallationToken,
    verifyWebhookSignature, LEAST_PRIV_PERMISSIONS, DEPLOY_PERMISSIONS,
} from '../onboarding/github';
import { DeployGitHub, GithubPermissionError, grantMessage } from '../deploy/github';
import type { SandboxProvider } from '../sandbox/provider';
import { RunnerHub } from '../sandbox/hub';
import { ProcessSandboxProvider } from '../sandbox/process';
import { K8sJobSandboxProvider, FallbackSandboxProvider } from '../sandbox/k8s';

export interface AppOptions {
    store: DataStore;
    /** Override the sandbox provider (tests). Default: chosen from env — see pickSandbox(). */
    sandbox?: (hub: RunnerHub, callbackBaseUrl: () => string) => SandboxProvider;
    engine?: 'aidlc' | 'fake';
    htmlDir?: string;
    /** Throttle the unauthenticated auth endpoints per client address (default on). */
    rateLimit?: boolean;
}
export interface App { server: http.Server; hub: RunnerHub; deps: DispatchDeps; sandboxKind: string; engineKind: string; reapInterruptedRuns(): Promise<number>; pingIndexNow(): Promise<{ sent: number }>; tickSchedules(now?: number, o?: { awaitPoll?: boolean }): Promise<number>; heartbeat(): Promise<void>; drain(): number; isDraining(): boolean; inflightCount(): number; pollStops(): Promise<number>; reconcilePayments(now?: number): Promise<number>; pollLive(): Promise<number>; live: LiveHub;
    /** Progress every release in flight (deploys, verification windows, measurements) — the minute ticker calls the same. */
    releaseTick(): Promise<number> }

/** A caller mistake → 400 with the message (anything else is a 500 with a generic message). */
const BadRequest = UserError;

let ruleSeq = 0, auditSeq = 0;
/** Constant-time string comparison. Compares BYTES, so a same-length string with multi-byte characters cannot make it throw. */
function safeEq(a: string, b: string): boolean { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y); }
/** decodeURIComponent that turns a malformed escape into "no such thing" instead of a 500. */
function decodeSeg(v: string | undefined): string { try { return decodeURIComponent(v || ''); } catch { return ''; } }
const PLATFORM = '_platform';            // records that belong to the deployment, not to one workspace
const PAY_PENDING_DOC = 'pay_pending', PAY_DONE_DOC = 'pay_done';
const INVITES_DOC = 'invites', SCHEDULES_DOC = 'schedules', SIGNALS_DOC = 'signals', METRICS_DOC = 'metrics', PROPOSALS_DOC = 'proposals', ORDERS_DOC = 'orders';
const TOPUP_INR = [500, 2000, 10000];
/** The platform's own model: what a workspace without a key of its own runs on (through the model proxy). */
const PLATFORM_MODEL = (): string => process.env.AIDLC_PLATFORM_MODEL || process.env.AIDLC_OPENAI_COMPAT_MODEL || 'deepseek-flash';
const PLATFORM_MODEL_BASE = (): string => (process.env.AIDLC_PLATFORM_MODEL_BASE_URL || process.env.AIDLC_OPENAI_COMPAT_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
const RUN_OWNER_DOC = 'run_owner', PODS_DOC = 'pods', RUN_REC_DOC = 'run_rec', STOP_REQ_DOC = 'stop_req';
/** pull request (owner/name#n) → its work item; events from GitHub waiting for a running step to finish. */
const BRAND_ASSETS = new Set(['logo.svg', 'logo-green.svg', 'logo-mono.svg', 'favicon-32.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'og.png', 'og.jpg', 'wordmark.png']);
/** llms.txt — a plain summary for AI answer engines (what Sliploop is, what it does, where the docs are). */
const LLMS_TXT = (base: string): string => `# Sliploop

> Sliploop turns one line of intent into shipped, tested, measured software: specialist AI agents take a request through triage, a PRD, design, code, tests and a pull request, and the analytics that decide what to build next. Every risky step is held at a human gate. Open source (AGPL-3.0); hosted at ${base}.

## What it does
- Pipeline: triage → PRD → UX (when needed) → build → test (real browser for web apps) → pull request → merge → analytics.
- Human gates: PRD approval, design approval, requirements coverage, pull-request approval, merge confirmation. Self-approval blocked; several approvers can be required.
- GitHub: changes arrive as pull requests from the Sliploop GitHub App; approve, request changes, comment, merge or close on GitHub or in Sliploop — both stay in step.
- Models: Anthropic Claude and any OpenAI-compatible provider (DeepSeek, Qwen, GLM, OpenRouter, Groq…), on your own keys or prepaid credits; a model can be chosen per stage.
- Security: each step runs in its own isolated Kubernetes pod with a short-lived token for one repository; secrets are encrypted and decrypted just in time; the platform's own model key never enters a run.
- Cost: agent context is kept cache-friendly; input served from the provider's prompt cache is charged at a tenth.
- Auto-fix: a failing CI run can open a gated fix; failing checks on a Sliploop pull request can be fixed in one click.

## Pages
- [Home](${base}/): overview, pricing, FAQ
- [Docs](${base}/docs): quickstart, pipeline, gates, GitHub pull requests, models, plans and credits, security, API
- [Contact](${base}/contact): request a walkthrough
- [Status](${base}/status)

## Blog
${POSTS.map((x) => `- [${x.title}](${base}/blog/${x.slug}): ${x.description}`).join('\n')}
`;
const PR_INDEX_DOC = 'pr_index', GH_PENDING_DOC = 'gh_pending', PR_APPROVED_DOC = 'pr_approved';
const POD = process.env.HOSTNAME || os.hostname();
const ARTIFACT_IDX_DOC = 'artifact_idx', GH_ACCESS_DOC = 'gh_access', QUEUED_DOC = 'queued';
const ARTIFACTS_DOC = 'artifacts', CHATUSERS_DOC = 'chatusers', CHATLINKS_DOC = 'chatlinks', TICKETS_DOC = 'tickets', SOURCES_DOC = 'metric_sources';
const artifactCount = new Map<string, number>();
const verifying = new Map<string, Promise<unknown>>();
const proxyUse = new Map<string, { calls: number; open: number }>();
const PAGES: Record<string, string> = { home: 'home.html', signin: 'signin.html', app: 'ui.html', docs: 'docs.html', contact: 'contact.html', status: 'status.html', blog: 'blog.html' };

function pickSandbox(hub: RunnerHub, callbackBaseUrl: () => string): { provider: SandboxProvider; kind: string } {
    const want = (process.env.AIDLC_SANDBOX || '').trim();
    const proc = new ProcessSandboxProvider({ hub, callbackBaseUrl });
    const image = (process.env.AIDLC_RUNNER_IMAGE || '').trim();
    const k8sOk = K8sJobSandboxProvider.available() && !!image;
    if (want === 'process' || (want !== 'k8s-job' && !k8sOk)) return { provider: proc, kind: 'process' };
    if (!k8sOk) {
        // Asked for per-run pods but this process cannot launch them (no service-account token, or no runner
        // image). Refuse to start only when a fallback is explicitly forbidden; otherwise run degraded, loudly.
        const msg = 'AIDLC_SANDBOX=k8s-job needs an in-cluster service account token and AIDLC_RUNNER_IMAGE';
        if ((process.env.AIDLC_SANDBOX_FALLBACK || 'process').trim() === 'none') throw new Error(msg);
        console.warn(`[aidlc] ${msg} — falling back to the process sandbox for every run`);
        return { provider: proc, kind: 'process (k8s-job unavailable)' };
    }
    const k8s = new K8sJobSandboxProvider({
        hub, image,
        callbackBaseUrl: (process.env.AIDLC_CALLBACK_URL || '').trim() || callbackBaseUrl,
        fallbackUrl: (process.env.AIDLC_CALLBACK_FALLBACK_URL || '').trim() || undefined,
        imagePullSecret: (process.env.AIDLC_RUNNER_PULL_SECRET || '').trim() || undefined,
        serviceAccount: (process.env.AIDLC_RUNNER_SERVICE_ACCOUNT || '').trim() || undefined,
        resources: {
            requests: { cpu: process.env.AIDLC_RUNNER_CPU_REQUEST || '100m', memory: process.env.AIDLC_RUNNER_MEMORY_REQUEST || '256Mi' },
            limits: { memory: process.env.AIDLC_RUNNER_MEMORY_LIMIT || '1536Mi' },
        },
        env: Object.fromEntries(['AIDLC_MODEL_MAX_TOKENS', 'AIDLC_GIT_AUTHOR_NAME', 'AIDLC_GIT_AUTHOR_EMAIL', 'AIDLC_FAKE_STEP_MS']
            .filter((k) => process.env[k]).map((k) => [k, String(process.env[k])])),
    });
    // A step in the process sandbox shares the control plane's pod and user: the repository's code could read the
    // control plane's own secrets from there. So with per-run pods available, that fallback has to be asked for.
    if ((process.env.AIDLC_SANDBOX_FALLBACK || 'none').trim() !== 'process') return { provider: k8s, kind: 'k8s-job' };
    console.warn('[aidlc] AIDLC_SANDBOX_FALLBACK=process — a step whose pod cannot start will run INSIDE the control plane pod. Do not use this on a shared deployment.');
    return { provider: new FallbackSandboxProvider(k8s, proc), kind: 'k8s-job (fallback: process)' };
}

export function createApp(opts: AppOptions): App {
    // Live updates (src/http/live.ts): every run change written through `store` tells the browsers watching that workspace.
    const live = new LiveHub(opts.store, POD, PLATFORM);
    const store = withLive(opts.store, live);
    const secrets = new EnvelopeSecretProvider();
    const ledger = new StoreCreditsLedger(store);   // durable prepaid-credits wallet
    const rzp = RazorpayBilling.fromEnv();   // null until RAZORPAY_KEY_ID/SECRET are set
    const hub = new RunnerHub();
    const UI_BUILD = new Date().toISOString();   // stamped per server start; shows in <meta> + /version
    const htmlDir = opts.htmlDir || path.join(process.cwd(), 'src', 'http');

    const server = http.createServer((req, res) => { void handle(req, res); });
    const localBase = (): string => { const a = server.address(); return `http://127.0.0.1:${a && typeof a === 'object' ? a.port : Number(process.env.PORT) || 8787}`; };
    const picked = opts.sandbox ? { provider: opts.sandbox(hub, localBase), kind: 'custom' } : pickSandbox(hub, localBase);
    const engineKind = opts.engine || ((process.env.AIDLC_ENGINE || '').trim() === 'fake' ? 'fake' : 'aidlc');
    if (engineKind === 'fake') console.warn('[aidlc] AIDLC_ENGINE=fake — runs are SCRIPTED (no model, no git). Never use this in production.');

    const ghApp = () => githubAppFromEnv();
    const deps: DispatchDeps = {
        store, secrets, meter: new CreditsMeter(new InMemoryMeter(), ledger), sandbox: picked.provider,
        credits: { balance: (t) => ledger.balance(t), platformKey: () => !!process.env.AIDLC_OPENAI_COMPAT_API_KEY },
        // Every model call through the proxy is its own record (no read-modify-write): any number of instances can count one run.
        proxiedTokens: async (rid) => { const docs = await store.docList<{ n: number }>(PLATFORM, useKind(rid), { limit: 1000 }).catch(() => []);
            const others = docs.filter((d) => d.key !== POD).reduce((a, d) => a + (Number(d.data?.n) || 0), 0), mine = Number(docs.find((d) => d.key === POD)?.data?.n) || 0;
            return others + Math.max(mine, hub.proxiedTokens(rid)); },   // this instance's own count may be ahead of its last write
        prOpened: async (tid, wid, url) => { await indexPr(tid, wid, url); },   // the address the step reported, verified with GitHub before it is trusted
        afterStep: async (tid, wid) => { await release.afterStep(tid, wid).catch((e) => console.error('[release] after step:', e?.message || e)); },   // a fresh merge starts its release (src/deploy)
        concurrencyMax: (t) => concurrencyMax(t),
        proxiedRawTokens: async (rid) => { const docs = await store.docList<{ n: number; raw?: number }>(PLATFORM, useKind(rid), { limit: 1000 }).catch(() => []);
            const r = (d: { data: { n: number; raw?: number } }) => Number(d.data?.raw ?? d.data?.n) || 0;
            const others = docs.filter((d) => d.key !== POD).reduce((a, d) => a + r(d), 0), mine = r(docs.find((d) => d.key === POD) || { data: { n: 0 } });
            return others + Math.max(mine, hub.proxiedRaw(rid)); },
        claimRun: async (tid, rid) => { await store.docPut(PLATFORM, RUN_OWNER_DOC, rid, { pod: POD, tenantId: tid, at: new Date().toISOString() }); },
        recordRun: (rid, rec) => { const { secrets: sec, ...rest } = rec as Record<string, any>; return mergeRunRec(rid, (cur) => ({ ...rest, pod: POD, ...(sec ? { sealed: sealJson({ ...(openJson<Record<string, string>>(cur.sealed) || {}), ...sec }) } : {}) })); },
        forgetRun: async (rid) => {
            await store.docDelete(PLATFORM, RUN_REC_DOC, rid).catch(() => undefined); await store.docDelete(PLATFORM, RUN_OWNER_DOC, rid).catch(() => undefined);
            for (const d of await store.docList(PLATFORM, useKind(rid), { limit: 1000 }).catch(() => [])) await store.docDelete(PLATFORM, useKind(rid), d.key).catch(() => undefined);
            await store.docDelete(PLATFORM, RUN_DONE_DOC, rid).catch(() => undefined); await store.docDelete(PLATFORM, STOP_REQ_DOC, rid).catch(() => undefined);
        },
        embeddings: (t) => embeddingsFor(t),
        memoryScope: async (t, w, repoId) => {
            const who = await submitterOf(t, w as any).catch(() => w.createdBy);
            const u = who ? ((await store.getUser(t, who).catch(() => null)) || (await store.listUsers(t)).find((x) => x.email === who) || null) : null;
            const groups = u ? (await groupsOf(t)).filter((g) => g.members.includes(u.id) || g.members.includes(u.email)).map((g) => g.id) : [];
            return { submitter: u ? { id: u.id, email: u.email, groups } : null, productIds: (await productsOf(t)).filter((p) => p.repoIds.includes(repoId)).map((p) => p.id) };
        },
        github: {
            // Short-lived, scoped to ONE repository, least privilege.
            mintRepoToken: async (installationGhId, repoFullName) => {
                const cfg = ghApp();
                if (!cfg) throw new Error('the GitHub App is not configured on this deployment');
                const { token } = await mintInstallationToken(cfg, installationGhId, { repositories: [repoFullName.split('/').pop()!], permissions: { ...LEAST_PRIV_PERMISSIONS } });
                return token;
            },
        },
        engine: new SandboxedEngine({
            engine: engineKind,
            platformModelKey: process.env.AIDLC_OPENAI_COMPAT_API_KEY || undefined,
            platformModel: PLATFORM_MODEL(), platformCriticModel: process.env.AIDLC_PLATFORM_CRITIC_MODEL || undefined,
            // A shared git token would let any workspace act on any repository that token can reach. It exists only
            // for single-operator local development, and must be asked for by name.
            platformGitToken: process.env.AIDLC_DEV_SHARED_GIT_TOKEN === '1' ? (process.env.GITHUB_TOKEN || undefined) : undefined,
        }),
    };

    const ctxs = new Map<string, TenantContext>();
    const ctxFor = (tid: string): TenantContext => { const c = ctxs.get(tid) || new TenantContext(store, tid); ctxs.set(tid, c); return c; };

    // ── releases (src/deploy): after the merge — deploy, verify, roll back, measure — run here, never in a sandbox ──
    /** A GitHub client with the release permissions for this repository (and a GitOps repository it names). */
    async function releaseGithub(tid: string, repoId: string, also: string[] = []): Promise<DeployGitHub> {
        const c = ctxFor(tid), repo = await c.getRepo(repoId);
        if (!repo) throw new Error('repository not found');
        const inst = (await c.listInstallations()).find((i) => i.id === repo.installationId);
        if (!inst) throw new Error('the GitHub connection for this repository was removed — reconnect it in Settings');
        let token: string | null;
        if (inst.kind === 'app') {
            const cfg = ghApp(); if (!cfg) throw new Error('the GitHub App is not configured on this deployment');
            try { token = (await mintInstallationToken(cfg, inst.installationId, { repositories: [...new Set([repo.fullName, ...also].map((n) => n.split('/').pop()!))], permissions: { ...DEPLOY_PERMISSIONS } })).token; }
            catch (e: any) { if (/\b422\b|not granted|permission/i.test(String(e?.message || e))) throw new GithubPermissionError(grantMessage('run this release')); throw e; }
        } else token = await secrets.get(c, 'GITHUB_TOKEN');
        if (!token) throw new Error('no GitHub access for this repository — connect the GitHub App or save a GITHUB_TOKEN');
        return new DeployGitHub({ api: (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''), token, repo: repo.fullName });
    }
    const release = new ReleaseEngine({
        store, github: releaseGithub,
        repo: async (tid, rid) => { const r = await ctxFor(tid).getRepo(rid); return r ? { id: r.id, fullName: r.fullName, defaultBranch: r.defaultBranch } : null; },
        workItem: async (tid, wid) => { const w = await ctxFor(tid).getWorkItem(wid); return w ? { id: w.id, repoId: w.repoId, createdAt: w.createdAt, title: w.title } : null; },
        audit: (tid, actor, action, target, detail) => audit(tid, actor as unknown as User, action, target, detail),
        publish: (tid, wid) => live.publish(tid, 'workitem', wid),
        busy: async (tid, wid) => (await ctxFor(tid).listRuns()).some((r) => r.workItemId === wid && (r.state === 'running' || r.state === 'queued')),
        metrics: async (tid) => (await store.docList<any>(tid, METRICS_DOC, { limit: 200 })).map((x) => x.data).filter((x) => x && Array.isArray(x.points)),
        secret: (tid, name) => secrets.get(ctxFor(tid), name),
        changed: (tid, wid) => { void notifyStopped(tid, wid).catch(() => undefined); },
        measureMs: () => (process.env.AIDLC_MEASURE_WINDOW_MS != null && process.env.AIDLC_MEASURE_WINDOW_MS !== '' ? Number(process.env.AIDLC_MEASURE_WINDOW_MS) : undefined),
    });

    // ── helpers ─────────────────────────────────────────────────────────────────────────────────────────
    /** Write a body, compressed when the browser accepts it and it is worth it (pages and event trails are large text). */
    function endCompressed(res: http.ServerResponse, code: number, headers: Record<string, string | string[] | number>, body: string) {
        const accept = String((res as any).req?.headers?.['accept-encoding'] || '');
        let buf: Buffer = Buffer.from(body, 'utf8'), enc = '';
        if (buf.length > 1400) {
            if (/\bbr\b/.test(accept)) { buf = zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }); enc = 'br'; }
            else if (/\bgzip\b/.test(accept)) { buf = zlib.gzipSync(buf, { level: 6 }); enc = 'gzip'; }
        }
        res.writeHead(code, { ...headers, ...(enc ? { 'Content-Encoding': enc, Vary: 'Accept-Encoding' } : {}), 'Content-Length': buf.length });
        res.end(buf);
    }
    function send(res: http.ServerResponse, code: number, body: unknown, headers: Record<string, string | string[]> = {}) {
        endCompressed(res, code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }, JSON.stringify(body));
    }
    async function readRaw(req: http.IncomingMessage, limit = 1024 * 1024): Promise<Buffer> {
        const chunks: Buffer[] = []; let n = 0;
        for await (const c of req) { n += (c as Buffer).length; if (n > limit) throw new BadRequest('request body too large'); chunks.push(c as Buffer); }
        return Buffer.concat(chunks);
    }
    async function readJson(req: http.IncomingMessage, limit?: number): Promise<any> {
        const raw = (await readRaw(req, limit)).toString('utf8');
        if (!raw) return {};
        try { const j = JSON.parse(raw); return j && typeof j === 'object' ? j : {}; } catch { throw new BadRequest('request body is not valid JSON'); }
    }
    const str = (v: unknown, max = 500): string => (typeof v === 'string' ? v : '').trim().slice(0, max);
    function cookies(req: http.IncomingMessage): Record<string, string> {
        const out: Record<string, string> = {};
        for (const part of String(req.headers.cookie || '').split(';')) {
            const i = part.indexOf('='); if (i < 0) continue;
            try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* skip a malformed cookie */ }
        }
        return out;
    }
    /** The externally-visible origin (redirect URIs must match what's registered with the provider). */
    let lastBase = (process.env.APP_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');   // for links built outside a request (notifications)
    function publicBase(req: http.IncomingMessage): string {
        const fixed = (process.env.APP_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
        return (lastBase = /^https?:\/\/[^/]+/.test(fixed) ? fixed : `http://${req.headers.host || 'localhost'}`);
    }
    function setCookie(req: http.IncomingMessage, name: string, value: string, maxAgeSec: number): string {
        const secure = publicBase(req).startsWith('https://') ? '; Secure' : '';
        return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
    }
    function redirect(res: http.ServerResponse, to: string, cookie?: string | string[]) {
        res.writeHead(302, { Location: to, 'Cache-Control': 'no-store', ...(cookie ? { 'Set-Cookie': cookie } : {}) });
        res.end();
    }
    const signinError = (res: http.ServerResponse, msg: string, clear: string[]) =>
        redirect(res, `/signin?error=${encodeURIComponent(msg)}`, clear);

    // Small in-memory limiter for the unauthenticated auth endpoints (per client address).
    const hits = new Map<string, { n: number; reset: number }>();
    function limited(req: http.IncomingMessage, bucket: string, max: number, windowMs: number): boolean {
        if (opts.rateLimit === false) return false;
        // Behind the ingress, the LAST X-Forwarded-For entry is the one our proxy appended; earlier entries
        // are whatever the client sent and must not be trusted to pick the bucket.
        const ip = String(req.headers['x-forwarded-for'] || '').split(',').pop()!.trim() || req.socket.remoteAddress || 'unknown';
        const key = `${bucket}:${ip}`, now = Date.now();
        const h = hits.get(key);
        if (!h || h.reset < now) { hits.set(key, { n: 1, reset: now + windowMs }); if (hits.size > 5000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k); return false; }
        return ++h.n > max;
    }

    // ── sessions ────────────────────────────────────────────────────────────────────────────────────────
    const isSecure = (req: http.IncomingMessage): boolean => publicBase(req).startsWith('https://');
    /** The Set-Cookie header that starts (or refreshes) a browser session for this user. */
    function sessionCookieFor(req: http.IncomingMessage, user: User, s0?: number): string {
        const s = issueSession(user, s0);
        return cookieHeader(s.token, Math.max(60, s.expiresAt - Math.floor(Date.now() / 1000)), isSecure(req));
    }
    // The user row is needed on every request (revocation + current role); cache it briefly.
    const userCache = new Map<string, { at: number; user: User | null }>();
    async function loadUser(tid: string, uid: string): Promise<User | null> {
        const hit = userCache.get(uid);
        if (hit && Date.now() - hit.at < 10_000) return hit.user && hit.user.tenantId === tid ? hit.user : null;
        const user = await store.getUser(tid, uid);
        userCache.set(uid, { at: Date.now(), user });
        if (userCache.size > 2000) for (const [k, v] of userCache) if (Date.now() - v.at > 10_000) userCache.delete(k);
        return user;
    }
    interface Auth { claims: Claims; user: User; via: 'cookie' | 'bearer' }
    /** Who is calling? The session cookie (browsers) or an Authorization: Bearer token (API clients).
     *  Returns 'csrf' when a cookie-authenticated request tries to change state without the CSRF header. */
    async function authenticate(req: http.IncomingMessage, res: http.ServerResponse): Promise<Auth | 'csrf' | null> {
        { const pre = (req as any)[PRE_AUTH] as Auth | undefined; if (pre) return pre; }   // a console route run as a person by the public API (src/http/api/public.ts)
        const bearerTok = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || '').trim())?.[1];
        if (bearerTok?.startsWith('ak.')) return authenticateKey(bearerTok);
        const via: Auth['via'] = bearerTok ? 'bearer' : 'cookie';
        const c = readSession(bearerTok || cookies(req)[SESSION_COOKIE]);
        if (!c) return null;
        const user = await loadUser(c.tid, c.sub);
        if (!user || user.disabled || (c.ver ?? 0) !== (user.sessionVersion || 0)) return null;   // removed, or signed out everywhere
        if (via === 'cookie') {
            const method = req.method || 'GET';
            if (method !== 'GET' && method !== 'HEAD' && req.headers[CSRF_HEADER] !== CSRF_VALUE) return 'csrf';
            // Sliding refresh: an active user's cookie is renewed about once a day, up to the absolute cap.
            if (shouldRefresh(c) && !res.headersSent) res.setHeader('Set-Cookie', sessionCookieFor(req, user, c.s0 ?? c.iat));
        }
        return { claims: { ...c, role: user.role }, user, via };
    }
    /** Workspace API keys (for CI, scripts and the CLI): `ak.<workspace>.<key id>.<secret>`. Only a hash of
     *  the secret is stored. A key acts as a member — it can start and read work, never approve an
     *  owner/admin gate or change settings. */
    async function authenticateKey(token: string): Promise<Auth | null> {
        const [, tid, id, secret] = token.split('.');
        if (!tid || !id || !secret) return null;
        const k = await store.docGet<ApiKey>(tid, KEYS_DOC, id);
        if (!k || k.revokedAt) return null;
        const a = Buffer.from(sha256(secret)), b = Buffer.from(k.hash);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
        // A key acts for the person who made it: it stops working when they are removed, disabled, or no longer an owner or admin.
        const maker = (await store.listUsersByEmail(k.createdBy).catch(() => [])).find((x) => x.tenantId === tid && !x.disabled && (x.role === 'owner' || x.role === 'admin'));
        if (!maker) return null;
        // Compare-and-swap: a revoke that lands meanwhile is never overwritten by this bookkeeping write.
        if (!k.lastUsedAt || Date.now() - Date.parse(k.lastUsedAt) > 60_000) void docMutate<ApiKey>(store, tid, KEYS_DOC, id, (cur) => (cur && !cur.revokedAt ? { ...cur, lastUsedAt: new Date().toISOString() } : undefined)).catch(() => undefined);
        const user = { id: `key:${id}`, tenantId: tid, email: `api-key:${k.name}`, role: 'member', createdAt: k.createdAt } as User;
        return { claims: { sub: user.id, tid, role: 'member', email: user.email, exp: Math.floor(Date.now() / 1000) + 60 }, user, via: 'bearer' };
    }
    const sessionInfo = (c: Claims) => ({ expiresAt: c.exp, absoluteExpiresAt: (c.s0 ?? c.iat ?? c.exp) + SESSION_ABSOLUTE_S });
    /** Only ever send someone back into the app — never to an arbitrary URL. */
    const safeNext = (n: string | null): string => (n && /^\/app(\/[A-Za-z0-9_\-/]*)?(\?link=[A-Za-z0-9_-]{16,40})?$/.test(n) ? n : '/app');
    const inlineJson = (o: unknown): string => JSON.stringify(o).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

    /** Which screen a /app/... address shows, and the data to paint it with. Mirrors route() in ui.html. */
    async function initialFor(tid: string, actor: { id: string; role: string }, p: string): Promise<{ view: string; work?: unknown; events?: unknown; items?: unknown } | null> {
        const path = p.replace(/\/+$/, '') || '/app'; let m: RegExpExecArray | null;
        if (/^\/app\/settings(\/[a-z]+)?$/.test(path)) return { view: 'settings' };
        if ((m = /^\/app\/work\/([A-Za-z0-9_]+)$/.exec(path))) {
            const work = await workItemView(tid, actor, m[1]);
            if (!work) return { view: 'console' };
            // The work item rides along (small); its activity trail (can be large) is fetched right after the first paint.
            return { view: 'console', work };
        }
        const views: Record<string, string> = { '/app': 'tasks', '/app/tasks': 'tasks', '/app/new': 'new', '/app/autofix': 'autofix', '/app/analytics': 'analytics', '/app/new-product': 'product', '/app/work': 'console', '/app/runs': 'console', '/app/connect': 'onboard' };
        if (/^\/app\/prd(\/[A-Za-z0-9_]+)?$/.test(path)) return { view: 'prd' };
        const view = views[path] || (/^\/app\/runs\//.test(path) ? 'console' : 'tasks');
        return view === 'tasks' ? { view, items: await workItemList(tid, { limit: 25 }) } : { view };   // the console picker loads its own groups   // the same page size the Tasks pager uses
    }
    const VIEW_TITLES: Record<string, string> = { onboard: 'Get started', tasks: 'Tasks', new: 'New work', console: 'Run console', settings: 'Settings', prd: 'PRD studio', autofix: 'Auto-fix', analytics: 'Analytics & Observability', product: 'New product' };
    const NAV_OF: Record<string, string> = { onboard: '', new: '' };
    const FORMS_JS = fs.readFileSync(path.join(htmlDir, 'forms.js'), 'utf8').replace(/<\/script/gi, '<\\/script');
    function serveHtml(res: http.ServerResponse, name: string, boot?: unknown, page?: { fill: Record<string, string>; path: string; ld?: unknown[] }) {
        // Analytics only on public pages — never in the signed-in app (PRDs, code and settings stay out of third parties; sign-ups
        // are reported from the server), never on sign-in (its address can carry an invitation token, a credential).
        const analytics = name !== 'app' && name !== 'signin' && !(boot as { signedIn?: boolean } | undefined)?.signedIn;
        let html = fs.readFileSync(path.join(htmlDir, PAGES[name]), 'utf8');
        if (page) for (const [k, v] of Object.entries(page.fill)) html = html.split(`{{${k}}}`).join(v);   // the blog template
        // Version watcher: when a new build is deployed, an open tab shows an "Update" toast (focus/interval poll).
        const watcher = `<script>(function(){var B=${JSON.stringify(UI_BUILD)};console.info('Sliploop UI build',B);var shown=false;`
            + `function toast(){if(shown)return;shown=true;`
            + `var s=document.createElement('style');s.textContent='@keyframes aidlcpulse{50%{box-shadow:0 0 0 5px rgba(124,242,155,0)}}';document.head.appendChild(s);`
            + `var t=document.createElement('div');`
            + `t.innerHTML='<span style=\\'width:7px;height:7px;border-radius:50%;background:#7CF29B;display:inline-block;box-shadow:0 0 0 0 rgba(124,242,155,.6);animation:aidlcpulse 2s infinite\\'></span><span>New version available</span><button style=\\'all:unset;cursor:pointer;background:#7CF29B;color:#06321d;font-weight:700;padding:5px 12px;border-radius:7px;font-size:12.5px\\'>Update</button>';`
            + `t.style.cssText='position:fixed;left:50%;bottom:20px;transform:translateX(-50%) translateY(8px);z-index:99999;display:flex;align-items:center;gap:11px;background:#161d29;border:1px solid #2d3a4d;border-radius:12px;padding:10px 12px 10px 15px;color:#eef2f7;font-family:system-ui,-apple-system,sans-serif;font-size:13px;box-shadow:0 14px 44px rgba(0,0,0,.55);opacity:0;transition:opacity .25s ease,transform .25s ease';`
            + `document.body.appendChild(t);requestAnimationFrame(function(){t.style.opacity='1';t.style.transform='translateX(-50%) translateY(0)'});`
            + `t.onclick=function(){location.reload()};}`
            + `function chk(){fetch('/version',{cache:'no-store'}).then(function(r){return r.json()}).then(function(j){if(j&&j.build&&j.build!==B)toast()}).catch(function(){})}`
            + `setInterval(chk,120000);document.addEventListener('visibilitychange',function(){if(!document.hidden)chk()});chk();`
            + `})();</script>`;
        // Global CTA fix: `.btn{all:unset}` resets box-sizing to content-box, so `.btn.block` (width:100%)
        // + padding overflowed its container. Restore border-box for all buttons.
        const globalFix = `<style>.btn,.authbtn,.btn.block,button.btn{box-sizing:border-box!important}.invalid{border-color:var(--crit,#e5484d)!important;box-shadow:0 0 0 1px var(--crit,#e5484d)}.ferr{color:var(--crit,#e5484d);font-size:12.5px;margin:5px 0 2px;line-height:1.4}</style>`;
        // Form validation, the same on every page (rules are declared by each page): src/http/forms.js.
        const formsJs = `<script>${FORMS_JS}</script>`;
        // Server-provided state: the page renders the right thing immediately (no client-side auth round trip).
        if (boot !== undefined) { const tag = `<script>window.__BOOT__=${inlineJson(boot)}</script>`; const at = html.lastIndexOf('<script>'); html = at > 0 ? html.slice(0, at) + tag + html.slice(at) : html.replace('<body>', () => `<body>${tag}`); }
        // Paint the right screen from the first byte: unhide it, light its nav entry, set the page title — before any
        // script runs. (The script then fills it from the data above, without another request.)
        const init = name === 'app' ? (boot as any)?.initial as { view?: string; work?: any } | null : null;
        if (init?.view && VIEW_TITLES[init.view]) {
            const v = init.view, nav = NAV_OF[v] ?? v, wiTitle = v === 'console' && init.work?.workItem?.title ? String(init.work.workItem.title) : '';
            const escH = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
            html = html.replace(`id="v-${v}" hidden`, `id="v-${v}"`)
                .replace('<button data-view="tasks" class="on">', '<button data-view="tasks">')
                .replace(`<button data-view="${nav}">`, `<button data-view="${nav}" class="on">`)
                .replace('<h1 id="ptitle" style="font-size:18px">Tasks</h1>', `<h1 id="ptitle" style="font-size:18px">${escH(VIEW_TITLES[v])}</h1>`)
                .replace('<title>Sliploop · workspace</title>', `<title>${escH(wiTitle || VIEW_TITLES[v])} · Sliploop</title>`);
            if (v === 'console' && init.work) html = html.replace('<div id="c-empty">', '<div id="c-empty" hidden>').replace('<div id="c-live" hidden>', '<div id="c-live">').replace('<h2 id="c-title">Work item</h2>', `<h2 id="c-title">${escH(wiTitle)}</h2>`);
        }
        // The breadcrumb's first item is the workspace: painted by the server so it never flashes "workspace".
        const wsName = name === 'app' ? String((boot as any)?.tenant?.name || '') : '';
        if (wsName) html = html.replace('<span class="bcws">workspace</span>', `<span class="bcws">${wsName.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))}</span>`);
        html = html
            .replace('</head>', () => `${headTags(name, html, page, analytics)}${globalFix}${formsJs}<meta name="aidlc-build" content="${UI_BUILD}"></head>`)
            .replace('</body>', `${watcher}</body>`);
        const nonce = crypto.randomBytes(16).toString('base64');
        html = html.replace(/<script(?=[\s>])/g, `<script nonce="${nonce}"`);
        // HTML is never cached — the inline CSS lives in it, so a stale HTML = stale everything.
        endCompressed(res, 200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0', Pragma: 'no-cache', Expires: '0',
            'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
            'X-Frame-Options': 'SAMEORIGIN',
            // Scripts: only tags carrying this response's nonce (plus the payment provider's checkout, loaded on demand).
            // No inline event handlers, no plugins, no <base> rewriting.
            'Content-Security-Policy': `frame-ancestors 'self'; script-src 'nonce-${nonce}' https://checkout.razorpay.com${analytics ? analyticsScriptSrc(name) : ''}; object-src 'none'; base-uri 'none'`,
        }, html);
    }
    /** Where analytics scripts may load from — only the ones that are switched on. */
    function analyticsScriptSrc(_name: string): string {
        const out: string[] = [];
        if (setting('AIDLC_OPENAI_PIXEL_ID')) out.push('https://bzrcdn.openai.com');
        return out.length ? ' ' + out.join(' ') : '';
    }
    const posthogHost = (): string => (setting('AIDLC_POSTHOG_HOST') || 'https://us.i.posthog.com').replace(/\/+$/, '');
    /** PostHog's app (links in its toolbar), for the region its ingestion host is in. */
    const posthogUi = (): string => (/\/\/eu\./.test(posthogHost()) ? 'https://eu.posthog.com' : 'https://us.posthog.com');
    const posthogAssets = (): string => posthogHost().replace('://us.i.', '://us-assets.i.').replace('://eu.i.', '://eu-assets.i.');
    /** Icons, share cards, structured data and (when configured) analytics for every page. Public pages are described for
     *  search engines and AI answer engines; the app itself is not indexed. */
    function headTags(name: string, html: string, page?: { path: string; ld?: unknown[] }, analytics = true): string {
        const base = String(setting('AIDLC_PUBLIC_URL') || `https://${process.env.AIDLC_DOMAIN || 'sliploop.dev'}`).replace(/\/+$/, '');
        const unent = (t: string) => t.replace(/&(amp|quot|lt|gt|#39);/g, (_m, e) => ({ amp: '&', quot: '"', lt: '<', gt: '>', '#39': "'" } as Record<string, string>)[e]);
        const attr = (t: string) => unent(t).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
        const title = (/<title>([^<]*)<\/title>/.exec(html)?.[1] || 'Sliploop').trim();
        const desc = (/<meta name="description" content="([^"]*)"/.exec(html)?.[1] || 'One line of intent becomes a PRD, a design, built and tested code, a deploy, and the analytics that decide what to build next — a governed pipeline of specialist AI agents with human gates.');
        const paths: Record<string, string> = { home: '/', docs: '/docs', contact: '/contact', status: '/status', signin: '/signin' };
        if (page) paths[name] = page.path;
        const pub = name in paths;
        const t: string[] = [
            '<link rel="icon" href="/favicon.svg" type="image/svg+xml">', '<link rel="icon" href="/assets/favicon-32.png" sizes="32x32" type="image/png">',
            '<link rel="apple-touch-icon" href="/apple-touch-icon.png">', '<link rel="manifest" href="/site.webmanifest">', '<meta name="theme-color" content="#0b0f14">',
        ];
        if (!pub) t.push('<meta name="robots" content="noindex, nofollow">');
        else {
            const url = base + paths[name];
            t.push(`<link rel="canonical" href="${url}">`, `<meta name="robots" content="${name === 'signin' ? 'noindex, follow' : 'index, follow, max-image-preview:large'}">`,
                '<meta property="og:type" content="website">', '<meta property="og:site_name" content="Sliploop">', `<meta property="og:url" content="${url}">`,
                `<meta property="og:title" content="${attr(title)}">`, `<meta property="og:description" content="${attr(desc)}">`,
                `<meta property="og:image" content="${base}/assets/og.jpg">`, '<meta property="og:image:type" content="image/jpeg">', '<meta property="og:image:width" content="1200">', '<meta property="og:image:height" content="630">',
                '<meta property="og:image:alt" content="Sliploop — one line of intent to shipped, tested, measured software">',
                '<meta name="twitter:card" content="summary_large_image">', `<meta name="twitter:title" content="${attr(title)}">`, `<meta name="twitter:description" content="${attr(desc)}">`, `<meta name="twitter:image" content="${base}/assets/og.jpg">`);
            if (name === 'home') {
                // Search-engine ownership proofs (Google Search Console, Bing Webmaster Tools, Yandex Webmaster), when set.
                for (const [env, meta] of [['AIDLC_GOOGLE_SITE_VERIFICATION', 'google-site-verification'], ['AIDLC_BING_SITE_VERIFICATION', 'msvalidate.01'], ['AIDLC_YANDEX_VERIFICATION', 'yandex-verification']]) {
                    const v = String(setting(env) || '').trim();
                    if (/^[A-Za-z0-9_\-=.]{4,120}$/.test(v)) t.push(`<meta name="${meta}" content="${v}">`);
                }
                // Structured data for search and AI answer engines; the FAQ is read from the page's own FAQ, so they never drift apart.
                const faq = [...html.matchAll(/<details class="kfq"[^>]*><summary>([\s\S]*?)<span class="pl">[\s\S]*?<div class="ans">([\s\S]*?)<\/div><\/details>/g)]
                    .map((m) => ({ '@type': 'Question', name: m[1].replace(/<[^>]+>/g, '').trim(), acceptedAnswer: { '@type': 'Answer', text: m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() } }));
                const ld = [
                    { '@context': 'https://schema.org', '@type': 'Organization', name: 'Sliploop', url: base, logo: `${base}/assets/icon-512.png`, sameAs: ['https://github.com/prateekladha/aidlc-platform'] },
                    { '@context': 'https://schema.org', '@type': 'SoftwareApplication', name: 'Sliploop', applicationCategory: 'DeveloperApplication', operatingSystem: 'Web', url: base, image: `${base}/assets/og.jpg`, description: desc,
                        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD', description: 'Free plan with a daily cap on new work items' }, license: 'https://www.gnu.org/licenses/agpl-3.0.html' },
                    ...(faq.length ? [{ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq }] : []),
                ];
                t.push(`<script type="application/ld+json">${inlineJson(ld)}</script>`);
            }
            if (page?.ld?.length) t.push(`<script type="application/ld+json">${inlineJson(page.ld)}</script>`);
        }
        // Analytics — loaded only when configured; conversions reported with slTrack(name, props).
        // In the app (only the load that reports a sign-up) just the pixel — PostHog hears about the sign-up from the server.
        const px = analytics ? setting('AIDLC_OPENAI_PIXEL_ID') : '', ph = analytics && name !== 'app' ? setting('AIDLC_POSTHOG_KEY') : '';
        const lines: string[] = [];
        if (px || ph) lines.push(`var SLSECRET=/[?&#](invite|link|token|code|state|next|key|secret|password)=/i,SLOK=!SLSECRET.test(location.href)&&!SLSECRET.test(document.referrer);function clean(u){try{var x=new URL(u);var k=new URLSearchParams();x.searchParams.forEach(function(v,n){if(/^utm_|^partner_id$/.test(n))k.set(n,v)});x.search=k.toString();x.hash='';return x.toString()}catch(e){return ''}}`);
        if (px) lines.push(`if(SLOK){(function(w,d,s,u){if(w.oaiq)return;var q=function(){q.q.push(arguments)};q.q=[];w.oaiq=q;var js=d.createElement(s);js.async=true;js.src=u;var f=d.getElementsByTagName(s)[0];f.parentNode.insertBefore(js,f)})(window,document,"script","https://bzrcdn.openai.com/sdk/oaiq.min.js");oaiq("init",{pixelId:${JSON.stringify(px)}});}`);
        // PostHog's own loader, through our first-party proxy (/relay): ad blockers do not drop it. Its bundle carries this
        // page's nonce; nothing else it could fetch later does (external dependencies and site apps are off), so no
        // remote PostHog setting can run script on our origin, and the script policy does not widen for it.
        if (ph) lines.push(`if(SLOK){var N=(document.currentScript&&document.currentScript.nonce)||'';!function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement("script")).type="text/javascript",p.crossOrigin="anonymous",p.async=!0,p.nonce=N,p.src=s.api_host+"/static/array.js",(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a="posthog",u.people=u.people||[],u.toString=function(t){var e="posthog";return"posthog"!==a&&(e+="."+a),t||(e+=" (stub)"),e},u.people.toString=function(){return u.toString(1)+".people (stub)"},o="capture identify alias people.set people.set_once set_config register register_once unregister opt_out_capturing has_opted_out_capturing opt_in_capturing reset isFeatureEnabled onFeatureFlags getFeatureFlag getFeatureFlagPayload reloadFeatureFlags group getActiveMatchingSurveys getSurveys onSessionId".split(" "),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);`
            + `posthog.init(${JSON.stringify(ph)},{api_host:location.origin+'/relay',ui_host:${JSON.stringify(posthogUi())},person_profiles:'identified_only',capture_pageview:true,`
            + `disable_external_dependency_loading:true,opt_in_site_apps:false,`
            + `sanitize_properties:function(pr){function c(o){if(o&&typeof o==='object')for(var k in o){if(typeof o[k]==='string'&&/^https?:\\/\\//.test(o[k]))o[k]=clean(o[k])}}c(pr);c(pr.$set);c(pr.$set_once);return pr}})}`);
        // slTrack(name, props, eventId): PostHog gets our names; the OpenAI pixel only its standard events, with the server's
        // event id so OpenAI keeps one of the browser and server reports.
        lines.push(`window.slTrack=function(n,p,id){try{var OA={lead:'lead_created',sign_up:'registration_completed'};if(window.oaiq&&OA[n])oaiq("measure",OA[n],{type:"customer_action"},id?{event_id:String(id)}:{});if(window.posthog)posthog.capture(n,p||{})}catch(e){}};`);
        t.push(`<script>${lines.join('')}</script>`);
        return t.join('');
    }

    // Only PostHog's own browser-SDK paths: its ingestion endpoints, this project's config, and its static bundles.
    const RELAY_INGEST = /^\/(e|i\/v0\/e|batch|capture|s|decide|flags|engage|track)\/?$/;
    async function relayPosthog(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        // Every response is inert on our origin: never a document, never script-capable beyond what our own pages load.
        const safe: Record<string, string> = { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin', 'Cache-Control': 'no-store' };
        const end = (code: number) => { if (!res.headersSent) res.writeHead(code, safe); res.end(); };
        try {
            const m = req.method || 'GET';
            if (m === 'OPTIONS') return end(204);
            if (m !== 'GET' && m !== 'POST') return end(405);
            if (limited(req, 'relay', 1200, 60_000)) return end(429);
            const rest = String(req.url || '').slice('/relay'.length), path0 = rest.split('?')[0];
            const key = setting('AIDLC_POSTHOG_KEY');
            const isStatic = m === 'GET' && /^\/static\/[A-Za-z0-9_.-]+\.js$/.test(path0) && !path0.includes('..');
            const isConfig = m === 'GET' && (path0 === `/array/${key}/config` || path0 === `/array/${key}/config.js`);
            if (!isStatic && !isConfig && !RELAY_INGEST.test(path0)) return end(404);
            const base = isStatic ? posthogAssets() : posthogHost();
            if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(base)) { console.error('[relay] AIDLC_POSTHOG_HOST must be an origin like https://us.i.posthog.com'); return end(503); }
            const target = new URL(base + rest);
            if (target.origin !== new URL(base).origin) return end(404);
            const fwd: Record<string, string> = { 'X-Forwarded-For': clientIpOf(req) };
            for (const h of ['content-type', 'content-encoding', 'user-agent', 'accept', 'accept-language']) { const v = req.headers[h]; if (typeof v === 'string') fwd[h] = v; }
            const body = m === 'POST' ? await readRaw(req, 5 * 1024 * 1024) : undefined;
            const r = await fetch(target, { method: m, headers: fwd, body, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
            if (r.status >= 300 && r.status < 400) { await r.body?.cancel().catch(() => undefined); return end(502); }
            // Only what the SDK needs back: script for the bundles, JSON (or nothing) for the rest.
            const ct = (r.headers.get('content-type') || '').toLowerCase();
            const ok = isStatic ? /^(application|text)\/javascript/.test(ct) : isConfig ? /^(application|text)\/javascript|^application\/json/.test(ct) : /^application\/json|^text\/plain/.test(ct) || !ct;
            if (!ok) { await r.body?.cancel().catch(() => undefined); return end(r.ok ? 502 : r.status); }
            const out = Buffer.from(await r.arrayBuffer());
            const hdr: Record<string, string> = { ...safe, 'Content-Length': String(out.length), ...(ct ? { 'Content-Type': ct.startsWith('text/plain') ? 'application/json' : ct } : {}) };
            if (isStatic) hdr['Cache-Control'] = r.headers.get('cache-control') || 'public, max-age=3600';
            res.writeHead(r.status, hdr); res.end(out);
        } catch (e: any) { end(/too large/i.test(String(e?.message)) ? 413 : 502); }
    }
    /** The business behind the service, shown on the contact and policy pages (never invented: settings only). */
    // Only a support email and phone are published (no legal name or address). Checked so a bad value never reaches a page.
    const business = (): Business => { const email = String(setting('AIDLC_SUPPORT_EMAIL') || '').trim(), phone = String(setting('AIDLC_SUPPORT_PHONE') || '').trim();
        return { name: '', address: '', jurisdiction: '', email: /^[^@\s<>"']+@[^@\s<>"']+\.[^@\s<>"']+$/.test(email) ? email.slice(0, 120) : '', phone: /^\+?[0-9 ()-]{6,24}$/.test(phone) ? phone : '' }; };
    // ── IndexNow (Bing — and through it ChatGPT search, Copilot, DuckDuckGo — Yandex, Seznam, Naver): tell them at once
    //    which public pages are new or changed, instead of waiting for a crawl. Google does not take part (the sitemap is
    //    its signal). Only pages whose content changed since the last ping are sent; one ping per change, across servers.
    const indexNowKey = (): string => { const k = String(setting('AIDLC_INDEXNOW_KEY') || '').trim(); return /^[A-Za-z0-9-]{8,128}$/.test(k) ? k : ''; };
    async function pingIndexNow(): Promise<{ sent: number }> {
        const key = indexNowKey(); if (!key) return { sent: 0 };
        const base = String(setting('AIDLC_PUBLIC_URL') || `https://${process.env.AIDLC_DOMAIN || 'sliploop.dev'}`).replace(/\/+$/, '');
        if (!/^https:\/\/[a-z0-9.-]+$/.test(base)) return { sent: 0 };   // only a real public https site
        const sig = (t: string) => crypto.createHash('sha256').update(t).digest('hex').slice(0, 16);
        const file = (n: string) => { try { return fs.readFileSync(path.join(htmlDir, PAGES[n]), 'utf8'); } catch { return ''; } };
        const now: Record<string, string> = { '/': sig(file('home')), '/docs': sig(file('docs')), '/contact': sig(file('contact')), '/status': sig(file('status')),
            '/privacy': sig(PRIVACY_HTML), '/terms': sig(termsHtml(business(), TEAM_PRICE_INR() || 4999)), '/refunds': sig(refundsHtml(business(), TEAM_PRICE_INR() || 4999)), '/delivery': sig(deliveryHtml(business())), '/blog': sig(POSTS.map((x) => `${x.slug}|${x.title}|${x.date}`).join('\n')) };
        for (const x of POSTS) now[`/blog/${x.slug}`] = sig(`${x.title}|${x.description}|${x.date}|${x.html}`);
        let changed: string[] = [];
        await docMutate<{ sigs: Record<string, string>; at: string }>(store, PLATFORM, 'indexnow', 'sent', (cur) => {
            changed = Object.keys(now).filter((u) => cur?.sigs?.[u] !== now[u]);
            return changed.length ? { sigs: now, at: new Date().toISOString() } : undefined;
        });
        if (!changed.length) return { sent: 0 };
        const host = new URL(base).host;
        const r = await fetch('https://api.indexnow.org/indexnow', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ host, key, keyLocation: `${base}/${key}.txt`, urlList: changed.map((u) => base + u) }) }).catch((e) => { console.error('[indexnow] ping failed:', e?.message || e); return null; });
        if (!r || !(r.status === 200 || r.status === 202)) {
            if (r) console.error(`[indexnow] refused: HTTP ${r.status}`);
            await docMutate<{ sigs: Record<string, string>; at: string }>(store, PLATFORM, 'indexnow', 'sent', (cur) => (cur ? { ...cur, sigs: Object.fromEntries(Object.entries(cur.sigs).filter(([u]) => !changed.includes(u))) } : undefined)).catch(() => undefined);   // try those again next time
            return { sent: 0 };
        }
        console.log(`[indexnow] told search engines about ${changed.length} new or changed page(s)`);
        return { sent: changed.length };
    }
    // ── Growth signals: the operator's Telegram, OpenAI Ads conversions, PostHog — all from the server, so the
    //    signed-in app never loads a third-party script and ad blockers cannot drop a sign-up. ───────────────
    const clientIpOf = (req: http.IncomingMessage): string => String(req.headers['x-forwarded-for'] || '').split(',').pop()!.trim() || req.socket.remoteAddress || '';
    const tgLine = (v: unknown, n: number) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
    /** Tell the platform operator on Telegram (the leads chat: a bot made with @BotFather + the operator's chat id). */
    function opsTelegram(text: string, what = 'notification'): void {
        const tgToken = setting('AIDLC_LEADS_TELEGRAM_BOT_TOKEN'), tgChat = setting('AIDLC_LEADS_TELEGRAM_CHAT_ID');
        if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(tgToken) || !/^-?\d{3,20}$/.test(tgChat)) return;
        void fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000), redirect: 'error',
            body: JSON.stringify({ chat_id: tgChat, text: text.slice(0, 3500), disable_web_page_preview: true }) })
            .then((r) => { if (!r.ok) console.error(`[ops] Telegram refused the ${what}:`, r.status); }).catch((e) => console.error(`[ops] Telegram ${what} failed:`, e?.message || e));
    }
    /** OpenAI Ads Conversions API (developers.openai.com/ads/conversions-api). The same `id` as a browser pixel event
     *  would carry, so OpenAI keeps one. The ad click (__oppref) and browser (__obref) references come from the pixel's
     *  first-party cookies on our public pages. Off unless the pixel id and the conversions key are configured. */
    function openaiConversion(req: http.IncomingMessage, ev: { id: string; type: 'registration_completed' | 'lead_created'; path: string; email?: string; externalId?: string }): void {
        const pid = setting('AIDLC_OPENAI_PIXEL_ID'), key = setting('AIDLC_OPENAI_CONVERSIONS_API_KEY');
        if (!pid || !key) return;
        const ck = cookies(req), ip = clientIpOf(req), ua = String(req.headers['user-agent'] || '').slice(0, 512);
        const h = (v: string) => crypto.createHash('sha256').update(v, 'utf8').digest('hex');
        const oppref = /^[\x21-\x7e]{1,512}$/.test(ck.__oppref || '') ? ck.__oppref : '', obref = /^[\x21-\x7e]{1,512}$/.test(ck.__obref || '') ? ck.__obref : '';
        const event = { id: ev.id, type: ev.type, timestamp_ms: Date.now(), action_source: 'web', source_url: `${publicBase(req)}${ev.path}`, ...(oppref ? { oppref } : {}),
            user: { ...(ev.email ? { emails_sha256: [h(ev.email.trim().toLowerCase())] } : {}), ...(ev.externalId ? { external_ids_sha256: [h(ev.externalId.trim())] } : {}),
                ...(ip ? { ip_address: ip } : {}), ...(ua ? { user_agent: ua } : {}), ...(obref ? { obref } : {}) },
            data: { type: 'customer_action' } };
        void fetch(`https://bzr.openai.com/v1/events?pid=${encodeURIComponent(pid)}`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify({ events: [event] }) })
            .then(async (r) => { if (!r.ok) console.error(`[openai-ads] ${ev.type} refused: HTTP ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`); })
            .catch((e) => console.error('[openai-ads] conversion failed:', e?.message || e));
    }
    /** An event to PostHog under the visitor's anonymous id from their public-page visits (none: nothing is sent). */
    function posthogServer(req: http.IncomingMessage, event: string, props: Record<string, unknown> = {}): void {
        const key = setting('AIDLC_POSTHOG_KEY'); if (!key) return;
        let id = ''; try { id = String(JSON.parse(cookies(req)[`ph_${key}_posthog`] || '{}')?.distinct_id || ''); } catch { /* no visit recorded */ }
        if (!id) return;
        void fetch(`${posthogHost()}/capture/`, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
            body: JSON.stringify({ api_key: key, event, distinct_id: id.slice(0, 200), properties: { ...props, $lib: 'sliploop-server' } }) }).catch(() => undefined);
    }
    /** Joined an existing workspace by invitation: the operator hears; it is not an acquisition (no conversion). */
    function onJoinedByInvite(user: User, workspace: string, how: string): void {
        opsTelegram([`👋 Joined by invitation`, `${tgLine(user.name, 80) || '(no name yet)'} <${tgLine(user.email, 254)}>`, `Workspace: ${tgLine(workspace, 80) || '—'} · role ${tgLine(user.role, 20)} · via ${how}`].join('\n'), 'invite join');
    }
    async function onCreatedBySso(req: http.IncomingMessage, r: { user: User; joinedByInvite?: boolean }, how: string): Promise<void> {
        const ws = (await store.getTenant(r.user.tenantId).catch(() => null))?.name || '';
        if (r.joinedByInvite) onJoinedByInvite(r.user, ws, how); else onSignedUp(req, r.user, how, ws);
    }
    /** A new person signed up: the operator hears on Telegram; the conversion goes to OpenAI Ads and PostHog. */
    function onSignedUp(req: http.IncomingMessage, user: User, how: string, workspace: string): void {
        const ref = cookies(req).__oppref ? ' · came from a ChatGPT ad' : '';
        opsTelegram([`🎉 New Sliploop sign-up`, `${tgLine(user.name, 80) || '(no name yet)'} <${tgLine(user.email, 254)}>`, `Workspace: ${tgLine(workspace, 80) || '—'}`, `Via: ${how}${ref}`].join('\n'), 'sign-up');
        openaiConversion(req, { id: `signup_${user.id}`, type: 'registration_completed', path: '/signin', email: user.email, externalId: user.id });
        posthogServer(req, 'sign_up', { method: how });
    }
    /** Finish a browser sign-in through a provider: start the session (cookie) and go to the app. */
    function finishSignIn(req: http.IncomingMessage, res: http.ServerResponse, user: User, clear: string[], to?: string) {
        redirect(res, to || safeNext(cookies(req).aidlc_next || null), [...clear, setCookie(req, 'aidlc_next', '', 0), sessionCookieFor(req, user)]);
    }

    // ── routes ──────────────────────────────────────────────────────────────────────────────────────────
    // The public API — REST v1, MCP, OAuth for connectors, personal access tokens (src/http/api/public.ts).
    const publicApi = createPublicApi({
        store, authenticate: (q, r) => authenticate(q, r), loadUser: (t, id) => loadUser(t, id), handle: (q, r) => handle(q, r), publicBase: (q) => publicBase(q),
        limited: (q, b, n, w) => limited(q, b, n, w), startRun: (t, a, o) => startRun(t, a, o), runStatus: (t, w, b) => runStatus(t, w, b),
        workItemView: (t, a, w) => workItemView(t, a, w), workItemEvents: (t, w, a) => workItemEvents(t, w, a), listRows: (t) => listRows(t),
        listRepos: (t) => ctxFor(t).listRepos(), isRepoRemoved: (t, id) => ctxFor(t).isRepoRemoved(id), audit: (t, a, x, g, dt) => audit(t, a, x, g, dt),
        tenant: (t) => store.getTenant(t),
    });
    async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        try {
            await route(req, res);
        } catch (e: any) {
            if (res.headersSent) { try { res.end(); } catch { /* socket gone */ } return; }
            if (e instanceof UserError) return send(res, 400, { error: e.message });
            console.error('[http] 500', req.method, req.url?.split('?')[0], String(e?.message || e));
            return send(res, 500, { error: 'something went wrong on our side — please try again' });
        }
    }

    async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const u = new URL(req.url || '/', 'http://localhost');
        // An alias of the public host (www.…) is one site, not two: send the browser to the real name. Health checks and
        // the internal runner callbacks arrive by service name or IP and are left alone.
        { const pub = (process.env.APP_PUBLIC_BASE_URL || '').replace(/\/+$/, ''); let ph = ''; try { ph = new URL(pub).host; } catch { /* not set */ }
          const host = String(req.headers.host || '').toLowerCase();
          if (ph && host === `www.${ph}` && (req.method === 'GET' || req.method === 'HEAD')) { res.writeHead(301, { Location: pub + (req.url || '/') }); res.end(); return; } }
        const p = u.pathname.replace(/\/+$/, '') || '/';
        const seg = p.split('/').filter(Boolean);           // e.g. ['v1','tenants','<id>','work-items']
        const m = req.method || 'GET';
        if (await publicApi.handle(req, res, u, p, seg, m)) return;
        if (m === 'OPTIONS') { res.writeHead(204); return void res.end(); }   // same-origin app: no CORS grant
        if (p === '/healthz') return send(res, 200, { ok: true, service: 'aidlc-platform', sandbox: picked.kind, engine: engineKind });
        if (p === '/version') return send(res, 200, { build: UI_BUILD });
        // Brand assets (logo, icons, share card) — a fixed list of files, never a path from the request.
        if ((m === 'GET' || m === 'HEAD') && (p === '/favicon.ico' || p === '/favicon.svg' || p === '/apple-touch-icon.png' || /^\/assets\/[a-z0-9-]+\.(svg|png|jpg)$/.test(p))) {
            const file = p === '/favicon.ico' || p === '/favicon.svg' ? 'logo.svg' : p === '/apple-touch-icon.png' ? 'apple-touch-icon.png' : p.slice('/assets/'.length);
            if (!BRAND_ASSETS.has(file)) return send(res, 404, { error: 'not found' });
            const buf = fs.readFileSync(path.join(htmlDir, 'assets', file));
            res.writeHead(200, { 'Content-Type': file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
            return void res.end(m === 'HEAD' ? undefined : buf);
        }
        if (m === 'GET' && p === '/site.webmanifest') {
            res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'public, max-age=86400' });
            return void res.end(JSON.stringify({ name: 'Sliploop', short_name: 'Sliploop', start_url: '/app', display: 'standalone', background_color: '#0b0f14', theme_color: '#0b0f14',
                icons: [{ src: '/assets/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/assets/icon-512.png', sizes: '512x512', type: 'image/png' }, { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml' }] }));
        }
        // First-party PostHog proxy: /relay/static/* → its asset host, everything else → its ingestion host. Only
        // when PostHog is configured; never forwards our cookies or credentials; nothing but those two hosts.
        if (p.startsWith('/relay/') && setting('AIDLC_POSTHOG_KEY')) return void (await relayPosthog(req, res).catch(() => undefined));
        // IndexNow: the key file proves the pings below come from this site's owner.
        { const k = indexNowKey(); if (k && m === 'GET' && p === `/${k}.txt`) { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' }); return void res.end(k); } }
        // Search engines and AI crawlers: the public pages are open; the app, its API and webhooks are not.
        if (m === 'GET' && (p === '/robots.txt' || p === '/sitemap.xml' || p === '/llms.txt')) {
            const base = String(setting('AIDLC_PUBLIC_URL') || `https://${process.env.AIDLC_DOMAIN || 'sliploop.dev'}`).replace(/\/+$/, '');
            if (p === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }); return void res.end(`User-agent: *\nAllow: /\nDisallow: /app$\nDisallow: /app/\nDisallow: /v1/\nDisallow: /internal/\nDisallow: /webhooks/\nDisallow: /auth/\n\nSitemap: ${base}/sitemap.xml\n`); }
            if (p === '/sitemap.xml') { res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }); return void res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${['/', '/blog', '/docs', '/contact', '/status', '/privacy', '/terms', '/refunds', '/delivery'].map((u) => `<url><loc>${base}${u}</loc></url>`).join('')}${POSTS.map((x) => `<url><loc>${base}/blog/${x.slug}</loc><lastmod>${x.date}</lastmod></url>`).join('')}</urlset>\n`); }
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
            return void res.end(LLMS_TXT(base));
        }
        // The command-line tool, served by this instance (it is not published to a package registry, so there is
        // no third-party package for anyone to be tricked into running).
        if (m === 'GET' && p === '/cli/sliploop.mjs') {
            const src = fs.readFileSync(path.join(htmlDir, '..', '..', 'bin', 'sliploop.mjs'));
            res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': src.length, 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' });
            res.end(src); return;
        }
        // The blog: a list, and one page per post (rendered into the blog template, described for search and AI engines).
        const POLICY_PAGES: Record<string, { title: string; desc: string; html: () => string }> = {
            '/terms': { title: 'Terms of service', desc: 'The terms for using Sliploop: the service, plans and payment, acceptable use and liability.', html: () => termsHtml(business(), TEAM_PRICE_INR() || 4999) },
            '/refunds': { title: 'Cancellation and refund policy', desc: 'Sliploop payments are non-refundable; how to reach us if something about a payment went wrong.', html: () => refundsHtml(business(), TEAM_PRICE_INR() || 4999) },
            '/delivery': { title: 'Shipping and delivery policy', desc: 'Sliploop is an online service: how and when a plan or credits you buy become available.', html: () => deliveryHtml(business()) },
        };
        if (m === 'GET' && POLICY_PAGES[p]) {
            const pg = POLICY_PAGES[p], when = new Date(`${POLICIES_UPDATED}T00:00:00Z`).toLocaleDateString('en', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
            return serveHtml(res, 'blog', undefined, { path: p, fill: { BLOGON: '', TITLE: `${pg.title} · Sliploop`, DESC: pg.desc, BODY: `<article class="post"><h1>${pg.title}</h1><p class="meta">Last updated ${when}</p>${pg.html()}</article>` } });
        }
        if (m === 'GET' && p === '/privacy') {
            const when = new Date(`${PRIVACY_UPDATED}T00:00:00Z`).toLocaleDateString('en', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
            return serveHtml(res, 'blog', undefined, { path: '/privacy', fill: { BLOGON: '', TITLE: 'Privacy policy · Sliploop', DESC: 'What Sliploop collects, why, who processes it, and the choices you have.',
                BODY: `<article class="post"><h1>Privacy policy</h1><p class="meta">Last updated ${when}</p>${PRIVACY_HTML}</article>` } });
        }
        if (m === 'GET' && (p === '/blog' || /^\/blog\/[a-z0-9-]{3,120}$/.test(p))) {
            const base = String(setting('AIDLC_PUBLIC_URL') || `https://${process.env.AIDLC_DOMAIN || 'sliploop.dev'}`).replace(/\/+$/, '');
            const esc2 = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
            const when = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
            const posts = [...POSTS].sort((a, b) => (a.date < b.date ? 1 : -1));
            if (p === '/blog') {
                const body = `<div class="post" style="max-width:880px"><h1>Blog</h1><p class="lead">How Sliploop works, what it costs, how it keeps your code safe — and how to get the most out of it.</p></div>`
                    + `<div class="bloglist">${posts.map((x) => `<a class="item" href="/blog/${x.slug}"><b>${esc2(x.title)}</b><span>${esc2(x.description)}</span><i>${when(x.date)} · ${x.readMins} min read · ${x.tags.map(esc2).join(' · ')}</i></a>`).join('')}</div>`;
                return serveHtml(res, 'blog', undefined, { path: '/blog', fill: { BLOGON: ' class="on"', TITLE: 'Blog · Sliploop', DESC: esc2('Guides and deep dives on Sliploop: getting started, how the pipeline works, cost, security, GitHub workflow and comparisons.'), BODY: body },
                    ld: [{ '@context': 'https://schema.org', '@type': 'Blog', name: 'Sliploop blog', url: `${base}/blog`, blogPost: posts.map((x) => ({ '@type': 'BlogPosting', headline: x.title, url: `${base}/blog/${x.slug}`, datePublished: x.date })) }] });
            }
            const post = POSTS.find((x) => x.slug === p.slice('/blog/'.length));
            if (!post) return send(res, 404, { error: 'no such post' });
            const body = `<div class="crumbs"><a href="/blog">← All posts</a></div><article class="post"><h1>${esc2(post.title)}</h1><p class="meta">${when(post.date)} · ${post.readMins} min read · ${post.tags.map(esc2).join(' · ')}</p>${post.html}</article>`;
            return serveHtml(res, 'blog', undefined, { path: `/blog/${post.slug}`, fill: { BLOGON: ' class="on"', TITLE: `${esc2(post.title)} · Sliploop`, DESC: esc2(post.description), BODY: body },
                ld: [{ '@context': 'https://schema.org', '@type': 'BlogPosting', headline: post.title, description: post.description, datePublished: post.date, dateModified: post.date, url: `${base}/blog/${post.slug}`,
                    image: `${base}/assets/og.jpg`, author: { '@type': 'Organization', name: 'Sliploop' }, publisher: { '@type': 'Organization', name: 'Sliploop', logo: { '@type': 'ImageObject', url: `${base}/assets/icon-512.png` } } }] });
        }
        // Public pages.
        if (m === 'GET' && p === '/contact') { const b = business(); return serveHtml(res, 'contact', undefined, { path: '/contact', fill: { BUSINESS: b.email || b.phone ? businessBlock(b) : '' } }); }
        if (m === 'GET' && (p === '/docs' || p === '/status')) return serveHtml(res, p.slice(1));
        // A walkthrough / sales request from the public site. Stored with the platform's own records.
        if (m === 'POST' && p === '/v1/contact') {
            if (limited(req, 'contact', 5, 10 * 60_000)) return send(res, 429, { error: 'too many requests — try again in a few minutes' });
            const b = await readJson(req, 32 * 1024);
            const email = str(b.email, 254).toLowerCase(), name = str(b.name, 80), message = str(b.message, 3000);
            if (name.length < 2) throw new BadRequest('tell us your name');
            if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new BadRequest('enter a valid email address');
            const at = new Date().toISOString();
            await store.docPut('_platform', 'leads', `${at}_${Math.random().toString(36).slice(2, 8)}`, { at, name, email, company: str(b.company, 100), teamSize: str(b.teamSize, 20), topic: str(b.topic, 40) || 'walkthrough', message });
            console.log(`[lead] ${at} ${str(b.topic, 40) || 'walkthrough'} request from ${email.replace(/^(.).*(@.*)$/, '$1…$2')}`);
            const leadId = `lead_${crypto.createHash('sha256').update(`${at}|${email}`).digest('hex').slice(0, 24)}`;
            opsTelegram([`New ${tgLine(str(b.topic, 40), 40) || 'walkthrough'} request on Sliploop`, `From: ${tgLine(name, 80)} <${tgLine(email, 254)}>`, str(b.company, 100) ? `Company: ${tgLine(str(b.company, 100), 100)}${str(b.teamSize, 20) ? ` (${tgLine(str(b.teamSize, 20), 20)})` : ''}` : '', message ? `\n${tgLine(message.replace(/\n/g, ' '), 1500)}` : ''].filter(Boolean).join('\n'), 'lead');
            openaiConversion(req, { id: leadId, type: 'lead_created', path: '/contact', email });
            // …and/or the operators' Slack/Teams channel, if one is configured (same allow-list as workspace notifications).
            const hook = (process.env.AIDLC_LEADS_WEBHOOK_URL || '').trim();
            if (hook && notifyUrlOk(hook)) {
                const plain = (v: string) => v.replace(/[<>&|*_~`@!\[\]()#]/g, ' ').replace(/https?:\S+/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
                const text = `New ${plain(str(b.topic, 40)) || 'walkthrough'} request from ${plain(name) || 'someone'}${plain(str(b.company, 100)) ? ` (${plain(str(b.company, 100))})` : ''}. Read it in Settings → Platform.`;
                void fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000), redirect: 'error',
                    body: JSON.stringify(/slack\.com$/.test(new URL(hook).host) ? { text } : { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body: [{ type: 'TextBlock', text, wrap: true }] } }] }) }).catch(() => undefined);
            }
            return send(res, 201, { ok: true, id: leadId });
        }
        // Pages. The SERVER decides who sees what: the app is only served to a signed-in user (with their
        // workspace state already in the page), and a signed-in user never sees the sign-in form.
        if (m === 'GET' && (p === '/' || p === '/index.html' || p === '/signin' || p === '/app' || p.startsWith('/app/'))) {
            const a = await authenticate(req, res);
            const who = a && a !== 'csrf' ? a : null;
            if (p === '/' || p === '/index.html') return serveHtml(res, 'home', { signedIn: !!who });
            if (p === '/signin') return who ? redirect(res, safeNext(u.searchParams.get('next'))) : serveHtml(res, 'signin');
            if (!who) return redirect(res, `/signin?next=${encodeURIComponent(safeNext(p + (u.searchParams.get('link') ? `?link=${u.searchParams.get('link')}` : '')))}`);
            const tenant = await store.getTenant(who.claims.tid);
            if (!tenant) return redirect(res, '/signin', clearCookieHeader(isSecure(req)));
            const ctx = ctxFor(tenant.id);
            const [repos, cfg, insts, secs] = await Promise.all([ctx.listRepos(), store.getConfigRow(tenant.id), ctx.listInstallations(), ctx.listSecrets()]);
            // Render the page the address asks for, with its data, in this response: the browser never shows another
            // screen first, and does not wait for a second round trip to show the work.
            const initial = repos.length ? await initialFor(tenant.id, { id: who.user.id, role: who.claims.role, email: who.user.email } as any, p).catch(() => null) : { view: 'onboard' };
            return serveHtml(res, 'app', {
                initial,
                tenant, user: publicUser(who.user), session: sessionInfo(who.claims),
                repos: repos.sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1)),
                config: cfg?.overrides || null,
                github: { appConfigured: !!ghApp(), installations: insts.map((i) => ({ id: i.id, accountLogin: i.accountLogin, kind: i.kind || 'token' })) },
                secrets: secs.map((x) => x.name), platformAdmin: isPlatformAdmin(who.user),
                profile: (await store.docGet<Profile>(tenant.id, SETTINGS_DOC, 'profile')) || null,
                securityNotice: (await store.docGet<{ at: string; kind: string; email: string; dismissedAt?: string }>(tenant.id, SETTINGS_DOC, 'security_notice').then((n) => (n && !n.dismissedAt ? n : null))),
            });
        }

        // ── runner callbacks (run-scoped token; see sandbox/hub.ts) ─────────────────────────────────────
        if (m === 'POST' && seg[0] === 'internal' && seg[1] === 'runs' && seg[2] && (seg[3] === 'events' || seg[3] === 'result')) {
            const rid = seg[2];
            if (!hub.has(rid)) {   // started by another instance (gone, or the runner could not reach it): finish it here
                const t = await takeover(rid, req.headers.authorization);
                if (t.status) return send(res, t.status, { error: t.error });
                const b = await readJson(req, 32 * 1024 * 1024);
                if (seg[3] === 'events') await takeoverEvents(t.run!, Array.isArray(b.events) ? b.events.slice(0, 500) : []);
                else await takeoverResult(t.run!, b);
                return send(res, 200, { ok: true });
            }
            if (!hub.authorize(rid, req.headers.authorization)) return send(res, 401, { error: 'not authorized for this run' });
            const b = await readJson(req, 32 * 1024 * 1024);   // a batch may carry several full diffs
            if (seg[3] === 'events') await hub.events(rid, Array.isArray(b.events) ? b.events.slice(0, 500) : []);
            else await hub.result(rid, b);
            return send(res, 200, { ok: true });
        }

        // The runner trades the one-time code from its job file for the job itself. Once.
        if (m === 'POST' && seg[0] === 'internal' && seg[1] === 'runs' && seg[2] && seg[3] === 'bootstrap') {
            const code = (await readJson(req, 4096)).code;
            let got = hub.claim(seg[2], code);
            if (got) await mergeRunRec(seg[2], () => ({ boot: null })).catch(() => undefined);   // once — on every instance
            else got = await claimDurable(seg[2], code);   // the instance that issued it may be gone
            return got ? send(res, 200, got) : send(res, 401, { error: 'this code is not valid (it works once)' });
        }

        // The runner fetches the large parts of its job, and saves the engine's document, over its own callback.
        if (seg[0] === 'internal' && seg[1] === 'runs' && seg[2] && (seg[3] === 'input' || seg[3] === 'state' || seg[3] === 'context')) {
            const rid = seg[2];
            if (!hub.has(rid)) {
                const t = await takeover(rid, req.headers.authorization);
                if (t.status) return send(res, t.status, { error: t.error });
                if (m === 'GET' && seg[3] === 'input') return send(res, 200, await takeoverInput(t.run!));
                const b = await readJson(req, 32 * 1024 * 1024);
                if (m === 'POST' && seg[3] === 'state' && b.item && typeof b.item === 'object') { await store.docPut(t.run!.tid, ENGINE_DOC, t.run!.rec.workItemId, redactSecrets(b.item, t.run!.secrets)); return send(res, 200, { ok: true }); }
                if (m === 'POST' && seg[3] === 'context' && b.spine && typeof b.spine === 'object') {
                    const spine = redactSecrets(b.spine, t.run!.secrets); await store.docPut(t.run!.tid, CONTEXT_DOC, t.run!.rec.repoId, spine);
                    void embeddingsFor(t.run!.tid).then((cfg) => syncVectors(store, t.run!.tid, t.run!.rec.repoId, spine as any, cfg)).catch(() => undefined);
                    return send(res, 200, { ok: true });
                }
                return send(res, 400, { error: 'nothing to save' });
            }
            if (!hub.authorize(rid, req.headers.authorization)) return send(res, 401, { error: 'not authorized for this run' });
            if (m === 'POST' && seg[3] === 'state') { const rn = await store.getRun(hub.tenantOf(rid)!, rid); if (rn && rn.state !== 'running' && rn.state !== 'queued') return send(res, 410, { error: 'this step has ended' }); }
            if (m === 'GET' && seg[3] === 'input') return send(res, 200, hub.input(rid));
            if (m === 'POST' && seg[3] === 'context') { const b = await readJson(req, 32 * 1024 * 1024); return (await hub.context(rid, b.spine)) ? send(res, 200, { ok: true }) : send(res, 400, { error: 'no index' }); }
            if (m === 'POST' && seg[3] === 'state') { const b = await readJson(req, 32 * 1024 * 1024); return (await hub.state(rid, b.item)) ? send(res, 200, { ok: true }) : send(res, 400, { error: 'no state' }); }
        }

        // Model proxy for runs on the PLATFORM's key. The key stays here; the sandbox only ever holds its run token.
        // Endpoint and model are fixed by the platform — a run cannot aim the key anywhere else.
        if (m === 'POST' && seg[0] === 'internal' && seg[1] === 'runs' && seg[2] && seg[3] === 'model' && seg[4] === 'chat' && seg[5] === 'completions') {
            const rid = seg[2], key = process.env.AIDLC_OPENAI_COMPAT_API_KEY;
            const tid = hub.has(rid) ? (hub.authorize(rid, req.headers.authorization) ? hub.tenantOf(rid) : null) : (await takeover(rid, req.headers.authorization)).run?.tid ?? null;
            if (!tid) return send(res, 401, { error: { message: 'not authorized for this run' } });
            { const rn = await store.getRun(tid, rid); if (rn && rn.state !== 'running' && rn.state !== 'queued') return send(res, 410, { error: { message: 'this step has ended' } });
              if (rn?.ownModelKey) return send(res, 403, { error: { message: 'this step runs on the workspace\'s own model key — the platform model is not available to it' } }); }
            if (!key) return send(res, 503, { error: { message: 'no platform model is configured' } });
            if ((await ledger.balance(tid)) <= 0) return send(res, 402, { error: { message: 'this workspace is out of credits' } });
            const budget = (await resolveConfig(store, tid)).tokenBudgetPerRun || 4_000_000;
            if ((await deps.proxiedTokens!(rid)) >= budget) return send(res, 429, { error: { message: 'this step has used its token budget' } });
            const use = proxyUse.get(rid) || { calls: 0, open: 0 }; proxyUse.set(rid, use);
            if (use.calls >= 4000) return send(res, 429, { error: { message: 'this step has made too many model calls' } });
            if (use.open >= 4) return send(res, 429, { error: { message: 'too many model calls at once for this step' } });
            use.calls++; use.open++;   // counted BEFORE the body is read: slow uploads cannot slip past the limits
            if (proxyUse.size > 3000) for (const k of proxyUse.keys()) { if (!hub.has(k)) proxyUse.delete(k); }
            try {
                const body = await readJson(req, 24 * 1024 * 1024);
                const allowed = [PLATFORM_MODEL(), process.env.AIDLC_PLATFORM_CRITIC_MODEL].filter(Boolean) as string[];
                const cap = (v: unknown) => Math.min(Number(v) || 16000, 32000);
                const out: Record<string, unknown> = { ...body, model: allowed.includes(String(body.model)) ? body.model : allowed[0], stream: false, n: 1, max_tokens: cap(body.max_tokens) };
                if (body.max_completion_tokens !== undefined) out.max_completion_tokens = cap(body.max_completion_tokens);
                const offAtStart = platformModelIsDeepseek() && !isPeak();   // charged by when it STARTED — and in full if it ends in peak
                let r: Response;
                try { r = await fetch(`${PLATFORM_MODEL_BASE()}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10 * 60_000), body: JSON.stringify(out) }); }
                catch (e: any) { return send(res, 502, { error: { message: `the model provider could not be reached (${e?.name || 'error'})` } }); }
                const text = await r.text();
                try { const us = JSON.parse(text)?.usage || {}; const tot = Number(us.total_tokens) || 0; const off = offAtStart && !isPeak() ? OFFPEAK_RATE() : 1;   // DeepSeek is half price off-peak: so is this call
                    hub.addProxied(rid, Math.round(billableTokens(tot, Math.max(Number(us.prompt_tokens_details?.cached_tokens) || 0, Number(us.prompt_cache_hit_tokens) || 0)) * off), tot); } catch { /* not JSON: nothing to count */ }   // billable: cached input at its rate
                res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json' });
                res.end(text); return;
            } finally { use.open--; }
        }

        // A long step renews its repository token (GitHub App tokens last one hour): a fresh one, for THIS step's repository
        // only, while the step is live. A tenant-supplied token does not expire and is not re-issued here.
        if (m === 'POST' && seg[0] === 'internal' && seg[1] === 'runs' && seg[2] && seg[3] === 'github-token') {
            const rid = seg[2];
            let tid: string | null;
            if (hub.has(rid)) { if (!hub.authorize(rid, req.headers.authorization)) return send(res, 401, { error: 'not authorized for this run' }); tid = hub.tenantOf(rid); }
            else { const t = await takeover(rid, req.headers.authorization); if (t.status) return send(res, t.status, { error: t.error }); tid = t.run!.tid; }
            if (!tid) return send(res, 410, { error: 'run is no longer active' });
            const c = ctxFor(tid); const run = await c.getRun(rid);
            if (!run || (run.state !== 'running' && run.state !== 'queued')) return send(res, 410, { error: 'this step has ended' });
            const wi = await c.getWorkItem(run.workItemId); const repo = wi ? await c.getRepo(wi.repoId) : null;
            const inst = repo ? (await c.listInstallations()).find((i) => i.id === repo.installationId) : null;
            if (!repo || !inst) return send(res, 404, { error: 'no repository connection for this step' });
            if (inst.kind !== 'app') return send(res, 204, {});
            try { return send(res, 200, { token: await deps.github.mintRepoToken(inst.installationId, repo.fullName) }); }
            catch (e: any) { return send(res, 502, { error: `could not renew the repository token: ${String(e?.message || e).slice(0, 200)}` }); }
        }

        // A run stores an artifact (screenshot, test video, report). Kept with the workspace's records.
        if (m === 'POST' && seg[0] === 'internal' && seg[1] === 'runs' && seg[2] && seg[3] === 'artifacts') {
            const rid = seg[2];
            let tid: string | null;
            if (hub.has(rid)) { if (!hub.authorize(rid, req.headers.authorization)) return send(res, 401, { error: 'not authorized for this run' }); tid = hub.tenantOf(rid); }
            else { const t = await takeover(rid, req.headers.authorization); if (t.status) return send(res, t.status, { error: t.error }); tid = t.run!.tid; }
            if (!tid) return send(res, 410, { error: 'run is no longer active' });
            const b = await readJson(req, 20 * 1024 * 1024);
            const name = str(b.name, 100).replace(/[^A-Za-z0-9._-]/g, '_'), contentType = str(b.contentType, 60).toLowerCase(), data = typeof b.dataBase64 === 'string' ? b.dataBase64 : '';
            if (!name || !/^(image\/(png|jpeg|webp)|video\/webm|application\/json|text\/plain)$/.test(contentType) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return send(res, 400, { error: 'unsupported artifact' });
            const n = (artifactCount.get(rid) || 0) + 1;
            if (n > 40) return send(res, 429, { error: 'too many artifacts for one step' });
            if (data.length > 16.5 * 1024 * 1024) return send(res, 413, { error: 'artifact larger than 12 MB' });
            artifactCount.set(rid, n); if (artifactCount.size > 2000) for (const k of artifactCount.keys()) { if (!hub.has(k)) artifactCount.delete(k); }   // forget finished runs
            const key = `${rid}_${String(n).padStart(2, '0')}_${name}`.slice(0, 190);
            await store.docPut(tid, ARTIFACTS_DOC, key, { name, contentType, size: Math.floor(data.length * 3 / 4), dataBase64: data, runId: rid, at: new Date().toISOString() });
            const bytes = Math.floor(data.length * 3 / 4);
            await store.docPut(tid, ARTIFACT_IDX_DOC, key, { at: new Date().toISOString(), size: bytes });
            // The running total is read-then-written: uploads for one workspace take turns, so none is lost and the
            // size limit is exact. (The upload itself, above, is not held up by this.)
            await artifactTurn(tid, async () => {
                await docMutate<{ bytes: number }>(store, tid, SETTINGS_DOC, 'artifact_bytes', (now) => ({ bytes: (now?.bytes || 0) + bytes }));
                await pruneArtifacts(tid);
            }).catch(() => undefined);
            return send(res, 201, { ref: key, url: `/v1/tenants/${tid}/artifacts/${encodeURIComponent(key)}` });
        }

        // ── auth (public) ───────────────────────────────────────────────────────────────────────────────
        if (m === 'GET' && p === '/v1/auth/providers') return send(res, 200, { ...enabledProviders(), password: true });
        if (m === 'POST' && p === '/v1/auth/signup') {
            if (limited(req, 'signup', 10, 10 * 60_000)) return send(res, 429, { error: 'too many attempts — try again in a few minutes' });
            const b = await readJson(req);
            const r = await signup(store, { email: str(b.email, 254), password: typeof b.password === 'string' ? b.password : '', workspaceName: str(b.workspaceName, 80), name: str(b.name, 80) || undefined });
            onSignedUp(req, r.user, 'email + password', r.tenant?.name || '');
            return send(res, 201, { tenant: r.tenant, user: publicUser(r.user), ...tokenIfAsked(req, r.token) }, { 'Set-Cookie': sessionCookieFor(req, r.user) });
        }
        if (m === 'POST' && p === '/v1/auth/login') {
            if (limited(req, 'login', 20, 10 * 60_000)) return send(res, 429, { error: 'too many attempts — try again in a few minutes' });
            const b = await readJson(req);
            const r = await login(store, { email: str(b.email, 254), password: typeof b.password === 'string' ? b.password : '' });
            await rememberWorkspace(store, r.user.email, r.tenant.id).catch(() => undefined);
            return send(res, 200, { tenant: r.tenant, user: publicUser(r.user), ...tokenIfAsked(req, r.token) }, { 'Set-Cookie': sessionCookieFor(req, r.user) });
        }
        if (m === 'GET' && p === '/v1/auth/me') {
            const a = await authenticate(req, res);
            if (!a || a === 'csrf') return send(res, 401, { error: 'not authenticated' });
            const tenant = await store.getTenant(a.claims.tid);
            if (!tenant) return send(res, 401, { error: 'session no longer valid' });
            return send(res, 200, { tenant, user: publicUser(a.user), session: sessionInfo(a.claims) });
        }
        // ── unlink the person's GitHub account (everywhere: it is the person's, not a workspace's) ──
        if (m === 'DELETE' && p === '/v1/me/github') {
            const a = await authenticate(req, res);
            if (a === 'csrf') return send(res, 403, { error: 'missing request header' });
            if (!a || a.user.id.startsWith('key:')) return send(res, 401, { error: 'not authenticated' });
            const was = a.user.githubLogin;
            for (const r of await syncIdentity(store, a.user.email, { githubId: undefined, githubLogin: undefined })) userCache.delete(r.id);
            await audit(a.user.tenantId, a.user, 'account.github_unlinked', a.user.id, { name: was ? `@${was}` : '' });
            return send(res, 200, { ok: true });
        }
        // ── a person's workspaces: list, switch, create, leave; invitations waiting for them ─────────────────
        if (seg[0] === 'v1' && seg[1] === 'me' && (seg[2] === 'workspaces' || seg[2] === 'invites')) {
            const a = await authenticate(req, res);
            if (a === 'csrf') return send(res, 403, { error: 'missing request header' });
            if (!a) return send(res, 401, { error: 'not authenticated' });
            if (a.user.id.startsWith('key:')) return send(res, 403, { error: 'an API key belongs to one workspace' });
            const email = a.user.email.toLowerCase();
            const enter = async (u: User, status = 200, extra: Record<string, unknown> = {}) => {
                await rememberWorkspace(store, email, u.tenantId); userCache.delete(u.id);
                const tenant = await store.getTenant(u.tenantId);
                return send(res, status, { tenant, user: publicUser(u), ...extra, ...tokenIfAsked(req, issueSession(u).token) }, { 'Set-Cookie': sessionCookieFor(req, u) });
            };
            // Accepting (or even seeing) invitations from inside a session needs an address the person has PROVEN they own —
            // an email+password sign-up proves nothing, and anyone can sign up with someone else's address.
            const fresh = (await store.getUser(a.claims.tid, a.user.id)) || a.user;   // not the cached row: proof is a security decision
            const proven = !!fresh.emailVerified || fresh.authProvider === 'google' || fresh.authProvider === 'github';
            const myInvites = async () => proven ? invitesFor(email) : [];
            if (m === 'GET' && seg[2] === 'workspaces' && !seg[3]) {
                const rows = (await store.listUsersByEmail(email)).filter((u) => !u.disabled);
                const workspaces = [];
                for (const u of rows) { const t = await store.getTenant(u.tenantId); if (t) workspaces.push({ id: t.id, name: t.name, role: u.role, current: t.id === a.claims.tid, plan: t.plan, joinedAt: u.createdAt }); }
                workspaces.sort((x, y) => (x.current ? -1 : y.current ? 1 : x.name.localeCompare(y.name)));
                const invites = [];
                for (const x of await myInvites()) { if (rows.some((u) => u.tenantId === x.data.tenantId)) continue; const t = await store.getTenant(x.data.tenantId); if (t) invites.push({ id: x.key.slice(0, 24), workspace: t.name, role: x.data.role, invitedBy: x.data.invitedBy, expiresAt: x.data.expiresAt }); }
                return send(res, 200, { workspaces, invites, invitesNeedProof: !proven });
            }
            if (m === 'POST' && seg[2] === 'workspaces' && !seg[3]) {
                if (limited(req, 'signup', 10, 10 * 60_000)) return send(res, 429, { error: 'too many attempts — try again in a few minutes' });
                const r = await createWorkspaceFor(store, email, str((await readJson(req)).name, 80));
                await audit(r.tenant.id, r.user, 'workspace.created', r.tenant.id, { name: r.tenant.name });
                return enter(r.user, 201);
            }
            if (m === 'POST' && seg[2] === 'workspaces' && seg[3] && seg[4] === 'switch') {
                const u = (await store.listUsersByEmail(email)).find((x) => x.tenantId === seg[3] && !x.disabled);
                if (!u) return send(res, 404, { error: 'you are not a member of that workspace' });
                return enter(u);
            }
            if (m === 'POST' && seg[2] === 'workspaces' && seg[3] && seg[4] === 'leave') {
                const tid = seg[3], u = (await store.listUsersByEmail(email)).find((x) => x.tenantId === tid && !x.disabled);
                if (!u) return send(res, 404, { error: 'you are not a member of that workspace' });
                if (u.role === 'owner' && !(await store.listUsers(tid)).some((x) => x.id !== u.id && !x.disabled && x.role === 'owner')) throw new BadRequest('you are its only owner — make someone else an owner first');
                await store.updateUser(tid, u.id, { disabled: true, sessionVersion: (u.sessionVersion || 0) + 1 }); userCache.delete(u.id);
                await publicApi.revokeAllFor(tid, u.id, 'left the workspace');
                await audit(tid, u, 'member.left', u.id, { name: u.email });
                const next = await pickMembership(store, await store.listUsersByEmail(email));
                if (tid !== a.claims.tid) return send(res, 200, { ok: true });
                return next ? enter(next, 200, { left: true }) : send(res, 200, { ok: true, signedOut: true }, { 'Set-Cookie': clearCookieHeader(isSecure(req)) });
            }
            if (m === 'POST' && seg[2] === 'invites' && seg[3] && seg[4] === 'accept') {
                // The session proves who they are: an invitation to THIS email can be accepted without a password.
                if (!proven) return send(res, 403, { error: 'open the invitation link from your email to accept it, or sign in with Google or GitHub — signing up with an email and password does not prove you own the address' });
                const hit = (await myInvites()).find((x) => x.key.startsWith(seg[3]!) && seg[3]!.length >= 24);
                if (!hit) return send(res, 404, { error: 'this invitation has expired or was already used' });
                const u = await addMembership(store, hit.data.tenantId, email, hit.data.role);
                await dropInvite(hit.key, (hit as any).data);
                await audit(hit.data.tenantId, u, 'member.joined', u.id, { name: u.email, source: 'invite' });
                return enter(u, 201);
            }
            if (m === 'POST' && seg[2] === 'invites' && seg[3] && seg[4] === 'decline') {
                const hit = (await myInvites()).find((x) => x.key.startsWith(seg[3]!) && seg[3]!.length >= 24);
                if (!hit) return send(res, 404, { error: 'this invitation has expired or was already used' });
                await dropInvite(hit.key, (hit as any).data);
                await audit(hit.data.tenantId, a.user, 'member.declined', email, { name: email });
                return send(res, 200, { ok: true });
            }
            return send(res, 404, { error: 'not found' });
        }
        // Sign out of THIS browser.
        if (m === 'POST' && p === '/v1/auth/logout') return send(res, 200, { ok: true }, { 'Set-Cookie': clearCookieHeader(isSecure(req)) });
        // Sign out everywhere: every session issued before now stops working, on every device.
        if (m === 'POST' && p === '/v1/auth/logout-all') {
            const a = await authenticate(req, res);
            if (a === 'csrf') return send(res, 403, { error: 'missing request header' });
            if (!a) return send(res, 401, { error: 'not authenticated' });
            await revokeSessions(store, a.claims.tid, a.user.id); for (const u of await store.listUsersByEmail(a.user.email)) userCache.delete(u.id);
            return send(res, 200, { ok: true }, { 'Set-Cookie': clearCookieHeader(isSecure(req)) });
        }
        // Change (or set) the password. Signs every OTHER session out; this one continues on a fresh cookie.
        if (m === 'POST' && p === '/v1/auth/password') {
            const a = await authenticate(req, res);
            if (a === 'csrf') return send(res, 403, { error: 'missing request header' });
            if (!a) return send(res, 401, { error: 'not authenticated' });
            if (limited(req, 'password', 10, 10 * 60_000)) return send(res, 429, { error: 'too many attempts — try again in a few minutes' });
            const b = await readJson(req);
            const user = await changePassword(store, a.claims.tid, a.user.id, { current: typeof b.current === 'string' ? b.current : '', next: typeof b.next === 'string' ? b.next : '' });
            for (const u of await store.listUsersByEmail(user.email)) userCache.delete(u.id);   // every workspace's sessions end at once
            return send(res, 200, { ok: true, ...tokenIfAsked(req, issueSession(user).token) }, { 'Set-Cookie': sessionCookieFor(req, user) });
        }

        // Single sign-on: /auth/<provider>/start → provider → /auth/<provider>/callback
        // Link the signed-in person's GitHub account (no new sign-in; their email need not match GitHub's): their reviews,
        // change requests and merges on Sliploop's pull requests then count as theirs.
        if (m === 'GET' && p === '/auth/github/link') {
            const a = await authenticate(req, res);
            if (!a || a === 'csrf' || a.user.id.startsWith('key:')) return redirect(res, '/signin?next=%2Fapp%2Fsettings', []);
            if (!enabledProviders().github) return redirect(res, '/app/settings?github_link=error&message=' + encodeURIComponent('GitHub is not set up on this deployment'), []);
            const { state, nonce } = newState('link:github', { tid: a.user.tenantId, uid: a.user.id });
            return redirect(res, githubAuthorizeUrl(`${publicBase(req)}/auth/github/callback`, state), [setCookie(req, 'aidlc_oauth', nonce, 600)]);
        }
        if (m === 'GET' && seg[0] === 'auth' && (seg[1] === 'google' || seg[1] === 'github') && seg[2] === 'start') {
            const provider = seg[1] as SsoProvider;
            if (!enabledProviders()[provider]) return signinError(res, `${provider === 'google' ? 'Google' : 'GitHub'} sign-in is not enabled on this deployment`, []);
            const { state, nonce } = newState(`login:${provider}`);
            const redirectUri = `${publicBase(req)}/auth/${provider}/callback`;
            const to = provider === 'google' ? googleAuthorizeUrl(redirectUri, state, nonce) : githubAuthorizeUrl(redirectUri, state);
            return redirect(res, to, [setCookie(req, 'aidlc_oauth', nonce, 600), setCookie(req, 'aidlc_next', safeNext(u.searchParams.get('next')), 600)]);
        }
        if (m === 'GET' && p === '/auth/google/callback') {
            const clear = [setCookie(req, 'aidlc_oauth', '', 0)];
            if (u.searchParams.get('error')) return signinError(res, 'Google sign-in was cancelled', clear);
            const nonce = cookies(req).aidlc_oauth;
            if (!checkState(u.searchParams.get('state') || undefined, nonce, 'login:google')) return signinError(res, 'Sign-in session expired — please try again', clear);
            const code = u.searchParams.get('code');
            if (!code) return signinError(res, 'Google sign-in failed — no authorization code', clear);
            try {
                const profile = await googleExchange(code, `${publicBase(req)}/auth/google/callback`, nonce!);
                const r = await ssoComplete(profile);
                if ((r as { created?: boolean }).created) await onCreatedBySso(req, r as { user: User; joinedByInvite?: boolean }, 'Google');
                return finishSignIn(req, res, r.user, clear);
            } catch (e: any) { return signinError(res, String(e?.message || 'Google sign-in failed'), clear); }
        }
        // GitHub sends BOTH sign-ins and App installs back here (an App with "request user authorization
        // during installation" has one callback URL). An install carries installation_id.
        if (m === 'GET' && p === '/auth/github/callback') {
            const ck = cookies(req);
            const clear = [setCookie(req, 'aidlc_oauth', '', 0), setCookie(req, 'aidlc_gh_install', '', 0)];
            const code = u.searchParams.get('code');
            const installationId = Number(u.searchParams.get('installation_id') || 0);
            const setupAction = u.searchParams.get('setup_action') || '';

            if (installationId || setupAction) {
                // ── App installation ──
                const back = (msg: string, ok = false) => redirect(res, `/app/connect?github=${ok ? 'connected' : 'error'}${ok ? '' : `&message=${encodeURIComponent(msg)}`}`, clear);
                if (setupAction === 'request') return back('Your organization owner needs to approve the installation. Come back here once it is approved.');
                // The flow must have been started from THIS browser by a signed-in workspace member: the
                // signed state (from the query, or the cookie we set when it started) names the workspace.
                const [stStr, stNonce] = String(ck.aidlc_gh_install || '').split('|');
                const st = checkState(u.searchParams.get('state') || stStr, stNonce, 'install');
                if (!st || !st.tid) return signinError(res, 'To connect GitHub, sign in and start from “Connect your code”', clear);
                const cfg = ghApp();
                if (!cfg) return back('The GitHub App is not configured on this deployment');
                if (!installationId) return back('GitHub did not say which installation was created');
                // PROOF OF ACCESS: installation_id in a URL can be forged, so the GitHub user who just
                // authorized must actually have access to that installation — otherwise anyone could attach
                // someone else's installation (and its repositories) to their own workspace.
                if (!code) return back('GitHub did not confirm your identity for this installation — please try again');
                try {
                    const userToken = await githubUserToken(code);
                    if (!(await githubUserHasInstallation(userToken, installationId))) return back('Your GitHub account does not have access to that installation');
                    const inst = await getInstallation(cfg, installationId);
                    if (!inst) return back('That installation does not belong to this app');
                    // ENTITLEMENT: seeing an installation is not enough (read access to one repository shows it).
                    // This workspace may connect only the repositories this person can push to on GitHub.
                    const writable = await githubUserWritableRepos(userToken, installationId);
                    if (!writable.repos.length) return back('Your GitHub account cannot push to any repository in that installation — ask someone with write access to connect it');
                    await store.docPut(st.tid, GH_ACCESS_DOC, String(installationId), { repos: writable.repos.slice(0, 2000), admin: writable.admin, canCreate: await githubUserCanCreateRepos(userToken, inst.accountLogin), at: new Date().toISOString() });
                    const ctx = ctxFor(st.tid);
                    const mine = (await ctx.listInstallations()).find((i) => i.kind === 'app' && i.installationId === installationId);
                    if (!mine) await connectInstallation(ctx, { installationId, accountLogin: inst.accountLogin, kind: 'app' });
                    return back('', true);
                } catch (e: any) { return back(String(e?.message || 'could not complete the GitHub connection')); }
            }

            // ── linking a signed-in person's GitHub account ──
            const link = checkState(u.searchParams.get('state') || undefined, ck.aidlc_oauth, 'link:github');
            if (link) {
                const back = (q: string) => redirect(res, `/app/settings?${q}`, clear);
                if (u.searchParams.get('error') || !code) return back('github_link=error&message=' + encodeURIComponent('Linking was cancelled'));
                try {
                    const me = link.uid ? await store.getUser(link.tid, link.uid) : null;
                    if (!me || me.disabled) return back('github_link=error&message=' + encodeURIComponent('Sign in again, then link'));
                    const gh = await githubIdentity(await githubUserToken(code, `${publicBase(req)}/auth/github/callback`));
                    // One GitHub account is one person: not linked to someone else in any workspace this person is in.
                    for (const row of await store.listUsersByEmail(me.email)) {
                        const taken = (await ctxFor(row.tenantId).listUsers()).find((x) => x.githubId === gh.id && x.email.toLowerCase() !== me.email.toLowerCase() && !x.disabled);
                        if (taken) return back('github_link=error&message=' + encodeURIComponent(`@${gh.login} is already linked to another member`));
                    }
                    for (const r of await syncIdentity(store, me.email, { githubId: gh.id, githubLogin: gh.login })) userCache.delete(r.id);
                    await audit(link.tid, me, 'account.github_linked', me.id, { name: `@${gh.login}` });
                    return back(`github_link=linked&login=${encodeURIComponent(gh.login)}`);
                } catch (e: any) { return back('github_link=error&message=' + encodeURIComponent(String(e?.message || 'Linking failed'))); }
            }

            // ── sign-in ──
            if (u.searchParams.get('error')) return signinError(res, 'GitHub sign-in was cancelled', clear);
            if (!checkState(u.searchParams.get('state') || undefined, ck.aidlc_oauth, 'login:github')) return signinError(res, 'Sign-in session expired — please try again', clear);
            if (!code) return signinError(res, 'GitHub sign-in failed — no authorization code', clear);
            try {
                const profile = await githubProfile(await githubUserToken(code, `${publicBase(req)}/auth/github/callback`));
                const r = await ssoComplete(profile);
                if ((r as { created?: boolean }).created) await onCreatedBySso(req, r as { user: User; joinedByInvite?: boolean }, 'GitHub');
                return finishSignIn(req, res, r.user, clear);
            } catch (e: any) { return signinError(res, String(e?.message || 'GitHub sign-in failed'), clear); }
        }

        // Razorpay → us. The signature proves Razorpay sent it, but its body is used ONLY to learn which order to look at:
        // the amount, status and order are then read back from Razorpay's API (settleOrder) before anything is granted.
        if (m === 'POST' && p === '/webhooks/razorpay') {
            const secret = setting('RAZORPAY_WEBHOOK_SECRET');
            const raw = await readRaw(req, 1024 * 1024);
            if (!rzp || !secret || !RazorpayBilling.verifyWebhookSignature(raw.toString('utf8'), String(req.headers['x-razorpay-signature'] || ''), secret)) return send(res, 401, { error: 'bad signature' });
            let ev: any = {}; try { ev = JSON.parse(raw.toString('utf8')); } catch { /* ignore */ }
            const orderId = String(ev?.payload?.payment?.entity?.order_id || ev?.payload?.order?.entity?.id || '');
            let pend = /^order_[A-Za-z0-9]{6,40}$/.test(orderId) ? await store.docGet<{ tid: string }>(PLATFORM, PAY_PENDING_DOC, orderId) : null;
            // Past the 3-day polling window the pending record is gone, but a late payment must still count: the order names
            // its workspace (set by us when it was created), and settleOrder only acts if that workspace really has this order.
            if (!pend && orderId) { const t = String(ev?.payload?.payment?.entity?.notes?.tenantId || ev?.payload?.order?.entity?.notes?.tenantId || ''); if (/^[A-Za-z0-9_-]{3,64}$/.test(t) && await store.docGet(t, ORDERS_DOC, orderId)) pend = { tid: t }; }
            if (pend?.tid) await settleOrder(pend.tid, orderId, null, `webhook:${String(ev?.event || '').slice(0, 40)}`).catch((e) => console.error('[razorpay] webhook settle failed:', e?.message || e));   // the sweep retries
            return send(res, 200, { ok: true });   // always 200 for a signed event: an unknown order is not Razorpay's problem to retry
        }

        // GitHub → us: keep installations in sync. The HMAC is the ONLY thing trusted about this request.
        if (m === 'POST' && p === '/webhooks/github') {
            const cfg = ghApp();
            const raw = await readRaw(req, 5 * 1024 * 1024);
            if (!cfg?.webhookSecret || !verifyWebhookSignature(cfg.webhookSecret, raw, String(req.headers['x-hub-signature-256'] || ''))) return send(res, 401, { error: 'bad signature' });
            let ev: any = {}; try { ev = JSON.parse(raw.toString('utf8')); } catch { /* ignore */ }
            const event = String(req.headers['x-github-event'] || '');
            if (event === 'installation' && ev.action === 'deleted' && ev.installation?.id) {
                await store.deleteInstallationByGh(Number(ev.installation.id));   // runs for it now fail with "reconnect"
            }
            // A failing build turns into a fix: a red CI run on a connected repo opens a work item (when the
            // workspace has switched this on). It goes through the same gated pipeline as anything else.
            if (event === 'workflow_run' && String(ev.workflow_run?.head_branch || '').startsWith('aidlc/')) ciCache.clear();
            // A deploy moved (its workflow run, its deployment status, a check): releases on that repository look again now.
            // The event only says WHERE to look — what happened is read back from GitHub (the minute sweep does the same).
            if (['workflow_run', 'deployment_status', 'deployment', 'check_run'].includes(event) && ev.repository?.full_name) await release.onRepoEvent(String(ev.repository.full_name)).catch((e) => console.error('[release] event failed:', e?.message || e));
            if (event === 'workflow_run' && ev.action === 'completed' && ev.workflow_run?.conclusion === 'failure' && ev.installation?.id && ev.repository?.full_name) {
                await openCiFix(Number(ev.installation.id), String(ev.repository.full_name), ev.workflow_run).catch((e) => console.error('[ci-fix] failed:', e?.message || e));
            }
            // Pull requests: merges, closes, reviews and comments on GitHub keep the work item in step (see onGithubPr).
            if (['pull_request', 'pull_request_review', 'pull_request_review_comment', 'issue_comment'].includes(event)) {
                // GitHub redelivers: act on each delivery once.
                const delivery = String(req.headers['x-github-delivery'] || '').slice(0, 80);
                const ok = /^[A-Za-z0-9-]{8,80}$/.test(delivery);
                if (!ok || !(await store.docGet(PLATFORM, 'gh_delivery', delivery).catch(() => null))) {
                    try {
                        await onGithubPr(event, ev);
                        if (ok) await store.docPut(PLATFORM, 'gh_delivery', delivery, { at: new Date().toISOString() });   // only once handled: a failure is retried on redelivery
                    } catch (e: any) {
                        // GitHub does not redeliver by itself: keep the event and try it again from the minute sweep.
                        console.error('[github-pr] failed (will retry):', e?.message || e);
                        await store.docPut(PLATFORM, 'gh_retry', ok ? delivery : `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, { event, ev, tries: 1, at: new Date().toISOString() }).catch(() => undefined);
                    }
                    if (Math.random() < 0.02) void pruneDeliveries();
                }
            }
            if (event === 'issues' && ev.action === 'labeled' && ['sliploop', 'aidlc'].includes(String(ev.label?.name).toLowerCase()) && ev.installation?.id && ev.repository?.full_name && ev.issue) {
                for (const inst of await store.listInstallationsByGh(Number(ev.installation.id))) { if (!(await ctxFor(inst.tenantId).listRepos()).some((r) => r.fullName.toLowerCase() === String(ev.repository.full_name).toLowerCase())) continue; publicBase(req); await ticketRun(inst.tenantId, { tracker: 'GitHub', id: String(ev.issue.id), key: `#${ev.issue.number}`, title: str(ev.issue.title, 200), body: str(ev.issue.body, 20_000), url: str(ev.issue.html_url, 500), repo: String(ev.repository.full_name) }).catch((e) => console.error('[ticket] failed:', e?.message || e)); }
            }
            return send(res, 200, { ok: true });
        }

        // ── invitations (public: the token IS the credential) ────────────────────────────────────────────
        if (seg[0] === 'v1' && seg[1] === 'invites' && seg[2] && m === 'GET') {
            const inv = await liveInvite(seg[2]);
            if (!inv) return send(res, 404, { error: 'this invitation has expired or was already used' });
            const tenant = await store.getTenant(inv.tenantId);
            // Whether this person already has an account decides what the page asks for: their existing password (or Google/GitHub), or a new one.
            const live = (await store.listUsersByEmail(inv.email)).filter((u) => !u.disabled && u.tenantId !== inv.tenantId);
            const unproven = live.length > 0 && live.every((u) => !u.emailVerified && (u.authProvider || 'password') === 'password');
            const account = !live.length ? null : inv.emailed && unproven ? 'unproven' : live.some((u) => u.passwordHash) ? 'password' : 'sso';
            return send(res, 200, { email: inv.email, role: inv.role, workspace: tenant?.name || '', invitedBy: inv.invitedBy, account });
        }
        if (m === 'POST' && p === '/v1/auth/accept-invite') {
            if (limited(req, 'signup', 10, 10 * 60_000)) return send(res, 429, { error: 'too many attempts — try again in a few minutes' });
            const b = await readJson(req);
            const token = str(b.token, 200), inv = await liveInvite(token);
            if (!inv) throw new BadRequest('this invitation has expired or was already used');
            const r = await acceptInvite(store, inv, { password: typeof b.password === 'string' ? b.password : '', name: str(b.name, 80) || undefined }, { proven: !!inv.emailed });
            for (const x of await store.listUsersByEmail(inv.email)) userCache.delete(x.id);
            if (r.firstProof) await endEarlierAccess(inv.email, 'the address was proven by its owner');
            if (r.firstProof) for (const x of (await store.listUsersByEmail(inv.email)).filter((y) => !y.disabled && y.tenantId !== inv.tenantId))
                await store.docPut(x.tenantId, SETTINGS_DOC, 'security_notice', { email: inv.email, at: new Date().toISOString(), kind: 'first_proof', via: 'email' }).catch(() => undefined);
            await dropInvite(sha256(token), inv);
            await audit(inv.tenantId, r.user, 'member.joined', r.user.id, { name: r.user.email, source: 'invite' });
            onJoinedByInvite(r.user, r.tenant?.name || '', 'email + password');
            return send(res, 201, { tenant: r.tenant, user: publicUser(r.user), ...tokenIfAsked(req, r.token) }, { 'Set-Cookie': sessionCookieFor(req, r.user) });
        }

        // ── Slack: `/aidlc <request>` slash command. Verified with the workspace's own signing secret. ────
        // ── Slack: buttons in Sliploop's messages (Interactivity) and @mentions (Events API). Same signing secret. ──
        if (m === 'POST' && seg[0] === 'integrations' && seg[1] === 'slack' && seg[2] && (seg[3] === 'interact' || seg[3] === 'events')) {
            const tid = seg[2], raw = await readRaw(req, 256 * 1024);
            if (!(await slackSigned(tid, req, raw))) return send(res, 401, { error: 'bad signature' });
            if (seg[3] === 'interact') {
                let pl: any = {}; try { pl = JSON.parse(new URLSearchParams(raw.toString('utf8')).get('payload') || '{}'); } catch { /* ignore */ }
                const act = pl?.type === 'block_actions' ? pl.actions?.[0] : null;
                const [wid, gKind, gAt] = String(act?.value || '').split('|'), decision = act?.action_id === 'sl_gate_approve' ? 'approve' : act?.action_id === 'sl_gate_reject' ? 'reject' : '';
                send(res, 200, {});   // Slack wants an answer within 3 seconds; the outcome follows through response_url
                if (!decision || !/^wi_[A-Za-z0-9_]{4,60}$/.test(wid || '') || !(await chatSeen(`slack:i:${String(pl.trigger_id || pl.action_ts || act?.action_ts || '')}:${wid}`))) return;
                // A button decides only the gate it was posted for: yesterday's message must not decide today's gate.
                const openGate = (await store.docGet<any>(tid, ENGINE_DOC, wid).catch(() => null))?.gate;
                if (!openGate || openGate.kind !== gKind || String(openGate.createdAt || '') !== (gAt || '')) {
                    const ru = String(pl.response_url || '');
                    if (/^https:\/\/hooks\.slack\.com\//.test(ru)) await fetch(ru, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ replace_original: false, response_type: 'ephemeral', text: 'That gate is no longer open — this message is out of date. Open the work item in Sliploop to see where it is now.' }) }).catch(() => undefined);
                    return;
                }
                const who = { id: String(pl.user?.id || '').slice(0, 40), name: String(pl.user?.username || pl.user?.name || 'someone').slice(0, 40), team: String(pl.team?.domain || pl.team?.id || '').slice(0, 80) };
                const text = await chatCommand(tid, 'slack', who, decision === 'approve' ? `approve ${wid}` : `reject ${wid} rejected from Slack`, publicBase(req)).catch((e) => `Could not do that: ${e?.message || e}`);
                const ok = /^(Approved|Rejected|Approval recorded|Held)/.test(text);
                const url = String(pl.response_url || '');
                if (/^https:\/\/hooks\.slack\.com\//.test(url)) await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000), headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(ok ? { replace_original: true, text: `${pl.message?.text ? `${pl.message.text}\n` : ''}${decision === 'approve' ? '✓' : '✗'} ${text.split('\n')[0]} (<@${who.id}>)` } : { replace_original: false, response_type: 'ephemeral', text }) }).catch((e) => console.error('[slack] button reply failed:', e?.message || e));
                return;
            }
            let ev: any = {}; try { ev = JSON.parse(raw.toString('utf8')); } catch { /* ignore */ }
            if (ev.type === 'url_verification') return send(res, 200, { challenge: String(ev.challenge || '') });
            send(res, 200, {});   // acknowledge at once: Slack retries an event that is not answered within 3 seconds
            const e = ev.event || {};
            if (ev.type !== 'event_callback' || e.type !== 'app_mention' || e.bot_id || !e.user) return;
            if (!(await chatSeen(`slack:e:${tid}:${String(ev.event_id || e.ts)}`))) return;   // a retried delivery
            const text = String(e.text || '').replace(/<@[A-Z0-9]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
            // A one-time link code must never be posted where others can read it (they could claim it): use the private slash command.
            const reply = /^link$/i.test(text) ? 'To link your Slack identity, send `/sliploop link` — the link comes back only to you.'
                : await chatCommand(tid, 'slack', { id: String(e.user).slice(0, 40), name: String(e.user).slice(0, 40), team: String(ev.team_id || '').slice(0, 80) }, text, publicBase(req)).catch((er) => `Could not do that: ${er?.message || er}`);
            const bot = await secrets.get(ctxFor(tid), 'SLACK_BOT_TOKEN').catch(() => null);
            if (!bot || bot === 'disconnected') { console.error(`[slack] ${tid}: an @mention arrived but no bot token is saved — cannot reply`); return; }
            await fetch('https://slack.com/api/chat.postMessage', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000), headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${bot}` },
                body: JSON.stringify({ channel: String(e.channel || ''), thread_ts: String(e.thread_ts || e.ts || ''), text: reply, unfurl_links: false }) })
                .then(async (r) => { const j: any = await r.json().catch(() => ({})); if (!j.ok) console.error(`[slack] ${tid}: reply refused: ${j.error || r.status}`); }).catch((er) => console.error('[slack] reply failed:', er?.message || er));
            return;
        }
        if (m === 'POST' && seg[0] === 'integrations' && seg[1] === 'slack' && seg[2] && seg[3] === 'command') {
            const tid = seg[2], ctx = ctxFor(tid);
            const raw = await readRaw(req, 64 * 1024);
            const saved = (await store.getTenant(tid)) ? await secrets.get(ctx, 'SLACK_SIGNING_SECRET') : null, secret = saved && saved !== 'disconnected' ? saved : null;
            const ts = String(req.headers['x-slack-request-timestamp'] || ''), sig = String(req.headers['x-slack-signature'] || '');
            const want = secret ? 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${ts}:${raw.toString('utf8')}`).digest('hex') : '';
            const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 300;
            if (!secret || !fresh || !safeEq(sig, want)) return send(res, 401, { error: 'bad signature' });
            const form = new URLSearchParams(raw.toString('utf8'));
            if (form.get('ssl_check') === '1' && !form.get('command')) return send(res, 200, {});   // Slack's periodic certificate check: acknowledge, do nothing
            // The same signed request twice (a replay inside the 5-minute window) is answered once.
            if (!(await chatSeen(`slack:${sig}`))) return send(res, 200, { response_type: 'ephemeral', text: 'Already received.' });
            const work = chatCommand(tid, 'slack', { id: (form.get('user_id') || '').slice(0, 40), name: (form.get('user_name') || 'someone').slice(0, 40), team: (form.get('team_domain') || form.get('team_id') || '').slice(0, 80) }, (form.get('text') || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'), publicBase(req));
            // Slack waits 3 seconds: answer by then, and send a slower result to the command's response_url.
            const quick = await Promise.race([work, new Promise<null>((r) => setTimeout(() => r(null), 2500))]);
            if (quick !== null) return send(res, 200, { response_type: 'ephemeral', text: quick });
            const respUrl = form.get('response_url') || '';
            void work.then((text) => { if (/^https:\/\/hooks\.slack\.com\//.test(respUrl)) return fetch(respUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ response_type: 'ephemeral', text }) }); })
                .catch((e) => console.error('[slack] delayed reply failed:', e?.message || e));
            return send(res, 200, { response_type: 'ephemeral', text: 'Working on it…' });
        }

        // ── Teams: an Outgoing Webhook (@mention the bot in a channel). Verified with its HMAC security token.
        if (m === 'POST' && seg[0] === 'integrations' && seg[1] === 'teams' && seg[2] && seg[3] === 'webhook') {
            const tid = seg[2], raw = await readRaw(req, 256 * 1024);
            const saved = (await store.getTenant(tid)) ? await secrets.get(ctxFor(tid), 'TEAMS_WEBHOOK_SECRET') : null, secret = saved && saved !== 'disconnected' ? saved : null;
            const got = /^HMAC\s+(.+)$/i.exec(String(req.headers.authorization || ''))?.[1] || '';
            const want = secret ? crypto.createHmac('sha256', Buffer.from(secret, 'base64')).update(raw).digest('base64') : '';
            if (!secret || !safeEq(got, want)) return send(res, 401, { error: 'bad signature' });
            let ev: any = {}; try { ev = JSON.parse(raw.toString('utf8')); } catch { /* ignore */ }
            // Teams signs no timestamp: refuse old messages, and answer any one message once (a captured request replayed).
            const sent = Date.parse(String(ev.timestamp || ev.localTimestamp || ''));
            if (Number.isFinite(sent) && Math.abs(Date.now() - sent) > 10 * 60_000) return send(res, 200, { type: 'message', text: 'That message is too old to act on — send it again.' });
            if (ev.id && !(await chatSeen(`teams:${tid}:${String(ev.id).slice(0, 200)}`))) return send(res, 200, { type: 'message', text: 'Already received.' });
            const ent: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" };
            const text = String(ev.text || '').replace(/<at>[\s\S]*?<\/at>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, (_x, n) => ent[n]).replace(/\s+/g, ' ').trim();
            const work = chatCommand(tid, 'teams', { id: String(ev.from?.aadObjectId || ev.from?.id || '').slice(0, 80), name: String(ev.from?.name || 'someone').slice(0, 40), team: String(ev.channelData?.tenant?.id || '').slice(0, 80) }, text, publicBase(req));
            // Teams waits 5 seconds for the answer and takes no later reply.
            const reply = await Promise.race([work, new Promise<string>((r) => setTimeout(() => r(`Received — it is taking a moment to start. Don't send it again: it will appear in Sliploop shortly (${publicBase(req)}/app/tasks).`), 4500))]);
            return send(res, 200, { type: 'message', text: teamsMd(reply) });
        }

        // ── Ticket trackers → runs. Label an issue "aidlc". ─────────────────────────────────────────────
        if (m === 'POST' && seg[0] === 'integrations' && (seg[1] === 'linear' || seg[1] === 'jira') && seg[2] && seg[3] === 'webhook') {
            const tid = seg[2], raw = await readRaw(req, 1024 * 1024);
            if (!(await store.getTenant(tid))) return send(res, 401, { error: 'bad signature' });
            const same = safeEq;
            let ev: any = {}; try { ev = JSON.parse(raw.toString('utf8')); } catch { /* ignore */ }
            publicBase(req);
            if (seg[1] === 'linear') {
                const secret = await secrets.get(ctxFor(tid), 'LINEAR_WEBHOOK_SECRET');
                if (!secret || !same(String(req.headers['linear-signature'] || ''), crypto.createHmac('sha256', secret).update(raw).digest('hex'))) return send(res, 401, { error: 'bad signature' });
                // A captured delivery must not be replayable later. Linear stamps each one (milliseconds).
                if (typeof ev.webhookTimestamp === 'number' && Math.abs(Date.now() - ev.webhookTimestamp) > 5 * 60_000) return send(res, 401, { error: 'stale delivery' });
                const d = ev.data || {};
                if (ev.type !== 'Issue' || !['create', 'update'].includes(ev.action) || !hasAidlcLabel(d.labels)) return send(res, 200, { ok: true, ignored: true });
                const id = await ticketRun(tid, { tracker: 'Linear', id: String(d.id), key: String(d.identifier || d.id).slice(0, 30), title: str(d.title, 200), body: str(d.description, 20_000), url: str(ev.url || d.url, 500) });
                return send(res, 200, { ok: true, workItemId: id });
            }
            const token = await secrets.get(ctxFor(tid), 'JIRA_WEBHOOK_TOKEN');
            // Two ways to prove a delivery is from this workspace's Jira: the webhook's own secret (Jira signs the body
            // and sends `X-Hub-Signature: sha256=<hex>` — preferred, nothing secret in the URL), or the secret URL.
            const hub = /^(sha256|sha384|sha512)=([0-9a-f]+)$/i.exec(String(req.headers['x-hub-signature'] || ''));
            const signed = !!token && !!hub && same(hub[2].toLowerCase(), crypto.createHmac(hub[1].toLowerCase(), token).update(raw).digest('hex'));
            const hasSigHeader = req.headers['x-hub-signature'] !== undefined;   // present in any form → it must verify; the URL never rescues it
            if (!token || !(signed || (!hasSigHeader && same(u.searchParams.get('token') || '', token)))) return send(res, 401, { error: 'bad token' });
            const is = ev.issue || {}, f = is.fields || {};
            if (!/^jira:issue_(created|updated)$/.test(String(ev.webhookEvent)) || !hasAidlcLabel(f.labels)) return send(res, 200, { ok: true, ignored: true });
            let site = ''; try { site = new URL(String(is.self)).origin; } catch { /* no link */ }
            const id = await ticketRun(tid, { tracker: 'Jira', id: String(is.id || is.key), key: str(is.key, 30), title: str(f.summary, 200), body: (typeof f.description === 'string' ? f.description : adfText(f.description)).slice(0, 20_000), url: site ? `${site}/browse/${is.key}` : undefined });
            return send(res, 200, { ok: true, workItemId: id });
        }

        // ── /v1/signals — a monitoring daemon reports a production problem; it becomes a gated fix. ─────
        if (m === 'POST' && p === '/v1/signals') {
            const auth = await authenticate(req, res);
            if (!auth || auth === 'csrf') return send(res, 401, { error: 'not authenticated — send Authorization: Bearer <workspace API key>' });
            const b = await readJson(req, 256 * 1024), tid = auth.claims.tid;
            const title = str(b.title, 110), detail = str(b.detail, 8000);
            if (title.length < 5) throw new BadRequest('"title" is required: one line naming the problem');
            if (detail.length < 10) throw new BadRequest('"detail" is required: the error, log lines or stack trace');
            const signal = { kind: str(b.kind, 40) || 'error', title, detail, source: str(b.source, 80) || 'monitoring', occurrences: Number(b.occurrences) || undefined, firstSeen: str(b.firstSeen, 40) || undefined, file: str(b.file, 300) || undefined, link: /^https:\/\//.test(str(b.link, 500)) ? str(b.link, 500) : undefined };
            const key = sha256(`${signal.kind}\n${title}`).slice(0, 24);
            const open = await store.docGet<{ workItemId: string; count: number }>(tid, SIGNALS_DOC, key);
            publicBase(req);
            if (open) {   // the same problem again: count it, do not open a second fix while one is in flight
                const cur = await runStatus(tid, open.workItemId, lastBase);
                if (cur && cur.status !== 'done' && cur.status !== 'failed') {
                    await store.docPut(tid, SIGNALS_DOC, key, { ...open, count: (open.count || 1) + 1, lastAt: new Date().toISOString() });
                    return send(res, 200, { id: open.workItemId, status: cur.status, deduplicated: true, url: cur.url });
                }
            }
            const r = await startRun(tid, auth.user, { repo: str(b.repo, 200), source: 'signal', signal, title: `Fix: ${title}`.slice(0, 120),
                intent: [`A production signal was reported by ${signal.source}.`, `Problem: ${title}`, signal.file ? `Where: ${signal.file}` : '', signal.occurrences ? `Occurrences: ${signal.occurrences}${signal.firstSeen ? ` · first seen ${signal.firstSeen}` : ''}` : '', '', 'Evidence:', detail, '',
                    'Reproduce the problem with a regression test first, find the root cause, and make the SMALLEST change that fixes it. Do not hide the error or widen a catch to silence it.'].filter((x) => x !== '').join('\n') });
            await store.docPut(tid, SIGNALS_DOC, key, { workItemId: r.id, count: 1, lastAt: new Date().toISOString() });
            return send(res, 201, { id: r.id, status: 'queued', repo: r.repo, url: r.url });
        }

        // ── /v1/metrics — your product reports a number; Analytics tracks it against its target. ─────────
        if (m === 'POST' && p === '/v1/metrics') {
            const auth = await authenticate(req, res);
            if (!auth || auth === 'csrf') return send(res, 401, { error: 'not authenticated — send Authorization: Bearer <workspace API key>' });
            const b = await readJson(req), tid = auth.claims.tid;
            const list = Array.isArray(b.metrics) ? b.metrics.slice(0, 50) : [b];
            const at = new Date().toISOString(); let n = 0;
            for (const x of list) {
                const name = str(x?.name, 60).toLowerCase(), value = Number(x?.value);
                if (!/^[a-z0-9][a-z0-9_.\-]{1,59}$/.test(name)) throw new BadRequest('"name" must be 2–60 characters: letters, digits, dot, dash or underscore');
                if (!Number.isFinite(value)) throw new BadRequest(`"value" for ${name} must be a number`);
                const cur = (await store.docGet<Metric>(tid, METRICS_DOC, name)) || { name, points: [] as Metric['points'] };
                const next: Metric = { ...cur, name, removed: false, points: [...cur.points, { at, value }].slice(-240),
                    label: str(x.label, 80) || cur.label, unit: str(x.unit, 12) || cur.unit, feature: str(x.feature, 60) || cur.feature,
                    target: x.target === undefined ? cur.target : (x.target !== null && x.target !== '' && Number.isFinite(Number(x.target)) ? Number(x.target) : undefined),
                    goodWhen: x.goodWhen === 'below' || x.goodWhen === 'above' ? x.goodWhen : (cur.goodWhen || 'above') };
                await store.docPut(tid, METRICS_DOC, name, next); n++;
            }
            return send(res, 201, { ok: true, recorded: n });
        }

        // ── platform operators: read walkthrough requests ───────────────────────────────────────────────
        if (m === 'GET' && p === '/v1/admin/leads') {
            const auth = await authenticate(req, res);
            if (!auth || auth === 'csrf' || !isPlatformAdmin(auth.user)) return send(res, 404, { error: 'not found' });
            return send(res, 200, { leads: (await store.docList<any>(PLATFORM, 'leads', { limit: 200 })).map((x) => x.data) });
        }

        // /v1/runs, /v1/repos, /v1/me, /mcp and OAuth: the public API (src/http/api/public.ts), routed above.

        // ── /v1/tenants/:tid/... — the session's workspace must match the path ──────────────────────────
        if (seg[0] === 'v1' && seg[1] === 'tenants' && seg[2]) {
            const tid = seg[2];
            // The session cookie rides along on every same-origin request, including EventSource (SSE) — so
            // no token ever needs to appear in a URL.
            const auth = await authenticate(req, res);
            if (auth === 'csrf') return send(res, 403, { error: 'missing request header' });
            if (!auth) return send(res, 401, { error: 'not authenticated' });
            const claims = auth.claims;
            if (claims.tid !== tid) return send(res, 403, { error: 'forbidden: this session does not have access to that workspace' });
            const ctx = ctxFor(tid);
            const sub = seg[3];
            // An API key starts and reads work (docs: "A key can start and read work"). It does not decide gates, answer,
            // message, revise, edit, or read the member list and settings: a CI secret is not a person.
            if (auth.user.id.startsWith('key:')) {
                const readable = m === 'GET' && ['work-items', 'runs', 'repos'].includes(sub);
                const starts = m === 'POST' && sub === 'work-items' && !seg[4];
                if (!readable && !starts) return send(res, 403, { error: 'an API key can start and read work only — sign in to Sliploop to decide gates, answer, message or change settings' });
            }
            const canAdmin = claims.role === 'owner' || claims.role === 'admin';
            // Approvals managers look after approver groups and who decides which gate — and nothing else an admin does.
            const canGates = canAdmin || claims.role === 'manager';
            const gatesOnly = () => { if (!canGates) { send(res, 403, { error: 'only a workspace owner, admin or approvals manager can change this' }); return true; } return false; };
            const adminOnly = () => { if (!canAdmin) { send(res, 403, { error: 'only a workspace owner or admin can change this' }); return true; } return false; };

            // Members: invite, change role, remove -------------------------------------------------------
            if (sub === 'users' && seg[4] === 'invites') {
                if (adminOnly()) return;
                if (m === 'GET') return send(res, 200, { invites: (await invitesOf(tid)).map(({ key, data }) => ({ id: key.slice(0, 16), email: data.email, role: data.role, invitedBy: data.invitedBy, createdAt: data.createdAt, expiresAt: data.expiresAt })) });
                if (m === 'POST') {
                    const b = await readJson(req);
                    const email = str(b.email, 254).toLowerCase(), role = b.role === 'admin' ? 'admin' : b.role === 'manager' ? 'manager' : 'member';
                    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new BadRequest('enter a valid email address');
                    // People can belong to several workspaces: only a CURRENT member of this one cannot be invited again.
                    if ((await store.listUsersByEmail(email)).some((x) => x.tenantId === tid && !x.disabled)) throw new BadRequest('that person is already a member');
                    // Invitations send email from our domain: limit how many a workspace (and an address) can send.
                    if (limited(req, 'invite', 30, 60 * 60_000)) return send(res, 429, { error: 'too many invitations from here — try again in an hour' });
                    const day = new Date().toISOString().slice(0, 10), cap = (await planOf(tid)).plan === 'team' ? 200 : 20;
                    let over = false;
                    await docMutate<{ day: string; n: number }>(store, tid, SETTINGS_DOC, 'invite_quota', (cur) => { const n = cur?.day === day ? cur.n : 0; if (n >= cap) { over = true; return undefined; } return { day, n: n + 1 }; });
                    if (over) return send(res, 429, { error: `this workspace has sent ${cap} invitations today — the limit resets tomorrow${cap === 20 ? ' (the Team plan allows more)' : ''}` });
                    for (const old of await invitesOf(tid)) if (old.data.email === email) await dropInvite(old.key, old.data);
                    const token = crypto.randomBytes(24).toString('base64url'), at = new Date();
                    const inv: Invite = { tenantId: tid, email, role, invitedBy: auth.user.email, createdAt: at.toISOString(), expiresAt: new Date(at.getTime() + 7 * 86400e3).toISOString() };
                    await putInvite(sha256(token), inv);
                    await audit(tid, auth.user, 'member.invited', email, { name: email, role });
                    const link = `${publicBase(req)}/signin?invite=${token}`;
                    // Email it when this deployment can send mail; the link is returned either way (to copy, or as a fallback).
                    const tname = (await store.getTenant(tid))?.name || 'a workspace';
                    const hasAccount = (await store.listUsersByEmail(email)).some((x) => !x.disabled);
                    const mail = await sendMail(invitationMail({ to: email, workspace: tname, invitedBy: (auth.user.name || auth.user.email), role, link, expiresAt: inv.expiresAt, hasAccount }));
                    if (!mail.sent && mailConfigured()) console.error('[mail] invitation not sent:', mail.reason);
                    // An EMAILED link is the invitee's alone: the inviter never sees it, so holding it proves the mailbox. (If the
                    // email could not be sent, the inviter gets the link to pass on — and that link proves nothing about the holder.)
                    if (mail.sent) { await store.docPut(PLATFORM, INVITES_DOC, sha256(token), { ...inv, emailed: true }); return send(res, 201, { email, role, expiresAt: inv.expiresAt, emailed: true }); }
                    return send(res, 201, { email, role, expiresAt: inv.expiresAt, link, emailed: false, ...(mail.reason ? { emailError: mail.reason } : {}) });
                }
                if (m === 'DELETE' && seg[5]) {
                    const hit = (await invitesOf(tid)).find((x) => x.key.startsWith(seg[5]!) && seg[5]!.length >= 16);
                    if (!hit) return send(res, 404, { error: 'invitation not found' });
                    await dropInvite(hit.key, (hit as any).data);
                    return send(res, 200, { ok: true });
                }
            }
            if ((m === 'POST' || m === 'DELETE') && sub === 'users' && seg[4] && seg[4] !== 'invites') {
                if (adminOnly()) return;
                const target = await store.getUser(tid, seg[4]);
                if (!target || target.disabled) return send(res, 404, { error: 'member not found' });
                const owners = (await ctx.listUsers()).filter((x) => x.role === 'owner' && !x.disabled);
                const lastOwner = target.role === 'owner' && owners.length <= 1;
                if (target.role === 'owner' && claims.role !== 'owner') return send(res, 403, { error: 'only an owner can change another owner' });
                if (m === 'DELETE') {
                    if (target.id === auth.user.id) throw new BadRequest('you cannot remove yourself');
                    if (lastOwner) throw new BadRequest('a workspace needs at least one owner');
                    await store.updateUser(tid, target.id, { disabled: true, sessionVersion: (target.sessionVersion || 0) + 1 }); userCache.delete(target.id);
                    await publicApi.revokeAllFor(tid, target.id, 'removed from the workspace');   // their tokens and connected apps end with them
                    await audit(tid, auth.user, 'member.removed', target.id, { name: target.email });
                    return send(res, 200, { ok: true });
                }
                const role = str((await readJson(req)).role, 10);
                if (!['owner', 'admin', 'manager', 'member'].includes(role)) throw new BadRequest('role must be owner, admin, manager or member');
                if (role === 'owner' && claims.role !== 'owner') return send(res, 403, { error: 'only an owner can make someone an owner' });
                if (lastOwner && role !== 'owner') throw new BadRequest('a workspace needs at least one owner');
                await store.updateUser(tid, target.id, { role: role as User['role'], sessionVersion: (target.sessionVersion || 0) + 1 }); userCache.delete(target.id);
                await audit(tid, auth.user, 'member.role', target.id, { name: target.email, role });
                return send(res, 200, { ok: true });
            }

            // Attachments: reference files for a work item (kept with the workspace's records) -------------
            if (m === 'POST' && sub === 'attachments') {
                const b = await readJson(req, 3 * 1024 * 1024);
                const name = str(b.name, 120).replace(/[\\/]/g, '_'), mimeType = str(b.mimeType, 80).toLowerCase(), data = typeof b.dataBase64 === 'string' ? b.dataBase64 : '';
                if (!name) throw new BadRequest('the file needs a name');
                const okType = /^image\/(png|jpeg|webp|gif)$/.test(mimeType) || mimeType === 'application/pdf' || /^text\//.test(mimeType) || /^application\/(json|xml|x-yaml|yaml)$/.test(mimeType);
                if (!okType) throw new BadRequest('attach an image (PNG, JPEG, WebP, GIF), a PDF, or a text file');
                if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length < 4) throw new BadRequest('the file is empty or not base64');
                const size = Math.floor(data.length * 3 / 4);
                if (size > 2 * 1024 * 1024) throw new BadRequest('each file can be at most 2 MB');
                const id = `att_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
                await store.docPut(tid, ATTACH_DOC, id, { id, name, mimeType, size, dataBase64: data, by: auth.user.email, at: new Date().toISOString() });
                return send(res, 201, { id, name, mimeType, size });
            }
            if (m === 'GET' && sub === 'attachments' && seg[4]) {
                const a = await store.docGet<{ name: string; mimeType: string; dataBase64: string }>(tid, ATTACH_DOC, seg[4]);
                if (!a) return send(res, 404, { error: 'file not found' });
                const buf = Buffer.from(a.dataBase64, 'base64');
                // Never let an uploaded file run as a page on our origin: download it unless it is a plain image.
                const inline = /^image\/(png|jpeg|webp|gif)$/.test(a.mimeType);
                res.writeHead(200, { 'Content-Type': inline ? a.mimeType : 'application/octet-stream', 'Content-Length': buf.length, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${a.name.replace(/[^A-Za-z0-9._-]/g, '_')}"`, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, max-age=3600' });
                res.end(buf); return;
            }

            if (m === 'GET' && sub === 'artifacts' && seg[4]) {
                const a = await store.docGet<{ name: string; contentType: string; dataBase64: string }>(tid, ARTIFACTS_DOC, decodeSeg(seg[4]));
                if (!a) return send(res, 404, { error: 'artifact not found' });
                const buf = Buffer.from(a.dataBase64, 'base64');
                res.writeHead(200, { 'Content-Type': a.contentType, 'Content-Length': buf.length, 'Content-Disposition': `inline; filename="${a.name}"`, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Accept-Ranges': 'none', 'Cache-Control': 'private, max-age=86400' });
                res.end(buf); return;
            }

            // The repository's context index: what the agents start from instead of exploring the codebase every run.
            // Who decides which gate — for one repository, or one work item. Unset gates fall back to the wider level.
            if ((sub === 'repos' || sub === 'work-items') && seg[4] && seg[5] === 'gate-groups') {
                const isRepo = sub === 'repos';
                const target = isRepo ? await ctx.getRepo(seg[4]) : await ctx.getWorkItem(seg[4]);
                if (!target) return send(res, 404, { error: isRepo ? 'repository not found' : 'work item not found' });
                const repoMap = await repoGateGroups(tid), meta = isRepo ? null : ((await store.docGet<WiMeta>(tid, META_DOC, seg[4])) || { source: 'web' });
                if (m === 'GET') {
                    const gov = await governanceOf(tid), repoId = isRepo ? seg[4] : (target as any).repoId;
                    return send(res, 200, { gateGroups: await cleanGateGroups(tid, isRepo ? repoMap[seg[4]] : meta!.gateGroups, true), gates: GATE_KINDS, groups: (await groupsOf(tid)).map((g) => ({ id: g.id, name: g.name })),
                        inherited: { ...(await cleanGateGroups(tid, gov.gateGroups)), ...(isRepo ? {} : await cleanGateGroups(tid, repoMap[repoId], true)) } });
                }
                if (m === 'POST') {
                    if (gatesOnly()) return;
                    const next = await cleanGateGroups(tid, (await readJson(req)).gateGroups, true);
                    if (isRepo) await mergeSetting<Record<string, GateGroups>>(tid, 'gate_groups_repo', (cur) => { const all = { ...cur }; if (Object.keys(next).length) all[seg[4]!] = next; else delete all[seg[4]!]; return all; });
                    else await docMutate<WiMeta>(store, tid, META_DOC, seg[4]!, (cur) => { const now = cur || { source: 'web' }; return { ...now, gateGroups: Object.keys(next).length ? next : undefined }; });
                    await audit(tid, auth.user, 'gate_groups.updated', seg[4], { name: `${isRepo ? (target as any).fullName : (target as any).title} — ${Object.keys(next).length ? Object.keys(next).join(', ') : 'cleared'}` });
                    return send(res, 200, { gateGroups: next });
                }
            }
            // How a repository deploys (Settings → Repositories → Deploy): read by anyone, changed by owners and admins.
            if (sub === 'repos' && seg[4] && seg[5] === 'deploy') {
                const repo = await ctx.getRepo(seg[4]);
                if (!repo) return send(res, 404, { error: 'repository not found' });
                if (m === 'GET' && seg[6] === 'suggestions') {
                    try { return send(res, 200, { suggestions: await detectSuggestions(await releaseGithub(tid, repo.id), repo.defaultBranch) }); }
                    catch (e: any) { return send(res, 200, { suggestions: [], error: String(e?.message || e).slice(0, 400) }); }
                }
                if (m === 'GET' && !seg[6]) return send(res, 200, { config: (await store.docGet<DeployConfig>(tid, DEPLOY_DOC, repo.id)) || { target: 'none', environments: ['production'], smoke: [], windowMinutes: 15, measureDays: 7, approverGroups: [] }, groups: (await groupsOf(tid)).map((g) => ({ id: g.id, name: g.name })) });
                if (m === 'PUT' && !seg[6]) {
                    if (adminOnly()) return;
                    let cfg: DeployConfig;
                    try { cfg = await cleanDeployConfig(await readJson(req), (await groupsOf(tid)).map((g) => g.id)); }
                    catch (e: any) { throw new BadRequest(String(e?.message || e)); }
                    cfg = { ...cfg, updatedBy: auth.user.email, updatedAt: new Date().toISOString() };
                    await store.docPut(tid, DEPLOY_DOC, repo.id, cfg);
                    // Release approvers are this repository's deciders of the deploy-to-production and rollback gates.
                    await mergeSetting<Record<string, GateGroups>>(tid, 'gate_groups_repo', (cur) => {
                        const all = { ...cur }, mine: GateGroups = { ...(all[repo.id] || {}) };
                        for (const k of RELEASE_GATES) { if (cfg.approverGroups.length) mine[k] = cfg.approverGroups; else delete mine[k]; }
                        if (Object.keys(mine).length) all[repo.id] = mine; else delete all[repo.id];
                        return all;
                    });
                    await audit(tid, auth.user, 'deploy_config.updated', repo.id, { name: repo.fullName, text: `${cfg.target}${cfg.workflow ? ` (${cfg.workflow.file})` : ''} → ${cfg.environments.join(', ')}` });
                    return send(res, 200, { config: cfg });
                }
            }
            if (sub === 'repos' && seg[4] && (seg[5] === 'context' || seg[5] === 'index')) {
                const repo = await ctx.getRepo(seg[4]);
                if (!repo) return send(res, 404, { error: 'repository not found' });
                if (m === 'POST' && seg[5] === 'index') {
                    if (adminOnly()) return;
                    void indexRepo(deps, ctx, repo.id).then((r) => { if (!r.ok) console.error(`[context] index of ${repo.fullName} failed:`, r.error); });
                    return send(res, 202, { ok: true });
                }
                if (m === 'GET' && seg[5] === 'context') {
                    const sp = await store.docGet<any>(tid, CONTEXT_DOC, repo.id);
                    const st = await store.docGet<{ state: string; at: string; error?: string }>(tid, CONTEXT_STATUS_DOC, repo.id);
                    // "indexing" that started long ago is a process that died: do not show a spinner forever.
                    const indexing = st?.state === 'indexing' && Date.now() - Date.parse(st.at) < 15 * 60_000;
                    if (!sp) return send(res, 200, { repo: repo.fullName, indexed: false, indexing, lastError: st?.state === 'failed' ? (st.error || 'the last attempt failed') : null });
                    const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
                    const langs: Record<string, number> = {};
                    for (const [k, v] of Object.entries(sp.stats?.languages && typeof sp.stats.languages === 'object' ? sp.stats.languages : {}).slice(0, 40)) if (Number.isFinite(Number(v))) langs[str(k, 30)] = Number(v);
                    const cmds: Record<string, string> = {};
                    for (const k of ['install', 'test', 'build', 'run']) if (typeof sp.commands?.[k] === 'string') cmds[k] = str(sp.commands[k], 120);
                    return send(res, 200, { repo: repo.fullName, indexed: true, indexing, lastError: st?.state === 'failed' ? (st.error || 'the last rebuild failed') : null,
                        builtAt: str(sp.builtAt, 40), commit: str(sp.commit, 12), files: Number(sp.stats?.indexed) || 0, tracked: Number(sp.stats?.files) || 0, languages: langs, commands: cmds,
                        docs: arr(sp.docs).slice(0, 30).map((d: any) => ({ path: str(d?.path, 300), title: str(d?.title, 160) })),
                        features: arr(sp.features).slice(0, 20).map((f: any) => ({ title: str(f?.title, 160), at: str(f?.at, 40), paths: arr(f?.paths).slice(0, 6).map((x) => str(x, 300)) })),
                        map: String(typeof sp.map === 'string' ? sp.map : '').slice(0, 9000), lastRefresh: { reused: Number(sp.stats?.reused) || 0, read: Number(sp.stats?.read) || 0 } });
                }
            }

            if (m === 'POST' && sub === 'security-notice' && seg[4] === 'dismiss') {
                if (adminOnly()) return;
                const n = await store.docGet<Record<string, unknown>>(tid, SETTINGS_DOC, 'security_notice');
                if (n) await store.docPut(tid, SETTINGS_DOC, 'security_notice', { ...n, dismissedAt: new Date().toISOString(), dismissedBy: auth.user.email });
                return send(res, 200, { ok: true });
            }

            // Who is this workspace, and who is this person — asked once at setup.
            if (sub === 'profile') {
                const cur = (await store.docGet<Profile>(tid, SETTINGS_DOC, 'profile')) || {};
                const mine = cur.names?.[auth.user.id], guess = splitName(auth.user.name);
                if (m === 'GET') { const { names: _n, ...pub } = cur; void _n; return send(res, 200, { profile: pub, me: { firstName: mine?.first ?? guess.firstName, lastName: mine?.last ?? guess.lastName, title: (cur.titles || {})[auth.user.id] || '',
                    nameFrom: mine?.confirmed ? null : (mine?.from || null), nameConfirmed: !!mine?.confirmed } }); }
                if (m === 'POST') {
                    if (auth.user.id.startsWith('key:')) return send(res, 403, { error: 'sign in as yourself to edit a profile' });
                    const b = await readJson(req);
                    const first = str(b.firstName, 40), last = str(b.lastName, 40), title = str(b.title, 60);
                    if (b.firstName !== undefined && first.length < 1) throw new BadRequest('enter your first name');
                    const lastNow = b.lastName !== undefined ? last : (mine?.last ?? guess.lastName);
                    if (b.firstName !== undefined) { for (const u of await syncIdentity(store, auth.user.email, { name: `${first} ${lastNow}`.trim() })) userCache.delete(u.id); }   // the person's name, in every workspace
                    const next = await mergeSetting<Profile>(tid, 'profile', (cur) => { const next: Profile = { ...cur, ...(b.firstName !== undefined ? { names: { ...(cur.names || {}), [auth.user.id]: { first, last: lastNow, confirmed: true } } } : {}), titles: { ...(cur.titles || {}), ...(b.title !== undefined ? { [auth.user.id]: title } : {}) } };
                    if (canAdmin) {   // the organisation's own details are the admins' to set
                        if (b.accountType === 'organisation' || b.accountType === 'individual') next.accountType = b.accountType;
                        if (b.company !== undefined) next.company = str(b.company, 100);
                        if (b.teamSize !== undefined) next.teamSize = ['1', '2-5', '6-20', '21-100', '100+'].includes(str(b.teamSize, 10)) ? str(b.teamSize, 10) : undefined;
                        if (b.useCase !== undefined) next.useCase = str(b.useCase, 300);
                    }
                    return next; });
                    { const { names: _n, ...pub } = next; void _n; return send(res, 200, { ok: true, profile: pub }); }
                }
            }

            // Schedules: run a request on a cadence ---------------------------------------------------------
            if (sub === 'schedules') {
                const mine = async () => (await store.docList<Schedule>(PLATFORM, SCHEDULES_DOC, { limit: 1000 })).filter((x) => x.data.tenantId === tid && !x.data.deletedAt);
                if (m === 'GET') return send(res, 200, { schedules: (await mine()).map((x) => x.data) });
                if (adminOnly()) return;
                if (m === 'POST' && !seg[4]) {
                    const b = await readJson(req);
                    const intent = str(b.intent, 8000), everyHours = Number(b.everyHours);
                    if (intent.length < 10) throw new BadRequest('describe what should run');
                    if (![1, 6, 24, 168].includes(everyHours)) throw new BadRequest('choose how often: hourly, every 6 hours, daily or weekly');
                    const asked = await ctx.getRepo(str(b.repoId, 100));
                    if (asked && await ctx.isRepoRemoved(asked.id)) throw new BadRequest(`${asked.fullName} was removed from this workspace`);
                    const repo = asked || (await ctx.listRepos())[0];
                    if (!repo) throw new BadRequest('connect a repository first');
                    if ((await mine()).length >= 20) throw new BadRequest('a workspace can have up to 20 schedules');
                    const at = new Date(), id = `sch_${at.getTime().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
                    const sc: Schedule = { id, tenantId: tid, repoId: repo.id, repo: repo.fullName, intent, everyHours, enabled: true, createdBy: auth.user.email, createdAt: at.toISOString(), nextAt: new Date(at.getTime() + everyHours * 3600e3).toISOString() };
                    await store.docPut(PLATFORM, SCHEDULES_DOC, `${tid}_${id}`, sc);
                    await audit(tid, auth.user, 'schedule.created', id, { text: intent.slice(0, 200) });
                    return send(res, 201, { schedule: sc });
                }
                const cur = seg[4] ? await store.docGet<Schedule>(PLATFORM, SCHEDULES_DOC, `${tid}_${seg[4]}`) : null;
                if (!cur || cur.deletedAt) return send(res, 404, { error: 'schedule not found' });
                if (m === 'DELETE') { await store.docDelete(PLATFORM, SCHEDULES_DOC, `${tid}_${cur.id}`); await audit(tid, auth.user, 'schedule.removed', cur.id, { text: cur.intent.slice(0, 200) }); return send(res, 200, { ok: true }); }
                if (m === 'POST' && seg[5] === 'run') { const wi = await fireSchedule(cur, `${tid}_${cur.id}`, Date.now(), false); return send(res, 202, { workItemId: wi?.id || null }); }
                if (m === 'POST') { const enabled = (await readJson(req)).enabled !== false; const next = { ...cur, enabled, nextAt: enabled ? new Date(Date.now() + cur.everyHours * 3600e3).toISOString() : cur.nextAt }; await store.docPut(PLATFORM, SCHEDULES_DOC, `${tid}_${cur.id}`, next); return send(res, 200, { schedule: next }); }
            }

            // Integrations: where the team is told, and where work can start --------------------------------
            // Retrieval by meaning: the platform's provider, the workspace's own, or none.
            if (sub === 'embeddings') {
                const cur = await embeddingMode(tid), platform = embedConfig();
                const view = async () => { const c = await embeddingMode(tid); const vec = await store.docList<{ vecs?: Record<string, unknown> }>(tid, CONTEXT_VEC_DOC, { limit: 1000 });
                    return { mode: c.mode, chosen: c.chosen, ownModelKey: c.ownModelKey, baseUrl: c.s.baseUrl || '', model: c.s.model || '', keySet: (await ctx.listSecrets()).some((x) => x.name === EMB_KEY),
                        platform: platform ? { available: true, model: platform.model, host: new URL(platform.url).host } : { available: false }, active: !!(await embeddingsFor(tid)), filesEmbedded: vec.reduce((n, d) => n + Object.keys(d.data?.vecs || {}).length, 0) }; };
                if (m === 'GET') return send(res, 200, await view());
                if (m === 'POST') {
                    if (adminOnly()) return;
                    const b = await readJson(req); const mode = str(b.mode, 10);
                    if (!['platform', 'own', 'off'].includes(mode)) throw new BadRequest('mode: platform, own or off');
                    const next: EmbSetting = { mode: mode as EmbSetting['mode'], baseUrl: cur.s.baseUrl, model: cur.s.model };
                    if (mode === 'platform' && !platform) throw new BadRequest('this deployment has no embeddings provider of its own — use your own endpoint, or switch it off');
                    if (mode === 'own') {
                        const baseUrl = str(b.baseUrl ?? cur.s.baseUrl, 300).trim().replace(/\/+$/, '').replace(/\/embeddings$/, ''), model = str(b.model ?? cur.s.model, 100).trim();
                        const typed = typeof b.apiKey === 'string' ? b.apiKey.trim() : '';
                        if (!model || !/^[A-Za-z0-9._:\/-]{1,100}$/.test(model)) throw new BadRequest('enter the embeddings model name, e.g. codestral-embed');
                        if (typed && (typed.length < 8 || typed.length > 400 || /\s/.test(typed))) throw new BadRequest('that does not look like an API key');
                        let parsed: URL; try { parsed = new URL(baseUrl); } catch { throw new BadRequest('that is not a valid URL'); }
                        if (/[?#]/.test(baseUrl)) throw new BadRequest('the base URL must not contain "?" or "#" — give the address that ends just before /embeddings');
                        // A saved key was typed for one host. It is never sent to a different one: type it again.
                        let savedHost = ''; try { savedHost = cur.s.baseUrl ? new URL(cur.s.baseUrl).host : ''; } catch { /* none */ }
                        if (!typed && savedHost && savedHost !== parsed.host) throw new BadRequest('enter the API key again — a saved key is only ever sent to the host it was saved for');
                        const key = typed || (await secrets.get(ctx, EMB_KEY).catch(() => null));
                        if (!key) throw new BadRequest('enter the API key for your embeddings endpoint');
                        await assertPublicUrl(baseUrl).catch((e: any) => { throw new BadRequest(String(e?.message || e).replace('the metric URL', 'the endpoint')); });
                        // Prove it works before anything is saved — and before any of this workspace's file names are sent in bulk.
                        try { await probeEmbeddings({ url: baseUrl, key, model }); } catch (e: any) { throw new BadRequest(`that endpoint did not return embeddings (${String(e?.message || e).slice(0, 120)}). Check the base URL (it should end before /embeddings), the model name and the key.`); }
                        if (typed) await storeSecret(ctx, secrets, EMB_KEY, typed);
                        next.baseUrl = baseUrl; next.model = model;
                    }
                    await store.docPut(tid, SETTINGS_DOC, 'embeddings', next);
                    await audit(tid, auth.user, 'embeddings.updated', mode, { name: mode === 'own' ? `${new URL(next.baseUrl!).host} · ${next.model}` : mode });
                    await reembed(tid);
                    return send(res, 200, await view());
                }
            }

            if (sub === 'integrations') {
                const names = (await ctx.listSecrets()).map((x) => x.name);
                if (m === 'GET') {
                    const saved = names.includes('NOTIFY_WEBHOOK_URL') ? await secrets.get(ctx, 'NOTIFY_WEBHOOK_URL') : null;
                    const url = saved && notifyUrlOk(saved) ? saved : null;
                    const on = async (n: string) => names.includes(n) && (await secrets.get(ctx, n).catch(() => null)) !== 'disconnected';
                    const health = await store.docGet<{ at: string; why: string }>(tid, SETTINGS_DOC, 'notify_error').catch(() => null);
                    return send(res, 200, { notify: url ? { host: new URL(url).host, kind: /slack\.com$/.test(new URL(url).host) ? 'slack' : 'teams', lastError: health || null } : null,
                        slack: { signingSecretSet: await on('SLACK_SIGNING_SECRET'), botTokenSet: await on('SLACK_BOT_TOKEN'), commandUrl: `${publicBase(req)}/integrations/slack/${tid}/command`,
                            interactUrl: `${publicBase(req)}/integrations/slack/${tid}/interact`, eventsUrl: `${publicBase(req)}/integrations/slack/${tid}/events`, manifest: slackManifest(publicBase(req), tid) },
                        teams: { secretSet: await on('TEAMS_WEBHOOK_SECRET'), webhookUrl: `${publicBase(req)}/integrations/teams/${tid}/webhook` },
                        linear: { secretSet: names.includes('LINEAR_WEBHOOK_SECRET'), webhookUrl: `${publicBase(req)}/integrations/linear/${tid}/webhook` },
                        jira: { tokenSet: names.includes('JIRA_WEBHOOK_TOKEN') },
                        mcp: { url: `${publicBase(req)}/mcp` }, signals: { url: `${publicBase(req)}/v1/signals` }, metrics: { url: `${publicBase(req)}/v1/metrics` } });
                }
                if (adminOnly()) return;
                if (m === 'POST') {
                    const b = await readJson(req);
                    if (typeof b.notifyUrl === 'string') {
                        const v = b.notifyUrl.trim();
                        if (v && !notifyUrlOk(v)) throw new BadRequest('paste a Slack incoming-webhook URL (https://hooks.slack.com/…) or a Microsoft Teams workflow webhook URL');
                        await storeSecret(ctx, secrets, 'NOTIFY_WEBHOOK_URL', v || 'disabled');
                        await store.docDelete(tid, SETTINGS_DOC, 'notify_error').catch(() => undefined);   // a new (or no) channel: the old failure no longer applies
                        await audit(tid, auth.user, 'integration.updated', 'notifications', { name: v ? new URL(v).host : 'off' });
                    }
                    if (typeof b.slackSigningSecret === 'string') {
                        const v = b.slackSigningSecret.trim();
                        if (!v) { await storeSecret(ctx, secrets, 'SLACK_SIGNING_SECRET', 'disconnected'); await audit(tid, auth.user, 'integration.updated', 'slack', { name: 'slash command off' }); return send(res, 200, { ok: true }); }
                        if (!/^[a-z0-9]{16,64}$/i.test(v)) throw new BadRequest('that does not look like a Slack signing secret (Basic Information → App Credentials)');
                        await storeSecret(ctx, secrets, 'SLACK_SIGNING_SECRET', v);
                        await audit(tid, auth.user, 'integration.updated', 'slack', { name: 'slash command' });
                    }
                    if (typeof b.slackBotToken === 'string') {
                        const v = b.slackBotToken.trim();
                        if (!v) { await storeSecret(ctx, secrets, 'SLACK_BOT_TOKEN', 'disconnected'); await audit(tid, auth.user, 'integration.updated', 'slack', { name: 'bot token removed' }); return send(res, 200, { ok: true }); }
                        if (!/^xoxb-[A-Za-z0-9-]{20,200}$/.test(v)) throw new BadRequest('paste the Bot User OAuth Token (starts with xoxb-) from OAuth & Permissions');
                        await storeSecret(ctx, secrets, 'SLACK_BOT_TOKEN', v); await audit(tid, auth.user, 'integration.updated', 'slack', { name: 'bot token' });
                    }
                    if (typeof b.teamsSecret === 'string') {
                        const v = b.teamsSecret.trim();
                        if (!v) { await storeSecret(ctx, secrets, 'TEAMS_WEBHOOK_SECRET', 'disconnected'); await audit(tid, auth.user, 'integration.updated', 'teams', { name: 'outgoing webhook off' }); return send(res, 200, { ok: true }); }
                        if (!/^[A-Za-z0-9+/]{20,}={0,2}$/.test(v)) throw new BadRequest('paste the security token Teams showed when you created the outgoing webhook');
                        await storeSecret(ctx, secrets, 'TEAMS_WEBHOOK_SECRET', v); await audit(tid, auth.user, 'integration.updated', 'teams', { name: 'outgoing webhook' });
                    }
                    if (typeof b.linearSecret === 'string') {
                        const v = b.linearSecret.trim();
                        if (v.length < 16 || v.length > 200) throw new BadRequest('paste the signing secret Linear shows for the webhook');
                        await storeSecret(ctx, secrets, 'LINEAR_WEBHOOK_SECRET', v); await audit(tid, auth.user, 'integration.updated', 'linear', { name: 'webhook' });
                    }
                    if (typeof b.jiraSecret === 'string') {   // the secret typed into the Jira webhook's own "Secret" field: deliveries are then signed
                        const v = b.jiraSecret.trim();
                        if (v.length < 16 || v.length > 200) throw new BadRequest('the Jira webhook secret should be 16 to 200 characters');
                        await storeSecret(ctx, secrets, 'JIRA_WEBHOOK_TOKEN', v); await audit(tid, auth.user, 'integration.updated', 'jira', { name: 'webhook secret' });
                        return send(res, 200, { ok: true, jiraSignedUrl: `${publicBase(req)}/integrations/jira/${tid}/webhook` });
                    }
                    if (b.jira === 'rotate') {   // a generated secret, shown once: put it in Jira's "Secret" field (signed deliveries), or use the URL that carries it
                        const token = crypto.randomBytes(24).toString('base64url');
                        await storeSecret(ctx, secrets, 'JIRA_WEBHOOK_TOKEN', token); await audit(tid, auth.user, 'integration.updated', 'jira', { name: 'webhook URL' });
                        return send(res, 200, { ok: true, jiraWebhookUrl: `${publicBase(req)}/integrations/jira/${tid}/webhook?token=${token}`, jiraSignedUrl: `${publicBase(req)}/integrations/jira/${tid}/webhook`, jiraSecret: token });
                    }
                    if (b.test === true) { const r = await postNotice(tid, `✅ Sliploop is connected to this channel for *${(await store.getTenant(tid))?.name || 'your workspace'}*.`, publicBase(req) + '/app'); if (r.ok) await store.docDelete(tid, SETTINGS_DOC, 'notify_error').catch(() => undefined); if (!r.ok) throw new BadRequest(`the webhook did not accept the message (${r.why})`); }
                    return send(res, 200, { ok: true });
                }
            }

            // Confirm a chat identity link (the code came from `link` in Slack or Teams).
            if (sub === 'chat-link' && seg[4]) {
                const code = seg[4], key = /^[A-Za-z0-9_-]{16,40}$/.test(code) ? sha256(code) : '';
                const l = key ? await store.docGet<{ tenantId: string; platform: string; extId: string; extName: string; extTeam?: string; expiresAt: string; usedAt?: string }>(PLATFORM, CHATLINKS_DOC, key) : null;
                if (!l || l.usedAt || l.tenantId !== tid || Date.parse(l.expiresAt) < Date.now()) return send(res, 404, { error: 'this link has expired or was already used — send `link` again in chat' });
                if (m === 'GET') return send(res, 200, { platform: l.platform, name: l.extName, id: l.extId, team: l.extTeam || '' });
                if (m === 'POST') {
                    if (auth.user.id.startsWith('key:')) return send(res, 403, { error: 'sign in as yourself to link a chat identity' });
                    await store.docDelete(PLATFORM, CHATLINKS_DOC, key);
                    await store.docPut(tid, CHATUSERS_DOC, `${l.platform}:${l.extId}`, { userId: auth.user.id, name: l.extName, at: new Date().toISOString() });
                    await audit(tid, auth.user, 'chat.linked', `${l.platform}:${l.extId}`, { name: `${l.platform} · ${l.extName}` });
                    return send(res, 200, { ok: true, platform: l.platform, name: l.extName });
                }
            }

            // Metric sources: read a number straight from your monitoring on a schedule (e.g. a Prometheus query).
            if (sub === 'metric-sources') {
                const list = async () => (await store.docList<MetricSource>(PLATFORM, SOURCES_DOC, { limit: 1000 })).filter((x) => x.data.tenantId === tid && !x.data.deletedAt);
                if (m === 'GET') return send(res, 200, { sources: (await list()).map(({ data: d }) => ({ id: d.id, name: d.name, label: d.label, host: new URL(d.url).host, path: d.path, unit: d.unit, target: d.target ?? null, goodWhen: d.goodWhen, hasAuth: !!d.authSecret, lastAt: d.lastAt || null, lastValue: d.lastValue ?? null, lastError: d.lastError || null })) });
                if (adminOnly()) return;
                if (m === 'POST' && !seg[4]) {
                    const b = await readJson(req);
                    const name = str(b.name, 60).toLowerCase(), url = str(b.url, 2000), pathStr = str(b.path, 200);
                    if (!/^[a-z0-9][a-z0-9_.\-]{1,59}$/.test(name)) throw new BadRequest('metric name: 2–60 characters — letters, digits, dot, dash or underscore');
                    if (!/^[A-Za-z0-9_.\-\[\]]{1,200}$/.test(pathStr)) throw new BadRequest('path: where the number is in the JSON, e.g. data.result.0.value.1');
                    await assertPublicUrl(url);
                    if ((await list()).length >= 20) throw new BadRequest('a workspace can have up to 20 metric sources');
                    const id = `src_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
                    const bearer = typeof b.bearerToken === 'string' ? b.bearerToken.trim() : '';
                    if (bearer) await storeSecret(ctx, secrets, `METRIC_${id.toUpperCase()}`, bearer);
                    const src: MetricSource = { id, tenantId: tid, name, label: str(b.label, 80) || name, url, path: pathStr, unit: str(b.unit, 12), target: Number.isFinite(Number(b.target)) && b.target !== '' && b.target != null ? Number(b.target) : undefined, goodWhen: b.goodWhen === 'below' ? 'below' : 'above', authSecret: bearer ? `METRIC_${id.toUpperCase()}` : undefined, createdAt: new Date().toISOString() };
                    const first = await pollSource(src, `${tid}_${id}`);   // read it once now, so a wrong URL or path is caught at save time
                    if (first.lastError) throw new BadRequest(`could not read that metric: ${first.lastError}`);
                    await audit(tid, auth.user, 'integration.updated', 'metric-source', { name });
                    return send(res, 201, { ok: true, value: first.lastValue });
                }
                if (m === 'DELETE' && seg[4]) {
                    const cur = await store.docGet<MetricSource>(PLATFORM, SOURCES_DOC, `${tid}_${seg[4]}`);
                    if (!cur) return send(res, 404, { error: 'metric source not found' });
                    await store.docDelete(PLATFORM, SOURCES_DOC, `${tid}_${seg[4]}`);
                    return send(res, 200, { ok: true });
                }
            }

            // Plans ------------------------------------------------------------------------------------------
            if (m === 'GET' && sub === 'billing' && seg[4] === 'plans') {
                const cur = await planOf(tid), price = TEAM_PRICE_INR(), platformKey = !!process.env.AIDLC_OPENAI_COMPAT_API_KEY, ownKey = (await ctx.listSecrets()).some((x) => x.name === 'MODEL_API_KEY');
                const inr = (n: number) => `₹${n.toLocaleString('en-IN')}`;
                return send(res, 200, { current: cur.plan, until: cur.until, model: ownKey ? 'own' : platformKey ? 'managed' : 'none', plans: [
                    { id: 'free', label: 'Free', price: '₹0', points: [`The full gated pipeline, up to ${FREE_RUNS_PER_DAY()} new work items a day`, 'Up to 3 steps at once', 'Starter credits (₹700, about 2 million tokens) on our model, or your own model key'], action: null },
                    { id: 'team', label: 'Team', price: price ? `${inr(price)} / 30 days` : 'Contact us', points: [...(price ? [`Or ${inr(TEAM_YEAR_INR())} for 12 months — 2 months free`] : []), 'Per workspace, not per seat — add every approver you need', 'No daily cap on work items', 'Up to 6 steps at once', 'Paid once per period — never renews by itself'], action: cur.plan === 'team' ? (price && rzp ? 'extend' : null) : (price && rzp ? 'buy' : 'contact'), periods: price ? [{ id: 'month', label: '30 days', inr: price }, { id: 'year', label: '12 months', inr: TEAM_YEAR_INR() }] : [] },
                    { id: 'credits', label: 'Credits', price: `${inr(INR_PER_MILLION_TOKENS)} per million tokens`, points: ['For runs on our model — no model key of your own needed', 'Cached input at a tenth, off-peak hours at half', 'Top up ₹500, ₹2,000 or ₹10,000; a run never starts on an empty wallet'], action: platformKey ? (ownKey ? 'remove-key' : null) : 'contact' },
                ], contact: 'Self-hosted, single sign-on (SSO), a support agreement or invoicing — talk to us.' });
            }
            if (m === 'POST' && sub === 'billing' && seg[4] === 'subscribe') {
                if (adminOnly()) return;
                const year = (await readJson(req).catch(() => ({} as any)))?.period === 'year';
                const price = year ? TEAM_YEAR_INR() : TEAM_PRICE_INR(), days = year ? 365 : 30;   // the amount and period are decided here, never by the client
                if (!rzp || !price) throw new BadRequest('the Team plan cannot be bought online on this deployment — contact us');
                const order = await rzp.createCreditOrder({ amountPaise: price * 100, receipt: `plan_${tid}`.slice(0, 40), notes: { tenantId: tid, plan: 'team', days: String(days) } });
                await store.docPut(tid, ORDERS_DOC, String(order.id), { orderId: order.id, amountPaise: price * 100, credits: 0, plan: 'team', days, by: auth.user.email, at: new Date().toISOString() });
                await store.docPut(PLATFORM, PAY_PENDING_DOC, String(order.id), { tid, at: new Date().toISOString() });
                return send(res, 201, { order, keyId: process.env.RAZORPAY_KEY_ID });
            }

            // Analytics & observability: what shipped, what it cost, what the numbers say, what to do next ---
            if (sub === 'analytics') {
                if (m === 'GET' && !seg[4]) return send(res, 200, await analyticsOf(tid));
                if (m === 'POST' && seg[4] === 'proposals' && seg[5]) {
                    const b = await readJson(req), id = decodeSeg(seg[5]);
                    const prop = (await analyticsOf(tid)).proposals.find((x) => x.id === id);
                    if (!prop) return send(res, 404, { error: 'that proposal is no longer open' });
                    if (b.action === 'dismiss') {
                        await store.docPut(tid, PROPOSALS_DOC, sha256(id).slice(0, 32), { id, state: 'dismissed', basis: prop.basis, by: auth.user.email, at: new Date().toISOString() });
                        await audit(tid, auth.user, 'proposal.dismissed', id, { text: prop.title });
                        return send(res, 200, { ok: true });
                    }
                    if (b.action !== 'approve') throw new BadRequest('action must be "approve" or "dismiss"');
                    publicBase(req);
                    const r = await startRun(tid, auth.user, { intent: prop.request, title: prop.title, source: 'analytics', signal: { kind: 'proposal', title: prop.title, detail: prop.evidence, source: 'analytics' } });
                    await store.docPut(tid, PROPOSALS_DOC, sha256(id).slice(0, 32), { id, state: 'accepted', basis: prop.basis, workItemId: r.id, by: auth.user.email, at: new Date().toISOString() });
                    return send(res, 201, { workItemId: r.id });
                }
                if (m === 'DELETE' && seg[4] === 'metrics' && seg[5]) { if (adminOnly()) return; const name = decodeSeg(seg[5]); if (!/^[a-z0-9][a-z0-9_.\-]{1,59}$/.test(name)) return send(res, 404, { error: 'no such metric' }); await store.docPut(tid, METRICS_DOC, name, { name, points: [], removed: true }); return send(res, 200, { ok: true }); }
            }

            // New product: create the repository, then run the same gated pipeline on it ---------------------
            if (m === 'POST' && sub === 'products') {
                if (adminOnly()) return;
                const b = await readJson(req);
                const name = str(b.name, 100), intent = str(b.intent, 8000), stack = str(b.stack, 60), cloud = str(b.cloud, 40);
                if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,98}$/.test(name)) throw new BadRequest('repository name: letters, digits, dot, dash or underscore');
                if (intent.length < 20) throw new BadRequest('describe the product in a sentence or two');
                if (!stack) throw new BadRequest('choose a stack');
                const insts = await ctx.listInstallations();
                const inst = insts.find((i) => i.id === str(b.installationId, 100)) || insts[0];
                if (!inst) throw new BadRequest('connect GitHub first');
                if (inst.kind === 'app') {
                    // The app creates the repository, so GitHub will not check the person. We do: whoever connected
                    // GitHub for this workspace must be allowed, by that account's own rules, to create one of this kind.
                    const acc = await store.docGet<{ canCreate?: { private?: boolean; public?: boolean } }>(tid, GH_ACCESS_DOC, String(inst.installationId));
                    const wantPublic = b.visibility === 'public';
                    if (!acc?.canCreate) throw new BadRequest('Reconnect GitHub in Settings → Repositories first, so we can confirm you are allowed to create repositories in that account. Or create the empty repository yourself and connect it.');
                    if (!(wantPublic ? acc.canCreate.public : acc.canCreate.private)) throw new BadRequest(`The GitHub account that connected this workspace is not allowed to create ${wantPublic ? 'public' : 'private'} repositories in ${inst.accountLogin} (its owners can, or members where the organisation permits it). Ask an owner to connect GitHub here, or create the empty repository yourself and connect it.`);
                }
                const pkg = PACKAGES[str(b.lifecyclePackage, 40)] && !PACKAGES[str(b.lifecyclePackage, 40)].entry ? str(b.lifecyclePackage, 40) : (await governanceOf(tid)).lifecyclePackage;
                // Everything that could stop the first run is checked BEFORE a repository is created on GitHub.
                if ((await ctx.listRepos()).some((r) => r.fullName.toLowerCase() === `${inst.accountLogin}/${name}`.toLowerCase())) throw new BadRequest(`${inst.accountLogin}/${name} is already connected to this workspace — start work on it from New work, or choose another name`);
                if ((await planOf(tid)).plan === 'free') { const since = new Date(Date.now() - 86400e3).toISOString(); if ((await ctx.listWorkItems({ limit: 200 })).items.filter((w) => w.createdAt > since).length >= FREE_RUNS_PER_DAY()) throw new BadRequest(`the free plan starts up to ${FREE_RUNS_PER_DAY()} work items a day — this workspace has reached that, so no repository was created. Upgrade in Settings → Billing, or try again tomorrow`); }
                const created = await createGithubRepo(ctx, inst, { name, description: intent.split('\n')[0].slice(0, 300), isPrivate: b.visibility !== 'public' });
                const repo = await whitelistRepo(ctx, { installationId: inst.id, fullName: created.fullName, defaultBranch: created.defaultBranch });   // (its first run builds the index: the repository is empty now)
                publicBase(req);
                let r: { id: string };
                try {
                r = await startRun(tid, auth.user, { repoId: repo.id, source: 'product', title: `New product: ${name}`.slice(0, 120), workflow: PACKAGES[pkg]?.workflow, product: { name, stack, cloud, repo: created.fullName, url: created.url, lifecyclePackage: pkg },
                    intent: [`This is a NEW product in an empty repository (${created.fullName}). Build its first working version.`, '', `What it is: ${intent}`, `Stack: ${stack}`, cloud ? `Deploys to: ${cloud}` : '', '',
                        'Start from nothing: project layout, dependency manifest, a README that says how to run and test it, a CI workflow that runs the tests, and the first vertical slice of the product with tests.',
                        cloud ? `Infrastructure for ${cloud} is delivered AS CODE in the repository (an infra/ directory) with a written plan — never applied by you. A human applies it.` : ''].filter((x) => x !== '').join('\n') });
                } catch (e: any) { throw new BadRequest(`${created.fullName} was created on GitHub and connected, but its first run could not start: ${String(e?.message || e).slice(0, 200)}. Start it from New work.`); }
                await audit(tid, auth.user, 'product.created', r.id, { name: created.fullName, source: stack });
                return send(res, 201, { workItemId: r.id, repo: created.fullName, repoUrl: created.url });
            }

            // Workspace ---------------------------------------------------------------------------------
            if (m === 'POST' && sub === 'workspace') {
                if (adminOnly()) return;
                const name = str((await readJson(req)).name, 80);
                if (name.length < 2) throw new BadRequest('workspace name is required');
                return send(res, 200, { tenant: await store.updateTenant(tid, { name }) });
            }
            // Approver groups: named sets of people, assigned to gates in governance.
            // ── products: named sets of repositories (Settings → Repositories) ───────────────────────────────
            if (sub === 'product-catalog') {
                const list = await productsOf(tid), repos = await ctx.listRepos();
                const view = (p: Product) => ({ ...p, repos: p.repoIds.map((id) => repos.find((r) => r.id === id)?.fullName).filter(Boolean) });
                if (m === 'GET') return send(res, 200, { products: list.map(view) });
                if (adminOnly()) return;
                const b = m === 'DELETE' ? {} : await readJson(req);
                const clean = async () => {
                    const name = str(b.name, 60); if (name.length < 2) throw new BadRequest('give the product a name');
                    const ids: string[] = (Array.isArray(b.repoIds) ? b.repoIds : []).map((x: unknown) => str(x, 100));
                    const known = new Set(repos.map((r) => r.id)); const repoIds: string[] = [...new Set(ids)].filter((x) => known.has(x));
                    if (!repoIds.length) throw new BadRequest('choose at least one repository for the product');
                    return { name, description: str(b.description, 300) || undefined, repoIds };
                };
                if (m === 'POST' && !seg[4]) {
                    const c = await clean();
                    if (list.some((p) => p.name.toLowerCase() === c.name.toLowerCase())) throw new BadRequest('a product with that name already exists');
                    const p: Product = { id: `prod_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`, ...c, createdBy: auth.user.email, createdAt: new Date().toISOString() };
                    await mergeSetting<{ products?: Product[] }>(tid, 'products', (cur) => ({ products: [...(cur.products || []), p] }));
                    await audit(tid, auth.user, 'product.defined', p.id, { name: p.name });
                    return send(res, 201, { product: view(p) });
                }
                const p = list.find((x) => x.id === seg[4]); if (!p) return send(res, 404, { error: 'product not found' });
                if (m === 'POST') {
                    const c = await clean();
                    if (list.some((x) => x.id !== p.id && x.name.toLowerCase() === c.name.toLowerCase())) throw new BadRequest('a product with that name already exists');
                    const next = { ...p, ...c, updatedBy: auth.user.email, updatedAt: new Date().toISOString() };
                    await mergeSetting<{ products?: Product[] }>(tid, 'products', (cur) => ({ products: (cur.products || []).map((x) => (x.id === p.id ? next : x)) }));
                    await audit(tid, auth.user, 'product.updated', p.id, { name: next.name });
                    return send(res, 200, { product: view(next) });
                }
                if (m === 'DELETE') {
                    await mergeSetting<{ products?: Product[] }>(tid, 'products', (cur) => ({ products: (cur.products || []).filter((x) => x.id !== p.id) }));
                    const binned = await binScoped(tid, 'product', p.id, auth.user.email);
                    await audit(tid, auth.user, 'product.removed', p.id, { name: p.name, memories: binned.memories, files: binned.files });
                    return send(res, 200, { ok: true, ...binned });
                }
            }
            if (sub === 'groups') {
                const groups = await groupsOf(tid);
                if (m === 'GET') return send(res, 200, { groups });
                if (gatesOnly()) return;
                const edit = (fn: (now: Group[]) => Group[]) => mergeSetting<{ groups?: Group[] }>(tid, 'groups', (cur) => ({ groups: fn((cur.groups || []).filter((g) => g && typeof g.id === 'string' && Array.isArray(g.members))) }));
                if (m === 'DELETE' && seg[4]) {
                    const g = groups.find((x) => x.id === seg[4]); if (!g) return send(res, 404, { error: 'group not found' });
                    await edit((now) => now.filter((x) => x.id !== g.id));
                    await binScoped(tid, 'group', g.id, auth.user.email);   // its notes can reach no one now: binned (restorable for 30 days)
                    // A gate that pointed only at this group goes back to the ordinary rule — say so in the audit trail.
                    await mergeSetting<Partial<Governance>>(tid, 'governance', (cur) => { const gateGroups: Record<string, string[]> = {};
                        for (const [k, ids] of Object.entries(cur.gateGroups || {})) { const left = (ids || []).filter((x) => x !== g.id); if (left.length) gateGroups[k] = left; }
                        return { ...cur, gateGroups }; });
                    await audit(tid, auth.user, 'group.deleted', g.id, { name: g.name });
                    return send(res, 200, { ok: true });
                }
                if (m === 'POST') {
                    const b = await readJson(req); const name = str(b.name, 40).trim();
                    if (name.length < 2) throw new BadRequest('give the group a name');
                    const active = new Set((await ctx.listUsers()).filter((x) => !x.disabled).map((x) => x.id));
                    const members = [...new Set<string>((Array.isArray(b.members) ? b.members : []).map(String))].filter((x) => active.has(x)).slice(0, 200);
                    const existing = seg[4] ? groups.find((x) => x.id === seg[4]) : null;
                    if (seg[4] && !existing) return send(res, 404, { error: 'group not found' });
                    if (groups.some((x) => x.id !== existing?.id && x.name.toLowerCase() === name.toLowerCase())) throw new BadRequest('there is already a group with that name');
                    if (!existing && groups.length >= 30) throw new BadRequest('a workspace can have up to 30 groups');
                    const g: Group = { id: existing?.id || `grp_${crypto.randomBytes(6).toString('hex')}`, name, members };
                    await edit((now) => (now.some((x) => x.id === g.id) ? now.map((x) => (x.id === g.id ? g : x)) : existing ? now : [...now, g]));
                    await audit(tid, auth.user, existing ? 'group.updated' : 'group.created', g.id, { name: `${name} — ${members.length} member(s)` });
                    return send(res, existing ? 200 : 201, { group: g });
                }
            }
            if (m === 'GET' && sub === 'users') {
                return send(res, 200, { users: (await ctx.listUsers()).filter((x) => !x.disabled).map((x) => ({ id: x.id, email: x.email, name: x.name, role: x.role, authProvider: x.authProvider || 'password', createdAt: x.createdAt })) });
            }
            // Usage, computed from the durable run records (not an in-memory meter).
            if (m === 'GET' && sub === 'usage') {
                const runs = await ctx.listRuns();
                const since = Date.now() - 30 * 24 * 3600 * 1000;
                const recent = runs.filter((r) => Date.parse(r.createdAt) >= since);
                const sum = (rs: typeof runs) => rs.reduce((n, r) => n + (r.costTokens || 0), 0);
                return send(res, 200, {
                    allTime: { runs: runs.length, tokens: sum(runs) },
                    last30Days: { runs: recent.length, tokens: sum(recent), pullRequests: recent.filter((r) => /^https:/.test(r.prUrl || '')).length, failed: recent.filter((r) => r.state === 'failed').length },
                });
            }

            if (m === 'POST' && sub === 'config') {
                if (adminOnly()) return;
                const b = await readJson(req);
                const o = b.overrides && typeof b.overrides === 'object' ? b.overrides : {};
                // Tenants may tune the model + concurrency. Platform-controlled knobs (sandbox provider,
                // egress, approvers…) are not settable from here.
                const allowed: Record<string, unknown> = {};
                for (const k of ['model', 'criticModel', 'modelProvider', 'modelBaseURL']) if (typeof o[k] === 'string' && o[k].length < 200) allowed[k] = o[k];
                if (allowed.modelBaseURL && !/^https:\/\//i.test(String(allowed.modelBaseURL))) throw new BadRequest('modelBaseURL must be an https URL');
                if (o.maxConcurrentRuns != null) allowed.maxConcurrentRuns = Math.min(await concurrencyMax(tid), Math.max(1, Number(o.maxConcurrentRuns) || 1));
                if (o.tokenBudgetPerRun != null) allowed.tokenBudgetPerRun = Math.min(20_000_000, Math.max(100_000, Math.round(Number(o.tokenBudgetPerRun)) || 4_000_000));
                // A model per stage: { dev: { provider, model }, prd: {…} } — an empty model clears the override.
                if (o.stageModels && typeof o.stageModels === 'object') {
                    const sm: Record<string, { provider?: string; model: string }> = {};
                    for (const [stage, v] of Object.entries(o.stageModels as Record<string, any>)) {
                        if (!STAGE_ORDER.includes(stage) || !v || typeof v.model !== 'string' || !v.model.trim()) continue;
                        if (!/^[A-Za-z0-9._:\/-]{1,80}$/.test(v.model.trim())) throw new BadRequest(`"${v.model}" is not a valid model id`);
                        sm[stage] = { model: v.model.trim(), ...(typeof v.provider === 'string' && /^[a-z0-9-]{2,20}$/.test(v.provider) ? { provider: v.provider } : {}) };
                    }
                    allowed.stageModels = sm;
                }
                const prev = (await store.getConfigRow(tid))?.overrides || {};
                await store.setConfigRow({ tenantId: tid, overrides: { ...prev, ...allowed }, updatedAt: '' } as any);
                if (allowed.maxConcurrentRuns != null && allowed.maxConcurrentRuns !== (prev as any).maxConcurrentRuns) {
                    await audit(tid, auth.user, 'workspace.concurrency', 'workspace', { name: `${(prev as any).maxConcurrentRuns ?? 2} → ${allowed.maxConcurrentRuns} steps at once` });
                    void startQueued(tid);   // a higher limit frees a slot now: whoever is waiting in line starts
                }
                return send(res, 200, { ok: true });
            }
            // Live updates: one stream per browser tab for this workspace (notices only — what changed and its id).
            if (m === 'GET' && sub === 'live') { if (auth.user.id.startsWith('key:')) return send(res, 403, { error: 'the live stream is for people signed in to the app' }); const sv = auth.user.sessionVersion;
                live.subscribe(tid, res, async () => { let u; try { u = await store.getUser(tid, auth.user.id); } catch { return true; }   // a database hiccup is not a 'no'
                    return !!u && !u.disabled && (u.sessionVersion || 0) === (sv || 0); });   // removed / signed out → stream closes
                return; }
            if (m === 'GET' && sub === 'config') return send(res, 200, { config: (await store.getConfigRow(tid))?.overrides || null });

            // GitHub connection ------------------------------------------------------------------------
            if (m === 'GET' && sub === 'github' && !seg[4]) {
                const insts = await ctx.listInstallations();
                return send(res, 200, {
                    appConfigured: !!ghApp(),
                    installations: insts.map((i) => ({ id: i.id, accountLogin: i.accountLogin, kind: i.kind || 'token' })),
                });
            }
            if (m === 'POST' && sub === 'github' && seg[4] === 'install') {
                if (adminOnly()) return;
                const cfg = ghApp();
                if (!cfg) throw new BadRequest('the GitHub App is not configured on this deployment — connect with a token instead');
                const { state, nonce } = newState('install', { tid, uid: claims.sub });
                return send(res, 200, { url: installUrl(cfg, state) }, { 'Set-Cookie': setCookie(req, 'aidlc_gh_install', `${state}|${nonce}`, 900) });
            }
            if (m === 'GET' && sub === 'github' && seg[4] === 'repos') {
                const cfg = ghApp();
                const inst = (await ctx.listInstallations()).find((i) => i.id === u.searchParams.get('installationId') && i.kind === 'app');
                if (!cfg || !inst) throw new BadRequest('that GitHub connection was not found');
                const allowed = await writableRepos(tid, inst.installationId);
                return send(res, 200, { repos: (await listInstallationRepos(cfg, inst.installationId)).filter((r) => !allowed || allowed.has(r.fullName.toLowerCase())) });
            }
            // Token mode: the tenant supplies their own fine-grained token (stored as the GITHUB_TOKEN secret).
            if (m === 'POST' && sub === 'installations') {
                if (adminOnly()) return;
                const b = await readJson(req);
                const accountLogin = str(b.accountLogin, 100);
                if (!/^[A-Za-z0-9-]{1,39}$/.test(accountLogin)) throw new BadRequest('enter a valid GitHub account or organization name');
                // installationId is always 0 here: a real App installation can ONLY be attached through the
                // verified GitHub callback above, never by a client claiming an id.
                const sameAcct = (await ctx.listInstallations()).find((i) => (i.kind || 'token') === 'token' && i.accountLogin.toLowerCase() === accountLogin.toLowerCase());
                return send(res, 201, sameAcct || await connectInstallation(ctx, { installationId: 0, accountLogin, kind: 'token' }));   // connecting the same account again is not a second connection
            }
            if (m === 'POST' && sub === 'repos') {
                if (adminOnly()) return;
                const b = await readJson(req);
                const fullName = str(b.fullName, 200);
                if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(fullName)) throw new BadRequest('enter the repository as owner/name');
                const inst = (await ctx.listInstallations()).find((i) => i.id === b.installationId);
                if (!inst) throw new BadRequest('that GitHub connection was not found');
                let defaultBranch = str(b.defaultBranch, 200) || 'main';
                if (inst.kind === 'app') {
                    // The repo must be one the tenant actually granted this installation on GitHub.
                    const cfg = ghApp();
                    if (!cfg) throw new BadRequest('the GitHub App is not configured on this deployment');
                    const granted = (await listInstallationRepos(cfg, inst.installationId)).find((r) => r.fullName.toLowerCase() === fullName.toLowerCase());
                    if (!granted) throw new BadRequest('that repository is not included in your GitHub App installation — add it on GitHub, then retry');
                    const allowed = await writableRepos(tid, inst.installationId);
                    if (allowed && !allowed.has(granted.fullName.toLowerCase())) throw new BadRequest('the person who connected GitHub for this workspace cannot push to that repository. Someone with write access to it must reconnect GitHub (Settings → Repositories), then it can be added');
                    defaultBranch = granted.defaultBranch;
                    return send(res, 201, indexSoon(tid, await whitelistRepo(ctx, { installationId: inst.id, fullName: granted.fullName, defaultBranch })));
                }
                if (!/^[A-Za-z0-9._\/-]{1,200}$/.test(defaultBranch)) throw new BadRequest('enter a valid branch name');
                return send(res, 201, indexSoon(tid, await whitelistRepo(ctx, { installationId: inst.id, fullName, defaultBranch })));
            }
            // Remove a repository from the workspace. Its work items keep their history (and say the repository was removed);
            // nothing more runs on it until it is connected again. The repository on GitHub is not touched.
            if (m === 'DELETE' && sub === 'repos' && seg[4]) {
                if (adminOnly()) return;
                const repo = await ctx.getRepo(seg[4]);
                if (!repo || await ctx.isRepoRemoved(repo.id)) return send(res, 404, { error: 'repository not found' });
                const busy = (await ctx.listRuns()).filter((r) => r.state === 'running' || r.state === 'queued');
                const items = new Set((await ctx.listWorkItems({ limit: 5000 })).items.filter((w) => w.repoId === repo.id).map((w) => w.id));
                if (busy.some((r) => items.has(r.workItemId))) return send(res, 409, { error: `a step is running on ${repo.fullName} — stop it (or let it finish) first` });
                for (const d of await store.docList<{ workItemId: string }>(PLATFORM, QUEUED_DOC, { limit: 1000 })) if (items.has(d.data.workItemId)) await store.docDelete(PLATFORM, QUEUED_DOC, d.key);
                await ctx.removeRepo(repo.id, auth.user.email);
                for (const d of await store.docList<Schedule>(PLATFORM, SCHEDULES_DOC, { limit: 1000 })) if (d.data.tenantId === tid && d.data.repoId === repo.id && d.data.enabled) await store.docPut(PLATFORM, SCHEDULES_DOC, d.key, { ...d.data, enabled: false });   // paused; reconnecting does not silently restart them
                await store.docDelete(tid, CONTEXT_DOC, repo.id).catch(() => undefined); await store.docDelete(tid, CONTEXT_VEC_DOC, repo.id).catch(() => undefined);   // its index is rebuilt if it comes back
                await audit(tid, auth.user, 'repo.removed', repo.id, { name: repo.fullName, items: items.size });
                return send(res, 200, { ok: true, workItems: items.size });
            }
            if (m === 'GET' && sub === 'repos') return send(res, 200, { repos: (await ctx.listRepos()).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)) });

            if (m === 'POST' && sub === 'secrets') {
                if (adminOnly()) return;
                const b = await readJson(req);
                const name = str(b.name, 64);
                if (!['MODEL_API_KEY', 'GITHUB_TOKEN'].includes(name) && !/^MODEL_API_KEY_[A-Z0-9]{2,20}$/.test(name)) throw new BadRequest('unknown secret name');
                if (typeof b.value !== 'string' || b.value.trim().length < 8 || b.value.length > 4000) throw new BadRequest('that key looks too short');
                await storeSecret(ctx, secrets, name, b.value.trim());
                return send(res, 201, { ok: true, name });
            }
            // Which secrets are set — names only, never values.
            if (m === 'GET' && sub === 'secrets') return send(res, 200, { names: (await ctx.listSecrets()).map((s) => s.name) });

            if (m === 'GET' && sub === 'cost') return send(res, 200, await costSummary(deps.meter, tid));
            // billing — prepaid credits wallet via Razorpay
            if (m === 'POST' && sub === 'billing' && seg[4] === 'order') {
                if (adminOnly()) return;
                if (!rzp) throw new BadRequest('billing is not configured on this deployment');
                const amountInr = Number((await readJson(req)).amountInr);
                if (!TOPUP_INR.includes(amountInr)) throw new BadRequest(`choose one of: ${TOPUP_INR.map((x) => `₹${x}`).join(', ')}`);
                const amountPaise = amountInr * 100, credits = amountPaise;   // 1 credit = ₹0.01 — decided here, never by the client
                const order = await rzp.createCreditOrder({ amountPaise, receipt: `credits_${tid}`.slice(0, 40), notes: { tenantId: tid, credits: String(credits) } });
                await store.docPut(tid, ORDERS_DOC, String(order.id), { orderId: order.id, amountPaise, credits, by: auth.user.email, at: new Date().toISOString() });
                await store.docPut(PLATFORM, PAY_PENDING_DOC, String(order.id), { tid, at: new Date().toISOString() });
                return send(res, 201, { order, keyId: process.env.RAZORPAY_KEY_ID, credits });
            }
            // Checkout's success callback. Its signature only proves the browser relayed what Razorpay handed it; whether
            // money actually arrived is decided by asking Razorpay (settleOrder), exactly as for the webhook and the sweep.
            if (m === 'POST' && sub === 'billing' && seg[4] === 'verify') {
                if (adminOnly()) return;
                if (!rzp) throw new BadRequest('billing is not configured on this deployment');
                const b = await readJson(req);
                const orderId = str(b.orderId, 80), paymentId = str(b.paymentId, 80);
                if (!rzp.verifyPaymentSignature(orderId, paymentId, str(b.signature, 200))) throw new BadRequest('invalid payment signature');
                const out = await settleOrder(tid, orderId, auth.user, 'checkout');
                if (out.state === 'unknown') throw new BadRequest('unknown order');
                if (out.state === 'pending') return send(res, 202, { ok: false, pending: true, message: 'Razorpay has not confirmed this payment yet — it is applied automatically the moment it does (usually within a minute).' });
                if (out.state === 'mismatch') throw new BadRequest('this payment does not match the order — it was not applied. Contact us with the order id ' + orderId);
                return send(res, 200, { ok: true, ...(out.plan ? { plan: out.plan, until: out.until } : { balance: await ledger.balance(tid) }), ...(out.already ? { alreadyCredited: true } : {}) });
            }
            if (m === 'GET' && sub === 'billing' && seg[4] === 'balance') return send(res, 200, { balance: await ledger.balance(tid), entries: await ledger.entries(tid, 30), topUpAvailable: !!rzp, packs: rzp ? TOPUP_INR.map((inr) => ({ amountInr: inr, credits: inr * 100, tokens: Math.round((inr * 100) / CREDITS_PER_TOKEN) })) : [] });

            // ── team memory (design: "Sliploop — Memory and context design") ───────────────────────────────
            if (sub === 'memory') {
                const me = auth.user.email;
                // Who may approve / edit / bin a memory: owners and admins anywhere; approvals managers for repository, stage
                // and work-item notes; for a work-item note also whoever can steer that work item; the proposer while it is
                // still only a proposal.
                const canApprove = async (mm: Pick<Memory, 'level' | 'scopeId'>): Promise<boolean> => {
                    if (mm.level === 'person') return mm.scopeId === auth.user.id || canAdmin;   // your own notes are yours; admins can help (support)
                    if (canAdmin) return true;
                    if (mm.level !== 'workspace' && claims.role === 'manager') return true;
                    if (mm.level === 'workitem') { const w = await ctx.getWorkItem(mm.scopeId); if (w) { const sub = await submitterOf(tid, w); if (sub === auth.user.id || sub === auth.user.email) return true; } }   // ids, or emails for API-key / scheduled starts
                    return false;
                };
                // The proposer may still reword or withdraw their own proposal — never approve it. Matched on the stable id
                // (a user id, or key:<id>), never on a display name or a reusable key label.
                const canManage = async (mm: Memory): Promise<boolean> => (await canApprove(mm)) || ((mm.status === 'proposed' || (mm.status === 'binned' && mm.prevStatus === 'proposed')) && !!mm.proposedById && mm.proposedById === auth.user.id);   // incl. undoing their own withdrawal
                // Person notes: their owner and admins only. Group notes: the group's members, approvals managers and admins.
                const myGroups = new Set((await groupsOf(tid)).filter((g) => g.members.includes(auth.user.id) || g.members.includes(me)).map((g) => g.id));
                // Upkeep: an active note no run has been given for 60 days (and older than that) is flagged for review.
                const isStale = (mm: Memory) => mm.status === 'active' && Date.now() - Date.parse(mm.lastUsedAt || mm.approvedAt || mm.createdAt) > 60 * 86400e3;
                const canSee = (mm: Memory) => mm.level === 'person' ? (mm.scopeId === auth.user.id || canAdmin) : mm.level === 'group' ? (canGates || myGroups.has(mm.scopeId)) : true;
                const view = async (mm: Memory) => {
                    const repo = mm.level === 'repo' || mm.level === 'stage' ? await ctx.getRepo(mm.scopeId) : mm.repoId ? await ctx.getRepo(mm.repoId) : null;
                    const w = mm.level === 'workitem' ? await ctx.getWorkItem(mm.scopeId) : mm.source.workItemId ? await ctx.getWorkItem(mm.source.workItemId) : null;
                    return { ...mm, repo: repo?.fullName || null, workItemTitle: w?.title || null, personName: mm.level === 'person' ? (mm.scopeId === auth.user.id ? 'you' : await nameOf(tid, mm.scopeId)) : null, groupName: mm.level === 'group' ? ((await groupsOf(tid)).find((g) => g.id === mm.scopeId)?.name || null) : null, productName: mm.level === 'product' ? ((await productsOf(tid)).find((p) => p.id === mm.scopeId)?.name || null) : null, proposedByName: await nameOf(tid, mm.proposedBy), approvedByName: mm.approvedBy ? await nameOf(tid, mm.approvedBy) : null, updatedByName: await nameOf(tid, mm.updatedBy), canManage: await canManage(mm), canApprove: await canApprove(mm),
                        binExpires: mm.status === 'binned' && mm.binnedAt ? new Date(Date.parse(mm.binnedAt) + BIN_DAYS * 86400e3).toISOString() : null, stale: isStale(mm) };
                };
                if (m === 'GET' && seg[4] === 'settings') return send(res, 200, { budgetTokens: await memoryBudget(store, tid, SETTINGS_DOC), knowledgeTokens: await knowledgeBudget(store, tid, SETTINGS_DOC), binDays: BIN_DAYS });
                // For pickers: the groups and products a note can be attached to.
                if (m === 'GET' && seg[4] === 'scopes') return send(res, 200, { groups: (await groupsOf(tid)).filter((g) => canGates || myGroups.has(g.id)).map((g) => ({ id: g.id, name: g.name })), products: (await productsOf(tid)).map((p) => ({ id: p.id, name: p.name })) });
                if (m === 'POST' && seg[4] === 'settings') {
                    if (adminOnly()) return;
                    const b = await readJson(req);
                    const next = await mergeSetting<{ budgetTokens?: number; knowledgeTokens?: number }>(tid, MEMORY_SETTINGS_KEY, (cur) => ({ ...cur, ...(b.budgetTokens !== undefined ? { budgetTokens: clampBudget(b.budgetTokens) } : {}), ...(b.knowledgeTokens !== undefined ? { knowledgeTokens: clampBudget(b.knowledgeTokens) } : {}) }));
                    await audit(tid, auth.user, 'memory.budget', 'memory', { name: `memory ${next.budgetTokens ?? 1500} tokens per stage · knowledge ${next.knowledgeTokens ?? 1500} tokens per run` });
                    return send(res, 200, { budgetTokens: next.budgetTokens ?? 1500, knowledgeTokens: next.knowledgeTokens ?? 1500 });
                }
                if (m === 'GET' && !seg[4]) {
                    const f = { level: u.searchParams.get('level') || '', status: u.searchParams.get('status') || '', q: (u.searchParams.get('q') || '').toLowerCase().slice(0, 100), repoId: u.searchParams.get('repoId') || '', workItemId: u.searchParams.get('workItemId') || '', source: u.searchParams.get('source') || '' };
                    const all = (await allMemories(store, tid)).filter(canSee);
                    const counts = { proposed: 0, active: 0, retired: 0, binned: 0 } as Record<string, number>;
                    for (const x of all) counts[x.status] = (counts[x.status] || 0) + 1;
                    counts.stale = all.filter(isStale).length;
                    let rows = all.filter((x) => (f.status === 'stale' ? isStale(x) : f.status ? x.status === f.status : x.status !== 'binned') && (!f.level || x.level === f.level) && (!f.source || x.source.type === f.source)
                        && (!f.repoId || x.scopeId === f.repoId || x.repoId === f.repoId) && (!f.workItemId || x.scopeId === f.workItemId || x.source.workItemId === f.workItemId) && (!f.q || x.text.toLowerCase().includes(f.q)));
                    rows = rows.sort((a, b) => (a.status === 'proposed' ? 0 : 1) - (b.status === 'proposed' ? 0 : 1) || (a.updatedAt < b.updatedAt ? 1 : -1));
                    const offset = Math.max(0, Number(u.searchParams.get('offset')) || 0), limit = Math.min(100, Math.max(1, Number(u.searchParams.get('limit')) || 25));
                    return send(res, 200, { memories: await Promise.all(rows.slice(offset, offset + limit).map(view)), total: rows.length, offset, limit, counts, budgetTokens: await memoryBudget(store, tid, SETTINGS_DOC), binDays: BIN_DAYS });
                }
                if (m === 'POST' && !seg[4]) {
                    const b = await readJson(req);
                    const level = String(b.level) as Memory['level'];
                    if (!LEVELS.includes(level)) throw new BadRequest('choose where this memory applies');
                    let scopeId = tid, repoId: string | undefined, stage: string | undefined;
                    if (level === 'repo' || level === 'stage') { const r = await ctx.getRepo(str(b.repoId, 100)); if (!r || await ctx.isRepoRemoved(r.id)) throw new BadRequest('choose a repository'); scopeId = r.id; }
                    if (level === 'stage') { stage = str(b.stage, 20); if (!/^[a-z_]{2,20}$/.test(stage)) throw new BadRequest('choose a stage'); }
                    if (level === 'workitem') { const w = await ctx.getWorkItem(str(b.workItemId, 100)); if (!w) throw new BadRequest('work item not found'); scopeId = w.id; repoId = w.repoId; stage = str(b.stage, 20) || undefined; }
                    if (level === 'person') { scopeId = canAdmin && b.userId ? str(b.userId, 100) : auth.user.id; if (scopeId.startsWith('key:') || !(await store.getUser(tid, scopeId))) throw new BadRequest('a personal note belongs to a member of this workspace'); }
                    if (level === 'group') { const g = (await groupsOf(tid)).find((x) => x.id === str(b.groupId, 100)); if (!g || !(canGates || myGroups.has(g.id))) throw new BadRequest('choose one of your groups'); scopeId = g.id; }
                    if (level === 'product') { const pr = (await productsOf(tid)).find((x) => x.id === str(b.productId, 100)); if (!pr) throw new BadRequest('choose a product'); scopeId = pr.id; }
                    const active = await canApprove({ level, scopeId });   // people who could approve it do not wait for themselves
                    try {
                        const r = await createMemory(store, tid, { level, scopeId, stage, repoId, kind: b.kind, text: b.text, source: { type: 'manual', workItemId: level === 'workitem' ? scopeId : undefined }, by: me, byId: auth.user.id, active });
                        if (!r.duplicate) await audit(tid, auth.user, active ? 'memory.added' : 'memory.proposed', r.memory.id, { name: r.memory.text.slice(0, 120), level });
                        if (!r.duplicate && active) void embeddingsFor(tid).then((c) => fillMemoryVectors(store, tid, c)).catch(() => undefined);
                        if (r.duplicate && !canSee(r.memory)) return send(res, 200, { duplicate: true });   // never reveal a note they cannot read
                        return send(res, r.duplicate ? 200 : 201, { memory: await view(r.memory), duplicate: r.duplicate });
                    } catch (e) { if (e instanceof MemoryError) throw new BadRequest(e.message); throw e; }
                }
                if (m === 'POST' && seg[4] && seg[5]) {
                    const verb = seg[5], b = await readJson(req);   // the body first: the memory is read (and re-read) only after it
                    const id = seg[4];
                    const seen = await getMemory(store, tid, id);
                    if (!seen || !canSee(seen)) return send(res, 404, { error: 'memory not found' });
                    try {
                        if (verb === 'rate') {
                            const r = b.rating === 'helpful' ? 'helpful' : b.rating === 'wrong' ? 'wrong' : null;
                            if (!r) throw new BadRequest('rate it helpful or wrong');
                            return send(res, 200, { memory: await view(await rateMemory(store, tid, id, r, auth.user.id)) });
                        }
                        if (verb === 'promote' && adminOnly()) return;   // a rule binds every run — the same people who manage rules
                        // Judged on the FRESH copy inside the change (see memory.ts → mutate), not on what was read above.
                        const guard = ['approve', 'reactivate', 'promote'].includes(verb) ? canApprove : canManage;
                        let out: Memory;
                        if (verb === 'edit') out = await editMemory(store, tid, id, { text: b.text, kind: b.kind }, me, guard);
                        else if (verb === 'version') out = await restoreVersion(store, tid, id, Number(b.index), me, guard);
                        else if (verb === 'approve') out = await setStatus(store, tid, id, 'active', me, async (x) => x.status === 'proposed' && await canApprove(x));
                        else if (verb === 'retire') out = await setStatus(store, tid, id, 'retired', me, guard);
                        else if (verb === 'reactivate') out = await setStatus(store, tid, id, 'active', me, async (x) => x.status === 'retired' && await canApprove(x));
                        else if (verb === 'delete') out = await setStatus(store, tid, id, 'binned', me, guard);
                        else if (verb === 'restore') out = await setStatus(store, tid, id, 'restore', me, guard);
                        else if (verb === 'promote') {
                            // Retire first (refuses a binned note, and checks permission on the fresh copy) — then write the rule.
                            out = await setStatus(store, tid, id, 'retired', me, async (x) => x.status === 'active' && await canApprove(x));
                            const at = new Date().toISOString(), rid = `${at}_${String(++ruleSeq % 1e6).padStart(6, '0')}${Math.random().toString(36).slice(2, 6)}`;
                            const rule: Rule = { id: rid, text: out.text, source: `memory:${out.id}`, createdBy: me, createdAt: at, enabled: true };
                            await store.docPut(tid, RULES_DOC, rid, rule);
                            await audit(tid, auth.user, 'rule.added', rid, { text: out.text, from: out.id });
                        } else return send(res, 404, { error: 'unknown action for a memory' });
                        await audit(tid, auth.user, `memory.${verb}`, id, { name: out.text.slice(0, 120), level: out.level });
                        if (verb === 'approve' || verb === 'edit' || verb === 'version' || verb === 'reactivate' || verb === 'restore') void embeddingsFor(tid).then((c) => fillMemoryVectors(store, tid, c)).catch(() => undefined);   // ranked by meaning from the next run
                        return send(res, 200, { memory: await view(out) });
                    } catch (e) {
                        if (e instanceof MemoryForbidden) { const cur = await getMemory(store, tid, id); return send(res, 403, { error: cur?.level === 'workspace' ? 'only an owner or admin can change workspace memories' : 'only an owner, admin, approvals manager — or, for a work-item note, the person who started it — can do this (a proposer can only reword or withdraw a note while it is still a proposal)' }); }
                        if (e instanceof MemoryError) throw new BadRequest(e.message); throw e;
                    }
                }
                return send(res, 404, { error: 'unknown memory route' });
            }

            // ── knowledge files: text documents saved once, passages given to every run they fit ───────────────
            if (sub === 'knowledge') {
                const me = auth.user.email;
                const canApproveK = (k: Pick<Knowledge, 'scope'>) => canAdmin || (k.scope !== 'workspace' && claims.role === 'manager');
                const canManageK = (k: Knowledge) => canApproveK(k) || ((k.status === 'proposed' || (k.status === 'binned' && k.prevStatus === 'proposed')) && !!k.createdById && k.createdById === auth.user.id);
                const repos = await ctx.listRepos(), prods = await productsOf(tid);
                const viewK = (k: Knowledge) => { const { chunks, ...rest } = k; return { ...rest, parts: chunks.length, preview: chunks[0]?.slice(0, 240) || '', where: k.scope === 'workspace' ? 'Workspace' : k.scope === 'repo' ? (repos.find((r) => r.id === k.scopeId)?.fullName || 'a removed repository') : (prods.find((p) => p.id === k.scopeId)?.name || 'a removed product'), canManage: canManageK(k), canApprove: canApproveK(k), binExpires: k.status === 'binned' && k.binnedAt ? new Date(Date.parse(k.binnedAt) + BIN_DAYS * 86400e3).toISOString() : null }; };
                if (m === 'GET' && !seg[4]) {
                    const st = u.searchParams.get('status') || '';
                    const all = await allKnowledge(store, tid);
                    return send(res, 200, { files: all.filter((k) => (st ? k.status === st : k.status !== 'binned')).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)).map(viewK), counts: { active: all.filter((k) => k.status === 'active').length, proposed: all.filter((k) => k.status === 'proposed').length, binned: all.filter((k) => k.status === 'binned').length }, knowledgeTokens: await knowledgeBudget(store, tid, SETTINGS_DOC) });
                }
                if (m === 'POST' && !seg[4]) {
                    const b = await readJson(req);
                    const scope = (['workspace', 'repo', 'product'].includes(b.scope) ? b.scope : '') as KScope;
                    if (!scope) throw new BadRequest('choose where this file applies');
                    let scopeId = tid;
                    if (scope === 'repo') { const r = repos.find((x) => x.id === str(b.repoId, 100)); if (!r) throw new BadRequest('choose a repository'); scopeId = r.id; }
                    if (scope === 'product') { const pr = prods.find((x) => x.id === str(b.productId, 100)); if (!pr) throw new BadRequest('choose a product'); scopeId = pr.id; }
                    const att = /^att_[a-z0-9_]{6,40}$/.test(String(b.attachmentId || '')) ? await store.docGet<{ name: string; mimeType: string; dataBase64: string }>(tid, ATTACH_DOC, String(b.attachmentId)) : null;
                    if (!att) throw new BadRequest('that file was not found — attach it again');
                    try {
                        const text = knowledgeText(att.name, att.mimeType, att.dataBase64);
                        const k = await addKnowledge(store, tid, { scope, scopeId, name: att.name, mimeType: att.mimeType, text, by: me, byId: auth.user.id, active: canApproveK({ scope }), fromWorkItem: str(b.workItemId, 100) || undefined });
                        await audit(tid, auth.user, k.status === 'active' ? 'knowledge.added' : 'knowledge.proposed', k.id, { name: k.name, scope });
                        if (k.status === 'active') void embeddingsFor(tid).then((c) => fillKnowledgeVectors(store, tid, c)).catch(() => undefined);
                        return send(res, 201, { file: viewK(k) });
                    } catch (e) { if (e instanceof MemoryError) throw new BadRequest(e.message); throw e; }
                }
                if (m === 'POST' && seg[4] && seg[5]) {
                    const verb = seg[5];
                    const to = verb === 'approve' ? 'active' : verb === 'delete' ? 'binned' : verb === 'restore' ? 'restore' : null;
                    if (!to) return send(res, 404, { error: 'unknown action for a knowledge file' });
                    try {
                        const k = await setKnowledgeStatus(store, tid, seg[4], to, me, (x) => (to === 'active' ? x.status === 'proposed' && canApproveK(x) : canManageK(x)));
                        await audit(tid, auth.user, `knowledge.${verb}`, k.id, { name: k.name });
                        if (k.status === 'active') void embeddingsFor(tid).then((c) => fillKnowledgeVectors(store, tid, c)).catch(() => undefined);
                        return send(res, 200, { file: viewK(k) });
                    } catch (e) { if (e instanceof MemoryForbidden) return send(res, 403, { error: 'only an owner, admin or approvals manager can do this (the person who proposed a file can withdraw it while it is still a proposal)' }); if (e instanceof MemoryError) return send(res, 404, { error: e.message }); throw e; }
                }
                return send(res, 404, { error: 'unknown knowledge route' });
            }

            // ── standing rules ("correct it once — it holds across every run") ────────────────────────────
            if (sub === 'rules') {
                if (m === 'GET') return send(res, 200, { rules: (await store.docList<Rule>(tid, RULES_DOC, { limit: 200 })).map((r) => r.data).filter((r) => r.enabled !== false) });
                if (m === 'POST' && !seg[4]) {
                    // A rule binds every run, so it is an owner/admin decision. Anyone else proposes a memory (Settings → Memory),
                    // which an approver can promote to a rule.
                    if (!canAdmin) return send(res, 403, { error: 'only an owner or admin can add a rule — propose it as a memory instead (Settings → Memory), and an admin can promote it' });
                    const b = await readJson(req);
                    const text = str(b.text, 600);
                    if (text.length < 5) throw new BadRequest('write the rule as one clear sentence');
                    const at = new Date().toISOString(), id = `${at}_${String(++ruleSeq % 1e6).padStart(6, '0')}${Math.random().toString(36).slice(2, 6)}`;   // seq keeps same-millisecond rules in order
                    const rule: Rule = { id, text, source: str(b.source, 60) || 'settings', createdBy: auth.user.email, createdAt: at, enabled: true };
                    await store.docPut(tid, RULES_DOC, id, rule);
                    await audit(tid, auth.user, 'rule.added', id, { text });
                    return send(res, 201, { rule });
                }
                if (m === 'DELETE' && seg[4]) {
                    if (adminOnly()) return;
                    const id = decodeSeg(seg[4]);
                    const cur = await store.docGet<Rule>(tid, RULES_DOC, id);
                    if (!cur) return send(res, 404, { error: 'rule not found' });
                    await store.docPut(tid, RULES_DOC, id, { ...cur, enabled: false, removedBy: auth.user.email, removedAt: new Date().toISOString() });
                    await audit(tid, auth.user, 'rule.removed', id, { text: cur.text });
                    return send(res, 200, { ok: true });
                }
            }
            // ── API keys ───────────────────────────────────────────────────────────────────────────────
            if (sub === 'api-keys') {
                if (adminOnly()) return;
                if (m === 'GET') return send(res, 200, { keys: (await docListAll<ApiKey>(store, tid, KEYS_DOC)).map((r) => r.data).filter((k) => !k.revokedAt).map(({ hash: _h, ...k }) => k) });
                if (m === 'POST' && !seg[4]) {
                    const name = str((await readJson(req)).name, 60);
                    if (name.length < 2) throw new BadRequest('give the key a name (where it will be used)');
                    const id = `k${crypto.randomBytes(5).toString('hex')}`, secret = crypto.randomBytes(24).toString('base64url');
                    const key: ApiKey = { id, name, hash: sha256(secret), last4: secret.slice(-4), createdBy: auth.user.email, createdAt: new Date().toISOString() };
                    await store.docPut(tid, KEYS_DOC, id, key);
                    await audit(tid, auth.user, 'apikey.created', id, { name });
                    const { hash: _h, ...pub } = key;
                    return send(res, 201, { key: pub, token: `ak.${tid}.${id}.${secret}` });   // shown ONCE
                }
                if (m === 'DELETE' && seg[4]) {
                    const cur = await store.docGet<ApiKey>(tid, KEYS_DOC, seg[4]);
                    if (!cur || cur.revokedAt) return send(res, 404, { error: 'key not found' });
                    await store.docPut(tid, KEYS_DOC, seg[4], { ...cur, revokedAt: new Date().toISOString() });
                    await audit(tid, auth.user, 'apikey.revoked', seg[4], { name: cur.name });
                    return send(res, 200, { ok: true });
                }
            }

            // ── governance + audit ─────────────────────────────────────────────────────────────────────
            if (sub === 'governance') {
                const cur = await governanceOf(tid);
                if (m === 'GET') return send(res, 200, { governance: cur, stages: GATE_STAGES, gates: GATE_KINDS, packages: Object.entries(PACKAGES).filter(([, p]) => !p.entry).map(([id, p]) => ({ id, label: p.label, window: p.window, about: p.about })),
                    itemPackages: Object.entries(PACKAGES).filter(([, p]) => p.entry).map(([id, p]) => ({ id, label: p.label, window: p.window, about: p.about, entry: p.entry })) });
                if (m === 'POST') {
                    if (gatesOnly()) return;
                    const sent = await readJson(req);
                    const b: any = canAdmin ? sent : { gateGroups: sent.gateGroups };   // an approvals manager changes who decides, nothing else
                    const cleanedGroups = b.gateGroups && typeof b.gateGroups === 'object' ? await cleanGateGroups(tid, b.gateGroups) : undefined;
                    // Computed from the governance AS STORED at the moment of writing (compare-and-swap), never from an earlier read:
                    // a concurrent change by someone else is kept, not silently reverted.
                    const build = (cur: Governance): Governance => {
                    const auto = Array.isArray(b.autoApproveStages) ? [...new Set<string>(b.autoApproveStages.map(String))].filter((x) => GATE_STAGES.includes(x)) : cur.autoApproveStages;
                    const adminGates = Array.isArray(b.adminOnlyGates) ? [...new Set<string>(b.adminOnlyGates.map(String))].filter((x) => GATE_KINDS.includes(x)) : cur.adminOnlyGates;
                    const gateGroups = cleanedGroups ?? cur.gateGroups;
                    return {
                        releaseGatesSeen: true, autoApproveStages: auto, adminOnlyGates: adminGates, gateGroups,
                        lifecyclePackage: typeof b.lifecyclePackage === 'string' && PACKAGES[b.lifecyclePackage] && !PACKAGES[b.lifecyclePackage].entry ? b.lifecyclePackage : cur.lifecyclePackage,
                        blockSelfApproval: typeof b.blockSelfApproval === 'boolean' ? b.blockSelfApproval : cur.blockSelfApproval,
                        approvalsRequired: b.approvalsRequired != null ? Math.min(3, Math.max(1, Number(b.approvalsRequired) || 1)) : cur.approvalsRequired,
                        autoFixCi: typeof b.autoFixCi === 'boolean' ? b.autoFixCi : cur.autoFixCi,
                        cheapAuto: typeof b.cheapAuto === 'boolean' ? b.cheapAuto : cur.cheapAuto,
                    }; };
                    let next: Governance;
                    if (canAdmin) { await mergeSetting<Partial<Governance>>(tid, 'governance', (now) => build({ ...cur, ...now } as Governance)); next = await governanceOf(tid); }
                    else { await mergeSetting<Partial<Governance>>(tid, 'governance', (now) => ({ ...now, gateGroups: cleanedGroups ?? (now as Governance).gateGroups })); next = await governanceOf(tid); }
                    await audit(tid, auth.user, 'governance.updated', 'workspace', { ...next });
                    return send(res, 200, { governance: next });
                }
            }
            // The audit log: newest first, filtered on the server, paged with a cursor, exportable as CSV.
            if (m === 'GET' && (sub === 'audit' || sub === 'audit.csv')) {
                if (adminOnly()) return;
                const q = str(u.searchParams.get('q') || '', 200).toLowerCase(), action = str(u.searchParams.get('action') || '', 60), actor = str(u.searchParams.get('actor') || '', 254).toLowerCase();
                const from = u.searchParams.get('from') ? Date.parse(String(u.searchParams.get('from'))) : NaN, to = u.searchParams.get('to') ? Date.parse(String(u.searchParams.get('to'))) + 86400e3 : NaN;
                const csv = sub === 'audit.csv', limit = csv ? 50_000 : Math.min(200, Math.max(1, Number(u.searchParams.get('limit')) || 50));
                const keep = (e: AuditEntry) => (!action || e.action === action || e.action.startsWith(action + '.')) && (!actor || String(e.actor).toLowerCase().includes(actor))
                    && (Number.isNaN(from) || Date.parse(e.at) >= from) && (Number.isNaN(to) || Date.parse(e.at) < to)
                    && (!q || JSON.stringify([e.actor, e.action, e.target, e.detail]).toLowerCase().includes(q));
                const out: Array<{ key: string; data: AuditEntry }> = []; let before = u.searchParams.get('cursor') || undefined, done = false;
                for (let pass = 0; pass < (csv ? 100 : 20) && out.length < limit; pass++) {
                    const rows = await store.docList<AuditEntry>(tid, AUDIT_DOC, { limit: 500, before });
                    if (!rows.length) { done = true; break; }
                    for (const r of rows) { if (Number.isFinite(from) && Date.parse(r.data.at) < from) { done = true; break; } if (keep(r.data)) { out.push(r); if (out.length >= limit) break; } }
                    if (done) break;
                    before = rows[rows.length - 1].key;
                    if (rows.length < 500) { done = true; break; }
                }
                if (csv) {
                    const cell = (v: unknown) => { const t = typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v); return /[",\n\r]/.test(t) || /^[=+\-@]/.test(t) ? `"${(/^[=+\-@]/.test(t) ? "'" : '') + t.replace(/"/g, '""')}"` : t; };   // no spreadsheet formulas
                    const body = ['at,actor,role,action,target,detail', ...out.map((r) => [r.data.at, r.data.actor, r.data.role, r.data.action, r.data.target, r.data.detail].map(cell).join(','))].join('\r\n');
                    await audit(tid, auth.user, 'audit.exported', 'audit', { name: `${out.length} entries` });
                    return endCompressed(res, 200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="sliploop-audit-${new Date().toISOString().slice(0, 10)}.csv"`, 'Cache-Control': 'no-store' }, body);
                }
                const page = out.slice(0, limit);
                return send(res, 200, { entries: page.map((r) => r.data), next: done ? null : page.length === limit ? page[page.length - 1].key : (before || null),   // scan window used up: carry on from where it stopped
                    retentionDays: AUDIT_RETENTION_DAYS() });
            }

            // ── work items ─────────────────────────────────────────────────────────────────────────────
            // GET /work-items → the tenant's work items with their live status (stage, gate, path, cost)
            if (m === 'GET' && sub === 'work-items' && !seg[4]) { const g = (k: string) => u.searchParams.get(k) || undefined;
                return send(res, 200, await workItemList(tid, { q: g('q'), status: g('status'), source: g('source'), has: g('has'), limit: Number(g('limit')) || undefined, offset: Number(g('offset')) || undefined })); }
            if (m === 'GET' && sub === 'work-items' && seg[4] && !seg[5]) {
                const v = await workItemView(tid, { id: auth.user.id, role: claims.role, email: auth.user.email } as any, seg[4]);
                return v ? send(res, 200, v) : send(res, 404, { error: 'work item not found' });
            }
            // GET /work-items/:wid/events → the whole event trail across every step of the work item, with a
            // single increasing cursor `n`. ?after=<n> returns only newer events; ?stream=1 follows it live.
            if (m === 'GET' && sub === 'work-items' && seg[4] && seg[5] === 'events') {
                const wid = seg[4];
                if (!(await ctx.getWorkItem(wid))) return send(res, 404, { error: 'work item not found' });
                const collect = (after: number) => workItemEvents(tid, wid, after);
                const after = Number(u.searchParams.get('after') ?? -1);
                let cursor = Number.isFinite(after) ? after : -1;
                if (u.searchParams.get('stream') !== '1') { const c = await collect(cursor); return send(res, 200, { events: c.events, last: c.last, active: c.active }); }
                res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
                res.write('retry: 2000\n\n');
                let busy = false, closed = false, idle = 0;
                const tick = setInterval(async () => {
                    if (busy || closed) return; busy = true;
                    try {
                        const c = await collect(cursor);
                        for (const e of c.events) { res.write(`data: ${JSON.stringify(e)}\n\n`); cursor = Number(e.n); }
                        if (!c.events.length) res.write(': keep-alive\n\n');
                        // Nothing is running any more and everything has been sent → tell the page and close.
                        idle = c.active ? 0 : idle + 1;
                        if (idle >= 2) { res.write(`event: idle\ndata: {"last":${cursor}}\n\n`); closed = true; clearInterval(tick); res.end(); }
                    } catch { /* transient store error — try again next tick */ } finally { busy = false; }
                }, 700);
                req.on('close', () => { closed = true; clearInterval(tick); });
                return;
            }
            // POST /work-items/:wid/prd → "edit yourself": a human rewrites the PRD at its gate instead of asking
            // the agent to. The edit is recorded on the work item and the audit trail; approving the gate then
            // sends the HUMAN's PRD downstream.
            if (m === 'POST' && sub === 'work-items' && seg[4] && seg[5] === 'prd') {
                const wid = seg[4];
                const wi = await ctx.getWorkItem(wid);
                if (!wi) return send(res, 404, { error: 'work item not found' });
                const engine = await store.docGet<any>(tid, ENGINE_DOC, wid);
                if (!engine?.prd) throw new BadRequest('this work item has no PRD yet');
                { const pr = await gateRule(tid, { id: auth.user.id, role: claims.role }, 'prd_approval', await governanceOf(tid), { wid, repoId: (await ctx.getWorkItem(wid))?.repoId }); if (!pr.allowed) return send(res, 403, { error: `in this workspace the PRD gate is decided by ${pr.who} — ask one of them to edit it` }); }
                if ((await ctx.listRuns()).some((r) => r.workItemId === wid && (r.state === 'running' || r.state === 'queued'))) return send(res, 409, { error: 'a step is running — edit the PRD once it stops' });
                if (!(engine.status?.stage === 'prd' && engine.status?.state === 'awaiting_gate')) throw new BadRequest('the PRD can be edited while it is waiting at its gate — to change it later, revise the PRD stage');
                const b = await readJson(req);
                const lines = (v: unknown): string[] => (Array.isArray(v) ? v : String(v ?? '').split('\n')).map((x) => str(x, 600)).filter(Boolean).slice(0, 60);
                const problem = str(b.problem, 4000), acceptanceCriteria = lines(b.acceptanceCriteria), outOfScope = lines(b.outOfScope);
                if (problem.length < 10) throw new BadRequest('describe the problem');
                if (!acceptanceCriteria.length) throw new BadRequest('keep at least one acceptance criterion');
                const at = new Date().toISOString();
                const next = { ...engine, updatedAt: at, prd: { ...engine.prd, problem, acceptanceCriteria, outOfScope, editedBy: auth.user.email, editedAt: at, humanEdits: (engine.prd.humanEdits || 0) + 1 } };
                await store.docPut(tid, ENGINE_DOC, wid, next);
                if (engine.gate) await store.docDelete(tid, APPROVALS_DOC, approvalKey(wid, engine.gate)).catch(() => undefined);   // approvals given for the old text do not count for the new
                await audit(tid, auth.user, 'workitem.prd_edited', wid, { title: wi.title, criteria: acceptanceCriteria.length });
                return send(res, 200, { ok: true, prd: next.prd });
            }
            // Stop the step that is running · close the work item · reopen it.
            if (m === 'POST' && sub === 'work-items' && seg[4] && ['stop', 'close', 'reopen', 'restart', 'resume-gate'].includes(seg[5] || '')) {
                const wid = seg[4], verb = seg[5]!, wi = await ctx.getWorkItem(wid);
                if (!wi) return send(res, 404, { error: 'work item not found' });
                const sub0 = await submitterOf(tid, wi), mayControl = ['owner', 'admin', 'manager'].includes(claims.role) || sub0 === auth.user.id || sub0 === auth.user.email;
                if (!mayControl) return send(res, 403, { error: 'only the person who started this work item, or a workspace owner, admin or approvals manager, can do that' });
                const b = await readJson(req);
                const running = (await ctx.listRuns()).filter((r) => r.workItemId === wid && (r.state === 'running' || r.state === 'queued'));
                // A step that ended before the pipeline saved anything (stopped early, or lost to a restart) can only start over.
                if (verb === 'restart') {
                    if ((await store.docGet<WiMeta>(tid, META_DOC, wid))?.closed) return send(res, 409, { error: 'this work item is closed — reopen it first' });
                    if (running.length) return send(res, 409, { error: 'a step is already running for this work item' });
                    if (await store.docGet(tid, ENGINE_DOC, wid)) return send(res, 400, { error: 'this work item has saved progress — re-run or revise a stage instead of starting over' });
                    await runStep(tid, wid);
                    await audit(tid, auth.user, 'workitem.restarted', wid, { title: wi.title });
                    return send(res, 202, { ok: true });
                }
                // Back to the review that was open before a failed attempt (see resumableGate): the gate is put back exactly as
                // it was recorded; nobody's decision is made here — the review is simply open again.
                if (verb === 'resume-gate') {
                    if ((await store.docGet<WiMeta>(tid, META_DOC, wid))?.closed) return send(res, 409, { error: 'this work item is closed — reopen it first' });
                    if (running.length) return send(res, 409, { error: 'a step is already running for this work item' });
                    const runsAsc = (await ctx.listRuns()).filter((r) => r.workItemId === wid).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
                    const gate = await resumableGate(tid, runsAsc, await store.docGet<any>(tid, ENGINE_DOC, wid));
                    if (!gate) return send(res, 409, { error: 'this work item cannot go back to its review: something changed after it opened — re-run the stage instead' });
                    await docMutate<any>(store, tid, ENGINE_DOC, wid, (cur) => (cur ? { ...cur, gate, status: { ...(cur.status || {}), stage: gate.stage, state: 'awaiting_gate' } } : undefined));
                    await audit(tid, auth.user, 'workitem.review_reopened', wid, { title: wi.title, stage: gate.stage, name: String(gate.kind) });
                    return send(res, 200, { ok: true, gate: { kind: gate.kind, stage: gate.stage } });
                }
                if (verb === 'reopen') {
                    const meta = (await store.docGet<WiMeta>(tid, META_DOC, wid)) || { source: 'web' };
                    if (!meta.closed) return send(res, 400, { error: 'this work item is not closed' });
                    await docMutate<WiMeta>(store, tid, META_DOC, wid, (cur) => { const now = cur || meta; return { ...now, closed: null }; });
                    await audit(tid, auth.user, 'workitem.reopened', wid, { title: wi.title });
                    { const e0 = await store.docGet<any>(tid, ENGINE_DOC, wid); if (e0?.deploy?.prUrl && !e0.deploy.mergedAt) tellPr(tid, wid, 'reopen', `Reopened from Sliploop by ${auth.user.name || auth.user.email}.`); }
                    return send(res, 200, { ok: true });
                }
                const reason = str(b.reason, 500).trim() || undefined;
                if (verb === 'stop' && !running.length) return send(res, 400, { error: 'no step is running for this work item' });
                const outcomes: string[] = [];
                for (const r of running) outcomes.push(await stopRun(tid, r.id, `stopped by ${auth.user.email}${reason ? ` — ${reason}` : ''}`));
                if (verb === 'stop' && outcomes.length && outcomes.every((o) => o === 'finished')) return send(res, 409, { error: 'this step had already finished its work — it is being saved; nothing was stopped' });
                await store.docDelete(PLATFORM, QUEUED_DOC, `${tid}_${wid}`).catch(() => undefined);   // and it leaves the line
                if (verb === 'close') {
                    await docMutate<WiMeta>(store, tid, META_DOC, wid, (cur) => { const now = cur || { source: 'web' }; return { ...now, closed: { by: auth.user.email, at: new Date().toISOString(), reason } }; });
                    await audit(tid, auth.user, 'workitem.closed', wid, { title: wi.title, ...(reason ? { text: reason } : {}), stopped: running.length });
                    { const e0 = await store.docGet<any>(tid, ENGINE_DOC, wid); if (e0?.deploy?.prUrl && !e0.deploy.mergedAt) tellPr(tid, wid, 'close', `Closed from Sliploop by ${auth.user.name || auth.user.email}${reason ? `: ${reason}` : '.'}`); }
                } else await audit(tid, auth.user, 'workitem.stopped', wid, { title: wi.title, stage: (await store.docGet<any>(tid, ENGINE_DOC, wid))?.status?.stage, ...(reason ? { text: reason } : {}) });
                return send(res, 200, { ok: true, stopped: outcomes.filter((o) => o !== 'finished').length, pending: outcomes.filter((o) => o === 'requested').length });
            }
            // A release, after the merge: "Roll back" opens the rollback gate (decided under the gate rules, like any gate);
            // "Retry" picks a blocked release up again (e.g. once the new GitHub permissions were granted). A production
            // deploy always goes back through its gate — neither of these deploys anything by itself.
            if (m === 'POST' && sub === 'work-items' && seg[4] && (seg[5] === 'rollback' || seg[5] === 'release-retry')) {
                const wid = seg[4], wi = await ctx.getWorkItem(wid);
                if (!wi) return send(res, 404, { error: 'work item not found' });
                if ((await ctx.listRuns()).some((r) => r.workItemId === wid && (r.state === 'running' || r.state === 'queued'))) return send(res, 409, { error: 'a step is running for this work item — wait for it to finish' });
                const rule = await gateRule(tid, { id: auth.user.id, role: claims.role }, seg[5] === 'rollback' ? 'rollback' : 'deploy_approval', await governanceOf(tid), { wid, repoId: wi.repoId });
                if (!rule.allowed) return send(res, 403, { error: `this is for ${rule.who}` });
                const b = await readJson(req);
                const r = seg[5] === 'rollback' ? await release.requestRollback(tid, wid, auth.user as ReleaseActor, str(b.environment, 20) || undefined) : await release.retry(tid, wid, auth.user as ReleaseActor);
                return send(res, r.status, r.body);
            }
            // Merge the approved pull request on GitHub from here. Only at the merge-confirmation gate — i.e. after the approval
            // rules were satisfied here — and only by whoever decides that gate. GitHub's own rules (required checks, reviews,
            // conflicts) still apply: if it refuses, its reason is shown and nothing changes.
            if (m === 'POST' && sub === 'work-items' && seg[4] && seg[5] === 'merge-pr') {
                const wid = seg[4], wi = await ctx.getWorkItem(wid);
                if (!wi) return send(res, 404, { error: 'work item not found' });
                if ((await store.docGet<WiMeta>(tid, META_DOC, wid))?.closed) return send(res, 409, { error: 'this work item is closed — reopen it to continue' });
                const engine = await store.docGet<any>(tid, ENGINE_DOC, wid);
                if (!(engine?.status?.state === 'awaiting_gate' && engine.gate?.kind === 'merge_confirmation')) return send(res, 409, { error: 'approve the pull request first — it can be merged from here once it is approved' });
                if (!prOf(engine.deploy?.prUrl)) return send(res, 400, { error: 'this work item has no pull request on GitHub' });
                if ((await ctx.listRuns()).some((r) => r.workItemId === wid && (r.state === 'running' || r.state === 'queued'))) return send(res, 409, { error: 'a step is running for this work item — wait for it to finish' });
                // The same rules as confirming the merge here — who decides it, no self-approval, how many approvers — applied
                // to one click: if this person could not confirm it alone, they cannot merge it alone either.
                const why = await mayApproveAlone(tid, auth.user, wid, 'merge_confirmation');
                if (why) return send(res, 403, { error: `you cannot merge this from here: ${why} — merge it on GitHub, where the repository's own rules apply, or ask someone who can` });
                if (!(await slotFree(tid))) return send(res, 409, { error: 'this workspace is running as many steps as it allows — merge once one finishes' });
                await recordAutoApproval(tid, wid).catch(() => undefined);   // a gate the workspace auto-approved names its commit too
                let r: { merged?: boolean } | null;
                try { r = await prOnGithub(tid, wid, 'merge'); }
                catch (e: any) { return send(res, 409, { error: `GitHub did not merge it: ${String(e?.message || e).slice(0, 300)}` }); }
                if (!r?.merged) return send(res, 409, { error: 'GitHub did not merge it — open the pull request to see why' });
                await audit(tid, auth.user, 'workitem.merged', wid, { title: wi.title, text: `pull request #${prOf(engine.deploy.prUrl)!.number} merged from Sliploop` });
                // It IS merged now. If the step cannot start this moment (the workspace filled up), the merge waits to be recorded.
                if (!(await runStep(tid, wid, { type: 'merged', by: auth.user.email, note: 'merged from Sliploop' }))) await holdGithubPr(tid, wid, { kind: 'merged', login: auth.user.githubLogin || '', ghId: auth.user.githubId || 0, at: new Date().toISOString(), asUser: auth.user.email });
                return send(res, 202, { ok: true, merged: true });
            }
            // Run when cheap → run now: this item stops waiting for off-peak hours (from now on), and its waiting step starts.
            if (m === 'POST' && sub === 'work-items' && seg[4] && seg[5] === 'run-now') {
                const wid = seg[4], wi = await ctx.getWorkItem(wid);
                if (!wi) return send(res, 404, { error: 'work item not found' });
                const sub0 = await submitterOf(tid, wi);
                if (!(['owner', 'admin', 'manager'].includes(claims.role) || sub0 === auth.user.id || sub0 === auth.user.email)) return send(res, 403, { error: 'only the person who started this work item, or a workspace owner, admin or approvals manager, can do that' });
                await docMutate<WiMeta>(store, tid, META_DOC, wid, (cur) => ({ ...(cur || { source: 'web' }), cheap: false }));
                const q = await store.docGet<{ at: string; notBefore?: string; action?: RunAction }>(PLATFORM, QUEUED_DOC, `${tid}_${wid}`);
                await audit(tid, auth.user, 'workitem.run_now', wid, { title: wi.title });
                if (q?.notBefore) { await store.docPut(PLATFORM, QUEUED_DOC, `${tid}_${wid}`, { tenantId: tid, workItemId: wid, at: q.at, ...(q.action ? { action: q.action } : {}) }); void startQueued(tid); }
                return send(res, 200, { ok: true });
            }
            // Update the pull request's branch from its base (GitHub's "Update branch") — by whoever decides the merge.
            if (m === 'POST' && sub === 'work-items' && seg[4] && seg[5] === 'update-pr') {
                const wid = seg[4], wi = await ctx.getWorkItem(wid);
                if (!wi) return send(res, 404, { error: 'work item not found' });
                const engine = await store.docGet<any>(tid, ENGINE_DOC, wid);
                const kind = String(engine?.gate?.kind || '');
                if (!(engine?.status?.state === 'awaiting_gate' && (kind === 'pr_approval' || kind === 'merge_confirmation'))) return send(res, 409, { error: 'the pull request can be updated while it waits for review or merge' });
                if ((await store.docGet<WiMeta>(tid, META_DOC, wid))?.closed) return send(res, 409, { error: 'this work item is closed — reopen it to continue' });
                if ((await ctx.listRuns()).some((r) => r.workItemId === wid && (r.state === 'running' || r.state === 'queued'))) return send(res, 409, { error: 'a step is running for this work item — wait for it to finish' });
                const rule = await gateRule(tid, { id: auth.user.id, role: claims.role }, 'merge_confirmation', await governanceOf(tid), { wid, repoId: wi.repoId });
                if (!rule.allowed) return send(res, 403, { error: `updating it is for ${rule.who}` });
                try { await prOnGithub(tid, wid, 'updateBranch'); }
                catch (e: any) { const msg = String(e?.message || e); return send(res, 409, { error: /no new commits|up to date/i.test(msg) ? 'it is already up to date with its base' : `GitHub did not update it: ${msg.slice(0, 300)}` }); }
                await audit(tid, auth.user, 'workitem.pr_updated', wid, { title: wi.title, text: `pull request #${prOf(engine.deploy?.prUrl)?.number} updated from its base` });
                return send(res, 200, { ok: true, note: 'Updated from its base. Its checks run again — merge once they pass.' });
            }
            // POST /work-items/:wid/{gate|answer|message|revise|defer} → a human acts on the pipeline. Each
            // starts ONE more step in a fresh sandbox, which runs until the next gate / question / end.
            if (m === 'POST' && sub === 'work-items' && seg[4] && ['gate', 'answer', 'message', 'revise', 'defer', 'ci-fix', 'ci-followup'].includes(seg[5] || '')) {
                const wid = seg[4]; let verb = seg[5]!;
                const wi = await ctx.getWorkItem(wid);
                if (!wi) return send(res, 404, { error: 'work item not found' });
                if ((await store.docGet<WiMeta>(tid, META_DOC, wid))?.closed) return send(res, 409, { error: 'this work item is closed — reopen it to continue' });
                const b = await readJson(req);
                const engine = await store.docGet<any>(tid, ENGINE_DOC, wid);
                if (!engine) throw new BadRequest('this work item has not produced any state yet');
                const all = await ctx.listRuns();
                if (all.some((r) => r.workItemId === wid && (r.state === 'running' || r.state === 'queued'))) return send(res, 409, { error: 'a step is already running for this work item — wait for it to finish' });
                // While its release deploys or is measured, the work item's state belongs to the release: re-running a stage
                // now would race it. (Gates the release opens are decided as usual.)
                if (verb !== 'gate' && releaseStatusOf(engine)) return send(res, 409, { error: releaseStatusOf(engine) !== 'measuring' ? 'this change is being deployed and verified — wait for the release to finish (or roll it back from the Release tab)' : 'this release is being measured — wait for the Analytics result' });
                const by = auth.user.email;
                const st = String(engine.status?.state || '');
                let action: RunAction; let detail: Record<string, unknown> = {};
                // "Fix the CI failure": read what failed on the pull request and send the build stage back with it.
                // It is a revise in every respect — same permissions, same checks — with the CI log as the instruction.
                // "Fix the failing tests separately": the failure is not this change's doing (it fails on the default branch
                // too). Open ONE new work item, on the default branch, to fix those tests — this one is left as it is.
                if (verb === 'ci-followup') {
                    const repo = wi ? await ctx.getRepo(wi.repoId) : null;
                    const prUrl = String(summarize(engine, []).prUrl || '');
                    if (!repo || !prUrl) throw new BadRequest('this work item has no pull request yet');
                    const meta = (await store.docGet<WiMeta>(tid, META_DOC, wid)) || { source: 'web' };
                    if (meta.ciFollowup && (await ctx.getWorkItem(meta.ciFollowup))) return send(res, 200, { workItemId: meta.ciFollowup, existing: true });
                    const ci = await ciOf(tid, wid, repo, prUrl);
                    if (!ci || ci.state !== 'failing') throw new BadRequest('CI is not failing on the pull request');
                    const facts = await ciFailureFacts(tid, repo, ci);
                    const raw = [`CI is failing on ${repo.fullName}, and the failures are not caused by the change in pull request #${/\/pull\/(\d+)/.exec(prUrl)?.[1]} ("${wi!.title}") — the same tests fail without it.`, '',
                        ...facts, '',
                        `Goal: these tests pass on ${repo.defaultBranch} because their root cause is fixed.`].join('\n').slice(0, 7900);
                    // HOW to work is standing guidance for every stage — not part of the request, where each sentence would become
                    // a requirement the Fix stage must "prove" (it cannot show a full-suite run or a branch name; Testing runs the suite).
                    const guidance = [`This work item fixes tests that already fail on ${repo.defaultBranch}; it starts from ${repo.defaultBranch}.`,
                        'Reproduce the failures first, then find the root cause; make the smallest change that fixes it for the right reason.',
                        'Never skip, disable or loosen a test to make it pass. If a test itself is wrong rather than the code, say why before changing it.',
                        'Say in your output which tests you ran and their result.'].join(' ');
                    const failing = ci.failing.map((f) => f.name).join(', ');
                    const nw = await openWork(tid, auth.user, { repo, title: `Fix tests already failing on ${repo.defaultBranch} (${failing})`.slice(0, 120), rawRequest: raw, guidance, cheap: false, source: 'ci',
                        signal: { kind: 'ci_failure', title: `${failing} failing on ${repo.fullName}`, detail: `Found on pull request for "${wi!.title}"`, source: 'GitHub Actions', link: ci.failing[0]?.url || prUrl },
                        detail: { from: wid } });
                    await docMutate<WiMeta>(store, tid, META_DOC, wid, (now) => ({ ...(now || meta), ciFollowup: nw.id }));
                    return send(res, 202, { workItemId: nw.id });
                }
                const fromCi = verb === 'ci-fix';
                let ciProposal: (() => Promise<void>) | null = null;   // proposed only once the fix is actually allowed to start
                if (verb === 'ci-fix') {
                    const repo = wi ? await ctx.getRepo(wi.repoId) : null;
                    const prUrl = String(summarize(engine, []).prUrl || '');
                    if (!repo || !prUrl) throw new BadRequest('this work item has no pull request yet');
                    ciCache.delete(`${tid}/${wid}/${/\/pull\/(\d+)/.exec(prUrl)?.[1]}`);
                    const ci = await ciOf(tid, wid, repo, prUrl);
                    if (!ci || ci.state !== 'failing') throw new BadRequest(ci?.state === 'running' ? 'CI is still running on the pull request — wait for it to finish' : 'CI is not failing on the pull request');
                    const path = pathOf(engine), stage = path.includes('fix') && !path.includes('dev') ? 'fix' : 'dev';
                    b.stage = stage; b.text = await ciFailureBrief(tid, repo, prUrl, ci); verb = 'revise';
                    // What CI caught once is worth checking for next time: proposed (never active until someone approves) for this
                    // repository's build stage, so later work items run that check before they open a pull request.
                    ciProposal = async () => {
                        const facts = (await ciFailureFacts(tid, repo, ci)).filter(Boolean);
                        const names = ci.failing.map((f) => f.name).slice(0, 3).join(', ');
                        const fact = String(facts.find((x) => !/^(CI|The )/.test(x)) || facts[0] || '').replace(/\s+/g, ' ').slice(0, 160);
                        await createMemory(store, tid, { level: 'stage', scopeId: repo.id, stage, kind: 'lesson', text: `CI check "${names}" failed on a pull request here${fact ? ` (${fact})` : ''} — run it locally before opening the PR.`, source: { type: 'ci', workItemId: wid }, by: auth.user.email, byId: auth.user.id, active: false, redact: true })
                            .then((r) => { if (!r.duplicate) return audit(tid, auth.user, 'memory.proposed', r.memory.id, { name: r.memory.text.slice(0, 120), level: 'stage', from: 'ci' }); });
                    };
                }
                if ((verb === 'message' || verb === 'revise') && st === 'awaiting_gate' && engine.gate) {
                    // A message re-runs the stage and reopens its gate (wiping approvals already given); a revise can resume
                    // the pipeline past it. On a restricted gate both are decisions, so they belong to whoever decides it.
                    const rule = await gateRule(tid, { id: auth.user.id, role: claims.role }, String(engine.gate.kind), await governanceOf(tid), { wid, repoId: wi?.repoId });
                    if (rule.restricted && !rule.allowed) return send(res, 403, { error: `this work item is waiting at a gate decided by ${rule.who} — only they can send it back or re-run a stage now` });
                }
                if (verb === 'gate') {
                    publicBase(req);
                    const gStage = String(engine.status?.stage || '');
                    const r = await gateDecision(tid, auth.user, wid, b.decision, b.note);
                    if (r.status < 300 && b.decision === 'reject') await learnFromFeedback(tid, auth.user, wi!, gStage, str(b.note, 2000), 'gate');
                    return send(res, r.status, r.body);
                } else if (verb === 'answer') {
                    if (st !== 'awaiting_input') throw new BadRequest('the pipeline is not waiting for an answer');
                    const answers = (Array.isArray(b.answers) ? b.answers : []).map((x: unknown) => str(x, 4000)).filter(Boolean);
                    if (!answers.length) throw new BadRequest('write at least one answer');
                    action = { type: 'answer', answers, by }; detail = { stage: engine.status.stage, answers: answers.length };
                } else if (verb === 'message') {
                    const text = str(b.text, 8000);
                    if (text.length < 2) throw new BadRequest('write a message');
                    await addAttachments(tid, wid, b.attachmentIds);
                    action = { type: 'message', text, by }; detail = { stage: engine.status.stage, text: text.slice(0, 300) };
                } else if (verb === 'revise') {
                    const stage = str(b.stage, 40), text = str(b.text, 8000) || 'Re-run this stage.';
                    if (!/^[a-z_]{2,20}$/.test(stage)) throw new BadRequest('choose a stage to revise');
                    if (!stagesReached(engine).includes(stage)) throw new BadRequest('that stage has not run yet');
                    // A revise resumes AT the chosen stage and runs forward. It must never carry the work past a gated stage
                    // whose current output nobody approved (it was rejected, or rewritten since) — whoever asks, and whatever
                    // state the item is in. The way past a gate is the gate.
                    const unapproved = GATED_OUTPUT.find(([g, field]) => STAGE_ORDER.indexOf(g) < STAGE_ORDER.indexOf(stage) && engine[field] && !engine[field].approvedBy);
                    if (unapproved) return send(res, 409, { error: `the ${unapproved[2]} has not been approved since it last changed — revise "${unapproved[0]}" (it stops at its gate again) or get it approved first` });
                    await addAttachments(tid, wid, b.attachmentIds);
                    action = { type: 'revise', stage, text, by }; detail = { stage, text: text.slice(0, 300) };
                } else {
                    // One requirement (reqId) or several at once (reqIds), with one reason.
                    const ids = [...new Set((Array.isArray(b.reqIds) ? b.reqIds : [b.reqId]).map((x: unknown) => str(x, 20)).filter(Boolean))].slice(0, 100) as string[];
                    const reqId = ids[ids.length - 1] || '', reason = str(b.reason, 2000);
                    if (!ids.length || ids.some((id) => !(engine.requirements || []).some((r: any) => r.id === id))) throw new BadRequest('unknown requirement');
                    if (reason.length < 5) throw new BadRequest('say why this requirement is being deferred');
                    if (adminOnly()) return;   // dropping a must-have is an owner/admin decision
                    if (st === 'awaiting_gate' && engine.gate) { const rule = await gateRule(tid, { id: auth.user.id, role: claims.role }, String(engine.gate.kind), await governanceOf(tid), { wid, repoId: wi?.repoId }); if (rule.restricted && !rule.allowed) return send(res, 403, { error: `this gate is decided by ${rule.who}` }); }
                    // A deferral is a note on the requirement — recorded HERE, at once. A pipeline step (a sandbox) is started only
                    // when it clears the last uncovered must-have on an open coverage gate, i.e. when the work actually moves on.
                    const stage = String(engine.status?.stage || '');
                    const unmetAfter = (engine.gate?.kind === 'coverage_review' ? (engine.coverage?.[stage]?.unmet || []) : [])
                        .filter((id: string) => { const r = (engine.requirements || []).find((x: any) => x.id === id); return r && r.mustHave && !r.deferral && !ids.includes(id); });
                    const advances = engine.gate?.kind === 'coverage_review' && st === 'awaiting_gate' && unmetAfter.length === 0;
                    const direct = advances ? ids.slice(0, -1) : ids;   // the last one goes through the step that advances
                    if (direct.length) {
                        const at = new Date().toISOString();
                        await docMutate<any>(store, tid, ENGINE_DOC, wid, (cur) => cur ? { ...cur,
                            requirements: (cur.requirements || []).map((r: any) => direct.includes(r.id) && !r.deferral ? { ...r, deferral: { approvedBy: by, reason, at } } : r),
                            // and off the gate's "not covered" list, so the count on screen goes down as people defer
                            ...(cur.coverage?.[stage] ? { coverage: { ...cur.coverage, [stage]: { ...cur.coverage[stage], unmet: (cur.coverage[stage].unmet || []).filter((id: string) => !direct.includes(id)) } } } : {}) } : undefined);
                        await audit(tid, auth.user, 'workitem.defer', wid, { title: wi!.title, reqIds: direct, reason: reason.slice(0, 300) });
                    }
                    if (!advances) return send(res, 200, { ok: true, action: 'defer', deferred: direct, remaining: unmetAfter.length });
                    action = { type: 'defer', reqId, reason, by }; detail = { reqId, reason: reason.slice(0, 300) };
                }
                const cfgRow = (await store.getConfigRow(tid))?.overrides || {};
                const cap = Math.min(Number((cfgRow as any).maxConcurrentRuns) || 2, await concurrencyMax(tid));
                if (all.filter((r) => r.state === 'running' || r.state === 'queued').length >= cap) return send(res, 409, { error: `this workspace is already running ${cap} pipeline step(s) — wait for one to finish` });
                await audit(tid, auth.user, `workitem.${verb}`, wid, { title: wi.title, ...detail });
                // Remembered BEFORE the step starts, so the step it triggers is already given the note.
                if (action.type === 'revise' && !fromCi && st === 'awaiting_gate') await learnFromFeedback(tid, auth.user, wi!, action.stage, action.text, 'revise');
                if (action.type === 'message' && st === 'awaiting_gate') await learnFromFeedback(tid, auth.user, wi!, String(engine.status?.stage || ''), action.text, 'message');
                publicBase(req); const startedNow = await runStep(tid, wid, action);
                // Request changes at the pull request → said on the pull request too.
                if (action.type === 'message' && st === 'awaiting_gate' && ['pr_approval', 'merge_confirmation'].includes(String(engine.gate?.kind))) tellPr(tid, wid, 'comment', `Changes requested in Sliploop by ${auth.user.name || auth.user.email}:\n\n${action.text.slice(0, 4000)}`);
                if (ciProposal && startedNow) await (ciProposal as () => Promise<void>)().catch(() => undefined);   // only when the fix really started; a nicety, never fails it
                return send(res, 202, { ok: true, action: action.type });
            }
            // POST /work-items → create + dispatch ASYNC; return 202 + workItemId
            if (m === 'POST' && sub === 'work-items' && seg[4]) return send(res, 404, { error: 'unknown action for a work item' });
            if (m === 'POST' && sub === 'work-items') {
                const b = await readJson(req);
                const rawRequest = str(b.rawRequest, 20_000);
                if (rawRequest.length < 10) throw new BadRequest('describe the change in a sentence or two');
                const repo = await ctx.getRepo(str(b.repoId, 100));
                if (!repo) throw new BadRequest('connect a repository first');
                if (await ctx.isRepoRemoved(repo.id)) throw new BadRequest(`${repo.fullName} was removed from this workspace — connect it again in Settings → Repositories first`);
                publicBase(req);
                // "Start anywhere": this item brings its own PRD/design, or its own code on a branch.
                const pkgId = str(b.lifecyclePackage, 40), pkg = pkgId ? PACKAGES[pkgId] : undefined;
                if (pkgId && !pkg?.entry) throw new BadRequest('unknown lifecycle package for a work item');
                const startBranch = str(b.startBranch, 200);
                if (pkg) {
                    // These skip the PRD/design gates. Where those gates are restricted, only someone who could approve them may skip them.
                    const gov = await governanceOf(tid);
                    for (const kind of ['prd_approval', 'design_approval']) {
                        const rule = await gateRule(tid, { id: auth.user.id, role: claims.role }, kind, gov, { repoId: repo.id });
                        if (rule.restricted && !rule.allowed) return send(res, 403, { error: `this package skips the ${kind === 'prd_approval' ? 'PRD' : 'design'} gate, which is decided by ${rule.who} here — ask one of them to start it` });
                        // Skipping the gate is one person approving their own work. Where this workspace asks for more than that, it cannot be skipped.
                        const others = rule.restricted && (gov.approvalsRequired > 1 || (gov.blockSelfApproval && (await ctx.listUsers()).filter((x) => !x.disabled).length > 1));
                        if (others) return send(res, 403, { error: `this package skips the ${kind === 'prd_approval' ? 'PRD' : 'design'} gate, but this workspace requires ${gov.approvalsRequired > 1 ? `${gov.approvalsRequired} approvals` : 'someone other than the submitter to approve'} there — start it as ordinary work so the gate is decided properly` });
                    }
                    if (pkg.entry === 'code' && !startBranch) throw new BadRequest('name the branch your code is on');
                    if (pkg.entry === 'prd' && rawRequest.length < 200 && !(Array.isArray(b.attachmentIds) && b.attachmentIds.length)) throw new BadRequest('paste your PRD into the request, or attach it');
                }
                if (startBranch && (!/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,200}$/.test(startBranch) || startBranch.includes('..'))) throw new BadRequest('that is not a valid branch name');
                if (startBranch && pkg?.entry !== 'code') throw new BadRequest('a starting branch needs the "Code → production" package');
                const wi = await openWork(tid, auth.user, { repo, title: str(b.title, 120) || rawRequest.slice(0, 60), rawRequest, guidance: pkg?.brief, source: 'web', attachmentIds: b.attachmentIds, cheap: b.whenCheap === true,
                    workflow: pkg?.workflow, startBranch: startBranch || undefined, detail: pkg ? { name: pkg.label } : undefined });
                return send(res, 202, { workItemId: wi.id, status: 'dispatched', poll: `/v1/tenants/${tid}/work-items/${wi.id}/runs` });
            }
            // GET /work-items/:wid/runs → the runs for a work item (state, prUrl, cost)
            if (m === 'GET' && sub === 'work-items' && seg[4] && seg[5] === 'runs') {
                const runs = (await ctx.listRuns()).filter((r) => r.workItemId === seg[4]).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
                return send(res, 200, { runs });
            }
            // GET /runs/:rid/events → the run's event trail (set ?stream=1 for SSE)
            if (m === 'GET' && sub === 'runs' && seg[4] && seg[5] === 'events') {
                const rid = seg[4];
                if (!(await ctx.getRun(rid).catch(() => null))) return send(res, 404, { error: 'run not found' });
                if (u.searchParams.get('stream') === '1') {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
                    // ?after=<seq> — the page already has everything up to that event (it loaded a snapshot),
                    // so only newer ones are streamed.
                    const after = Number(u.searchParams.get('after') ?? -1);
                    let lastSeq = Number.isFinite(after) ? after : -1, busy = false, closed = false;
                    const tick = setInterval(async () => {
                        if (busy || closed) return; busy = true;
                        try {
                            const evs = await ctx.listEvents(rid);
                            let wrote = false;
                            for (const e of evs) if (e.seq > lastSeq) { res.write(`data: ${JSON.stringify(e)}\n\n`); lastSeq = e.seq; wrote = true; }
                            if (!wrote) res.write(': keep-alive\n\n');
                            if (evs.some((e) => e.type === 'run.finished' || e.type === 'run.error')) { closed = true; clearInterval(tick); res.end(); }
                        } catch { /* transient store error — try again next tick */ } finally { busy = false; }
                    }, 1000);
                    req.on('close', () => { closed = true; clearInterval(tick); });
                    return;
                }
                return send(res, 200, { events: await ctx.listEvents(rid) });
            }
            if (m === 'GET' && sub === 'runs' && seg[4]) { const r = await ctx.getRun(seg[4]); return r ? send(res, 200, r) : send(res, 404, { error: 'run not found' }); }
        }
        return send(res, 404, { error: `no route: ${m} ${p}` });
    }

    // ── governance, audit, work-item summaries ──────────────────────────────────────────────────────────
    // ── one way in for every work item, whatever surface it came from ─────────────────────────────────
    type Actor = Pick<User, 'id' | 'email' | 'role'> | { id: string; email: string; role: string };
    interface WiMeta { /** run its steps only when the model is cheapest (off-peak) */ cheap?: boolean; source: string; signal?: Record<string, unknown> | null; product?: Record<string, unknown> | null; attachments?: Array<{ id: string; name: string; mimeType: string; size: number }>; workflow?: Record<string, unknown>; gateGroups?: Record<string, string[]>; ciFollowup?: string; lastActionBy?: string; lastActionAt?: string; closed?: { by: string; at: string; reason?: string } | null; startBranch?: string; guidance?: string; submittedBy?: string }
    async function attachRefs(tid: string, ids: unknown): Promise<NonNullable<WiMeta['attachments']>> {
        const out: NonNullable<WiMeta['attachments']> = [];
        for (const id of (Array.isArray(ids) ? ids : []).slice(0, 8)) {
            const a = typeof id === 'string' && /^att_[a-z0-9_]{6,40}$/.test(id) ? await store.docGet<{ id: string; name: string; mimeType: string; size: number }>(tid, ATTACH_DOC, id) : null;
            if (a) out.push({ id: a.id, name: a.name, mimeType: a.mimeType, size: a.size });
        }
        return out;
    }
    async function addAttachments(tid: string, wid: string, ids: unknown): Promise<void> {
        const add = await attachRefs(tid, ids);
        if (!add.length) return;
        await docMutate<WiMeta>(store, tid, META_DOC, wid, (cur) => {
            const meta = cur || { source: 'web' };
            const have = meta.attachments || [];
            return { ...meta, attachments: [...have, ...add.filter((a) => !have.some((h) => h.id === a.id))].slice(-8) };
        });
    }
    async function openWork(tid: string, actor: Actor, o: { repo: { id: string }; title?: string; rawRequest: string; cheap?: boolean; source: string; signal?: WiMeta['signal']; product?: WiMeta['product']; attachmentIds?: unknown; workflow?: Record<string, unknown>; startBranch?: string; guidance?: string; submittedBy?: string; detail?: Record<string, unknown> }) {
        if ((await planOf(tid)).plan === 'free') {
            const since = new Date(Date.now() - 86400e3).toISOString();
            const today = (await ctxFor(tid).listWorkItems({ limit: 200 })).items.filter((w) => w.createdAt > since).length;
            if (today >= FREE_RUNS_PER_DAY()) throw new BadRequest(`the free plan starts up to ${FREE_RUNS_PER_DAY()} work items a day — this workspace has reached that. Upgrade in Settings → Billing, or try again tomorrow`);
        }
        const wi = await ctxFor(tid).createWorkItem({ repoId: o.repo.id, title: (o.title || o.rawRequest.split('\n')[0]).slice(0, 120), rawRequest: o.rawRequest, createdBy: actor.id });
        const meta: WiMeta = { source: o.source, signal: o.signal || null, product: o.product || null, attachments: await attachRefs(tid, o.attachmentIds), workflow: o.workflow, startBranch: o.startBranch, guidance: o.guidance, submittedBy: o.submittedBy };
        // Run when cheap: asked for this item, or automatic work in a workspace that wants that (nobody is waiting on it).
        // (explicit `cheap: false`: a person asked for it now, even if it is labelled automatic work)
        if (o.cheap ?? (['ci', 'signal', 'schedule'].includes(o.source) && (await governanceOf(tid)).cheapAuto)) meta.cheap = true;
        await store.docPut(tid, META_DOC, wi.id, meta);
        await audit(tid, actor as User, 'workitem.submitted', wi.id, { title: wi.title, source: o.source, ...(o.detail || {}), ...(meta.cheap ? { mode: 'when cheap' } : {}) });
        await runStep(tid, wi.id);
        return wi;
    }
    /** Run one step of a work item in the background, then tell the team's channel where it stopped. */
    /** Run one step of a work item in the background. The returned promise resolves as soon as the step EXISTS
     *  (its run row is written) or has definitely not started — so a caller that answers the browser after
     *  awaiting it never leaves the console looking at the state from before the action. */
    /** Resolves once the step has started — or has failed/queued — and says whether it really started. */
    /** A "run when cheap" item waits for off-peak hours (when its model is priced that way): the moment it may start, or null. */
    async function offpeakHold(tid: string, wid: string): Promise<Date | null> {
        if (!(await store.docGet<WiMeta>(tid, META_DOC, wid).catch(() => null))?.cheap) return null;
        if (!(await offpeakPriced(tid))) return null;
        return isPeak() ? nextOffPeak() : null;
    }
    /** Off-peak pricing applies to this workspace's model (DeepSeek, on its own key or the platform's). */
    async function offpeakPriced(tid: string): Promise<boolean> {
        // Same test as dispatch: only MODEL_API_KEY / ANTHROPIC_API_KEY make a step run on the workspace's own key.
        const ownKey = (await ctxFor(tid).listSecrets().catch(() => [])).some((x) => x.name === 'MODEL_API_KEY' || x.name === 'ANTHROPIC_API_KEY');
        if (!ownKey) return platformModelIsDeepseek();   // on the platform's model, whatever provider is configured
        const cfg = await resolveConfig(store, tid).catch(() => null) as any;
        return String(cfg?.modelProvider || 'deepseek').toLowerCase() === 'deepseek' || /deepseek/i.test(String(cfg?.modelBaseURL || ''));   // the engine's default provider is DeepSeek
    }
    async function runStep(tid: string, wid: string, action?: RunAction): Promise<boolean> {
        // Only a new step waits (an item's start, or its next stage starting by itself). A person's decision and a merge
        // recorded from GitHub run at once: someone is waiting on them, and a decision held for hours could be overwritten
        // by a later one or replayed after its approver lost the right to make it.
        const hold = !action || action.type === 'start' ? await offpeakHold(tid, wid) : null;
        if (hold) {
            // Waits in line, with what it was asked to do, until off-peak (the minute sweep starts it then).
            const qKey = `${tid}_${wid}`, was = await store.docGet<{ at: string }>(PLATFORM, QUEUED_DOC, qKey);
            await store.docPut(PLATFORM, QUEUED_DOC, qKey, { tenantId: tid, workItemId: wid, at: was?.at || new Date().toISOString(), notBefore: hold.toISOString() });
            live.publish(tid, 'workitem', wid);
            return false;
        }
        return runStepNow(tid, wid, action);
    }
    function runStepNow(tid: string, wid: string, action?: RunAction): Promise<boolean> {
        let settle!: () => void, started = false; const exists = new Promise<void>((r) => { settle = r; });
        const qKey = `${tid}_${wid}`;
        const onRun = (made: boolean) => { if (!made) return;   // not started: the failure path below answers, after it has recorded why
            started = true; settle(); void store.docDelete(PLATFORM, QUEUED_DOC, qKey).catch(() => undefined); };   // it is running: it has left the line
        dispatchRun(deps, ctxFor(tid), wid, action, onRun).then(async () => { await notifyStopped(tid, wid).catch(() => undefined); await afterStepGithub(tid, wid); await startQueued(tid); }).catch(async (e) => {
            const msg = String(e?.message || e), ctx = ctxFor(tid);
            try {
                if ((!action || action.type === 'start') && /concurrency cap reached/.test(msg)) {
                    // The workspace is at its limit: wait in line, keeping the place it already had if it was waiting.
                    const was = await store.docGet<{ at: string }>(PLATFORM, QUEUED_DOC, qKey);
                    await store.docPut(PLATFORM, QUEUED_DOC, qKey, { tenantId: tid, workItemId: wid, at: was?.at || new Date().toISOString() });
                    settle(); void startQueued(tid);   // a slot may have freed while this was being written
                    return;
                }
                // Another step of this work item is already running (a double click, two tabs): that is not a failure
                // of the work item, and recording one would sit a phantom run on top of the live one.
                if (!/already running/.test(msg)) {
                    // It never became a run. Record one, so the work item shows as failed with the reason instead of "starting" forever.
                    const run = await ctx.createRun({ workItemId: wid, state: 'failed', costTokens: 0, action: action?.type || 'start' });
                    await ctx.appendEvent({ runId: run.id, seq: 0, ts: new Date().toISOString(), type: 'run.error', payload: { error: msg.slice(0, 500) } });
                    await store.docDelete(PLATFORM, QUEUED_DOC, qKey).catch(() => undefined);   // it will never start by waiting
                }
            } catch (e2: any) { console.error(`[run] ${wid} could not record its failure:`, e2?.message || e2); }
            console.error(`[run] ${wid} ${action?.type || 'start'} failed:`, msg);
            settle(); void startQueued(tid);
        });
        return Promise.race([exists, new Promise<void>((r) => setTimeout(r, 5000).unref())]).then(() => started);
    }
    /** Start the work item that has waited longest behind the concurrency cap — if the workspace has a free slot.
     *  Called when a step finishes, when something is queued, and from the minute ticker (so a restart, or a step
     *  that ended on an error path, cannot strand the queue). One at a time per workspace. */
    const draining = new Set<string>();
    async function startQueued(tid: string): Promise<void> {
        if (shuttingDown) return;   // the new process will
        if (draining.has(tid)) return;
        draining.add(tid);
        try {
            await drainHeldGithub(tid).catch((e) => console.error('[github-pr] held events:', e?.message || e));   // a merge or review from GitHub waiting for room
            const waiting = (await store.docList<{ tenantId: string; workItemId: string; at: string; notBefore?: string; action?: RunAction }>(PLATFORM, QUEUED_DOC, { limit: 1000 })).filter((x) => x.data.tenantId === tid && (!x.data.notBefore || Date.parse(x.data.notBefore) <= Date.now())).sort((a, b) => (a.data.at < b.data.at ? -1 : 1));
            if (!waiting.length) return;
            const ctx = ctxFor(tid);
            const cap = Math.min(Number(((await store.getConfigRow(tid))?.overrides as any)?.maxConcurrentRuns) || 2, await concurrencyMax(tid));
            if ((await ctx.listRuns()).filter((r) => r.state === 'running' || r.state === 'queued').length >= cap) return;   // still full: stay in line
            const runsNow = await ctx.listRuns();
            for (const w of waiting) {
                // An entry for an item that already has a run is stale (its removal failed, or it was re-added by a
                // duplicate request). Starting it again would restart its pipeline: drop the entry and look at the next.
                if (runsNow.some((r) => r.workItemId === w.data.workItemId && (r.state === 'running' || r.state === 'queued' || r.createdAt >= w.data.at))) { await store.docDelete(PLATFORM, QUEUED_DOC, w.key); continue; }   // stale only if a step is live or began after it joined the line (an old failed run is why it is waiting)
                const ran = await runStep(tid, w.data.workItemId, w.data.action);   // it stays in line (same place) until its run actually exists — with what it was asked to do
                // Held for off-peak instead (a cheap item that waited for a slot into peak hours): the slot is still free.
                if (!ran && Date.parse((await store.docGet<{ notBefore?: string }>(PLATFORM, QUEUED_DOC, w.key))?.notBefore || '') > Date.now()) continue;
                break;
            }
        } catch (e: any) { console.error('[run] could not start queued work:', e?.message || e); }
        finally { draining.delete(tid); }
    }
    /** GitHub events whose handling failed (a database hiccup): tried again, a few times. */
    async function retryGithubEvents(): Promise<void> {
        for (const d of await store.docList<{ event: string; ev: any; tries: number }>(PLATFORM, 'gh_retry', { limit: 50 }).catch(() => [])) {
            try {
                await onGithubPr(d.data.event, d.data.ev);
                if (!d.key.startsWith('r')) await store.docPut(PLATFORM, 'gh_delivery', d.key, { at: new Date().toISOString() });
                await store.docDelete(PLATFORM, 'gh_retry', d.key);
            } catch (e: any) {
                if ((d.data.tries || 0) >= 5) { console.error(`[github-pr] giving up on ${d.data.event} ${d.key}:`, e?.message || e); await store.docDelete(PLATFORM, 'gh_retry', d.key).catch(() => undefined); }
                else await store.docPut(PLATFORM, 'gh_retry', d.key, { ...d.data, tries: (d.data.tries || 0) + 1 }).catch(() => undefined);
            }
        }
    }
    async function sweepQueued(): Promise<void> {
        if (shuttingDown) return;
        await retryGithubEvents().catch(() => undefined);
        const tids = new Set([...(await store.docList<{ tenantId: string }>(PLATFORM, QUEUED_DOC, { limit: 1000 })).map((x) => x.data.tenantId), ...(await store.docList(PLATFORM, 'gh_pending_t', { limit: 1000 }).catch(() => [])).map((x) => x.key)]);
        for (const tid of tids) await startQueued(tid);
    }
    /** A repository was just connected: build its context index shortly (onboarding saves the access token in the
     *  very next request). If this attempt cannot run, the first work item builds it instead. */
    function indexSoon<R extends { id: string }>(tid: string, repo: R): R {
        if (process.env.AIDLC_INDEX_ON_CONNECT === '0') return repo;
        setTimeout(() => { void indexRepo(deps, ctxFor(tid), repo.id).then((r) => { if (!r.ok) console.error('[context] index on connect failed:', r.error); }).catch(() => undefined); }, 2500).unref();
        return repo;
    }
    /** The repositories this workspace may connect on an installation: those its connecting GitHub user can push to.
     *  null = connected before this rule existed (no record) — left as it was. */
    async function writableRepos(tid: string, installationGhId: number): Promise<Set<string> | null> {
        const d = await store.docGet<{ repos: string[] }>(tid, GH_ACCESS_DOC, String(installationGhId));
        return d ? new Set(d.repos) : null;
    }
    /** The trigger API's core, shared by REST, the CLI, Slack, MCP, signals and Analytics. */
    async function startRun(tid: string, actor: Actor, o: { intent: string; repo?: string; repoId?: string; title?: string; source: string; signal?: WiMeta['signal']; product?: WiMeta['product']; workflow?: Record<string, unknown> }) {
        const intent = (o.intent || '').trim();
        if (intent.length < 10) throw new BadRequest('"intent" is required: describe the change in a sentence or two');
        const ctx = ctxFor(tid);
        const repos = (await ctx.listRepos()).sort((a, b2) => (a.createdAt < b2.createdAt ? 1 : -1));
        const want = (o.repo || '').toLowerCase();
        const repo = o.repoId ? repos.find((r) => r.id === o.repoId) : want ? repos.find((r) => r.fullName.toLowerCase() === want || r.fullName.toLowerCase().endsWith(`/${want}`)) : repos[0];
        if (!repo) throw new BadRequest(want ? `repository "${want}" is not connected to this workspace` : 'connect a repository first');
        const wi = await openWork(tid, actor, { repo, title: o.title || intent.split('\n')[0].slice(0, 80), rawRequest: intent, source: o.source, signal: o.signal, product: o.product, workflow: o.workflow });
        return { id: wi.id, title: wi.title, repo: repo.fullName, url: `${lastBase}/app/work/${wi.id}` };
    }
    async function runStatus(tid: string, wid: string, base: string, allRuns?: Run[]) {
        const ctx = ctxFor(tid), wi = await ctx.getWorkItem(wid);
        if (!wi) return null;
        const mine = (allRuns || await ctx.listRuns()).filter((r) => r.workItemId === wi.id).sort((a, b2) => (a.createdAt < b2.createdAt ? 1 : -1));
        const sum = summarize(await store.docGet<any>(tid, ENGINE_DOC, wi.id), mine);
        if ((await store.docGet<WiMeta>(tid, META_DOC, wi.id).catch(() => null))?.closed && sum.status !== 'running') sum.status = 'closed';
        return { id: wi.id, title: wi.title, status: sum.status, stage: sum.stage, gate: sum.gate, prUrl: sum.prUrl, costTokens: sum.costTokens, url: `${base}/app/work/${wi.id}` };
    }

    /** Decide an open gate as `actor`. Every surface (console, Slack, Teams) goes through this, so the role
     *  check, self-approval block, multi-approver count and audit entry are identical everywhere. */
    async function gateDecision(tid: string, actor: User, wid: string, decisionRaw: unknown, noteRaw: unknown, o: { fromGithub?: boolean; sha?: string } = {}): Promise<{ status: number; body: any }> {
        const ctx = ctxFor(tid), wi = await ctx.getWorkItem(wid);
        if (!wi) return { status: 404, body: { error: 'work item not found' } };
        const engine = await store.docGet<any>(tid, ENGINE_DOC, wid);
        if (!engine) return { status: 400, body: { error: 'this work item has not produced any state yet' } };
        const all = await ctx.listRuns();
        if (all.some((r) => r.workItemId === wid && (r.state === 'running' || r.state === 'queued'))) return { status: 409, body: { error: 'a step is already running for this work item — wait for it to finish' } };
        if (String(engine.status?.state || '') !== 'awaiting_gate' || !engine.gate) return { status: 400, body: { error: 'there is no open gate on this work item' } };
        const decision = decisionRaw === 'approve' ? 'approve' : decisionRaw === 'reject' ? 'reject' : null;
        if (!decision) return { status: 400, body: { error: 'decision must be "approve" or "reject"' } };
        if ((await store.docGet<WiMeta>(tid, META_DOC, wid))?.closed) return { status: 409, body: { error: 'this work item is closed — reopen it to continue' } };
        const gov = await governanceOf(tid), kind = String(engine.gate.kind), by = actor.email, note = str(noteRaw, 2000) || undefined;
        const rule = await gateRule(tid, actor, kind, gov, { wid, repoId: wi.repoId });
        if (!rule.allowed) return { status: 403, body: { error: `this gate is decided by ${rule.who}` } };
        const cap = Math.min(Number(((await store.getConfigRow(tid))?.overrides as any)?.maxConcurrentRuns) || 2, await concurrencyMax(tid));
        const busy = all.filter((r) => r.state === 'running' || r.state === 'queued').length >= cap;
        if (decision === 'approve' && rule.restricted) {
            // Self-approval is blocked on the restricted gates once a workspace has someone else to ask. Work
            // started with an API key belongs to whoever created that key.
            const own = await isOwnWork(tid, wi, actor);   // also: started from chat before the chat identity was linked to this person
            if (gov.blockSelfApproval && own && (await ctx.listUsers()).filter((x) => !x.disabled).length > 1) return { status: 403, body: { error: 'you submitted this work item — someone else must approve this gate' } };
            // Multi-level approval: collect distinct approvers until the required number is reached.
            if (gov.approvalsRequired > 1) {
                const key = approvalKey(wid, engine.gate);
                const have = (await store.docGet<{ approvers: string[] }>(tid, APPROVALS_DOC, key))?.approvers || [];
                if (have.includes(by)) return { status: 400, body: { error: 'you have already approved this gate — it needs another approver' } };
                const approvers = [...have, by];
                // The approval that completes the set also starts the step — do not record it if the step cannot start now.
                if (approvers.length >= gov.approvalsRequired && busy) return { status: 409, body: { error: `this workspace is already running ${cap} pipeline step(s) — approve again when one finishes` } };
                await store.docPut(tid, APPROVALS_DOC, key, { approvers });
                if (approvers.length < gov.approvalsRequired) {
                    await audit(tid, actor, 'workitem.gate', wid, { title: wi.title, gate: kind, stage: engine.gate.stage, decision: 'approve', approvals: `${approvers.length} of ${gov.approvalsRequired}` });
                    if (kind === 'pr_approval' && !o.fromGithub) tellPr(tid, wid, 'comment', `Approved in Sliploop by ${actor.name || actor.email} (${approvers.length} of ${gov.approvalsRequired} approvals this workspace requires).`);
                    return { status: 200, body: { ok: true, pending: gov.approvalsRequired - approvers.length, approvers } };
                }
            }
        }
        // Release gates (deploy to production, roll back) are carried out by the control plane, not a pipeline step: the
        // rules above (who decides, no self-approval, several approvers) have already been applied.
        if ((RELEASE_GATES as readonly string[]).includes(kind)) {
            await audit(tid, actor, 'workitem.gate', wid, { title: wi.title, gate: kind, stage: engine.gate.stage, decision, note: note?.slice(0, 500) });
            return release.decide(tid, wid, kind, decision, actor as ReleaseActor, note);
        }
        if (busy) return { status: 409, body: { error: `this workspace is already running ${cap} pipeline step(s) — wait for one to finish` } };
        // "I merged it — confirm" is a claim about GitHub: checked there before it is recorded. Nothing unmerged goes green.
        if (decision === 'approve' && kind === 'merge_confirmation') {
            const st = await prOnGithub(tid, wid, 'check').catch((e: any) => ({ error: String(e?.message || e) }) as any);
            if (!st || st.error) return { status: 409, body: { error: `Sliploop could not confirm the merge on GitHub${st?.error ? `: ${String(st.error).slice(0, 200)}` : ' (no pull request or no GitHub access for this repository)'} — merge it there, or check the connection, then confirm again` } };
            if (!st.merged) return { status: 409, body: { error: `GitHub says pull request #${prOf(engine.deploy?.prUrl)?.number ?? ''} is not merged yet — merge it first (on GitHub, or with "Merge on GitHub now"), then confirm` } };
        }
        await audit(tid, actor, 'workitem.gate', wid, { title: wi.title, gate: kind, stage: engine.gate.stage, decision, note: note?.slice(0, 500) });
        // Approving a pull request that was already merged on GitHub (by someone whose merge could not count as approval)
        // finishes it in one step: approved here, merged there.
        // The commit that was approved — the reviewed one for a GitHub review, the pull request's head now for an approval here —
        // so a later merge from Sliploop merges exactly it (and refuses if more was pushed).
        if (decision === 'approve' && kind === 'pr_approval' && engine.deploy?.prUrl) {
            const head = await prOnGithub(tid, wid, 'head').catch(() => null);
            const sha = o.sha || head?.sha;
            // …and the base it was approved against: where it may be merged, and what "only the base moved" is measured from.
            if (sha && head?.baseRef) await store.docPut(tid, PR_APPROVED_DOC, wid, { sha, prUrl: engine.deploy.prUrl, baseRef: head.baseRef, baseSha: head.baseSha, at: new Date().toISOString() });
            else await store.docDelete(tid, PR_APPROVED_DOC, wid).catch(() => undefined);
        }
        const mergedThere = engine.deploy?.mergedOnGithub && engine.deploy.mergedOnGithub.prUrl === engine.deploy.prUrl ? engine.deploy.mergedOnGithub : null;   // a marker for an earlier pull request does not count
        if (decision === 'approve' && kind === 'pr_approval' && mergedThere) await runStep(tid, wid, { type: 'merged', by, note: `approved here; merged on GitHub by ${mergedThere.by}`, mergedBy: `${mergedThere.by} on GitHub` });
        else await runStep(tid, wid, { type: 'gate', decision, note, by });
        // The pull request hears about it. A rejected change closes it (at the merge gate a "reject" only means "not merged
        // yet", so the pull request stays). An approval from GitHub is already said there: it is only marked ready.
        if (kind === 'pr_approval' && !mergedThere) {
            const name = actor.name || actor.email;
            if (decision === 'reject') { if (!o.fromGithub) tellPr(tid, wid, 'close', `Closed from Sliploop — ${name} rejected this change${note ? `: ${note}` : '.'}`); }
            else tellPr(tid, wid, 'ready', o.fromGithub ? undefined : `Approved in Sliploop by ${name}. It can be merged on GitHub or from Sliploop — either way Sliploop follows.`);
        }
        return { status: 202, body: { ok: true, action: 'gate' } };
    }

    // ── chat (Slack, Teams): one command language, one identity model ──────────────────────────────────
    /** Text from people (titles, errors) inside a chat message: never formatting, mentions or links. */
    function chatEsc(platform: 'slack' | 'teams', t: string): string {
        return platform === 'slack' ? t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\*/g, '\u2217')
            : t.replace(/[\\`*_[\]()#~|<>!]/g, (c) => `\\${c}`);
    }
    /** Our *bold* → Teams **bold**, leaving escaped characters alone; paragraphs for line breaks. */
    const teamsBold = (t: string): string => t.replace(/(\\*)\*/g, (all, bs: string) => (bs.length % 2 ? all : `${bs}**`));
    const teamsMd = (t: string): string => teamsBold(t).replace(/\n/g, '\n\n');
    /** A Slack app manifest with this workspace's URLs filled in: paste it at api.slack.com/apps → Create New App → From a manifest. */
    function slackManifest(base: string, tid: string): string {
        return JSON.stringify({
            display_information: { name: 'Sliploop', description: 'Start and approve Sliploop work from Slack', background_color: '#0b0f14' },
            features: { bot_user: { display_name: 'sliploop', always_online: true }, slash_commands: [{ command: '/sliploop', url: `${base}/integrations/slack/${tid}/command`, description: 'Start work, check status, approve or reject a gate', usage_hint: 'Add a GET /api/health endpoint · status wi_… · approve wi_…', should_escape: false }] },
            oauth_config: { scopes: { bot: ['commands', 'app_mentions:read', 'chat:write', 'incoming-webhook'] } },
            settings: { event_subscriptions: { request_url: `${base}/integrations/slack/${tid}/events`, bot_events: ['app_mention'] }, interactivity: { is_enabled: true, request_url: `${base}/integrations/slack/${tid}/interact` }, org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
        }, null, 2);
    }
    /** A request really from this workspace's Slack app: v0 signature with its signing secret, within 5 minutes. */
    async function slackSigned(tid: string, req: http.IncomingMessage, raw: Buffer): Promise<boolean> {
        const saved = (await store.getTenant(tid)) ? await secrets.get(ctxFor(tid), 'SLACK_SIGNING_SECRET').catch(() => null) : null;
        const secret = saved && saved !== 'disconnected' ? saved : null;
        const ts = String(req.headers['x-slack-request-timestamp'] || ''), sig = String(req.headers['x-slack-signature'] || '');
        if (!secret || !(Math.abs(Date.now() / 1000 - Number(ts)) < 300)) return false;
        return safeEq(sig, 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${ts}:${raw.toString('utf8')}`).digest('hex'));
    }
    /** First time this chat delivery is seen (kept 10 minutes)? */
    async function chatSeen(id: string): Promise<boolean> {
        if (Math.random() < 0.05) void (async () => { const cut = new Date(Date.now() - 10 * 60_000).toISOString(); for (const d of await docListAll<{ at: string }>(store, PLATFORM, 'chat_seen', 5000).catch(() => [])) if (d.data?.at < cut) await store.docDelete(PLATFORM, 'chat_seen', d.key).catch(() => undefined); })();
        return store.docCreate(PLATFORM, 'chat_seen', sha256(id), { at: new Date().toISOString() }).then((ok) => ok !== false).catch(() => true);
    }
    /** Is this work item the actor's own — directly, through an API key they made, or through a chat identity linked to them? */
    async function isOwnWork(tid: string, wi: { id: string; createdBy: string }, actor: { id: string; email?: string }): Promise<boolean> {
        const submitter = await submitterOf(tid, wi);
        if (submitter === actor.id || (actor.email && submitter === actor.email)) return true;
        const cm = /^(slack|teams):(.+)$/.exec(submitter);
        if (!cm) return false;
        if ((await store.docGet<{ userId: string }>(tid, CHATUSERS_DOC, `${cm[1]}:${cm[2]}`).catch(() => null))?.userId === actor.id) return true;
        // Work started before this fix was recorded under the chat display name.
        return (await docListAll<{ userId: string; name?: string }>(store, tid, CHATUSERS_DOC).catch(() => [])).some((x) => x.key.startsWith(`${cm[1]}:`) && x.data?.name === cm[2] && x.data.userId === actor.id);
    }
    // A chat user is a stranger until they LINK: `link` hands them a one-time URL; opening it while signed in
    // binds that chat identity to their Sliploop account. Only a linked identity can decide a gate, and it does
    // so with exactly that account's role.
    async function chatCommand(tid: string, platform: 'slack' | 'teams', ext: { id: string; name: string; team?: string }, textRaw: string, base: string): Promise<string> {
        const text = textRaw.trim(), ctx = ctxFor(tid), e = (t: string) => chatEsc(platform, t);
        const linkedId = ext.id ? (await store.docGet<{ userId: string }>(tid, CHATUSERS_DOC, `${platform}:${ext.id}`))?.userId : undefined;
        const linkedUser = linkedId ? await store.getUser(tid, linkedId) : null;
        const user = linkedUser && !linkedUser.disabled ? linkedUser : null;
        let m: RegExpExecArray | null;
        if (/^link$/i.test(text)) {
            if (!ext.id) return 'I could not tell who you are from this message.';
            if (user) return `You are already linked to ${user.email}.`;
            const code = crypto.randomBytes(18).toString('base64url');
            await store.docPut(PLATFORM, CHATLINKS_DOC, sha256(code), { tenantId: tid, platform, extId: ext.id, extName: ext.name, extTeam: ext.team || '', expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() });
            return `Open this while signed in to Sliploop to link your ${platform === 'slack' ? 'Slack' : 'Teams'} identity (valid 15 minutes, works once):\n${base}/app/settings/account?link=${code}`;
        }
        if ((m = /^status\s+(wi_\S+)$/i.exec(text))) {
            const r = await runStatus(tid, m[1], base);
            return r ? `*${e(r.title)}* — ${r.status.replace(/_/g, ' ')}${r.stage ? ` · ${r.stage}` : ''}${r.gate ? ` · waiting at ${r.gate.kind.replace(/_/g, ' ')}` : ''}\n${r.url}` : 'No work item with that id in this workspace.';
        }
        if ((m = /^(approve|reject)\s+(wi_\S+)(?:\s+([\s\S]+))?$/i.exec(text))) {
            if (!user) return 'To decide a gate from chat, link your identity first: send `link`, open the URL it gives you, then try again.';
            const r = await gateDecision(tid, user, m[2], m[1].toLowerCase(), m[3]);
            if (r.status === 202) return `${m[1].toLowerCase() === 'approve' ? 'Approved' : 'Rejected'} as ${user.email}. The pipeline is continuing.\n${base}/app/work/${m[2]}`;
            if (r.body?.pending) return `Approval recorded as ${user.email} — ${r.body.pending} more approver(s) needed.`;
            if (r.status === 200 && r.body?.held) return `Held as ${user.email} — production is not deployed until someone authorizes it.\n${base}/app/work/${m[2]}`;
            if (r.status === 200 && r.body?.ok) return `${m[1].toLowerCase() === 'approve' ? 'Approved' : 'Rejected'} as ${user.email}.\n${base}/app/work/${m[2]}`;
            if (r.body?.pending) return `Approval recorded as ${user.email} — ${r.body.pending} more approver(s) needed.`;
            return `Not done: ${e(String(r.body?.error || 'the gate could not be decided'))}.`;
        }
        if (text.length < 10) return 'Tell me what to build, e.g. `Add a GET /api/health endpoint with a regression test`. Also: `status wi_…`, `approve wi_…`, `reject wi_… <why>`, `link`.';
        try {
            // A stranger's work is recorded under their stable chat id, so linking later cannot make it "someone else's" at a gate.
            const r = await startRun(tid, user || { id: `${platform}:${ext.id || ext.name}`, email: `${platform}:${ext.name}`, role: 'member' }, { intent: text, source: platform });
            return `Started *${e(r.title)}* on ${e(r.repo)}. It will stop at each gate for a person.\n${r.url}`;
        } catch (err: any) { return `Could not start that: ${e(String(err?.message || 'unknown error'))}`; }
    }

    // ── ticket trackers: label an issue "aidlc" and it becomes a gated run ──────────────────────────────
    async function ticketRun(tid: string, t: { tracker: string; id: string; key: string; title: string; body: string; url?: string; repo?: string }): Promise<string | null> {
        const k = `${t.tracker}:${t.id}`.slice(0, 180);
        if (await store.docGet(tid, TICKETS_DOC, k)) return null;                       // one run per ticket
        await store.docPut(tid, TICKETS_DOC, k, { at: new Date().toISOString(), key: t.key });   // claim before starting
        const link = t.url && /^https:\/\//.test(t.url) ? t.url : undefined;
        let r: Awaited<ReturnType<typeof startRun>>;
        try {
            r = await startRun(tid, { id: `ticket:${t.tracker}`, email: `${t.tracker}:${t.key}`, role: 'automation' }, { repo: t.repo, source: 'ticket', title: `${t.key}: ${t.title}`.slice(0, 120),
                signal: { kind: 'ticket', title: `${t.key} — ${t.title}`, detail: t.body.slice(0, 6000) || '(no description)', source: t.tracker, link },
                intent: [`${t.tracker} ticket ${t.key}: ${t.title}`, link ? `Ticket: ${link}` : '', '', t.body.slice(0, 12000) || '(the ticket has no description — work from its title, and ask if that is not enough)'].filter((x) => x !== '').join('\n') });
        } catch (e) { await store.docDelete(tid, TICKETS_DOC, k); throw e; }   // release the claim: the next webhook for this ticket can try again
        await store.docPut(tid, TICKETS_DOC, k, { at: new Date().toISOString(), key: t.key, workItemId: r.id });
        return r.id;
    }
    /** Atlassian Document Format → plain text (Jira Cloud sends descriptions as a tree). */
    const adfText = (n: any): string => !n ? '' : typeof n === 'string' ? n : n.type === 'text' ? String(n.text || '') : (Array.isArray(n.content) ? n.content.map(adfText).join(n.type === 'paragraph' || n.type === 'doc' || n.type === 'bulletList' || n.type === 'listItem' ? '\n' : '') : '');
    const RUN_LABELS = ['sliploop', 'aidlc'];   // the label that turns a ticket into a run (the old name still works)
    const hasAidlcLabel = (labels: unknown): boolean => Array.isArray(labels) && labels.some((l: any) => RUN_LABELS.includes(String(l?.name ?? l).toLowerCase()));

    // ── plans ──────────────────────────────────────────────────────────────────────────────────────────
    const FREE_RUNS_PER_DAY = () => Math.max(1, Number(process.env.AIDLC_FREE_RUNS_PER_DAY) || 20);
    // Team plan, per workspace (not per seat): ₹4,999 for 30 days, or a 12-month pass at the price of 10. Paid once; never renews by itself.
    const TEAM_PRICE_INR = () => { const raw = String(process.env.AIDLC_TEAM_PLAN_INR ?? '').trim(); if (!raw) return 4999; const n = Number(raw); return Number.isInteger(n) && n >= 1 ? n : 0; };
    const TEAM_YEAR_INR = () => TEAM_PRICE_INR() * 10;
    /** How many steps may run at once: Free up to 3, Team up to 6 (the workspace picks within that; default 2). */
    const concurrencyMax = async (tid: string) => ((await planOf(tid)).plan === 'team' ? 6 : 3);
    async function planOf(tid: string): Promise<{ plan: 'free' | 'team'; until: string | null }> {
        const p = await store.docGet<{ plan: string; until: string }>(tid, SETTINGS_DOC, 'plan');
        return p?.plan === 'team' && Date.parse(p.until) > Date.now() ? { plan: 'team', until: p.until } : { plan: 'free', until: null };
    }

    // ── notifications: tell the team's Slack or Teams channel when a person is needed ─────────────────
    function notifyUrlOk(v: string): boolean {
        let u: URL; try { u = new URL(v); } catch { return false; }
        const extra = (process.env.AIDLC_NOTIFY_ALLOW_HOSTS || '').split(',').map((x) => x.trim()).filter(Boolean);   // tests / self-hosted chat
        if (extra.includes(u.host)) return true;
        return u.protocol === 'https:' && (u.host === 'hooks.slack.com' || /(^|\.)webhook\.office\.com$/.test(u.host) || /\.logic\.azure\.com(:443)?$/.test(u.host) || /\.api\.powerplatform\.com(:443)?$/.test(u.host));
    }
    async function postNotice(tid: string, textOf: string | ((esc: (t: string) => string) => string), link: string, gate?: { wid: string; kind: string; createdAt: string }): Promise<{ ok: boolean; why?: string }> {
        const url = await secrets.get(ctxFor(tid), 'NOTIFY_WEBHOOK_URL').catch(() => null);
        if (!url || !notifyUrlOk(url)) return { ok: false, why: 'no channel is connected' };
        const slack = /slack\.com$/.test(new URL(url).host);
        const text = typeof textOf === 'string' ? textOf : textOf((t) => chatEsc(slack ? 'slack' : 'teams', t));
        // A gate notice carries its decision: Slack buttons decide in place (for a linked person, under the same rules as
        // the console); Teams workflow cards can only open links, so they open the gate in Sliploop ready to confirm.
        const sep = link.includes('?') ? '&' : '?';
        const body = slack ? { text: `${text}\n<${link}|Open in Sliploop>`, ...(gate ? { blocks: [
                { type: 'section', text: { type: 'mrkdwn', text } },
                { type: 'actions', elements: [
                    { type: 'button', action_id: 'sl_gate_approve', style: 'primary', text: { type: 'plain_text', text: 'Approve' }, value: `${gate.wid}|${gate.kind}|${gate.createdAt}` },
                    { type: 'button', action_id: 'sl_gate_reject', style: 'danger', text: { type: 'plain_text', text: 'Reject' }, value: `${gate.wid}|${gate.kind}|${gate.createdAt}`, confirm: { title: { type: 'plain_text', text: 'Reject this gate?' }, text: { type: 'plain_text', text: 'The work goes back; you can add a reason in Sliploop.' }, confirm: { type: 'plain_text', text: 'Reject' }, deny: { type: 'plain_text', text: 'Cancel' } } },
                    { type: 'button', action_id: 'sl_open', text: { type: 'plain_text', text: 'Open in Sliploop' }, url: link }] }] } : {}) }
            : { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
                body: [{ type: 'TextBlock', text: teamsBold(text), wrap: true }],
                actions: gate ? [{ type: 'Action.OpenUrl', title: 'Approve', url: `${link}${sep}gate=approve&gk=${encodeURIComponent(gate.kind)}` }, { type: 'Action.OpenUrl', title: 'Reject', url: `${link}${sep}gate=reject&gk=${encodeURIComponent(gate.kind)}` }, { type: 'Action.OpenUrl', title: 'Open in Sliploop', url: link }]
                    : [{ type: 'Action.OpenUrl', title: 'Open in Sliploop', url: link }] } }] };
        try {
            const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000), redirect: 'error' });
            return r.ok ? { ok: true } : { ok: false, why: `HTTP ${r.status}` };
        } catch (e: any) { return { ok: false, why: e?.name === 'TimeoutError' ? 'timed out' : 'could not reach it' }; }
    }
    async function notifyStopped(tid: string, wid: string): Promise<void> {
        try {
            if (!(await ctxFor(tid).listSecrets()).some((x) => x.name === 'NOTIFY_WEBHOOK_URL')) return;
            const r = await runStatus(tid, wid, lastBase);
            if (!r) return;
            const textOf = (e: (t: string) => string) => r.status === 'awaiting_gate' ? `⏸ *${e(r.title)}* is waiting for a person at the *${String(r.gate?.kind || 'gate').replace(/_/g, ' ')}* gate.${r.gate?.kind === 'pr_approval' && r.prUrl ? ` ${r.prUrl}` : ''}`
                : r.status === 'awaiting_input' ? `❓ *${e(r.title)}* has questions it needs answered before it continues.`
                : r.status === 'failed' ? `✗ *${e(r.title)}* failed at the ${r.stage || 'current'} stage.`
                : r.status === 'measuring' ? `🚀 *${e(r.title)}* is deployed and verified — now measuring its effect in production.`
                : r.status === 'done' ? `✓ *${e(r.title)}* is done.${r.prUrl ? ` ${r.prUrl}` : ''}` : '';
            if (!textOf((t) => t)) return;
            const eng = r.status === 'awaiting_gate' ? await store.docGet<any>(tid, ENGINE_DOC, wid).catch(() => null) : null;
            const sent = await postNotice(tid, textOf, r.url, eng?.gate?.kind ? { wid, kind: String(eng.gate.kind), createdAt: String(eng.gate.createdAt || '') } : undefined);
            // A channel that stopped accepting notices (a revoked Slack webhook, a Teams workflow that lost its owner)
            // is shown in Settings and logged, instead of failing quietly.
            if (!sent.ok) { console.error(`[notify] ${tid}: the channel refused the notice (${sent.why})`); await store.docPut(tid, SETTINGS_DOC, 'notify_error', { at: new Date().toISOString(), why: sent.why || 'refused' }).catch(() => undefined); }
            else await store.docDelete(tid, SETTINGS_DOC, 'notify_error').catch(() => undefined);
        } catch (e: any) { console.error('[notify] failed:', e?.message || e); }
    }

    // ── schedules ──────────────────────────────────────────────────────────────────────────────────────
    interface Schedule { id: string; tenantId: string; repoId: string; repo: string; intent: string; everyHours: number; enabled: boolean; createdBy: string; createdAt: string; nextAt: string; lastAt?: string; lastWorkItemId?: string; deletedAt?: string }
    async function fireSchedule(sc: Schedule, key: string, now: number, advance: boolean) {
        // Claim the slot BEFORE starting, so a second replica (or a slow start) can never fire it twice.
        const claimed: Schedule = { ...sc, lastAt: new Date(now).toISOString(), nextAt: advance ? new Date(Math.max(now, Date.parse(sc.nextAt)) + sc.everyHours * 3600e3).toISOString() : sc.nextAt };
        await store.docPut(PLATFORM, SCHEDULES_DOC, key, claimed);
        const repo = await ctxFor(sc.tenantId).getRepo(sc.repoId);
        if (!repo) return null;
        if (await ctxFor(sc.tenantId).isRepoRemoved(repo.id)) { await store.docPut(PLATFORM, SCHEDULES_DOC, key, { ...claimed, enabled: false }); return null; }   // its repository was removed: pause, never open doomed work
        const wi = await openWork(sc.tenantId, { id: 'schedule', email: 'schedule', role: 'automation' }, { repo, rawRequest: sc.intent, source: 'schedule', detail: { schedule: sc.id }, submittedBy: sc.createdBy });
        if (await store.docGet(PLATFORM, SCHEDULES_DOC, key)) await store.docPut(PLATFORM, SCHEDULES_DOC, key, { ...claimed, lastWorkItemId: wi.id });   // unless it was removed meanwhile
        return wi;
    }
    let ticking = false, polling: Promise<void> | null = null;
    async function tickSchedules(now = Date.now(), o: { awaitPoll?: boolean } = { awaitPoll: true }): Promise<number> {
        if (ticking) return 0;
        ticking = true;
        try { return await tickOnce(now, o); } finally { ticking = false; }
    }
    async function tickOnce(now: number, o: { awaitPoll?: boolean }): Promise<number> {
        let fired = 0;
        await sweepQueued().catch((e) => console.error('[run] queue sweep failed:', e?.message || e));
        await release.sweep().catch((e) => console.error('[release] sweep failed:', e?.message || e));   // deploys in progress, verification windows, measurements
        if (!polling) polling = pollSources(now).catch((e) => console.error('[metrics] poll failed:', e?.message || e)).finally(() => { polling = null; });
        if (o.awaitPoll) await polling;
        for (const { key, data: sc } of await store.docList<Schedule>(PLATFORM, SCHEDULES_DOC, { limit: 1000 })) {
            if (!sc.enabled || sc.deletedAt || Date.parse(sc.nextAt) > now) continue;
            try { if (await fireSchedule(sc, key, now, true)) fired++; } catch (e: any) { console.error(`[schedule] ${sc.id} failed:`, e?.message || e); }
        }
        return fired;
    }

    /** Several settings live in ONE document each (profile, groups, per-repository approvers…). Changes to a document
     *  take turns and start from what is stored at that moment, so two people saving at once both land. */
    async function mergeSetting<T extends object>(tid: string, key: string, fn: (cur: T) => T | Promise<T>): Promise<T> {
        return (await docMutate<T>(store, tid, SETTINGS_DOC, key, async (cur) => fn((cur || {}) as T)))!;   // safe across servers (compare-and-swap)
    }
    const artifactTurns = new Map<string, Promise<unknown>>();
    function artifactTurn<T>(tid: string, fn: () => Promise<T>): Promise<T> {
        const next = (artifactTurns.get(tid) || Promise.resolve()).catch(() => undefined).then(fn);
        artifactTurns.set(tid, next); void next.catch(() => undefined).finally(() => { if (artifactTurns.get(tid) === next) artifactTurns.delete(tid); });
        return next;
    }
    /** Evidence files are large and the database is not a file store: keep them for a while, and within a total. */
    async function pruneArtifacts(tid: string): Promise<void> {
        const days = Math.max(1, Number(process.env.AIDLC_ARTIFACT_TTL_DAYS) || 30), maxBytes = (Number(process.env.AIDLC_ARTIFACT_MAX_MB) || 500) * 1024 * 1024;
        const cutoff = Date.now() - days * 86400e3;
        // Keys start with the run id, which sorts by time — so "oldest first" is a plain ascending listing.
        let total = (await store.docGet<{ bytes: number }>(tid, SETTINGS_DOC, 'artifact_bytes'))?.bytes || 0, changed = false;
        try {
        for (let pass = 0; pass < 20; pass++) {
            const oldest = await store.docList<{ at: string; size: number }>(tid, ARTIFACT_IDX_DOC, { limit: 200, asc: true });
            let removed = 0;
            for (const { key, data } of oldest) {
                if (!(Date.parse(data.at) < cutoff || total > maxBytes)) break;   // everything after this is newer and within the total
                await store.docDelete(tid, ARTIFACTS_DOC, key); await store.docDelete(tid, ARTIFACT_IDX_DOC, key);
                total = Math.max(0, total - (data.size || 0)); changed = true; removed++;
            }
            if (removed < oldest.length || !oldest.length) break;   // stopped at a file worth keeping, or nothing left
        }
        } finally {
            // Recount from the index of what is actually stored. Exact whatever other servers pruned or uploaded meanwhile
            // (a subtraction would double-count a file two servers both removed); any later drift is corrected next time.
            if (changed) { const sum = (await docListAll<{ size: number }>(store, tid, ARTIFACT_IDX_DOC).catch(() => null)); if (sum) await docMutate<{ bytes: number }>(store, tid, SETTINGS_DOC, 'artifact_bytes', () => ({ bytes: sum.reduce((n, d) => n + (Number(d.data?.size) || 0), 0) })).catch(() => undefined); }
        }   // what was removed is counted even if a later delete failed
    }

    // ── metric sources: pull a number from the customer's monitoring ───────────────────────────────────
    interface MetricSource { id: string; tenantId: string; name: string; label: string; url: string; path: string; unit: string; target?: number; goodWhen: 'above' | 'below'; authSecret?: string; createdAt: string; lastAt?: string; lastValue?: number; lastError?: string; deletedAt?: string }
    /** The control plane fetches this URL, so it must not be able to reach anything private: https only, and
     *  every address the host resolves to must be public. (AIDLC_METRICS_ALLOW_HOSTS is for tests/self-hosting.) */
    // ── embeddings: which provider ranks this workspace's index by meaning ──────────────────────────────
    interface EmbSetting { mode?: 'platform' | 'own' | 'off'; baseUrl?: string; model?: string }
    const EMB_KEY = 'EMBEDDINGS_API_KEY';
    /** Unset → the platform's provider, for every workspace (owner's decision, 14 Dec 2026). A workspace that does not
     *  want its file descriptions sent there switches to its own endpoint, or off, in Settings → Repositories. */
    async function embeddingMode(tid: string): Promise<{ mode: 'platform' | 'own' | 'off'; chosen: boolean; s: EmbSetting; ownModelKey: boolean }> {
        const s = (await store.docGet<EmbSetting>(tid, SETTINGS_DOC, 'embeddings')) || {};
        const ownModelKey = (await ctxFor(tid).listSecrets()).some((x) => x.name === 'MODEL_API_KEY' || /^MODEL_API_KEY_/.test(x.name));
        const chosen = s.mode === 'platform' || s.mode === 'own' || s.mode === 'off';
        return { mode: chosen ? s.mode! : 'platform', chosen, s, ownModelKey };
    }
    async function embeddingsFor(tid: string): Promise<EmbedCfg | null> {
        const { mode, s } = await embeddingMode(tid);
        if (mode === 'off') return null;
        if (mode === 'platform') return embedConfig();
        const key = await secrets.get(ctxFor(tid), EMB_KEY).catch(() => null);
        if (!s.baseUrl || !s.model || !key) return null;
        const u2 = await assertPublicUrl(s.baseUrl).catch(() => null);   // re-checked on every use: DNS can change after it was saved
        return u2 ? { url: s.baseUrl, key, model: s.model } : null;
    }
    /** The provider changed: vectors from the old one are meaningless now. Drop them and embed again from the saved indexes. */
    async function reembed(tid: string): Promise<void> {
        cancelSyncs(tid);   // anything still being sent to the previous provider stops here, and may not write
        for (const d of await store.docList(tid, CONTEXT_VEC_DOC, { limit: 1000 })) await store.docDelete(tid, CONTEXT_VEC_DOC, d.key);
        const cfg = await embeddingsFor(tid); if (!cfg) return;
        for (const r of await ctxFor(tid).listRepos()) { const sp = await store.docGet<any>(tid, CONTEXT_DOC, r.id); if (sp) void syncVectors(store, tid, r.id, sp, cfg).catch(() => undefined); }
    }

    // ── the reads behind the work-item pages (API and first page load share them) ──────────────────────
    /** The work-item listing behind Tasks, the Run console, PRD studio and Auto-fix — searched, filtered and paged on the
     *  server. Filters: q (title or request text), status (a group: waiting | progress | done | failed | closed, or a
     *  raw status), source (web | ci | ticket | schedule | …), has=prd. Counts per status group come with every page. */
    type WiFilter = { q?: string; status?: string; source?: string; has?: string; limit?: number; offset?: number };
    const STATUS_GROUPS: Record<string, string[]> = { waiting: ['awaiting_gate', 'awaiting_input'], progress: ['running', 'queued', 'paused', 'deploying', 'verifying', 'measuring'], done: ['done'], failed: ['failed'], closed: ['closed'] };
    async function workItemList(tid: string, f: WiFilter = {}) {
        const ctx = ctxFor(tid);
        const limit = Math.min(100, Math.max(1, Number(f.limit) || 100)), offset = Math.max(0, Number(f.offset) || 0);
        // Newest first, from the database: every work item up to the newest 5,000 is listed, searched and counted.
        const q = String(f.q || '').trim().toLowerCase().slice(0, 200);
        const every = await listRows(tid);
        const all = q ? every.filter((wi) => `${wi.title}\n${wi.rawRequest}\n${wi.id}`.toLowerCase().includes(q)) : every;
        const bySourceHas = all.filter((w) => (!f.source || f.source.split(',').includes(w.source)) && (f.has !== 'prd' || !!w.prd));
        const counts: Record<string, number> = { all: bySourceHas.length };
        for (const [g, sts] of Object.entries(STATUS_GROUPS)) counts[g] = bySourceHas.filter((w) => sts.includes(w.status)).length;
        const want = f.status ? f.status.split(',').flatMap((x) => STATUS_GROUPS[x] || [x]) : null;
        const matched = want ? bySourceHas.filter((w) => want.includes(w.status)) : bySourceHas;
        // The page carries a short excerpt of each request; the full text stays server-side (search uses it).
        return { items: matched.slice(offset, offset + limit).map((w) => ({ ...w, rawRequest: String(w.rawRequest || '').slice(0, 600) })), total: matched.length, offset, limit, counts };
    }
    /** Every work item of a workspace with its status, for listing. Built with at most 8 database reads in flight (the
     *  production pool has 4 connections — thousands of reads at once would starve every other request), shared by
     *  overlapping callers, and reused for 3 seconds (the Tasks page polls every 4). */
    const listCache = new Map<string, { at: number; done: boolean; rows: Promise<any[]> }>();
    live.onNotice = (tid) => { listCache.delete(tid); };   // any change, on this server or another: the next listing is fresh
    const LIST_TTL = 3000;
    function listRows(tid: string): Promise<any[]> {
        const hit = listCache.get(tid);
        // A build still running is always shared (never a second, overlapping build); a finished one is reused for 3 s
        // counted from when it FINISHED, so a slow build is not immediately followed by another.
        if (hit && (!hit.done || Date.now() - hit.at < LIST_TTL)) return hit.rows;
        const entry = { at: Date.now(), done: false, rows: buildListRows(tid) };
        listCache.set(tid, entry);
        entry.rows.then(() => {
            entry.done = true; entry.at = Date.now();
            setTimeout(() => { if (listCache.get(tid) === entry) listCache.delete(tid); }, LIST_TTL + 50).unref();   // expired lists leave memory
        }, () => { if (listCache.get(tid) === entry) listCache.delete(tid); });   // a failed build is never reused
        return entry.rows;
    }
    async function mapLimit<T, R>(xs: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
        const out: R[] = new Array(xs.length); let i = 0;
        await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => { while (i < xs.length) { const k = i++; out[k] = await fn(xs[k]); } }));
        return out;
    }
    async function buildListRows(tid: string): Promise<any[]> {
        const ctx = ctxFor(tid);
        const { items } = await ctx.listWorkItems({ limit: 5000 });
        const runs = await ctx.listRuns();
        const inLine = new Set((await store.docList<{ tenantId: string; workItemId: string }>(PLATFORM, QUEUED_DOC, { limit: 1000 })).filter((d) => d.data?.tenantId === tid).map((d) => d.data.workItemId));
        return mapLimit(items, 8, async (wi) => {
            const mine = runs.filter((r) => r.workItemId === wi.id).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
            const engine = await store.docGet<any>(tid, ENGINE_DOC, wi.id);
            const meta = await store.docGet<WiMeta>(tid, META_DOC, wi.id);
            const sum = summarize(engine, mine); if (meta?.closed && sum.status !== 'running') sum.status = 'closed'; else if (inLine.has(wi.id) && sum.status !== 'running') sum.status = 'queued';
            return { ...wi, run: mine[0] || null, ...sum, closed: meta?.closed || null, source: meta?.source || 'web', signal: meta?.signal || null, product: meta?.product || null, prd: engine?.prd ? { criteria: (engine.prd.acceptanceCriteria || []).length, editedBy: engine.prd.editedBy || null, approvedBy: engine.prd.approvedBy || null } : null,
                updatedAt: meta?.lastActionAt && (!mine[0] || meta.lastActionAt > mine[0].updatedAt) ? meta.lastActionAt : (mine[0]?.updatedAt || wi.createdAt), updatedBy: meta?.lastActionBy || null, createdByName: await nameOf(tid, wi.createdBy) };
        });
    }
    /** A work item that stopped after a review had opened (say, a fix attempt cut off by a restart) can go back to that
     *  review — but only when nothing changed since: every attempt after it failed without finishing a single stage, so
     *  the pull request and the saved work are exactly as they were when the review opened. Returns that review as it was
     *  recorded (the gate_open event), or null. */
    async function resumableGate(tid: string, runsAsc: Array<{ id: string; state: string }>, engine: any): Promise<any | null> {
        if (!engine || String(engine.status?.state || '') === 'awaiting_gate') return null;
        if (runsAsc.some((r) => r.state === 'running' || r.state === 'queued')) return null;
        const ctx = ctxFor(tid);
        let k = -1; for (let i = runsAsc.length - 1; i >= 0; i--) if (runsAsc[i].state === 'awaiting_gate') { k = i; break; }
        if (k < 0 || k === runsAsc.length - 1) return null;
        for (const r of runsAsc.slice(k + 1)) {
            if (r.state !== 'failed') return null;
            if ((await ctx.listEvents(r.id)).some((e) => e.type === 'stage_done' || e.type === 'gate_open')) return null;   // it finished something: not "as it was"
        }
        const opened = (await ctx.listEvents(runsAsc[k].id)).filter((e) => e.type === 'gate_open' && (e.payload as any)?.gate?.kind).pop();
        return opened ? (opened.payload as any).gate : null;
    }
    async function workItemView(tid: string, actor: { id: string; role: string }, wid: string) {
        const ctx = ctxFor(tid);
        const wi = await ctx.getWorkItem(wid);
        if (!wi) return null;
        const mine = (await ctx.listRuns()).filter((r) => r.workItemId === wi.id).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
        const engine = await store.docGet<any>(tid, ENGINE_DOC, wi.id);
        const repo = await ctx.getRepo(wi.repoId);
        const gov = await governanceOf(tid);
        const sum = summarize(engine, [...mine].reverse());
        const meta0 = await store.docGet<WiMeta>(tid, META_DOC, wi.id);
        if (meta0?.closed && sum.status !== 'running') sum.status = 'closed';
        const rule = engine?.gate && !meta0?.closed ? await gateRule(tid, actor, String(engine.gate.kind), gov, { wid: wi.id, repoId: wi.repoId }) : null;
        const submitter = await submitterOf(tid, wi);
        // Waiting in line for a free slot (the workspace's limit on steps at once): that is its state now — not the last
        // step's failure, which the person has already acted on by starting it again.
        const inLine = sum.status !== 'running' ? await store.docGet<{ at: string; notBefore?: string }>(PLATFORM, QUEUED_DOC, `${tid}_${wi.id}`) : null;
        if (inLine) sum.status = 'queued';
        return {
            queuedAt: inLine?.at || null,
            offpeakAt: inLine?.notBefore && Date.parse(inLine.notBefore) > Date.now() ? inLine.notBefore : null,   // waiting for off-peak hours
            workItem: wi, repo: repo ? { fullName: repo.fullName, defaultBranch: repo.defaultBranch, removed: await ctx.isRepoRemoved(repo.id) } : null,
            engine: engine || null, runs: mine, ...sum, meta: (await store.docGet<WiMeta>(tid, META_DOC, wi.id)) || { source: 'web' },
            canDecide: !!rule?.allowed, whoDecides: rule?.who || null, whoDecidesFrom: rule?.from || null,
            // Stopping a step, closing or reopening the item: its submitter, or someone who runs the workspace.
            canControl: ['owner', 'admin', 'manager'].includes(actor.role) || submitter === actor.id || submitter === (actor as any).email, closed: meta0?.closed || null,
            // Who and when: created, last acted on (any action, decision, stop/close), and each step's requester (runs[].by).
            createdByName: await nameOf(tid, wi.createdBy), updatedBy: meta0?.lastActionBy || null,
            updatedAt: [meta0?.lastActionAt, mine[mine.length - 1]?.updatedAt, wi.createdAt].filter(Boolean).sort().pop(),
            ci: repo && sum.prUrl ? await ciOf(tid, wi.id, repo, String(sum.prUrl)) : null,
            approvals: engine?.gate && gov.approvalsRequired > 1 && rule?.restricted
                ? { need: gov.approvalsRequired, have: (await store.docGet<{ approvers: string[] }>(tid, APPROVALS_DOC, approvalKey(wi.id, engine.gate)))?.approvers || [] } : null,
            memoryUsed: await memoryUsedBy(tid, wi.id, actor as { id: string; role: string; email?: string }),
            resumeGate: sum.status === 'failed' ? await resumableGate(tid, mine, engine).then((g) => (g ? { kind: g.kind, stage: g.stage } : null)).catch(() => null) : null,
            knowledgeUsed: await store.docGet<{ files: string[]; tokens: number; at: string }>(tid, KNOWLEDGE_USED_DOC, wi.id),
        };
    }
    async function workItemEvents(tid: string, wid: string, after: number) {
        const ctx = ctxFor(tid);
        const mine = (await ctx.listRuns()).filter((r) => r.workItemId === wid).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
        const out: Array<Record<string, unknown>> = []; let n = 0;
        for (const r of mine) for (const e of await ctx.listEvents(r.id)) { if (n > after) out.push({ ...e, n }); n++; }
        return { events: out, last: n - 1, active: mine.some((r) => r.state === 'running' || r.state === 'queued') };
    }

    /** The private-address guard (src/net/public-url.ts), shared with the release verifier's health and smoke checks. */
    async function assertPublicUrl(raw: string): Promise<URL> {
        try { return await assertPublicUrlCore(raw, 'the metric URL'); }
        catch (e: any) { throw new BadRequest(String(e?.message || e)); }
    }
    async function pollSource(src: MetricSource, key: string): Promise<MetricSource> {
        const at = new Date().toISOString(); let next: MetricSource;
        try {
            const u2 = await assertPublicUrl(src.url);   // re-checked on every poll: DNS can change after it was saved
            const token = src.authSecret ? await secrets.get(ctxFor(src.tenantId), src.authSecret) : null;
            const r = await fetch(u2, { headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
            if (!r.ok) throw new Error(`the server answered HTTP ${r.status}`);
            if (Number(r.headers.get('content-length') || 0) > 2 * 1024 * 1024) throw new Error('the response is larger than 2 MB');
            let text = ''; const dec = new TextDecoder();   // stop reading at the cap instead of buffering whatever arrives
            for await (const chunk of r.body as any) { text += dec.decode(chunk, { stream: true }); if (text.length > 2 * 1024 * 1024) throw new Error('the response is larger than 2 MB'); }
            let v: any; try { v = JSON.parse(text); } catch { throw new Error('the response is not JSON'); }
            for (const part of src.path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)) v = v == null ? undefined : v[part];
            const value = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
            if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`nothing numeric at "${src.path}"`);
            const cur = (await store.docGet<Metric>(src.tenantId, METRICS_DOC, src.name)) || { name: src.name, points: [] as Metric['points'] };
            await store.docPut(src.tenantId, METRICS_DOC, src.name, { ...cur, name: src.name, removed: false, label: src.label, unit: src.unit || cur.unit, target: src.target ?? cur.target, goodWhen: src.goodWhen, points: [...cur.points, { at, value }].slice(-240) });
            next = { ...src, lastAt: at, lastValue: value, lastError: undefined };
        } catch (e: any) { next = { ...src, lastAt: at, lastError: String(e?.message || e).slice(0, 200) }; }
        if ((!next.lastError || src.lastAt) && (!src.lastAt || (await store.docGet(PLATFORM, SOURCES_DOC, key)))) await store.docPut(PLATFORM, SOURCES_DOC, key, next);   // a source removed during the read stays removed   // a source that fails its very first read is not saved
        return next;
    }
    async function pollSources(now: number): Promise<void> {
        const due = (await store.docList<MetricSource>(PLATFORM, SOURCES_DOC, { limit: 1000 })).filter(({ data: src }) => !src.deletedAt && !(src.lastAt && now - Date.parse(src.lastAt) < 3600e3));   // hourly
        // A few at a time: one tenant's slow endpoint must not hold up everyone else's.
        for (let i = 0; i < due.length; i += 8) await Promise.all(due.slice(i, i + 8).map(({ key, data: src }) => pollSource(src, key).catch((e) => console.error(`[metrics] ${src.id} failed:`, e?.message || e))));
    }

    // ── invitations ────────────────────────────────────────────────────────────────────────────────────
    interface Invite { tenantId: string; email: string; role: 'admin' | 'manager' | 'member'; invitedBy: string; createdAt: string; expiresAt: string; usedAt?: string; revokedAt?: string; emailed?: boolean }
    const inviteLive = (i: Invite | null | undefined): i is Invite => !!i && !i.usedAt && !i.revokedAt && Date.parse(i.expiresAt) > Date.now();
    async function liveInvite(token: string): Promise<Invite | null> {
        if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) return null;
        const i = await store.docGet<Invite>(PLATFORM, INVITES_DOC, sha256(token));
        return inviteLive(i) ? i : null;
    }
    // Invitations live under their token hash (the link's lookup), with two small indexes — by workspace and by address —
    // so finding them never depends on scanning every invitation ever made. Expired ones are removed when met.
    const INVITE_BY_TENANT = 'invite_t', INVITE_BY_EMAIL = 'invite_e';
    const emailTid = (e: string) => `_inv_${sha256(e.toLowerCase()).slice(0, 40)}`;
    async function putInvite(key: string, inv: Invite): Promise<void> {
        await store.docPut(PLATFORM, INVITES_DOC, key, inv);
        await store.docPut(inv.tenantId, INVITE_BY_TENANT, key, { at: inv.createdAt });
        await store.docPut(emailTid(inv.email), INVITE_BY_EMAIL, key, { at: inv.createdAt });
    }
    async function dropInvite(key: string, inv?: Invite | null): Promise<void> {
        const i = inv || await store.docGet<Invite>(PLATFORM, INVITES_DOC, key);
        await store.docDelete(PLATFORM, INVITES_DOC, key).catch(() => undefined);
        if (i) { await store.docDelete(i.tenantId, INVITE_BY_TENANT, key).catch(() => undefined); await store.docDelete(emailTid(i.email), INVITE_BY_EMAIL, key).catch(() => undefined); }
    }
    async function invitesBy(scopeTid: string, kind: string): Promise<Array<{ key: string; data: Invite }>> {
        const out: Array<{ key: string; data: Invite }> = [];
        for (const ix of await store.docList(scopeTid, kind, { limit: 1000 })) {
            const i = await store.docGet<Invite>(PLATFORM, INVITES_DOC, ix.key);
            if (!i) { await store.docDelete(scopeTid, kind, ix.key).catch(() => undefined); continue; }
            if (!inviteLive(i)) { await dropInvite(ix.key, i); continue; }
            out.push({ key: ix.key, data: i });
        }
        return out;
    }
    /** Invitations made before the indexes existed: picked up once and indexed (and expired ones removed). */
    // One shared pass per process: every caller waits for the SAME pass, and it only counts as done once it succeeded.
    let legacyInvites: Promise<void> | null = null;
    function indexLegacyInvites(): Promise<void> {
        legacyInvites ??= (async () => {
            for (const x of await store.docList<Invite>(PLATFORM, INVITES_DOC, { limit: 1000 })) {   // a failed listing throws → retried next time
                if (!x.data?.tenantId) continue;
                if (!inviteLive(x.data)) { await dropInvite(x.key, x.data); continue; }
                await store.docPut(x.data.tenantId, INVITE_BY_TENANT, x.key, { at: x.data.createdAt });
                await store.docPut(emailTid(x.data.email), INVITE_BY_EMAIL, x.key, { at: x.data.createdAt });
            }
        })().catch((e) => { legacyInvites = null; throw e; });
        return legacyInvites;
    }
    async function invitesOf(tid: string) { await indexLegacyInvites(); return (await invitesBy(tid, INVITE_BY_TENANT)).filter((x) => x.data.tenantId === tid); }
    async function invitesFor(email: string) { await indexLegacyInvites(); const e = email.toLowerCase(); return (await invitesBy(emailTid(e), INVITE_BY_EMAIL)).filter((x) => x.data.email === e); }
    /** Someone just proved (through Google/GitHub) that they own this email: is a workspace waiting for them? */
    async function pendingInviteFor(email: string): Promise<{ tenantId: string; role: 'admin' | 'manager' | 'member'; key: string } | null> {
        const e = (email || '').toLowerCase();
        const rows = await store.listUsersByEmail(e);
        const hit = (await invitesFor(e))[0];
        if (!hit) return null;
        // Someone who already belongs to a workspace is not moved into another just by signing in: the invitation waits
        // in their workspace switcher for them to accept. (Someone with no workspace at all joins by it, as before.)
        if (rows.some((u) => !u.disabled)) return null;
        return { tenantId: hit.data.tenantId, role: hit.data.role, key: hit.key };
    }
    /** Complete a provider sign-in: join by invitation if one is waiting, and record what the proof changed. */
    /** Someone registered this address with a password and never proved it; its owner just did. Whatever was set up
     *  before — personal tokens, connected apps, workspace API keys made under that address — may be someone else's: end it. */
    async function endEarlierAccess(email: string, why: string): Promise<void> {
        for (const u of await store.listUsersByEmail(email)) {
            await publicApi.revokeAllFor(u.tenantId, u.id, why).catch(() => undefined);
            for (const k of await docListAll<ApiKey>(store, u.tenantId, KEYS_DOC).catch(() => [])) {
                if (k.data && !k.data.revokedAt && k.data.createdBy.toLowerCase() === email.toLowerCase()) await docMutate<ApiKey>(store, u.tenantId, KEYS_DOC, k.key, (cur) => (cur && !cur.revokedAt ? { ...cur, revokedAt: new Date().toISOString() } : undefined)).catch(() => undefined);
            }
        }
    }
    async function ssoComplete(profile: { email: string; name?: string; provider: 'google' | 'github'; firstName?: string; lastName?: string; avatarUrl?: string }) {
        const inv = await pendingInviteFor(profile.email);
        const r = await ssoSignIn(store, profile, inv);
        userCache.delete(r.user.id);
        await rememberWorkspace(store, r.user.email, r.user.tenantId).catch(() => undefined);   // its sessions/password may just have been reset
        // The provider's photo, kept current (people change it there).
        if (profile.avatarUrl && profile.avatarUrl !== r.user.avatarUrl) { try { for (const u of await syncIdentity(store, r.user.email, { avatarUrl: profile.avatarUrl })) { userCache.delete(u.id); if (u.id === r.user.id) r.user = u; } } catch { /* a photo is a nicety */ } }
        // Take the person's name from the provider — once. Whatever they have saved themselves is never overwritten.
        if (profile.firstName) {
            try {
                const tidOf = r.user.tenantId; let wrote = false;
                await mergeSetting<Profile>(tidOf, 'profile', (cur) => {
                    if (cur.names?.[r.user.id]?.confirmed || (cur.names?.[r.user.id] && r.user.name)) return cur;
                    wrote = true; return { ...cur, names: { ...(cur.names || {}), [r.user.id]: { first: profile.firstName!, last: profile.lastName || '', from: profile.provider } } };
                });
                if (wrote) {
                    if (!r.user.name) { for (const u of await syncIdentity(store, r.user.email, { name: `${profile.firstName} ${profile.lastName || ''}`.trim() })) userCache.delete(u.id); }
                }
            } catch { /* a name is a convenience: never fail a sign-in over it */ }
        }
        if (inv && r.user.tenantId === inv.tenantId) await dropInvite(inv.key).catch(() => undefined);
        if (r.firstProof) {
            // This address was registered with a password by someone who never proved they owned it. If that was not
            // the person who has just proved it, everything set up in the workspace before now is suspect: say so.
            await endEarlierAccess(r.user.email, 'the address was proven by its owner');
            for (const u of (await store.listUsersByEmail(r.user.email)).filter((x) => !x.disabled)) {   // every workspace this person is in
                await store.docPut(u.tenantId, SETTINGS_DOC, 'security_notice', { at: new Date().toISOString(), kind: 'first_proof', via: profile.provider, email: r.user.email });
                await audit(u.tenantId, u, 'account.email_proven', u.id, { name: `${profile.provider} — earlier password and sessions were ended` });
            }
        }
        return r;
    }
    // Sign-up does not verify email, so an operator address only counts once an identity provider has vouched for it.
    const isPlatformAdmin = (u: { email: string; emailVerified?: boolean; authProvider?: string }) => (!!u.emailVerified || (!!u.authProvider && u.authProvider !== 'password') || !(enabledProviders().google || enabledProviders().github))
        && (process.env.AIDLC_PLATFORM_ADMINS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean).includes(u.email.toLowerCase());

    // ── new product: create the repository on GitHub ───────────────────────────────────────────────────
    async function createGithubRepo(ctx: TenantContext, inst: { kind?: string; installationId: number; accountLogin: string }, o: { name: string; description: string; isPrivate: boolean }) {
        const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
        const cfg = ghApp();
        const viaApp = inst.kind === 'app' && !!cfg;
        const token = viaApp ? (await mintInstallationToken(cfg!, inst.installationId, { permissions: { administration: 'write', contents: 'write', metadata: 'read' } }).catch(() => null))?.token : await secrets.get(ctx, 'GITHUB_TOKEN');
        const manual = `Create an empty repository named "${o.name}" on GitHub yourself (with a README), ${viaApp ? 'give the Sliploop app access to it' : 'make sure your token can write to it'}, connect it in Settings → Repositories, and start the product from New work.`;
        if (!token) throw new BadRequest(viaApp ? `The Sliploop GitHub App is not allowed to create repositories (it needs the "Administration" permission). ${manual}` : `No GitHub token is saved for this workspace. ${manual}`);
        const post = (url: string) => fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json', 'User-Agent': 'aidlc-platform' },
            body: JSON.stringify({ name: o.name, description: o.description, private: o.isPrivate, auto_init: true }) });
        let r = await post(`${api}/orgs/${encodeURIComponent(inst.accountLogin)}/repos`);
        if (r.status === 404) {   // not an organisation. A personal account's repositories are created as that person — so only if this token IS that account.
            const me: any = viaApp ? null : await fetch(`${api}/user`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'aidlc-platform' } }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
            if (viaApp || String(me?.login || '').toLowerCase() === inst.accountLogin.toLowerCase()) r = await post(`${api}/user/repos`);
            else throw new BadRequest(`"${inst.accountLogin}" is not an organisation this token can create repositories in${me?.login ? `, and the token belongs to ${me.login}` : ''}. ${manual}`);
        }
        const body: any = await r.json().catch(() => ({}));
        if (r.status === 422) throw new BadRequest(`GitHub would not create "${o.name}": ${body?.errors?.[0]?.message || body?.message || 'the name is taken or invalid'}`);
        if (r.ok && body.full_name && String(body.full_name).split('/')[0].toLowerCase() !== inst.accountLogin.toLowerCase()) throw new BadRequest(`GitHub created the repository as ${body.full_name}, not under ${inst.accountLogin}. Connect it in Settings → Repositories if that is right, or delete it on GitHub.`);
        if (!r.ok || !body.full_name) throw new BadRequest(`GitHub refused to create the repository (${body?.message || `HTTP ${r.status}`}). ${manual}`);
        return { fullName: String(body.full_name), defaultBranch: String(body.default_branch || 'main'), url: String(body.html_url || '') };
    }

    // ── analytics & observability ──────────────────────────────────────────────────────────────────────
    interface Metric { name: string; label?: string; unit?: string; feature?: string; target?: number; goodWhen?: 'above' | 'below'; points: Array<{ at: string; value: number }>; removed?: boolean }
    interface Proposal { id: string; basis: string; kind: 'metric' | 'delivery'; title: string; why: string; evidence: string; request: string }
    async function analyticsOf(tid: string) {
        const ctx = ctxFor(tid);
        const [{ items }, runs, users, repos] = await Promise.all([ctx.listWorkItems({ limit: 200 }), ctx.listRuns(), ctx.listUsers(), ctx.listRepos()]);
        const rows = await Promise.all(items.map(async (wi) => {
            const mine = runs.filter((r) => r.workItemId === wi.id).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
            const engine = await store.docGet<any>(tid, ENGINE_DOC, wi.id), meta = await store.docGet<WiMeta>(tid, META_DOC, wi.id);
            const tok = await store.docGet<{ input: number; cached: number; total: number; steps: number }>(tid, TOKENS_DOC, wi.id);
            return { wi, mine, engine, sum: summarize(engine, mine), source: meta?.source || 'web', tok };
        }));
        const done = rows.filter((r) => r.sum.status === 'done');
        const hours = (r: typeof rows[number]) => (Date.parse(r.mine[0]?.updatedAt || r.wi.createdAt) - Date.parse(r.wi.createdAt)) / 3600e3;
        const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
        const reworked = (r: typeof rows[number]) => r.mine.some((x) => x.action === 'revise') || (r.engine?.repairAttempts || 0) > 0;
        const steps = runs.filter((r) => r.costTokens > 0);
        const tokens = runs.reduce((n, r) => n + (r.costTokens || 0), 0);
        const group = (keyOf: (r: typeof rows[number]) => string) => {
            const m = new Map<string, { key: string; items: number; steps: number; tokens: number }>();
            for (const r of rows) { const k = keyOf(r); const g = m.get(k) || { key: k, items: 0, steps: 0, tokens: 0 }; g.items++; g.steps += r.mine.length; g.tokens += r.sum.costTokens; m.set(k, g); }
            return [...m.values()].sort((a, b) => b.tokens - a.tokens).map((g) => ({ ...g, share: tokens ? Math.round((g.tokens / tokens) * 100) : 0 }));
        };
        const stageTok = new Map<string, number>(), stageFail = new Map<string, number>();
        for (const r of rows) {
            for (const [st, c] of Object.entries<any>(r.engine?.trace?.perStageCost || {})) stageTok.set(st, (stageTok.get(st) || 0) + (Number(c?.tokens ?? c) || 0));
            if (r.sum.status === 'failed' && r.sum.stage) stageFail.set(r.sum.stage, (stageFail.get(r.sum.stage) || 0) + 1);
        }
        const tokIn = rows.reduce((n, r) => n + (r.tok?.input || 0), 0), tokCached = rows.reduce((n, r) => n + (r.tok?.cached || 0), 0), tokSteps = rows.reduce((n, r) => n + (r.tok?.steps || 0), 0);
        const nameOf = (id: string) => users.find((u) => u.id === id)?.email || (id.startsWith('key:') ? 'API key' : id);
        const metrics = (await store.docList<Metric>(tid, METRICS_DOC, { limit: 200 })).map((x) => x.data).filter((x) => !x.removed && x.points.length).map((mt) => {
            const latest = mt.points[mt.points.length - 1], prev = mt.points.length > 1 ? mt.points[mt.points.length - 2] : null;
            const onTarget = mt.target == null ? null : (mt.goodWhen === 'below' ? latest.value <= mt.target : latest.value >= mt.target);
            return { name: mt.name, label: mt.label || mt.name, unit: mt.unit || '', feature: mt.feature || null, target: mt.target ?? null, goodWhen: mt.goodWhen || 'above', value: latest.value, at: latest.at, change: prev ? latest.value - prev.value : null, onTarget, points: mt.points.slice(-40) };
        }).sort((a, b) => (a.name < b.name ? -1 : 1));
        // Proposals: each is a concrete next change with its evidence. Deterministic — read from the numbers, not invented.
        const state = new Map((await store.docList<{ id: string; state: string; basis: string }>(tid, PROPOSALS_DOC, { limit: 500 })).map((x) => [x.data.id, x.data]));
        const proposals: Proposal[] = [];
        for (const mt of metrics) {
            if (mt.onTarget !== false) continue;
            const fmt = (v: number) => `${v}${mt.unit}`;
            proposals.push({ id: `metric:${mt.name}`, basis: `${mt.value}/${mt.target}`, kind: 'metric', title: `Bring ${mt.label} back to target`,
                why: `${mt.label} is ${fmt(mt.value)}; the target is ${mt.goodWhen === 'below' ? 'at most' : 'at least'} ${fmt(mt.target!)}.`,
                evidence: `${Math.min(mt.points.length, 10) === 1 ? 'Last reading' : `Last ${Math.min(mt.points.length, 10)} readings`}: ${mt.points.slice(-10).map((x) => x.value).join(', ')}${mt.unit ? ` (${mt.unit})` : ''}.`,
                request: [`The product metric "${mt.label}" (${mt.name}) is off target: it is ${fmt(mt.value)} and should be ${mt.goodWhen === 'below' ? 'at most' : 'at least'} ${fmt(mt.target!)}.`, mt.feature ? `It belongs to the feature: ${mt.feature}.` : '', `Recent readings, oldest first: ${mt.points.slice(-10).map((x) => x.value).join(', ')}.`, '',
                    'Find the most likely cause in the code path that produces this number, and propose the smallest change expected to move it. State the hypothesis and how we will know it worked in the PRD.'].filter((x) => x !== '').join('\n') });
        }
        for (const [st, n] of stageFail) {
            if (n < 2) continue;
            const failed = rows.filter((r) => r.sum.status === 'failed' && r.sum.stage === st);
            proposals.push({ id: `delivery:failing-${st}`, basis: String(n), kind: 'delivery', title: `Stop work items failing at the ${st} stage`,
                why: `${n} work items are stopped with a failure at ${st}.`, evidence: failed.slice(0, 5).map((r) => `“${r.wi.title}”`).join(', '),
                request: `${n} recent work items failed at the ${st} stage of our delivery pipeline: ${failed.slice(0, 5).map((r) => `"${r.wi.title}"`).join(', ')}.\nLook for what in THIS repository makes that stage fail repeatedly (missing test tooling, a broken script, undocumented setup) and fix the root cause so the stage can pass.` });
        }
        // A released feature that regressed or missed its target (Analytics & Observability) proposes the follow-up — accepted
        // like any proposal: a new, gated work item.
        for (const rp of await release.proposals(tid).catch(() => [])) if (rp?.id && rp.title && rp.request) proposals.push({ id: String(rp.id), basis: String(rp.basis || ''), kind: 'metric', title: String(rp.title), why: String(rp.why || ''), evidence: String(rp.evidence || ''), request: String(rp.request) });
        const open = proposals.filter((x) => { const s2 = state.get(x.id); return !s2 || s2.basis !== x.basis; });   // a dismissed proposal returns only when its numbers change
        return {
            // DORA's four keys, from the release records (what Sliploop deployed and observed itself).
            dora: doraOf(rows.flatMap((r) => [r.engine?.release, ...(r.engine?.pastReleases || [])].filter(Boolean).map((rel: any) => ({ createdAt: r.wi.createdAt, release: rel })))),
            releases: rows.filter((r) => r.engine?.release && r.engine.release.state !== 'not_deployed').sort((a, b) => (String(a.engine.release.createdAt) < String(b.engine.release.createdAt) ? 1 : -1)).slice(0, 10)
                .map((r) => ({ id: r.wi.id, title: r.wi.title, state: r.engine.release.state, at: r.engine.release.createdAt, sha: String(r.engine.release.mergeSha || '').slice(0, 7), verdict: r.engine.analyticsResult?.verdict || null })),
            delivery: { workItems: rows.length, shipped: done.length, inFlight: rows.filter((r) => ['running', 'awaiting_gate', 'awaiting_input', 'paused', 'queued', 'deploying', 'verifying', 'measuring'].includes(r.sum.status)).length, failed: rows.filter((r) => r.sum.status === 'failed').length,
                waitingOnHuman: rows.filter((r) => r.sum.status === 'awaiting_gate' || r.sum.status === 'awaiting_input').length,
                leadTimeHours: median(done.map(hours)), autonomyRate: done.length ? Math.round((done.filter((r) => !reworked(r)).length / done.length) * 100) : null,
                tokens, tokensPerStep: steps.length ? Math.round(tokens / steps.length) : null,
                // The number the context index exists to hold flat as the repository grows, and how much of it the provider cached.
                inputTokensPerStep: tokSteps ? Math.round(tokIn / tokSteps) : null, cachedShare: tokIn ? Math.round((tokCached / tokIn) * 100) : null,
                inputTrend: rows.filter((r) => r.tok?.steps).sort((a, b) => (a.wi.createdAt < b.wi.createdAt ? -1 : 1)).slice(-30).map((r) => ({ at: r.wi.createdAt, value: Math.round(r.tok!.input / r.tok!.steps) })),
                pullRequests: rows.filter((r) => r.sum.prUrl).length },
            cost: { bySource: group((r) => r.source), byRepo: group((r) => repos.find((x) => x.id === r.wi.repoId)?.fullName || 'removed repository'), byMember: group((r) => nameOf(r.wi.createdBy)),
                byStage: [...stageTok.entries()].map(([stage, t]) => ({ stage, tokens: t })).sort((a, b) => b.tokens - a.tokens),
                top: rows.filter((r) => r.sum.costTokens > 0).sort((a, b) => b.sum.costTokens - a.sum.costTokens).slice(0, 8).map((r) => ({ id: r.wi.id, title: r.wi.title, tokens: r.sum.costTokens, status: r.sum.status })) },
            metrics, proposals: open,
            accepted: [...state.values()].filter((x: any) => x.state === 'accepted').length,
        };
    }

    interface Profile { accountType?: 'organisation' | 'individual'; company?: string; teamSize?: string; useCase?: string; titles?: Record<string, string>;
        /** Each person's name as first + last. `from` = where it came from; `confirmed` = they have saved it themselves. */
        names?: Record<string, { first: string; last: string; from?: string; confirmed?: boolean }> }
    interface Governance { /** saved after the deploy_approval and rollback gates existed */ releaseGatesSeen?: boolean; autoApproveStages: string[]; adminOnlyGates: string[]; lifecyclePackage: string; blockSelfApproval: boolean; approvalsRequired: number; autoFixCi: boolean; /** automatic work (CI fixes, schedules, signals) runs when the model is cheapest */ cheapAuto: boolean;
        /** Gate kind → the approver groups (ids) that decide it. A gate listed here is decided by those people, whatever their role. */
        gateGroups: Record<string, string[]> }
    interface Group { id: string; name: string; members: string[] }
    /** A product: a named set of repositories (one product can span a web app, an API and a mobile app). Product memories
     *  reach every work item on any of its repositories. */
    interface Product { id: string; name: string; description?: string; repoIds: string[]; createdBy: string; createdAt: string; updatedBy?: string; updatedAt?: string }
    const productsOf = async (tid: string): Promise<Product[]> => ((await store.docGet<{ products: Product[] }>(tid, SETTINGS_DOC, 'products'))?.products || []).filter((p) => p && typeof p.id === 'string' && Array.isArray(p.repoIds));
    const groupsOf = async (tid: string): Promise<Group[]> => ((await store.docGet<{ groups: Group[] }>(tid, SETTINGS_DOC, 'groups'))?.groups || []).filter((g) => g && typeof g.id === 'string' && Array.isArray(g.members));
    /** Who decides this gate, and may this person? The one rule, used by the web, chat, the PRD editor and the work-item view.
     *  Groups assigned → members of those groups (and owners, so a workspace can never lock itself out).
     *  None assigned → owners and admins if the gate is ticked as restricted, otherwise any member. */
    type GateGroups = Record<string, string[]>;
    const repoGateGroups = async (tid: string): Promise<Record<string, GateGroups>> => (await store.docGet<Record<string, GateGroups>>(tid, SETTINGS_DOC, 'gate_groups_repo')) || {};
    /** Keep only real gates and groups that exist. */
    /** At repository or work-item level a gate may also say ANY ('*'): any member decides, whatever the wider levels say. */
    const ANY = '*';
    async function cleanGateGroups(tid: string, input: unknown, allowAny = false): Promise<GateGroups> {
        const known = new Set((await groupsOf(tid)).map((g) => g.id)); const out: GateGroups = {};
        if (input && typeof input === 'object') for (const k of GATE_KINDS) { const v = (input as any)[k]; const ids = Array.isArray(v) ? [...new Set<string>(v.map(String))].filter((x) => known.has(x)).slice(0, 10) : []; if (allowAny && Array.isArray(v) && v.includes(ANY)) out[k] = [ANY]; else if (ids.length) out[k] = ids; }
        return out;
    }
    /** The most specific assignment wins, gate by gate: this work item's, else its repository's, else the workspace's. */
    async function gateRule(tid: string, actor: { id: string; role: string }, kind: string, gov: Governance, scope: { wid?: string; repoId?: string } = {}): Promise<{ allowed: boolean; who: string; restricted: boolean; from: 'work item' | 'repository' | 'workspace' }> {
        const all = await groupsOf(tid); const pick = (ids?: string[]) => all.filter((g) => (ids || []).includes(g.id));
        const wiIds = scope.wid ? (await store.docGet<WiMeta>(tid, META_DOC, scope.wid))?.gateGroups?.[kind] : undefined;
        const repoIds = scope.repoId ? (await repoGateGroups(tid))[scope.repoId]?.[kind] : undefined;
        let groups: Group[] = [], from: 'work item' | 'repository' | 'workspace' = 'workspace';
        for (const [ids, level] of [[wiIds, 'work item'], [repoIds, 'repository']] as Array<[string[] | undefined, 'work item' | 'repository']>) {
            if (ids?.includes(ANY)) {
                // "Any member" widens WHO may decide. It does not switch off the safeguards the wider rule carries
                // (no self-approval, several approvers) — and an API key is not a member for a gate that has them.
                const wider = pick(gov.gateGroups?.[kind]).length > 0 || gov.adminOnlyGates.includes(kind) || (level === 'work item' && pick(repoIds).length > 0);
                return { allowed: !(wider && actor.id.startsWith('key:')), who: 'any member', restricted: wider, from: level };
            }
            const g = pick(ids); if (g.length) { groups = g; from = level; break; }
        }
        if (!groups.length) { groups = pick(gov.gateGroups?.[kind]); from = 'workspace'; }
        if (groups.length) return { allowed: actor.role === 'owner' || groups.some((g) => g.members.includes(actor.id)), who: `${groups.map((g) => g.name).join(' or ')} (or a workspace owner)`, restricted: true, from };
        const adminOnly = gov.adminOnlyGates.includes(kind);
        return { allowed: canDecideGate(actor.role, kind, gov), who: adminOnly ? 'a workspace owner or admin' : 'any member', restricted: adminOnly, from: 'workspace' };
    }
    async function governanceOf(tid: string): Promise<Governance> {
        const g = (await store.docGet<Partial<Governance>>(tid, SETTINGS_DOC, 'governance')) || {};
        // A workspace that saved its restricted gates before the release gates existed gets them restricted too (a production
        // deploy is never decided by anyone at all by accident). Saving governance again records the choice as made.
        const adminOnlyGates = g.adminOnlyGates ? (g.releaseGatesSeen ? g.adminOnlyGates : [...new Set([...g.adminOnlyGates, ...RELEASE_GATES])]) : DEFAULT_ADMIN_GATES;
        return {
            autoApproveStages: g.autoApproveStages || [], adminOnlyGates, gateGroups: g.gateGroups && typeof g.gateGroups === 'object' ? g.gateGroups : {},
            lifecyclePackage: g.lifecyclePackage && PACKAGES[g.lifecyclePackage] && !PACKAGES[g.lifecyclePackage].entry ? g.lifecyclePackage : 'full',
            blockSelfApproval: g.blockSelfApproval !== false, approvalsRequired: Math.min(3, Math.max(1, Number(g.approvalsRequired) || 1)), autoFixCi: g.autoFixCi === true, cheapAuto: g.cheapAuto === true,
        };
    }
    /** A red CI run on a connected repository becomes a work item — gated like any other. */
    // ── CI on the pull requests the pipeline opens ─────────────────────────────────────────────────────
    // What GitHub Actions says about the PR's latest commit: shown at the PR and merge gates, so nobody approves or
    // merges a red pull request without seeing it. Read through the Actions API (the app's "Actions: read"), cached briefly.
    interface CiState { state: 'passing' | 'failing' | 'running' | 'none' | 'unknown'; checks: number; failing: Array<{ name: string; url: string }>; inProgress: number; url?: string; sha?: string; at: string; note?: string }
    const ciCache = new Map<string, { at: number; v: CiState }>();
    async function ciOf(tid: string, wid: string, repo: { fullName: string; installationId: string }, prUrl: string): Promise<CiState | null> {
        const num = /\/pull\/(\d+)/.exec(prUrl)?.[1]; if (!num) return null;
        const key = `${tid}/${wid}/${num}`, hit = ciCache.get(key);
        if (hit && Date.now() - hit.at < 45_000) return hit.v;
        const at = new Date().toISOString(), unknown = (note: string): CiState => ({ state: 'unknown', checks: 0, failing: [], inProgress: 0, at, note });
        let v: CiState;
        try {
            const token = await ghReadToken(tid, repo);
            if (!token) v = unknown('no GitHub access to read CI');
            else {
                const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
                const H = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'sliploop' };
                const get = async (u: string) => { const r = await fetch(`${api}${u}`, { headers: H, signal: AbortSignal.timeout(8000) }); if (!r.ok) throw new Error(`GitHub ${r.status}`); return r.json() as Promise<any>; };
                const pr = await get(`/repos/${repo.fullName}/pulls/${num}`);
                const sha = String(pr?.head?.sha || '');
                const runs: any[] = sha ? ((await get(`/repos/${repo.fullName}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=50`)).workflow_runs || []) : [];
                // The newest run of each workflow is the one that counts (a re-run replaces an earlier failure).
                const latest = new Map<string, any>(); for (const r of runs) { const k = String(r.workflow_id ?? r.name); const was = latest.get(k); if (!was || String(r.created_at) > String(was.created_at)) latest.set(k, r); }
                const list = [...latest.values()];
                const failing = list.filter((r) => r.status === 'completed' && ['failure', 'timed_out', 'startup_failure', 'action_required'].includes(String(r.conclusion))).map((r) => ({ name: String(r.name || 'workflow').slice(0, 80), url: String(r.html_url || '') }));
                const inProgress = list.filter((r) => r.status !== 'completed').length;
                v = { state: !list.length ? 'none' : failing.length ? 'failing' : inProgress ? 'running' : 'passing', checks: list.length, failing, inProgress, url: `${prUrl}/checks`, sha: sha.slice(0, 12), at };
            }
        } catch (e: any) { v = unknown(`could not read CI (${String(e?.message || e).slice(0, 80)})`); }
        ciCache.set(key, { at: Date.now(), v }); if (ciCache.size > 2000) for (const k of ciCache.keys()) { ciCache.delete(k); if (ciCache.size <= 1500) break; }
        return v;
    }

    /** The instruction a build stage gets when CI failed on its pull request: what failed, the end of each failed job's log,
     *  and the rule that keeps it honest about failures it did not cause. */
    async function ciFailureFacts(tid: string, repo: { fullName: string; installationId: string; defaultBranch?: string }, ci: CiState): Promise<string[]> {
        const parts: string[] = [];
        try {
            const token = await ghReadToken(tid, repo);
            const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
            const H = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'sliploop' };
            for (const f of ci.failing.slice(0, 3)) {
                const runId = /\/actions\/runs\/(\d+)/.exec(f.url)?.[1]; if (!runId || !token) continue;
                const jobs: any[] = ((await (await fetch(`${api}/repos/${repo.fullName}/actions/runs/${runId}/jobs?per_page=50`, { headers: H, signal: AbortSignal.timeout(8000) })).json()) as any).jobs || [];
                for (const j of jobs.filter((x) => x.conclusion === 'failure').slice(0, 3)) {
                    const steps = (j.steps || []).filter((x: any) => x.conclusion === 'failure').map((x: any) => x.name).join(', ');
                    let tail = '';
                    try {
                        const r = await fetch(`${api}/repos/${repo.fullName}/actions/jobs/${j.id}/logs`, { headers: H, signal: AbortSignal.timeout(15000) });
                        if (r.ok) tail = (await r.text()).split('\n').map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, '')).filter((l) => l.trim()).slice(-80).join('\n').slice(-4500);
                    } catch { /* the log is a help, not a requirement */ }
                    parts.push(`Workflow "${f.name}", job "${j.name}"${steps ? `, failed step: ${steps}` : ''} — ${f.url}${tail ? `\nEnd of its log:\n${tail}` : ''}`);
                }
            }
        } catch { /* fall back to what we know */ }
        if (!parts.length) parts.push(...ci.failing.map((f) => `Workflow "${f.name}" failed — ${f.url}`));
        return parts;
    }
    async function ciFailureBrief(tid: string, repo: { fullName: string; installationId: string; defaultBranch?: string }, prUrl: string, ci: CiState): Promise<string> {
        const num = /\/pull\/(\d+)/.exec(prUrl)?.[1] || '';
        const parts = await ciFailureFacts(tid, repo, ci);
        return [`CI failed on pull request #${num} (commit ${ci.sha || 'latest'}).`, '', ...parts, '',
            `First find out whether THIS change caused the failure: run the failing tests on the base branch as well (${repo.defaultBranch || 'the default branch'}), without this change.`,
            '- If they fail there too, they were already broken: do NOT change unrelated code to make them pass. Say so plainly in your summary, listing the tests that were already failing. (They can be fixed in a separate work item from the PR gate.)',
            '- If this change caused them, fix the cause in this change, keep the new tests passing, and run the failing tests again before you finish.'].join('\n').slice(0, 7900);
    }
    async function ghReadToken(tid: string, repo: { fullName: string; installationId: string }): Promise<string | null> {
        const inst = (await ctxFor(tid).listInstallations()).find((i) => i.id === repo.installationId);
        const cfg = ghApp();
        return inst?.kind === 'app' && cfg
            ? (await mintInstallationToken(cfg, inst.installationId, { repositories: [repo.fullName.split('/').pop()!], permissions: { actions: 'read', pull_requests: 'read', metadata: 'read' } })).token
            : await secrets.get(ctxFor(tid), 'GITHUB_TOKEN');
    }

    async function openCiFix(installationGhId: number, fullName: string, run: any): Promise<void> {
        // One GitHub installation can be connected by several workspaces: each that connected this repository and
        // switched Auto-fix on gets its fix.
        for (const inst of await store.listInstallationsByGh(installationGhId)) await openCiFixFor(inst.tenantId, fullName, run).catch((e) => console.error('[ci-fix] failed for a workspace:', e?.message || e));
    }
    async function openCiFixFor(tid: string, fullName: string, run: any): Promise<void> {
        if (!(await governanceOf(tid)).autoFixCi) return;
        const ctx = ctxFor(tid);
        const repo = (await ctx.listRepos()).find((r) => r.fullName.toLowerCase() === fullName.toLowerCase());
        if (!repo) return;
        const title = `Fix failing CI: ${String(run.name || 'workflow').slice(0, 50)} on ${String(run.head_branch || 'branch').slice(0, 40)} (run #${run.run_number ?? run.id})`.slice(0, 120);
        if ((await ctx.listWorkItems({ limit: 100 })).items.some((w) => w.title === title)) return;   // one work item per red run
        if (String(run.head_branch || '').startsWith('aidlc/')) return;                                // never chase our own branches
        const rawRequest = [`CI is failing on ${fullName}.`, `Workflow: ${run.name} · branch: ${run.head_branch} · commit: ${String(run.head_sha || '').slice(0, 12)}`, `Run: ${run.html_url}`, '',
            'Reproduce the failure, find the root cause, and make the SMALLEST change that fixes it. Add or adjust a regression test so it cannot silently return. Do not disable or skip the failing check.'].join('\n');
        await openWork(tid, { id: 'ci', email: 'github-ci', role: 'automation' }, { repo, title, rawRequest, source: 'ci', detail: { run: run.html_url },
            signal: { kind: 'ci_failure', title: `${run.name} failed on ${run.head_branch}`, detail: `Commit ${String(run.head_sha || '').slice(0, 12)} · run #${run.run_number ?? run.id}`, source: 'GitHub Actions', link: String(run.html_url || '') || undefined } });
    }
    // ── pull requests ↔ GitHub ──────────────────────────────────────────────────────────────────────────────────────
    // The work item and its pull request stay in step whichever side a person acts on. On GitHub: a merge confirms the
    // merge (and counts as the approval, if it was still waiting); closing without merging closes the work item (reopening
    // reopens it); an approving review counts as that person's approval — under the SAME rules as approving here (who may
    // decide, no self-approval, several approvers) — when the reviewer is a member who signed in with GitHub; "request
    // changes" sends the work back like Request changes here; comments join the conversation. In Sliploop: approving marks
    // the draft pull request ready and says so on it; merging from here merges it on GitHub; rejecting or closing the work
    // item closes the pull request with the reason. Events about an item whose step is running wait until it finishes.
    type GhPrEvent = { kind: 'merged' | 'closed' | 'reopened' | 'review' | 'comment'; login: string; ghId: number; state?: string; body?: string; url?: string; at: string;
        /** set for an action taken in Sliploop: that member */ asUser?: string;
        /** the pull request it is about; the commit a review looked at; the review a comment belongs to; retries so far */ pr?: number; sha?: string; reviewId?: number; tries?: number };
    /** GitHub's GraphQL endpoint: api.github.com/graphql, or <host>/api/graphql on GitHub Enterprise (whose REST is /api/v3). */
    const graphqlUrl = (api: string): string => (/\/api\/v3$/.test(api) ? '__ABS__' + api.replace(/\/api\/v3$/, '/api/graphql') : '/graphql');
    /** The branch this work item's changes live on (the only branch its pull request may come from). */
    const workBranch = (engine: any): string => String(engine?.dev?.branch || engine?.sandbox?.branch || '');
    const prOf = (url: unknown): { fullName: string; number: number } | null => { const m = /^https?:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(String(url || '')); /* github.com or a GitHub Enterprise host */ return m ? { fullName: m[1], number: Number(m[2]) } : null; };
    const prKey = (fullName: string, n: number) => `${fullName.toLowerCase()}#${n}`;
    /** Is this work item really the one for this pull request — its own repository, in a workspace that installed THIS App
     *  installation? (A run writes its own state, so a pull-request address alone proves nothing.) */
    async function ownsPr(tid: string, wid: string, installGhId: number, fullName: string, headRef?: string, n?: number): Promise<boolean> {
        const c = ctxFor(tid), wi = await c.getWorkItem(wid), repo = wi ? await c.getRepo(wi.repoId) : null;
        if (!repo || repo.fullName.toLowerCase() !== fullName.toLowerCase()) return false;
        const eng = await store.docGet<any>(tid, ENGINE_DOC, wid);
        if (n !== undefined) { const p = prOf(eng?.deploy?.prUrl); if (!p || p.number !== n || p.fullName.toLowerCase() !== fullName.toLowerCase()) return false; }   // it must itself name this pull request
        if (headRef !== undefined) { const b = workBranch(eng); if (b && b !== headRef) return false; }   // its own branch, not just its repository
        const inst = (await c.listInstallations()).find((i) => i.id === repo.installationId);
        return !!inst && inst.kind === 'app' && inst.installationId === installGhId;
    }
    /** Every work item — in every workspace this App installation serves — whose saved state names this pull request. More
     *  than one = a conflict (a step's state is written by the step, so it can name someone else's pull request): then
     *  NONE of them is trusted with it, rather than whoever happened to claim it first. Bounded to that repository's items;
     *  cached for ten minutes per pull request. */
    const claimCache = new Map<string, { until: number; list: Array<{ tid: string; wid: string }> }>();
    async function claimantsOf(installGhId: number, fullName: string, n: number, fresh = false): Promise<Array<{ tid: string; wid: string }>> {
        const key = prKey(fullName, n), c = claimCache.get(key);
        if (!fresh && c && c.until > Date.now()) return c.list;
        const list: Array<{ tid: string; wid: string }> = [];
        for (const inst of await store.listInstallationsByGh(installGhId)) {
            const tid = inst.tenantId, repo = (await ctxFor(tid).listRepos()).find((r) => r.fullName.toLowerCase() === fullName.toLowerCase());
            if (!repo) continue;
            for (const wi of (await store.listWorkItems(tid, { limit: 5000 })).items.filter((x) => x.repoId === repo.id)) {
                const p = prOf((await store.docGet<any>(tid, ENGINE_DOC, wi.id))?.deploy?.prUrl);
                if (p && p.number === n && p.fullName.toLowerCase() === fullName.toLowerCase()) list.push({ tid, wid: wi.id });
            }
        }
        claimCache.set(key, { until: Date.now() + 60_000, list }); if (claimCache.size > 5000) claimCache.clear();   // short-lived: an item that starts naming it is seen within a minute
        return list;
    }
    const prMiss = new Map<string, number>();   // pull requests that are not Sliploop's: not searched again for a while
    async function itemForPr(installGhId: number, fullName: string, n: number, mayScan: boolean, headRef?: string): Promise<{ tid: string; wid: string } | null> {
        const key = prKey(fullName, n);
        const hit = await store.docGet<{ tid: string; wid: string }>(PLATFORM, PR_INDEX_DOC, key);
        if (hit && (await ownsPr(hit.tid, hit.wid, installGhId, fullName, headRef, n))) {
            const claim = await claimantsOf(installGhId, fullName, n);
            if (claim.length > 1) { console.error(`[github-pr] ${key} is claimed by ${claim.length} work items — not synced`); return null; }
            return hit;
        }
        if (!mayScan || (prMiss.get(key) || 0) > Date.now()) return null;
        // Not indexed yet (opened before this existed): find it once among the workspaces that installed the App on this repository.
        const found: Array<{ tid: string; wid: string }> = [];
        for (const inst of await store.listInstallationsByGh(installGhId)) {
            const tid = inst.tenantId;
            if (!(await ctxFor(tid).listRepos()).some((r) => r.fullName.toLowerCase() === fullName.toLowerCase())) continue;
            for (const d of await docListAll<any>(store, tid, ENGINE_DOC)) {
                const p = prOf(d.data?.deploy?.prUrl);
                if (p && p.fullName.toLowerCase() === fullName.toLowerCase() && p.number === n && (await ownsPr(tid, d.key, installGhId, fullName, headRef, n))) found.push({ tid, wid: d.key });
            }
        }
        if (found.length === 1) { await store.docPut(PLATFORM, PR_INDEX_DOC, key, found[0]); return found[0]; }
        if (found.length > 1) { console.error(`[github-pr] ${key} is claimed by ${found.length} work items — not synced`); return null; }
        prMiss.set(key, Date.now() + 10 * 60_000); if (prMiss.size > 5000) prMiss.clear();
        return null;
    }
    /** A webhook about a pull request. The signature was checked by the caller; nothing else in the payload is trusted to
     *  say WHICH workspace it is for — that comes from our own record of the installation and the work item's own PR. */
    async function onGithubPr(event: string, ev: any): Promise<void> {
        const fullName = String(ev.repository?.full_name || ''), instId = Number(ev.installation?.id || 0);
        const pr = ev.pull_request || (ev.issue?.pull_request ? ev.issue : null);
        const n = Number(pr?.number || 0);
        if (!fullName || !instId || !n) return;
        const at = new Date().toISOString();
        let e: GhPrEvent | null = null;
        const person = (u: any) => ({ login: String(u?.login || '').slice(0, 39), ghId: Number(u?.id) || 0, bot: String(u?.type) === 'Bot' });
        if (event === 'pull_request' && (ev.action === 'closed' || ev.action === 'reopened')) {
            if (ourBot(ev.sender)) return;   // our own merge / close / reopen coming back
            const by = person(ev.sender);
            e = { kind: ev.action === 'reopened' ? 'reopened' : pr.merged ? 'merged' : 'closed', ...by, at, url: pr.html_url, pr: n };
        } else if (event === 'pull_request_review' && ev.action === 'submitted') {
            const by = person(ev.review?.user); if (by.bot) return;
            const state = String(ev.review?.state || '').toLowerCase(), body = String(ev.review?.body || '').trim();
            if (state === 'commented' && !body) return;   // its inline comments arrive as their own events
            e = { kind: 'review', ...by, state, body, url: ev.review?.html_url, at: String(ev.review?.submitted_at || at), pr: n, sha: String(ev.review?.commit_id || '') || undefined, reviewId: Number(ev.review?.id) || undefined };
        } else if ((event === 'issue_comment' || event === 'pull_request_review_comment') && ev.action === 'created') {
            const by = person(ev.comment?.user); if (by.bot) return;   // our own notes (and other bots) are not conversation
            const where = event === 'pull_request_review_comment' && ev.comment?.path ? ` (on ${String(ev.comment.path).slice(0, 200)}${ev.comment.line ? ` line ${ev.comment.line}` : ''})` : '';
            e = { kind: 'comment', ...by, body: `${String(ev.comment?.body || '').trim()}${where}`, url: ev.comment?.html_url, at, pr: n, reviewId: Number(ev.comment?.pull_request_review_id) || undefined };
        }
        if (!e) return;
        // Only Sliploop's own pull requests (aidlc/* branches) are worth searching for. An issue comment carries no branch:
        // it may search too (a pull request opened before the index existed), and a miss is remembered for ten minutes.
        const head = ev.pull_request?.head?.ref;
        const hit = await itemForPr(instId, fullName, n, head === undefined || String(head).startsWith('aidlc/'), head === undefined ? undefined : String(head));
        if (hit) await applyGithubPr(hit.tid, hit.wid, e);
    }
    async function userForGithub(tid: string, ghId: number): Promise<User | null> {
        if (!ghId) return null;
        return (await ctxFor(tid).listUsers()).find((u) => !u.disabled && u.githubId === ghId) || null;
    }
    /** Something said on GitHub becomes part of the work item's conversation (the next step reads it). */
    /** A member's words on GitHub direct the work like a message here; anyone else's (a public repository lets anyone
     *  comment) are kept for people to read — 'external' — and never handed to the agent as an instruction. */
    async function noteFromGithub(tid: string, wid: string, e: GhPrEvent, text: string, member: User | null): Promise<void> {
        try { await ghNote(tid, wid, e, text, member); } finally { live.publish(tid, 'workitem', wid); }   // open screens show it at once
    }
    async function ghNote(tid: string, wid: string, e: GhPrEvent, text: string, member: User | null): Promise<void> {
        await docMutate<any>(store, tid, ENGINE_DOC, wid, (cur) => cur ? { ...cur, conversation: [...(cur.conversation || []), { role: member ? 'user' : 'external', stage: cur.status?.stage, text: text.slice(0, 8000), at: e.at, by: member ? member.email : `@${e.login} on GitHub`, source: 'github', url: e.url, ...(e.reviewId ? { reviewId: e.reviewId } : {}) }] } : undefined);
    }
    /** A review's line comments (GitHub sends them as separate events, in any order): fetched with the review and marked as
     *  taken, so the ones that arrive on their own afterwards are not added twice. Only a fetch that worked marks them. */
    async function reviewLines(tid: string, wid: string, e: GhPrEvent): Promise<string> {
        if (!e.reviewId) return '';
        const r = await prOnGithub(tid, wid, 'reviewComments', String(e.reviewId)).catch(() => null);
        if (!r) return '';
        await docMutate<{ ids: number[] }>(store, tid, 'gh_taken', wid, (cur) => ({ ids: [...(cur?.ids || []), e.reviewId!].slice(-200) }));
        const lines = (r.comments || []).map((c) => `- ${c.path}${c.line ? `:${c.line}` : ''} — ${c.body}`).join('\n').slice(0, 6000);
        return lines ? `\n\nOn the code:\n${lines}` : '';
    }
    /** The workspace has room for one more step now (the same limit every action here respects). */
    async function slotFree(tid: string): Promise<boolean> {
        const cap = Math.min(Number(((await store.getConfigRow(tid))?.overrides as any)?.maxConcurrentRuns) || 2, await concurrencyMax(tid));
        return (await ctxFor(tid).listRuns()).filter((r) => r.state === 'running' || r.state === 'queued').length < cap;
    }
    /** May this person, alone, approve this gate under the workspace's rules — the deciders, no self-approval, and the
     *  number of approvers? (gateDecision collects several approvals over time; a merge or a one-click merge cannot.) */
    async function mayApproveAlone(tid: string, actor: User, wid: string, kind: string): Promise<string | null> {
        const wi = await ctxFor(tid).getWorkItem(wid); if (!wi) return 'work item not found';
        const gov = await governanceOf(tid), rule = await gateRule(tid, actor, kind, gov, { wid, repoId: wi.repoId });
        if (!rule.allowed) return `this gate is decided by ${rule.who}`;
        if (!rule.restricted) return null;
        if (gov.blockSelfApproval && (await isOwnWork(tid, wi, actor)) && (await ctxFor(tid).listUsers()).filter((x) => !x.disabled).length > 1) return 'they submitted this work item, and someone else must approve it';
        if (gov.approvalsRequired > 1) return `this workspace needs ${gov.approvalsRequired} approvals`;
        return null;
    }
    /** Our own App's actions come back as events (a close after a reject here, a merge from here): never act on them twice. */
    const ourBot = (u: any): boolean => String(u?.type) === 'Bot' && (() => { const slug = ghApp()?.slug; return !slug || String(u?.login || '').toLowerCase() === `${slug.toLowerCase()}[bot]`; })();
    /** Hold an event until the item is idle and the workspace has room (applied by drainGithubPr). Merges, closes and
     *  reopens are never dropped; only conversation is capped. */
    async function holdGithubPr(tid: string, wid: string, e: GhPrEvent): Promise<void> {
        await store.docPut(PLATFORM, 'gh_pending_t', tid, { at: new Date().toISOString() });   // the minute sweep looks here
        await docMutate<{ events: GhPrEvent[] }>(store, tid, GH_PENDING_DOC, wid, (cur) => {
            const all = [...(cur?.events || []), e];
            const talk = all.filter((x) => x.kind === 'comment' || (x.kind === 'review' && x.state === 'commented'));
            const keep = new Set(talk.slice(-50));
            return { events: all.filter((x) => !(x.kind === 'comment' || (x.kind === 'review' && x.state === 'commented')) || keep.has(x)) };
        });
    }
    async function applyGithubPr(tid: string, wid: string, e: GhPrEvent): Promise<void> {
        const ctx = ctxFor(tid), wi = await ctx.getWorkItem(wid);
        if (!wi) return;
        // While a step runs, the work item's saved state is about to be replaced by the step's: wait for it.
        if ((await ctx.listRuns()).some((r) => r.workItemId === wid && (r.state === 'running' || r.state === 'queued'))) { await holdGithubPr(tid, wid, e); return; }
        const meta = await store.docGet<WiMeta>(tid, META_DOC, wid), engine = await store.docGet<any>(tid, ENGINE_DOC, wid);
        if (!engine) return;
        // Only the item's CURRENT pull request speaks for it: after a reject + re-run a new one is opened, and the old one's
        // reviews, merges and closes are about work that is no longer what is waiting here.
        if (e.pr && prOf(engine.deploy?.prUrl)?.number !== e.pr) return;
        const who = e.asUser ? (await ctx.listUsers()).find((u) => u.email === e.asUser && !u.disabled) || null : await userForGithub(tid, e.ghId);
        const actor: User = who || ({ id: `github:${e.login}`, email: `@${e.login} on GitHub`, role: 'member', tenantId: tid, createdAt: '' } as User);
        const gate = engine.status?.state === 'awaiting_gate' ? String(engine.gate?.kind || '') : '';
        const prGate = gate === 'pr_approval' || gate === 'merge_confirmation';
        const n = prOf(engine.deploy?.prUrl)?.number;
        const quote = (e.body ? `\n\n${e.body}` : '') + (e.kind === 'review' ? await reviewLines(tid, wid, e) : '');
        // A review decides only the version it looked at: one submitted before this gate opened (e.g. held while the agent
        // reworked the change) or on an older commit than the pull request's head is about earlier work.
        if (e.kind === 'review' && (e.state === 'approved' || e.state === 'changes_requested')) {
            const gateAt = String(engine.gate?.createdAt || '');
            let stale = !!gateAt && e.at < gateAt;
            if (!stale && e.sha) { const head = await prOnGithub(tid, wid, 'head').catch(() => null); if (head?.sha && head.sha !== e.sha) stale = true; }
            if (stale) { await noteFromGithub(tid, wid, e, `@${e.login} ${e.state === 'approved' ? 'approved' : 'requested changes on'} an earlier version of the pull request on GitHub — not counted for the current one.${quote}`, null); return; }
        }
        if (e.kind === 'merged') {
            if (engine.deploy?.mergedAt) return;   // already recorded (merged from here, or a redelivered event)
            if (meta?.closed) await docMutate<WiMeta>(store, tid, META_DOC, wid, (cur) => ({ ...(cur || { source: 'web' }), closed: null }));
            if (!prGate) { await audit(tid, actor, 'workitem.merged', wid, { title: wi.title, text: `pull request #${n} merged on GitHub by @${e.login}` }); await noteFromGithub(tid, wid, e, `Pull request #${n} was merged on GitHub by @${e.login}.`, who); return; }
            // At the PR-approval gate the merge also stands for the approval — but only when the person who merged could have
            // approved it alone here. Otherwise the merge is recorded as a fact, and the gate stays for someone who may decide it.
            const why = gate === 'pr_approval' ? (who ? await mayApproveAlone(tid, who, wid, 'pr_approval') : 'they have not signed in to this workspace with GitHub') : null;
            if (why) {
                await docMutate<any>(store, tid, ENGINE_DOC, wid, (cur) => cur ? { ...cur, deploy: { ...(cur.deploy || {}), mergedOnGithub: { by: `@${e.login}`, at: e.at, prUrl: cur.deploy?.prUrl } } } : undefined);
                await audit(tid, actor, 'workitem.merged_unapproved', wid, { title: wi.title, text: `pull request #${n} merged on GitHub by @${e.login} without approval here (${why})` });
                await noteFromGithub(tid, wid, e, `Pull request #${n} was merged on GitHub by @${e.login}, but that does not count as approval here: ${why}. Someone who decides this gate should approve it to finish the work item.`, null);
                return;
            }
            if (!(await slotFree(tid))) { await holdGithubPr(tid, wid, e); return; }   // applied when a step finishes
            if (!e.asUser && !e.tries) await audit(tid, actor, 'workitem.merged', wid, { title: wi.title, text: `pull request #${n} merged on GitHub by @${e.login}` });   // a merge from Sliploop was audited when it happened
            if (await runStep(tid, wid, { type: 'merged', by: who?.email || `@${e.login} on GitHub`, note: e.asUser ? 'merged from Sliploop' : `merged on GitHub by @${e.login}` })) return;
            // It did not start (out of credits, the repository was removed, a race): a merge is never dropped — try again later,
            // a few times, then say so where people will see it.
            const tries = (e.tries || 0) + 1;
            if (tries < 6) await holdGithubPr(tid, wid, { ...e, tries });
            else await noteFromGithub(tid, wid, e, `Pull request #${n} was merged on GitHub, but Sliploop could not record it (the step would not start) — confirm the merge here.`, null);
            return;
        }
        if (e.kind === 'closed') {
            if (meta?.closed || engine.deploy?.mergedAt) return;
            await docMutate<WiMeta>(store, tid, META_DOC, wid, (cur) => ({ ...(cur || { source: 'web' }), closed: { by: `@${e.login} on GitHub`, at: e.at, reason: `pull request #${n} was closed on GitHub without merging`, source: 'github' } as any }));
            await store.docDelete(PLATFORM, QUEUED_DOC, `${tid}_${wid}`).catch(() => undefined);
            await audit(tid, actor, 'workitem.closed', wid, { title: wi.title, text: `pull request #${n} closed on GitHub by @${e.login}` });
            return;
        }
        if (e.kind === 'reopened') {
            if ((meta?.closed as any)?.source !== 'github') return;   // closed by a person here: it stays closed
            await docMutate<WiMeta>(store, tid, META_DOC, wid, (cur) => ({ ...(cur || { source: 'web' }), closed: null }));
            await audit(tid, actor, 'workitem.reopened', wid, { title: wi.title, text: `pull request #${n} reopened on GitHub by @${e.login}` });
            return;
        }
        if (meta?.closed) return;
        if (e.kind === 'review' && e.state === 'approved') {
            if (gate === 'pr_approval' && who) {
                if (!(await slotFree(tid))) { await holdGithubPr(tid, wid, e); return; }
                // The reviewer's words go into the conversation BEFORE the approval starts a step: the step saves its own copy of
                // the item when it finishes, so a note written after it started would be lost.
                if (quote) await noteFromGithub(tid, wid, e, `Approved on GitHub by @${e.login}:${quote}`, who);
                const r = await gateDecision(tid, who, wid, 'approve', `approved on GitHub (@${e.login})`, { fromGithub: true, sha: e.sha });
                if (r.status === 409 && /running/.test(String(r.body?.error))) { await holdGithubPr(tid, wid, { ...e, body: '', reviewId: undefined }); return; }   // its words and line comments are already kept
                if (r.status < 300) return;
                await noteFromGithub(tid, wid, e, `@${e.login}'s approval on GitHub was not counted here: ${String(r.body?.error || 'not allowed').replace(/^you (have )?/, (m0, h) => (h ? 'they have ' : 'they '))}.`, null);   // written about them, not to them
                return;
            }
            await noteFromGithub(tid, wid, e, `@${e.login} approved the pull request on GitHub${gate === 'pr_approval' ? ' — not counted here: Sliploop cannot tell who they are. If that is a member, they can link their GitHub account in Settings → Your account and approve again on GitHub' : ''}.${quote}`, null);
            return;
        }
        if (e.kind === 'review' && e.state === 'changes_requested') {
            // The review's line comments are part of it (GitHub sends them as separate events, in any order): fetch them now.
            const text = `Changes requested on GitHub by @${e.login}:${quote || '\n\n(no comment given — read the review on GitHub)'}`;
            // Like Request changes here, and under the same rule: it re-runs the stage and reopens its gate (approvals given
            // are wiped), so only someone who may decide this gate can send it back. Anyone else's review is kept to read.
            if (prGate && who) {
                const rule = await gateRule(tid, who, gate, await governanceOf(tid), { wid, repoId: wi.repoId });
                if (!rule.allowed) { await noteFromGithub(tid, wid, e, `${text}\n\n(Not sent back: this gate is decided by ${rule.who}.)`, null); return; }
                if (!(await slotFree(tid))) { await holdGithubPr(tid, wid, e); return; }
                await audit(tid, who, 'workitem.message', wid, { title: wi.title, stage: engine.status?.stage, text: text.slice(0, 300) });
                await runStep(tid, wid, { type: 'message', text, by: who.email });
                return;
            }
            await noteFromGithub(tid, wid, e, text, null);
            return;
        }
        // A line comment of a review that was already taken in whole (a change request) is not news.
        if (e.kind === 'comment' && e.reviewId && (await store.docGet<{ ids: number[] }>(tid, 'gh_taken', wid))?.ids?.includes(e.reviewId)) return;   // already included with its review
        await noteFromGithub(tid, wid, e, e.kind === 'review' ? `Review on GitHub by @${e.login}:${quote}` : `Comment on GitHub by @${e.login}:${quote}`, who);
    }
    /** GitHub events that arrived while a step was running: applied now, in order (one that starts a step re-queues the rest). */
    async function drainGithubPr(tid: string, wid: string): Promise<void> {
        // Taken atomically: another server holding a new event, or draining too, can neither lose one nor apply one twice.
        let taken: GhPrEvent[] = [];
        await docMutate<{ events: GhPrEvent[] }>(store, tid, GH_PENDING_DOC, wid, (cur) => { taken = cur?.events || []; return taken.length ? { events: [] } : undefined; });
        for (const e of taken) await applyGithubPr(tid, wid, e).catch((err) => console.error('[github-pr] apply failed:', err?.message || err));
    }
    /** Act on the work item's pull request on GitHub, as the App (or the workspace's own token). Throws with GitHub's reason.
     *  Only ever the item's OWN pull request: in its own repository, from its own work branch (the address is written by the
     *  step, so on its own it proves nothing). */
    type PrResult = { ok: true; merged?: boolean; sha?: string; baseSha?: string; baseRef?: string; comments?: Array<{ path: string; line?: number; body: string }> };
    async function prOnGithub(tid: string, wid: string, what: 'comment' | 'ready' | 'merge' | 'close' | 'reopen' | 'head' | 'reviewComments' | 'check' | 'updateBranch', text?: string, prUrl?: string): Promise<PrResult | null> {
        const engine = await store.docGet<any>(tid, ENGINE_DOC, wid), p = prOf(prUrl || engine?.deploy?.prUrl);
        if (!p) return null;
        const c = ctxFor(tid), wi = await c.getWorkItem(wid), repo = wi ? await c.getRepo(wi.repoId) : null;
        const inst = repo ? (await c.listInstallations()).find((i) => i.id === repo.installationId) : null;
        if (!repo || !inst) return null;
        if (repo.fullName.toLowerCase() !== p.fullName.toLowerCase()) throw new Error(`the pull request on record is not in ${repo.fullName}`);
        const token = inst.kind === 'app' ? await deps.github.mintRepoToken(inst.installationId, repo.fullName) : (await deps.secrets.bundleForRun(c)).GITHUB_TOKEN;
        if (!token) return null;
        const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
        const call = async (method: string, pth: string, body?: unknown) => {
            const r = await fetch(pth.startsWith('__ABS__') ? pth.slice(7) : `${api}${pth}`, { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json', 'User-Agent': 'sliploop' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) });
            const j: any = await r.json().catch(() => ({}));
            if (!r.ok) throw Object.assign(new Error(String(j?.message || `GitHub answered ${r.status}`)), { status: r.status });
            if (Array.isArray(j?.errors) && j.errors.length) throw new Error(String(j.errors[0]?.message || 'GitHub refused the request'));   // GraphQL fails with a 200
            return j;
        };
        const base = `/repos/${repo.fullName}`;
        const cur = await call('GET', `${base}/pulls/${p.number}`);
        // Whose pull request is it? The address and the branch name both come from the step's own state, so neither proves it:
        // an App installation's pull request must have been OPENED BY OUR APP, and from the item's own (non-empty) work branch.
        const branch = workBranch(engine);
        if (!branch || cur.head?.ref !== branch) throw new Error(`pull request #${p.number} is not from this work item's branch`);
        if (inst.kind === 'app') { const slug = ghApp()?.slug; if (!slug || String(cur.user?.type) !== 'Bot' || String(cur.user?.login || '').toLowerCase() !== `${slug.toLowerCase()}[bot]`) throw new Error(`pull request #${p.number} was not opened by Sliploop`); }
        if (what === 'check' || what === 'head') return { ok: true, sha: cur.head?.sha, baseSha: cur.base?.sha, baseRef: cur.base?.ref, merged: !!cur.merged };
        // Bring the branch up to date with its base (GitHub's "Update branch"): only the base's commits come in.
        if (what === 'updateBranch') {
            if (cur.merged || cur.state !== 'open') throw new Error('the pull request is not open');
            await call('PUT', `${base}/pulls/${p.number}/update-branch`, { expected_head_sha: cur.head?.sha });
            return { ok: true };
        }
        if (what === 'reviewComments') {
            const list = await call('GET', `${base}/pulls/${p.number}/reviews/${Number(text)}/comments?per_page=100`);
            return { ok: true, comments: (Array.isArray(list) ? list : []).map((x: any) => ({ path: String(x.path || ''), line: Number(x.line || x.original_line) || undefined, body: String(x.body || '').slice(0, 1000) })) };
        }
        if (what === 'comment') { await call('POST', `${base}/issues/${p.number}/comments`, { body: String(text || '').slice(0, 60_000) }); return { ok: true }; }
        if (what === 'close' || what === 'reopen') { await call('PATCH', `${base}/pulls/${p.number}`, { state: what === 'close' ? 'closed' : 'open' }); return { ok: true }; }
        if (cur.draft) await call('POST', graphqlUrl(api), { query: 'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}', variables: { id: cur.node_id } });   // GitHub will not merge a draft
        if (what === 'ready') return { ok: true };
        if (cur.merged) return { ok: true, merged: true };
        // Exactly the commit that was approved — recorded when it was approved, for THIS pull request. No record (approved
        // automatically, or before this was kept) → not merged from here: GitHub, with its own review rules, is the place.
        const approved = await store.docGet<{ sha: string; prUrl?: string; baseRef?: string; baseSha?: string }>(tid, PR_APPROVED_DOC, wid);
        if (!approved?.sha || (approved.prUrl && approved.prUrl !== engine.deploy.prUrl)) throw new Error('Sliploop does not know which commit was approved — review and merge it on GitHub');
        // Merged only into the branch it was approved for: a pull request retargeted to another base needs a new review.
        if (approved.baseRef && cur.base?.ref !== approved.baseRef) throw new Error(`the pull request now targets ${cur.base?.ref}, not ${approved.baseRef} as approved — review it again`);
        let mergeSha = approved.sha;
        if (cur.head?.sha !== approved.sha) {
            // Moved since it was approved. Accepted only when what came in is provably just the BASE's work (an "Update
            // branch") — by exact file identity, no patch or position heuristics:
            //   1. the base's changes since the pull request branched off do not touch any of the pull request's own files, and
            //   2. everything that entered the branch since the approval is a file the base changed, with exactly the base's
            //      version of it (same blob — content and type).
            // Then the pull request's own files are byte-for-byte what was approved. If the base and the pull request changed
            // the same file, a person reviews it: that is exactly when a merge can change meaning.
            if (!approved.baseSha) throw new Error('it changed since it was approved, and this approval was given before Sliploop recorded which base it was approved against — review it, then merge on GitHub (or approve it here again)');
            const cmp = async (from: string, to: string) => await call('GET', `${base}/compare/${encodeURIComponent(from)}...${encodeURIComponent(to)}`);
            const filesOf = (c: any) => (Array.isArray(c?.files) && c.files.length < 300 ? c.files as any[] : null);
            const [cBase, cOwn, cEntered] = await Promise.all([cmp(approved.sha, cur.base.sha), cmp(cur.base.sha, approved.sha), cmp(approved.sha, cur.head.sha)]);
            // The approved commit must still be in the branch's history (a force-push could keep only part of the approved
            // commits — e.g. drop the one that added a check — and the rest would look like "only the base came in").
            if (cEntered?.merge_base_commit?.sha !== approved.sha) throw new Error('the branch was rewritten after it was approved — review it again, then merge on GitHub');
            const [baseSince, own, entered] = [filesOf(cBase), filesOf(cOwn), filesOf(cEntered)];
            if (!baseSince || !own || !entered) throw new Error('too large to check automatically — review it, then merge on GitHub');
            const names = (f: any) => [f.filename, f.previous_filename].filter(Boolean) as string[];
            const baseBlob = new Map(baseSince.map((f: any) => [f.filename, `${f.status}:${f.sha || ''}`]));
            const baseNames = new Set(baseSince.flatMap(names));
            const overlap = own.flatMap(names).some((n) => baseNames.has(n));
            const onlyBase = entered.every((f: any) => baseBlob.has(f.filename) && baseBlob.get(f.filename) === `${f.status}:${f.sha || ''}` && names(f).every((n) => baseNames.has(n)));
            if (overlap) throw new Error('the base changed some of the same files since it was approved — review the updated pull request, then merge on GitHub');
            if (!onlyBase) throw new Error('new commits were pushed after it was approved — review them, then merge on GitHub');
            mergeSha = cur.head.sha;   // only the base moved: the approved changes, on top of the current base
        }
        const r = await call('GET', `/repos/${repo.fullName}`).catch(() => ({}));
        const method = r.allow_squash_merge !== false ? 'squash' : r.allow_merge_commit !== false ? 'merge' : 'rebase';
        const m = await call('PUT', `${base}/pulls/${p.number}/merge`, { merge_method: method, sha: mergeSha });
        if (m.merged && mergeSha !== approved.sha) await store.docPut(tid, PR_APPROVED_DOC, wid, { ...approved, sha: mergeSha, baseSha: cur.base.sha, updatedFrom: approved.sha, at: new Date().toISOString() });   // only once merged
        return { ok: true, merged: !!m.merged };
    }
    /** Held GitHub events of every item in this workspace that is idle now — when the workspace has room. */
    async function drainHeldGithub(tid: string): Promise<void> {
        const held = (await store.docList<{ events: unknown[] }>(tid, GH_PENDING_DOC, { limit: 200 }).catch(() => [])).filter((h) => h.data?.events?.length);
        if (!held.length) { await store.docDelete(PLATFORM, 'gh_pending_t', tid).catch(() => undefined); return; }
        const active = new Set((await ctxFor(tid).listRuns()).filter((r) => r.state === 'running' || r.state === 'queued').map((r) => r.workItemId));
        for (const h of held) { if (active.has(h.key)) continue; if (!(await slotFree(tid))) return; await drainGithubPr(tid, h.key); }
    }
    /** Delivery ids are only needed while GitHub might redeliver (it retries for a few days at most). */
    async function pruneDeliveries(): Promise<void> {
        const cutoff = new Date(Date.now() - 4 * 86400e3).toISOString();
        const chatCut = new Date(Date.now() - 10 * 60_000).toISOString();
        for (const d of await docListAll<{ at: string }>(store, PLATFORM, 'chat_seen', 20_000).catch(() => [])) if (d.data?.at < chatCut) await store.docDelete(PLATFORM, 'chat_seen', d.key).catch(() => undefined);
        for (const d of await docListAll<{ at: string }>(store, PLATFORM, 'gh_delivery', 20_000).catch(() => [])) if (d.data?.at < cutoff) await store.docDelete(PLATFORM, 'gh_delivery', d.key).catch(() => undefined);
    }
    /** Index a work item's pull request — only once GitHub confirms it is in the item's repository AND from its own branch. */
    async function indexPr(tid: string, wid: string, prUrl?: string): Promise<void> {
        const url = prUrl || (await store.docGet<any>(tid, ENGINE_DOC, wid))?.deploy?.prUrl, p = prOf(url);
        if (!p) return;
        const key = prKey(p.fullName, p.number);
        const c = ctxFor(tid), wi = await c.getWorkItem(wid), repo = wi ? await c.getRepo(wi.repoId) : null;
        const inst = repo ? (await c.listInstallations()).find((i) => i.id === repo.installationId) : null;
        // Claimed by another work item too (in any workspace this installation serves)? Then by neither: drop the entry.
        if (inst?.kind === 'app') {
            const claim = await claimantsOf(inst.installationId, p.fullName, p.number, true);
            if (claim.some((x) => x.tid !== tid || x.wid !== wid)) { await store.docDelete(PLATFORM, PR_INDEX_DOC, key).catch(() => undefined); console.error(`[github-pr] ${key} is claimed by ${claim.length} work items — not synced`); return; }
        }
        const had = await store.docGet<{ tid: string; wid: string }>(PLATFORM, PR_INDEX_DOC, key);
        // An entry for another item that still NAMES this pull request is not re-pointed; one whose item does not (a step
        // that announced someone else's pull request) is not an owner at all.
        if (had && (had.tid !== tid || had.wid !== wid)) {
            const hp = prOf((await store.docGet<any>(had.tid, ENGINE_DOC, had.wid))?.deploy?.prUrl);
            if (hp && hp.number === p.number && hp.fullName.toLowerCase() === p.fullName.toLowerCase()) { console.error(`[github-pr] ${key} already belongs to another work item — not re-pointed`); return; }
        }
        const ok = await prOnGithub(tid, wid, 'check', undefined, url).catch((e) => { console.error(`[github-pr] not indexing ${wid}: ${e?.message || e}`); return null; });
        if (ok) { await store.docPut(PLATFORM, PR_INDEX_DOC, key, { tid, wid }); prMiss.delete(key); }
    }
    /** After a step: remember which pull request is this item's (GitHub events find it by that), and apply the GitHub
     *  events that arrived while it ran. */
    async function afterStepGithub(tid: string, wid: string): Promise<void> {
        try { await indexPr(tid, wid); await drainGithubPr(tid, wid); }
        catch (e: any) { console.error('[github-pr] after step:', e?.message || e); }
        await recordAutoApproval(tid, wid).catch((e) => console.error('[github-pr] auto-approval record:', e?.message || e));
    }
    /** A pull-request gate the workspace's governance approved automatically still names the commit it approved — the PR's
     *  head when it was approved — so "Merge on GitHub now" merges exactly that (and refuses if more was pushed). */
    async function recordAutoApproval(tid: string, wid: string): Promise<void> {
        const e = await store.docGet<any>(tid, ENGINE_DOC, wid);
        if (!(e?.status?.state === 'awaiting_gate' && e.gate?.kind === 'merge_confirmation' && /^auto/.test(String(e.deploy?.approvedBy || '')) && e.deploy?.prUrl)) return;
        const cur = await store.docGet<{ prUrl?: string }>(tid, PR_APPROVED_DOC, wid);
        if (cur?.prUrl === e.deploy.prUrl) return;
        const head = await prOnGithub(tid, wid, 'head').catch(() => null);
        if (head?.sha && head.baseRef) await store.docPut(tid, PR_APPROVED_DOC, wid, { sha: head.sha, prUrl: e.deploy.prUrl, baseRef: head.baseRef, baseSha: head.baseSha, at: new Date().toISOString(), auto: true });
    }
    /** Fire-and-forget: a note on the pull request about what happened here (never blocks or fails the action itself). */
    const tellPr = (tid: string, wid: string, what: 'comment' | 'ready' | 'close' | 'reopen', text?: string) => {
        void (async () => { try { if (what !== 'comment' && text) await prOnGithub(tid, wid, 'comment', text); await prOnGithub(tid, wid, what, text); }
            catch (err: any) { console.error(`[github-pr] ${what} failed for ${wid}:`, err?.message || err); } })();
    };

    /** Apply a paid order — the one place money becomes credits or a plan. Called by the checkout callback, the webhook and
     *  the reconciliation sweep; all three only name an order. What was paid is read from Razorpay's API every time, and
     *  must be a CAPTURED payment of exactly the order's amount in INR on exactly this order. Idempotent across instances:
     *  each payment is claimed once (atomic docCreate) before anything is granted, and the claim is released if granting fails. */
    async function settleOrder(tid: string, orderId: string, actor: User | null, via: string): Promise<{ state: 'paid' | 'pending' | 'mismatch' | 'unknown'; already?: boolean; plan?: string; until?: string }> {
        // Serialised per WORKSPACE (not per order): two plan payments settling together must each extend the plan.
        const lockKey = `pay/${tid}`, prev = verifying.get(lockKey) || Promise.resolve();
        let release!: () => void; const held = new Promise<void>((r) => { release = r; }); const mineLock = prev.then(() => held); verifying.set(lockKey, mineLock);
        await prev.catch(() => undefined);
        try {
            const rec = await store.docGet<{ orderId: string; amountPaise: number; credits: number; creditedAt?: string; plan?: string; days?: number; paymentId?: string }>(tid, ORDERS_DOC, orderId);
            if (!rec || !rzp) return { state: 'unknown' };
            if (rec.creditedAt) { await store.docDelete(PLATFORM, PAY_PENDING_DOC, orderId).catch(() => undefined); return { state: 'paid', already: true, ...(rec.plan ? { plan: rec.plan } : {}) }; }
            const pays = await rzp.orderPayments(orderId);
            const paid = pays.find((x) => x.status === 'captured' && x.orderId === orderId);
            if (!paid) return { state: 'pending' };
            if (paid.amount !== rec.amountPaise || paid.currency !== 'INR') {
                await store.docPut(tid, ORDERS_DOC, orderId, { ...rec, mismatch: { paymentId: paid.id, amount: paid.amount, currency: paid.currency, at: new Date().toISOString() } });
                await auditSys(tid, actor, 'billing.mismatch', orderId, { name: `paid ${paid.amount} ${paid.currency}, expected ${rec.amountPaise} INR`, via });
                return { state: 'mismatch' };
            }
            // Claim the payment so other instances back off. The claim is a courtesy, not the guarantee: the grant itself is
            // idempotent per payment (recorded in the same write as the balance / plan), so a claim left by a crash is simply
            // taken over after two minutes and finished — never applied twice, never stuck.
            if (!(await store.docCreate(PLATFORM, PAY_DONE_DOC, paid.id, { tid, orderId, at: new Date().toISOString(), via }))) {
                const c = await store.docGet<{ at: string }>(PLATFORM, PAY_DONE_DOC, paid.id);
                if (c && Date.now() - Date.parse(c.at) < 120e3) return { state: 'pending' };   // another instance is applying it right now
                await store.docPut(PLATFORM, PAY_DONE_DOC, paid.id, { tid, orderId, at: new Date().toISOString(), via: `${via} (took over)` });
            }
            let out: { plan?: string; until?: string } = {}, appliedNow = true;
            if (rec.plan === 'team') {   // a plan period: extend from whichever is later — now, or the current period's end
                // Compare-and-swap on the plan record: two payments settling on two servers each extend it, never one over the other.
                type PlanDoc = { plan?: string; until?: string; paymentId?: string; paymentIds?: string[] };
                await docMutate<PlanDoc>(store, tid, SETTINGS_DOC, 'plan', (cur) => {
                    const seen = [...(cur?.paymentIds || []), ...(cur?.paymentId ? [cur.paymentId] : [])];
                    if (seen.includes(paid.id)) { appliedNow = false; out = { plan: 'team', until: cur?.until }; return undefined; }
                    appliedNow = true;
                    const curUntil = cur?.plan === 'team' && cur.until && Date.parse(cur.until) > Date.now() ? Date.parse(cur.until) : 0;
                    const until = new Date(Math.max(Date.now(), curUntil) + (rec.days || 30) * 86400e3).toISOString();
                    out = { plan: 'team', until };
                    return { ...(cur || {}), plan: 'team', until, paymentId: paid.id, paymentIds: [...seen, paid.id].slice(-200) };   // ONE write: period + "this payment is in it"
                });
                if (appliedNow) await auditSys(tid, actor, 'billing.plan', orderId, { name: `Team until ${String(out.until).slice(0, 10)}`, via });
            } else {
                appliedNow = (await ledger.creditOnce(tid, rec.credits, paid.id)).applied;
                if (appliedNow) await auditSys(tid, actor, 'billing.topup', orderId, { name: `${rec.credits.toLocaleString('en-IN')} credits`, via });
            }
            await store.docPut(tid, ORDERS_DOC, orderId, { ...rec, paymentId: paid.id, creditedAt: new Date().toISOString(), via });
            await store.docDelete(PLATFORM, PAY_PENDING_DOC, orderId).catch(() => undefined);
            return { state: 'paid', already: !appliedNow, ...out };
        } finally { release(); if (verifying.get(lockKey) === mineLock) verifying.delete(lockKey); }
    }
    /** Audit as a person, or as the system when Razorpay (webhook / sweep) applied the payment. */
    async function auditSys(tid: string, actor: User | null, action: string, target: string, detail: Record<string, unknown>) {
        if (actor) return audit(tid, actor, action, target, detail);
        return audit(tid, { id: 'system', email: 'Razorpay', role: 'owner' } as unknown as User, action, target, detail);
    }
    /** Reconciliation by polling with a polynomial back-off: check n happens at t(n) = PAY_POLL_BASE_S × n³ after the order
     *  was created (30 s, 4 m, 13.5 m, 32 m, 1 h, 1.8 h … 2.8 days) — often while a payment is fresh, rarely later — with one
     *  last check at PAY_POLL_MAX (3 days), then the order is given up. So a payment whose browser closed early AND whose
     *  webhook was lost is still applied, without asking Razorpay about every open order every few minutes. */
    const PAY_POLL_BASE_S = 30, PAY_POLL_MAX_MS = 3 * 86400e3;
    const payPollAt = (createdMs: number, n: number) => createdMs + Math.min(PAY_POLL_MAX_MS, PAY_POLL_BASE_S * 1000 * n ** 3);
    let reconciling = false;
    async function reconcilePayments(now = Date.now()): Promise<number> {
        if (!rzp || reconciling) return 0;   // one pass at a time: a slow Razorpay must not stack passes up
        reconciling = true;
        try { return await reconcileOnce(now); } finally { reconciling = false; }
    }
    async function reconcileOnce(now: number): Promise<number> {
        if (!rzp) return 0;
        let applied = 0;
        for (const d of await store.docList<{ tid: string; at: string; n?: number; nextAt?: string }>(PLATFORM, PAY_PENDING_DOC, { limit: 1000 })) {
            const created = Date.parse(d.data.at), n = d.data.n || 1;
            const due = d.data.nextAt ? Date.parse(d.data.nextAt) : payPollAt(created, n);
            if (now < due) continue;
            const r = await settleOrder(d.data.tid, d.key, null, `reconcile#${n}`).catch((e) => { console.error('[razorpay] reconcile', d.key, e?.message || e); return null; });
            if (r?.state === 'paid') { if (!r.already) applied++; continue; }   // settleOrder marked the order and removed it
            if (r?.state === 'unknown' || r?.state === 'mismatch' || due >= created + PAY_POLL_MAX_MS || now >= created + PAY_POLL_MAX_MS) { await store.docDelete(PLATFORM, PAY_PENDING_DOC, d.key).catch(() => undefined); continue; }   // last check done: give up
            await store.docPut(PLATFORM, PAY_PENDING_DOC, d.key, { ...d.data, n: n + 1, nextAt: new Date(payPollAt(created, n + 1)).toISOString() });
        }
        return applied;
    }

    /** The audit log keeps AUDIT_RETENTION_DAYS (90 by default; AIDLC_AUDIT_RETENTION_DAYS overrides). Older entries are
     *  removed, oldest first, at most once an hour per workspace — export the CSV first if you need them longer. */
    const AUDIT_RETENTION_DAYS = () => Math.max(7, Number(process.env.AIDLC_AUDIT_RETENTION_DAYS) || 90);
    const auditPruned = new Map<string, number>();
    async function pruneAudit(tid: string): Promise<void> {
        if (Date.now() - (auditPruned.get(tid) || 0) < 3600e3) return; auditPruned.set(tid, Date.now());
        const cutoff = new Date(Date.now() - AUDIT_RETENTION_DAYS() * 86400e3).toISOString();
        for (let pass = 0; pass < 20; pass++) {
            const old = (await store.docList<AuditEntry>(tid, AUDIT_DOC, { limit: 500, asc: true }).catch(() => [])).filter((d) => d.key < cutoff);   // keys start with the time
            for (const d of old) await store.docDelete(tid, AUDIT_DOC, d.key).catch(() => undefined);
            if (old.length < 500) break;
        }
    }
    /** Append-only: entries are only ever added, keyed by time so they list newest-first. */
    async function audit(tid: string, actor: User, action: string, target: string, detail?: Record<string, unknown>): Promise<void> {
        listCache.delete(tid);   // someone just changed something: the next listing shows it at once
        const ch = changeOfAudit(action, target); if (ch) live.publish(tid, ch.k, ch.id); live.publish(tid, 'audit');   // …and every open screen hears about it
        const at = new Date().toISOString();
        const entry: AuditEntry = { at, actor: actor.email, actorId: actor.id, role: actor.role, action, target, detail };
        // The sequence keeps two entries written in the same millisecond in the order they happened.
        await store.docPut(tid, AUDIT_DOC, `${at}_${String(++auditSeq % 1e6).padStart(6, '0')}${Math.random().toString(36).slice(2, 6)}`, entry).catch((e) => console.error('[audit] write failed:', e?.message || e));
        void pruneAudit(tid);
        // Every recorded action on a work item is also its "last updated by".
        if (action.startsWith('workitem.') && /^wi_[A-Za-z0-9_]+$/.test(target) && action !== 'workitem.submitted') await touched(tid, target, actor.email);
    }

    /** A run lives in the control plane's memory while it executes. If the process restarted mid-run, that
     *  run can never finish — mark it failed so it stops counting against the tenant's concurrency cap. */
    // ── runs survive the process that started them ───────────────────────────────────────────────────────
    // Everything an in-flight run needs from the control plane is in the database: who it belongs to, its work item
    // and repository, its sandbox, its deadline, and (sealed with the master key) the secrets to redact from its
    // reports and its one-time job hand-off. So when the process that started a run is gone — a deploy replaced
    // it, or it crashed — the runner reports to any other instance, which finishes the run exactly as the original
    // would have (finishRun is shared). While the original is alive, it handles its own runs (fast path).
    interface RunRec { tenantId?: string; workItemId: string; repoId: string; action?: string; sandboxRef?: string; deadline?: number; pod?: string; sealed?: string; boot?: { hash: string; sealed: string } | null }
    function mergeRunRec(rid: string, fn: (cur: Partial<RunRec>) => Partial<RunRec>): Promise<void> {
        return artifactTurn(`run/${rid}`, async () => { const cur = (await store.docGet<RunRec>(PLATFORM, RUN_REC_DOC, rid)) || {}; await store.docPut(PLATFORM, RUN_REC_DOC, rid, { ...cur, ...fn(cur) }); });
    }
    hub.cancelled = (rid) => cancelReason(deps, rid);
    const inflight = lifeOf(deps).inflight;   // this control plane's runs, for their whole life
    hub.persist = {
        registered: (rid, tid, secrets) => { void mergeRunRec(rid, (cur) => ({ tenantId: tid, sealed: sealJson({ ...(openJson<Record<string, string>>(cur.sealed) || {}), ...secrets }) })).catch(() => undefined); },
        bootstrapped: (rid, hash, payload) => { void mergeRunRec(rid, () => ({ boot: { hash, sealed: sealJson(payload) } })).catch(() => undefined); },
        // One counter per run PER INSTANCE: only this process writes its own, so there is nothing to race (summed on read).
        proxied: (rid, n, raw = n) => { void docMutate<{ n: number; raw?: number }>(store, PLATFORM, useKind(rid), POD, (cur) => ({ n: (cur?.n || 0) + n, raw: (cur?.raw ?? cur?.n ?? 0) + raw })).catch(() => undefined); },
    };
    const useKind = (rid: string) => `use:${rid}`.slice(0, 40);
    interface TakenRun { rid: string; tid: string; rec: RunRec; secrets: Record<string, string> }
    /** May this caller report for this run, here? The run's own token (signed; any instance can check it), a record
     *  of the run, and the run still in progress. */
    async function takeover(rid: string, auth?: string): Promise<{ status?: number; error?: string; run?: TakenRun }> {
        const c = verifyToken(/^Bearer\s+(.+)$/i.exec(String(auth || '').trim())?.[1]);
        if (!c || c.role !== 'runner' || c.sub !== rid) return { status: 401, error: 'not authorized for this run' };
        const rec = await store.docGet<RunRec>(PLATFORM, RUN_REC_DOC, rid);
        if (!rec || rec.tenantId !== c.tid || !rec.workItemId) return { status: 410, error: 'run is no longer active' };
        const run = await store.getRun(c.tid, rid);
        if (!run || (run.state !== 'running' && run.state !== 'queued')) return { status: 410, error: 'run is no longer active' };
        return { run: { rid, tid: c.tid, rec, secrets: openJson<Record<string, string>>(rec.sealed) || {} } };
    }
    // Events from a taken-over run keep their order: one writer per run in this process, numbering after the last stored event.
    const takeSeq = new Map<string, { next: number; chain: Promise<void> }>();
    async function takeoverEmit(t: TakenRun, type: string, payload?: Record<string, unknown>): Promise<void> {
        let st = takeSeq.get(t.rid);
        if (!st) { const evs = await store.listEvents(t.tid, t.rid); st = { next: (evs[evs.length - 1]?.seq ?? -1) + 1, chain: Promise.resolve() }; takeSeq.set(t.rid, st); }
        const s0 = st;
        s0.chain = s0.chain.then(async () => { await store.appendEvent({ tenantId: t.tid, runId: t.rid, seq: s0.next++, ts: new Date().toISOString(), type, payload: payload ? redactSecrets(payload, t.secrets) : undefined }); }).catch(() => undefined);
        await s0.chain;
    }
    async function takeoverEvents(t: TakenRun, events: Array<{ type?: unknown; payload?: unknown }>): Promise<void> {
        const st = takeSeq.get(t.rid);
        if (st) { const evs = await store.listEvents(t.tid, t.rid); st.next = Math.max(st.next, (evs[evs.length - 1]?.seq ?? -1) + 1); }
        for (const e of events) {
            const type = String(e?.type || '').slice(0, 80); if (!type) continue;
            let payload = e?.payload && typeof e.payload === 'object' ? (e.payload as Record<string, unknown>) : undefined;
            if (payload && JSON.stringify(payload).length > 6 * 1024 * 1024) payload = { truncated: true };
            await takeoverEmit(t, type, payload);
        }
    }
    /** What dispatch hands a run at its start, rebuilt from the database. */
    async function takeoverInput(t: TakenRun): Promise<Record<string, unknown>> {
        const engineItem = t.rec.action && t.rec.action !== 'start' ? await store.docGet(t.tid, ENGINE_DOC, t.rec.workItemId) : undefined;
        const meta = await store.docGet<WiMeta>(t.tid, META_DOC, t.rec.workItemId);
        const attachments: Array<{ name: string; mimeType: string; dataBase64: string }> = [];
        for (const a of (meta?.attachments || []).slice(0, 8)) { const d = await store.docGet<{ name: string; mimeType: string; dataBase64: string }>(t.tid, ATTACH_DOC, a.id); if (d?.dataBase64) attachments.push({ name: d.name, mimeType: d.mimeType, dataBase64: d.dataBase64 }); }
        return { engineItem, attachments, spine: await store.docGet(t.tid, CONTEXT_DOC, t.rec.repoId) };
    }
    const RESULT_STATES = new Set(['queued', 'running', 'awaiting_gate', 'awaiting_input', 'passed', 'failed']);
    async function takeoverResult(t: TakenRun, body: any): Promise<void> {
        const emit = (type: string, payload?: Record<string, unknown>) => takeoverEmit(t, type, payload);
        const ctx = ctxFor(t.tid);
        if (body?.error != null || !body?.output) {
            const err = Object.assign(new Error(redactSecrets(String(body?.error || 'runner reported no output'), t.secrets).slice(0, 2000)), { spent: { costTokens: Math.max(0, Number(body?.spent?.costTokens) || 0), inputTokens: Math.max(0, Number(body?.spent?.inputTokens) || 0), cachedTokens: Math.max(0, Number(body?.spent?.cachedTokens) || 0) } });
            await finishRun(deps, ctx, t.rid, t.rec.workItemId, { error: err }, emit);
        } else {
            const o = body.output;
            await finishRun(deps, ctx, t.rid, t.rec.workItemId, { output: { state: RESULT_STATES.has(String(o.state)) ? o.state : 'failed', costTokens: Math.max(0, Number(o.costTokens) || 0), prUrl: typeof o.prUrl === 'string' ? redactSecrets(o.prUrl, t.secrets).slice(0, 2000) : undefined, stage: typeof o.stage === 'string' ? o.stage.slice(0, 80) : undefined, inputTokens: Math.max(0, Number(o.inputTokens) || 0), cachedTokens: Math.max(0, Number(o.cachedTokens) || 0) } }, emit);
        }
        await afterTakenRun(t, emit);
    }
    function inflightCount(): number { return new Set([...inflight, ...hub.activeIds()]).size; }
    /** After a run finished somewhere other than where it started: remove its sandbox, forget its record, carry on. */
    async function afterTakenRun(t: TakenRun, emit: (type: string, payload?: Record<string, unknown>) => Promise<void>): Promise<void> {
        if (t.rec.sandboxRef) { await picked.provider.cleanup?.(t.rec.sandboxRef).catch(() => undefined); await emit('sandbox.destroyed'); }
        takeSeq.delete(t.rid);
        const ownerStillHere = await ownerAlive(t.rid).catch(() => false);   // then IT tells the channel and starts queued work, when it notices
        await deps.forgetRun!(t.rid).catch(() => undefined);
        if (!ownerStillHere) { await notifyStopped(t.tid, t.rec.workItemId).catch(() => undefined); await afterStepGithub(t.tid, t.rec.workItemId); await startQueued(t.tid).catch(() => undefined); }
    }
    async function claimDurable(rid: string, code: unknown): Promise<unknown | null> {
        if (typeof code !== 'string') return null;
        return artifactTurn(`run/${rid}`, async () => {
            const rec = await store.docGet<RunRec>(PLATFORM, RUN_REC_DOC, rid);
            if (!rec?.boot) return null;
            const h = crypto.createHash('sha256').update(code).digest('hex');
            if (h.length !== rec.boot.hash.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(rec.boot.hash))) return null;
            const payload = openJson(rec.boot.sealed);
            await store.docPut(PLATFORM, RUN_REC_DOC, rid, { ...rec, boot: null });   // once
            return payload;
        });
    }
    /** Stop a running step. Its sandbox is removed (the work it was doing stops); the work item keeps the state it
     *  had saved before, so it can be continued or revised later. Works on any instance. */
    /** 'stopped' = it will stop · 'requested' = handed to the instance looking after it (it stops within seconds) ·
     *  'finished' = its work was already done (it is being saved) — nothing to stop. */
    async function stopRun(tid: string, rid: string, why: string): Promise<'stopped' | 'requested' | 'finished'> {
        if (hub.has(rid)) { hub.fail(rid, new Error(why)); return 'stopped'; }   // its sandbox is working for this process: end it now
        if (inflight.has(rid)) return requestCancel(deps, rid, why) ? 'stopped' : 'finished';   // being set up (or saved) here
        if (await ownerAlive(rid)) { await store.docPut(PLATFORM, STOP_REQ_DOC, rid, { tenantId: tid, why, at: new Date().toISOString() }); return 'requested'; }
        // Nobody is looking after it any more: stop its sandbox and finish it here.
        const rec = await store.docGet<RunRec>(PLATFORM, RUN_REC_DOC, rid);
        if (rec?.sandboxRef) await picked.provider.cleanup?.(rec.sandboxRef).catch(() => undefined);
        const t: TakenRun = { rid, tid, rec: rec || { workItemId: (await store.getRun(tid, rid))?.workItemId || '', repoId: '' }, secrets: openJson<Record<string, string>>(rec?.sealed) || {} };
        await finishRun(deps, ctxFor(tid), rid, t.rec.workItemId, { error: new Error(why) }, (type, payload) => takeoverEmit(t, type, payload));
        takeSeq.delete(rid); await deps.forgetRun!(rid).catch(() => undefined);
        return 'stopped';
    }
    /** Stops another instance handed to this one (the run's own instance is the only one that can end it cleanly). */
    async function pollStops(): Promise<number> {
        let n = 0;
        for (const rid of new Set([...inflight, ...hub.activeIds()])) {
            const req0 = await store.docGet<{ tenantId: string; why: string }>(PLATFORM, STOP_REQ_DOC, rid).catch(() => null);
            if (!req0) continue;
            await store.docDelete(PLATFORM, STOP_REQ_DOC, rid).catch(() => undefined);
            await stopRun(req0.tenantId, rid, req0.why); n++;
        }
        return n;
    }

    /** Record who last acted on a work item (an action, a gate decision, stop/close/reopen), and when. */
    async function touched(tid: string, wid: string, who: string): Promise<void> {
        await docMutate<WiMeta>(store, tid, META_DOC, wid, (cur) => { const now = cur || { source: 'web' }; return { ...now, lastActionBy: who, lastActionAt: new Date().toISOString() }; }).catch(() => undefined);
    }
    /** A person's display name (or email) from a user id / email / API-key id, for "created by" and "updated by". */
    const nameCache = new Map<string, { at: number; v: string }>();
    async function nameOf(tid: string, who: string): Promise<string> {
        if (!who) return ''; const k = `${tid}/${who}`, hit = nameCache.get(k); if (hit && Date.now() - hit.at < 60_000) return hit.v;
        let v = who;
        if (who.startsWith('key:')) v = `API key ${(await store.docGet<ApiKey>(tid, KEYS_DOC, who.slice(4)))?.name || ''}`.trim();
        else if (!who.includes('@') && !who.includes(':')) { const u = await store.getUser(tid, who).catch(() => null); v = u ? (u.name || u.email) : who; }
        nameCache.set(k, { at: Date.now(), v }); if (nameCache.size > 5000) nameCache.clear();
        return v;
    }
    /** A correction a person gave at a gate (reject note, Send back / Request changes, a message while it waits) is
     *  remembered twice: at once for the rest of THIS work item, and as a PROPOSAL for every later work item on the same
     *  repository and stage — which a person approves before any other work item sees it. Best effort: never blocks the action. */
    async function learnFromFeedback(tid: string, actor: User, wi: { id: string; repoId: string }, stage: string, raw: string, type: 'gate' | 'revise' | 'message'): Promise<void> {
        const text = String(raw || '').replace(/\s+/g, ' ').trim();
        if (text.length < 12 || /^re-?run this stage\.?$/i.test(text) || !/^[a-z_]{2,20}$/.test(stage)) return;
        try {
            const src = { type, workItemId: wi.id, note: text.slice(0, 500) } as Memory['source'];
            const here = await createMemory(store, tid, { level: 'workitem', scopeId: wi.id, repoId: wi.repoId, stage, kind: 'decision', text, source: src, by: actor.email, byId: actor.id, active: true, redact: true });
            const later = await createMemory(store, tid, { level: 'stage', scopeId: wi.repoId, stage, kind: 'lesson', text, source: src, by: actor.email, byId: actor.id, active: false, redact: true });
            if (!here.duplicate) await audit(tid, actor, 'memory.added', here.memory.id, { name: text.slice(0, 120), level: 'workitem', from: type });
            if (!later.duplicate) await audit(tid, actor, 'memory.proposed', later.memory.id, { name: text.slice(0, 120), level: 'stage', from: type });
        } catch (e) { if (!(e instanceof MemoryError)) console.error('[memory] could not record feedback:', (e as Error)?.message || e); }
    }

    /** "Remembered for this stage": the notes each stage was given the LAST time it ran (from its memory_used event). */
    /** A product or group was removed: its notes (and files) can reach no run any more. Bin them — restorable for 30 days
     *  if it was a mistake — rather than leave them active and unreachable. */
    async function binScoped(tid: string, level: 'product' | 'group', scopeId: string, by: string): Promise<{ memories: number; files: number }> {
        let memories = 0, files = 0;
        for (const m of (await allMemories(store, tid)).filter((x) => x.level === level && x.scopeId === scopeId && x.status !== 'binned')) { await setStatus(store, tid, m.id, 'binned', by).catch(() => undefined); memories++; }
        if (level === 'product') for (const k of (await allKnowledge(store, tid)).filter((x) => x.scope === 'product' && x.scopeId === scopeId && x.status !== 'binned')) { await setKnowledgeStatus(store, tid, k.id, 'binned', by, () => true).catch(() => undefined); files++; }
        return { memories, files };
    }
    async function memoryUsedBy(tid: string, wid: string, actor: { id: string; role: string; email?: string }): Promise<Record<string, { tokens: number; notes: Array<Pick<Memory, 'id' | 'level' | 'text' | 'status' | 'helpful' | 'wrong'> & { canManage?: boolean }> }>> {
        const last = (await store.docGet<Record<string, { ids: string[]; tokens: number }>>(tid, MEMORY_USED_DOC, wid)) || {};
        const stages = Object.entries(last).filter(([, u]) => u && Array.isArray(u.ids));
        if (!stages.length) return {};
        const admin = actor.role === 'owner' || actor.role === 'admin', gates = admin || actor.role === 'manager';
        const mine = new Set((await groupsOf(tid)).filter((g) => g.members.includes(actor.id) || (!!actor.email && g.members.includes(actor.email))).map((g) => g.id));   // read once
        const byId = new Map<string, Memory | null>();
        for (const id of new Set(stages.flatMap(([, u]) => u.ids.slice(0, 60)))) byId.set(id, await getMemory(store, tid, id));   // each note read once, however many stages used it
        const out: Record<string, { tokens: number; notes: Array<Pick<Memory, 'id' | 'level' | 'text' | 'status' | 'helpful' | 'wrong'> & { canManage?: boolean }> }> = {};
        for (const [stage, u] of stages) {
            const notes = [];
            for (const id of u.ids.slice(0, 60)) {
                const mm = byId.get(id); if (!mm) continue;
                const hidden = (mm.level === 'person' && mm.scopeId !== actor.id && !admin) || (mm.level === 'group' && !gates && !mine.has(mm.scopeId));
                const canManage = mm.level === 'person' ? (mm.scopeId === actor.id || admin) : mm.level === 'workspace' ? admin : gates;
                notes.push(hidden ? { id: '', level: mm.level, text: mm.level === 'person' ? 'A personal note of the person who asked (only they and admins can read it)' : 'A note of one of their groups', status: mm.status, helpful: 0, wrong: 0 }
                    : { id: mm.id, level: mm.level, text: mm.text, status: mm.status, helpful: mm.helpful, wrong: mm.wrong, canManage });
            }
            out[stage] = { tokens: u.tokens, notes };
        }
        return out;
    }

    async function submitterOf(tid: string, wi: { id: string; createdBy: string }): Promise<string> {
        let who = wi.createdBy;
        if (who.startsWith('key:')) who = (await store.docGet<ApiKey>(tid, KEYS_DOC, who.slice(4)))?.createdBy || who;
        else who = (await store.docGet<WiMeta>(tid, META_DOC, wi.id))?.submittedBy || who;
        return who;
    }
    /** This process is waiting on a run that another instance has already finished: stop waiting (without finishing it again). */
    async function releaseFinishedElsewhere(): Promise<void> {
        for (const rid of hub.activeIds()) {
            const tid = hub.tenantOf(rid); if (!tid) continue;
            const run = await store.getRun(tid, rid).catch(() => null);
            if (run && run.state !== 'running' && run.state !== 'queued') hub.settledElsewhere(rid);
        }
    }

    // ── restarts and deploys ─────────────────────────────────────────────────────────────────────────────
    // A deploy starts a new control plane while the old one is still finishing its runs (it drains; see server.ts).
    // Each process says it is alive every 30 s; a run is only "interrupted" when the process that owns it has stopped
    // saying so — never just because THIS process did not start it.
    async function heartbeat(): Promise<void> { await store.docPut(PLATFORM, PODS_DOC, POD, { at: new Date().toISOString(), draining: shuttingDown }); }
    let shuttingDown = false;
    function drain(): number { shuttingDown = true; return inflightCount(); }
    async function ownerAlive(runId: string): Promise<boolean> {
        const o = await store.docGet<{ pod: string }>(PLATFORM, RUN_OWNER_DOC, runId);
        if (!o?.pod) return false;
        if (o.pod === POD) return inflight.has(runId) || hub.has(runId);
        const b = await store.docGet<{ at: string }>(PLATFORM, PODS_DOC, o.pod);
        return !!b && Date.now() - Date.parse(b.at) < 100_000;
    }
    async function reapInterruptedRuns(): Promise<number> {
        await releaseFinishedElsewhere().catch(() => undefined);
        const stuck = (await store.listActiveRuns()).filter((r) => !hub.has(r.id) && !inflight.has(r.id));
        let reaped = 0;
        for (const r of stuck) {
            const rec = await store.docGet<RunRec>(PLATFORM, RUN_REC_DOC, r.id);
            const pastDeadline = !!rec?.deadline && Date.now() > rec.deadline;
            if (!pastDeadline && await ownerAlive(r.id)) continue;   // the process that started it is still looking after it
            // Its process is gone, but its sandbox may still be working — its runner will report to this instance.
            if (!pastDeadline && rec?.sandboxRef && picked.provider.status) {
                const st = await picked.provider.status(rec.sandboxRef);
                if (st === 'active' || st === 'unknown') continue;
                if (st === 'succeeded' && Date.now() - Date.parse(r.updatedAt) < 120_000) continue;   // its last report may still be arriving
            }
            if (rec?.sandboxRef) await picked.provider.cleanup?.(rec.sandboxRef).catch(() => undefined);
            reaped++;
            // Finished like any other run — so the model calls it made through the proxy are still billed.
            const t: TakenRun = { rid: r.id, tid: r.tenantId, rec: rec || { workItemId: r.workItemId, repoId: '' }, secrets: openJson<Record<string, string>>(rec?.sealed) || {} };
            await finishRun(deps, ctxFor(r.tenantId), r.id, r.workItemId, { error: new Error('this run was interrupted by a platform restart — submit it again') }, (type, payload) => takeoverEmit(t, type, payload)).catch(() => undefined);
            if ((await store.getRun(r.tenantId, r.id))?.state === 'running') await store.updateRun(r.tenantId, r.id, { state: 'failed' });   // never leave it running
            takeSeq.delete(r.id); await deps.forgetRun!(r.id).catch(() => undefined);
        }
        return reaped;
    }

    return { server, hub, deps, sandboxKind: picked.kind, engineKind, reapInterruptedRuns, pingIndexNow, tickSchedules, heartbeat, drain, isDraining: () => shuttingDown, inflightCount, pollStops, reconcilePayments, pollLive: () => live.poll(), live, releaseTick: () => release.sweep() };
}

/** Browsers get the session as an HttpOnly cookie and never see the token. An API client that wants the
 *  token itself (to send as Authorization: Bearer) asks for it with `X-Auth-Mode: token`. */
function tokenIfAsked(req: http.IncomingMessage, token: string): { token?: string } {
    return String(req.headers['x-auth-mode'] || '').toLowerCase() === 'token' ? { token } : {};
}

/** Never send a password hash to a browser. */
function publicUser<T extends { passwordHash?: string }>(u: T): Omit<T, 'passwordHash'> & { hasPassword: boolean } {
    const { passwordHash, ...rest } = u;
    delete (rest as any).sessionVersion;
    return { ...rest, hasPassword: !!passwordHash };   // the UI needs to know whether to ask for the current one
}


const KEYS_DOC = 'apikeys', APPROVALS_DOC = 'approvals';
interface ApiKey { id: string; name: string; hash: string; last4: string; createdBy: string; createdAt: string; lastUsedAt?: string; revokedAt?: string }
interface Rule { id: string; text: string; source: string; createdBy: string; createdAt: string; enabled: boolean }
const sha256 = (v: string): string => crypto.createHash('sha256').update(v).digest('hex');
/** One approval record per gate INSTANCE (a re-opened gate needs fresh approvals). */
const approvalKey = (wid: string, gate: { kind: string; createdAt?: string }): string => `${wid}__${gate.kind}__${gate.createdAt || ''}`.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 190);

// ── work-item status, derived from the engine's document ────────────────────────────────────────────────
const AUDIT_DOC = 'audit';
interface AuditEntry { at: string; actor: string; actorId: string; role: string; action: string; target: string; detail?: Record<string, unknown> }
/** Stages that open a human gate, and the gate kinds a workspace can restrict to owners/admins. */
const GATE_STAGES = ['prd', 'ux', 'deploy', 'analytics', 'gtm', 'infra_plan', 'infra_apply'];
const GATE_KINDS = ['prd_approval', 'design_approval', 'metrics_approval', 'gtm_approval', 'pr_approval', 'infra_plan_approval', 'coverage_review', 'merge_confirmation', 'deploy_approval', 'rollback'];
/** Deploying to production and rolling back are owner/admin decisions by default (or a repository's release approvers). */
const DEFAULT_ADMIN_GATES = ['pr_approval', 'merge_confirmation', 'infra_plan_approval', 'deploy_approval', 'rollback'];
function canDecideGate(role: string, kind: string, gov: { adminOnlyGates: string[] }): boolean {
    return role === 'owner' || role === 'admin' || !gov.adminOnlyGates.includes(kind);
}

/** Gated stages and where the engine records that a human (or the auto-approve list) accepted their output. */
const GATED_OUTPUT: Array<[string, string, string]> = [['prd', 'prd', 'PRD'], ['ux', 'design', 'design'], ['infra_plan', 'infra', 'infrastructure plan'], ['deploy', 'deploy', 'pull request']];
const STAGE_ORDER = ['triage', 'research', 'prd', 'ux', 'infra_plan', 'dev', 'fix', 'infra_change', 'infra_verify', 'testing', 'deploy', 'infra_apply', 'analytics', 'gtm'];
/** The path this work item takes through the pipeline — triage decides it (a bug skips PRD and UX; a
 *  small feature skip PRD; UX only runs when new design is needed; Dev can open an infra detour). Mirrors
 *  the engine's adaptive DAG (engine/agents/aidlc/stages.ts AIDLC_DAG) for display. */
function pathOf(engine: any): string[] {
    const k = engine?.triage?.kind;
    if (!k) return ['triage'];
    const c = engine.triage.complexity, small = c === 'trivial' || c === 'small';
    const forcedFull = engine.workflow?.requireUx || engine.workflow?.forceMoneyTier;
    const ux = engine.prd?.designNeed === 'new-design' || engine.workflow?.requireUx ? ['ux'] : [];
    const infra = engine.dev?.infraNeed?.required || engine.workflow?.requireInfra ? ['infra_plan', 'infra_change', 'infra_verify'] : [];
    if (k === 'infra' || k === 'data-migration') return ['triage', 'infra_plan', 'infra_change', 'infra_verify', 'infra_apply'];
    // Light path: a bug/chore, or a small feature — straight to the Fix builder, no PRD.
    if (k === 'bug' || k === 'chore' || ((k === 'feature' || k === 'change') && small && !forcedFull)) return ['triage', 'fix', ...infra, 'testing', 'deploy'];
    // Analytics & Observability is the terminal stage of a full feature: it measures a VERIFIED production release. It is
    // left off when the package stops at Deploy, or once it is clear nothing will be measured (merged without a deploy
    // target, a release that failed or could not be verified). GTM only when explicitly enabled.
    // (skipGtm is how packages said "end at Deploy" before this stage existed; an item merged before releases existed has no release.)
    const rel = engine.release, measured = !!engine.analyticsResult;
    const noMeasure = engine.workflow?.skipAnalytics || engine.workflow?.skipGtm || (!rel && engine.deploy?.mergedAt) || (!measured && rel && ['not_deployed', 'failed', 'rolled_back', 'unverified', 'blocked'].includes(rel.state));
    const gtm = (engine.workflow?.enableGtm === true && !engine.workflow?.skipGtm) || !!engine.gtm || engine.status?.stage === 'gtm';   // explicitly enabled, or an older item that ran it
    const after = [...(noMeasure ? [] : ['analytics']), ...(gtm ? ['gtm'] : [])];
    return ['triage', ...(k === 'spike' ? ['research'] : []), 'prd', ...ux, 'dev', ...infra, 'testing', 'deploy', ...after];
}
/** Stages that have produced something (so they can be inspected, revised, re-run). */
function stagesReached(engine: any): string[] {
    const has: Record<string, unknown> = { triage: engine?.triage, research: engine?.research, prd: engine?.prd, ux: engine?.design, dev: engine?.dev, fix: engine?.dev, testing: engine?.tests, deploy: engine?.deploy, analytics: engine?.analytics, gtm: engine?.gtm, infra_plan: engine?.infra };
    const cost = engine?.trace?.perStageCost || {};
    const cur = String(engine?.status?.stage || '');
    return STAGE_ORDER.filter((s) => has[s] || cost[s] != null || s === cur);
}
function summarize(engine: any, runsNewestFirst: Array<{ state: string; costTokens: number; prUrl?: string }>) {
    const active = runsNewestFirst.some((r) => r.state === 'running' || r.state === 'queued');
    const es = String(engine?.status?.state || '');
    const path = pathOf(engine), cur = String(engine?.status?.stage || '');
    const done = !!engine && es === 'passed' && path.indexOf(cur) === path.length - 1;
    const rel = releaseStatusOf(engine);   // past the merge: being deployed + verified, or measured
    const status = active ? 'running' : es === 'awaiting_gate' ? 'awaiting_gate' : es === 'awaiting_input' ? 'awaiting_input' : es === 'failed' ? 'failed' : rel ? rel : done ? 'done'
        : runsNewestFirst[0]?.state === 'failed' ? 'failed' : engine ? 'paused' : 'queued';
    return {
        status,                                   // running | awaiting_gate | awaiting_input | failed | done | paused | queued | deploying | measuring
        release: engine?.release ? { state: engine.release.state, target: engine.release.target, note: engine.release.note || null } : null,
        stage: cur || null,
        gate: engine?.gate ? { kind: engine.gate.kind, stage: engine.gate.stage, summary: engine.gate.summary } : null,
        kind: engine?.triage?.kind || null,
        path, reached: stagesReached(engine),
        prUrl: engine?.deploy?.prUrl || runsNewestFirst.find((r) => r.prUrl)?.prUrl || null,
        costTokens: runsNewestFirst.reduce((n, r) => n + (r.costTokens || 0), 0),
    };
}
