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
export interface SsoProfile { provider: SsoProvider; email: string; name?: string; login?: string }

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
    return { provider: 'google', email: String(claims.email).toLowerCase(), name: claims.name ? String(claims.name) : undefined };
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
    return { provider: 'github', email: String(best.email).toLowerCase(), name: u.name ? String(u.name) : undefined, login: String(u.login) };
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
