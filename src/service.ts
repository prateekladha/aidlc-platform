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
    if ((await store.listUsersByEmail(email)).length) throw new UserError('an account with that email already exists — sign in instead (you can create more workspaces once you are in)');
    if (!input.password || input.password.length < 8) throw new UserError('password must be at least 8 characters');
    const passwordHash = hashPassword(input.password);
    const tenant = await store.createTenant({ slug: slugify(input.workspaceName), name: input.workspaceName.trim(), plan: 'free', modelBilling: 'byo_key' });
    const ctx = new TenantContext(store, tenant.id);
    const user = await ctx.createUser({ email, role: 'owner', passwordHash, name: input.name, authProvider: 'password' });
    return { tenant, user, token: issueSession(user).token };
}

/** Sign in with email + password. Generic error (never reveal which half failed). One person can belong to several
 *  workspaces: the password is the same in each (kept in step by syncIdentity), and they land in the one they used last. */
export async function login(store: DataStore, input: { email: string; password: string }, prefer?: string): Promise<AuthResult> {
    const rows = await store.listUsersByEmail((input.email || '').trim().toLowerCase());
    // Only a LIVE membership's password counts: a row the person was removed from may hold an old password.
    const withPw = rows.find((u) => !u.disabled && u.passwordHash);
    if (!withPw || !verifyPassword(input.password || '', withPw.passwordHash)) throw new UserError('invalid email or password');
    const user = await pickMembership(store, rows, prefer);
    if (!user) throw new UserError('this account was removed from every workspace it belonged to — ask an owner to invite you again');
    const tenant = await store.getTenant(user.tenantId);
    if (!tenant) throw new Error('workspace not found');
    return { tenant, user, token: issueSession(user).token };
}

// ── one person, many workspaces ─────────────────────────────────────────────────────────────────────
// A person is their (verified) email. Each workspace they belong to holds its own user row — role, removal and every
// permission are per workspace, as before. What belongs to the PERSON (password, name, photo, proof of the address)
// is kept identical on all their rows; "sign out everywhere" and a password change reach every workspace.
export const ACCOUNT_PREFS_DOC = 'account_prefs';
const PLATFORM_TID = '_platform';
type IdentityPatch = Partial<Pick<User, 'passwordHash' | 'name' | 'avatarUrl' | 'emailVerified' | 'authProvider' | 'githubId' | 'githubLogin'>>;
/** Write what belongs to the person onto every one of their workspace rows. `signOutAll` ends every session everywhere. */
export async function syncIdentity(store: DataStore, email: string, patch: IdentityPatch, o: { signOutAll?: boolean } = {}): Promise<User[]> {
    const out: User[] = [];
    for (const u of await store.listUsersByEmail(email)) {
        out.push(await store.updateUser(u.tenantId, u.id, { ...patch, ...(o.signOutAll ? { sessionVersion: (u.sessionVersion || 0) + 1 } : {}) }));
    }
    return out;
}
/** The workspace a person lands in: the one they asked for, else the one they used last, else the oldest. Never a removed one. */
export async function pickMembership(store: DataStore, rows: User[], prefer?: string): Promise<User | null> {
    const live = rows.filter((u) => !u.disabled);
    if (!live.length) return null;
    const last = rows[0] ? (await store.docGet<{ lastTenant?: string }>(PLATFORM_TID, ACCOUNT_PREFS_DOC, rows[0].email.toLowerCase()))?.lastTenant : undefined;
    return live.find((u) => u.tenantId === prefer) || live.find((u) => u.tenantId === last) || live[0];
}
export async function rememberWorkspace(store: DataStore, email: string, tenantId: string): Promise<void> {
    await store.docPut(PLATFORM_TID, ACCOUNT_PREFS_DOC, email.toLowerCase(), { lastTenant: tenantId, at: new Date().toISOString() });
}
/** Add a person who already has an account to another workspace (or bring them back to one that removed them). */
export async function addMembership(store: DataStore, tenantId: string, email: string, role: User['role']): Promise<User> {
    const rows = await store.listUsersByEmail(email);
    const here = rows.find((u) => u.tenantId === tenantId);
    const me = rows.find((u) => !u.disabled);   // never copy credentials or proof from a removed membership (it may hold an old password)
    const newest = [...rows].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
    const identity: IdentityPatch = me ? { passwordHash: me.passwordHash, name: me.name, avatarUrl: me.avatarUrl, emailVerified: me.emailVerified, authProvider: me.authProvider, ...(me.githubId ? { githubId: me.githubId, githubLogin: me.githubLogin } : {}) }
        : newest ? { name: newest.name, avatarUrl: newest.avatarUrl } : {};   // name and photo are not credentials
    if (here) {
        if (!here.disabled) throw new UserError('you are already a member of that workspace');
        return store.updateUser(tenantId, here.id, { ...identity, disabled: false, role, sessionVersion: (here.sessionVersion || 0) + 1 });
    }
    return new TenantContext(store, tenantId).createUser({ email: email.toLowerCase(), role, ...identity });
}
/** A new workspace for someone who already has an account: they own it. */
export async function createWorkspaceFor(store: DataStore, email: string, workspaceName: string): Promise<AuthResult> {
    if ((workspaceName || '').trim().length < 2) throw new UserError('workspace name is required');
    const tenant = await store.createTenant({ slug: slugify(workspaceName), name: workspaceName.trim().slice(0, 80), plan: 'free', modelBilling: 'byo_key' });
    const user = await addMembership(store, tenant.id, email, 'owner');
    return { tenant, user, token: issueSession(user).token };
}

