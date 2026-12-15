// HTTP API — the control-plane surface the web app (and tenants' own tooling) call. Thin: validate + call
// the framework-agnostic services in service.ts. Zero-dependency (node:http). Run dispatch is async (a run
// takes minutes): POST /work-items returns 202 immediately and the client follows the run's event stream.
//
// createApp() builds the server without listening, so tests can drive the real routes on an ephemeral port.

import zlib from 'node:zlib';
import http from 'node:http';
import crypto from 'node:crypto';
import { resolveConfig } from '../tenancy/config';
import { promises as dns } from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import type { DataStore } from '../db/store';
import { EnvelopeSecretProvider } from '../secrets/envelope';
import { InMemoryMeter } from '../billing/meter';
import { embedConfig, probeEmbeddings, syncVectors, cancelSyncs, CONTEXT_VEC_DOC, type EmbedCfg } from '../context/embed';
import { dispatchRun, indexRepo, ENGINE_DOC, SETTINGS_DOC, RULES_DOC, META_DOC, ATTACH_DOC, CONTEXT_DOC, CONTEXT_STATUS_DOC, TOKENS_DOC, PACKAGES, type DispatchDeps } from '../runs/dispatch';
import type { RunAction } from '../runs/job';
import { SandboxedEngine } from '../runs/engine.sandboxed';
import { TenantContext } from '../tenancy/context';
import { connectInstallation, whitelistRepo, storeSecret, costSummary, signup, login, ssoSignIn, acceptInvite, changePassword, revokeSessions, UserError } from '../service';
import { RazorpayBilling, StoreCreditsLedger, CreditsMeter } from '../billing/razorpay';
import type { Claims } from '../auth/auth';
import {
    SESSION_COOKIE, SESSION_ABSOLUTE_S, CSRF_HEADER, CSRF_VALUE, issueSession, readSession, shouldRefresh, cookieHeader, clearCookieHeader,
} from '../auth/session';
import type { User } from '../types';
import {
    enabledProviders, newState, checkState, googleAuthorizeUrl, googleExchange,
    githubAuthorizeUrl, githubUserToken, githubProfile, githubUserHasInstallation, githubUserWritableRepos, githubUserCanCreateRepos, splitName, type SsoProvider,
} from '../auth/oauth';
import {
    githubAppFromEnv, installUrl, getInstallation, listInstallationRepos, mintInstallationToken,
    verifyWebhookSignature, LEAST_PRIV_PERMISSIONS,
} from '../onboarding/github';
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
export interface App { server: http.Server; hub: RunnerHub; deps: DispatchDeps; sandboxKind: string; engineKind: string; reapInterruptedRuns(): Promise<number>; tickSchedules(now?: number, o?: { awaitPoll?: boolean }): Promise<number> }

/** A caller mistake → 400 with the message (anything else is a 500 with a generic message). */
const BadRequest = UserError;

