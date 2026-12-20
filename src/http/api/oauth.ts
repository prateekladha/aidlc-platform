// OAuth 2.1 authorization server for MCP connectors (Claude.ai, Claude Desktop, ChatGPT, any MCP client), following
// the MCP Authorization specification:
//
//   discovery     RFC 9728 protected-resource metadata (/.well-known/oauth-protected-resource[/mcp]),
//                 RFC 8414 authorization-server metadata (/.well-known/oauth-authorization-server)
//   clients       RFC 7591 dynamic registration (POST /oauth/register) and Client ID Metadata Documents (an https URL as
//                 client_id). Public clients only: no client secrets; PKCE (S256) is required on every authorization.
//   redirects     https, or http on localhost / 127.0.0.1 / [::1] (native apps). Matched exactly.
//   consent       a server-rendered page that needs a signed-in Sliploop session, names the client and the scopes, lets the
//                 person pick the workspace, and is protected by a per-request CSRF token bound to that person.
//   codes         single use, 60 s, bound to client_id + redirect_uri + code_verifier + resource. A code used twice revokes
//                 what it issued.
//   tokens        1 h access tokens bound to this server's /mcp resource (RFC 8707); rotating refresh tokens, revoked on
//                 reuse; RFC 7009 revocation. The authorization response carries `iss` (RFC 9207).

import http from 'node:http';
import crypto from 'node:crypto';
import { promises as dns } from 'node:dns';
import https from 'node:https';
import { isPrivateAddress, pinnedLookup } from '../../net/public-url';
import type { DataStore } from '../../db/store';
import { docMutate } from '../../db/store';
import type { User } from '../../types';
import { SCOPES, SCOPE_TEXT, cleanScopes, createGrant, refreshGrant, revokeByToken, revokeGrant, sha256, type Scope } from './tokens';

const PLATFORM = '_platform';
const CLIENTS_DOC = 'oauth_clients', REQUESTS_DOC = 'oauth_requests', CODES_DOC = 'oauth_codes';
const REQUEST_TTL_MS = 10 * 60_000, CODE_TTL_MS = 60_000;

export interface OAuthClient { client_id: string; client_name: string; redirect_uris: string[]; client_uri?: string; grant_types: string[]; created_at: string; metadataDocument?: boolean }
interface PendingRequest { clientId: string; clientName: string; redirectUri: string; state: string | null; challenge: string; scopes: Scope[]; resource: string; createdAt: string; expiresAt: number; email?: string; csrf?: string }
interface CodeRecord { clientId: string; clientName: string; clientUri?: string; redirectUri: string; challenge: string; scopes: Scope[]; resource: string; tid: string; userId: string; email: string; exp: number; used?: boolean; grantId?: string }

export interface OAuthDeps {
    store: DataStore;
    publicBase(req: http.IncomingMessage): string;
    limited(req: http.IncomingMessage, bucket: string, max: number, windowMs: number): boolean;
    loadUser(tid: string, uid: string): Promise<User | null>;
    /** The person signed in with the browser's session COOKIE (never a bearer token), or null. */
    cookieUser(req: http.IncomingMessage): Promise<User | null>;
    audit(tid: string, actor: User, action: string, target: string, detail?: Record<string, unknown>): Promise<void>;
    tenantName(tid: string): Promise<string>;
}

/** The resource a token for this deployment's MCP endpoint is bound to. */
export const mcpResource = (base: string): string => `${base}/mcp`;
/** RFC 8707 / MCP: compare resource URIs with lowercase scheme + host, no trailing slash, no fragment. */
export function canonResource(u: string): string | null {
    try { const x = new URL(u); if (x.hash || x.username || x.password) return null; return `${x.protocol.toLowerCase()}//${x.host.toLowerCase()}${x.pathname.replace(/\/+$/, '')}${x.search}`; } catch { return null; }
}
/** A redirect URI a public client may use: https anywhere, or http on the loopback interface. Never a fragment or credentials. */
export function redirectOk(u: unknown): boolean {
    if (typeof u !== 'string' || u.length > 500) return false;
    let x: URL; try { x = new URL(u); } catch { return false; }
    if (x.hash || x.username || x.password || /\s/.test(u)) return false;
    if (x.protocol === 'https:') return !!x.hostname;
    return x.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname);
}
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version', 'Access-Control-Max-Age': '600' };
const esc = (t: string): string => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const safeEq = (a: string, b: string): boolean => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y); };

