// Tokens that act AS A PERSON: personal access tokens (`pat.<workspace>.<id>.<secret>`) and OAuth grants
// (access `oat.<workspace>.<grant>.<secret>`, refresh `ort.<workspace>.<grant>.<secret>`).
//
// Only a SHA-256 of each secret is stored. Every use re-reads the token's record and the person it belongs to, so a
// revoked token, an expired one, or one whose person was removed from the workspace stops working at once. Scopes
// narrow what a token may do; they never widen what the person may do (the person's live role and every gate rule
// still apply on top).

import crypto from 'node:crypto';
import type { DataStore } from '../../db/store';
import { docMutate, docListAll } from '../../db/store';

export const SCOPES = ['runs:read', 'runs:write', 'gates:decide'] as const;
export type Scope = (typeof SCOPES)[number];
export const SCOPE_TEXT: Record<Scope, string> = {
    'runs:read': 'See runs, their events, gates and questions, and the connected repositories',
    'runs:write': 'Start runs, send messages, answer questions and cancel runs',
    'gates:decide': 'Approve or reject gates and merge approved pull requests — as you, under your workspace\'s rules',
};
export const PATS_DOC = 'pats', GRANTS_DOC = 'oauth_grants';
export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 60 * 86400;

export const sha256 = (v: string): string => crypto.createHash('sha256').update(v).digest('hex');
export const secret = (): string => crypto.randomBytes(32).toString('base64url');
/** Constant-time compare of two hex hashes. */
export function sameHash(a: string, b: string): boolean {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}
export function cleanScopes(v: unknown): Scope[] {
    const raw = Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/[\s,]+/) : [];
    return SCOPES.filter((s) => raw.includes(s));
}
/** `<prefix>.<workspace>.<id>.<secret>` → its parts (or null). */
export function parseToken(tok: string, prefix: string): { tid: string; id: string; secret: string } | null {
    const parts = String(tok || '').split('.');
    if (parts.length !== 4 || parts[0] !== prefix) return null;
    const [, tid, id, sec] = parts;
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(tid) || !/^[A-Za-z0-9_-]{1,100}$/.test(id) || !/^[A-Za-z0-9_-]{20,200}$/.test(sec)) return null;
    return { tid, id, secret: sec };
}

// ── personal access tokens ─────────────────────────────────────────────────────────────────────────────
export interface Pat { id: string; name: string; userId: string; email: string; hash: string; last4: string; scopes: Scope[]; createdAt: string; expiresAt: string | null; lastUsedAt?: string; revokedAt?: string; revokedBy?: string }
export type PatView = Omit<Pat, 'hash'> & { expired: boolean };
export const patView = ({ hash: _h, ...p }: Pat): PatView => ({ ...p, expired: !!p.expiresAt && Date.parse(p.expiresAt) <= Date.now() });

export async function createPat(store: DataStore, tid: string, user: { id: string; email: string }, o: { name: string; scopes: Scope[]; expiresInDays: number | null }): Promise<{ token: string; pat: PatView }> {
    const id = `p${crypto.randomBytes(6).toString('hex')}`, sec = secret();
    const pat: Pat = { id, name: o.name, userId: user.id, email: user.email, hash: sha256(sec), last4: sec.slice(-4), scopes: o.scopes,
        createdAt: new Date().toISOString(), expiresAt: o.expiresInDays ? new Date(Date.now() + o.expiresInDays * 86400e3).toISOString() : null };
    await store.docPut(tid, PATS_DOC, id, pat);
    return { token: `pat.${tid}.${id}.${sec}`, pat: patView(pat) };
}
export async function listPats(store: DataStore, tid: string): Promise<Pat[]> {
    return (await docListAll<Pat>(store, tid, PATS_DOC)).map((r) => r.data).filter((p) => p && !p.revokedAt);
}
export async function revokePat(store: DataStore, tid: string, id: string, by: string): Promise<Pat | null> {
    let was = null as Pat | null;
    await docMutate<Pat>(store, tid, PATS_DOC, id, (cur) => { was = cur; return cur && !cur.revokedAt ? { ...cur, revokedAt: new Date().toISOString(), revokedBy: by } : undefined; });
    return was && !was.revokedAt ? was : null;
}
/** The PAT's record when the secret is right and it is live (not revoked, not expired). The person is checked by the caller. */
export async function checkPat(store: DataStore, token: string): Promise<{ tid: string; pat: Pat } | null> {
    const t = parseToken(token, 'pat'); if (!t) return null;
    const pat = await store.docGet<Pat>(t.tid, PATS_DOC, t.id).catch(() => null);
    if (!pat || pat.revokedAt || !sameHash(sha256(t.secret), pat.hash)) return null;
    if (pat.expiresAt && Date.parse(pat.expiresAt) <= Date.now()) return null;
    if (!pat.lastUsedAt || Date.now() - Date.parse(pat.lastUsedAt) > 60_000) void docMutate<Pat>(store, t.tid, PATS_DOC, t.id, (cur) => (cur && !cur.revokedAt ? { ...cur, lastUsedAt: new Date().toISOString() } : undefined)).catch(() => undefined);
    return { tid: t.tid, pat };
}

