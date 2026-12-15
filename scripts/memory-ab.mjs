#!/usr/bin/env node
// Controlled test: does team memory help? Runs the SAME requests twice against a Sliploop workspace — once with memory
// off (budget 0), once on — and compares what reaching the first gate cost and how good the stage's output was.
// Paired design (each request in both arms, alternating which arm goes first) because run-to-run noise is large
// (15–30% on identical input, measured 14 Dec 2026): ~10 pairs are needed before a difference means anything.
//
// RUN IT ON A DEDICATED WORKSPACE (a copy of the team's memories, rules and repository): the memory budget is a workspace
// setting, so while an "off" arm runs, every other person's work in that workspace would get no memory either.
//
// Spends real model tokens (roughly 350–400k per run → ~7–8M for 10 pairs). Each work item is CLOSED after its first
// gate, so nothing is merged and no pull request is opened.
//
//   SLIPLOOP_URL=https://sliploop.dev SLIPLOOP_TOKEN=<an owner/admin session token> \
//   node scripts/memory-ab.mjs --repo owner/name --requests requests.json [--budget 1500] [--pairs 10]
//
// requests.json: ["Add CSV export to the payments list", "Round invoice totals once, not per line", …]
// The session token: sign in with  curl -s -X POST $SLIPLOOP_URL/v1/auth/login -H 'X-Auth-Mode: token' \
//   -H 'Content-Type: application/json' -d '{"email":"…","password":"…"}'   → .token

import fs from 'node:fs';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = (process.env.SLIPLOOP_URL || '').replace(/\/+$/, ''), TOKEN = process.env.SLIPLOOP_TOKEN || '';
const repoName = arg('repo'), reqFile = arg('requests'), budget = Number(arg('budget', '1500')), pairs = Number(arg('pairs', '10'));
if (!BASE || !TOKEN || !repoName || !reqFile) { console.error('usage: SLIPLOOP_URL=… SLIPLOOP_TOKEN=… node scripts/memory-ab.mjs --repo owner/name --requests requests.json [--budget 1500] [--pairs 10]'); process.exit(2); }
const requests = JSON.parse(fs.readFileSync(reqFile, 'utf8')).slice(0, pairs);

const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
async function api(path, body, method) {
    const r = await fetch(`${BASE}${path}`, { method: method || (body ? 'POST' : 'GET'), headers: H, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${path}: ${r.status} ${j.error || ''}`);
    return j;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const me = await api('/v1/auth/me'); const T = `/v1/tenants/${me.tenant.id}`;
const repo = (await api(`${T}/repos`)).repos.find((r) => r.fullName.toLowerCase() === repoName.toLowerCase());
if (!repo) throw new Error(`${repoName} is not connected to ${me.tenant.name}`);
const before = await api(`${T}/memory/settings`);
console.log(`Workspace ${me.tenant.name} · ${repo.fullName} · ${requests.length} pairs · memory budget ${budget} vs 0`);

async function runOne(text, arm) {
    await api(`${T}/memory/settings`, { budgetTokens: arm === 'on' ? budget : 0, knowledgeTokens: arm === 'on' ? before.knowledgeTokens : 0 });
    const { workItemId } = await api(`${T}/work-items`, { repoId: repo.id, rawRequest: text });   // identical text in both arms
    const t0 = Date.now();
    for (;;) {
        await sleep(10_000);
        const v = await api(`${T}/work-items/${workItemId}`);
        if (v.status === 'running' || v.status === 'queued') { if (Date.now() - t0 > 40 * 60_000) throw new Error(`${workItemId} took over 40 minutes`); continue; }
        const e = v.engine || {}, stage = (v.gate && v.gate.stage) || (e.status && e.status.stage) || '';
        const cost = Object.values((e.trace && e.trace.perStageCost) || {}).reduce((s, x) => s + (Number(x) || 0), 0);
        const q = e.quality && e.quality[stage];
        const used = (v.memoryUsed && v.memoryUsed[stage]) || { notes: [], tokens: 0 };
        await api(`${T}/work-items/${workItemId}/close`, { reason: 'memory A/B test run' }).catch(() => undefined);
        return { arm, workItemId, status: v.status, stage, tokens: cost || (v.runs || []).reduce((s, r) => s + (r.costTokens || 0), 0), quality: q ? q.score : null, revisions: q ? (q.revisions ?? q.attempts ?? null) : null, notes: used.notes.length, memTokens: used.tokens, minutes: Math.round((Date.now() - t0) / 6000) / 10 };
    }
}

const rows = [];
const restore = () => api(`${T}/memory/settings`, { budgetTokens: before.budgetTokens, knowledgeTokens: before.knowledgeTokens }).catch(() => undefined);
process.on('SIGINT', async () => { console.error('\ninterrupted — putting the workspace settings back'); await restore(); process.exit(130); });
try {
    for (let i = 0; i < requests.length; i++) {
        const order = i % 2 ? ['on', 'off'] : ['off', 'on'];   // alternate which arm goes first
        for (const arm of order) { const r = await runOne(requests[i], arm); rows.push({ pair: i + 1, ...r }); console.log(JSON.stringify(rows.at(-1))); }
    }
} finally {
    await restore();   // put the workspace back as it was
}

const median = (xs) => { const a = xs.filter((x) => x != null).sort((p, q) => p - q); return a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : null; };
const arm = (k) => rows.filter((r) => r.arm === k);
const diffs = []; for (let i = 1; i <= requests.length; i++) { const on = rows.find((r) => r.pair === i && r.arm === 'on'), off = rows.find((r) => r.pair === i && r.arm === 'off'); if (on && off && off.tokens) diffs.push((on.tokens - off.tokens) / off.tokens); }
const report = {
    pairs: requests.length,
    off: { medianTokens: median(arm('off').map((r) => r.tokens)), medianQuality: median(arm('off').map((r) => r.quality)), medianRevisions: median(arm('off').map((r) => r.revisions)) },
    on: { medianTokens: median(arm('on').map((r) => r.tokens)), medianQuality: median(arm('on').map((r) => r.quality)), medianRevisions: median(arm('on').map((r) => r.revisions)), medianNotesGiven: median(arm('on').map((r) => r.notes)) },
    pairedTokenChange: diffs.length ? `${(median(diffs) * 100).toFixed(1)}% median (on vs off, same request)` : null,
    verdict: requests.length < 10 ? 'too few pairs to call — run at least 10' : 'compare quality and revisions first; a token change under ~15% is within noise',
};
console.log('\n' + JSON.stringify(report, null, 2));
fs.writeFileSync(`memory-ab-${Date.now()}.json`, JSON.stringify({ report, rows }, null, 2));
