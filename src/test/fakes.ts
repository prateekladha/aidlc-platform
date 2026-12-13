// Local fakes for the outside systems the platform talks to — GitHub (web + API) and Google's token
// endpoint. Used by the test suite and by the offline demo (src/dev/demo.ts). Never loaded in production.

import http from 'node:http';

export const listen = (s: http.Server, port = 0): Promise<number> => new Promise((r) => s.listen(port, '127.0.0.1', () => r((s.address() as any).port)));
export const readBody = async (req: http.IncomingMessage): Promise<string> => { const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); return Buffer.concat(c).toString('utf8'); };

export interface FakeIdp {
    port: number; close(): void;
    google: { email: string; verified: boolean; aud?: string; nonce?: string };
    github: { login: string; emails: Array<{ email: string; primary: boolean; verified: boolean }>; installations: number[] };
    app: { installations: Record<number, { account: string; repos: Array<{ full_name: string; default_branch: string }> }> };
    tokenRequests: Array<{ installationId: number; body: any }>;
    lastGoogleNonce?: string;
    appCallback?: string;      // where the fake 'install the app' page sends the browser back to
}
export async function startFakeIdp(port = 0): Promise<FakeIdp> {
    const st: FakeIdp = {
        port: 0, close() { /* set below */ },
        google: { email: 'ada@example.test', verified: true },
        github: { login: 'ada', emails: [{ email: 'ada@example.test', primary: true, verified: true }], installations: [4242] },
        app: { installations: { 4242: { account: 'acme', repos: [{ full_name: 'acme/app', default_branch: 'trunk' }, { full_name: 'acme/site', default_branch: 'main' }] } } },
        tokenRequests: [],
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
            const claims = { iss: 'https://accounts.google.com', aud: st.google.aud || 'google-client', exp: Math.floor(Date.now() / 1000) + 300, email: st.google.email, email_verified: st.google.verified, name: 'Ada L', nonce: st.google.nonce ?? st.lastGoogleNonce };
            return json(res, 200, { id_token: `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y` });
        }
        if (p === '/login/oauth/access_token') return json(res, 200, JSON.parse(raw).code === 'bad' ? { error: 'bad_verification_code' } : { access_token: 'ghu_usertoken' });
        if (p === '/user') return json(res, 200, { login: st.github.login, name: 'Ada L', id: 1 });
        if (p === '/user/emails') return json(res, 200, st.github.emails);
        if (p === '/user/installations') return json(res, 200, { installations: st.github.installations.map((id) => ({ id })) });
        const inst = /^\/app\/installations\/(\d+)$/.exec(p);
        if (inst) { const i = st.app.installations[Number(inst[1])]; return i ? json(res, 200, { id: Number(inst[1]), account: { login: i.account } }) : json(res, 404, {}); }
        const tok = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p);
        if (tok) { st.tokenRequests.push({ installationId: Number(tok[1]), body: JSON.parse(raw || '{}') }); return json(res, 201, { token: `ghs_installation_${tok[1]}_SECRET`, expires_at: new Date(Date.now() + 3600e3).toISOString() }); }
        if (p === '/installation/repositories') {
            const id = Number(/ghs_installation_(\d+)_/.exec(String(req.headers.authorization))?.[1]);
            return json(res, 200, { repositories: st.app.installations[id]?.repos || [] });
        }
        json(res, 404, { error: `fake idp: no route ${p}` });
    });
    st.port = await listen(srv, port); st.close = () => srv.close();
    return st;
}

