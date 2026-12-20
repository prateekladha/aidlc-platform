// The public API end to end, on the real routes: personal access tokens, REST v1, the OpenAPI document, MCP, and the
// OAuth flow an MCP connector (Claude.ai, ChatGPT, Claude Desktop) goes through.

import assert from 'node:assert';
import crypto from 'node:crypto';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { it } from './harness';
import { harness, call, newWorkspace, connectTokenRepo, until, type Harness } from './platform.test';
import { SESSION_COOKIE } from '../auth/session';

type WS = { token: string; tid: string; uid: string; email: string };
const ALL = ['runs:read', 'runs:write', 'gates:decide'];
async function pat(h: Harness, sessionToken: string, scopes: string[] = ALL, name = 'laptop'): Promise<string> {
    const r = await call(h.base, 'POST', '/v1/me/tokens', { token: sessionToken, body: { name, scopes } });
    assert.strictEqual(r.status, 201, r.text); return r.json.token;
}
async function member(h: Harness, w: WS, email: string, role: 'admin' | 'member' | 'manager' = 'member'): Promise<{ token: string; id: string; email: string }> {
    const inv = await call(h.base, 'POST', `/v1/tenants/${w.tid}/users/invites`, { token: w.token, body: { email, role } });
    assert.strictEqual(inv.status, 201, inv.text);
    const acc = await call(h.base, 'POST', '/v1/auth/accept-invite', { body: { token: new URL(inv.json.link).searchParams.get('invite'), password: 'correct-horse-9' }, headers: { 'X-Auth-Mode': 'token' } });
    assert.strictEqual(acc.status < 300, true, acc.text);
    return { token: acc.json.token, id: acc.json.user.id, email };
}
async function runAt(h: Harness, tok: string, id: string, status: string): Promise<any> {
    return until(async () => { const r = await call(h.base, 'GET', `/v1/runs/${id}`, { token: tok }); return r.json?.status === status ? r.json : null; }, 30_000, `the run to be ${status}`);
}
async function startRun(h: Harness, tok: string, intent = 'Add a GET /api/health endpoint with a regression test', extra: Record<string, unknown> = {}): Promise<string> {
    const r = await call(h.base, 'POST', '/v1/runs', { token: tok, body: { intent, ...extra } });
    assert.strictEqual(r.status, 201, r.text); return r.json.id;
}
const pkce = () => { const verifier = crypto.randomBytes(40).toString('base64url'); return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') }; };
const form = (o: Record<string, string | string[]>) => { const q = new URLSearchParams(); for (const [k, v] of Object.entries(o)) for (const x of ([] as string[]).concat(v)) q.append(k, x); return q.toString(); };
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
const cookieOf = (w: { token: string }) => `${SESSION_COOKIE}=${encodeURIComponent(w.token)}`;
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

/** Register a client, authorize as `who` (a signed-in browser), approve on the consent screen, and return the code. */
async function authorize(h: Harness, who: { token: string }, o: { tid: string; scopes?: string[]; clientId?: string; redirect?: string } ): Promise<{ code: string; clientId: string; verifier: string; redirect: string }> {
    const redirect = o.redirect || REDIRECT;
    const clientId = o.clientId || (await call(h.base, 'POST', '/oauth/register', { body: { client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'none' } })).json.client_id;
    const { verifier, challenge } = pkce();
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'st8', resource: `${h.base}/mcp`, scope: (o.scopes || ALL).join(' ') });
    const a = await call(h.base, 'GET', `/oauth/authorize?${q}`);
    assert.strictEqual(a.status, 302, a.text); const consentPath = a.headers.get('location')!; assert.match(consentPath, /^\/app\/oauth\/[A-Za-z0-9_-]+$/);
    const page = await call(h.base, 'GET', consentPath, { cookie: cookieOf(who) });
    assert.strictEqual(page.status, 200, page.text);
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.text)![1], request = /name="request" value="([^"]+)"/.exec(page.text)![1];
    const c = await call(h.base, 'POST', '/oauth/consent', { cookie: cookieOf(who), headers: { ...FORM, Origin: h.base }, raw: form({ request, csrf, decision: 'approve', workspace: o.tid, scope: o.scopes || ALL }) });
    assert.strictEqual(c.status, 303, c.text);
    const back = new URL(c.headers.get('location')!);
    assert.strictEqual(`${back.origin}${back.pathname}`, redirect); assert.strictEqual(back.searchParams.get('state'), 'st8'); assert.strictEqual(back.searchParams.get('iss'), h.base, 'RFC 9207 iss');
    return { code: back.searchParams.get('code')!, clientId, verifier, redirect };
}
const exchange = (h: Harness, x: { code: string; clientId: string; verifier: string; redirect: string }, over: Record<string, string> = {}) =>
    call(h.base, 'POST', '/oauth/token', { headers: FORM, raw: form({ grant_type: 'authorization_code', code: x.code, client_id: x.clientId, code_verifier: x.verifier, redirect_uri: x.redirect, resource: `${h.base}/mcp`, ...over }) });
const rpc = (h: Harness, token: string, method: string, params?: unknown) => call(h.base, 'POST', '/mcp', { token, body: { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) } });
const tool = async (h: Harness, token: string, name: string, args: unknown) => (await rpc(h, token, 'tools/call', { name, arguments: args })).json.result;