// ── OAuth grants (one per authorization a person gave a client) ────────────────────────────────────────
export interface Grant {
    id: string; clientId: string; clientName: string; clientUri?: string; userId: string; email: string; scopes: Scope[]; resource: string;
    createdAt: string; lastUsedAt?: string;
    access: { hash: string; exp: number } | null;
    refresh: { hash: string; exp: number } | null;
    /** refresh tokens already exchanged: presenting one again means it was stolen → the whole grant is revoked */
    spent: string[];
    revokedAt?: string; revokedWhy?: string;
}
export type GrantView = { id: string; client: string; clientId: string; clientUri: string | null; scopes: Scope[]; email: string; createdAt: string; lastUsedAt: string | null };
export const grantView = (g: Grant): GrantView => ({ id: g.id, client: g.clientName, clientId: g.clientId, clientUri: g.clientUri || null, scopes: g.scopes, email: g.email, createdAt: g.createdAt, lastUsedAt: g.lastUsedAt || null });
export const grantLive = (g: Grant | null | undefined): g is Grant => !!g && !g.revokedAt && !!g.refresh && g.refresh.exp > Date.now() / 1000;

export interface IssuedTokens { access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: string }
function mint(tid: string, gid: string): { access: string; refresh: string; a: { hash: string; exp: number }; r: { hash: string; exp: number } } {
    const as = secret(), rs = secret(), now = Math.floor(Date.now() / 1000);
    return { access: `oat.${tid}.${gid}.${as}`, refresh: `ort.${tid}.${gid}.${rs}`, a: { hash: sha256(as), exp: now + ACCESS_TTL_S }, r: { hash: sha256(rs), exp: now + REFRESH_TTL_S } };
}
const issued = (m: ReturnType<typeof mint>, scopes: Scope[]): IssuedTokens => ({ access_token: m.access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: m.refresh, scope: scopes.join(' ') });

export async function createGrant(store: DataStore, tid: string, o: { clientId: string; clientName: string; clientUri?: string; userId: string; email: string; scopes: Scope[]; resource: string }): Promise<{ grant: Grant; tokens: IssuedTokens }> {
    const id = `g${crypto.randomBytes(8).toString('hex')}`, m = mint(tid, id);
    const grant: Grant = { id, ...o, createdAt: new Date().toISOString(), access: m.a, refresh: m.r, spent: [] };
    await store.docPut(tid, GRANTS_DOC, id, grant);
    return { grant, tokens: issued(m, o.scopes) };
}
export async function revokeGrant(store: DataStore, tid: string, gid: string, why: string): Promise<Grant | null> {
    let was = null as Grant | null;
    await docMutate<Grant>(store, tid, GRANTS_DOC, gid, (cur) => { was = cur; return cur && !cur.revokedAt ? { ...cur, revokedAt: new Date().toISOString(), revokedWhy: why, access: null, refresh: null } : undefined; }).catch(() => null);
    return was && !was.revokedAt ? was : null;
}
export async function listGrants(store: DataStore, tid: string): Promise<Grant[]> {
    return (await docListAll<Grant>(store, tid, GRANTS_DOC)).map((r) => r.data).filter(grantLive);
}
/** Exchange a refresh token. Rotation: the presented one is spent, a new pair is issued. A spent one presented again
 *  revokes the grant (RFC 9700 §4.14: refresh-token reuse means one of the two holders is an attacker). */