export function createOAuth(d: OAuthDeps) {
    const { store } = d;
    function json(res: http.ServerResponse, code: number, body: unknown, headers: Record<string, string> = {}) {
        const s = JSON.stringify(body);
        res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Pragma: 'no-cache', ...CORS, ...headers, 'Content-Length': String(Buffer.byteLength(s)) });
        res.end(s);
    }
    const oauthErr = (res: http.ServerResponse, code: number, error: string, desc: string) => json(res, code, { error, error_description: desc });
    async function body(req: http.IncomingMessage, limit = 64 * 1024): Promise<Record<string, any>> {
        const chunks: Buffer[] = []; let n = 0;
        for await (const c of req) { n += (c as Buffer).length; if (n > limit) throw new Error('too large'); chunks.push(c as Buffer); }
        const raw = Buffer.concat(chunks).toString('utf8');
        if (/application\/json/i.test(String(req.headers['content-type'] || ''))) { try { const j = JSON.parse(raw || '{}'); return j && typeof j === 'object' ? j : {}; } catch { return {}; } }
        const out: Record<string, any> = {};
        for (const [k, v] of new URLSearchParams(raw)) { if (k in out) out[k] = ([] as string[]).concat(out[k], v); else out[k] = v; }
        return out;
    }
    const one = (v: unknown): string => (Array.isArray(v) ? String(v[0] ?? '') : typeof v === 'string' ? v : '').trim();

    // ── metadata ──────────────────────────────────────────────────────────────────────────────────────
    function resourceMetadata(base: string) {
        return { resource: mcpResource(base), authorization_servers: [base], scopes_supported: [...SCOPES], bearer_methods_supported: ['header'],
            resource_name: 'Sliploop', resource_documentation: `${base}/docs#mcp` };
    }
    function serverMetadata(base: string) {
        return {
            issuer: base, authorization_endpoint: `${base}/oauth/authorize`, token_endpoint: `${base}/oauth/token`,
            registration_endpoint: `${base}/oauth/register`, revocation_endpoint: `${base}/oauth/revoke`,
            scopes_supported: [...SCOPES], response_types_supported: ['code'], response_modes_supported: ['query'],
            grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'],
            client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
            service_documentation: `${base}/docs#mcp`,
        };
    }

    // ── clients ───────────────────────────────────────────────────────────────────────────────────────
    const cimdCache = new Map<string, { at: number; client: OAuthClient | null }>();
    const privateIp = (ip: string) => isPrivateAddress(ip);   // the one shared guard (src/net/public-url.ts)
    /** A Client ID Metadata Document: the client_id IS an https URL whose JSON describes the client. Fetched with care —
     *  public addresses only, no redirects, 5 s, 64 KB — and cached for ten minutes. */
    async function metadataClient(url: string): Promise<OAuthClient | null> {
        const hit = cimdCache.get(url);
        if (hit && Date.now() - hit.at < 10 * 60_000) return hit.client;
        let client: OAuthClient | null = null;
        try {
            const u = new URL(url);
            if (u.protocol !== 'https:' || u.hash || u.username || u.password || u.pathname === '/' || !u.pathname) throw new Error('bad url');
            const allow = (process.env.AIDLC_OAUTH_CIMD_ALLOW_HOSTS || '').split(',').map((x) => x.trim()).filter(Boolean);
            let text = '';
            if (allow.includes(u.host)) {   // tests / self-hosted: a named local host
                const r = await fetch(u, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000) });
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                text = await r.text(); if (text.length > 64 * 1024) throw new Error('too large');
            } else {
                if (u.port && u.port !== '443') throw new Error('only the standard https port');
                const addrs = await dns.lookup(u.hostname, { all: true });
                if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw new Error('private address');
                const pin = addrs[0];
                text = await new Promise<string>((ok, no) => {
                    const rq = https.get({ host: u.hostname, servername: u.hostname, path: `${u.pathname}${u.search}`, headers: { Accept: 'application/json' }, timeout: 5000,
                        lookup: pinnedLookup(pin.address, pin.family) }, (r) => {
                        if ((r.statusCode || 0) !== 200) { r.resume(); return no(new Error(`HTTP ${r.statusCode}`)); }
                        let t = ''; r.setEncoding('utf8');
                        r.on('data', (c: string) => { t += c; if (t.length > 64 * 1024) { rq.destroy(); no(new Error('too large')); } });
                        r.on('end', () => ok(t)); r.on('error', no);
                    });
                    rq.on('timeout', () => { rq.destroy(); no(new Error('timed out')); }); rq.on('error', no);
                });
            }
            const doc = JSON.parse(text);
            const uris = Array.isArray(doc?.redirect_uris) ? doc.redirect_uris : [];
            const auth = doc?.token_endpoint_auth_method;
            if (doc?.client_id !== url || typeof doc.client_name !== 'string' || !doc.client_name.trim() || !uris.length || !uris.every(redirectOk) || (auth !== undefined && auth !== 'none')) throw new Error('invalid document');
            client = { client_id: url, client_name: doc.client_name.trim().slice(0, 100), redirect_uris: uris.slice(0, 20), client_uri: typeof doc.client_uri === 'string' && /^https:\/\//.test(doc.client_uri) ? doc.client_uri.slice(0, 300) : undefined,
                grant_types: ['authorization_code', 'refresh_token'], created_at: new Date().toISOString(), metadataDocument: true };
        } catch { client = null; }
        cimdCache.set(url, { at: Date.now(), client });
        while (cimdCache.size > 500) cimdCache.delete(cimdCache.keys().next().value as string);   // oldest first: never unbounded
        return client;
    }
    async function getClient(id: string): Promise<OAuthClient | null> {
        if (!id || id.length > 500) return null;
        if (/^https:\/\//i.test(id)) return metadataClient(id);
        if (!/^cl_[a-f0-9]{16,64}$/.test(id)) return null;
        return store.docGet<OAuthClient>(PLATFORM, CLIENTS_DOC, id).catch(() => null);
    }
    async function register(req: http.IncomingMessage, res: http.ServerResponse) {
        if (d.limited(req, 'oauth-register', 30, 10 * 60_000)) return json(res, 429, { error: 'too_many_requests', error_description: 'too many registrations from here — try again in a few minutes' }, { 'Retry-After': '600' });
        let b: Record<string, any>; try { b = await body(req); } catch { return oauthErr(res, 400, 'invalid_client_metadata', 'the request body is too large'); }
        const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
        if (!uris.length || uris.length > 10) return oauthErr(res, 400, 'invalid_redirect_uri', 'register between 1 and 10 redirect_uris');
        if (!uris.every(redirectOk)) return oauthErr(res, 400, 'invalid_redirect_uri', 'each redirect URI must be https, or http on localhost / 127.0.0.1 / [::1], without a fragment');
        const grants = Array.isArray(b.grant_types) ? b.grant_types.map(String) : ['authorization_code', 'refresh_token'];
        if (!grants.includes('authorization_code') || grants.some((g: string) => !['authorization_code', 'refresh_token'].includes(g))) return oauthErr(res, 400, 'invalid_client_metadata', 'grant_types may be authorization_code and refresh_token');
        if (Array.isArray(b.response_types) && b.response_types.some((x: unknown) => x !== 'code')) return oauthErr(res, 400, 'invalid_client_metadata', 'response_types must be ["code"]');
        const name = (typeof b.client_name === 'string' ? b.client_name : '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100) || 'An MCP client';
        const client: OAuthClient = { client_id: `cl_${crypto.randomBytes(16).toString('hex')}`, client_name: name, redirect_uris: uris, grant_types: grants,
            client_uri: typeof b.client_uri === 'string' && /^https:\/\//.test(b.client_uri) ? b.client_uri.slice(0, 300) : undefined, created_at: new Date().toISOString() };
        await store.docPut(PLATFORM, CLIENTS_DOC, client.client_id, client);
        // Public clients only: whatever authentication method was asked for, this client has no secret.
        return json(res, 201, { client_id: client.client_id, client_id_issued_at: Math.floor(Date.parse(client.created_at) / 1000), client_name: client.client_name,
            redirect_uris: client.redirect_uris, grant_types: client.grant_types, response_types: ['code'], token_endpoint_auth_method: 'none', ...(client.client_uri ? { client_uri: client.client_uri } : {}) });
    }

    // ── authorization ─────────────────────────────────────────────────────────────────────────────────
    function back(redirectUri: string, params: Record<string, string | null | undefined>): string {
        const u = new URL(redirectUri);
        for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, v);
        return u.toString();
    }
    function page(res: http.ServerResponse, code: number, title: string, inner: string, o: { formTo?: string; script?: string } = {}) {
        const nonce = crypto.randomBytes(16).toString('base64');
        const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · Sliploop</title>
<style>:root{color-scheme:dark}body{margin:0;background:#0b0f14;color:#eef2f7;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;display:grid;place-items:center;min-height:100vh;padding:16px;box-sizing:border-box}
.card{max-width:480px;width:100%;background:#121821;border:1px solid #233044;border-radius:14px;padding:24px}h1{font-size:19px;margin:0 0 6px}.mut{color:#9aa7b8;font-size:13.5px}
.scope{display:flex;gap:10px;align-items:flex-start;padding:9px 0;border-top:1px dashed #233044}.scope:first-of-type{border-top:0}.scope b{font-family:ui-monospace,monospace;font-size:12.5px}
.btns{display:flex;gap:10px;margin-top:18px}button{all:unset;cursor:pointer;padding:9px 16px;border-radius:9px;font-weight:600;font-size:14px;border:1px solid #2d3a4d}button.pri{background:#7CF29B;color:#06321d;border-color:#7CF29B}
select{width:100%;background:#0b0f14;color:#eef2f7;border:1px solid #2d3a4d;border-radius:8px;padding:8px;margin-top:6px;font-size:14px}.warn{background:#2a2110;border:1px solid #5a4316;border-radius:9px;padding:9px 11px;font-size:13px;margin:12px 0}
code{font-family:ui-monospace,monospace;font-size:12.5px;overflow-wrap:anywhere}</style></head><body><main class="card">${inner}</main>${o.script ? `<script nonce="${nonce}">${o.script}</script>` : ''}</body></html>`;
        res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
            'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'self'${o.formTo ? ` ${o.formTo}` : ''}; frame-ancestors 'none'; base-uri 'none'` });
        res.end(html);
    }
    const errorPage = (res: http.ServerResponse, msg: string) => page(res, 400, 'Cannot connect', `<h1>This app cannot connect</h1><p class="mut">${esc(msg)}</p><p class="mut">Nothing was shared. Close this tab and check the app's Sliploop connector settings.</p>`);

    async function authorize(req: http.IncomingMessage, res: http.ServerResponse, q: URLSearchParams) {
        if (d.limited(req, 'oauth-authorize', 60, 10 * 60_000)) return errorPage(res, 'Too many connection attempts from here — try again in a few minutes.');
        const base = d.publicBase(req), clientId = q.get('client_id') || '';
        const client = await getClient(clientId);
        if (!client) return errorPage(res, 'The app is not registered with this Sliploop (unknown client_id), or its client metadata document could not be read.');
        let redirectUri = q.get('redirect_uri') || '';
        if (!redirectUri && client.redirect_uris.length === 1) redirectUri = client.redirect_uris[0];
        if (!redirectUri || !client.redirect_uris.includes(redirectUri) || !redirectOk(redirectUri)) return errorPage(res, 'The redirect address the app asked for is not one it registered.');
        // Before the person has seen a consent screen, errors are shown here, never redirected: anyone can register a
        // client with any https redirect, so redirecting errors would make this an open redirect (RFC 9700 §4.11.1).
        const fail = (error: string, desc: string) => errorPage(res, `${desc} (${error}).`);
        const state = q.get('state');
        if (q.get('response_type') !== 'code') return fail('unsupported_response_type', 'response_type must be code');
        const challenge = q.get('code_challenge') || '';
        if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return fail('invalid_request', 'PKCE is required: send code_challenge with code_challenge_method=S256');
        const asked = (q.get('scope') || '').split(/\s+/).filter(Boolean);
        const scopes = asked.length ? cleanScopes(asked) : [...SCOPES];
        if (!scopes.length) return fail('invalid_scope', `ask for one or more of: ${SCOPES.join(' ')}`);
        const resource = q.get('resource') || mcpResource(base);
        if (canonResource(resource) !== canonResource(mcpResource(base))) return fail('invalid_target', `tokens from this server are for ${mcpResource(base)}`);
        const id = crypto.randomBytes(18).toString('base64url');
        const rec: PendingRequest = { clientId: client.client_id, clientName: client.client_name, redirectUri, state, challenge, scopes: scopes.includes('runs:read') ? scopes : ['runs:read', ...scopes], resource: mcpResource(base), createdAt: new Date().toISOString(), expiresAt: Date.now() + REQUEST_TTL_MS };
        await store.docPut(PLATFORM, REQUESTS_DOC, id, rec);
        if (Math.random() < 0.05) void sweep();
        // The consent screen lives under /app, so signing in first (password or SSO) comes straight back to it.
        res.writeHead(302, { Location: `/app/oauth/${id}`, 'Cache-Control': 'no-store' }); res.end();
    }
    async function sweep() {
        for (const kind of [REQUESTS_DOC, CODES_DOC]) for (const r of await store.docList<{ expiresAt?: number; exp?: number }>(PLATFORM, kind, { limit: 500 }).catch(() => [])) {
            const t = Number(r.data?.expiresAt ?? r.data?.exp) || 0; if (t && t < Date.now() - 3600e3) await store.docDelete(PLATFORM, kind, r.key).catch(() => undefined);
        }
    }

    async function consentPage(req: http.IncomingMessage, res: http.ServerResponse, id: string) {
        const rec = /^[A-Za-z0-9_-]{20,40}$/.test(id) ? await store.docGet<PendingRequest>(PLATFORM, REQUESTS_DOC, id) : null;
        if (!rec || rec.expiresAt < Date.now()) return errorPage(res, 'This connection request has expired. Start connecting again from the app.');
        const me = await d.cookieUser(req);
        if (!me) { res.writeHead(302, { Location: `/signin?next=${encodeURIComponent(`/app/oauth/${id}`)}`, 'Cache-Control': 'no-store' }); res.end(); return; }
        // A CSRF token for this request, bound to the person looking at it (the form must come back from them).
        let csrf = rec.csrf || '';
        if (!csrf || rec.email !== me.email) {
            csrf = crypto.randomBytes(24).toString('base64url');
            await docMutate<PendingRequest>(store, PLATFORM, REQUESTS_DOC, id, (cur) => (cur ? { ...cur, email: me.email, csrf } : undefined));
        }
        const rows = (await store.listUsersByEmail(me.email)).filter((x) => !x.disabled);
        const spaces: Array<{ id: string; name: string; role: string }> = [];
        for (const r of rows) spaces.push({ id: r.tenantId, name: await d.tenantName(r.tenantId), role: r.role });
        spaces.sort((a, b) => (a.id === me.tenantId ? -1 : b.id === me.tenantId ? 1 : a.name.localeCompare(b.name)));
        const host = new URL(rec.redirectUri).host;
        const ws = spaces.length > 1
            ? `<label class="mut" for="ws">Workspace</label><select id="ws" name="workspace">${spaces.map((s) => `<option value="${esc(s.id)}">${esc(s.name)} — ${esc(s.role)}</option>`).join('')}</select>`
            : `<input type="hidden" name="workspace" value="${esc(spaces[0]?.id || '')}"><p class="mut">Workspace: <b>${esc(spaces[0]?.name || '')}</b> (${esc(spaces[0]?.role || '')})</p>`;
        const scopes = rec.scopes.map((s) => `<label class="scope"><input type="checkbox" name="scope" value="${esc(s)}" checked${s === 'runs:read' ? ' disabled' : ''}><span><b>${esc(s)}</b><br><span class="mut">${esc(SCOPE_TEXT[s])}</span></span></label>`).join('');
        page(res, 200, 'Connect an app', `<h1>Connect <span id="cn">${esc(rec.clientName)}</span> to Sliploop?</h1>
<p class="mut">Signed in as <b>${esc(me.email)}</b>. The app will act as you, with your role — every gate rule, the self-approval block and approver counts still apply.</p>
${(() => { const trusted = (process.env.AIDLC_OAUTH_TRUSTED_CLIENT_HOSTS ?? 'claude.ai,chatgpt.com,openai.com').split(',').map((x) => x.trim()).filter(Boolean);
    let idHost = ''; try { idHost = rec.clientId.startsWith('https://') ? new URL(rec.clientId).host : ''; } catch { /* not a URL */ }
    const known = !!idHost && trusted.some((t) => idHost === t || idHost.endsWith(`.${t}`)) && (host === idHost || trusted.some((t) => host === t || host.endsWith(`.${t}`)));
    return (idHost ? `<p class="mut">App identity: <code>${esc(idHost)}</code></p>` : '') + (known ? '' : `<div class="warn">Sliploop has not verified this app${idHost && host !== idHost ? ` — and it sends you back to a different site (<code>${esc(host)}</code>) than it says it comes from` : ''}. Connect it only if you started this from an app you trust.</div>`); })()}
<p class="mut">After you approve, you are sent back to <code>${esc(host)}</code>.</p>
<form method="post" action="/oauth/consent" id="f">
<input type="hidden" name="request" value="${esc(id)}"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="scope" value="runs:read">
${ws}
<div style="margin-top:14px">${scopes}</div>
<p class="mut" style="margin-top:12px">You can disconnect it any time in Settings → Your account → Connected apps.</p>
<div class="btns"><button type="submit" name="decision" value="approve" class="pri">Approve</button><button type="submit" name="decision" value="deny">Deny</button></div>
</form>`, { formTo: new URL(rec.redirectUri).origin,
            script: `(function(){var f=document.getElementById('f');if(!f)return;f.addEventListener('submit',function(){setTimeout(function(){var b=f.querySelectorAll('button');for(var i=0;i<b.length;i++){b[i].disabled=true;b[i].style.opacity='.6';}},0);});})();` });
    }

    async function consent(req: http.IncomingMessage, res: http.ServerResponse) {
        const base = d.publicBase(req);
        // A form post from another site carries an Origin of that site (and no Lax session cookie): refused.
        const origin = String(req.headers.origin || '');
        if (origin && origin !== 'null' && origin !== base) return errorPage(res, 'This request did not come from the Sliploop consent page.');
        let b: Record<string, any>; try { b = await body(req, 16 * 1024); } catch { return errorPage(res, 'The request was too large.'); }
        const id = one(b.request);
        const rec = /^[A-Za-z0-9_-]{20,40}$/.test(id) ? await store.docGet<PendingRequest>(PLATFORM, REQUESTS_DOC, id) : null;
        if (!rec || rec.expiresAt < Date.now()) return errorPage(res, 'This connection request has expired. Start connecting again from the app.');
        const me = await d.cookieUser(req);
        if (!me || !rec.csrf || rec.email !== me.email || !safeEq(one(b.csrf), rec.csrf)) return errorPage(res, 'This approval could not be verified. Open the connection link again from the app.');
        await store.docDelete(PLATFORM, REQUESTS_DOC, id);   // one decision per request
        const go = (params: Record<string, string | null>) => { res.writeHead(303, { Location: back(rec.redirectUri, { ...params, state: rec.state, iss: base }), 'Cache-Control': 'no-store' }); res.end(); };
        if (one(b.decision) !== 'approve') return go({ error: 'access_denied', error_description: 'the person declined to connect this app' });
        const member = (await store.listUsersByEmail(me.email)).find((x) => x.tenantId === one(b.workspace) && !x.disabled);
        if (!member) return errorPage(res, 'You are not a member of that workspace.');
        const ticked = cleanScopes(([] as string[]).concat(b.scope || []));
        const scopes = rec.scopes.filter((s) => s === 'runs:read' || ticked.includes(s));
        const code = crypto.randomBytes(32).toString('base64url');
        const c: CodeRecord = { clientId: rec.clientId, clientName: rec.clientName, redirectUri: rec.redirectUri, challenge: rec.challenge, scopes, resource: rec.resource, tid: member.tenantId, userId: member.id, email: member.email, exp: Date.now() + CODE_TTL_MS };
        const client = await getClient(rec.clientId); if (client?.client_uri) c.clientUri = client.client_uri;
        await store.docPut(PLATFORM, CODES_DOC, sha256(code), c);
        return go({ code });
    }

    // ── tokens ────────────────────────────────────────────────────────────────────────────────────────
    async function token(req: http.IncomingMessage, res: http.ServerResponse) {
        let b: Record<string, any>; try { b = await body(req); } catch { return oauthErr(res, 400, 'invalid_request', 'the request body is too large'); }
        // Public clients send client_id in the body; accept it from HTTP Basic too (a secret, if any, is ignored: there is none).
        let clientId = one(b.client_id);
        const basic = /^Basic\s+(.+)$/i.exec(String(req.headers.authorization || ''))?.[1];
        if (!clientId && basic) { try { clientId = decodeURIComponent(Buffer.from(basic, 'base64').toString('utf8').split(':')[0]); } catch { /* ignore */ } }
        const grantType = one(b.grant_type);
        if (grantType === 'authorization_code') {
            const code = one(b.code); if (!code) return oauthErr(res, 400, 'invalid_request', 'code is required');
            const key = sha256(code);
            // Check everything a thief cannot know (client, redirect, PKCE verifier) BEFORE spending the code: a stolen
            // code alone must not be able to burn the legitimate client's exchange.
            const peek = await store.docGet<CodeRecord>(PLATFORM, CODES_DOC, key);
            if (!peek) return oauthErr(res, 400, 'invalid_grant', 'the authorization code is not valid');
            if (!clientId || clientId !== peek.clientId) return oauthErr(res, 400, 'invalid_grant', 'the authorization code was issued to another client');
            if (one(b.redirect_uri) !== peek.redirectUri) return oauthErr(res, 400, 'invalid_grant', 'redirect_uri does not match the authorization request');
            const verifier = one(b.code_verifier);
            if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) || !safeEq(crypto.createHash('sha256').update(verifier).digest('base64url'), peek.challenge)) return oauthErr(res, 400, 'invalid_grant', 'code_verifier does not match the code_challenge');
            let prior = null as CodeRecord | null;
            await docMutate<CodeRecord>(store, PLATFORM, CODES_DOC, key, (cur) => { prior = cur; if (!cur || cur.used) return undefined; return { ...cur, used: true }; });
            if (!prior) return oauthErr(res, 400, 'invalid_grant', 'the authorization code is not valid');
            const rec: CodeRecord = prior;
            if (rec.used) {   // a code exchanged twice by its own client: whatever it issued is revoked (it may have been intercepted)
                if (rec.grantId) await revokeGrant(store, rec.tid, rec.grantId, 'its authorization code was used twice');
                return oauthErr(res, 400, 'invalid_grant', 'the authorization code was already used');
            }
            if (rec.exp < Date.now()) return oauthErr(res, 400, 'invalid_grant', 'the authorization code has expired');
            if (b.resource && canonResource(one(b.resource)) !== canonResource(rec.resource)) return oauthErr(res, 400, 'invalid_target', `tokens from this server are for ${rec.resource}`);
            const user = await d.loadUser(rec.tid, rec.userId);
            if (!user || user.disabled) return oauthErr(res, 400, 'invalid_grant', 'the person who approved this is no longer a member of the workspace');
            const { grant, tokens } = await createGrant(store, rec.tid, { clientId: rec.clientId, clientName: rec.clientName, clientUri: rec.clientUri, userId: user.id, email: user.email, scopes: rec.scopes, resource: rec.resource });
            await docMutate<CodeRecord>(store, PLATFORM, CODES_DOC, key, (cur) => (cur ? { ...cur, grantId: grant.id } : undefined)).catch(() => undefined);
            await d.audit(rec.tid, user, 'oauth.authorized', grant.id, { name: rec.clientName, scopes: rec.scopes.join(' ') }).catch(() => undefined);
            return json(res, 200, tokens);
        }
        if (grantType === 'refresh_token') {
            if (!clientId) return oauthErr(res, 400, 'invalid_request', 'client_id is required');
            const r = await refreshGrant(store, one(b.refresh_token), clientId);
            if (!r.ok) return oauthErr(res, 400, 'invalid_grant', r.why);
            const user = await d.loadUser(r.tokens.access_token.split('.')[1], r.grant.userId);
            if (!user || user.disabled) { await revokeGrant(store, r.tokens.access_token.split('.')[1], r.grant.id, 'its person left the workspace'); return oauthErr(res, 400, 'invalid_grant', 'the person who approved this is no longer a member of the workspace'); }
            return json(res, 200, r.tokens);
        }
        return oauthErr(res, 400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
    }
    async function revoke(req: http.IncomingMessage, res: http.ServerResponse) {
        let b: Record<string, any>; try { b = await body(req); } catch { return oauthErr(res, 400, 'invalid_request', 'the request body is too large'); }
        const t = one(b.token);
        if (t) await revokeByToken(store, t).catch(() => false);
        return json(res, 200, {});   // RFC 7009: the same answer whether or not the token was valid
    }

    /** Handles the OAuth / discovery paths. Returns true when it answered. */
    async function handle(req: http.IncomingMessage, res: http.ServerResponse, u: URL, p: string, m: string): Promise<boolean> {
        const discovery = p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp' || p === '/.well-known/oauth-authorization-server';
        const cors = discovery || p === '/oauth/register' || p === '/oauth/token' || p === '/oauth/revoke';
        if (m === 'OPTIONS' && cors) { res.writeHead(204, CORS); res.end(); return true; }
        if (discovery) {
            if (m !== 'GET' && m !== 'HEAD') { json(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' }); return true; }
            const base = d.publicBase(req);
            json(res, 200, p === '/.well-known/oauth-authorization-server' ? serverMetadata(base) : resourceMetadata(base), { 'Cache-Control': 'public, max-age=300' });
            return true;
        }
        if (p === '/oauth/register' && m === 'POST') { await register(req, res); return true; }
        if (p === '/oauth/token' && m === 'POST') { await token(req, res); return true; }
        if (p === '/oauth/revoke' && m === 'POST') { await revoke(req, res); return true; }
        if (p === '/oauth/authorize' && m === 'GET') { await authorize(req, res, u.searchParams); return true; }
        if (p === '/oauth/consent' && m === 'POST') { await consent(req, res); return true; }
        if (m === 'GET' && p.startsWith('/app/oauth/')) { await consentPage(req, res, p.slice('/app/oauth/'.length)); return true; }
        if (cors || p.startsWith('/oauth/')) { json(res, 405, { error: 'method_not_allowed' }); return true; }
        return false;
    }
    return { handle, resourceMetadata, serverMetadata };
}
