// GitHub App onboarding (multi-tenant). A GitHub App (NOT an OAuth App): tenants INSTALL it + select repos
// (the whitelist); we mint short-lived, repo-scoped installation tokens for clones/PRs with least-privilege
// permissions. The App JWT (RS256) + the webhook HMAC are implemented with node:crypto (no deps). The only
// network calls are the installation-token exchange and a few read-only lookups (real fetch).

import crypto from 'node:crypto';
import type { DataStore } from '../db/store';
import { setting } from '../config/secrets';

export interface GitHubAppConfig {
    appId: string;
    privateKeyPem: string;   // the App's .pem private key
    webhookSecret: string;
    slug?: string;           // the App's URL slug (github.com/apps/<slug>)
}

const apiUrl = (): string => (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
const webUrl = (): string => (process.env.GITHUB_WEB_URL || 'https://github.com').replace(/\/+$/, '');

/** The platform GitHub App, from settings (env, or the mounted integration Secret). null = not configured,
 *  in which case onboarding falls back to a tenant-supplied fine-grained token. The key may be PEM or
 *  base64(PEM). */
export function githubAppFromEnv(): GitHubAppConfig | null {
    const appId = setting('AIDLC_GITHUB_APP_ID');
    let key = setting('AIDLC_GITHUB_APP_KEY');
    const slug = setting('AIDLC_GITHUB_APP_SLUG');
    if (!appId || !key || !slug) return null;
    if (!key.includes('BEGIN')) { try { key = Buffer.from(key, 'base64').toString('utf8'); } catch { return null; } }
    key = key.replace(/\\n/g, '\n');
    if (!key.includes('PRIVATE KEY')) return null;
    return { appId, privateKeyPem: key, webhookSecret: setting('AIDLC_GITHUB_WEBHOOK_SECRET'), slug };
}

/** Where a tenant goes to install the App on their account/org and pick repositories. */
export function installUrl(cfg: GitHubAppConfig, state: string): string {
    return `${webUrl()}/apps/${cfg.slug}/installations/new?state=${encodeURIComponent(state)}`;
}

const appHeaders = (bearer: string) => ({ Authorization: `Bearer ${bearer}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aidlc-platform' });

/** Look an installation up AS THE APP: proves it is an installation of OUR app and tells us whose it is. */
export async function getInstallation(cfg: GitHubAppConfig, installationId: number): Promise<{ id: number; accountLogin: string } | null> {
    const res = await fetch(`${apiUrl()}/app/installations/${installationId}`, { headers: appHeaders(mintAppJwt(cfg)) });
    if (!res.ok) return null;
    const j: any = await res.json().catch(() => ({}));
    return j?.id ? { id: Number(j.id), accountLogin: String(j.account?.login || '') } : null;
}

export interface InstallationRepo { fullName: string; defaultBranch: string; private: boolean }

/** The repositories the tenant granted this installation (the whitelist they chose on GitHub). */
export async function listInstallationRepos(cfg: GitHubAppConfig, installationId: number): Promise<InstallationRepo[]> {
    const { token } = await mintInstallationToken(cfg, installationId, { permissions: { metadata: 'read' } });
    const out: InstallationRepo[] = [];
    for (let page = 1; page <= 5; page++) {
        const res = await fetch(`${apiUrl()}/installation/repositories?per_page=100&page=${page}`, { headers: appHeaders(token) });
        if (!res.ok) throw new Error(`could not list the installation's repositories (${res.status})`);
        const j: any = await res.json().catch(() => ({}));
        const items: any[] = Array.isArray(j.repositories) ? j.repositories : [];
        for (const r of items) out.push({ fullName: String(r.full_name), defaultBranch: String(r.default_branch || 'main'), private: !!r.private });
        if (items.length < 100) break;
    }
    return out;
}

/** Least-privilege permissions for a "read code + open PRs" agent (see research brief §2a). This is the token a pipeline
 *  step's sandbox gets — deliberately WITHOUT actions/deployments: code the agent wrote runs there, and it must never be
 *  able to start a deploy. */
export const LEAST_PRIV_PERMISSIONS = { contents: 'write', pull_requests: 'write', metadata: 'read' } as const;

/** What the CONTROL PLANE asks for when it runs a release (start the deploy workflow, read deployments, CI and commit
 *  statuses, open a revert or GitOps pull request). Minted per release action, scoped to the repositories involved, never
 *  handed to a sandbox. An installation that has not accepted these yet gets a clear "grant the new permissions" message. */
export const DEPLOY_PERMISSIONS = { actions: 'write', deployments: 'write', checks: 'read', statuses: 'read', contents: 'write', pull_requests: 'write', metadata: 'read' } as const;

/** Everything the GitHub App requests at installation (scripts/github-app-setup.mjs registers exactly this). */
export const APP_PERMISSIONS = { contents: 'write', pull_requests: 'write', metadata: 'read', email_addresses: 'read', actions: 'write', deployments: 'write', checks: 'read', statuses: 'read', issues: 'read', administration: 'write', members: 'read' } as const;
export const APP_EVENTS = ['workflow_run', 'check_run', 'deployment', 'deployment_status', 'issues', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'issue_comment'] as const;

const b64url = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');

/** Mint the App-level JWT (RS256), valid ~9 min, to authenticate AS the App. */
export function mintAppJwt(cfg: GitHubAppConfig, nowMs = Date.now()): string {
    const nowSec = Math.floor(nowMs / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const payload = { iat: nowSec - 60, exp: nowSec + 9 * 60, iss: cfg.appId };
    const signingInput = `${b64url(header)}.${b64url(payload)}`;
    const sig = crypto.sign('RSA-SHA256', Buffer.from(signingInput), cfg.privateKeyPem).toString('base64url');
    return `${signingInput}.${sig}`;
}

/** Exchange the App JWT for a short-lived installation token (~1h), optionally DOWN-scoped to specific repos
 *  + least-privilege permissions. This token is what the sandbox uses to clone + push — never a user token. */
export async function mintInstallationToken(
    cfg: GitHubAppConfig,
    installationId: number,
    opts?: { repositories?: string[]; permissions?: Record<string, string> },
): Promise<{ token: string; expiresAt: string }> {
    const jwt = mintAppJwt(cfg);
    const body: Record<string, unknown> = {};
    if (opts?.repositories) body.repositories = opts.repositories;
    body.permissions = opts?.permissions ?? LEAST_PRIV_PERMISSIONS;
    const res = await fetch(`${apiUrl()}/app/installations/${installationId}/access_tokens`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${jwt}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
            'User-Agent': 'aidlc-platform',
        },
        body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`installation token exchange failed: ${res.status} ${await res.text().catch(() => '')}`);
    const j: any = await res.json();
    return { token: String(j.token), expiresAt: String(j.expires_at) };
}

/** Verify an inbound webhook's X-Hub-Signature-256 HMAC (constant-time). Reject anything that doesn't match. */
export function verifyWebhookSignature(secret: string, rawBody: string | Buffer, signatureHeader?: string): boolean {
    if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const a = Buffer.from(signatureHeader);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** THE multi-tenant security rule: resolve a webhook/event to its tenant via the installation WE recorded —
 *  never trust the payload's claimed owner. Returns null if we don't own that installation (reject the event). */
export async function tenantForInstallation(store: DataStore, installationId: number): Promise<string | null> {
    const inst = await store.getInstallationByGh(installationId);
    return inst?.tenantId ?? null;
}
