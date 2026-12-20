// The public API: REST v1 (/v1/runs, /v1/repos, /v1/me, /v1/openapi.json), the MCP server (/mcp), OAuth for MCP
// connectors, and the account endpoints behind Settings → Your account (/v1/me/tokens, /v1/me/apps).
//
// Who may call: a personal access token or an OAuth grant acts AS ITS PERSON (their live role; scopes only narrow it);
// a workspace API key starts and reads runs; a signed-in session is the person with every scope.
//
// Nothing here re-implements governance. Every action a person takes (gate, answer, message, cancel, merge) is sent
// through the console's own route for it, as that person — so the gate rules, the self-approval block, approver counts,
// the running-step checks and the audit entries are exactly the console's.

import http from 'node:http';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import type { DataStore } from '../../db/store';
import type { User } from '../../types';
import type { Claims } from '../../auth/auth';
import { readSession, SESSION_COOKIE } from '../../auth/session';
import { UserError } from '../../service';
import { openApiDocument } from './openapi';
import { createOAuth, canonResource, mcpResource } from './oauth';
import { SCOPES, cleanScopes, checkPat, checkAccess, createPat, listPats, revokePat, patView, listGrants, revokeGrant, grantView, revokeAllFor, type Scope } from './tokens';

/** Set on a request by this module only: the person a forwarded console request acts as (see app.ts authenticate). */
export const PRE_AUTH = Symbol.for('sliploop.publicApi.auth');
export const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

interface AuthLike { claims: Claims; user: User; via: 'cookie' | 'bearer' }
export interface PublicApiDeps {
    store: DataStore;
    authenticate(req: http.IncomingMessage, res: http.ServerResponse): Promise<AuthLike | 'csrf' | null>;
    loadUser(tid: string, uid: string): Promise<User | null>;
    /** The app's own request handler (errors → JSON), used to run a console route as a person. */
    handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
    publicBase(req: http.IncomingMessage): string;
    limited(req: http.IncomingMessage, bucket: string, max: number, windowMs: number): boolean;
    startRun(tid: string, actor: User, o: { intent: string; repo?: string; title?: string; source: string }): Promise<{ id: string; title: string; repo: string; url: string }>;
    runStatus(tid: string, wid: string, base: string): Promise<any | null>;
    workItemView(tid: string, actor: { id: string; role: string; email: string }, wid: string): Promise<any | null>;
    workItemEvents(tid: string, wid: string, after: number): Promise<{ events: Array<Record<string, unknown>>; last: number; active: boolean }>;
    listRows(tid: string): Promise<any[]>;
    listRepos(tid: string): Promise<Array<{ id: string; fullName: string; defaultBranch: string; createdAt: string }>>;
    isRepoRemoved(tid: string, repoId: string): Promise<boolean>;
    audit(tid: string, actor: User, action: string, target: string, detail?: Record<string, unknown>): Promise<void>;
    tenant(tid: string): Promise<{ id: string; name: string } | null>;
}
type Kind = 'pat' | 'oauth' | 'key' | 'session';
interface Caller { kind: Kind; tid: string; user: User; scopes: Set<Scope>; rateKey: string; tokenId: string | null; expiresAt: string | null; auth: AuthLike; client?: string }
interface Denied { status: number; code: string; message: string; headers?: Record<string, string> }
const STATUS_GROUPS: Record<string, string[]> = { waiting: ['awaiting_gate', 'awaiting_input'], progress: ['running', 'queued', 'paused'] };
const STATUSES = ['queued', 'running', 'paused', 'awaiting_gate', 'awaiting_input', 'failed', 'done', 'closed'];
const CODE_OF: Record<number, string> = { 400: 'invalid_request', 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 410: 'gone', 413: 'too_large', 422: 'unprocessable', 429: 'rate_limited' };
const DAILY = /free plan starts up to/i;
const str = (v: unknown, max = 500): string => (typeof v === 'string' ? v : '').trim().slice(0, max);

/** A response object that keeps what a console route wrote, so it can be re-shaped for the public API. */
class Capture {
    statusCode = 200; headersSent = false; private chunks: Buffer[] = []; headers: Record<string, unknown> = {};
    writeHead(code: number, h?: Record<string, unknown>) { this.statusCode = code; Object.assign(this.headers, h || {}); this.headersSent = true; return this; }
    setHeader(k: string, v: unknown) { this.headers[k] = v; }
    getHeader(k: string) { return this.headers[k]; }
    write(c: unknown) { this.chunks.push(Buffer.from(c as any)); return true; }
    end(c?: unknown) { if (c !== undefined && c !== null) this.chunks.push(Buffer.from(c as any)); }
    json(): any { try { return JSON.parse(Buffer.concat(this.chunks).toString('utf8')); } catch { return {}; } }
}