let ruleSeq = 0, auditSeq = 0;
/** Constant-time string comparison. Compares BYTES, so a same-length string with multi-byte characters cannot make it throw. */
function safeEq(a: string, b: string): boolean { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y); }
/** decodeURIComponent that turns a malformed escape into "no such thing" instead of a 500. */
function decodeSeg(v: string | undefined): string { try { return decodeURIComponent(v || ''); } catch { return ''; } }
const PLATFORM = '_platform';            // records that belong to the deployment, not to one workspace
const INVITES_DOC = 'invites', SCHEDULES_DOC = 'schedules', SIGNALS_DOC = 'signals', METRICS_DOC = 'metrics', PROPOSALS_DOC = 'proposals', ORDERS_DOC = 'orders';
const TOPUP_INR = [500, 2000, 10000];
/** The platform's own model: what a workspace without a key of its own runs on (through the model proxy). */
const PLATFORM_MODEL = (): string => process.env.AIDLC_PLATFORM_MODEL || process.env.AIDLC_OPENAI_COMPAT_MODEL || 'deepseek-flash';
const PLATFORM_MODEL_BASE = (): string => (process.env.AIDLC_PLATFORM_MODEL_BASE_URL || process.env.AIDLC_OPENAI_COMPAT_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
const ARTIFACT_IDX_DOC = 'artifact_idx', GH_ACCESS_DOC = 'gh_access', QUEUED_DOC = 'queued';
const ARTIFACTS_DOC = 'artifacts', CHATUSERS_DOC = 'chatusers', CHATLINKS_DOC = 'chatlinks', TICKETS_DOC = 'tickets', SOURCES_DOC = 'metric_sources';
const artifactCount = new Map<string, number>();
const verifying = new Map<string, Promise<unknown>>();
const proxyUse = new Map<string, { calls: number; open: number }>();
const PAGES: Record<string, string> = { home: 'home.html', signin: 'signin.html', app: 'ui.html', docs: 'docs.html', contact: 'contact.html', status: 'status.html' };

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
    const { store } = opts;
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
        proxiedTokens: (rid) => hub.proxiedTokens(rid),
        embeddings: (t) => embeddingsFor(t),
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
        if (!k.lastUsedAt || Date.now() - Date.parse(k.lastUsedAt) > 60_000) void store.docPut(tid, KEYS_DOC, id, { ...k, lastUsedAt: new Date().toISOString() }).catch(() => undefined);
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
        return view === 'tasks' ? { view, items: await workItemList(tid) } : { view };
    }
    const VIEW_TITLES: Record<string, string> = { onboard: 'Get started', tasks: 'Tasks', new: 'New work', console: 'Run console', settings: 'Settings', prd: 'PRD studio', autofix: 'Auto-fix', analytics: 'Analytics & Observability', product: 'New product' };
    const NAV_OF: Record<string, string> = { onboard: '', new: '' };
    function serveHtml(res: http.ServerResponse, name: string, boot?: unknown) {
        let html = fs.readFileSync(path.join(htmlDir, PAGES[name]), 'utf8');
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
        const globalFix = `<style>.btn,.authbtn,.btn.block,button.btn{box-sizing:border-box!important}</style>`;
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
            if (v === 'console' && init.work) html = html.replace('<div id="c-empty" class="card"', '<div id="c-empty" hidden class="card"').replace('<div id="c-live" hidden>', '<div id="c-live">').replace('<h2 id="c-title">Work item</h2>', `<h2 id="c-title">${escH(wiTitle)}</h2>`);
        }
        html = html
            .replace('</head>', `${globalFix}<meta name="aidlc-build" content="${UI_BUILD}"></head>`)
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
            'Content-Security-Policy': `frame-ancestors 'self'; script-src 'nonce-${nonce}' https://checkout.razorpay.com; object-src 'none'; base-uri 'none'`,
        }, html);
    }

    /** Finish a browser sign-in through a provider: start the session (cookie) and go to the app. */
    function finishSignIn(req: http.IncomingMessage, res: http.ServerResponse, user: User, clear: string[], to?: string) {
        redirect(res, to || safeNext(cookies(req).aidlc_next || null), [...clear, setCookie(req, 'aidlc_next', '', 0), sessionCookieFor(req, user)]);
    }

    // ── routes ──────────────────────────────────────────────────────────────────────────────────────────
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
        if (m === 'OPTIONS') { res.writeHead(204); return void res.end(); }   // same-origin app: no CORS grant
        if (p === '/healthz') return send(res, 200, { ok: true, service: 'aidlc-platform', sandbox: picked.kind, engine: engineKind });
        if (p === '/version') return send(res, 200, { build: UI_BUILD });
        if (m === 'GET' && p === '/favicon.ico') {
            res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
            return void res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#7CF29B"/><text x="16" y="23" font-family="system-ui,sans-serif" font-size="19" font-weight="700" text-anchor="middle" fill="#06321d">S</text></svg>');
        }
        // The command-line tool, served by this instance (it is not published to a package registry, so there is
        // no third-party package for anyone to be tricked into running).
        if (m === 'GET' && p === '/cli/sliploop.mjs') {
            const src = fs.readFileSync(path.join(htmlDir, '..', '..', 'bin', 'sliploop.mjs'));
            res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': src.length, 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' });
            res.end(src); return;
        }
        // Public pages.
        if (m === 'GET' && (p === '/docs' || p === '/contact' || p === '/status')) return serveHtml(res, p.slice(1));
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
            // Tell the operators' own channel, if one is configured (same allow-list as workspace notifications).
            const hook = (process.env.AIDLC_LEADS_WEBHOOK_URL || '').trim();
            if (hook && notifyUrlOk(hook)) {
                const plain = (v: string) => v.replace(/[<>&|*_~`@!\[\]()#]/g, ' ').replace(/https?:\S+/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
                const text = `New ${plain(str(b.topic, 40)) || 'walkthrough'} request from ${plain(name) || 'someone'}${plain(str(b.company, 100)) ? ` (${plain(str(b.company, 100))})` : ''}. Read it in Settings → Platform.`;
                void fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000), redirect: 'error',
                    body: JSON.stringify(/slack\.com$/.test(new URL(hook).host) ? { text } : { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body: [{ type: 'TextBlock', text, wrap: true }] } }] }) }).catch(() => undefined);
            }
            return send(res, 201, { ok: true });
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
            const initial = repos.length ? await initialFor(tenant.id, { id: who.user.id, role: who.claims.role }, p).catch(() => null) : { view: 'onboard' };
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
            if (!hub.has(rid)) return send(res, 410, { error: 'run is no longer active' });
            if (!hub.authorize(rid, req.headers.authorization)) return send(res, 401, { error: 'not authorized for this run' });
            const b = await readJson(req, 32 * 1024 * 1024);   // a batch may carry several full diffs
            if (seg[3] === 'events') await hub.events(rid, Array.isArray(b.events) ? b.events.slice(0, 500) : []);
            else await hub.result(rid, b);
            return send(res, 200, { ok: true });
        }

        // The runner trades the one-time code from its job file for the job itself. Once.
        if (m === 'POST' && seg[0] === 'internal' && seg[1] === 'runs' && seg[2] && seg[3] === 'bootstrap') {
            const got = hub.claim(seg[2], (await readJson(req, 4096)).code);
            return got ? send(res, 200, got) : send(res, 401, { error: 'this code is not valid (it works once)' });
        }

        // The runner fetches the large parts of its job, and saves the engine's document, over its own callback.
        if (seg[0] === 'internal' && seg[1] === 'runs' && seg[2] && (seg[3] === 'input' || seg[3] === 'state' || seg[3] === 'context')) {
            const rid = seg[2];
            if (!hub.authorize(rid, req.headers.authorization)) return send(res, 401, { error: 'not authorized for this run' });
            if (!hub.has(rid)) return send(res, 410, { error: 'run is no longer active' });
            if (m === 'GET' && seg[3] === 'input') return send(res, 200, hub.input(rid));
            if (m === 'POST' && seg[3] === 'context') { const b = await readJson(req, 32 * 1024 * 1024); return (await hub.context(rid, b.spine)) ? send(res, 200, { ok: true }) : send(res, 400, { error: 'no index' }); }
            if (m === 'POST' && seg[3] === 'state') { const b = await readJson(req, 32 * 1024 * 1024); return (await hub.state(rid, b.item)) ? send(res, 200, { ok: true }) : send(res, 400, { error: 'no state' }); }
        }

        // Model proxy for runs on the PLATFORM's key. The key stays here; the sandbox only ever holds its run token.
        // Endpoint and model are fixed by the platform — a run cannot aim the key anywhere else.
        if (m === 'POST' && seg[0] === 'internal' && seg[1] === 'runs' && seg[2] && seg[3] === 'model' && seg[4] === 'chat' && seg[5] === 'completions') {
            const rid = seg[2], tid = hub.tenantOf(rid), key = process.env.AIDLC_OPENAI_COMPAT_API_KEY;
            if (!hub.authorize(rid, req.headers.authorization) || !tid) return send(res, 401, { error: { message: 'not authorized for this run' } });
            if (!key) return send(res, 503, { error: { message: 'no platform model is configured' } });
            if ((await ledger.balance(tid)) <= 0) return send(res, 402, { error: { message: 'this workspace is out of credits' } });
            const budget = (await resolveConfig(store, tid)).tokenBudgetPerRun || 4_000_000;
            if (hub.proxiedTokens(rid) >= budget) return send(res, 429, { error: { message: 'this step has used its token budget' } });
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
                let r: Response;
                try { r = await fetch(`${PLATFORM_MODEL_BASE()}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10 * 60_000), body: JSON.stringify(out) }); }
                catch (e: any) { return send(res, 502, { error: { message: `the model provider could not be reached (${e?.name || 'error'})` } }); }
                const text = await r.text();
                try { hub.addProxied(rid, Number(JSON.parse(text)?.usage?.total_tokens) || 0); } catch { /* not JSON: nothing to count */ }
                res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json' });
                res.end(text); return;
            } finally { use.open--; }
        }

        // A run stores an artifact (screenshot, test video, report). Kept with the workspace's records.
        if (m === 'POST' && seg[0] === 'internal' && seg[1] === 'runs' && seg[2] && seg[3] === 'artifacts') {
            const rid = seg[2], tid = hub.tenantOf(rid);
            if (!tid) return send(res, 410, { error: 'run is no longer active' });
            if (!hub.authorize(rid, req.headers.authorization)) return send(res, 401, { error: 'not authorized for this run' });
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
                await store.docPut(tid, SETTINGS_DOC, 'artifact_bytes', { bytes: ((await store.docGet<{ bytes: number }>(tid, SETTINGS_DOC, 'artifact_bytes'))?.bytes || 0) + bytes });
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
            return send(res, 201, { tenant: r.tenant, user: publicUser(r.user), ...tokenIfAsked(req, r.token) }, { 'Set-Cookie': sessionCookieFor(req, r.user) });
        }
        if (m === 'POST' && p === '/v1/auth/login') {
            if (limited(req, 'login', 20, 10 * 60_000)) return send(res, 429, { error: 'too many attempts — try again in a few minutes' });
            const b = await readJson(req);
            const r = await login(store, { email: str(b.email, 254), password: typeof b.password === 'string' ? b.password : '' });
            return send(res, 200, { tenant: r.tenant, user: publicUser(r.user), ...tokenIfAsked(req, r.token) }, { 'Set-Cookie': sessionCookieFor(req, r.user) });
        }
        if (m === 'GET' && p === '/v1/auth/me') {
            const a = await authenticate(req, res);
            if (!a || a === 'csrf') return send(res, 401, { error: 'not authenticated' });
            const tenant = await store.getTenant(a.claims.tid);
            if (!tenant) return send(res, 401, { error: 'session no longer valid' });
            return send(res, 200, { tenant, user: publicUser(a.user), session: sessionInfo(a.claims) });
        }
        // Sign out of THIS browser.
        if (m === 'POST' && p === '/v1/auth/logout') return send(res, 200, { ok: true }, { 'Set-Cookie': clearCookieHeader(isSecure(req)) });
        // Sign out everywhere: every session issued before now stops working, on every device.
        if (m === 'POST' && p === '/v1/auth/logout-all') {
            const a = await authenticate(req, res);
            if (a === 'csrf') return send(res, 403, { error: 'missing request header' });
            if (!a) return send(res, 401, { error: 'not authenticated' });
            await revokeSessions(store, a.claims.tid, a.user.id); userCache.delete(a.user.id);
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
            userCache.delete(user.id);
            return send(res, 200, { ok: true, ...tokenIfAsked(req, issueSession(user).token) }, { 'Set-Cookie': sessionCookieFor(req, user) });
        }

        // Single sign-on: /auth/<provider>/start → provider → /auth/<provider>/callback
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

            // ── sign-in ──
            if (u.searchParams.get('error')) return signinError(res, 'GitHub sign-in was cancelled', clear);
            if (!checkState(u.searchParams.get('state') || undefined, ck.aidlc_oauth, 'login:github')) return signinError(res, 'Sign-in session expired — please try again', clear);
            if (!code) return signinError(res, 'GitHub sign-in failed — no authorization code', clear);
            try {
                const profile = await githubProfile(await githubUserToken(code, `${publicBase(req)}/auth/github/callback`));
                const r = await ssoComplete(profile);
                return finishSignIn(req, res, r.user, clear);
            } catch (e: any) { return signinError(res, String(e?.message || 'GitHub sign-in failed'), clear); }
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
            if (event === 'workflow_run' && ev.action === 'completed' && ev.workflow_run?.conclusion === 'failure' && ev.installation?.id && ev.repository?.full_name) {
                await openCiFix(Number(ev.installation.id), String(ev.repository.full_name), ev.workflow_run).catch((e) => console.error('[ci-fix] failed:', e?.message || e));
            }
            if (event === 'issues' && ev.action === 'labeled' && ['sliploop', 'aidlc'].includes(String(ev.label?.name).toLowerCase()) && ev.installation?.id && ev.repository?.full_name && ev.issue) {
                const inst = await store.getInstallationByGh(Number(ev.installation.id));
                if (inst) { publicBase(req); await ticketRun(inst.tenantId, { tracker: 'GitHub', id: String(ev.issue.id), key: `#${ev.issue.number}`, title: str(ev.issue.title, 200), body: str(ev.issue.body, 20_000), url: str(ev.issue.html_url, 500), repo: String(ev.repository.full_name) }).catch((e) => console.error('[ticket] failed:', e?.message || e)); }
            }
            return send(res, 200, { ok: true });
        }

        // ── invitations (public: the token IS the credential) ────────────────────────────────────────────
        if (seg[0] === 'v1' && seg[1] === 'invites' && seg[2] && m === 'GET') {
            const inv = await liveInvite(seg[2]);
            if (!inv) return send(res, 404, { error: 'this invitation has expired or was already used' });
            const tenant = await store.getTenant(inv.tenantId);
            return send(res, 200, { email: inv.email, role: inv.role, workspace: tenant?.name || '', invitedBy: inv.invitedBy });
        }
        if (m === 'POST' && p === '/v1/auth/accept-invite') {
            if (limited(req, 'signup', 10, 10 * 60_000)) return send(res, 429, { error: 'too many attempts — try again in a few minutes' });
            const b = await readJson(req);
            const token = str(b.token, 200), inv = await liveInvite(token);
            if (!inv) throw new BadRequest('this invitation has expired or was already used');
            const r = await acceptInvite(store, inv, { password: typeof b.password === 'string' ? b.password : '', name: str(b.name, 80) || undefined });
            await store.docDelete(PLATFORM, INVITES_DOC, sha256(token));
            await audit(inv.tenantId, r.user, 'member.joined', r.user.id, { name: r.user.email, source: 'invite' });
            return send(res, 201, { tenant: r.tenant, user: publicUser(r.user), ...tokenIfAsked(req, r.token) }, { 'Set-Cookie': sessionCookieFor(req, r.user) });
        }

        // ── Slack: `/aidlc <request>` slash command. Verified with the workspace's own signing secret. ────
        if (m === 'POST' && seg[0] === 'integrations' && seg[1] === 'slack' && seg[2] && seg[3] === 'command') {
            const tid = seg[2], ctx = ctxFor(tid);
            const raw = await readRaw(req, 64 * 1024);
            const secret = (await store.getTenant(tid)) ? await secrets.get(ctx, 'SLACK_SIGNING_SECRET') : null;
            const ts = String(req.headers['x-slack-request-timestamp'] || ''), sig = String(req.headers['x-slack-signature'] || '');
            const want = secret ? 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${ts}:${raw.toString('utf8')}`).digest('hex') : '';
            const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 300;
            if (!secret || !fresh || !safeEq(sig, want)) return send(res, 401, { error: 'bad signature' });
            const form = new URLSearchParams(raw.toString('utf8'));
            if (form.get('ssl_check') === '1' && !form.get('command')) return send(res, 200, {});   // Slack's periodic certificate check: acknowledge, do nothing
            const reply = await chatCommand(tid, 'slack', { id: (form.get('user_id') || '').slice(0, 40), name: (form.get('user_name') || 'someone').slice(0, 40) }, form.get('text') || '', publicBase(req));
            return send(res, 200, { response_type: 'ephemeral', text: reply });
        }

        // ── Teams: an Outgoing Webhook (@mention the bot in a channel). Verified with its HMAC security token.
        if (m === 'POST' && seg[0] === 'integrations' && seg[1] === 'teams' && seg[2] && seg[3] === 'webhook') {
            const tid = seg[2], raw = await readRaw(req, 256 * 1024);
            const secret = (await store.getTenant(tid)) ? await secrets.get(ctxFor(tid), 'TEAMS_WEBHOOK_SECRET') : null;
            const got = /^HMAC\s+(.+)$/i.exec(String(req.headers.authorization || ''))?.[1] || '';
            const want = secret ? crypto.createHmac('sha256', Buffer.from(secret, 'base64')).update(raw).digest('base64') : '';
            if (!secret || !safeEq(got, want)) return send(res, 401, { error: 'bad signature' });
            let ev: any = {}; try { ev = JSON.parse(raw.toString('utf8')); } catch { /* ignore */ }
            const text = String(ev.text || '').replace(/<at>[\s\S]*?<\/at>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
            const reply = await chatCommand(tid, 'teams', { id: String(ev.from?.aadObjectId || ev.from?.id || '').slice(0, 80), name: String(ev.from?.name || 'someone').slice(0, 40) }, text, publicBase(req));
            return send(res, 200, { type: 'message', text: reply.replace(/\*/g, '**').replace(/\n/g, '\n\n') });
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

        // ── MCP (Model Context Protocol, streamable HTTP, stateless): start and follow work from any MCP client.
        if (p === '/mcp') {
            if (m !== 'POST') return send(res, 405, { error: 'POST JSON-RPC to this endpoint' }, { Allow: 'POST' });
            const auth = await authenticate(req, res);
            if (!auth || auth === 'csrf' || auth.via !== 'bearer') return send(res, 401, { error: 'send Authorization: Bearer <workspace API key>' }, { 'WWW-Authenticate': 'Bearer' });
            const msg = await readJson(req, 256 * 1024);
            const out = await mcpHandle(msg, auth, publicBase(req));
            if (out === null) { res.writeHead(202); res.end(); return; }
            return send(res, 200, out);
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

        // ── /v1/runs — the trigger API: start a run from CI, a script, a chat bot, or the CLI ─────────────
        if (seg[0] === 'v1' && seg[1] === 'runs') {
            const auth = await authenticate(req, res);
            if (auth === 'csrf') return send(res, 403, { error: 'missing request header' });
            if (!auth) return send(res, 401, { error: 'not authenticated — send Authorization: Bearer <workspace API key>' });
            const tid = auth.claims.tid;
            if (m === 'POST' && !seg[2]) {
                const b = await readJson(req);
                publicBase(req);
                const r = await startRun(tid, auth.user, { intent: str(b.intent, 20_000), repo: str(b.repo, 200), title: str(b.title, 120), source: str(b.source, 40) || 'api' });
                return send(res, 201, { id: r.id, status: 'queued', repo: r.repo, url: r.url });
            }
            if (m === 'GET' && seg[2]) {
                const r = await runStatus(tid, seg[2], publicBase(req));
                return r ? send(res, 200, r) : send(res, 404, { error: 'run not found' });
            }

        }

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
                    const existing = await store.getUserByEmail(email);
                    if (existing && !(existing.tenantId === tid && existing.disabled)) throw new BadRequest(existing.tenantId === tid ? 'that person is already a member' : 'that email already has an Sliploop account in another workspace');
                    for (const old of await invitesOf(tid)) if (old.data.email === email) await store.docDelete(PLATFORM, INVITES_DOC, old.key);
                    const token = crypto.randomBytes(24).toString('base64url'), at = new Date();
                    const inv: Invite = { tenantId: tid, email, role, invitedBy: auth.user.email, createdAt: at.toISOString(), expiresAt: new Date(at.getTime() + 7 * 86400e3).toISOString() };
                    await store.docPut(PLATFORM, INVITES_DOC, sha256(token), inv);
                    await audit(tid, auth.user, 'member.invited', email, { name: email, role });
                    return send(res, 201, { email, role, expiresAt: inv.expiresAt, link: `${publicBase(req)}/signin?invite=${token}` });
                }
                if (m === 'DELETE' && seg[5]) {
                    const hit = (await invitesOf(tid)).find((x) => x.key.startsWith(seg[5]!) && seg[5]!.length >= 16);
                    if (!hit) return send(res, 404, { error: 'invitation not found' });
                    await store.docDelete(PLATFORM, INVITES_DOC, hit.key);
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
                    else await artifactTurn(`${tid}/meta/${seg[4]}`, async () => { const now = (await store.docGet<WiMeta>(tid, META_DOC, seg[4]!)) || { source: 'web' }; await store.docPut(tid, META_DOC, seg[4]!, { ...now, gateGroups: Object.keys(next).length ? next : undefined }); });
                    await audit(tid, auth.user, 'gate_groups.updated', seg[4], { name: `${isRepo ? (target as any).fullName : (target as any).title} — ${Object.keys(next).length ? Object.keys(next).join(', ') : 'cleared'}` });
                    return send(res, 200, { gateGroups: next });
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
                    if (b.firstName !== undefined) { await store.updateUser(tid, auth.user.id, { name: `${first} ${lastNow}`.trim() }); userCache.delete(auth.user.id); }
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
                    const repo = await ctx.getRepo(str(b.repoId, 100)) || (await ctx.listRepos())[0];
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
                    return send(res, 200, { notify: url ? { host: new URL(url).host, kind: /slack\.com$/.test(new URL(url).host) ? 'slack' : 'teams' } : null,
                        slack: { signingSecretSet: names.includes('SLACK_SIGNING_SECRET'), commandUrl: `${publicBase(req)}/integrations/slack/${tid}/command` },
                        teams: { secretSet: names.includes('TEAMS_WEBHOOK_SECRET'), webhookUrl: `${publicBase(req)}/integrations/teams/${tid}/webhook` },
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
                        await audit(tid, auth.user, 'integration.updated', 'notifications', { name: v ? new URL(v).host : 'off' });
                    }
                    if (typeof b.slackSigningSecret === 'string') {
                        const v = b.slackSigningSecret.trim();
                        if (!/^[a-z0-9]{16,64}$/i.test(v)) throw new BadRequest('that does not look like a Slack signing secret (Basic Information → App Credentials)');
                        await storeSecret(ctx, secrets, 'SLACK_SIGNING_SECRET', v);
                        await audit(tid, auth.user, 'integration.updated', 'slack', { name: 'slash command' });
                    }
                    if (typeof b.teamsSecret === 'string') {
                        const v = b.teamsSecret.trim();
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
                    if (b.test === true) { const r = await postNotice(tid, `✅ Sliploop is connected to this channel for *${(await store.getTenant(tid))?.name || 'your workspace'}*.`, publicBase(req) + '/app'); if (!r.ok) throw new BadRequest(`the webhook did not accept the message (${r.why})`); }
                    return send(res, 200, { ok: true });
                }
            }

            // Confirm a chat identity link (the code came from `link` in Slack or Teams).
            if (sub === 'chat-link' && seg[4]) {
                const code = seg[4], key = /^[A-Za-z0-9_-]{16,40}$/.test(code) ? sha256(code) : '';
                const l = key ? await store.docGet<{ tenantId: string; platform: string; extId: string; extName: string; expiresAt: string; usedAt?: string }>(PLATFORM, CHATLINKS_DOC, key) : null;
                if (!l || l.usedAt || l.tenantId !== tid || Date.parse(l.expiresAt) < Date.now()) return send(res, 404, { error: 'this link has expired or was already used — send `link` again in chat' });
                if (m === 'GET') return send(res, 200, { platform: l.platform, name: l.extName });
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
                return send(res, 200, { current: cur.plan, until: cur.until, model: ownKey ? 'own' : platformKey ? 'managed' : 'none', plans: [
                    { id: 'free', label: 'Free', price: 'Free', points: [`Up to ${FREE_RUNS_PER_DAY()} work items a day`, 'The full gated pipeline', 'Your own model key, or starter credits on ours'], action: null },
                    { id: 'team', label: 'Team', price: price ? `₹${price.toLocaleString('en-IN')} / 30 days` : 'Contact us', points: ['No daily cap on work items', 'Per-stage model routing on your own keys', 'Renew when the period ends — nothing recurs by itself'], action: cur.plan === 'team' ? null : (price && rzp ? 'buy' : 'contact') },
                    { id: 'managed', label: 'Managed model', price: 'Credits', points: ['Runs use our model key — no key of your own needed', 'Each run debits credits by tokens used', 'A run does not start with an empty wallet'], action: platformKey ? (ownKey ? 'remove-key' : null) : 'contact' },
                    { id: 'hosted', label: 'Fully managed', price: 'Contact us', points: ['We host compute, database and deploy for your product', 'Cost-plus infrastructure'], action: 'contact' },
                ] });
            }
            if (m === 'POST' && sub === 'billing' && seg[4] === 'subscribe') {
                if (adminOnly()) return;
                const price = TEAM_PRICE_INR();
                if (!rzp || !price) throw new BadRequest('the Team plan cannot be bought online on this deployment — contact us');
                const order = await rzp.createCreditOrder({ amountPaise: price * 100, receipt: `plan_${tid}`.slice(0, 40), notes: { tenantId: tid, plan: 'team' } });
                await store.docPut(tid, ORDERS_DOC, String(order.id), { orderId: order.id, amountPaise: price * 100, credits: 0, plan: 'team', days: 30, by: auth.user.email, at: new Date().toISOString() });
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
                const created = await createGithubRepo(ctx, inst, { name, description: intent.split('\n')[0].slice(0, 300), isPrivate: b.visibility !== 'public' });
                const repo = await whitelistRepo(ctx, { installationId: inst.id, fullName: created.fullName, defaultBranch: created.defaultBranch });   // (its first run builds the index: the repository is empty now)
                publicBase(req);
                const r = await startRun(tid, auth.user, { repoId: repo.id, source: 'product', title: `New product: ${name}`.slice(0, 120), workflow: PACKAGES[pkg]?.workflow, product: { name, stack, cloud, repo: created.fullName, url: created.url, lifecyclePackage: pkg },
                    intent: [`This is a NEW product in an empty repository (${created.fullName}). Build its first working version.`, '', `What it is: ${intent}`, `Stack: ${stack}`, cloud ? `Deploys to: ${cloud}` : '', '',
                        'Start from nothing: project layout, dependency manifest, a README that says how to run and test it, a CI workflow that runs the tests, and the first vertical slice of the product with tests.',
                        cloud ? `Infrastructure for ${cloud} is delivered AS CODE in the repository (an infra/ directory) with a written plan — never applied by you. A human applies it.` : ''].filter((x) => x !== '').join('\n') });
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
            if (sub === 'groups') {
                const groups = await groupsOf(tid);
                if (m === 'GET') return send(res, 200, { groups });
                if (gatesOnly()) return;
                const edit = (fn: (now: Group[]) => Group[]) => mergeSetting<{ groups?: Group[] }>(tid, 'groups', (cur) => ({ groups: fn((cur.groups || []).filter((g) => g && typeof g.id === 'string' && Array.isArray(g.members))) }));
                if (m === 'DELETE' && seg[4]) {
                    const g = groups.find((x) => x.id === seg[4]); if (!g) return send(res, 404, { error: 'group not found' });
                    await edit((now) => now.filter((x) => x.id !== g.id));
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
                if (o.maxConcurrentRuns != null) allowed.maxConcurrentRuns = Math.min(3, Math.max(1, Number(o.maxConcurrentRuns) || 1));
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
                return send(res, 200, { ok: true });
            }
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
                return send(res, 201, { order, keyId: process.env.RAZORPAY_KEY_ID, credits });
            }
            if (m === 'POST' && sub === 'billing' && seg[4] === 'verify') {
                if (adminOnly()) return;
                if (!rzp) throw new BadRequest('billing is not configured on this deployment');
                const b = await readJson(req);
                const orderId = str(b.orderId, 80), paymentId = str(b.paymentId, 80);
                if (!rzp.verifyPaymentSignature(orderId, paymentId, str(b.signature, 200))) throw new BadRequest('invalid payment signature');
                // Serialise per order: parallel confirmations of the same payment must not each see "not credited yet".
                const lockKey = `${tid}/${orderId}`, prev = verifying.get(lockKey) || Promise.resolve();
                let release!: () => void; const held = new Promise<void>((r) => { release = r; }); const mineLock = prev.then(() => held); verifying.set(lockKey, mineLock);
                await prev;
                try {
                    const rec = await store.docGet<{ credits: number; creditedAt?: string; plan?: string; days?: number }>(tid, ORDERS_DOC, orderId);
                    if (!rec) throw new BadRequest('unknown order');
                    if (rec.creditedAt) return send(res, 200, { ok: true, balance: await ledger.balance(tid), alreadyCredited: true });
                    // Grant, THEN mark. If the grant fails nothing is marked, so the buyer can confirm again and is not left paid-but-empty.
                    if (rec.plan === 'team') {   // a plan period, not credits: extend from whichever is later — now, or the current period's end
                        const paid = await store.docGet<{ paymentId?: string; until?: string }>(tid, SETTINGS_DOC, 'plan');
                        if (paid?.paymentId === paymentId && paid.until) { await store.docPut(tid, ORDERS_DOC, orderId, { ...rec, paymentId, creditedAt: new Date().toISOString() }); return send(res, 200, { ok: true, plan: 'team', until: paid.until }); }
                        const cur = await planOf(tid), from = Math.max(Date.now(), cur.until ? Date.parse(cur.until) : 0);
                        const until = new Date(from + (rec.days || 30) * 86400e3).toISOString();
                        await store.docPut(tid, SETTINGS_DOC, 'plan', { plan: 'team', until, paymentId });
                        await store.docPut(tid, ORDERS_DOC, orderId, { ...rec, paymentId, creditedAt: new Date().toISOString() });
                        await audit(tid, auth.user, 'billing.plan', orderId, { name: `Team until ${until.slice(0, 10)}` });
                        return send(res, 200, { ok: true, plan: 'team', until });
                    }
                    const already = (await ledger.entries(tid, 200)).some((x) => x.ref === paymentId);   // granted before, but the order was not marked
                    const balance = already ? await ledger.balance(tid) : await ledger.credit(tid, rec.credits, paymentId);
                    await store.docPut(tid, ORDERS_DOC, orderId, { ...rec, paymentId, creditedAt: new Date().toISOString() });
                    await audit(tid, auth.user, 'billing.topup', orderId, { name: `${rec.credits.toLocaleString('en-IN')} credits` });
                    return send(res, 200, { ok: true, balance });
                } finally { release(); if (verifying.get(lockKey) === mineLock) verifying.delete(lockKey); }
            }
            if (m === 'GET' && sub === 'billing' && seg[4] === 'balance') return send(res, 200, { balance: await ledger.balance(tid), entries: await ledger.entries(tid, 30), topUpAvailable: !!rzp, packs: rzp ? TOPUP_INR.map((inr) => ({ amountInr: inr, credits: inr * 100 })) : [] });

            // ── standing rules ("correct it once — it holds across every run") ────────────────────────────
            if (sub === 'rules') {
                if (m === 'GET') return send(res, 200, { rules: (await store.docList<Rule>(tid, RULES_DOC, { limit: 200 })).map((r) => r.data).filter((r) => r.enabled !== false) });
                if (m === 'POST' && !seg[4]) {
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
                if (m === 'GET') return send(res, 200, { keys: (await store.docList<ApiKey>(tid, KEYS_DOC, { limit: 100 })).map((r) => r.data).filter((k) => !k.revokedAt).map(({ hash: _h, ...k }) => k) });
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
                    const auto = Array.isArray(b.autoApproveStages) ? [...new Set<string>(b.autoApproveStages.map(String))].filter((x) => GATE_STAGES.includes(x)) : cur.autoApproveStages;
                    const adminGates = Array.isArray(b.adminOnlyGates) ? [...new Set<string>(b.adminOnlyGates.map(String))].filter((x) => GATE_KINDS.includes(x)) : cur.adminOnlyGates;
                    let gateGroups = cur.gateGroups;
                    if (b.gateGroups && typeof b.gateGroups === 'object') gateGroups = await cleanGateGroups(tid, b.gateGroups);
                    const next: Governance = {
                        autoApproveStages: auto, adminOnlyGates: adminGates, gateGroups,
                        lifecyclePackage: typeof b.lifecyclePackage === 'string' && PACKAGES[b.lifecyclePackage] && !PACKAGES[b.lifecyclePackage].entry ? b.lifecyclePackage : cur.lifecyclePackage,
                        blockSelfApproval: typeof b.blockSelfApproval === 'boolean' ? b.blockSelfApproval : cur.blockSelfApproval,
                        approvalsRequired: b.approvalsRequired != null ? Math.min(3, Math.max(1, Number(b.approvalsRequired) || 1)) : cur.approvalsRequired,
                        autoFixCi: typeof b.autoFixCi === 'boolean' ? b.autoFixCi : cur.autoFixCi,
                    };
                    if (canAdmin) await store.docPut(tid, SETTINGS_DOC, 'governance', next);
                    else await mergeSetting<Partial<Governance>>(tid, 'governance', (now) => ({ ...now, gateGroups }));
                    await audit(tid, auth.user, 'governance.updated', 'workspace', { ...next });
                    return send(res, 200, { governance: next });
                }
            }
            if (m === 'GET' && sub === 'audit') {
                if (adminOnly()) return;
                const rows = await store.docList<AuditEntry>(tid, AUDIT_DOC, { limit: Math.min(500, Math.max(1, Number(u.searchParams.get('limit')) || 200)) });
                return send(res, 200, { entries: rows.map((r) => r.data) });
            }

            // ── work items ─────────────────────────────────────────────────────────────────────────────
            // GET /work-items → the tenant's work items with their live status (stage, gate, path, cost)
            if (m === 'GET' && sub === 'work-items' && !seg[4]) return send(res, 200, await workItemList(tid));
            if (m === 'GET' && sub === 'work-items' && seg[4] && !seg[5]) {
                const v = await workItemView(tid, { id: auth.user.id, role: claims.role }, seg[4]);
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
            // POST /work-items/:wid/{gate|answer|message|revise|defer} → a human acts on the pipeline. Each
            // starts ONE more step in a fresh sandbox, which runs until the next gate / question / end.
            if (m === 'POST' && sub === 'work-items' && seg[4] && ['gate', 'answer', 'message', 'revise', 'defer', 'ci-fix', 'ci-followup'].includes(seg[5] || '')) {
                const wid = seg[4]; let verb = seg[5]!;
                const wi = await ctx.getWorkItem(wid);
                if (!wi) return send(res, 404, { error: 'work item not found' });
                const b = await readJson(req);
                const engine = await store.docGet<any>(tid, ENGINE_DOC, wid);
                if (!engine) throw new BadRequest('this work item has not produced any state yet');
                const all = await ctx.listRuns();
                if (all.some((r) => r.workItemId === wid && (r.state === 'running' || r.state === 'queued'))) return send(res, 409, { error: 'a step is already running for this work item — wait for it to finish' });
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
                        `Work on ${repo.defaultBranch}. Reproduce the failing tests, find the root cause, and make the smallest change that makes them pass for the right reason.`,
                        'Do not skip, disable or loosen a test to make it pass. If a test is wrong rather than the code, say why before changing it.',
                        'Run the whole test suite before you finish and report what passed.'].join('\n').slice(0, 7900);
                    const failing = ci.failing.map((f) => f.name).join(', ');
                    const nw = await openWork(tid, auth.user, { repo, title: `Fix tests already failing on ${repo.defaultBranch} (${failing})`.slice(0, 120), rawRequest: raw, source: 'ci',
                        signal: { kind: 'ci_failure', title: `${failing} failing on ${repo.fullName}`, detail: `Found on pull request for "${wi!.title}"`, source: 'GitHub Actions', link: ci.failing[0]?.url || prUrl },
                        detail: { from: wid } });
                    await store.docPut(tid, META_DOC, wid, { ...((await store.docGet<WiMeta>(tid, META_DOC, wid)) || meta), ciFollowup: nw.id });
                    return send(res, 202, { workItemId: nw.id });
                }
                if (verb === 'ci-fix') {
                    const repo = wi ? await ctx.getRepo(wi.repoId) : null;
                    const prUrl = String(summarize(engine, []).prUrl || '');
                    if (!repo || !prUrl) throw new BadRequest('this work item has no pull request yet');
                    ciCache.delete(`${tid}/${wid}/${/\/pull\/(\d+)/.exec(prUrl)?.[1]}`);
                    const ci = await ciOf(tid, wid, repo, prUrl);
                    if (!ci || ci.state !== 'failing') throw new BadRequest(ci?.state === 'running' ? 'CI is still running on the pull request — wait for it to finish' : 'CI is not failing on the pull request');
                    const path = pathOf(engine), stage = path.includes('fix') && !path.includes('dev') ? 'fix' : 'dev';
                    b.stage = stage; b.text = await ciFailureBrief(tid, repo, prUrl, ci); verb = 'revise';
                }
                if ((verb === 'message' || verb === 'revise') && st === 'awaiting_gate' && engine.gate) {
                    // A message re-runs the stage and reopens its gate (wiping approvals already given); a revise can resume
                    // the pipeline past it. On a restricted gate both are decisions, so they belong to whoever decides it.
                    const rule = await gateRule(tid, { id: auth.user.id, role: claims.role }, String(engine.gate.kind), await governanceOf(tid), { wid, repoId: wi?.repoId });
                    if (rule.restricted && !rule.allowed) return send(res, 403, { error: `this work item is waiting at a gate decided by ${rule.who} — only they can send it back or re-run a stage now` });
                }
                if (verb === 'gate') {
                    publicBase(req);
                    const r = await gateDecision(tid, auth.user, wid, b.decision, b.note);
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
                    const reqId = str(b.reqId, 20), reason = str(b.reason, 2000);
                    if (!(engine.requirements || []).some((r: any) => r.id === reqId)) throw new BadRequest('unknown requirement');
                    if (reason.length < 5) throw new BadRequest('say why this requirement is being deferred');
                    if (adminOnly()) return;   // dropping a must-have is an owner/admin decision
                    if (st === 'awaiting_gate' && engine.gate) { const rule = await gateRule(tid, { id: auth.user.id, role: claims.role }, String(engine.gate.kind), await governanceOf(tid), { wid, repoId: wi?.repoId }); if (rule.restricted && !rule.allowed) return send(res, 403, { error: `this gate is decided by ${rule.who}` }); }
                    action = { type: 'defer', reqId, reason, by }; detail = { reqId, reason: reason.slice(0, 300) };
                }
                const cfgRow = (await store.getConfigRow(tid))?.overrides || {};
                const cap = Number((cfgRow as any).maxConcurrentRuns) || 2;
                if (all.filter((r) => r.state === 'running' || r.state === 'queued').length >= cap) return send(res, 409, { error: `this workspace is already running ${cap} pipeline step(s) — wait for one to finish` });
                await audit(tid, auth.user, `workitem.${verb}`, wid, { title: wi.title, ...detail });
                publicBase(req); await runStep(tid, wid, action);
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
                const wi = await openWork(tid, auth.user, { repo, title: str(b.title, 120) || rawRequest.slice(0, 60), rawRequest, guidance: pkg?.brief, source: 'web', attachmentIds: b.attachmentIds,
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
    interface WiMeta { source: string; signal?: Record<string, unknown> | null; product?: Record<string, unknown> | null; attachments?: Array<{ id: string; name: string; mimeType: string; size: number }>; workflow?: Record<string, unknown>; gateGroups?: Record<string, string[]>; ciFollowup?: string; startBranch?: string; guidance?: string; submittedBy?: string }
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
        await artifactTurn(`${tid}/meta/${wid}`, async () => {
            const meta = (await store.docGet<WiMeta>(tid, META_DOC, wid)) || { source: 'web' };
            const have = meta.attachments || [];
            await store.docPut(tid, META_DOC, wid, { ...meta, attachments: [...have, ...add.filter((a) => !have.some((h) => h.id === a.id))].slice(-8) });
        });
    }
    async function openWork(tid: string, actor: Actor, o: { repo: { id: string }; title?: string; rawRequest: string; source: string; signal?: WiMeta['signal']; product?: WiMeta['product']; attachmentIds?: unknown; workflow?: Record<string, unknown>; startBranch?: string; guidance?: string; submittedBy?: string; detail?: Record<string, unknown> }) {
        if ((await planOf(tid)).plan === 'free') {
            const since = new Date(Date.now() - 86400e3).toISOString();
            const today = (await ctxFor(tid).listWorkItems({ limit: 200 })).items.filter((w) => w.createdAt > since).length;
            if (today >= FREE_RUNS_PER_DAY()) throw new BadRequest(`the free plan starts up to ${FREE_RUNS_PER_DAY()} work items a day — this workspace has reached that. Upgrade in Settings → Billing, or try again tomorrow`);
        }
        const wi = await ctxFor(tid).createWorkItem({ repoId: o.repo.id, title: (o.title || o.rawRequest.split('\n')[0]).slice(0, 120), rawRequest: o.rawRequest, createdBy: actor.id });
        const meta: WiMeta = { source: o.source, signal: o.signal || null, product: o.product || null, attachments: await attachRefs(tid, o.attachmentIds), workflow: o.workflow, startBranch: o.startBranch, guidance: o.guidance, submittedBy: o.submittedBy };
        await store.docPut(tid, META_DOC, wi.id, meta);
        await audit(tid, actor as User, 'workitem.submitted', wi.id, { title: wi.title, source: o.source, ...(o.detail || {}) });
        await runStep(tid, wi.id);
        return wi;
    }
    /** Run one step of a work item in the background, then tell the team's channel where it stopped. */
    /** Run one step of a work item in the background. The returned promise resolves as soon as the step EXISTS
     *  (its run row is written) or has definitely not started — so a caller that answers the browser after
     *  awaiting it never leaves the console looking at the state from before the action. */
    function runStep(tid: string, wid: string, action?: RunAction): Promise<void> {
        let settle!: () => void; const exists = new Promise<void>((r) => { settle = r; });
        const qKey = `${tid}_${wid}`;
        const onRun = (made: boolean) => { if (!made) return;   // not started: the failure path below answers, after it has recorded why
            settle(); void store.docDelete(PLATFORM, QUEUED_DOC, qKey).catch(() => undefined); };   // it is running: it has left the line
        dispatchRun(deps, ctxFor(tid), wid, action, onRun).then(async () => { await notifyStopped(tid, wid); await startQueued(tid); }).catch(async (e) => {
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
        return Promise.race([exists, new Promise<void>((r) => setTimeout(r, 5000).unref())]);
    }
    /** Start the work item that has waited longest behind the concurrency cap — if the workspace has a free slot.
     *  Called when a step finishes, when something is queued, and from the minute ticker (so a restart, or a step
     *  that ended on an error path, cannot strand the queue). One at a time per workspace. */
    const draining = new Set<string>();
    async function startQueued(tid: string): Promise<void> {
        if (draining.has(tid)) return;
        draining.add(tid);
        try {
            const waiting = (await store.docList<{ tenantId: string; workItemId: string; at: string }>(PLATFORM, QUEUED_DOC, { limit: 1000 })).filter((x) => x.data.tenantId === tid).sort((a, b) => (a.data.at < b.data.at ? -1 : 1));
            if (!waiting.length) return;
            const ctx = ctxFor(tid);
            const cap = Number(((await store.getConfigRow(tid))?.overrides as any)?.maxConcurrentRuns) || 2;
            if ((await ctx.listRuns()).filter((r) => r.state === 'running' || r.state === 'queued').length >= cap) return;   // still full: stay in line
            const runsNow = await ctx.listRuns();
            for (const w of waiting) {
                // An entry for an item that already has a run is stale (its removal failed, or it was re-added by a
                // duplicate request). Starting it again would restart its pipeline: drop the entry and look at the next.
                if (runsNow.some((r) => r.workItemId === w.data.workItemId)) { await store.docDelete(PLATFORM, QUEUED_DOC, w.key); continue; }
                await runStep(tid, w.data.workItemId);   // it stays in line (same place) until its run actually exists
                break;
            }
        } catch (e: any) { console.error('[run] could not start queued work:', e?.message || e); }
        finally { draining.delete(tid); }
    }
    async function sweepQueued(): Promise<void> {
        const tids = new Set((await store.docList<{ tenantId: string }>(PLATFORM, QUEUED_DOC, { limit: 1000 })).map((x) => x.data.tenantId));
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
    async function runStatus(tid: string, wid: string, base: string) {
        const ctx = ctxFor(tid), wi = await ctx.getWorkItem(wid);
        if (!wi) return null;
        const mine = (await ctx.listRuns()).filter((r) => r.workItemId === wi.id).sort((a, b2) => (a.createdAt < b2.createdAt ? 1 : -1));
        const sum = summarize(await store.docGet<any>(tid, ENGINE_DOC, wi.id), mine);
        return { id: wi.id, title: wi.title, status: sum.status, stage: sum.stage, gate: sum.gate, prUrl: sum.prUrl, costTokens: sum.costTokens, url: `${base}/app/work/${wi.id}` };
    }

    /** Decide an open gate as `actor`. Every surface (console, Slack, Teams) goes through this, so the role
     *  check, self-approval block, multi-approver count and audit entry are identical everywhere. */
    async function gateDecision(tid: string, actor: User, wid: string, decisionRaw: unknown, noteRaw: unknown): Promise<{ status: number; body: any }> {
        const ctx = ctxFor(tid), wi = await ctx.getWorkItem(wid);
        if (!wi) return { status: 404, body: { error: 'work item not found' } };
        const engine = await store.docGet<any>(tid, ENGINE_DOC, wid);
        if (!engine) return { status: 400, body: { error: 'this work item has not produced any state yet' } };
        const all = await ctx.listRuns();
        if (all.some((r) => r.workItemId === wid && (r.state === 'running' || r.state === 'queued'))) return { status: 409, body: { error: 'a step is already running for this work item — wait for it to finish' } };
        if (String(engine.status?.state || '') !== 'awaiting_gate' || !engine.gate) return { status: 400, body: { error: 'there is no open gate on this work item' } };
        const decision = decisionRaw === 'approve' ? 'approve' : decisionRaw === 'reject' ? 'reject' : null;
        if (!decision) return { status: 400, body: { error: 'decision must be "approve" or "reject"' } };
        const gov = await governanceOf(tid), kind = String(engine.gate.kind), by = actor.email, note = str(noteRaw, 2000) || undefined;
        const rule = await gateRule(tid, actor, kind, gov, { wid, repoId: wi.repoId });
        if (!rule.allowed) return { status: 403, body: { error: `this gate is decided by ${rule.who}` } };
        const cap = Number(((await store.getConfigRow(tid))?.overrides as any)?.maxConcurrentRuns) || 2;
        const busy = all.filter((r) => r.state === 'running' || r.state === 'queued').length >= cap;
        if (decision === 'approve' && rule.restricted) {
            // Self-approval is blocked on the restricted gates once a workspace has someone else to ask. Work
            // started with an API key belongs to whoever created that key.
            let submitter = wi.createdBy;
            if (submitter.startsWith('key:')) submitter = (await store.docGet<ApiKey>(tid, KEYS_DOC, submitter.slice(4)))?.createdBy || submitter;
            else submitter = (await store.docGet<WiMeta>(tid, META_DOC, wid))?.submittedBy || submitter;   // e.g. the person who set up the schedule
            const own = submitter === actor.id || submitter === actor.email;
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
                    return { status: 200, body: { ok: true, pending: gov.approvalsRequired - approvers.length, approvers } };
                }
            }
        }
        if (busy) return { status: 409, body: { error: `this workspace is already running ${cap} pipeline step(s) — wait for one to finish` } };
        await audit(tid, actor, 'workitem.gate', wid, { title: wi.title, gate: kind, stage: engine.gate.stage, decision, note: note?.slice(0, 500) });
        await runStep(tid, wid, { type: 'gate', decision, note, by });
        return { status: 202, body: { ok: true, action: 'gate' } };
    }

    // ── chat (Slack, Teams): one command language, one identity model ──────────────────────────────────
    // A chat user is a stranger until they LINK: `link` hands them a one-time URL; opening it while signed in
    // binds that chat identity to their Sliploop account. Only a linked identity can decide a gate, and it does
    // so with exactly that account's role.
    async function chatCommand(tid: string, platform: 'slack' | 'teams', ext: { id: string; name: string }, textRaw: string, base: string): Promise<string> {
        const text = textRaw.trim(), ctx = ctxFor(tid);
        const linkedId = ext.id ? (await store.docGet<{ userId: string }>(tid, CHATUSERS_DOC, `${platform}:${ext.id}`))?.userId : undefined;
        const linkedUser = linkedId ? await store.getUser(tid, linkedId) : null;
        const user = linkedUser && !linkedUser.disabled ? linkedUser : null;
        let m: RegExpExecArray | null;
        if (/^link$/i.test(text)) {
            if (!ext.id) return 'I could not tell who you are from this message.';
            if (user) return `You are already linked to ${user.email}.`;
            const code = crypto.randomBytes(18).toString('base64url');
            await store.docPut(PLATFORM, CHATLINKS_DOC, sha256(code), { tenantId: tid, platform, extId: ext.id, extName: ext.name, expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() });
            return `Open this while signed in to Sliploop to link your ${platform === 'slack' ? 'Slack' : 'Teams'} identity (valid 15 minutes, works once):\n${base}/app/settings/account?link=${code}`;
        }
        if ((m = /^status\s+(wi_\S+)$/i.exec(text))) {
            const r = await runStatus(tid, m[1], base);
            return r ? `*${r.title}* — ${r.status.replace(/_/g, ' ')}${r.stage ? ` · ${r.stage}` : ''}${r.gate ? ` · waiting at ${r.gate.kind.replace(/_/g, ' ')}` : ''}\n${r.url}` : 'No work item with that id in this workspace.';
        }
        if ((m = /^(approve|reject)\s+(wi_\S+)(?:\s+([\s\S]+))?$/i.exec(text))) {
            if (!user) return 'To decide a gate from chat, link your identity first: send `link`, open the URL it gives you, then try again.';
            const r = await gateDecision(tid, user, m[2], m[1].toLowerCase(), m[3]);
            if (r.status === 202) return `${m[1].toLowerCase() === 'approve' ? 'Approved' : 'Rejected'} as ${user.email}. The pipeline is continuing.\n${base}/app/work/${m[2]}`;
            if (r.body?.pending) return `Approval recorded as ${user.email} — ${r.body.pending} more approver(s) needed.`;
            return `Not done: ${r.body?.error || 'the gate could not be decided'}.`;
        }
        if (text.length < 10) return 'Tell me what to build, e.g. `Add a GET /api/health endpoint with a regression test`. Also: `status wi_…`, `approve wi_…`, `reject wi_… <why>`, `link`.';
        try {
            const r = await startRun(tid, user || { id: `${platform}:${ext.name}`, email: `${platform}:${ext.name}`, role: 'member' }, { intent: text, source: platform });
            return `Started *${r.title}* on ${r.repo}. It will stop at each gate for a person.\n${r.url}`;
        } catch (e: any) { return `Could not start that: ${e?.message || 'unknown error'}`; }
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
    const TEAM_PRICE_INR = () => { const n = Number(process.env.AIDLC_TEAM_PLAN_INR); return Number.isInteger(n) && n >= 1 ? n : 0; };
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
    async function postNotice(tid: string, text: string, link: string): Promise<{ ok: boolean; why?: string }> {
        const url = await secrets.get(ctxFor(tid), 'NOTIFY_WEBHOOK_URL').catch(() => null);
        if (!url || !notifyUrlOk(url)) return { ok: false, why: 'no channel is connected' };
        const slack = /slack\.com$/.test(new URL(url).host);
        const body = slack ? { text: `${text}\n<${link}|Open in Sliploop>` }
            : { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
                body: [{ type: 'TextBlock', text: text.replace(/\*/g, '**'), wrap: true }], actions: [{ type: 'Action.OpenUrl', title: 'Open in Sliploop', url: link }] } }] };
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
            const text = r.status === 'awaiting_gate' ? `⏸ *${r.title}* is waiting for a person at the *${String(r.gate?.kind || 'gate').replace(/_/g, ' ')}* gate.`
                : r.status === 'awaiting_input' ? `❓ *${r.title}* has questions it needs answered before it continues.`
                : r.status === 'failed' ? `✗ *${r.title}* failed at the ${r.stage || 'current'} stage.`
                : r.status === 'done' ? `✓ *${r.title}* is shipped.${r.prUrl ? ` ${r.prUrl}` : ''}` : '';
            if (text) await postNotice(tid, text, r.url);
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
        return artifactTurn(`${tid}/setting/${key}`, async () => { const next = await fn(((await store.docGet<T>(tid, SETTINGS_DOC, key)) || {}) as T); await store.docPut(tid, SETTINGS_DOC, key, next); return next; });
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
        } finally { if (changed) await store.docPut(tid, SETTINGS_DOC, 'artifact_bytes', { bytes: total }); }   // what was removed is counted even if a later delete failed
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
    async function workItemList(tid: string) {
        const ctx = ctxFor(tid);
        const { items } = await ctx.listWorkItems({ limit: 100 });
        const runs = await ctx.listRuns();
        const out = await Promise.all(items.map(async (wi) => {
            const mine = runs.filter((r) => r.workItemId === wi.id).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
            const engine = await store.docGet<any>(tid, ENGINE_DOC, wi.id);
            const meta = await store.docGet<WiMeta>(tid, META_DOC, wi.id);
            return { ...wi, run: mine[0] || null, ...summarize(engine, mine), source: meta?.source || 'web', signal: meta?.signal || null, product: meta?.product || null, prd: engine?.prd ? { criteria: (engine.prd.acceptanceCriteria || []).length, editedBy: engine.prd.editedBy || null } : null };
        }));
        return { items: out };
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
        const rule = engine?.gate ? await gateRule(tid, actor, String(engine.gate.kind), gov, { wid: wi.id, repoId: wi.repoId }) : null;
        return {
            workItem: wi, repo: repo ? { fullName: repo.fullName, defaultBranch: repo.defaultBranch } : null,
            engine: engine || null, runs: mine, ...sum, meta: (await store.docGet<WiMeta>(tid, META_DOC, wi.id)) || { source: 'web' },
            canDecide: !!rule?.allowed, whoDecides: rule?.who || null, whoDecidesFrom: rule?.from || null,
            ci: repo && sum.prUrl ? await ciOf(tid, wi.id, repo, String(sum.prUrl)) : null,
            approvals: engine?.gate && gov.approvalsRequired > 1 && rule?.restricted
                ? { need: gov.approvalsRequired, have: (await store.docGet<{ approvers: string[] }>(tid, APPROVALS_DOC, approvalKey(wi.id, engine.gate)))?.approvers || [] } : null,
        };
    }
    async function workItemEvents(tid: string, wid: string, after: number) {
        const ctx = ctxFor(tid);
        const mine = (await ctx.listRuns()).filter((r) => r.workItemId === wid).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
        const out: Array<Record<string, unknown>> = []; let n = 0;
        for (const r of mine) for (const e of await ctx.listEvents(r.id)) { if (n > after) out.push({ ...e, n }); n++; }
        return { events: out, last: n - 1, active: mine.some((r) => r.state === 'running' || r.state === 'queued') };
    }

    async function assertPublicUrl(raw: string): Promise<URL> {
        let u2: URL; try { u2 = new URL(raw); } catch { throw new BadRequest('that is not a valid URL'); }
        if ((process.env.AIDLC_METRICS_ALLOW_HOSTS || '').split(',').map((x) => x.trim()).filter(Boolean).includes(u2.host)) return u2;
        if (u2.protocol !== 'https:' || u2.username || u2.password) throw new BadRequest('the metric URL must be a plain https:// address');
        const addrs = await dns.lookup(u2.hostname, { all: true }).catch(() => []);
        if (!addrs.length) throw new BadRequest('that host does not resolve');
        const priv = (ip: string) => /^(0\.|10\.|127\.|169\.254\.|192\.168\.|192\.0\.0\.|198\.1[89]\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|(22[4-9]|2[3-5]\d)\.)/.test(ip)
            || /^(::|::1|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:|ff[0-9a-f]{2}:|::ffff:|64:ff9b:|2002:|2001:0{0,4}:|2001::|::[0-9a-f]{1,4}:[0-9a-f]{1,4}$)/i.test(ip);
        if (addrs.some((a) => priv(a.address))) throw new BadRequest('that host is on a private network — the metric URL must be reachable from the internet');
        return u2;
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
    interface Invite { tenantId: string; email: string; role: 'admin' | 'manager' | 'member'; invitedBy: string; createdAt: string; expiresAt: string; usedAt?: string; revokedAt?: string }
    const inviteLive = (i: Invite | null | undefined): i is Invite => !!i && !i.usedAt && !i.revokedAt && Date.parse(i.expiresAt) > Date.now();
    async function liveInvite(token: string): Promise<Invite | null> {
        if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) return null;
        const i = await store.docGet<Invite>(PLATFORM, INVITES_DOC, sha256(token));
        return inviteLive(i) ? i : null;
    }
    async function invitesOf(tid: string) { return (await store.docList<Invite>(PLATFORM, INVITES_DOC, { limit: 1000 })).filter((x) => x.data.tenantId === tid && inviteLive(x.data)); }
    /** Someone just proved (through Google/GitHub) that they own this email: is a workspace waiting for them? */
    async function pendingInviteFor(email: string): Promise<{ tenantId: string; role: 'admin' | 'manager' | 'member'; key: string } | null> {
        const e = (email || '').toLowerCase();
        const existing = await store.getUserByEmail(e);
        const hit = (await store.docList<Invite>(PLATFORM, INVITES_DOC, { limit: 1000 })).find((x) => x.data.email === e && inviteLive(x.data));
        if (!hit) return null;
        if (existing && !(existing.disabled && existing.tenantId === hit.data.tenantId)) return null;   // they already have an account: the invitation stays unused
        return { tenantId: hit.data.tenantId, role: hit.data.role, key: hit.key };
    }
    /** Complete a provider sign-in: join by invitation if one is waiting, and record what the proof changed. */
    async function ssoComplete(profile: { email: string; name?: string; provider: 'google' | 'github'; firstName?: string; lastName?: string }) {
        const inv = await pendingInviteFor(profile.email);
        const r = await ssoSignIn(store, profile, inv);
        userCache.delete(r.user.id);   // its sessions/password may just have been reset
        // Take the person's name from the provider — once. Whatever they have saved themselves is never overwritten.
        if (profile.firstName) {
            try {
                const tidOf = r.user.tenantId; let wrote = false;
                await mergeSetting<Profile>(tidOf, 'profile', (cur) => {
                    if (cur.names?.[r.user.id]?.confirmed || (cur.names?.[r.user.id] && r.user.name)) return cur;
                    wrote = true; return { ...cur, names: { ...(cur.names || {}), [r.user.id]: { first: profile.firstName!, last: profile.lastName || '', from: profile.provider } } };
                });
                if (wrote) {
                    if (!r.user.name) { await store.updateUser(tidOf, r.user.id, { name: `${profile.firstName} ${profile.lastName || ''}`.trim() }); userCache.delete(r.user.id); }
                }
            } catch { /* a name is a convenience: never fail a sign-in over it */ }
        }
        if (inv && r.user.tenantId === inv.tenantId) await store.docDelete(PLATFORM, INVITES_DOC, inv.key).catch(() => undefined);
        if (r.firstProof) {
            // This address was registered with a password by someone who never proved they owned it. If that was not
            // the person who has just proved it, everything set up in the workspace before now is suspect: say so.
            await store.docPut(r.user.tenantId, SETTINGS_DOC, 'security_notice', { at: new Date().toISOString(), kind: 'first_proof', email: r.user.email });
            await audit(r.user.tenantId, r.user, 'account.email_proven', r.user.id, { name: `${profile.provider} — earlier password and sessions were ended` });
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

    // ── MCP: a small, stateless JSON-RPC server over the trigger API ───────────────────────────────────
    const MCP_TOOLS = [
        { name: 'start_run', description: 'Start an Sliploop pipeline run from a plain-English request. The pipeline specifies, builds and tests the change in an isolated sandbox and STOPS at each human gate; it never merges. Returns the work item id and a link.',
            inputSchema: { type: 'object', properties: { intent: { type: 'string', description: 'What to build or fix, in a sentence or two.' }, repo: { type: 'string', description: 'owner/name of a connected repository. Optional: defaults to the workspace repository.' } }, required: ['intent'] } },
        { name: 'get_run', description: 'Get the current status of a work item: its stage, whether it is waiting at a human gate, the pull request link and tokens used.',
            inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The work item id, e.g. wi_abc123.' } }, required: ['id'] } },
        { name: 'list_runs', description: 'List the most recent work items in the workspace with their status.', inputSchema: { type: 'object', properties: { limit: { type: 'number', description: 'How many to return (default 10, max 30).' } } } },
    ];
    async function mcpHandle(msg: any, auth: Auth, base: string): Promise<unknown | null> {
        const id = msg?.id, tid = auth.claims.tid;
        const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
        const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
        if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'invalid request');
        if (id === undefined) return null;                                   // a notification (e.g. notifications/initialized)
        if (msg.method === 'initialize') return ok({ protocolVersion: ['2025-06-18', '2025-03-26', '2024-11-05'].includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'sliploop', version: '1.0.0' }, instructions: 'Start and follow gated software-delivery runs. Runs stop for a human at every gate; this server cannot approve gates.' });
        if (msg.method === 'ping') return ok({});
        if (msg.method === 'tools/list') return ok({ tools: MCP_TOOLS });
        if (msg.method !== 'tools/call') return fail(-32601, `method not found: ${msg.method}`);
        const args = msg.params?.arguments || {}, text = (o: unknown, isError = false) => ok({ content: [{ type: 'text', text: typeof o === 'string' ? o : JSON.stringify(o, null, 2) }], isError });
        try {
            if (msg.params?.name === 'start_run') { const r = await startRun(tid, auth.user, { intent: str(args.intent, 20_000), repo: str(args.repo, 200), source: 'mcp' }); return text({ id: r.id, repo: r.repo, status: 'queued', url: r.url, note: 'The run stops at each human gate. Approve gates in the Sliploop console.' }); }
            if (msg.params?.name === 'get_run') { const r = await runStatus(tid, str(args.id, 80), base); return r ? text(r) : text('No work item with that id in this workspace.', true); }
            if (msg.params?.name === 'list_runs') {
                const { items } = await ctxFor(tid).listWorkItems({ limit: Math.min(30, Math.max(1, Number(args.limit) || 10)) });
                return text(await Promise.all(items.map(async (w) => { const r = await runStatus(tid, w.id, base); return { id: w.id, title: w.title, status: r?.status, stage: r?.stage, url: r?.url }; })));
            }
            return fail(-32602, `unknown tool: ${msg.params?.name}`);
        } catch (e: any) { return text(e instanceof UserError ? e.message : 'the request failed', true); }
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
                evidence: `Last ${Math.min(mt.points.length, 10)} readings: ${mt.points.slice(-10).map((x) => x.value).join(', ')}${mt.unit ? ` (${mt.unit})` : ''}.`,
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
        const open = proposals.filter((x) => { const s2 = state.get(x.id); return !s2 || s2.basis !== x.basis; });   // a dismissed proposal returns only when its numbers change
        return {
            delivery: { workItems: rows.length, shipped: done.length, inFlight: rows.filter((r) => ['running', 'awaiting_gate', 'awaiting_input', 'paused', 'queued'].includes(r.sum.status)).length, failed: rows.filter((r) => r.sum.status === 'failed').length,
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
    interface Governance { autoApproveStages: string[]; adminOnlyGates: string[]; lifecyclePackage: string; blockSelfApproval: boolean; approvalsRequired: number; autoFixCi: boolean;
        /** Gate kind → the approver groups (ids) that decide it. A gate listed here is decided by those people, whatever their role. */
        gateGroups: Record<string, string[]> }
    interface Group { id: string; name: string; members: string[] }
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
        return {
            autoApproveStages: g.autoApproveStages || [], adminOnlyGates: g.adminOnlyGates || DEFAULT_ADMIN_GATES, gateGroups: g.gateGroups && typeof g.gateGroups === 'object' ? g.gateGroups : {},
            lifecyclePackage: g.lifecyclePackage && PACKAGES[g.lifecyclePackage] && !PACKAGES[g.lifecyclePackage].entry ? g.lifecyclePackage : 'full',
            blockSelfApproval: g.blockSelfApproval !== false, approvalsRequired: Math.min(3, Math.max(1, Number(g.approvalsRequired) || 1)), autoFixCi: g.autoFixCi === true,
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
        const inst = await store.getInstallationByGh(installationGhId);
        if (!inst) return;
        const tid = inst.tenantId;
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
    /** Append-only: entries are only ever added, keyed by time so they list newest-first. */
    async function audit(tid: string, actor: User, action: string, target: string, detail?: Record<string, unknown>): Promise<void> {
        const at = new Date().toISOString();
        const entry: AuditEntry = { at, actor: actor.email, actorId: actor.id, role: actor.role, action, target, detail };
        // The sequence keeps two entries written in the same millisecond in the order they happened.
        await store.docPut(tid, AUDIT_DOC, `${at}_${String(++auditSeq % 1e6).padStart(6, '0')}${Math.random().toString(36).slice(2, 6)}`, entry).catch((e) => console.error('[audit] write failed:', e?.message || e));
    }

    /** A run lives in the control plane's memory while it executes. If the process restarted mid-run, that
     *  run can never finish — mark it failed so it stops counting against the tenant's concurrency cap. */
    async function reapInterruptedRuns(): Promise<number> {
        const stuck = await store.listActiveRuns();
        for (const r of stuck) {
            if (hub.has(r.id)) continue;
            const evs = await store.listEvents(r.tenantId, r.id);
            await store.appendEvent({ tenantId: r.tenantId, runId: r.id, seq: (evs[evs.length - 1]?.seq ?? -1) + 1, ts: new Date().toISOString(), type: 'run.error', payload: { error: 'this run was interrupted by a platform restart — submit it again' } });
            await store.updateRun(r.tenantId, r.id, { state: 'failed' });
        }
        return stuck.length;
    }

    return { server, hub, deps, sandboxKind: picked.kind, engineKind, reapInterruptedRuns, tickSchedules };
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
const GATE_KINDS = ['prd_approval', 'design_approval', 'metrics_approval', 'gtm_approval', 'pr_approval', 'infra_plan_approval', 'coverage_review', 'merge_confirmation'];
const DEFAULT_ADMIN_GATES = ['pr_approval', 'merge_confirmation', 'infra_plan_approval'];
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
    const after = engine.workflow?.skipGtm ? [] : ['gtm'];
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
    const status = active ? 'running' : es === 'awaiting_gate' ? 'awaiting_gate' : es === 'awaiting_input' ? 'awaiting_input' : es === 'failed' ? 'failed' : done ? 'done'
        : runsNewestFirst[0]?.state === 'failed' ? 'failed' : engine ? 'paused' : 'queued';
    return {
        status,                                   // running | awaiting_gate | awaiting_input | failed | done | paused | queued
        stage: cur || null,
        gate: engine?.gate ? { kind: engine.gate.kind, stage: engine.gate.stage, summary: engine.gate.summary } : null,
        kind: engine?.triage?.kind || null,
        path, reached: stagesReached(engine),
        prUrl: engine?.deploy?.prUrl || runsNewestFirst.find((r) => r.prUrl)?.prUrl || null,
        costTokens: runsNewestFirst.reduce((n, r) => n + (r.costTokens || 0), 0),
    };
}
