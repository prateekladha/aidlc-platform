// The GitHub calls a release needs, made from the CONTROL PLANE with a short-lived installation token (never from a
// step's sandbox: the token that can start a deploy never reaches code the agent wrote). Every response is data:
// nothing GitHub returns is ever treated as an instruction.

export const DEPLOY_PERMISSION_NAMES = 'Actions: read and write, Deployments: read and write, Checks: read, Commit statuses: read';

/** The installation has not accepted the permissions a release needs. The message says what to do. */
export class GithubPermissionError extends Error {}
export const grantMessage = (what: string): string =>
    `Sliploop cannot ${what}: the GitHub App on this repository has not been granted the release permissions yet (${DEPLOY_PERMISSION_NAMES}). Grant the new permissions in GitHub — an owner of the GitHub account accepts them under Settings → Applications → Installed GitHub Apps → Sliploop → Review request — then retry.`;

const NO_ACCESS = /resource not accessible by integration|permissions requested are not granted|must have admin rights|not accessible by personal access token/i;

export interface RunInfo { id: number; status: string; conclusion: string | null; url: string; headSha: string; createdAt: string }
export interface DeploymentInfo { id: number; state: string | null; url: string; envUrl?: string; logUrl?: string; environment: string; createdAt: string }

export class DeployGitHub {
    constructor(private readonly o: { api: string; token: string; repo: string; fetch?: typeof fetch }) {}
    get repo(): string { return this.o.repo; }

