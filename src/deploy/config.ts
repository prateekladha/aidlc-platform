// Per-repository deploy configuration (Settings → Repositories → Deploy): how a merged change reaches production in
// THIS repository, how it is verified, and who authorises it. Stored per repository, per workspace.

import { assertPublicUrlCore } from '../net/public-url';
import type { DeployConfig, DeployTarget } from './types';
export type { DeployConfig } from './types';
import type { DeployGitHub } from './github';

export const DEPLOY_DOC = 'deploy_config';   // key = repository id

const TARGETS: DeployTarget[] = ['push', 'workflow', 'gitops', 'none'];
const FILE = /^[A-Za-z0-9._-]{1,100}\.ya?ml$/;
const INPUT = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const PATH = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._\/-]{1,300}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,200}$/;

export class DeployConfigError extends Error {}
const bad = (m: string): never => { throw new DeployConfigError(m); };
const s = (v: unknown, n = 300): string => (typeof v === 'string' ? v.trim().slice(0, n) : '');

/** Validate what a person saved. URLs the control plane will fetch are checked against the private-address guard now
 *  (and again on every use). Throws DeployConfigError with a message for the person. */
export async function cleanDeployConfig(input: any, groupIds: string[]): Promise<DeployConfig> {
    const target = s(input?.target, 20) as DeployTarget;
    if (!TARGETS.includes(target)) bad('choose how this repository deploys: push, workflow, gitops or none');
    const out: DeployConfig = { target, environments: ['production'], smoke: [], windowMinutes: 15, measureDays: 7, approverGroups: [] };
    if (target === 'workflow') {
        const file = s(input?.workflow?.file, 100).replace(/^\.github\/workflows\//, '');
        if (!FILE.test(file)) bad('name the deploy workflow file, e.g. deploy.yml (it must have a workflow_dispatch trigger)');
        const ref = s(input?.workflow?.ref, 200), shaInput = s(input?.workflow?.shaInput, 64) || 'sha', envInput = input?.workflow?.envInput === '' ? '' : (s(input?.workflow?.envInput, 64) || 'environment');
        if (ref && !BRANCH.test(ref)) bad('the workflow ref must be a branch name');
        if (!INPUT.test(shaInput) || (envInput && !INPUT.test(envInput))) bad('workflow input names may use letters, digits, - and _');
        out.workflow = { file, ...(ref ? { ref } : {}), shaInput, envInput };
    }
    if (target === 'gitops') {
        const repo = s(input?.gitops?.repo, 150), path = s(input?.gitops?.path, 300), stagingPath = s(input?.gitops?.stagingPath, 300), branch = s(input?.gitops?.branch, 200), pattern = s(input?.gitops?.pattern, 200);
        if (!REPO.test(repo)) bad('name the manifests repository as owner/name');
        if (!PATH.test(path) || (stagingPath && !PATH.test(stagingPath))) bad('give the path of the file that holds the released version');
        if (branch && !BRANCH.test(branch)) bad('the manifests branch must be a branch name');
        // A literal marker, not a regular expression: a pattern typed by one workspace runs on the shared server, so it must
        // not be able to hang it. The version is the token right after the marker (letters, digits, . _ -).
        if (pattern && (pattern.length > 120 || /[\r\n]/.test(pattern))) bad('the version marker must be one line of up to 120 characters, e.g. tag: or image: ghcr.io/acme/app:');
        out.gitops = { repo, path, ...(stagingPath ? { stagingPath } : {}), ...(branch ? { branch } : {}), ...(pattern ? { pattern } : {}), autoMerge: input?.gitops?.autoMerge !== false };
    }
    const envs = Array.isArray(input?.environments) ? input.environments.map(String) : [];
    out.environments = envs.includes('staging') ? ['staging', 'production'] : ['production'];
    if (target === 'gitops' && out.environments.includes('staging') && !out.gitops?.stagingPath) bad('with a staging environment, give the file that holds the staging version too');
    const health = s(input?.healthUrl, 500);
    if (health) { await assertPublicUrlCore(health, 'the health URL').catch((e) => bad(String(e?.message || e))); out.healthUrl = health; }
    const sHealth = s(input?.stagingHealthUrl, 500);
    if (sHealth) { await assertPublicUrlCore(sHealth, 'the staging health URL').catch((e) => bad(String(e?.message || e))); out.stagingHealthUrl = sHealth; }
    const sSmoke = Array.isArray(input?.stagingSmoke) ? input.stagingSmoke : [];
    if (sSmoke.length > 5) bad('up to 5 staging smoke endpoints');
    for (const x of sSmoke) {
        const url = s(x?.url, 500), expect = Number(x?.expect ?? 200);
        if (!(Number.isInteger(expect) && expect >= 100 && expect <= 599)) bad('a smoke endpoint\'s expected status must be an HTTP status code');
        await assertPublicUrlCore(url, 'a staging smoke endpoint').catch((e) => bad(String(e?.message || e)));
        (out.stagingSmoke ||= []).push({ url, expect });
    }
    const smoke = Array.isArray(input?.smoke) ? input.smoke : [];
    if (smoke.length > 5) bad('up to 5 smoke endpoints');
    for (const x of smoke) {
        const url = s(x?.url, 500), expect = Number(x?.expect ?? 200);
        if (!url) continue;
        if (!(Number.isInteger(expect) && expect >= 100 && expect <= 599)) bad('a smoke endpoint\'s expected status must be an HTTP status code');
        await assertPublicUrlCore(url, 'a smoke endpoint').catch((e) => bad(String(e?.message || e)));
        out.smoke.push({ url, expect });
    }
    const win = input?.windowMinutes == null || input.windowMinutes === '' ? 15 : Number(input.windowMinutes);
    if (!(Number.isFinite(win) && win >= 0 && win <= 24 * 60)) bad('the verification window is 0 to 1440 minutes');
    out.windowMinutes = Math.round(win);
    const days = input?.measureDays == null || input.measureDays === '' ? 7 : Number(input.measureDays);
    if (!(Number.isFinite(days) && days >= 0 && days <= 90)) bad('the measurement window is 0 to 90 days');
    out.measureDays = days;
    const groups = Array.isArray(input?.approverGroups) ? [...new Set<string>(input.approverGroups.map(String))] : [];
    out.approverGroups = groups.filter((g) => groupIds.includes(g)).slice(0, 10);
    if (input?.sentry && (input.sentry.org || input.sentry.project)) {
        const org = s(input.sentry.org, 100), project = s(input.sentry.project, 100), tokenSecret = s(input.sentry.tokenSecret, 64) || 'SENTRY_TOKEN', baseUrl = s(input.sentry.baseUrl, 200);
        if (!/^[A-Za-z0-9._-]+$/.test(org) || !/^[A-Za-z0-9._-]+$/.test(project)) bad('Sentry organisation and project are slugs');
        if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(tokenSecret)) bad('the Sentry token is a workspace secret name, e.g. SENTRY_TOKEN');
        if (baseUrl) await assertPublicUrlCore(baseUrl, 'the Sentry URL').catch((e) => bad(String(e?.message || e)));
        out.sentry = { org, project, tokenSecret, ...(baseUrl ? { baseUrl } : {}) };
    }
    return out;
}