it('public api: personal access tokens — shown once, hashed, scoped, listed, expiring, revocable, and only made by a signed-in person', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Pats'); await connectTokenRepo(h, w, 'acme/pats');
    const made = await call(h.base, 'POST', '/v1/me/tokens', { token: w.token, body: { name: 'reader', scopes: ['runs:read'] } });
    assert.strictEqual(made.status, 201, made.text); const tok: string = made.json.token;
    assert.match(tok, /^pat\./); assert.strictEqual(made.json.pat.hash, undefined);
    const stored: any = await h.store.docGet(w.tid, 'pats', made.json.pat.id);
    assert.ok(stored.hash && !JSON.stringify(stored).includes(tok.split('.')[3]), 'only a hash of the secret is stored');
    const me = await call(h.base, 'GET', '/v1/me', { token: tok });
    assert.strictEqual(me.status, 200); assert.strictEqual(me.json.user.email, w.email); assert.strictEqual(me.json.user.role, 'owner');
    assert.deepStrictEqual(me.json.auth.scopes, ['runs:read']); assert.strictEqual(me.json.auth.type, 'personal_access_token'); assert.strictEqual(me.json.auth.canDecideGates, false);
    assert.strictEqual((await call(h.base, 'GET', '/v1/repos', { token: tok })).json.repos[0].fullName, 'acme/pats');
    const denied = await call(h.base, 'POST', '/v1/runs', { token: tok, body: { intent: 'Add a GET /api/health endpoint with a regression test' } });
    assert.strictEqual(denied.status, 403); assert.strictEqual(denied.json.error.code, 'insufficient_scope'); assert.match(String(denied.headers.get('www-authenticate')), /insufficient_scope/);
    // A token cannot make tokens, and is not a console session.
    assert.strictEqual((await call(h.base, 'POST', '/v1/me/tokens', { token: tok, body: { name: 'x', scopes: ['runs:read'] } })).status, 403);
    assert.strictEqual((await call(h.base, 'GET', `/v1/tenants/${w.tid}/work-items`, { token: tok })).status, 401, 'a PAT is for the public API only');
    assert.strictEqual((await call(h.base, 'POST', '/v1/me/tokens', { token: w.token, body: { name: 'x', scopes: ['admin:all'] } })).status, 400);
    assert.strictEqual((await call(h.base, 'POST', '/v1/me/tokens', { token: w.token, body: { name: 'x', scopes: ['runs:read'], expiresInDays: 9999 } })).status, 400);
    const list = await call(h.base, 'GET', '/v1/me/tokens', { token: w.token });
    assert.deepStrictEqual(list.json.tokens.map((t: any) => [t.name, t.last4, t.hash]), [['reader', tok.slice(-4), undefined]]);
    // Wrong secret, another workspace's id, expiry and revocation all end it.
    assert.strictEqual((await call(h.base, 'GET', '/v1/me', { token: tok.slice(0, -3) + 'zzz' })).status, 401);
    const short = (await call(h.base, 'POST', '/v1/me/tokens', { token: w.token, body: { name: 'short', scopes: ['runs:read'], expiresInDays: 1 } })).json;
    assert.ok(Date.parse(short.pat.expiresAt) > Date.now() + 23 * 3600e3);
    assert.strictEqual((await call(h.base, 'GET', '/v1/me', { token: short.token })).status, 200);
    const rec: any = await h.store.docGet(w.tid, 'pats', short.pat.id); await h.store.docPut(w.tid, 'pats', short.pat.id, { ...rec, expiresAt: new Date(Date.now() - 1000).toISOString() });
    assert.strictEqual((await call(h.base, 'GET', '/v1/me', { token: short.token })).status, 401, 'an expired token is refused');
    const other = await member(h, w, 'm@pats.test');
    assert.strictEqual((await call(h.base, 'DELETE', `/v1/me/tokens/${made.json.pat.id}`, { token: other.token })).status, 404, 'a member cannot revoke someone else\'s token');
    assert.strictEqual((await call(h.base, 'DELETE', `/v1/me/tokens/${made.json.pat.id}`, { token: w.token })).status, 200);
    assert.strictEqual((await call(h.base, 'GET', '/v1/me', { token: tok })).status, 401, 'revoked at once');
    // An admin sees (and can revoke) every token in the workspace.
    const mtok = await pat(h, other.token, ['runs:read'], 'member-cli');
    const everyone = await call(h.base, 'GET', '/v1/me/tokens?all=1', { token: w.token });
    assert.ok(everyone.json.tokens.some((t: any) => t.email === 'm@pats.test'));
    assert.strictEqual((await call(h.base, 'GET', '/v1/me/tokens?all=1', { token: other.token })).json.tokens.every((t: any) => t.email === 'm@pats.test'), true, 'a member only ever sees their own');
    assert.strictEqual((await call(h.base, 'DELETE', `/v1/me/tokens/${everyone.json.tokens.find((t: any) => t.email === 'm@pats.test').id}`, { token: w.token })).status, 200);
    assert.strictEqual((await call(h.base, 'GET', '/v1/me', { token: mtok })).status, 401);
    const audit = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/audit?action=pat`, { token: w.token })).json.entries.map((e: any) => e.action);
    assert.ok(audit.includes('pat.created') && audit.includes('pat.revoked'));
});

it('public api: gate decisions through a PAT obey the console\'s rules — scope, workspace keys, admin-only gates, self-approval, several approvers', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Gates'); await connectTokenRepo(h, w, 'acme/gates');
    const T = `/v1/tenants/${w.tid}`;
    assert.strictEqual((await call(h.base, 'POST', `${T}/governance`, { token: w.token, body: { adminOnlyGates: ['prd_approval', 'pr_approval', 'merge_confirmation'], approvalsRequired: 2 } })).status, 200);
    const a1 = await member(h, w, 'a1@gates.test', 'admin'), a2 = await member(h, w, 'a2@gates.test', 'admin'), mem = await member(h, w, 'mem@gates.test');
    const ownerPat = await pat(h, w.token), ownerRead = await pat(h, w.token, ['runs:read', 'runs:write']);
    const a1Pat = await pat(h, a1.token), a2Pat = await pat(h, a2.token), memPat = await pat(h, mem.token);
    const key = (await call(h.base, 'POST', `${T}/api-keys`, { token: w.token, body: { name: 'ci' } })).json.token;
    const id = await startRun(h, ownerPat);
    const at = await runAt(h, ownerPat, id, 'awaiting_gate');
    assert.strictEqual(at.gate.kind, 'prd_approval'); assert.strictEqual(at.gate.whoMayDecide, 'a workspace owner or admin'); assert.deepStrictEqual(at.gate.approvals, { required: 2, have: [] });
    assert.strictEqual((await call(h.base, 'GET', `/v1/runs/${id}`, { token: memPat })).json.gate.youMayDecide, false);
    assert.strictEqual((await call(h.base, 'GET', `/v1/runs/${id}`, { token: a1Pat })).json.gate.youMayDecide, true);
    const gate = (tok: string, decision = 'approve') => call(h.base, 'POST', `/v1/runs/${id}/gate`, { token: tok, body: { decision, note: 'looks right' } });
    const k = await gate(key); assert.strictEqual(k.status, 403); assert.strictEqual(k.json.error.code, 'key_not_allowed');
    const s = await gate(ownerRead); assert.strictEqual(s.status, 403); assert.strictEqual(s.json.error.code, 'insufficient_scope');
    const mm = await gate(memPat); assert.strictEqual(mm.status, 403); assert.match(mm.json.error.message, /decided by a workspace owner or admin/);
    const self = await gate(ownerPat); assert.strictEqual(self.status, 403); assert.match(self.json.error.message, /you submitted this work item/);
    assert.strictEqual((await call(h.base, 'POST', `/v1/runs/${id}/gate`, { token: a1Pat, body: { decision: 'maybe' } })).status, 400);
    const first = await gate(a1Pat); assert.strictEqual(first.status, 200, first.text); assert.strictEqual(first.json.pending, 1);
    assert.deepStrictEqual(first.json.run.gate.approvals, { required: 2, have: ['a1@gates.test'] }, 'approvals so far');
    const again = await gate(a1Pat); assert.strictEqual(again.status, 400); assert.match(again.json.error.message, /already approved/);
    const second = await gate(a2Pat); assert.strictEqual(second.status, 202, second.text);
    await until(async () => { const r = await call(h.base, 'GET', `/v1/runs/${id}`, { token: ownerPat }); return r.json.status !== 'awaiting_gate' || r.json.gate?.kind !== 'prd_approval' ? r.json : null; }, 30_000, 'the gate to be decided');
    const entries = (await call(h.base, 'GET', `${T}/audit?action=workitem.gate`, { token: w.token })).json.entries;
    assert.deepStrictEqual(entries.map((e: any) => e.actor).sort(), ['a1@gates.test', 'a2@gates.test'], 'decided as the people, in the audit log');
    // Merge goes through the console's merge path: not at a merge gate → refused, with scope and key rules first.
    assert.strictEqual((await call(h.base, 'POST', `/v1/runs/${id}/merge`, { token: key })).status, 403);
    assert.strictEqual((await call(h.base, 'POST', `/v1/runs/${id}/merge`, { token: ownerRead })).json.error.code, 'insufficient_scope');
    assert.strictEqual((await call(h.base, 'POST', `/v1/runs/wi_nope/gate`, { token: a1Pat, body: { decision: 'approve' } })).status, 404);
});

it('public api: list runs newest first with status/repo filters and cursor pagination', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Lists'); await connectTokenRepo(h, w, 'acme/lists'); await connectTokenRepo(h, w, 'acme/empty');
    const tok = await pat(h, w.token);
    const ids: string[] = [];
    for (const n of [1, 2, 3]) ids.push(await startRun(h, tok, `Add a GET /api/health${n} endpoint with a regression test`, { repo: 'acme/lists' }));
    for (const id of ids) await runAt(h, tok, id, 'awaiting_gate');
    const all = (await call(h.base, 'GET', '/v1/runs?limit=100', { token: tok })).json.runs;
    assert.deepStrictEqual(new Set(all.map((r: any) => r.id)), new Set(ids));
    for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].createdAt >= all[i].createdAt, 'newest first');
    const p1 = await call(h.base, 'GET', '/v1/runs?limit=2', { token: tok });
    assert.strictEqual(p1.json.runs.length, 2); assert.ok(p1.json.nextCursor);
    const p2 = await call(h.base, 'GET', `/v1/runs?limit=2&cursor=${encodeURIComponent(p1.json.nextCursor)}`, { token: tok });
    assert.strictEqual(p2.json.runs.length, 1); assert.strictEqual(p2.json.nextCursor, null);
    assert.deepStrictEqual([...p1.json.runs, ...p2.json.runs].map((r: any) => r.id), all.map((r: any) => r.id), 'pages join up with no gaps or repeats');
    assert.strictEqual(p1.json.runs[0].repo, 'acme/lists'); assert.strictEqual(p1.json.runs[0].gate.kind, 'prd_approval');
    assert.strictEqual((await call(h.base, 'GET', '/v1/runs?status=waiting', { token: tok })).json.runs.length, 3);
    assert.strictEqual((await call(h.base, 'GET', '/v1/runs?status=done', { token: tok })).json.runs.length, 0);
    assert.strictEqual((await call(h.base, 'GET', '/v1/runs?repo=acme/empty', { token: tok })).json.runs.length, 0);
    assert.strictEqual((await call(h.base, 'GET', '/v1/runs?status=bogus', { token: tok })).status, 400);
    assert.strictEqual((await call(h.base, 'GET', '/v1/runs?cursor=nonsense', { token: tok })).json.error.code, 'invalid_cursor');
    const viaMcp = JSON.parse((await tool(h, tok, 'list_runs', { limit: 2 })).content[0].text);
    assert.deepStrictEqual(viaMcp.runs.map((r: any) => r.id), p1.json.runs.map((r: any) => r.id)); assert.strictEqual(viaMcp.nextCursor, p1.json.nextCursor);
});

it('public api: events as JSON and as a live SSE stream; questions, answers, messages and cancel act as the person', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Events'); await connectTokenRepo(h, w, 'acme/events');
    const tok = await pat(h, w.token), mem = await member(h, w, 'mem@events.test'), memPat = await pat(h, mem.token);
    const id = await startRun(h, tok, 'Add a GET /api/health endpoint with a regression test [ask:prd]');
    const asked = await runAt(h, tok, id, 'awaiting_input');
    assert.strictEqual(asked.questions.stage, 'prd'); assert.strictEqual(asked.questions.questions.length, 2);
    const ev = await call(h.base, 'GET', `/v1/runs/${id}/events`, { token: tok });
    assert.strictEqual(ev.status, 200); assert.ok(ev.json.events.length > 3); assert.strictEqual(ev.json.events[0].n, 0); assert.strictEqual(ev.json.last, ev.json.events.at(-1).n);
    assert.strictEqual((await call(h.base, 'GET', `/v1/runs/${id}/events?after=${ev.json.last}`, { token: tok })).json.events.length, 0);
    assert.strictEqual((await call(h.base, 'GET', `/v1/runs/${id}/events?limit=2`, { token: tok })).json.more, true);
    // SSE: the first event arrives as `data:`; nothing is running, so the stream says idle and ends.
    const sse = await fetch(`${h.base}/v1/runs/${id}/events`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'text/event-stream' } });
    assert.match(String(sse.headers.get('content-type')), /text\/event-stream/);
    const body = await sse.text(); const first = JSON.parse(/^data: (.*)$/m.exec(body)![1]);
    assert.strictEqual(first.n, 0); assert.match(body, /event: idle/);
    const after = await (await fetch(`${h.base}/v1/runs/${id}/events?stream=1&after=${ev.json.last}`, { headers: { Authorization: `Bearer ${tok}` } })).text();
    assert.ok(!/^data: \{"(?!last")/m.test(after), 'after= skips what was already seen');
    // Answers, then a message at the gate, then cancel — each as the person.
    assert.strictEqual((await call(h.base, 'POST', `/v1/runs/${id}/answers`, { token: tok, body: { answers: [] } })).status, 400);
    const ans = await call(h.base, 'POST', `/v1/runs/${id}/answers`, { token: tok, body: { answers: ['Public', 'No'] } });
    assert.strictEqual(ans.status, 202, ans.text);
    await runAt(h, tok, id, 'awaiting_gate');
    const msg = await call(h.base, 'POST', `/v1/runs/${id}/messages`, { token: tok, body: { text: 'Also return the build version' } });
    assert.strictEqual(msg.status, 202, msg.text);
    const back = await runAt(h, tok, id, 'awaiting_gate');
    assert.ok(back.gate.kind === 'prd_approval');
    const notMine = await call(h.base, 'POST', `/v1/runs/${id}/cancel`, { token: memPat, body: { reason: 'nope' } });
    assert.strictEqual(notMine.status, 403, 'only its starter or someone who runs the workspace may cancel it');
    const cancel = await call(h.base, 'POST', `/v1/runs/${id}/cancel`, { token: tok, body: { reason: 'not needed' } });
    assert.strictEqual(cancel.status, 200, cancel.text); assert.strictEqual(cancel.json.run.status, 'closed');
    const acts = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/audit?action=workitem`, { token: w.token })).json.entries.filter((e: any) => e.target === id).map((e: any) => e.action);
    for (const a of ['workitem.answer', 'workitem.message', 'workitem.closed']) assert.ok(acts.includes(a), a);
    assert.strictEqual((await call(h.base, 'POST', `/v1/runs/${id}/messages`, { token: tok, body: { text: 'again' } })).status, 409, 'closed');
});

