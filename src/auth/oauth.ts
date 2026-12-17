// Single sign-on — Google (OpenID Connect) and GitHub (the platform GitHub App's user authorization).
// Zero-dependency: plain authorization-code flows over fetch. A provider is ENABLED only when its client
// id + secret are configured; the sign-in page asks /v1/auth/providers and shows a button only for those.
//
// CSRF: `state` is an HMAC-signed, 10-minute token bound to a random nonce that also lives in an HttpOnly
// cookie on the browser that started the flow; the callback requires both to match.
// Endpoints are overridable by env so the whole flow is testable against a local fake provider.

import crypto from 'node:crypto';
import { signToken, verifyToken } from './auth';
import { setting } from '../config/secrets';

export type SsoProvider = 'google' | 'github';
export interface SsoProfile { provider: SsoProvider; email: string; name?: string; login?: string; githubId?: number;
    /** As the provider gave them (Google), or the best split of a single display name (GitHub). The person can correct both. */
    firstName?: string; lastName?: string; avatarUrl?: string }
/** A provider's photo URL, only if it is a plain https address on that provider's image hosts. */
const photo = (v: unknown, hosts: RegExp): string | undefined => { try { const u = new URL(String(v || '')); return u.protocol === 'https:' && hosts.test(u.hostname) ? u.href.slice(0, 500) : undefined; } catch { return undefined; } };
const clean = (v: unknown): string => (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
/** A single display name → first word, and the rest. Wrong for some names, which is why it is shown for correction. */
export function splitName(name: unknown): { firstName: string; lastName: string } { const p = clean(String(name || '').slice(0, 90)).split(' ').filter(Boolean); return { firstName: clean(p[0] || ''), lastName: clean(p.slice(1).join(' ')) }; }

const env = setting;

export const googleConfig = () => ({
    clientId: env('GOOGLE_OAUTH_CLIENT_ID'),
    clientSecret: env('GOOGLE_OAUTH_CLIENT_SECRET'),
    authUrl: env('GOOGLE_OAUTH_AUTH_URL') || 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: env('GOOGLE_OAUTH_TOKEN_URL') || 'https://oauth2.googleapis.com/token',
});
export const githubOAuthConfig = () => ({
    clientId: env('AIDLC_GITHUB_CLIENT_ID'),
    clientSecret: env('AIDLC_GITHUB_CLIENT_SECRET'),
    webUrl: (env('GITHUB_WEB_URL') || 'https://github.com').replace(/\/+$/, ''),
    apiUrl: (env('GITHUB_API_URL') || 'https://api.github.com').replace(/\/+$/, ''),
});

export function enabledProviders(): Record<SsoProvider, boolean> {
    const g = googleConfig(), h = githubOAuthConfig();
    return { google: !!(g.clientId && g.clientSecret), github: !!(h.clientId && h.clientSecret) };
}

// ── state (signed) + nonce (cookie) ─────────────────────────────────────────────────────────────────────
const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('base64url');

/** `purpose` is e.g. 'login:google' or 'install'. `tid`/`uid` ride along for the install flow. */
export function newState(purpose: string, extra?: { tid?: string; uid?: string }): { state: string; nonce: string } {
    const nonce = crypto.randomBytes(24).toString('base64url');
    const state = signToken({ sub: sha(nonce), tid: extra?.tid || '', role: `oauth:${purpose}`, email: extra?.uid }, 10 * 60);
    return { state, nonce };
}
export function checkState(state: string | undefined, nonce: string | undefined, purposePrefix: string): { tid: string; uid?: string; purpose: string } | null {
    const c = verifyToken(state);
    if (!c || !nonce || !c.role.startsWith(`oauth:${purposePrefix}`)) return null;
    const a = Buffer.from(c.sub), b = Buffer.from(sha(nonce));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return { tid: c.tid, uid: c.email, purpose: c.role.slice('oauth:'.length) };
}

// ── Google ──────────────────────────────────────────────────────────────────────────────────────────────
export function googleAuthorizeUrl(redirectUri: string, state: string, nonce: string): string {
    const g = googleConfig();
    const q = new URLSearchParams({
        client_id: g.clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email profile',
        state, nonce: sha(nonce), prompt: 'select_account',
    });
    return `${g.authUrl}?${q}`;
}

export async function googleExchange(code: string, redirectUri: string, nonce: string): Promise<SsoProfile> {
    const g = googleConfig();
    const res = await fetch(g.tokenUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ code, client_id: g.clientId, client_secret: g.clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
    });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || !j.id_token) throw new Error('Google sign-in failed — please try again');
    // The id_token came straight from Google's token endpoint over TLS, authenticated with our client
    // secret, so (per OIDC Core §3.1.3.7) its claims are trusted without re-verifying the signature. We
    // still check audience, issuer, expiry and the nonce we sent.
    let claims: any;
    try { claims = JSON.parse(Buffer.from(String(j.id_token).split('.')[1], 'base64url').toString('utf8')); } catch { throw new Error('Google sign-in failed — unreadable identity token'); }
    const issOk = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com' || !!env('GOOGLE_OAUTH_TOKEN_URL');
    if (claims.aud !== g.clientId || !issOk) throw new Error('Google sign-in failed — token was issued for a different app');
    if (!claims.exp || claims.exp < Math.floor(Date.now() / 1000)) throw new Error('Google sign-in failed — token expired');
    if (claims.nonce !== sha(nonce)) throw new Error('Google sign-in failed — session mismatch, please try again');
    if (!claims.email || claims.email_verified === false || claims.email_verified === 'false') throw new Error('Your Google account has no verified email address');
    // Google states the given and family name separately (the `profile` scope); fall back to splitting the display name.
    const split = splitName(claims.name), firstName = clean(claims.given_name) || split.firstName, lastName = claims.given_name ? clean(claims.family_name) : split.lastName;
    return { provider: 'google', email: String(claims.email).toLowerCase(), name: clean(claims.name) || `${firstName} ${lastName}`.trim() || undefined, firstName: firstName || undefined, lastName: lastName || undefined, avatarUrl: photo(claims.picture, /(^|\.)googleusercontent\.com$/) };
}

