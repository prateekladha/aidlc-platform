// The release verifier — a SEPARATE check, not the agent that did the work and not the pipeline that deployed it.
// It looks at what is observable from outside: did the deploy run/deployment succeed, does the health URL answer, do
// the smoke endpoints return what they should, and (optionally) did Sentry see more errors in this release than in
// the previous one. Thin data is "inconclusive", never a silent pass. Responses are data: only status codes and
// counts are read from them.

import { assertPublicUrlCore, pinnedFetch } from '../net/public-url';
import type { CheckResult, DeployConfig, Verdict, Verification } from './types';

export interface VerifyInput {
    /** true = the deploy run/deployment reported success; false = it failed; null = nothing to observe (e.g. GitOps). */
    deployOk: boolean | null;
    deployDetail: string;
    config: Pick<DeployConfig, 'healthUrl' | 'smoke' | 'sentry'>;
    /** the change's own endpoints: paths on `liveBase` (the environment's origin), each with a status and maybe a body fragment */
    liveChecks?: Array<{ path: string; expect: number; contains?: string }>;
    liveBase?: string | null;
    /** a final check (the window is over) or an early one (only a failure is decisive) */
    final: boolean;
    sentry?: { token: string | null; release: string; previous?: string | null };
    fetch?: typeof fetch;
    now?: () => number;
}

async function probe(url: string, expect: number, name: string, f: typeof fetch, contains?: string): Promise<CheckResult> {
    let u: URL;
    try { u = await assertPublicUrlCore(url, name); }
    catch (e: any) { return { name, ok: null, detail: `not checked — ${String(e?.message || e)}` }; }
    try {
        const r = await f(u, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: { 'User-Agent': 'sliploop-verifier' } });
        if (r.status !== expect) { try { await r.body?.cancel(); } catch { /* not needed */ } return { name, ok: false, detail: `${u.host}${u.pathname} → HTTP ${r.status}, expected ${expect}` }; }
        if (!contains) { try { await r.body?.cancel(); } catch { /* not needed */ } return { name, ok: true, detail: `${u.host}${u.pathname} → HTTP ${r.status}` }; }
        // A body fragment only the real endpoint returns: a site that answers every path with its home page (200) must not pass.
        const body = (await r.text().catch(() => '')).slice(0, 64 * 1024);
        return body.includes(contains) ? { name, ok: true, detail: `${u.host}${u.pathname} → HTTP ${r.status}, response as expected` }
            : { name, ok: false, detail: `${u.host}${u.pathname} → HTTP ${r.status}, but the response is not the endpoint's (expected it to contain ${JSON.stringify(contains.slice(0, 40))}) — is the change in the app the site serves?` };
    } catch (e: any) { return { name, ok: false, detail: `${u.host}${u.pathname} did not answer (${String(e?.cause?.code || e?.name || e?.message || e).slice(0, 80)})` }; }
}

/** Sentry: new issues first seen in this release vs the previous release. Optional; any problem is "inconclusive". */
async function sentryCheck(cfg: NonNullable<DeployConfig['sentry']>, s: NonNullable<VerifyInput['sentry']>, f: typeof fetch): Promise<CheckResult> {
    const name = 'Sentry: new errors vs the previous release';
    if (!s.token) return { name, ok: null, detail: `not checked — the workspace secret ${cfg.tokenSecret} is not set` };
    const base = (cfg.baseUrl || 'https://sentry.io').replace(/\/+$/, '');
    const one = async (version: string): Promise<number | null> => {
        try {
            const u = await assertPublicUrlCore(`${base}/api/0/organizations/${encodeURIComponent(cfg.org)}/releases/${encodeURIComponent(version)}/`, 'the Sentry URL');
            const r = await f(u, { headers: { Authorization: `Bearer ${s.token}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
            if (!r.ok) return null;
            const j: any = await r.json().catch(() => null);
            const n = Number(j?.newGroups);
            return Number.isFinite(n) ? n : null;
        } catch { return null; }
    };
    const now = await one(s.release);
    const prev = s.previous ? await one(s.previous) : null;
    if (now == null) return { name, ok: null, detail: 'Sentry has no data for this release yet' };
    if (prev == null) return { name, ok: null, detail: `${now} new issue(s) in this release; no previous release to compare with` };
    const worse = now > Math.max(prev * 2, prev + 5);
    return { name, ok: !worse, detail: `${now} new issue(s) in this release vs ${prev} in the previous one${worse ? ' — more than twice as many' : ''}` };
}

export async function verifyRelease(i: VerifyInput): Promise<Verification> {
    const f = i.fetch || (pinnedFetch as unknown as typeof fetch);
    const checks: CheckResult[] = [{ name: 'Deploy run', ok: i.deployOk, detail: i.deployDetail }];
    if (i.config.healthUrl) checks.push(await probe(i.config.healthUrl, 200, 'the health URL', f));
    for (const x of i.config.smoke || []) checks.push(await probe(x.url, x.expect, `smoke ${x.url}`.slice(0, 120), f));
    for (const x of i.liveChecks || []) {
        const name = `this change: GET ${x.path}`.slice(0, 120);
        if (!i.liveBase) { checks.push({ name, ok: null, detail: 'not checked — no address is known for this environment (add a health URL)' }); continue; }
        checks.push(await probe(new URL(x.path, i.liveBase).toString(), x.expect, name, f, x.contains));
    }
    if (i.final && i.config.sentry && i.sentry) checks.push(await sentryCheck(i.config.sentry, i.sentry, f));
    const live = checks.slice(1);
    let verdict: Verdict;
    if (checks.some((c) => c.ok === false)) verdict = 'fail';
    // Passing needs evidence from outside the pipeline: at least one health/smoke check that really ran and passed,
    // and nothing that could not be checked.
    // An unknown deploy outcome (no deployment reported, a GitOps sync we cannot see) is never a pass: a health URL still
    // served by the old version would answer just the same.
    else if (!live.length || live.some((c) => c.ok === null) || i.deployOk === null) verdict = 'inconclusive';
    else verdict = 'pass';
    if (!live.length) checks.push({ name: 'Health checks', ok: null, detail: 'no health URL or smoke endpoint is configured for this repository — add one in Settings → Repositories → Deploy to verify releases' });
    return { verdict, checks, at: new Date((i.now || Date.now)()).toISOString(), final: i.final, by: 'sliploop-verifier' };
}
