// HTTP API — the control-plane surface the web app (and tenants' own tooling) call. Thin: validate + call
// the framework-agnostic services in service.ts. Zero-dependency (node:http). Run dispatch is async (a run
// takes minutes): POST /work-items returns 202 immediately and the client follows the run's event stream.
//
// createApp() builds the server without listening, so tests can drive the real routes on an ephemeral port.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import type { DataStore } from '../db/store';
import { EnvelopeSecretProvider } from '../secrets/envelope';
import { InMemoryMeter } from '../billing/meter';
import { dispatchRun, type DispatchDeps } from '../runs/dispatch';
import { SandboxedEngine } from '../runs/engine.sandboxed';
import { TenantContext } from '../tenancy/context';
import { connectInstallation, whitelistRepo, storeSecret, costSummary, signup, login, ssoSignIn, changePassword, revokeSessions, UserError } from '../service';
import { RazorpayBilling, InMemoryCreditsLedger, CreditsMeter } from '../billing/razorpay';
import type { Claims } from '../auth/auth';
import {
    SESSION_COOKIE, SESSION_ABSOLUTE_S, CSRF_HEADER, CSRF_VALUE, issueSession, readSession, shouldRefresh, cookieHeader, clearCookieHeader,
} from '../auth/session';
import type { User } from '../types';
import {
    enabledProviders, newState, checkState, googleAuthorizeUrl, googleExchange,
    githubAuthorizeUrl, githubUserToken, githubProfile, githubUserHasInstallation, type SsoProvider,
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
export interface App { server: http.Server; hub: RunnerHub; deps: DispatchDeps; sandboxKind: string; engineKind: string; reapInterruptedRuns(): Promise<number> }

/** A caller mistake → 400 with the message (anything else is a 500 with a generic message). */
const BadRequest = UserError;

const PAGES: Record<string, string> = { home: 'home.html', signin: 'signin.html', app: 'ui.html' };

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
    if ((process.env.AIDLC_SANDBOX_FALLBACK || 'process').trim() === 'none') return { provider: k8s, kind: 'k8s-job' };
    return { provider: new FallbackSandboxProvider(k8s, proc), kind: 'k8s-job (fallback: process)' };
}