// ── GitHub (user authorization for the platform GitHub App) ─────────────────────────────────────────────
export function githubAuthorizeUrl(redirectUri: string, state: string): string {
    const h = githubOAuthConfig();
    return `${h.webUrl}/login/oauth/authorize?${new URLSearchParams({ client_id: h.clientId, redirect_uri: redirectUri, state })}`;
}

/** Exchange a GitHub authorization code for a user access token. */
export async function githubUserToken(code: string, redirectUri?: string): Promise<string> {
    const h = githubOAuthConfig();
    const res = await fetch(`${h.webUrl}/login/oauth/access_token`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ client_id: h.clientId, client_secret: h.clientSecret, code, ...(redirectUri ? { redirect_uri: redirectUri } : {}) }),
    });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) throw new Error('GitHub sign-in failed — please try again');
    return String(j.access_token);
}

const ghHeaders = (token: string) => ({ Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aidlc-platform' });

/** Just WHO the GitHub account is (for linking it to a signed-in person — their email need not match). */
export async function githubIdentity(userToken: string): Promise<{ login: string; id: number }> {
    const h = githubOAuthConfig();
    const u: any = await (await fetch(`${h.apiUrl}/user`, { headers: ghHeaders(userToken) })).json().catch(() => ({}));
    if (!u?.login || !Number.isSafeInteger(u.id)) throw new Error('GitHub did not say which account this is — please try again');
    return { login: String(u.login).slice(0, 39), id: Number(u.id) };
}

export async function githubProfile(userToken: string): Promise<SsoProfile> {
    const h = githubOAuthConfig();
    const u: any = await (await fetch(`${h.apiUrl}/user`, { headers: ghHeaders(userToken) })).json().catch(() => ({}));
    if (!u?.login) throw new Error('GitHub sign-in failed — could not read your profile');
    // Only a VERIFIED address may sign someone in (an unverified one could be anybody's).
    const r = await fetch(`${h.apiUrl}/user/emails`, { headers: ghHeaders(userToken) });
    const emails: any = r.ok ? await r.json().catch(() => []) : [];
    const list: any[] = Array.isArray(emails) ? emails : [];
    const best = list.find((e) => e.primary && e.verified) || list.find((e) => e.verified);
    if (!best?.email) throw new Error('Your GitHub account has no verified email address we can read — sign in with email instead');
    // GitHub has one free-text name (often empty): split it, and let the person correct it.
    const split = splitName(u.name);
    return { provider: 'github', email: String(best.email).toLowerCase(), name: clean(u.name) || undefined, login: String(u.login), githubId: Number.isSafeInteger(u.id) ? Number(u.id) : undefined, firstName: split.firstName || undefined, lastName: split.lastName || undefined, avatarUrl: photo(u.avatar_url, /(^|\.)githubusercontent\.com$/) };
}

/** Which of the installation's repositories can THIS GitHub user write to? Seeing an installation is not the
 *  same as being entitled to run agents on its repositories: someone with read access to one repository can
 *  see the whole installation. A workspace may only connect repositories its connecting user could push to
 *  themselves. Returns lower-cased owner/name. */
export async function githubUserWritableRepos(userToken: string, installationId: number): Promise<{ repos: string[]; admin: boolean }> {
    const h = githubOAuthConfig(); const repos: string[] = []; let admin = false;
    for (let page = 1; page <= 20; page++) {
        const r = await fetch(`${h.apiUrl}/user/installations/${installationId}/repositories?per_page=100&page=${page}`, { headers: ghHeaders(userToken) });
        if (!r.ok) throw new Error('GitHub did not let us read which repositories you can access in that installation — please try connecting again');
        const j: any = await r.json().catch(() => ({}));
        const items: any[] = Array.isArray(j.repositories) ? j.repositories : [];
        for (const x of items) { const p = x?.permissions || {}; if (p.admin) admin = true; if (x?.full_name && (p.push || p.maintain || p.admin)) repos.push(String(x.full_name).toLowerCase()); }
        if (items.length < 100) break;
    }
    return { repos, admin };
}

/** May this GitHub user create repositories in that account — by GitHub's own rules, not ours?
 *  Their own account: yes. An organisation: its owners, and its members only where the organisation lets members
 *  create repositories (per visibility). Anything GitHub will not confirm counts as no. */
export async function githubUserCanCreateRepos(userToken: string, accountLogin: string): Promise<{ private: boolean; public: boolean }> {
    const h = githubOAuthConfig(); const no = { private: false, public: false };
    const get = async (path: string): Promise<any | null> => { const r = await fetch(`${h.apiUrl}${path}`, { headers: ghHeaders(userToken) }).catch(() => null); return r && r.ok ? r.json().catch(() => null) : null; };
    const acct = String(accountLogin || '').toLowerCase(); if (!acct) return no;
    const me = await get('/user');
    if (me?.login && String(me.login).toLowerCase() === acct) return { private: true, public: true };
    const m = await get(`/user/memberships/orgs/${encodeURIComponent(accountLogin)}`);
    if (!m || m.state !== 'active') return no;
    if (m.role === 'admin') return { private: true, public: true };
    const org = await get(`/orgs/${encodeURIComponent(accountLogin)}`);   // members see these settings only if GitHub shows them
    if (!org || org.members_can_create_repositories !== true) return no;
    return { private: org.members_can_create_private_repositories !== false, public: org.members_can_create_public_repositories !== false };
}

/** Does this GitHub user have access to that App installation? (The proof that a tenant may claim it.) */
export async function githubUserHasInstallation(userToken: string, installationId: number): Promise<boolean> {
    const h = githubOAuthConfig();
    for (let page = 1; page <= 5; page++) {
        const r = await fetch(`${h.apiUrl}/user/installations?per_page=100&page=${page}`, { headers: ghHeaders(userToken) });
        if (!r.ok) return false;
        const j: any = await r.json().catch(() => ({}));
        const items: any[] = Array.isArray(j.installations) ? j.installations : [];
        if (items.some((i) => Number(i.id) === installationId)) return true;
        if (items.length < 100) return false;
    }
    return false;
}