export function createPublicApi(d: PublicApiDeps) {
    const { store } = d;

    // ── people from browser cookies (the OAuth consent screen) ────────────────────────────────────────
    async function cookieUser(req: http.IncomingMessage): Promise<User | null> {
        let v = '';
        for (const part of String(req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === SESSION_COOKIE) { try { v = decodeURIComponent(part.slice(i + 1).trim()); } catch { v = ''; } } }
        const c = v ? readSession(v) : null; if (!c) return null;
        const u = await d.loadUser(c.tid, c.sub);
        return u && !u.disabled && (c.ver ?? 0) === (u.sessionVersion || 0) ? u : null;
    }
    const oauth = createOAuth({ store, publicBase: d.publicBase, limited: d.limited, loadUser: d.loadUser, cookieUser, audit: d.audit, tenantName: async (tid) => (await d.tenant(tid))?.name || tid });

    // ── who is calling ────────────────────────────────────────────────────────────────────────────────
    const asAuth = (user: User): AuthLike => ({ claims: { sub: user.id, tid: user.tenantId, role: user.role, email: user.email, exp: Math.floor(Date.now() / 1000) + 300 }, user, via: 'bearer' });
    async function caller(req: http.IncomingMessage, res: http.ServerResponse, where: 'rest' | 'mcp'): Promise<Caller | Denied> {
        const bearer = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization || ''))?.[1] || '';
        const none: Denied = { status: 401, code: 'unauthorized', message: where === 'mcp' ? 'not authenticated — connect with OAuth, or send Authorization: Bearer <personal access token or workspace API key>' : 'not authenticated — send Authorization: Bearer <personal access token or workspace API key>' };
        const bad: Denied = { ...none, code: 'invalid_token', message: 'not authenticated — the token is not valid, has expired, or was revoked' };
        if (bearer.startsWith('pat.')) {
            const hit = await checkPat(store, bearer); if (!hit) return bad;
            const user = await d.loadUser(hit.tid, hit.pat.userId);
            if (!user || user.disabled || user.tenantId !== hit.tid) { if (user?.disabled) await revokePat(store, hit.tid, hit.pat.id, 'its person left the workspace'); return bad; }
            return { kind: 'pat', tid: hit.tid, user, scopes: new Set(hit.pat.scopes), rateKey: `pat:${hit.tid}:${hit.pat.id}`, tokenId: hit.pat.id, expiresAt: hit.pat.expiresAt, auth: asAuth(user) };
        }
        if (bearer.startsWith('oat.')) {
            const hit = await checkAccess(store, bearer); if (!hit) return bad;
            if (where !== 'mcp') return { status: 401, code: 'invalid_token', message: 'an OAuth access token is for the MCP endpoint (/mcp) — use a personal access token for the REST API' };
            // RFC 8707: a token is only accepted by the resource it was issued for.
            if (canonResource(hit.grant.resource) !== canonResource(mcpResource(d.publicBase(req)))) return { ...bad, message: 'this token was issued for another resource' };
            const user = await d.loadUser(hit.tid, hit.grant.userId);
            if (!user || user.disabled || user.tenantId !== hit.tid) { if (user?.disabled) await revokeGrant(store, hit.tid, hit.grant.id, 'its person left the workspace'); return bad; }
            return { kind: 'oauth', tid: hit.tid, user, scopes: new Set(hit.grant.scopes), rateKey: `oauth:${hit.tid}:${hit.grant.id}`, tokenId: hit.grant.id, expiresAt: null, auth: asAuth(user), client: hit.grant.clientName };
        }
        if (bearer.startsWith('ort.')) return { ...bad, message: 'that is a refresh token — exchange it at /oauth/token for an access token' };
        const a = await d.authenticate(req, res);
        if (a === 'csrf') return { status: 403, code: 'csrf', message: 'missing request header' };
        if (!a) return bearer ? bad : none;
        if (where === 'mcp' && a.via !== 'bearer') return none;   // never a browser cookie at /mcp
        if (a.user.id.startsWith('key:')) return { kind: 'key', tid: a.claims.tid, user: a.user, scopes: new Set<Scope>(['runs:read', 'runs:write']), rateKey: `key:${a.user.id}`, tokenId: a.user.id.slice(4), expiresAt: null, auth: a };
        return { kind: 'session', tid: a.claims.tid, user: a.user, scopes: new Set<Scope>(SCOPES), rateKey: `user:${a.user.id}`, tokenId: null, expiresAt: null, auth: a };
    }
    /** May this caller do something needing `scope`? A workspace key only starts and reads (keyOk). */
    function need(c: Caller, scope: Scope, keyOk: boolean, base: string): Denied | null {
        if (c.kind === 'key' && !keyOk) return { status: 403, code: 'key_not_allowed', message: 'a workspace API key can start and read runs only — use a personal access token (Settings → Your account) to act as yourself' };
        if (!c.scopes.has(scope)) return { status: 403, code: 'insufficient_scope', message: `this token does not have the "${scope}" scope`,
            headers: { 'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${scope}"${c.kind === 'oauth' ? `, resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` : ''}` } };
        return null;
    }

    // ── rate limit: per token / key / person ──────────────────────────────────────────────────────────
    const buckets = new Map<string, { n: number; reset: number }>();
    function rate(c: Caller): number {
        const max = Math.max(1, Number(process.env.AIDLC_API_RATE_PER_MIN) || 120), now = Date.now();
        const b = buckets.get(c.rateKey);
        if (!b || b.reset <= now) { buckets.set(c.rateKey, { n: 1, reset: now + 60_000 }); if (buckets.size > 10_000) for (const [k, v] of buckets) if (v.reset <= now) buckets.delete(k); return 0; }
        return ++b.n > max ? Math.max(1, Math.ceil((b.reset - now) / 1000)) : 0;
    }

    // ── JSON out ─────────────────────────────────────────────────────────────────────────────────────
    function send(res: http.ServerResponse, code: number, body: unknown, headers: Record<string, string> = {}) {
        const s = JSON.stringify(body);
        res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers, 'Content-Length': String(Buffer.byteLength(s)) });
        res.end(s);
    }
    const fail = (res: http.ServerResponse, x: Denied) => send(res, x.status, { error: { code: x.code, message: x.message } }, x.headers || {});
    async function readJson(req: http.IncomingMessage): Promise<any> {
        const chunks: Buffer[] = []; let n = 0;
        for await (const c of req) { n += (c as Buffer).length; if (n > 1024 * 1024) throw new UserError('request body too large'); chunks.push(c as Buffer); }
        const raw = Buffer.concat(chunks).toString('utf8'); if (!raw.trim()) return {};
        try { const j = JSON.parse(raw); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { throw new UserError('request body is not valid JSON'); }
    }
    /** A caller's mistake (thrown by the shared services) → its public error. */
    function fromError(e: unknown): Denied {
        if (e instanceof UserError) return DAILY.test(e.message) ? { status: 429, code: 'daily_limit', message: e.message, headers: { 'Retry-After': '3600' } } : { status: 400, code: 'invalid_request', message: e.message };
        throw e;
    }

    // ── run a console route as the caller's person ────────────────────────────────────────────────────
    async function asPerson(req: http.IncomingMessage, c: Caller, method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> {
        const buf = Buffer.from(body === undefined ? '' : JSON.stringify(body));
        const fake: any = Readable.from(buf.length ? [buf] : []);
        fake.method = method; fake.url = url; fake.socket = req.socket; fake.connection = req.socket;
        fake.headers = { host: req.headers.host || 'localhost', 'content-type': 'application/json', ...(req.headers['x-forwarded-for'] ? { 'x-forwarded-for': req.headers['x-forwarded-for'] } : {}) };
        fake[PRE_AUTH] = c.auth;
        const cap = new Capture();
        await d.handle(fake, cap as unknown as http.ServerResponse);
        return { status: cap.statusCode, json: cap.json() };
    }
    function consoleError(r: { status: number; json: any }): Denied {
        const msg = typeof r.json?.error === 'string' ? r.json.error : r.json?.error?.message || `HTTP ${r.status}`;
        if (r.status === 400 && DAILY.test(msg)) return { status: 429, code: 'daily_limit', message: msg, headers: { 'Retry-After': '3600' } };
        return { status: r.status, code: CODE_OF[r.status] || 'error', message: msg };
    }

    // ── views ─────────────────────────────────────────────────────────────────────────────────────────
    async function runView(c: Caller, wid: string, base: string): Promise<any | null> {
        if (!/^wi_[A-Za-z0-9_]{1,80}$/.test(wid)) return null;
        const st = await d.runStatus(c.tid, wid, base); if (!st) return null;
        const v = await d.workItemView(c.tid, { id: c.user.id, role: c.user.role, email: c.user.email }, wid);
        const engine = v?.engine || null, g = engine?.gate;
        const gate = g && st.status === 'awaiting_gate' ? {
            kind: g.kind, stage: g.stage, summary: g.summary || '', openedAt: g.createdAt || null, whoMayDecide: v?.whoDecides || null,
            youMayDecide: c.kind !== 'key' && !!v?.canDecide && c.scopes.has('gates:decide'),
            approvals: v?.approvals ? { required: v.approvals.need, have: v.approvals.have } : { required: 1, have: [] },
        } : null;
        const open = st.status === 'awaiting_input' ? [...(engine?.questions || [])].reverse().find((q: any) => !q.answeredAt) : null;
        return { id: st.id, title: st.title, status: st.status, stage: st.stage, gate, questions: open ? { stage: open.stage, askedAt: open.askedAt || null, questions: (open.questions || []).map(String) } : null,
            repo: v?.repo?.fullName || null, source: v?.meta?.source || 'web', prUrl: st.prUrl || null, costTokens: st.costTokens || 0,
            createdAt: v?.workItem?.createdAt || null, updatedAt: v?.updatedAt || null, closed: v?.closed || null, path: v?.path || [], url: st.url };
    }
    function cursorOf(r: { createdAt: string; id: string }): string { return Buffer.from(JSON.stringify([r.createdAt, r.id])).toString('base64url'); }
    async function listRuns(c: Caller, q: { status?: string; repo?: string; limit?: number; cursor?: string }, base: string): Promise<{ runs: any[]; nextCursor: string | null } | Denied> {
        const limit = Math.min(100, Math.max(1, Math.floor(Number(q.limit) || 20)));
        let after: [string, string] | null = null;
        if (q.cursor) { try { const x = JSON.parse(Buffer.from(q.cursor, 'base64url').toString('utf8')); if (Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'string') after = [x[0], x[1]]; } catch { /* below */ } if (!after) return { status: 400, code: 'invalid_cursor', message: 'cursor is not one this API returned' }; }
        const want = q.status ? q.status.split(',').map((x) => x.trim()).filter(Boolean).flatMap((x) => STATUS_GROUPS[x] || [x]) : null;
        if (want && want.some((x) => !STATUSES.includes(x))) return { status: 400, code: 'invalid_request', message: `status must be one or more of: ${[...STATUSES, ...Object.keys(STATUS_GROUPS)].join(', ')}` };
        const repos = await d.listRepos(c.tid);
        let repoId: string | null = null;
        if (q.repo) { const w = q.repo.toLowerCase(); const r = repos.find((x) => x.fullName.toLowerCase() === w || x.fullName.toLowerCase().endsWith(`/${w}`)); if (!r) return { runs: [], nextCursor: null }; repoId = r.id; }
        const rows = (await d.listRows(c.tid)).filter((w) => (!want || want.includes(w.status)) && (!repoId || w.repoId === repoId))
            .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1));
        const start = after ? rows.filter((w) => w.createdAt < after![0] || (w.createdAt === after![0] && w.id < after![1])) : rows;
        const page = start.slice(0, limit);
        return { runs: page.map((w) => ({ id: w.id, title: w.title, status: w.status, stage: w.stage || null, gate: w.gate || null, repo: repos.find((r) => r.id === w.repoId)?.fullName || null,
            source: w.source || 'web', prUrl: w.prUrl || null, costTokens: w.costTokens || 0, createdAt: w.createdAt, updatedAt: w.updatedAt || w.createdAt, url: `${base}/app/work/${w.id}` })),
            nextCursor: start.length > limit ? cursorOf(page[page.length - 1]) : null };
    }
    async function repos(c: Caller) {
        const out = [];
        for (const r of await d.listRepos(c.tid)) if (!(await d.isRepoRemoved(c.tid, r.id))) out.push({ id: r.id, fullName: r.fullName, defaultBranch: r.defaultBranch, connectedAt: r.createdAt });
        return out;
    }
    async function me(c: Caller) {
        const t = await d.tenant(c.tid);
        return { user: { id: c.user.id, email: c.user.email, name: c.user.name || null, role: c.user.role }, workspace: { id: c.tid, name: t?.name || '' },
            auth: { type: ({ pat: 'personal_access_token', oauth: 'oauth', key: 'workspace_api_key', session: 'session' } as const)[c.kind], scopes: [...c.scopes].sort(), tokenId: c.tokenId, expiresAt: c.expiresAt, canDecideGates: c.kind !== 'key' && c.scopes.has('gates:decide'), ...(c.client ? { client: c.client } : {}) } };
    }

    // ── actions (shared by REST and MCP) ──────────────────────────────────────────────────────────────
    type Act = 'gate' | 'answers' | 'messages' | 'cancel' | 'merge';
    const ACT: Record<Act, { scope: Scope; verb: string; body: (b: any) => unknown | Denied }> = {
        gate: { scope: 'gates:decide', verb: 'gate', body: (b) => (b.decision === 'approve' || b.decision === 'reject' ? { decision: b.decision, note: str(b.note, 2000) || undefined } : { status: 400, code: 'invalid_request', message: '"decision" must be "approve" or "reject"' }) },
        answers: { scope: 'runs:write', verb: 'answer', body: (b) => { const a = Array.isArray(b.answers) ? b.answers.map((x: unknown) => str(x, 4000)).filter(Boolean) : []; return a.length ? { answers: a } : { status: 400, code: 'invalid_request', message: '"answers" must be a list with at least one answer' }; } },
        messages: { scope: 'runs:write', verb: 'message', body: (b) => (str(b.text, 8000).length >= 2 ? { text: str(b.text, 8000) } : { status: 400, code: 'invalid_request', message: '"text" is required' }) },
        cancel: { scope: 'runs:write', verb: 'close', body: (b) => ({ reason: str(b.reason, 500) || undefined }) },
        merge: { scope: 'gates:decide', verb: 'merge-pr', body: () => ({}) },
    };
    async function act(req: http.IncomingMessage, c: Caller, wid: string, a: Act, b: any, base: string): Promise<{ status: number; body: any } | Denied> {
        const spec = ACT[a];
        const no = need(c, spec.scope, false, base); if (no) return no;
        const payload = spec.body(b || {});
        if (payload && typeof payload === 'object' && 'code' in (payload as object) && 'status' in (payload as object)) return payload as Denied;
        if (!/^wi_[A-Za-z0-9_]{1,80}$/.test(wid) || !(await d.runStatus(c.tid, wid, base))) return { status: 404, code: 'not_found', message: 'run not found' };
        const r = await asPerson(req, c, 'POST', `/v1/tenants/${encodeURIComponent(c.tid)}/work-items/${encodeURIComponent(wid)}/${spec.verb}`, payload);
        if (r.status >= 400) return consoleError(r);
        const { ok: _ok, ...rest } = r.json || {};
        // The run view only for a token that may read runs: a decide-only token learns that it worked, nothing more.
        return { status: r.status, body: { ok: true, ...rest, ...(c.scopes.has('runs:read') ? { run: await runView(c, wid, base) } : {}) } };
    }
    async function start(c: Caller, b: any): Promise<{ id: string; status: string; repo: string; url: string }> {
        const r = await d.startRun(c.tid, c.user, { intent: str(b.intent, 20_000), repo: str(b.repo, 200), title: str(b.title, 120), source: ['api', 'cli', 'ci', 'mcp'].includes(str(b.source, 40)) ? str(b.source, 40) : 'api' });
        return { id: r.id, status: 'queued', repo: r.repo, url: r.url };
    }
    const isDenied = (x: unknown): x is Denied => !!x && typeof x === 'object' && 'code' in (x as object) && 'status' in (x as object) && 'message' in (x as object);

    // ── REST ──────────────────────────────────────────────────────────────────────────────────────────
    async function rest(req: http.IncomingMessage, res: http.ServerResponse, u: URL, seg: string[], m: string): Promise<void> {
        const base = d.publicBase(req);
        const c = await caller(req, res, 'rest');
        if (isDenied(c)) return fail(res, c);
        const wait = rate(c); if (wait) return fail(res, { status: 429, code: 'rate_limited', message: 'too many requests — slow down', headers: { 'Retry-After': String(wait) } });
        try {
            if (seg[1] === 'me' && !seg[2] && m === 'GET') return send(res, 200, await me(c));
            if (seg[1] === 'repos' && !seg[2] && m === 'GET') { const no = need(c, 'runs:read', true, base); if (no) return fail(res, no); return send(res, 200, { repos: await repos(c) }); }
            if (seg[1] !== 'runs') return fail(res, { status: 404, code: 'not_found', message: `no route: ${m} ${u.pathname}` });
            const wid = seg[2] ? decodeURIComponent(seg[2]) : '', sub = seg[3] || '';
            if (!wid && m === 'GET') {
                const no = need(c, 'runs:read', true, base); if (no) return fail(res, no);
                const q = u.searchParams, r = await listRuns(c, { status: q.get('status') || undefined, repo: q.get('repo') || undefined, limit: Number(q.get('limit')) || undefined, cursor: q.get('cursor') || undefined }, base);
                return isDenied(r) ? fail(res, r) : send(res, 200, r);
            }
            if (!wid && m === 'POST') {
                const no = need(c, 'runs:write', true, base); if (no) return fail(res, no);
                const b = await readJson(req);
                const ik = String(req.headers['idempotency-key'] || '').trim();
                if (!ik) return send(res, 201, await start(c, b));
                return idempotent(res, c, ik, b);
            }
            if (wid && !sub && m === 'GET') {
                const no = need(c, 'runs:read', true, base); if (no) return fail(res, no);
                const v = await runView(c, wid, base);
                return v ? send(res, 200, v) : fail(res, { status: 404, code: 'not_found', message: 'run not found' });
            }
            if (wid && sub === 'events' && !seg[4] && m === 'GET') {
                const no = need(c, 'runs:read', true, base); if (no) return fail(res, no);
                if (!/^wi_[A-Za-z0-9_]{1,80}$/.test(wid) || !(await d.runStatus(c.tid, wid, base))) return fail(res, { status: 404, code: 'not_found', message: 'run not found' });
                const after = Number(u.searchParams.get('after') ?? -1), from = Number.isFinite(after) ? Math.floor(after) : -1;
                if (u.searchParams.get('stream') === '1' || /text\/event-stream/i.test(String(req.headers.accept || ''))) {
                    // Live: the console's own event stream for this work item, as this caller.
                    (req as any)[PRE_AUTH] = c.auth;
                    req.url = `/v1/tenants/${encodeURIComponent(c.tid)}/work-items/${encodeURIComponent(wid)}/events?stream=1&after=${from}`;
                    return d.handle(req, res);
                }
                const limit = Math.min(1000, Math.max(1, Math.floor(Number(u.searchParams.get('limit')) || 500)));
                const all = await d.workItemEvents(c.tid, wid, from), events = all.events.slice(0, limit);
                return send(res, 200, { events, last: events.length ? Number(events[events.length - 1].n) : from, more: all.events.length > limit, active: all.active });
            }
            if (wid && m === 'POST' && !seg[4] && (['gate', 'answers', 'messages', 'cancel', 'merge'] as string[]).includes(sub)) {
                const b = sub === 'merge' ? {} : await readJson(req);
                const r = await act(req, c, wid, sub as Act, b, base);
                return isDenied(r) ? fail(res, r) : send(res, r.status, r.body);
            }
            return fail(res, { status: 404, code: 'not_found', message: `no route: ${m} ${u.pathname}` });
        } catch (e) { return fail(res, fromError(e)); }
    }
    /** Idempotency-Key on POST /v1/runs: the same key (from the same caller) within 24 h returns the same run. */
    async function idempotent(res: http.ServerResponse, c: Caller, ik: string, b: any): Promise<void> {
        if (ik.length > 200) return fail(res, { status: 400, code: 'invalid_request', message: 'Idempotency-Key is at most 200 characters' });
        const key = crypto.createHash('sha256').update(`${c.rateKey}\n${ik}`).digest('hex'), hash = crypto.createHash('sha256').update(JSON.stringify([b.intent, b.repo, b.title, b.source])).digest('hex');
        const DOC = 'idempotency';
        for (let i = 0; i < 2; i++) {
            const cur = await store.docGet<{ at: string; hash: string; done?: { id: string; status: string; repo: string; url: string } }>(c.tid, DOC, key);
            if (cur && Date.now() - Date.parse(cur.at) < 86400e3) {
                if (cur.hash !== hash) return fail(res, { status: 422, code: 'idempotency_mismatch', message: 'this Idempotency-Key was used with a different request' });
                if (cur.done) return send(res, 201, cur.done, { 'Idempotent-Replayed': 'true' });
                return fail(res, { status: 409, code: 'idempotency_in_progress', message: 'a request with this Idempotency-Key is still being processed — retry in a moment' });
            }
            if (cur) await store.docDelete(c.tid, DOC, key);
            if (!(await store.docCreate(c.tid, DOC, key, { at: new Date().toISOString(), hash }))) continue;   // someone else claimed it first: read theirs
            let out: { id: string; status: string; repo: string; url: string };
            try { out = await start(c, b); } catch (e) { await store.docDelete(c.tid, DOC, key).catch(() => undefined); throw e; }
            await store.docPut(c.tid, DOC, key, { at: new Date().toISOString(), hash, done: out });
            return send(res, 201, out);
        }
        return fail(res, { status: 409, code: 'idempotency_in_progress', message: 'a request with this Idempotency-Key is still being processed — retry in a moment' });
    }

    // ── MCP ───────────────────────────────────────────────────────────────────────────────────────────
    const ID = { type: 'string', description: 'The run (work item) id, e.g. wi_abc123.' };
    const TOOLS: Array<{ name: string; title: string; description: string; inputSchema: unknown; annotations: Record<string, boolean>; scope: Scope; key: boolean }> = [
        { name: 'start_run', title: 'Start a run', scope: 'runs:write', key: true, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
            description: 'Start a Sliploop pipeline run from a plain-English request. The pipeline triages, writes a PRD, builds and tests the change in an isolated sandbox and opens a pull request — and STOPS at every human gate. Returns the run id and a link.',
            inputSchema: { type: 'object', properties: { intent: { type: 'string', description: 'What to build or fix, in a sentence or two (at least 10 characters).' }, repo: { type: 'string', description: 'owner/name of a connected repository. Optional: defaults to the newest connected repository (see list_repos).' }, title: { type: 'string', description: 'Optional short title.' } }, required: ['intent'] } },
        { name: 'list_runs', title: 'List runs', scope: 'runs:read', key: true, annotations: { readOnlyHint: true, openWorldHint: false },
            description: 'List runs in the workspace, newest first, with their status and any open gate. Filter by status (e.g. "waiting" for runs waiting on a person, "awaiting_gate", "running", "failed", "done") or repository. Page with the returned nextCursor.',
            inputSchema: { type: 'object', properties: { status: { type: 'string', description: 'Comma-separated: queued, running, paused, awaiting_gate, awaiting_input, failed, done, closed, or the groups waiting / progress.' }, repo: { type: 'string', description: 'owner/name' }, limit: { type: 'number', description: '1–50, default 10.' }, cursor: { type: 'string', description: 'nextCursor from a previous call.' } } } },
        { name: 'get_run', title: 'Get a run', scope: 'runs:read', key: true, annotations: { readOnlyHint: true, openWorldHint: false },
            description: 'Get one run: status, stage, the open gate (kind, summary, who may decide it, approvals so far, whether YOU may decide it), questions it is waiting on, and the pull request link.',
            inputSchema: { type: 'object', properties: { id: ID }, required: ['id'] } },
        { name: 'get_events', title: 'Get run events', scope: 'runs:read', key: true, annotations: { readOnlyHint: true, openWorldHint: false },
            description: 'Read a run\'s activity trail (stages, tool calls, test results, gates). Pass after = the last n you saw to get only newer events.',
            inputSchema: { type: 'object', properties: { id: ID, after: { type: 'number', description: 'Only events with n greater than this (default -1 = from the start).' }, limit: { type: 'number', description: '1–200, default 100.' } }, required: ['id'] } },
        { name: 'list_repos', title: 'List repositories', scope: 'runs:read', key: true, annotations: { readOnlyHint: true, openWorldHint: false },
            description: 'List the repositories connected to the workspace (runs start on one of them).', inputSchema: { type: 'object', properties: {} } },
        { name: 'send_message', title: 'Send a message', scope: 'runs:write', key: false, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
            description: 'Send guidance to the run\'s current stage; the stage re-runs with it (at a gate, this is "request changes" and any approvals already given are reset).',
            inputSchema: { type: 'object', properties: { id: ID, text: { type: 'string', description: 'The message.' } }, required: ['id', 'text'] } },
        { name: 'answer_questions', title: 'Answer questions', scope: 'runs:write', key: false, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
            description: 'Answer the clarifying questions a run is waiting on (status awaiting_input; see get_run for the questions). One answer per question, in order.',
            inputSchema: { type: 'object', properties: { id: ID, answers: { type: 'array', items: { type: 'string' }, description: 'The answers, in the order of the questions.' } }, required: ['id', 'answers'] } },
        { name: 'decide_gate', title: 'Approve or reject a gate', scope: 'gates:decide', key: false, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
            description: 'Approve or reject the run\'s open gate AS THE CONNECTED PERSON. The workspace\'s rules apply: who may decide this gate, no approving your own work where that is blocked, and how many approvers are needed. Only call this when the person has explicitly asked to approve or reject.',
            inputSchema: { type: 'object', properties: { id: ID, decision: { type: 'string', enum: ['approve', 'reject'] }, note: { type: 'string', description: 'Why (recorded in the audit log; on reject, guidance for the agent).' } }, required: ['id', 'decision'] } },
        { name: 'merge_pr', title: 'Merge the pull request', scope: 'gates:decide', key: false, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
            description: 'Merge the approved pull request on GitHub (only at the merge-confirmation gate, by someone who could confirm it alone; GitHub\'s own branch rules still apply). Only call this when the person has explicitly asked to merge.',
            inputSchema: { type: 'object', properties: { id: ID }, required: ['id'] } },
        { name: 'cancel_run', title: 'Cancel a run', scope: 'runs:write', key: false, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
            description: 'Stop any running step and close the run (it can be reopened in the console). Allowed for whoever started it, or a workspace owner, admin or approvals manager.',
            inputSchema: { type: 'object', properties: { id: ID, reason: { type: 'string' } }, required: ['id'] } },
    ];
    const toolsFor = (c: Caller) => TOOLS.filter((t) => (c.kind !== 'key' || t.key) && c.scopes.has(t.scope)).map(({ scope: _s, key: _k, ...t }) => t);
    async function mcpCall(req: http.IncomingMessage, msg: any, c: Caller, base: string): Promise<unknown | null> {
        const id = msg?.id;
        const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
        const err = (code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
        if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return err(-32600, 'invalid request');
        if (id === undefined) return null;   // a notification
        if (msg.method === 'initialize') return ok({ protocolVersion: MCP_VERSIONS.includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : MCP_VERSIONS[0], capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'sliploop', title: 'Sliploop', version: '1.1.0' },
            instructions: `Start, follow and steer gated software-delivery runs in the ${(await d.tenant(c.tid))?.name || ''} workspace as ${c.kind === 'key' ? 'a workspace API key (start and read only)' : c.user.email}. Runs stop for a human at every gate. Decide a gate or merge only when the person explicitly asks; the workspace's approval rules apply to those decisions.` });
        if (msg.method === 'ping') return ok({});
        if (msg.method === 'tools/list') return ok({ tools: toolsFor(c) });
        if (msg.method !== 'tools/call') return err(-32601, `method not found: ${msg.method}`);
        const name = String(msg.params?.name || ''), args = msg.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {};
        const tool = TOOLS.find((t) => t.name === name);
        if (!tool) return err(-32602, `unknown tool: ${name}`);
        const out = (o: unknown, isError = false) => ok({ content: [{ type: 'text', text: typeof o === 'string' ? o : JSON.stringify(o, null, 2) }], ...(o && typeof o === 'object' && !Array.isArray(o) && !isError ? { structuredContent: o } : {}), isError });
        const no = need(c, tool.scope, tool.key, base); if (no) return out(`${no.code}: ${no.message}`, true);
        try {
            const wid = str(args.id, 100);
            if (name === 'start_run') return out({ ...(await start(c, { intent: args.intent, repo: args.repo, title: args.title, source: 'mcp' })), note: 'The run stops at each human gate. Follow it with get_run.' });
            if (name === 'list_runs') { const r = await listRuns(c, { status: str(args.status, 200) || undefined, repo: str(args.repo, 200) || undefined, limit: Math.min(50, Number(args.limit) || 10), cursor: str(args.cursor, 500) || undefined }, base); return isDenied(r) ? out(r.message, true) : out(r); }
            if (name === 'get_run') { const v = await runView(c, wid, base); return v ? out(v) : out('No run with that id in this workspace.', true); }
            if (name === 'get_events') {
                if (!/^wi_[A-Za-z0-9_]{1,80}$/.test(wid) || !(await d.runStatus(c.tid, wid, base))) return out('No run with that id in this workspace.', true);
                const after = Number.isFinite(Number(args.after)) ? Math.floor(Number(args.after)) : -1, limit = Math.min(200, Math.max(1, Number(args.limit) || 100));
                const all = await d.workItemEvents(c.tid, wid, after), events = all.events.slice(0, limit);
                return out({ events, last: events.length ? Number(events[events.length - 1].n) : after, more: all.events.length > limit, active: all.active });
            }
            if (name === 'list_repos') return out({ repos: await repos(c) });
            const map: Record<string, Act> = { send_message: 'messages', answer_questions: 'answers', decide_gate: 'gate', merge_pr: 'merge', cancel_run: 'cancel' };
            const r = await act(req, c, wid, map[name], args, base);
            return isDenied(r) ? out(`${r.code}: ${r.message}`, true) : out(r.body);
        } catch (e) { const x = fromError(e); return out(`${x.code}: ${x.message}`, true); }
    }
    async function mcp(req: http.IncomingMessage, res: http.ServerResponse, m: string): Promise<void> {
        const base = d.publicBase(req);
        const challenge = (extra = '') => `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="${SCOPES.join(' ')}"${extra}`;
        if (m !== 'POST') return send(res, 405, { error: { code: 'method_not_allowed', message: 'POST JSON-RPC to this endpoint' } }, { Allow: 'POST' });
        const c = await caller(req, res, 'mcp');
        if (isDenied(c)) return send(res, c.status, { error: { code: c.code, message: c.message } }, c.status === 401 ? { 'WWW-Authenticate': challenge(c.code === 'invalid_token' ? ', error="invalid_token"' : '') } : {});
        // Browsers on other sites must not drive it (MCP: servers MUST validate Origin).
        const origin = String(req.headers.origin || '');
        if (origin && origin !== base) return send(res, 403, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'cross-origin requests are not accepted' } });
        const pv = String(req.headers['mcp-protocol-version'] || '');
        if (pv && !MCP_VERSIONS.includes(pv)) return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: `unsupported MCP-Protocol-Version ${pv.slice(0, 40)}` } });
        const wait = rate(c); if (wait) return send(res, 429, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'too many requests — slow down' } }, { 'Retry-After': String(wait) });
        let msg: any;
        try {
            const chunks: Buffer[] = []; let n = 0;
            for await (const ch of req) { n += (ch as Buffer).length; if (n > 256 * 1024) throw new Error('too large'); chunks.push(ch as Buffer); }
            msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch { return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
        if (msg && msg.jsonrpc === '2.0' && msg.method === undefined && ('result' in msg || 'error' in msg)) { res.writeHead(202); res.end(); return; }
        const out = await mcpCall(req, msg, c, base);
        if (out === null) { res.writeHead(202); res.end(); return; }
        return send(res, 200, out);
    }

    // ── Settings → Your account: personal access tokens and connected apps (people only, console errors) ──
    async function account(req: http.IncomingMessage, res: http.ServerResponse, u: URL, seg: string[], m: string): Promise<void> {
        const e = (code: number, error: string) => send(res, code, { error });
        // Only the person, signed in: a token cannot mint, list or revoke tokens.
        if (/^Bearer\s+(pat|oat|ort|ak)\./i.test(String(req.headers.authorization || ''))) return e(403, 'sign in to Sliploop to manage tokens and connected apps');
        const a = await d.authenticate(req, res);
        if (a === 'csrf') return e(403, 'missing request header');
        if (!a) return e(401, 'not authenticated');
        if (a.user.id.startsWith('key:')) return e(403, 'sign in to Sliploop to manage tokens and connected apps');
        const tid = a.claims.tid, user = a.user, admin = a.claims.role === 'owner' || a.claims.role === 'admin';
        const all = u.searchParams.get('all') === '1' && admin;
        try {
            if (seg[2] === 'tokens') {
                if (m === 'GET' && !seg[3]) {
                    const pats = (await listPats(store, tid)).filter((p) => all || p.userId === user.id).sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1));
                    return send(res, 200, { tokens: pats.map(patView), scopes: SCOPES, admin });
                }
                if (m === 'POST' && !seg[3]) {
                    const b = await readJson(req);
                    const name = str(b.name, 60); if (name.length < 2) return e(400, 'give the token a name (where it will be used)');
                    const scopes = cleanScopes(b.scopes); if (!scopes.length) return e(400, `choose at least one scope: ${SCOPES.join(', ')}`);
                    const days = b.expiresInDays == null || b.expiresInDays === '' || b.expiresInDays === 0 ? null : Math.floor(Number(b.expiresInDays));
                    if (days !== null && !(days >= 1 && days <= 366)) return e(400, 'expiry must be between 1 and 366 days, or none');
                    if ((await listPats(store, tid)).filter((p) => p.userId === user.id).length >= 50) return e(400, 'you have 50 tokens — revoke one first');
                    const r = await createPat(store, tid, user, { name, scopes, expiresInDays: days });
                    await d.audit(tid, user, 'pat.created', r.pat.id, { name, scopes: scopes.join(' '), ...(days ? { days } : {}) });
                    return send(res, 201, { token: r.token, pat: r.pat });   // shown ONCE
                }
                if (m === 'DELETE' && seg[3]) {
                    const cur = (await listPats(store, tid)).find((p) => p.id === seg[3]);
                    if (!cur || (cur.userId !== user.id && !admin)) return e(404, 'token not found');
                    await revokePat(store, tid, cur.id, user.email);
                    await d.audit(tid, user, 'pat.revoked', cur.id, { name: cur.name, ...(cur.userId !== user.id ? { owner: cur.email } : {}) });
                    return send(res, 200, { ok: true });
                }
            }
            if (seg[2] === 'apps') {
                if (m === 'GET' && !seg[3]) {
                    const gs = (await listGrants(store, tid)).filter((g) => all || g.userId === user.id).sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1));
                    return send(res, 200, { apps: gs.map(grantView), admin });
                }
                if (m === 'DELETE' && seg[3]) {
                    const cur = (await listGrants(store, tid)).find((g) => g.id === seg[3]);
                    if (!cur || (cur.userId !== user.id && !admin)) return e(404, 'connected app not found');
                    await revokeGrant(store, tid, cur.id, `disconnected by ${user.email}`);
                    await d.audit(tid, user, 'oauth.revoked', cur.id, { name: cur.clientName, ...(cur.userId !== user.id ? { owner: cur.email } : {}) });
                    return send(res, 200, { ok: true });
                }
            }
            return e(404, 'not found');
        } catch (x) { if (x instanceof UserError) return e(400, x.message); throw x; }
    }

    /** The router hook: answers the paths this module owns and returns true; anything else is left to app.ts. */
    async function handle(req: http.IncomingMessage, res: http.ServerResponse, u: URL, p: string, seg: string[], m: string): Promise<boolean> {
        if ((req as any)[PRE_AUTH]) return false;   // a console route being run as a person: not ours
        if (p === '/mcp') { await mcp(req, res, m); return true; }
        if (p === '/v1/openapi.json') {
            if (m === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET' }); res.end(); return true; }
            if (m !== 'GET') { send(res, 405, { error: { code: 'method_not_allowed', message: 'GET this document' } }, { Allow: 'GET' }); return true; }
            send(res, 200, openApiDocument(d.publicBase(req)), { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' }); return true;
        }
        if (seg[0] === 'v1' && seg[1] === 'me' && (seg[2] === 'tokens' || seg[2] === 'apps')) { await account(req, res, u, seg, m); return true; }
        if (seg[0] === 'v1' && (seg[1] === 'runs' || seg[1] === 'repos' || (seg[1] === 'me' && !seg[2] && m === 'GET'))) {
            if (m === 'OPTIONS') return false;
            await rest(req, res, u, seg, m); return true;
        }
        return oauth.handle(req, res, u, p, m);
    }
    return { handle, revokeAllFor: (tid: string, uid: string, why: string) => revokeAllFor(store, tid, uid, why) };
}