/** Single sign-on: the identity provider has VERIFIED this email. Sign the matching user in, or — first
 *  time — create their workspace + owner (no password; they can only come back through the provider). */
export async function ssoSignIn(
    store: DataStore,
    profile: { email: string; name?: string; provider: 'google' | 'github'; login?: string; githubId?: number },
    /** A pending invitation for this (verified) email: join that workspace instead of creating one. */
    invite?: { tenantId: string; role: User['role'] } | null,
): Promise<AuthResult & { created: boolean; firstProof?: boolean; joinedByInvite?: boolean }> {
    const email = (profile.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new UserError('the identity provider did not return a valid email address');
    const rows = await store.listUsersByEmail(email);
    // Signing in with GitHub proves which GitHub account is this person's: remember it on every workspace row.
    const gh = profile.provider === 'github' && Number.isSafeInteger(profile.githubId) && profile.login ? { githubId: profile.githubId!, githubLogin: String(profile.login).slice(0, 39) } : null;
    if (rows.length && gh && rows.some((u) => u.githubId !== gh.githubId || u.githubLogin !== gh.githubLogin)) await syncIdentity(store, email, gh);
    if (rows.length) {
        // The provider has just PROVED this person owns the email. If the account was created with a password and the
        // address was never proven, whoever registered it may not be them: drop that password and every session, everywhere.
        // (An account that was CREATED through a provider was proven at birth: a password its owner added later stays.)
        const unproven = rows.some((u) => !u.emailVerified && (u.authProvider || 'password') === 'password');
        if (unproven) await syncIdentity(store, email, { emailVerified: true, passwordHash: undefined }, { signOutAll: true });
        else if (rows.some((u) => !u.emailVerified)) await syncIdentity(store, email, { emailVerified: true });
        let user: User | null;
        if (invite) {
            user = rows.some((u) => u.tenantId === invite.tenantId && !u.disabled) ? (await store.listUsersByEmail(email)).find((u) => u.tenantId === invite.tenantId)! : await addMembership(store, invite.tenantId, email, invite.role);
            if (!user.emailVerified) user = await store.updateUser(user.tenantId, user.id, { emailVerified: true, ...(user.authProvider ? {} : { authProvider: profile.provider }) });   // the provider has just proved it
        }
        else user = await pickMembership(store, await store.listUsersByEmail(email));
        if (!user) throw new UserError('this account was removed from every workspace it belonged to — ask an owner to invite you again');
        const tenant = await store.getTenant(user.tenantId);
        if (!tenant) throw new Error('workspace not found');
        return { tenant, user, token: issueSession(user).token, created: false, firstProof: unproven };
    }
    if (invite) {
        const tenant = await store.getTenant(invite.tenantId);
        if (!tenant) throw new UserError('that invitation is no longer valid');
        const user = await new TenantContext(store, tenant.id).createUser({ email, role: invite.role, name: profile.name, authProvider: profile.provider, emailVerified: true, ...(gh || {}) });
        return { tenant, user, token: issueSession(user).token, created: true, joinedByInvite: true };
    }
    const who = (profile.name || email.split('@')[0]).trim().slice(0, 40) || 'My';
    const wsName = `${who}'s workspace`;
    const tenant = await store.createTenant({ slug: slugify(who), name: wsName, plan: 'free', modelBilling: 'byo_key' });
    const ctx = new TenantContext(store, tenant.id);
    const user = await ctx.createUser({ email, role: 'owner', name: profile.name, authProvider: profile.provider, emailVerified: true, ...(gh || {}) });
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
    // One password for the person, in every workspace they belong to; every session everywhere ends (the caller re-issues this one).
    const rows = await syncIdentity(store, user.email, { passwordHash: hashPassword(input.next) }, { signOutAll: true });
    return rows.find((u) => u.id === userId)!;
}

/** Sign the person out everywhere — every session, in every workspace they belong to. */
export async function revokeSessions(store: DataStore, tenantId: string, userId: string): Promise<User> {
    const user = await store.getUser(tenantId, userId);
    if (!user) throw new UserError('account not found');
    return (await syncIdentity(store, user.email, {}, { signOutAll: true })).find((u) => u.id === userId)!;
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
    const have = (await ctx.listAllRepos()).find((r) => r.installationId === inst.id && r.fullName.toLowerCase() === input.fullName.toLowerCase());
    if (have) { if (await ctx.isRepoRemoved(have.id)) await ctx.restoreRepo(have.id); return have; }   // connecting a removed repository again brings it (and its history) back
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

/** Accept an invitation with a password: create the member in the inviting workspace (or re-enable a member
 *  who was removed from that same workspace). */
/** Accept an invitation through its link. `proven`: the link was EMAILED to this address, so holding it proves the person
 *  controls the mailbox (a link the inviter copied proves nothing about who holds it). */
export async function acceptInvite(store: DataStore, invite: { tenantId: string; email: string; role: User['role'] }, input: { password: string; name?: string }, o: { proven?: boolean } = {}): Promise<AuthResult & { firstProof?: boolean }> {
    const tenant = await store.getTenant(invite.tenantId);
    if (!tenant) throw new UserError('that invitation is no longer valid');
    const email = invite.email.toLowerCase();
    const rows = await store.listUsersByEmail(email);
    if (rows.some((u) => u.tenantId === tenant.id && !u.disabled)) throw new UserError('you are already a member of this workspace — sign in');
    const live = rows.filter((u) => !u.disabled);
    let user: User, firstProof = false;
    if (live.length) {
        // They already have an account. Normally they prove it is them with THAT password (or Google/GitHub).
        const withPw = live.find((u) => u.passwordHash);
        const ok = !!withPw && verifyPassword(input.password || '', withPw.passwordHash);
        const unproven = live.every((u) => !u.emailVerified && (u.authProvider || 'password') === 'password');
        if (!ok) {
            // Someone registered this address with a password but never proved they own it. The person who has just proven
            // it (an emailed link) takes the account over, exactly as a Google/GitHub sign-in would: old password and every
            // session end, and the workspaces are told.
            if (o.proven && unproven) {
                if (!input.password || input.password.length < 8) throw new UserError('password must be at least 8 characters');
                await syncIdentity(store, email, { passwordHash: hashPassword(input.password), emailVerified: true }, { signOutAll: true });
                firstProof = true;
            } else if (!withPw) throw new UserError('this email already signs in with Google or GitHub — use that button to accept');
            else throw new UserError('you already have a Sliploop account — enter its password to join this workspace');
        }
        user = await addMembership(store, tenant.id, email, invite.role);
    } else {
        if (!input.password || input.password.length < 8) throw new UserError('password must be at least 8 characters');
        // No live membership anywhere: this password becomes THE password — on every row, removed ones included, so an old
        // password left on a removed membership can never open anything again.
        // A link that was not emailed proves nothing: whatever proof the old rows carried (Google, a confirmed address) is
        // dropped, so a real owner's later Google sign-in still finds the account unproven and takes it back.
        if (rows.length) await syncIdentity(store, email, { passwordHash: hashPassword(input.password), ...(input.name ? { name: input.name } : {}), ...(o.proven ? {} : { emailVerified: false, authProvider: 'password' as const }) }, { signOutAll: true });
        const here = (await store.listUsersByEmail(email)).find((u) => u.tenantId === tenant.id);
        user = here
            ? await store.updateUser(tenant.id, here.id, { disabled: false, role: invite.role, sessionVersion: (here.sessionVersion || 0) + 1 })
            : await new TenantContext(store, tenant.id).createUser({ email, role: invite.role, passwordHash: hashPassword(input.password), name: input.name, authProvider: 'password' });
    }
    if (o.proven) user = (await syncIdentity(store, email, { emailVerified: true })).find((u) => u.id === user.id) || user;   // an emailed link proves the address
    await rememberWorkspace(store, email, tenant.id);
    return { tenant, user, token: issueSession(user).token, firstProof };
}