export interface Suggestion { target: DeployTarget; detail: string; workflow?: { file: string }; gitops?: { path: string } }

/** What the repository itself says about how it deploys — shown for a person to confirm, never applied by itself.
 *  File contents are only matched against fixed patterns; nothing in them is followed. */
export async function detectSuggestions(gh: DeployGitHub, ref: string): Promise<Suggestion[]> {
    const out: Suggestion[] = [];
    const wf = await gh.dir('.github/workflows').catch(() => []);
    for (const f of wf.filter((x) => x.type === 'file' && FILE.test(x.name)).slice(0, 30)) {
        const c = await gh.file(f.path, ref).catch(() => null);
        if (!c || !/^\s*workflow_dispatch\s*:?/m.test(c.text) && !/on:\s*\[[^\]]*workflow_dispatch/.test(c.text)) continue;
        const deployish = /deploy|release|publish|ship|prod/i.test(f.name) || /environment\s*:/.test(c.text);
        out.push({ target: 'workflow', workflow: { file: f.name }, detail: `${f.name} can be started by Sliploop (it has a workflow_dispatch trigger)${deployish ? ' and looks like a deploy' : ''}` });
    }
    out.sort((a, b) => Number(/deploy/.test(b.detail)) - Number(/deploy/.test(a.detail)));
    const root = await gh.dir('').catch(() => []);
    const has = (n: string) => root.some((x) => x.name === n);
    for (const [file, name] of [['vercel.json', 'Vercel'], ['netlify.toml', 'Netlify'], ['render.yaml', 'Render'], ['fly.toml', 'Fly.io'], ['app.yaml', 'App Engine'], ['Procfile', 'Heroku-style']] as const) {
        if (has(file)) out.push({ target: 'push', detail: `${file} found — ${name} deploys on merge to the default branch` });
    }
    for (const d of ['argocd', 'argo', 'flux', 'clusters', 'k8s', 'kustomize', 'helm', 'deploy']) {
        if (has(d)) out.push({ target: 'gitops', detail: `${d}/ found — a GitOps controller (Argo CD / Flux) may sync it`, gitops: { path: `${d}/` } });
    }
    return out.slice(0, 12);
}