it('public api: Idempotency-Key replays the same run, the free plan\'s daily cap is 429 daily_limit, and each token is rate limited', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Idem'); await connectTokenRepo(h, w, 'acme/idem');
    const tok = await pat(h, w.token);
    const post = (key: string, intent = 'Add a GET /api/health endpoint with a regression test') => call(h.base, 'POST', '/v1/runs', { token: tok, body: { intent }, headers: { 'Idempotency-Key': key } });
    const a = await post('build-123'), b = await post('build-123');
    assert.strictEqual(a.status, 201); assert.strictEqual(b.status, 201); assert.strictEqual(b.json.id, a.json.id); assert.strictEqual(b.headers.get('idempotent-replayed'), 'true');
    assert.strictEqual((await post('build-123', 'Something else entirely, a different request')).status, 422);
    const c = await post('build-124'); assert.notStrictEqual(c.json.id, a.json.id);
    const keep = process.env.AIDLC_FREE_RUNS_PER_DAY, keepRate = process.env.AIDLC_API_RATE_PER_MIN;
    try {
        process.env.AIDLC_FREE_RUNS_PER_DAY = '2';
        const capped = await call(h.base, 'POST', '/v1/runs', { token: tok, body: { intent: 'Add a GET /api/health endpoint with a regression test' } });
        assert.strictEqual(capped.status, 429); assert.strictEqual(capped.json.error.code, 'daily_limit'); assert.ok(capped.headers.get('retry-after'));
        const viaMcp = await tool(h, tok, 'start_run', { intent: 'Add a GET /api/health endpoint with a regression test' });
        assert.strictEqual(viaMcp.isError, true); assert.match(viaMcp.content[0].text, /daily_limit/);
        delete process.env.AIDLC_FREE_RUNS_PER_DAY;
        process.env.AIDLC_API_RATE_PER_MIN = '3';
        const fresh = await pat(h, w.token, ['runs:read'], 'burst');
        for (let i = 0; i < 3; i++) assert.strictEqual((await call(h.base, 'GET', '/v1/me', { token: fresh })).status, 200);
        const limited = await call(h.base, 'GET', '/v1/me', { token: fresh });
        assert.strictEqual(limited.status, 429); assert.strictEqual(limited.json.error.code, 'rate_limited'); assert.ok(Number(limited.headers.get('retry-after')) >= 1);
        assert.strictEqual((await call(h.base, 'POST', '/mcp', { token: fresh, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 429, 'the MCP endpoint shares the limit');
    } finally { if (keep === undefined) delete process.env.AIDLC_FREE_RUNS_PER_DAY; else process.env.AIDLC_FREE_RUNS_PER_DAY = keep; if (keepRate === undefined) delete process.env.AIDLC_API_RATE_PER_MIN; else process.env.AIDLC_API_RATE_PER_MIN = keepRate; }
});

it('openapi: the document is valid-shaped, linked from the docs, and every path and method in it is routed', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Spec'); await connectTokenRepo(h, w, 'acme/spec');
    const tok = await pat(h, w.token);
    const id = await startRun(h, tok); await runAt(h, tok, id, 'awaiting_gate');
    const doc = await call(h.base, 'GET', '/v1/openapi.json');
    assert.strictEqual(doc.status, 200); assert.strictEqual(doc.json.openapi, '3.1.0'); assert.strictEqual(doc.json.servers[0].url, h.base);
    assert.ok(doc.json.components.securitySchemes.personalAccessToken && doc.json.components.securitySchemes.workspaceApiKey);
    const refs = JSON.stringify(doc.json).match(/#\/components\/(schemas|responses)\/[A-Za-z0-9]+/g) || [];
    for (const r of refs) { const [, kind, name] = r.split('/').slice(1); assert.ok(doc.json.components[kind][name], `${r} is defined`); }
    let n = 0;
    for (const [p, ops] of Object.entries<any>(doc.json.paths)) for (const method of Object.keys(ops)) {
        const url = p.replace('{id}', id);
        const r = await call(h.base, method.toUpperCase(), url, { token: tok, ...(method === 'post' ? { body: {} } : {}) });
        assert.ok(r.status !== 404 && r.status !== 405, `${method.toUpperCase()} ${p} is routed (got ${r.status} ${r.text.slice(0, 120)})`);
        assert.ok(ops[method].operationId && ops[method].responses, `${method} ${p} is described`);
        n++;
    }
    assert.ok(n >= 11, 'every public operation is in the document');
    const docs = fs.readFileSync(path.join(process.cwd(), 'src', 'http', 'docs.html'), 'utf8');
    assert.ok(docs.includes('/v1/openapi.json'), 'the docs link the OpenAPI document');
    for (const p of Object.keys(doc.json.paths)) assert.ok(docs.includes(p.replace('{id}', '{id}')), `the docs list ${p}`);
});

it('oauth: an MCP connector connects end to end — discovery, registration, consent, PKCE, tools as the person, refresh rotation, revocation', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Connect'); await connectTokenRepo(h, w, 'acme/connect');
    // 1. The MCP endpoint points an unauthenticated client at its metadata.
    const un = await call(h.base, 'POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize' } });
    assert.strictEqual(un.status, 401);
    const wa = String(un.headers.get('www-authenticate'));
    assert.match(wa, /^Bearer /); assert.ok(wa.includes(`resource_metadata="${h.base}/.well-known/oauth-protected-resource/mcp"`), wa); assert.match(wa, /scope="runs:read runs:write gates:decide"/);
    const prm = await call(h.base, 'GET', '/.well-known/oauth-protected-resource/mcp');
    assert.strictEqual(prm.json.resource, `${h.base}/mcp`); assert.deepStrictEqual(prm.json.authorization_servers, [h.base]); assert.strictEqual(prm.headers.get('access-control-allow-origin'), '*');
    assert.deepStrictEqual((await call(h.base, 'GET', '/.well-known/oauth-protected-resource')).json, prm.json);
    const as = (await call(h.base, 'GET', '/.well-known/oauth-authorization-server')).json;
    assert.strictEqual(as.issuer, h.base); assert.deepStrictEqual(as.code_challenge_methods_supported, ['S256']); assert.ok(as.registration_endpoint && as.client_id_metadata_document_supported);
    assert.strictEqual((await call(h.base, 'OPTIONS', '/oauth/token')).headers.get('access-control-allow-origin'), '*', 'CORS preflight for browser-based clients');
    // 2. Register, authorize as a signed-in person, consent, exchange the code (PKCE).
    const x = await authorize(h, w, { tid: w.tid });
    const t = await exchange(h, x);
    assert.strictEqual(t.status, 200, t.text); assert.strictEqual(t.json.token_type, 'Bearer'); assert.strictEqual(t.json.expires_in, 3600);
    assert.match(t.json.access_token, /^oat\./); assert.match(t.json.refresh_token, /^ort\./); assert.strictEqual(t.json.scope, ALL.join(' ')); assert.strictEqual(t.headers.get('cache-control'), 'no-store');
    // 3. MCP as the person: every tool, and they act under the workspace's rules.
    const init = await rpc(h, t.json.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude', version: '1' } });
    assert.strictEqual(init.status, 200); assert.match(init.json.result.instructions, new RegExp(w.email.replace(/[.+]/g, '\\$&')));
    const names = (await rpc(h, t.json.access_token, 'tools/list')).json.result.tools.map((x2: any) => x2.name);
    assert.deepStrictEqual(names.sort(), ['answer_questions', 'cancel_run', 'decide_gate', 'get_events', 'get_run', 'list_repos', 'list_runs', 'merge_pr', 'send_message', 'start_run']);
    const started = (await tool(h, t.json.access_token, 'start_run', { intent: 'Add a GET /api/health endpoint with a regression test' })).structuredContent;
    assert.match(started.id, /^wi_/);
    await runAt(h, (await pat(h, w.token, ['runs:read'])), started.id, 'awaiting_gate');
    const got = (await tool(h, t.json.access_token, 'get_run', { id: started.id })).structuredContent;
    assert.strictEqual(got.gate.kind, 'prd_approval'); assert.strictEqual(got.gate.youMayDecide, true);
    assert.ok((await tool(h, t.json.access_token, 'get_events', { id: started.id, limit: 3 })).structuredContent.events.length === 3);
    assert.strictEqual((await tool(h, t.json.access_token, 'list_repos', {})).structuredContent.repos[0].fullName, 'acme/connect');
    const decided = await tool(h, t.json.access_token, 'decide_gate', { id: started.id, decision: 'approve', note: 'ship it' });
    assert.strictEqual(decided.isError, false, decided.content[0].text);
    const merge = await tool(h, t.json.access_token, 'merge_pr', { id: started.id });
    assert.strictEqual(merge.isError, true, 'not at the merge gate: the console\'s merge path refuses it');
    assert.strictEqual((await call(h.base, 'GET', '/v1/runs', { token: t.json.access_token })).status, 401, 'an OAuth token is bound to /mcp, not the REST API');
    // 4. Connected apps are listed for the person and their admins.
    const apps = await call(h.base, 'GET', '/v1/me/apps', { token: w.token });
    assert.deepStrictEqual(apps.json.apps.map((a: any) => [a.client, a.scopes.join(' ')]), [['Claude', ALL.join(' ')]]);
    // 5. Refresh rotates: the new pair works, the old access token does not, and reusing a spent refresh token revokes the grant.
    const refresh = (rt: string, clientId = x.clientId) => call(h.base, 'POST', '/oauth/token', { headers: FORM, raw: form({ grant_type: 'refresh_token', refresh_token: rt, client_id: clientId }) });
    assert.strictEqual((await refresh(t.json.refresh_token, 'cl_' + '0'.repeat(32))).status, 400, 'another client cannot use it');
    const t2 = await refresh(t.json.refresh_token);
    assert.strictEqual(t2.status, 200, t2.text); assert.notStrictEqual(t2.json.refresh_token, t.json.refresh_token);
    assert.strictEqual((await rpc(h, t2.json.access_token, 'ping')).status, 200);
    assert.strictEqual((await rpc(h, t.json.access_token, 'ping')).status, 401, 'the previous access token ended');
    const reuse = await refresh(t.json.refresh_token);
    assert.strictEqual(reuse.status, 400); assert.strictEqual(reuse.json.error, 'invalid_grant');
    assert.strictEqual((await rpc(h, t2.json.access_token, 'ping')).status, 401, 'refresh-token reuse revoked the whole grant');
    // 6. Revocation (RFC 7009), and the 401 that sends the client back to discovery.
    const y = await exchange(h, await authorize(h, w, { tid: w.tid, scopes: ['runs:read'] }));
    assert.strictEqual(y.json.scope, 'runs:read');
    assert.deepStrictEqual((await rpc(h, y.json.access_token, 'tools/list')).json.result.tools.map((x2: any) => x2.name), ['list_runs', 'get_run', 'get_events', 'list_repos'], 'only the tools its scopes allow');
    const denied = await tool(h, y.json.access_token, 'start_run', { intent: 'Add a GET /api/health endpoint with a regression test' });
    assert.strictEqual(denied.isError, true); assert.match(denied.content[0].text, /insufficient_scope/);
    assert.strictEqual((await call(h.base, 'POST', '/oauth/revoke', { headers: FORM, raw: form({ token: y.json.access_token }) })).status, 200);
    const gone = await rpc(h, y.json.access_token, 'ping');
    assert.strictEqual(gone.status, 401); assert.ok(String(gone.headers.get('www-authenticate')).includes('resource_metadata='));
    assert.strictEqual((await call(h.base, 'POST', '/oauth/revoke', { headers: FORM, raw: form({ token: 'nonsense' }) })).status, 200, 'the same answer for an unknown token');
    // 7. The person disconnects an app from Settings.
    const z = await exchange(h, await authorize(h, w, { tid: w.tid }));
    const zid = (await call(h.base, 'GET', '/v1/me/apps', { token: w.token })).json.apps[0].id;
    assert.strictEqual((await call(h.base, 'DELETE', `/v1/me/apps/${zid}`, { token: w.token })).status, 200);
    assert.strictEqual((await rpc(h, z.json.access_token, 'ping')).status, 401);
    const acts = (await call(h.base, 'GET', `/v1/tenants/${w.tid}/audit?action=oauth`, { token: w.token })).json.entries.map((e: any) => e.action);
    assert.ok(acts.includes('oauth.authorized') && acts.includes('oauth.revoked'));
});