export function createApp(opts: AppOptions): App {
    const { store } = opts;
    const secrets = new EnvelopeSecretProvider();
    const ledger = new InMemoryCreditsLedger();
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
            platformGitToken: process.env.GITHUB_TOKEN || undefined,
        }),
    };

    const ctxs = new Map<string, TenantContext>();
    const ctxFor = (tid: string): TenantContext => { const c = ctxs.get(tid) || new TenantContext(store, tid); ctxs.set(tid, c); return c; };

    // ── helpers ─────────────────────────────────────────────────────────────────────────────────────────
    function send(res: http.ServerResponse, code: number, body: unknown, headers: Record<string, string | string[]> = {}) {
        res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
        res.end(JSON.stringify(body, null, 2));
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
    function publicBase(req: http.IncomingMessage): string {
        const fixed = (process.env.APP_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
        return /^https?:\/\/[^/]+/.test(fixed) ? fixed : `http://${req.headers.host || 'localhost'}`;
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
        const via: Auth['via'] = bearerTok ? 'bearer' : 'cookie';
        const c = readSession(bearerTok || cookies(req)[SESSION_COOKIE]);
        if (!c) return null;
        const user = await loadUser(c.tid, c.sub);
        if (!user || (c.ver ?? 0) !== (user.sessionVersion || 0)) return null;   // deleted, or signed out everywhere
        if (via === 'cookie') {
            const method = req.method || 'GET';
            if (method !== 'GET' && method !== 'HEAD' && req.headers[CSRF_HEADER] !== CSRF_VALUE) return 'csrf';
            // Sliding refresh: an active user's cookie is renewed about once a day, up to the absolute cap.
            if (shouldRefresh(c) && !res.headersSent) res.setHeader('Set-Cookie', sessionCookieFor(req, user, c.s0 ?? c.iat));
        }
        return { claims: { ...c, role: user.role }, user, via };
    }
    const sessionInfo = (c: Claims) => ({ expiresAt: c.exp, absoluteExpiresAt: (c.s0 ?? c.iat ?? c.exp) + SESSION_ABSOLUTE_S });
    /** Only ever send someone back into the app — never to an arbitrary URL. */
    const safeNext = (n: string | null): string => (n && /^\/app(\/[A-Za-z0-9_\-/]*)?$/.test(n) ? n : '/app');
    const inlineJson = (o: unknown): string => JSON.stringify(o).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

    function serveHtml(res: http.ServerResponse, name: string, boot?: unknown) {
        let html = fs.readFileSync(path.join(htmlDir, PAGES[name]), 'utf8');
        // Version watcher: when a new build is deployed, an open tab shows an "Update" toast (focus/interval poll).
        const watcher = `<script>(function(){var B=${JSON.stringify(UI_BUILD)};console.info('AIDLC UI build',B);var shown=false;`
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
        if (boot !== undefined) html = html.replace('<body>', () => `<body><script>window.__BOOT__=${inlineJson(boot)}</script>`);
        html = html
            .replace('</head>', `${globalFix}<meta name="aidlc-build" content="${UI_BUILD}"></head>`)
            .replace('</body>', `${watcher}</body>`);
        // HTML is never cached — the inline CSS lives in it, so a stale HTML = stale everything.
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0', Pragma: 'no-cache', Expires: '0',
            'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
            'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': "frame-ancestors 'self'",
        });
        res.end(html);
    }

    /** Finish a browser sign-in through a provider: start the session (cookie) and go to the app. */
    function finishSignIn(req: http.IncomingMessage, res: http.ServerResponse, user: User, clear: string[], to = '/app') {
        redirect(res, to, [...clear, sessionCookieFor(req, user)]);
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
        const p = u.pathname.replace(/\/+$/, '') || '/';
        const seg = p.split('/').filter(Boolean);           // e.g. ['v1','tenants','<id>','work-items']
        const m = req.method || 'GET';
        if (m === 'OPTIONS') { res.writeHead(204); return void res.end(); }   // same-origin app: no CORS grant
        if (p === '/healthz') return send(res, 200, { ok: true, service: 'aidlc-platform', sandbox: picked.kind, engine: engineKind });
        if (p === '/version') return send(res, 200, { build: UI_BUILD });
        if (m === 'GET' && p === '/favicon.ico') {
            res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
            return void res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#7CF29B"/><text x="16" y="23" font-family="system-ui,sans-serif" font-size="19" font-weight="700" text-anchor="middle" fill="#06321d">A</text></svg>');
        }
        // Pages. The SERVER decides who sees what: the app is only served to a signed-in user (with their
        // workspace state already in the page), and a signed-in user never sees the sign-in form.
        if (m === 'GET' && (p === '/' || p === '/index.html' || p === '/signin' || p === '/app' || p.startsWith('/app/'))) {
            const a = await authenticate(req, res);
            const who = a && a !== 'csrf' ? a : null;
            if (p === '/' || p === '/index.html') return serveHtml(res, 'home', { signedIn: !!who });
            if (p === '/signin') return who ? redirect(res, safeNext(u.searchParams.get('next'))) : serveHtml(res, 'signin');
            if (!who) return redirect(res, `/signin?next=${encodeURIComponent(safeNext(p))}`);
            const tenant = await store.getTenant(who.claims.tid);
            if (!tenant) return redirect(res, '/signin', clearCookieHeader(isSecure(req)));
            const ctx = ctxFor(tenant.id);
            const [repos, cfg, insts, secs] = await Promise.all([ctx.listRepos(), store.getConfigRow(tenant.id), ctx.listInstallations(), ctx.listSecrets()]);
            return serveHtml(res, 'app', {
                tenant, user: publicUser(who.user), session: sessionInfo(who.claims),
                repos: repos.sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1)),
                config: cfg?.overrides || null,
                github: { appConfigured: !!ghApp(), installations: insts.map((i) => ({ id: i.id, accountLogin: i.accountLogin, kind: i.kind || 'token' })) },
                secrets: secs.map((x) => x.name),
            });
        }

        // ── runner callbacks (run-scoped token; see sandbox/hub.ts) ─────────────────────────────────────
        if (m === 'POST' && seg[0] === 'internal' && seg[1] === 'runs' && seg[2] && (seg[3] === 'events' || seg[3] === 'result')) {
            const rid = seg[2];
            if (!hub.has(rid)) return send(res, 410, { error: 'run is no longer active' });
            if (!hub.authorize(rid, req.headers.authorization)) return send(res, 401, { error: 'not authorized for this run' });
            const b = await readJson(req, 8 * 1024 * 1024);
            if (seg[3] === 'events') await hub.events(rid, Array.isArray(b.events) ? b.events.slice(0, 500) : []);
            else await hub.result(rid, b);
            return send(res, 200, { ok: true });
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
            return redirect(res, to, setCookie(req, 'aidlc_oauth', nonce, 600));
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
                const r = await ssoSignIn(store, profile);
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
                const r = await ssoSignIn(store, profile);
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
            return send(res, 200, { ok: true });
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
            const adminOnly = () => { if (!canAdmin) { send(res, 403, { error: 'only a workspace owner or admin can change this' }); return true; } return false; };

            // Workspace ---------------------------------------------------------------------------------
            if (m === 'POST' && sub === 'workspace') {
                if (adminOnly()) return;
                const name = str((await readJson(req)).name, 80);
                if (name.length < 2) throw new BadRequest('workspace name is required');
                return send(res, 200, { tenant: await store.updateTenant(tid, { name }) });
            }
            if (m === 'GET' && sub === 'users') {
                return send(res, 200, { users: (await ctx.listUsers()).map((x) => ({ id: x.id, email: x.email, name: x.name, role: x.role, authProvider: x.authProvider || 'password', createdAt: x.createdAt })) });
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
                return send(res, 200, { repos: await listInstallationRepos(cfg, inst.installationId) });
            }
            // Token mode: the tenant supplies their own fine-grained token (stored as the GITHUB_TOKEN secret).
            if (m === 'POST' && sub === 'installations') {
                if (adminOnly()) return;
                const b = await readJson(req);
                const accountLogin = str(b.accountLogin, 100);
                if (!/^[A-Za-z0-9-]{1,39}$/.test(accountLogin)) throw new BadRequest('enter a valid GitHub account or organization name');
                // installationId is always 0 here: a real App installation can ONLY be attached through the
                // verified GitHub callback above, never by a client claiming an id.
                return send(res, 201, await connectInstallation(ctx, { installationId: 0, accountLogin, kind: 'token' }));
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
                    defaultBranch = granted.defaultBranch;
                    return send(res, 201, await whitelistRepo(ctx, { installationId: inst.id, fullName: granted.fullName, defaultBranch }));
                }
                if (!/^[A-Za-z0-9._\/-]{1,200}$/.test(defaultBranch)) throw new BadRequest('enter a valid branch name');
                return send(res, 201, await whitelistRepo(ctx, { installationId: inst.id, fullName, defaultBranch }));
            }
            if (m === 'GET' && sub === 'repos') return send(res, 200, { repos: (await ctx.listRepos()).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)) });

            if (m === 'POST' && sub === 'secrets') {
                if (adminOnly()) return;
                const b = await readJson(req);
                const name = str(b.name, 64);
                if (!['MODEL_API_KEY', 'GITHUB_TOKEN'].includes(name)) throw new BadRequest('unknown secret name');
                if (typeof b.value !== 'string' || b.value.trim().length < 8 || b.value.length > 4000) throw new BadRequest('that key looks too short');
                await storeSecret(ctx, secrets, name, b.value.trim());
                return send(res, 201, { ok: true, name });
            }
            // Which secrets are set — names only, never values.
            if (m === 'GET' && sub === 'secrets') return send(res, 200, { names: (await ctx.listSecrets()).map((s) => s.name) });

            if (m === 'GET' && sub === 'cost') return send(res, 200, await costSummary(deps.meter, tid));
            // billing — prepaid credits wallet via Razorpay
            if (m === 'POST' && sub === 'billing' && seg[4] === 'order') {
                if (!rzp) throw new BadRequest('billing is not configured on this deployment');
                const b = await readJson(req);
                const order = await rzp.createCreditOrder({ amountPaise: Number(b.amountPaise), receipt: `credits_${tid}`.slice(0, 40), notes: { tenantId: tid, credits: String(b.credits ?? '') } });
                return send(res, 201, { order, keyId: process.env.RAZORPAY_KEY_ID });
            }
            if (m === 'POST' && sub === 'billing' && seg[4] === 'verify') {
                if (!rzp) throw new BadRequest('billing is not configured on this deployment');
                const b = await readJson(req);
                if (!rzp.verifyPaymentSignature(b.orderId, b.paymentId, b.signature)) throw new BadRequest('invalid payment signature');
                const balance = await ledger.credit(tid, Number(b.credits) || 0, b.paymentId);
                return send(res, 200, { ok: true, balance });
            }
            if (m === 'GET' && sub === 'billing' && seg[4] === 'balance') return send(res, 200, { balance: await ledger.balance(tid) });

            // GET /work-items → the tenant's work items, each with its latest run (state, prUrl, cost)
            if (m === 'GET' && sub === 'work-items' && !seg[4]) {
                const { items } = await ctx.listWorkItems({ limit: 50 });
                const runs = await ctx.listRuns();
                const withRun = items.map((wi) => ({
                    ...wi,
                    run: runs.filter((r) => r.workItemId === wi.id).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] || null,
                }));
                return send(res, 200, { items: withRun });
            }
            // POST /work-items → create + dispatch ASYNC; return 202 + workItemId
            if (m === 'POST' && sub === 'work-items') {
                const b = await readJson(req);
                const rawRequest = str(b.rawRequest, 20_000);
                if (rawRequest.length < 10) throw new BadRequest('describe the change in a sentence or two');
                const repo = await ctx.getRepo(str(b.repoId, 100));
                if (!repo) throw new BadRequest('connect a repository first');
                const wi = await ctx.createWorkItem({ repoId: repo.id, title: str(b.title, 120) || rawRequest.slice(0, 60), rawRequest, createdBy: claims.sub });
                dispatchRun(deps, ctx, wi.id).catch((e) => console.error(`[run] ${wi.id} failed:`, e?.message || e));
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
                    let sent = 0, busy = false, closed = false;
                    const tick = setInterval(async () => {
                        if (busy || closed) return; busy = true;
                        try {
                            const evs = await ctx.listEvents(rid);
                            for (; sent < evs.length; sent++) res.write(`data: ${JSON.stringify(evs[sent])}\n\n`);
                            if (!evs.length || sent === evs.length) res.write(': keep-alive\n\n');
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

    return { server, hub, deps, sandboxKind: picked.kind, engineKind, reapInterruptedRuns };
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