    async call(method: string, path: string, body?: unknown, what = 'reach GitHub'): Promise<any> {
        const url = path.startsWith('__ABS__') ? path.slice(7) : `${this.o.api.replace(/\/+$/, '')}${path}`;
        const r = await (this.o.fetch || fetch)(url, { method, headers: { Authorization: `Bearer ${this.o.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json', 'User-Agent': 'sliploop' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
        if (r.status === 204) return null;
        const text = await r.text();
        let j: any = null; try { j = text ? JSON.parse(text) : null; } catch { j = { raw: text.slice(0, 2000) }; }
        if (!r.ok) {
            const msg = String(j?.message || `GitHub answered ${r.status}`).slice(0, 300);
            if ((r.status === 403 || r.status === 404 || r.status === 422) && NO_ACCESS.test(msg)) throw new GithubPermissionError(grantMessage(what));
            throw Object.assign(new Error(`GitHub: ${msg}`), { status: r.status });
        }
        if (Array.isArray(j?.errors) && j.errors.length && j.data !== undefined) {
            const msg = String(j.errors[0]?.message || 'GitHub refused the request');
            if (NO_ACCESS.test(msg)) throw new GithubPermissionError(grantMessage(what));
            throw new Error(`GitHub: ${msg}`);
        }
        return j;
    }
    private base(repo?: string): string { return `/repos/${repo || this.o.repo}`; }

    /** The pull request: is it merged, by whom, at which commit. */
    async pull(n: number, repo?: string): Promise<{ merged: boolean; mergeSha: string | null; mergedBy: string | null; mergedAt: string | null; headSha: string; baseRef: string; nodeId: string; state: string; url: string }> {
        const p = await this.call('GET', `${this.base(repo)}/pulls/${n}`, undefined, 'read the pull request');
        return { merged: !!p?.merged, mergeSha: p?.merge_commit_sha || null, mergedBy: p?.merged_by?.login || null, mergedAt: p?.merged_at || null, headSha: String(p?.head?.sha || ''), baseRef: String(p?.base?.ref || ''), nodeId: String(p?.node_id || ''), state: String(p?.state || ''), url: String(p?.html_url || '') };
    }
    async commitParents(sha: string): Promise<string[]> {
        const c = await this.call('GET', `${this.base()}/commits/${encodeURIComponent(sha)}`, undefined, 'read the commit');
        return Array.isArray(c?.parents) ? c.parents.map((x: any) => String(x.sha)) : [];
    }
    /** Files a commit range changed, with the size of the change. */
    async compare(from: string, to: string): Promise<{ files: Array<{ filename: string; status: string; additions: number; deletions: number }>; additions: number; deletions: number }> {
        const c = await this.call('GET', `${this.base()}/compare/${encodeURIComponent(from)}...${encodeURIComponent(to)}`, undefined, 'compare commits');
        const files = (Array.isArray(c?.files) ? c.files : []).map((f: any) => ({ filename: String(f.filename || ''), status: String(f.status || ''), additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0 }));
        return { files, additions: files.reduce((n: number, f: any) => n + f.additions, 0), deletions: files.reduce((n: number, f: any) => n + f.deletions, 0) };
    }
    /** GitHub Actions on one commit: the newest run of each workflow. */
    async ciOn(sha: string): Promise<{ state: 'passing' | 'failing' | 'running' | 'none'; failing: string[] }> {
        const runs: any[] = (await this.call('GET', `${this.base()}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=50`, undefined, 'read CI'))?.workflow_runs || [];
        const latest = new Map<string, any>(); for (const r of runs) { const k = String(r.workflow_id ?? r.name); const was = latest.get(k); if (!was || String(r.created_at) > String(was.created_at)) latest.set(k, r); }
        const list = [...latest.values()].filter((r) => String(r.event) !== 'workflow_dispatch');   // a deploy run is not CI
        const failing = list.filter((r) => r.status === 'completed' && ['failure', 'timed_out', 'startup_failure'].includes(String(r.conclusion))).map((r) => String(r.name || 'workflow'));
        return { state: !list.length ? 'none' : failing.length ? 'failing' : list.some((r) => r.status !== 'completed') ? 'running' : 'passing', failing };
    }

    // ── workflow targets ──
    /** Start the deploy workflow. GitHub returns the new run's id when asked (return_run_details); older servers answer 204. */
    async dispatch(file: string, ref: string, inputs: Record<string, string>): Promise<{ runId?: number; runUrl?: string }> {
        const j = await this.call('POST', `${this.base()}/actions/workflows/${encodeURIComponent(file)}/dispatches`, { ref, inputs, return_run_details: true }, 'start the deploy workflow');
        const id = Number(j?.workflow_run_id) || undefined;
        return { runId: id, runUrl: j?.html_url ? String(j.html_url) : undefined };
    }
    /** The run a dispatch started, when GitHub did not say: the newest workflow_dispatch run of that file since the dispatch. */
    async findDispatchedRun(file: string, sinceIso: string, sha?: string): Promise<RunInfo | null> {
        const since = new Date(Date.parse(sinceIso) - 60_000).toISOString();
        const j = await this.call('GET', `${this.base()}/actions/workflows/${encodeURIComponent(file)}/runs?event=workflow_dispatch&per_page=20&created=${encodeURIComponent(`>=${since}`)}`, undefined, 'read the deploy workflow runs');
        const runs: any[] = (j?.workflow_runs || []).filter((r: any) => String(r.created_at) >= since).sort((a: any, b: any) => (String(a.created_at) < String(b.created_at) ? -1 : 1));
        // Only a run that names this commit (its run-name / title, or its head) — never "the oldest one since": another release's
        // run, or one someone started by hand, must not be credited to this one. Without a match, keep waiting.
        const pick = runs.find((r) => sha && (String(r.display_title || '').includes(sha.slice(0, 7)) || String(r.head_sha) === sha)) || (sha ? undefined : runs[0]);
        return pick ? toRun(pick) : null;
    }
    async run(id: number): Promise<RunInfo> { return toRun(await this.call('GET', `${this.base()}/actions/runs/${id}`, undefined, 'read the deploy workflow run')); }

    // ── push targets: the platform reports a GitHub deployment for the merge commit ──
    async latestDeployment(sha: string, environment: string): Promise<DeploymentInfo | null> {
        const list: any[] = (await this.call('GET', `${this.base()}/deployments?sha=${encodeURIComponent(sha)}&environment=${encodeURIComponent(environment)}&per_page=10`, undefined, 'read deployments')) || [];
        const d = [...list].sort((a, b) => (String(a.created_at) < String(b.created_at) ? 1 : -1))[0];
        if (!d) return null;
        const st: any[] = (await this.call('GET', `${this.base()}/deployments/${d.id}/statuses?per_page=10`, undefined, 'read deployment statuses')) || [];
        const s = [...st].sort((a, b) => (String(a.created_at) < String(b.created_at) ? 1 : -1))[0];
        return { id: Number(d.id), state: s ? String(s.state) : null, url: String(d.url || ''), envUrl: s?.environment_url || undefined, logUrl: s?.log_url || s?.target_url || undefined, environment: String(d.environment || environment), createdAt: String(d.created_at || '') };
    }
    /** Commit statuses on the merge commit (some platforms report there instead of as deployments). */
    async combinedStatus(sha: string): Promise<{ state: string; statuses: Array<{ context: string; state: string; url?: string }> }> {
        const j = await this.call('GET', `${this.base()}/commits/${encodeURIComponent(sha)}/status`, undefined, 'read commit statuses');
        return { state: String(j?.state || 'pending'), statuses: (j?.statuses || []).map((s: any) => ({ context: String(s.context || ''), state: String(s.state || ''), url: s.target_url || undefined })) };
    }

    // ── gitops and rollbacks ──
    async file(path: string, ref: string, repo?: string): Promise<{ text: string; sha: string } | null> {
        try {
            const j = await this.call('GET', `${this.base(repo)}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`, undefined, 'read the repository');
            if (!j || Array.isArray(j) || typeof j.content !== 'string') return null;
            return { text: Buffer.from(j.content, 'base64').toString('utf8'), sha: String(j.sha) };
        } catch (e: any) { if (e?.status === 404) return null; throw e; }
    }
    async dir(path: string, repo?: string): Promise<Array<{ name: string; path: string; type: string }>> {
        try { const j = await this.call('GET', `${this.base(repo)}/contents/${path.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`, undefined, 'read the repository'); return Array.isArray(j) ? j.map((x: any) => ({ name: String(x.name), path: String(x.path), type: String(x.type) })) : []; }
        catch (e: any) { if (e?.status === 404) return []; throw e; }
    }
    async branchHead(branch: string, repo?: string): Promise<string> {
        const j = await this.call('GET', `${this.base(repo)}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, undefined, 'read the branch');
        return String(j?.object?.sha || '');
    }
    async createBranch(name: string, fromSha: string, repo?: string): Promise<void> {
        await this.call('POST', `${this.base(repo)}/git/refs`, { ref: `refs/heads/${name}`, sha: fromSha }, 'create a branch');
    }
    async putFile(path: string, text: string, sha: string, branch: string, message: string, repo?: string): Promise<void> {
        await this.call('PUT', `${this.base(repo)}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, { message, content: Buffer.from(text, 'utf8').toString('base64'), sha, branch }, 'write the manifest');
    }
    async openPull(head: string, base: string, title: string, body: string, repo?: string): Promise<{ number: number; url: string; nodeId: string }> {
        const j = await this.call('POST', `${this.base(repo)}/pulls`, { head, base, title, body }, 'open a pull request');
        return { number: Number(j?.number), url: String(j?.html_url || ''), nodeId: String(j?.node_id || '') };
    }
    async mergePull(n: number, repo?: string): Promise<boolean> {
        const j = await this.call('PUT', `${this.base(repo)}/pulls/${n}/merge`, { merge_method: 'squash' }, 'merge the pull request');
        return !!j?.merged;
    }
    /** GitHub's own "Revert" button: a new pull request that reverts a merged one. */
    async revertPull(nodeId: string, title: string, body: string): Promise<{ url: string; number: number }> {
        const api = this.o.api.replace(/\/+$/, '');
        const gql = /\/api\/v3$/.test(api) ? `__ABS__${api.replace(/\/api\/v3$/, '/api/graphql')}` : '/graphql';
        const j = await this.call('POST', gql, { query: 'mutation($id:ID!,$t:String,$b:String){revertPullRequest(input:{pullRequestId:$id,title:$t,body:$b}){revertPullRequest{url number}}}', variables: { id: nodeId, t: title, b: body } }, 'open a revert pull request');
        const pr = j?.data?.revertPullRequest?.revertPullRequest;
        if (!pr?.url) throw new Error('GitHub did not open the revert pull request');
        return { url: String(pr.url), number: Number(pr.number) };
    }
}

function toRun(r: any): RunInfo {
    return { id: Number(r?.id), status: String(r?.status || ''), conclusion: r?.conclusion == null ? null : String(r.conclusion), url: String(r?.html_url || ''), headSha: String(r?.head_sha || ''), createdAt: String(r?.created_at || '') };
}

/** A pull-request address → its repository and number. */
export function prRef(url: unknown): { fullName: string; number: number } | null {
    const m = /^https?:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(String(url || ''));
    return m ? { fullName: m[1], number: Number(m[2]) } : null;
}
