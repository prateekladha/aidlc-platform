#!/usr/bin/env node
// sliploop — start and follow a run from a terminal or CI. Zero dependencies.
//
//   SLIPLOOP_URL=https://your-sliploop-host  SLIPLOOP_API_KEY=ak.…   (create a key in Settings → API keys)
//
//   Get it from your own instance (it is not on npm):  curl -fsSL $SLIPLOOP_URL/cli/sliploop.mjs -o sliploop.mjs
//
//   sliploop run "Add a GET /api/health endpoint with a regression test" [--repo owner/name] [--wait]
//   sliploop run --from=ci [--wait]      turn THIS failing CI run into a gated fix (GitHub Actions)
//   sliploop status <run id>
//
// Every run goes through the same human gates as one started in the console: this tool starts work and
// reports where it stopped — it never approves anything.

const args = process.argv.slice(2);
const cmd = args[0];
// --name=value or --name value. Boolean flags never swallow the next word.
const BOOL = new Set(['wait', 'help']);
const flag = (k) => { const i = args.findIndex((a) => a === `--${k}` || a.startsWith(`--${k}=`)); if (i < 0) return undefined; const hit = args[i]; if (hit.includes('=')) return hit.slice(hit.indexOf('=') + 1); const next = args[i + 1]; return !BOOL.has(k) && next && !next.startsWith('--') ? next : true; };
/** The words that are the request itself: everything that is not a flag or a flag's value. */
const words = () => { const out = []; for (let i = 1; i < args.length; i++) { const a = args[i]; if (a.startsWith('--')) { if (!a.includes('=') && !BOOL.has(a.slice(2)) && args[i + 1] && !args[i + 1].startsWith('--')) i++; continue; } out.push(a); } return out; };
const base = (process.env.SLIPLOOP_URL || process.env.AIDLC_URL || '').replace(/\/+$/, ''), key = process.env.SLIPLOOP_API_KEY || process.env.AIDLC_API_KEY || '';
const die = (m, c = 2) => { console.error(`sliploop: ${m}`); process.exit(c); };
if (!cmd || cmd === 'help' || flag('help')) { console.log('usage:\n  sliploop run "<what to build>" [--repo owner/name] [--wait]\n  sliploop run --from=ci [--wait]\n  sliploop status <run id>\n\nenv: SLIPLOOP_URL, SLIPLOOP_API_KEY\n     SLIPLOOP_WAIT_MINUTES  how long --wait follows a run (default 60)'); process.exit(0); }
if (!base || !key) die('set SLIPLOOP_URL and SLIPLOOP_API_KEY');

async function api(method, path, body) {
    let r;
    try { r = await fetch(base + path, { method, headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) }); }
    catch (e) { die(`could not reach ${base} (${e?.cause?.code || e?.name || 'network error'})`, 1); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) die(`${(j.error && typeof j.error === 'object' ? j.error.message : j.error) || `HTTP ${r.status}`}`, 1);   // the API answers {error:{code,message}}
    return j;
}
const line = (r) => `${r.status.replace(/_/g, ' ')}${r.stage ? ` · ${r.stage}` : ''}${r.gate ? ` · gate: ${r.gate.kind.replace(/_/g, ' ')}` : ''}${r.prUrl ? ` · ${r.prUrl}` : ''}`;

async function follow(id) {
    // --wait is bounded: a CI job must not sit here for hours because a run is waiting in a queue.
    const minutes = Math.max(1, Number(process.env.SLIPLOOP_WAIT_MINUTES) || 60), until = Date.now() + minutes * 60000;
    let last = '';
    for (;;) {
        const r = await api('GET', `/v1/runs/${id}`);
        const now = line(r);
        if (now !== last) { console.log(`  ${now}`); last = now; }
        if (r.status === 'awaiting_gate' || r.status === 'awaiting_input') { console.log(`\nWaiting on a human — ${r.url}`); return 0; }
        if (r.status === 'done') { console.log(`\nShipped — ${r.url}`); return 0; }
        if (r.status === 'failed') { console.error(`\nFailed — ${r.url}`); return 1; }
        if (r.status === 'paused') { console.log(`\nPaused — ${r.url}`); return 0; }
        if (r.status === 'closed') { console.log(`\nClosed in Sliploop — ${r.url}`); return 0; }
        if (Date.now() > until) { console.error(`\nStill ${r.status} after ${minutes} min — stopped watching. It carries on by itself: ${r.url}`); return 3; }
        await new Promise((z) => setTimeout(z, 5000));
    }
}

if (cmd === 'status') {
    const id = args[1]; if (!id) die('usage: sliploop status <run id>');
    const r = await api('GET', `/v1/runs/${id}`); console.log(`${r.title}\n  ${line(r)}\n  ${r.url}`); process.exit(r.status === 'failed' ? 1 : 0);
}
if (cmd === 'run') {
    let intent = words().join(' ').trim();
    let repo = flag('repo'); if (repo === true) repo = undefined;
    let source = 'cli';
    if (flag('from') === 'ci') {
        const e = process.env;
        if (!e.GITHUB_RUN_ID) die('--from=ci needs to run inside GitHub Actions (GITHUB_RUN_ID is not set)');
        repo = repo || e.GITHUB_REPOSITORY; source = 'ci';
        const url = `${e.GITHUB_SERVER_URL || 'https://github.com'}/${e.GITHUB_REPOSITORY}/actions/runs/${e.GITHUB_RUN_ID}`;
        intent = intent || [`CI is failing on ${e.GITHUB_REPOSITORY}.`, `Workflow: ${e.GITHUB_WORKFLOW} · branch: ${e.GITHUB_REF_NAME} · commit: ${(e.GITHUB_SHA || '').slice(0, 12)}`, `Run: ${url}`, '',
            'Reproduce the failure, find the root cause, and make the SMALLEST change that fixes it. Add or adjust a regression test so it cannot silently return. Do not disable or skip the failing check.'].join('\n');
    }
    if (intent.length < 10) die('describe the change: sliploop run "<what to build>"');
    const r = await api('POST', '/v1/runs', { intent, repo, source });
    console.log(`Started ${r.id} on ${r.repo}\n  ${r.url}`);
    process.exit(flag('wait') ? await follow(r.id) : 0);
}
die(`unknown command: ${cmd}`);
