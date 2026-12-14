// Application services — the control-plane operations, framework-agnostic (the Phase-1 HTTP layer, Fastify,
// just validates input + calls these). Each tenant-scoped op takes a TenantContext, so it is structurally
// tenant-safe. onboardTenant is the only global op (creates the tenant + its owner).

import type { DataStore } from './db/store';
import { TenantContext } from './tenancy/context';
import type { SecretProvider } from './secrets/provider';
import type { Meter } from './billing/meter';
import { dispatchRun, type DispatchDeps } from './runs/dispatch';
import type { Tenant, User, ModelBilling, Plan } from './types';
import { hashPassword, verifyPassword, slugify } from './auth/auth';
import { issueSession } from './auth/session';

/** A caller mistake with a message that is safe to show them (the HTTP layer maps it to a 400). */
export class UserError extends Error {}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export interface AuthResult { tenant: Tenant; user: User; token: string; }

/** Public sign-up: create a workspace (tenant) + its owner with a password, return a session token. */
export async function signup(
    store: DataStore,
    input: { email: string; password: string; workspaceName: string; name?: string },
): Promise<AuthResult> {
    const email = (input.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new UserError('enter a valid email address');
    if ((input.workspaceName || '').trim().length < 2) throw new UserError('workspace name is required');
    if (await store.getUserByEmail(email)) throw new UserError('an account with that email already exists — sign in instead');
    if (!input.password || input.password.length < 8) throw new UserError('password must be at least 8 characters');
    const passwordHash = hashPassword(input.password);
    const tenant = await store.createTenant({ slug: slugify(input.workspaceName), name: input.workspaceName.trim(), plan: 'free', modelBilling: 'byo_key' });
    const ctx = new TenantContext(store, tenant.id);
    const user = await ctx.createUser({ email, role: 'owner', passwordHash, name: input.name, authProvider: 'password' });
    return { tenant, user, token: issueSession(user).token };
}

/** Sign in with email + password. Generic error (never reveal which half failed). */
export async function login(store: DataStore, input: { email: string; password: string }): Promise<AuthResult> {
    const user = await store.getUserByEmail((input.email || '').trim().toLowerCase());
    if (!user || !verifyPassword(input.password || '', user.passwordHash)) throw new UserError('invalid email or password');
    const tenant = await store.getTenant(user.tenantId);
    if (!tenant) throw new Error('workspace not found');
    return { tenant, user, token: issueSession(user).token };
}

/** Single sign-on: the identity provider has VERIFIED this email. Sign the matching user in, or — first
 *  time — create their workspace + owner (no password; they can only come back through the provider). */
export async function ssoSignIn(
    store: DataStore,
    profile: { email: string; name?: string; provider: 'google' | 'github' },
): Promise<AuthResult & { created: boolean }> {
    const email = (profile.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new UserError('the identity provider did not return a valid email address');
    const existing = await store.getUserByEmail(email);
    if (existing) {
        const tenant = await store.getTenant(existing.tenantId);
        if (!tenant) throw new Error('workspace not found');
        return { tenant, user: existing, token: issueSession(existing).token, created: false };
    }
    const who = (profile.name || email.split('@')[0]).trim().slice(0, 40) || 'My';
    const wsName = `${who}'s workspace`;
    const tenant = await store.createTenant({ slug: slugify(who), name: wsName, plan: 'free', modelBilling: 'byo_key' });
    const ctx = new TenantContext(store, tenant.id);
    const user = await ctx.createUser({ email, role: 'owner', name: profile.name, authProvider: profile.provider });
    return { tenant, user, token: issueSession(user).token, created: true };
}

/** Change (or, for an account created through Google/GitHub, set) the password. Bumps the user's session
 *  version, which signs every OTHER session out; the caller re-issues the current one. */
export async function changePassword(store: DataStore, tenantId: string, userId: string, input: { current?: string; next: string }): Promise<User> {
    const user = await store.getUser(tenantId, userId);
    if (!user) throw new UserError('account not found');
    if (user.passwordHash && !verifyPassword(input.current || '', user.passwordHash)) throw new UserError('your current password is not correct');
    if (!input.next || input.next.length < 8) throw new UserError('password must be at least 8 characters');
    if (input.next.length > 200) throw new UserError('password is too long');
    return store.updateUser(tenantId, userId, { passwordHash: hashPassword(input.next), sessionVersion: (user.sessionVersion || 0) + 1 });
}

/** Sign the user out everywhere: every session issued before this stops working. */
export async function revokeSessions(store: DataStore, tenantId: string, userId: string): Promise<User> {
    const user = await store.getUser(tenantId, userId);
    if (!user) throw new UserError('account not found');
    return store.updateUser(tenantId, userId, { sessionVersion: (user.sessionVersion || 0) + 1 });
}

export async function onboardTenant(
    store: DataStore,
    input: { slug: string; name: string; ownerEmail: string; modelBilling?: ModelBilling; plan?: Plan },
): Promise<{ tenant: Tenant; owner: User; ctx: TenantContext }> {
    if (await store.getTenantBySlug(input.slug)) throw new Error(`slug taken: ${input.slug}`);
    const tenant = await store.createTenant({
        slug: input.slug, name: input.name, plan: input.plan ?? 'free', modelBilling: input.modelBilling ?? 'byo_key',
    });
    const ctx = new TenantContext(store, tenant.id);
    const owner = await ctx.createUser({ email: input.ownerEmail, role: 'owner' });
    return { tenant, owner, ctx };
}

export async function connectInstallation(ctx: TenantContext, input: { installationId: number; accountLogin: string; kind?: 'app' | 'token' }) {
    return ctx.createInstallation({ provider: 'github', installationId: input.installationId, accountLogin: input.accountLogin, kind: input.kind ?? 'token' });
}

export async function whitelistRepo(ctx: TenantContext, input: { installationId: string; fullName: string; defaultBranch: string }) {
    const inst = (await ctx.listInstallations()).find((i) => i.id === input.installationId);
    if (!inst) throw new UserError('installation not found for this tenant');
    return ctx.createRepo({ installationId: inst.id, fullName: input.fullName, defaultBranch: input.defaultBranch });
}

export async function storeSecret(ctx: TenantContext, secrets: SecretProvider, name: string, plaintext: string): Promise<void> {
    await secrets.put(ctx, name, plaintext);
}

export async function submitWorkItem(
    deps: DispatchDeps,
    ctx: TenantContext,
    input: { repoId: string; title: string; rawRequest: string; userId: string },
) {
    const repo = await ctx.getRepo(input.repoId);
    if (!repo) throw new UserError('repo not whitelisted for this tenant');
    const wi = await ctx.createWorkItem({ repoId: repo.id, title: input.title, rawRequest: input.rawRequest, createdBy: input.userId });
    const run = await dispatchRun(deps, ctx, wi.id);
    return { workItem: wi, run };
}

export async function costSummary(meter: Meter, tenantId: string) {
    return meter.summary(tenantId);
}