it('oauth: wrong verifier, wrong redirect, reused or expired codes, unsafe redirects, missing PKCE, other resources and removed people are refused', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Refuse'); await connectTokenRepo(h, w, 'acme/refuse');
    const reg = (uris: string[]) => call(h.base, 'POST', '/oauth/register', { body: { client_name: 'x', redirect_uris: uris } });
    for (const bad of ['http://evil.example/cb', 'https://ok.example/cb#frag', 'javascript:alert(1)', 'https://user:pw@ok.example/cb']) assert.strictEqual((await reg([bad])).status, 400, bad);
    for (const good of ['http://localhost:33418/callback', 'http://127.0.0.1:6274/oauth/callback', 'https://chatgpt.com/connector_platform_oauth_redirect']) assert.strictEqual((await reg([good])).status, 201, good);
    // Wrong verifier / redirect / client.
    const x = await authorize(h, w, { tid: w.tid });
    assert.strictEqual((await exchange(h, x, { code_verifier: pkce().verifier })).json.error, 'invalid_grant');
    const x2 = await authorize(h, w, { tid: w.tid, clientId: x.clientId });
    assert.strictEqual((await exchange(h, x2, { redirect_uri: 'https://claude.ai/other' })).json.error, 'invalid_grant');
    const x3 = await authorize(h, w, { tid: w.tid, clientId: x.clientId });
    assert.strictEqual((await exchange(h, x3, { resource: 'https://elsewhere.example/mcp' })).json.error, 'invalid_target');
    // Single use: the second exchange fails AND revokes what the first one issued.
    const x4 = await authorize(h, w, { tid: w.tid, clientId: x.clientId });
    const ok = await exchange(h, x4); assert.strictEqual(ok.status, 200);
    assert.strictEqual((await exchange(h, x4)).json.error, 'invalid_grant');
    assert.strictEqual((await rpc(h, ok.json.access_token, 'ping')).status, 401, 'a replayed code revokes its tokens');
    // Expired (60 s).
    const x5 = await authorize(h, w, { tid: w.tid, clientId: x.clientId });
    const key = crypto.createHash('sha256').update(x5.code).digest('hex'); const rec: any = await h.store.docGet('_platform', 'oauth_codes', key);
    await h.store.docPut('_platform', 'oauth_codes', key, { ...rec, exp: Date.now() - 1 });
    assert.strictEqual((await exchange(h, x5)).json.error, 'invalid_grant');
    // Authorization requests: unknown client and unregistered redirect never redirect; missing PKCE and a foreign resource go back with an error.
    const { challenge } = pkce();
    const az = (q: Record<string, string>) => call(h.base, 'GET', `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: x.clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 's', ...q })}`);
    assert.strictEqual((await az({ client_id: 'cl_' + 'f'.repeat(32) })).status, 400);
    assert.strictEqual((await az({ redirect_uri: 'https://evil.example/cb' })).status, 400);
    // Before the person has seen a consent screen, errors are shown on Sliploop's own page — never redirected (an open redirect otherwise).
    for (const [q, code] of [[{ code_challenge_method: 'plain' }, 'invalid_request'], [{ resource: 'https://elsewhere.example/mcp' }, 'invalid_target'], [{ scope: 'admin:everything' }, 'invalid_scope'], [{ response_type: 'token' }, 'unsupported_response_type']] as const) {
        const r = await az(q as Record<string, string>); assert.strictEqual(r.status, 400, code); assert.ok(!r.headers.get('location'), 'no redirect'); assert.match(r.text, new RegExp(code));
    }
    // A person removed from the workspace: codes they approved and tokens they hold stop working, and stay revoked.
    const m = await member(h, w, 'gone@refuse.test');
    const mine = await authorize(h, m, { tid: w.tid, clientId: x.clientId }), held = await exchange(h, await authorize(h, m, { tid: w.tid, clientId: x.clientId }));
    const mpat = await pat(h, m.token, ['runs:read']);
    assert.strictEqual((await rpc(h, held.json.access_token, 'ping')).status, 200); assert.strictEqual((await call(h.base, 'GET', '/v1/me', { token: mpat })).status, 200);
    assert.ok((await call(h.base, 'DELETE', `/v1/tenants/${w.tid}/users/${m.id}`, { token: w.token })).status < 300);
    assert.strictEqual((await exchange(h, mine)).json.error, 'invalid_grant');
    assert.strictEqual((await rpc(h, held.json.access_token, 'ping')).status, 401);
    assert.strictEqual((await call(h.base, 'GET', '/v1/me', { token: mpat })).status, 401);
    assert.strictEqual((await call(h.base, 'POST', '/oauth/token', { headers: FORM, raw: form({ grant_type: 'refresh_token', refresh_token: held.json.refresh_token, client_id: x.clientId }) })).status, 400);
    await h.store.updateUser(w.tid, m.id, { disabled: false });   // they come back…
    assert.strictEqual((await call(h.base, 'GET', '/v1/me', { token: mpat })).status, 401, '…but their old tokens stay revoked');
    assert.strictEqual((await call(h.base, 'POST', '/oauth/token', { headers: FORM, raw: form({ grant_type: 'password' }) })).json.error, 'unsupported_grant_type');
});