export async function refreshGrant(store: DataStore, token: string, clientId: string): Promise<{ ok: true; grant: Grant; tokens: IssuedTokens } | { ok: false; why: string }> {
    const t = parseToken(token, 'ort'); if (!t) return { ok: false, why: 'the refresh token is not valid' };
    const h = sha256(t.secret); let outcome = 'invalid' as 'rotated' | 'reused' | 'invalid' | 'client'; let m = null as ReturnType<typeof mint> | null; let after = null as Grant | null;
    await docMutate<Grant>(store, t.tid, GRANTS_DOC, t.id, (cur) => {
        outcome = 'invalid'; m = null;
        if (!cur || cur.revokedAt) return undefined;
        if (cur.clientId !== clientId) { outcome = 'client'; return undefined; }
        if ((cur.spent || []).some((x) => sameHash(x, h))) { outcome = 'reused'; return { ...cur, revokedAt: new Date().toISOString(), revokedWhy: 'a refresh token was used twice', access: null, refresh: null }; }
        if (!cur.refresh || !sameHash(cur.refresh.hash, h) || cur.refresh.exp <= Date.now() / 1000) return undefined;
        outcome = 'rotated'; m = mint(t.tid, cur.id);
        after = { ...cur, access: m.a, refresh: m.r, spent: [...(cur.spent || []), cur.refresh.hash].slice(-50), lastUsedAt: new Date().toISOString() };
        return after;
    });
    if (outcome === 'rotated' && m && after) return { ok: true, grant: after, tokens: issued(m, after.scopes) };
    if (outcome === 'reused') return { ok: false, why: 'this refresh token was already used — the authorization has been revoked; connect again' };
    if (outcome === 'client') return { ok: false, why: 'the refresh token was issued to another client' };
    return { ok: false, why: 'the refresh token is not valid, expired or revoked' };
}
/** The grant behind a live access token (secret right, not expired, not revoked). */
export async function checkAccess(store: DataStore, token: string): Promise<{ tid: string; grant: Grant } | null> {
    const t = parseToken(token, 'oat'); if (!t) return null;
    const g = await store.docGet<Grant>(t.tid, GRANTS_DOC, t.id).catch(() => null);
    if (!g || g.revokedAt || !g.access || !sameHash(sha256(t.secret), g.access.hash) || g.access.exp <= Date.now() / 1000) return null;
    if (!g.lastUsedAt || Date.now() - Date.parse(g.lastUsedAt) > 60_000) void docMutate<Grant>(store, t.tid, GRANTS_DOC, t.id, (cur) => (cur && !cur.revokedAt ? { ...cur, lastUsedAt: new Date().toISOString() } : undefined)).catch(() => undefined);
    return { tid: t.tid, grant: g };
}
/** RFC 7009: revoke whatever grant (or PAT) this token belongs to — when the secret is right. */
export async function revokeByToken(store: DataStore, token: string): Promise<boolean> {
    for (const prefix of ['oat', 'ort'] as const) {
        const t = parseToken(token, prefix); if (!t) continue;
        const g = await store.docGet<Grant>(t.tid, GRANTS_DOC, t.id).catch(() => null);
        if (!g || g.revokedAt) return false;
        const h = sha256(t.secret);
        const match = prefix === 'oat' ? !!g.access && sameHash(g.access.hash, h) : (!!g.refresh && sameHash(g.refresh.hash, h)) || (g.spent || []).some((x) => sameHash(x, h));
        return match ? !!(await revokeGrant(store, t.tid, t.id, 'revoked by the client')) : false;
    }
    const p = parseToken(token, 'pat');
    if (p) { const pat = await store.docGet<Pat>(p.tid, PATS_DOC, p.id).catch(() => null); if (pat && !pat.revokedAt && sameHash(sha256(p.secret), pat.hash)) return !!(await revokePat(store, p.tid, p.id, 'revocation endpoint')); }
    return false;
}
/** A person left or was removed: everything that acts as them in that workspace ends now (and stays ended if they return). */
export async function revokeAllFor(store: DataStore, tid: string, userId: string, why: string): Promise<number> {
    let n = 0;
    for (const p of await listPats(store, tid)) if (p.userId === userId && (await revokePat(store, tid, p.id, why))) n++;
    for (const g of await listGrants(store, tid)) if (g.userId === userId && (await revokeGrant(store, tid, g.id, why))) n++;
    return n;
}
