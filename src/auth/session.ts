// Browser sessions.
//
//   Where      an HttpOnly cookie (`aidlc_session`): page JavaScript cannot read it, so an injected script
//              cannot steal it. Secure on https. SameSite=Lax.
//   Lifetime   7 days from the last refresh; refreshed (sliding) once it is more than a day old, on any
//              authenticated request — so an active user stays signed in. Hard cap: 30 days after the
//              original sign-in, then they sign in again.
//   Revocation each session carries the user's `sessionVersion`. "Sign out everywhere" and a password change
//              bump it, which invalidates every session issued before — including on other devices.
//   CSRF       SameSite=Lax + every state-changing request made with the cookie must carry the
//              `X-Requested-With: aidlc` header (another site cannot set it without CORS, which we don't grant).
//
// API clients may still send the same token as `Authorization: Bearer …` (no cookie, no CSRF header needed).

import { signToken, verifyUserToken, type Claims } from './auth';
import type { User } from '../types';

export const SESSION_COOKIE = 'aidlc_session';
export const SESSION_TTL_S = 7 * 24 * 3600;
export const SESSION_REFRESH_AFTER_S = 24 * 3600;
export const SESSION_ABSOLUTE_S = 30 * 24 * 3600;
export const CSRF_HEADER = 'x-requested-with';
export const CSRF_VALUE = 'aidlc';

const nowS = (): number => Math.floor(Date.now() / 1000);

export interface IssuedSession { token: string; expiresAt: number; absoluteExpiresAt: number }

/** Mint a session for a user. `s0` carries the ORIGINAL sign-in time across refreshes. */
export function issueSession(user: Pick<User, 'id' | 'tenantId' | 'role' | 'email' | 'sessionVersion'>, s0 = nowS()): IssuedSession {
    const absolute = s0 + SESSION_ABSOLUTE_S;
    const ttl = Math.max(60, Math.min(SESSION_TTL_S, absolute - nowS()));
    const token = signToken({ sub: user.id, tid: user.tenantId, role: user.role, email: user.email, s0, ver: user.sessionVersion || 0 }, ttl);
    return { token, expiresAt: nowS() + ttl, absoluteExpiresAt: absolute };
}

export function cookieHeader(value: string, maxAgeS: number, secure: boolean): string {
    return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${secure ? '; Secure' : ''}`;
}
export const clearCookieHeader = (secure: boolean): string => cookieHeader('', 0, secure);

/** Verify a session token's signature, expiry, role, and the absolute cap. (Revocation needs the user row
 *  and is checked by the caller.) */
export function readSession(token?: string): Claims | null {
    const c = verifyUserToken(token);
    if (!c) return null;
    if (c.s0 && nowS() > c.s0 + SESSION_ABSOLUTE_S) return null;
    return c;
}

/** Old enough to refresh, and still inside the absolute window? */
export function shouldRefresh(c: Claims): boolean {
    const iat = c.iat ?? 0, s0 = c.s0 ?? iat;
    return nowS() - iat > SESSION_REFRESH_AFTER_S && nowS() < s0 + SESSION_ABSOLUTE_S - 60;
}