it('oauth: the consent screen needs a session, picks a workspace, carries a nonce CSP and a parseable script, and refuses forged or replayed approvals', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Consent'); await connectTokenRepo(h, w, 'acme/consent');
    // The same person owns a second workspace: they choose which one the app acts in.
    const second = await call(h.base, 'POST', '/v1/me/workspaces', { token: w.token, body: { name: 'Second space' } });
    assert.strictEqual(second.status, 201, second.text); const tid2 = second.json.tenant.id;
    const clientId = (await call(h.base, 'POST', '/oauth/register', { body: { client_name: 'ChatGPT <script>alert(1)</script>', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] } })).json.client_id;
    const { verifier, challenge } = pkce();
    const a = await call(h.base, 'GET', `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect', code_challenge: challenge, code_challenge_method: 'S256', state: 'abc' })}`);
    const at = a.headers.get('location')!;
    const anon = await call(h.base, 'GET', at);
    assert.strictEqual(anon.status, 302); assert.strictEqual(anon.headers.get('location'), `/signin?next=${encodeURIComponent(at)}`, 'sign in first, then straight back');
    const page = await call(h.base, 'GET', at, { cookie: cookieOf(w) });
    assert.strictEqual(page.status, 200);
    assert.ok(!page.text.includes('<script>alert(1)'), 'the client name is escaped'); assert.ok(page.text.includes('ChatGPT &lt;script&gt;'));
    assert.match(page.text, /Second space/); assert.match(page.text, /Acme|Consent/); assert.match(page.text, /gates:decide/);
    const csp = String(page.headers.get('content-security-policy'));
    assert.match(csp, /script-src 'nonce-[^']+'/); assert.match(csp, /frame-ancestors 'none'/); assert.match(csp, /form-action 'self' https:\/\/chatgpt\.com/);
    const scripts = [...page.text.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.ok(scripts.length >= 1); for (const s of scripts) new vm.Script(s);   // parses
    assert.ok(!/<script(?![^>]*nonce=)/.test(page.text), 'every script carries the nonce');
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.text)![1], request = /name="request" value="([^"]+)"/.exec(page.text)![1];
    const post = (o: Record<string, string | string[]>, cookie = cookieOf(w), origin = h.base) => call(h.base, 'POST', '/oauth/consent', { cookie, headers: { ...FORM, Origin: origin }, raw: form(o) });
    assert.strictEqual((await post({ request, csrf: 'forged', decision: 'approve', workspace: tid2 })).status, 400, 'wrong CSRF token');
    assert.strictEqual((await post({ request, csrf, decision: 'approve', workspace: tid2 }, '')).status, 400, 'no session');
    assert.strictEqual((await post({ request, csrf, decision: 'approve', workspace: tid2 }, cookieOf(w), 'https://evil.example')).status, 400, 'another site');
    const other = await newWorkspace(h, 'Stranger');
    assert.strictEqual((await post({ request, csrf, decision: 'approve', workspace: tid2 }, cookieOf(other))).status, 400, 'someone else\'s session');
    // Approve into the SECOND workspace with gates:decide unticked.
    const ok = await post({ request, csrf, decision: 'approve', workspace: tid2, scope: ['runs:read', 'runs:write'] });
    assert.strictEqual(ok.status, 303);
    const code = new URL(ok.headers.get('location')!).searchParams.get('code')!;
    assert.strictEqual((await post({ request, csrf, decision: 'approve', workspace: tid2 })).status, 400, 'one decision per request');
    const tok = await call(h.base, 'POST', '/oauth/token', { headers: FORM, raw: form({ grant_type: 'authorization_code', code, client_id: clientId, code_verifier: verifier, redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' }) });
    assert.strictEqual(tok.status, 200, tok.text); assert.strictEqual(tok.json.scope, 'runs:read runs:write', 'the person narrowed the scopes');
    assert.match(tok.json.access_token, new RegExp(`^oat\\.${tid2}\\.`), 'bound to the chosen workspace');
    // Deny goes back with access_denied.
    const b = await call(h.base, 'GET', `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect', code_challenge: challenge, code_challenge_method: 'S256', state: 'zz' })}`);
    const p2 = await call(h.base, 'GET', b.headers.get('location')!, { cookie: cookieOf(w) });
    const no = await post({ request: /name="request" value="([^"]+)"/.exec(p2.text)![1], csrf: /name="csrf" value="([^"]+)"/.exec(p2.text)![1], decision: 'deny', workspace: w.tid });
    const back = new URL(no.headers.get('location')!); assert.strictEqual(back.searchParams.get('error'), 'access_denied'); assert.strictEqual(back.searchParams.get('state'), 'zz');
});

it('oauth: a Client ID Metadata Document client (https client_id) is fetched, checked and used; a mismatched document is refused', async () => {
    const h = await harness(); const w = await newWorkspace(h, 'Cimd'); await connectTokenRepo(h, w, 'acme/cimd');
    const url = 'https://client.example/oauth/metadata.json', bad = 'https://client.example/oauth/wrong.json';
    const realFetch = globalThis.fetch; const keep = process.env.AIDLC_OAUTH_CIMD_ALLOW_HOSTS;
    process.env.AIDLC_OAUTH_CIMD_ALLOW_HOSTS = 'client.example';
    globalThis.fetch = (async (u: any, o: any) => {
        const s = String(u);
        if (s === url) return new Response(JSON.stringify({ client_id: url, client_name: 'Desktop client', redirect_uris: ['http://127.0.0.1:43111/callback'], token_endpoint_auth_method: 'none' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        if (s === bad) return new Response(JSON.stringify({ client_id: 'https://someone-else.example/x.json', client_name: 'x', redirect_uris: ['http://127.0.0.1:43111/callback'] }), { status: 200 });
        return realFetch(u, o);
    }) as any;
    try {
        const x = await authorize(h, w, { tid: w.tid, clientId: url, redirect: 'http://127.0.0.1:43111/callback' });
        const t = await exchange(h, x); assert.strictEqual(t.status, 200, t.text);
        assert.strictEqual((await rpc(h, t.json.access_token, 'ping')).status, 200);
        assert.strictEqual((await call(h.base, 'GET', '/v1/me/apps', { token: w.token })).json.apps[0].client, 'Desktop client');
        const { challenge } = pkce();
        assert.strictEqual((await call(h.base, 'GET', `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: bad, redirect_uri: 'http://127.0.0.1:43111/callback', code_challenge: challenge, code_challenge_method: 'S256' })}`)).status, 400);
    } finally { globalThis.fetch = realFetch; if (keep === undefined) delete process.env.AIDLC_OAUTH_CIMD_ALLOW_HOSTS; else process.env.AIDLC_OAUTH_CIMD_ALLOW_HOSTS = keep; }
});
