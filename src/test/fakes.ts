// Local fakes for the outside systems the platform talks to — GitHub (web + API) and Google's token
// endpoint. Used by the test suite and by the offline demo (src/dev/demo.ts). Never loaded in production.

import http from 'node:http';

export const listen = (s: http.Server, port = 0): Promise<number> => new Promise((r) => s.listen(port, '127.0.0.1', () => r((s.address() as any).port)));
export const readBody = async (req: http.IncomingMessage): Promise<string> => { const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); return Buffer.concat(c).toString('utf8'); };

export interface FakeIdp {
    port: number; close(): void;
    google: { email: string; verified: boolean; aud?: string; nonce?: string; given?: string; family?: string; name?: string };
    github: { name?: string | null; login: string; emails: Array<{ email: string; primary: boolean; verified: boolean }>; installations: number[]; readOnlyRepos?: string[]; orgRole?: 'admin' | 'member' | null; membersCanCreate?: boolean };
    app: { installations: Record<number, { account: string; repos: Array<{ full_name: string; default_branch: string }> }> };
    tokenRequests: Array<{ installationId: number; body: any }>;
    /** Pull requests ('owner/name#n'), and every call made to them (comments, merges, state changes). */
    pulls: Record<string, { draft: boolean; merged: boolean; state: 'open' | 'closed'; node_id: string; mergeBlocked?: string; headRef?: string; author?: { login: string; type: string }; headSha?: string; mergedSha?: string; baseSha?: string; baseRef?: string }>;
    /** compare/<base>...<sha> → the files GitHub reports for that commit, keyed by sha */
    compareFiles: Record<string, any[]>;
    prCalls: Array<{ method: string; path: string; body: any }>;
    reviewComments: Record<number, Array<{ path: string; line: number; body: string }>>;
    createdRepos: any[]; denyRepoCreate: boolean;
    /** GitHub Actions on pull requests: per run conclusion ('failure' | 'success' | null = still running). */
    ci?: { conclusion: string | null; log?: string };
    lastGoogleNonce?: string;
    appCallback?: string;      // where the fake 'install the app' page sends the browser back to
}
export async function startFakeIdp(port = 0): Promise<FakeIdp> {
    const st: FakeIdp = {
        port: 0, close() { /* set below */ },
        google: { email: 'ada@example.test', verified: true },
        github: { login: 'ada', emails: [{ email: 'ada@example.test', primary: true, verified: true }], installations: [4242] },
        app: { installations: { 4242: { account: 'acme', repos: [{ full_name: 'acme/app', default_branch: 'trunk' }, { full_name: 'acme/site', default_branch: 'main' }] } } },
        tokenRequests: [], createdRepos: [], denyRepoCreate: false, pulls: {}, prCalls: [], reviewComments: {}, compareFiles: {},
    };
    const json = (res: http.ServerResponse, code: number, o: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const srv = http.createServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://x'); const p = u.pathname; const raw = await readBody(req);
        // Browser-facing pages (used by the local demo): "approve" instantly and bounce back like the real provider.
        const bounce = (to: string, q: Record<string, string>) => { res.writeHead(302, { Location: `${to}?${new URLSearchParams(q)}` }); res.end(); };
        if (p === '/google/auth') { st.lastGoogleNonce = u.searchParams.get('nonce') || undefined; return bounce(u.searchParams.get('redirect_uri')!, { code: 'ok', state: u.searchParams.get('state') || '' }); }
        if (p === '/login/oauth/authorize') return bounce(u.searchParams.get('redirect_uri')!, { code: 'ok', state: u.searchParams.get('state') || '' });
        if (/^\/apps\/[^/]+\/installations\/new$/.test(p) && st.appCallback) return bounce(st.appCallback, { code: 'ok', installation_id: String(st.github.installations[0]), setup_action: 'install', state: u.searchParams.get('state') || '' });
        if (p === '/google/token') {
            const claims = { iss: 'https://accounts.google.com', aud: st.google.aud || 'google-client', exp: Math.floor(Date.now() / 1000) + 300, email: st.google.email, email_verified: st.google.verified, name: st.google.name || 'Ada L', ...(st.google.given ? { given_name: st.google.given, family_name: st.google.family } : {}), nonce: st.google.nonce ?? st.lastGoogleNonce };
            return json(res, 200, { id_token: `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y` });
        }
        if (p === '/login/oauth/access_token') return json(res, 200, JSON.parse(raw).code === 'bad' ? { error: 'bad_verification_code' } : { access_token: 'ghu_usertoken' });
        if (p === '/user') return json(res, 200, { login: st.github.login, name: st.github.name === undefined ? 'Ada L' : st.github.name, id: (st.github as any).id ?? 1 });
        if (p === '/user/emails') return json(res, 200, st.github.emails);
        // Pull requests and their CI (Actions API)
        const pr = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(p);
        if (pr && req.method === 'GET' && !st.pulls[`${pr[1]}#${pr[2]}`]) return json(res, 200, { number: Number(pr[2]), head: { sha: 'abc123def4567890' }, base: { ref: 'main' } });
        const runs = /^\/repos\/([^/]+\/[^/]+)\/actions\/runs$/.exec(p);
        if (runs) { const c = st.ci; return json(res, 200, { workflow_runs: c ? [{ id: 777, workflow_id: 1, name: 'CI', status: c.conclusion === null ? 'in_progress' : 'completed', conclusion: c.conclusion, created_at: '2026-12-15T06:52:16Z', html_url: `https://github.com/${runs[1]}/actions/runs/777` }] : [] }); }
        if (/^\/repos\/[^/]+\/[^/]+\/actions\/runs\/777\/jobs$/.test(p)) return json(res, 200, { jobs: [{ id: 888, name: 'build', conclusion: 'failure', steps: [{ name: 'Checkout', conclusion: 'success' }, { name: 'Backend tests', conclusion: 'failure' }] }] });
        if (/^\/repos\/[^/]+\/[^/]+\/actions\/jobs\/888\/logs$/.test(p)) { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(st.ci?.log || ''); }
        const mem = /^\/user\/memberships\/orgs\/([^/]+)$/.exec(p);
        if (mem) { const role = st.github.orgRole === undefined ? 'admin' : st.github.orgRole; return role && mem[1] !== st.github.login ? json(res, 200, { state: 'active', role, organization: { login: mem[1] } }) : json(res, 404, { message: 'Not Found' }); }
        const og = /^\/orgs\/([^/]+)$/.exec(p);
        if (og && req.method === 'GET') return json(res, 200, { login: og[1], type: 'Organization', ...(st.github.membersCanCreate === undefined ? {} : { members_can_create_repositories: st.github.membersCanCreate, members_can_create_private_repositories: st.github.membersCanCreate, members_can_create_public_repositories: false }) });
        if (p === '/user/installations') return json(res, 200, { installations: st.github.installations.map((id) => ({ id })) });
        const ur = /^\/user\/installations\/(\d+)\/repositories$/.exec(p);
        if (ur) {   // what the signed-in GitHub user can do on each repository of that installation
            if (!st.github.installations.includes(Number(ur[1]))) return json(res, 404, {});
            const ro = new Set(st.github.readOnlyRepos || []);
            return json(res, 200, { repositories: (st.app.installations[Number(ur[1])]?.repos || []).map((r: any) => ({ full_name: r.full_name, permissions: { pull: true, push: !ro.has(r.full_name), admin: false } })) });
        }
        const inst = /^\/app\/installations\/(\d+)$/.exec(p);
        if (inst) { const i = st.app.installations[Number(inst[1])]; return i ? json(res, 200, { id: Number(inst[1]), account: { login: i.account } }) : json(res, 404, {}); }
        // Pull requests: read, mark ready (GraphQL), merge, close/reopen, comment.
        const cmp = /^\/repos\/[^/]+\/[^/]+\/compare\/([^.]+)\.\.\.(.+)$/.exec(p);
        if (cmp) { const a = decodeURIComponent(cmp[1]), b = decodeURIComponent(cmp[2]); return json(res, 200, { files: st.compareFiles[`${a}...${b}`] || st.compareFiles[b] || [], merge_base_commit: { sha: (st as any).mergeBase?.[`${a}...${b}`] || a } }); }
        const upd = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/update-branch$/.exec(p);
        if (upd && req.method === 'PUT') { const cur = st.pulls[`${upd[1]}#${upd[2]}`]; if (!cur) return json(res, 404, {}); cur.headSha = `${cur.headSha || 'h3ad'}-upd`; st.prCalls.push({ method: 'PUT', path: p, body: JSON.parse(raw || '{}') }); return json(res, 202, { message: 'Updating pull request branch.' }); }
        const rc = /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/reviews\/(\d+)\/comments$/.exec(p);
        if (rc) return json(res, 200, st.reviewComments[Number(rc[1])] || []);
        const prm = /^\/repos\/([^/]+\/[^/]+)\/(pulls|issues)\/(\d+)(\/merge|\/comments)?$/.exec(p);
        if (prm || p === '/graphql') {
            const body = JSON.parse(raw || '{}'); st.prCalls.push({ method: req.method || 'GET', path: p, body });
            if (p === '/graphql') { const hit = Object.values(st.pulls).find((x) => x.node_id === body.variables?.id); if (hit) hit.draft = false; return json(res, 200, { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } }); }
            const key = `${prm![1]}#${prm![3]}`, cur = st.pulls[key];
            if (prm![4] === '/comments') return json(res, 201, { id: st.prCalls.length });
            if (!cur) return json(res, 404, { message: 'Not Found' });
            if (prm![4] === '/merge') {
                if (cur.draft) return json(res, 405, { message: 'Pull Request is still a draft' });
                if (cur.mergeBlocked) return json(res, 405, { message: cur.mergeBlocked });
                cur.merged = true; cur.state = 'closed'; cur.mergedSha = body.sha; return json(res, 200, { merged: true, sha: 'm3rg3' });
            }
            if (req.method === 'PATCH') { if (body.state) cur.state = body.state; return json(res, 200, { state: cur.state }); }
            return json(res, 200, { number: Number(prm![3]), draft: cur.draft, merged: cur.merged, state: cur.state, node_id: cur.node_id, head: { sha: cur.headSha || 'h3ad', ref: cur.headRef }, base: { sha: cur.baseSha || 'base-now', ref: cur.baseRef || 'main' }, user: cur.author });
        }
        const tok = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p);
        if (tok) { st.tokenRequests.push({ installationId: Number(tok[1]), body: JSON.parse(raw || '{}') }); return json(res, 201, { token: `ghs_installation_${tok[1]}_SECRET`, expires_at: new Date(Date.now() + 3600e3).toISOString() }); }
        if (p === '/installation/repositories') {
            const id = Number(/ghs_installation_(\d+)_/.exec(String(req.headers.authorization))?.[1]);
            return json(res, 200, { repositories: st.app.installations[id]?.repos || [] });
        }
        const mk = /^\/orgs\/([^/]+)\/repos$/.exec(p) || (p === '/user/repos' ? ['', st.github.login] : null);
        if (mk && req.method === 'POST') {
            const b = JSON.parse(raw || '{}');
            if (st.denyRepoCreate) return json(res, 403, { message: 'Resource not accessible by integration' });
            if (!/^[A-Za-z0-9._-]+$/.test(b.name || '')) return json(res, 422, { message: 'Repository creation failed.', errors: [{ message: 'name is invalid' }] });
            st.createdRepos.push({ owner: mk[1], ...b });
            return json(res, 201, { full_name: `${mk[1]}/${b.name}`, default_branch: 'main', private: !!b.private, html_url: `https://github.com/${mk[1]}/${b.name}` });
        }
        json(res, 404, { error: `fake idp: no route ${p}` });
    });
    st.port = await listen(srv, port); st.close = () => srv.close();
    return st;
}

