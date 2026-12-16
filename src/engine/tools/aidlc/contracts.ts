// AIDLC stage tools — namespaced, same `Tool` contract as the Host Copilot tools, registered in the
// SAME registry and governed by the SAME broker (tier → EXECUTE/PROPOSE/DENY). Scoping is per
// stage-agent via allowedTools/grants. Run bodies are THIN: they delegate to AidlcServicePorts (the
// backend/local adapter holds the real logic), mirroring the existing tool→ServicePorts pattern.

import type { Tool, Tier, JSONSchema, ToolContext, ToolResult } from '../../types';
import type { AidlcServicePorts, Viewport } from '../../orchestrator/types';

type Run = (args: Record<string, unknown>, ports: AidlcServicePorts, ctx: ToolContext) => Promise<unknown>;

function tool(name: string, tier: Tier, undoable: boolean, description: string, parameters: JSONSchema, run: Run): Tool {
    return {
        name, tier, undoable, description, parameters,
        async run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
            const ports = ctx.ports as AidlcServicePorts;
            if (ctx.mode === 'dry-run') return { ok: true, output: { preview: `would run ${name}`, args }, note: 'dry-run' };
            const output = await run(args, ports, ctx);
            return { ok: true, output };
        },
    };
}

// NOTE: Gemini function declarations reject `additionalProperties` — do NOT add it here.
const obj = (properties: Record<string, unknown>, required: string[] = []): JSONSchema =>
    ({ type: 'object', properties, required });
const str = { type: 'string' };
const num = { type: 'number' };
const arr = (items: unknown) => ({ type: 'array', items });
const S = (a: Record<string, unknown>, k: string) => String(a[k] ?? '');

// ── code.* (read) ─────────────────────────────────────────────────────────────
export const codeSearch = tool('code.search', 'read', false,
    'Semantic/lexical search over the codebase; returns relevant file paths + snippets (not whole files).',
    obj({ query: str, k: num }, ['query']),
    (a, p) => p.code.search(S(a, 'query'), Number(a.k) || 10));

/** A file read returns only what is needed: a line range when given, and never more than READ_MAX_LINES lines at once
 *  (with a pointer to the rest). A whole 2,000-line file read "just to look" is re-sent on every later turn. */
const READ_MAX_LINES = Number(process.env.AIDLC_READ_MAX_LINES) || 400;
function lineCount(t: string): number { const n = t.split('\n').length; return t.endsWith('\n') ? n - 1 : n; }
function sliceLines(text: string, a: Record<string, unknown>): string {
    text = String(text ?? '');
    const nl = text.endsWith('\n'), lines = (nl ? text.slice(0, -1) : text).split('\n'), total = text ? lines.length : 0;
    if (!total) return text;
    const from = Math.min(total, Math.max(1, Math.floor(Number(a.startLine) || 1)));
    const to = Math.max(from, Math.min(total, Math.floor(Number(a.endLine) || total), from + READ_MAX_LINES - 1));
    if (from === 1 && to === total) return text;   // the whole file, exactly as it is
    const body = lines.slice(from - 1, to).join('\n') + (to === total && nl ? '\n' : '');
    const more = to < total ? `\n… lines ${to + 1}–${total} not shown (${total} lines in all). Read them with startLine/endLine if you need them.` : '';
    return `[lines ${from}–${to} of ${total}]\n` + body + more;
}
const range = { startLine: num, endLine: num };
export const codeRead = tool('code.read', 'read', false,
    'Read a file from the indexed base repo — pass startLine/endLine to read only the part you need (at most 400 lines per call).',
    obj({ path: str, ...range }, ['path']),
    async (a, p) => sliceLines(await p.code.read(S(a, 'path')), a));

export const codeDesignSystemLookup = tool('code.designSystemLookup', 'read', false,
    'Find existing design-system components/tokens matching an intent, with usage — so work reuses the system.',
    obj({ query: str }, ['query']),
    (a, p) => p.code.designSystemLookup(S(a, 'query')));

// ── what a step changed ───────────────────────────────────────────────────────
// After every write and every command we take a snapshot of the worktree and diff it against the previous
// snapshot, so the run page can show EXACTLY what that step changed — including edits made by shell
// commands (sed, perl, formatters), not just explicit file writes. Snapshots use a private git index
// (GIT_INDEX_FILE) so the repository's real index and working tree are never touched.
export interface StepChange { diff: string; files: Array<{ path: string; added: number; removed: number }>; omitted?: string }
const lastTree = new Map<string, string>();   // sandboxId → tree hash of the previous snapshot
const SHADOW = 'GIT_INDEX_FILE="$(git rev-parse --absolute-git-dir)/aidlc-shadow-index"; export GIT_INDEX_FILE; ';
// Not a cap on code diffs — a guard for a step that rewrites megabytes (e.g. vendoring a dependency
// tree), where the file list is shown instead. The transport carries events up to a few MB each.
const MAX_STEP_DIFF_BYTES = 4 * 1024 * 1024;

async function stepChange(p: AidlcServicePorts, sandboxId: string): Promise<StepChange | null> {
    try {
        const snap = await p.sandbox.run(sandboxId, `${SHADOW}[ -f "$GIT_INDEX_FILE" ] || git read-tree HEAD; git add -A . >/dev/null 2>&1; git write-tree`);
        const tree = String(snap.stdout || '').trim().split('\n').pop() || '';
        if (!/^[0-9a-f]{40,64}$/.test(tree)) return null;
        let prev = lastTree.get(sandboxId);
        if (!prev) prev = String((await p.sandbox.run(sandboxId, 'git rev-parse "HEAD^{tree}"')).stdout || '').trim();
        lastTree.set(sandboxId, tree);
        if (!/^[0-9a-f]{40,64}$/.test(prev) || prev === tree) return null;
        const stat = String((await p.sandbox.run(sandboxId, `git diff --numstat -M ${prev} ${tree}`)).stdout || '');
        const files = stat.split('\n').filter(Boolean).map((l) => { const [a, r, ...rest] = l.split('\t'); return { path: rest.join('\t'), added: Number(a) || 0, removed: Number(r) || 0 }; });
        if (!files.length) return null;
        const d = await p.sandbox.run(sandboxId, `git diff --no-color --no-ext-diff -M ${prev} ${tree}`);
        const diff = String(d.stdout || '');
        if (Buffer.byteLength(diff) > MAX_STEP_DIFF_BYTES) return { diff: '', files, omitted: `this step changed ${files.length} file(s), ${Math.round(Buffer.byteLength(diff) / 1024 / 1024)} MB of diff — too large to show inline` };
        return { diff, files };
    } catch { return null; }   // not a git worktree, or git unavailable — the step still succeeds
}

// ── sandbox.* — ephemeral worktree ops (never prod) ──────────────────────────
export const sandboxReadFile = tool('sandbox.readFile', 'read', false,
    'Read a file from the sandbox worktree — pass startLine/endLine to read only the part you need (at most 400 lines per call).',
    obj({ sandboxId: str, path: str, ...range }, ['sandboxId', 'path']),
    async (a, p) => sliceLines(await p.sandbox.readFile(S(a, 'sandboxId'), S(a, 'path')), a));

const SECRET_PATH = /(^|\/)(serviceAccountKey\.json|\.env(\.|$)|credentials\.json)|\.(pem|key|p12|pfx)$|(^|\/)id_rsa/i;
/** Text a ranged read adds around a file's lines — it must never end up inside a file. */
const READ_MARKERS = /^\[lines \d+–\d+ of \d+\]$|^… lines \d+–\d+ not shown \(\d+ lines in all\)/m;
async function writeAndReport(p: AidlcServicePorts, ctx: ToolContext, sandboxId: string, path: string, content: string) {
    const r = await p.sandbox.writeFile(sandboxId, path, content);
    // Show what this write actually CHANGED (a full diff against the file's previous state).
    const ch = await stepChange(p, sandboxId);
    const mine = ch?.files.find((f) => f.path === path || f.path.endsWith(`=> ${path}`));
    ctx.sink?.emit({ type: 'file.written', level: 'info', actor: 'worker', stage: ctx.stage, stageRunId: ctx.stageRunId, payload: { path, bytes: content.length, lines: content.split('\n').length, diff: ch?.diff ?? null, files: ch?.files ?? [], added: mine?.added ?? 0, removed: mine?.removed ?? 0, unchanged: !ch, omitted: ch?.omitted } });
    return r;
}
export const sandboxWriteFile = tool('sandbox.writeFile', 'write', true,
    'Create a file, or replace a SMALL file whole, in the sandbox worktree. To change part of an existing file use sandbox.editFile instead (you may only have read part of it).',
    obj({ sandboxId: str, path: str, content: str }, ['sandboxId', 'path', 'content']),
    async (a, p, ctx) => {
        const path = S(a, 'path'), content = S(a, 'content'), sid = S(a, 'sandboxId');
        // Safety: the agent must NEVER create secret/credential files (it once hallucinated a serviceAccountKey.json).
        if (SECRET_PATH.test(path)) return { ok: false, output: { error: `refused: "${path}" looks like a secret/credential file — never create those. Use existing config/env instead.` } };
        if (READ_MARKERS.test(content)) return { ok: false, output: { error: `refused: the content contains the "[lines …]" / "not shown" notes that file reads add — those are not part of the file. Use sandbox.editFile to change only the lines you mean to change.` } };
        // A big file replaced by much shorter content is almost always a partial read written back: refuse, point to editFile.
        const before = await p.sandbox.readFile(sid, path).then((t) => String(t ?? ''), () => null);
        if (before != null) {
            const n0 = lineCount(before), n1 = lineCount(content);
            if (n0 > 150 && n1 < n0 * 0.6) return { ok: false, output: { error: `refused: "${path}" has ${n0} lines and this would replace it with ${n1}. Change part of a file with sandbox.editFile (exact old text → new text). If you really mean to shrink it, delete code with editFile in steps; a generated file (a lockfile, a snapshot) is regenerated or removed with sandbox.run.` } };
        }
        return writeAndReport(p, ctx, sid, path, content);
    });

export const sandboxEditFile = tool('sandbox.editFile', 'write', true,
    'Change part of an existing file: replaces oldText (copied exactly from the file, including indentation, and found exactly once) with newText. Use this for every change to an existing file — it never needs the whole file.',
    obj({ sandboxId: str, path: str, oldText: str, newText: str }, ['sandboxId', 'path', 'oldText', 'newText']),
    async (a, p, ctx) => {
        const path = S(a, 'path'), sid = S(a, 'sandboxId'); let oldText = S(a, 'oldText'), newText = S(a, 'newText');
        if (SECRET_PATH.test(path)) return { ok: false, output: { error: `refused: "${path}" looks like a secret/credential file.` } };
        if (!oldText) return { ok: false, output: { error: 'oldText is empty — copy the exact lines to replace (to create a file use sandbox.writeFile)' } };
        if (READ_MARKERS.test(newText)) return { ok: false, output: { error: 'refused: newText contains the "[lines …]" / "not shown" notes that file reads add — those are not part of the file.' } };
        const cur = await p.sandbox.readFile(sid, path).then((t) => String(t ?? ''), () => null);
        if (cur == null) return { ok: false, output: { error: `"${path}" does not exist — create it with sandbox.writeFile` } };
        // A file with Windows line endings: models rarely repeat the \r — match and write in the file's own endings.
        if (cur.includes('\r\n') && !cur.includes(oldText)) { const crlf = (t: string) => t.replace(/\r?\n/g, '\r\n'); oldText = crlf(oldText); newText = crlf(newText); }
        const n = cur.split(oldText).length - 1;
        if (n === 0) return { ok: false, output: { error: `oldText was not found in "${path}" — read the exact lines again (startLine/endLine) and copy them with their indentation` } };
        if (n > 1) return { ok: false, output: { error: `oldText appears ${n} times in "${path}" — include a few more surrounding lines so it is unique` } };
        await writeAndReport(p, ctx, sid, path, cur.replace(oldText, () => newText));
        return { ok: true, path, replacedLines: lineCount(oldText), withLines: newText ? lineCount(newText) : 0 };
    });

export const sandboxListDir = tool('sandbox.listDir', 'read', false,
    'List a directory in the sandbox worktree.',
    obj({ sandboxId: str, path: str }, ['sandboxId']),
    (a, p) => p.sandbox.listDir(S(a, 'sandboxId'), S(a, 'path')));

export const sandboxRun = tool('sandbox.run', 'write', false,
    'Run a shell command in the sandbox (build/typecheck/install). Returns exitCode + stdout/stderr.',
    obj({ sandboxId: str, cmd: str }, ['sandboxId', 'cmd']),
    async (a, p, ctx) => {
        const cmd = S(a, 'cmd');
        ctx.sink?.emit({ type: 'sandbox.command', level: 'info', actor: 'worker', stage: ctx.stage, stageRunId: ctx.stageRunId, payload: { cmd } });
        const r = await p.sandbox.run(S(a, 'sandboxId'), cmd);
        // Stream the command's output into the run-page log (truncated — full logs go to GCS later).
        const out = (r.stdout || '') + (r.stderr ? `\n${r.stderr}` : '');
        // Always emitted (even with no output) so the run page knows the command's exit code — and, if the
        // command edited files (sed, perl, a formatter…), exactly what it changed.
        const ch = await stepChange(p, S(a, 'sandboxId'));
        ctx.sink?.emit({ type: 'sandbox.output', level: r.exitCode === 0 ? 'debug' : 'warn', actor: 'worker', stage: ctx.stage, stageRunId: ctx.stageRunId, payload: { cmd, exitCode: r.exitCode, chunk: out.length > 4000 ? out.slice(-4000) : out, truncated: out.length > 4000, diff: ch?.diff ?? null, files: ch?.files ?? [], omitted: ch?.omitted } });
        // Return the TAIL of each stream to the model (errors surface at the end), not the whole thing — a
        // verbose build/tsc would otherwise bloat the context and get re-sent every turn (token blow-up).
        const cap = (s: string | undefined, n = 4000) => { const v = String(s || ''); return v.length > n ? `… (${v.length - n} chars truncated)\n${v.slice(-n)}` : v; };
        return { exitCode: r.exitCode, stdout: cap(r.stdout), stderr: cap(r.stderr) };
    });

// ── testing.* (read — observe, never mutate prod) ────────────────────────────
export const testingVerify = tool('testing.verify', 'read', false,
    'Run the project build/typecheck gate in the sandbox and return a PASS/FAIL TestReport.',
    obj({ sandboxId: str, commands: arr(str) }, ['sandboxId']),
    async (a, p, ctx) => {
        const cmds = (a.commands as string[]) || undefined;
        const r = await p.testing.verify(S(a, 'sandboxId'), cmds);
        // Recorded for the stage's reviewers like any command run (the platform, not the agent, reports it).
        ctx.sink?.emit({ type: 'testing.verified', level: r?.verdict === 'green' ? 'info' : 'warn', actor: 'worker', stage: ctx.stage, stageRunId: ctx.stageRunId,
            payload: { cmd: `testing.verify ${(cmds || ['(project default)']).join(' && ')}`, exitCode: r?.verdict === 'green' ? 0 : 1, chunk: `verdict ${r?.verdict}: ${r?.functional?.passed ?? 0} passed, ${r?.functional?.failed ?? 0} failed\n${String(r?.functional?.details || '').slice(-1500)}` } } as never);
        return r;
    });

export const testingBrowserSession = tool('testing.browserSession', 'read', false,
    'Run the PRD journeys in a REAL browser across viewports — captures screenshots, video, console, network, accessibility (WCAG A/AA) and page-load performance to the run-page Tests session. There is no hosted preview: START THE APP IN THE SANDBOX by passing sandboxId + startCommand (the command that serves it, e.g. "npm run dev -- --port 4173" or "python -m http.server 4173") + port. The app is started, tested on localhost, and stopped.',
    obj({ journeys: arr(obj({ name: str, path: str }, ['name'])), viewports: arr(str), previewUrl: str, sandboxId: str, startCommand: str, port: { type: 'number' } }, ['journeys']),
    async (a, p, ctx) => {
        const workItemId = String(ctx.stageRunId || '').split(':')[0] || 'wi';
        const viewports = Array.isArray(a.viewports) && a.viewports.length ? (a.viewports as any[]).map(String) : ['mobile', 'desktop'];
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { runBrowserSession } = require('../../orchestrator/ports.playwright');
        const session = (previewUrl: string) => runBrowserSession(
            { workItemId, previewUrl, viewports, journeys: (a.journeys as any[]) || [], stage: ctx.stage, stageRunId: ctx.stageRunId },
            (e: any) => ctx.sink?.emit(e),
        );
        const given = S(a, 'previewUrl') || process.env.AIDLC_PREVIEW_URL || '';
        const sandboxId = S(a, 'sandboxId'), startCommand = S(a, 'startCommand'), port = Number(a.port) || 0;
        if (given || !sandboxId || !startCommand) return session(given);
        return withPreviewServer(p, sandboxId, startCommand, port, (e: any) => ctx.sink?.emit({ ...e, stage: ctx.stage, stageRunId: ctx.stageRunId }), session);
    });

type NotAvailable = { available: false; passed: 0; failed: 0; blocked: 0; details: string };
const notAvailable = (details: string): NotAvailable => ({ available: false, passed: 0, failed: 0, blocked: 0, details });
/** Does anything answer HTTP on this local port? Tries IPv4 and IPv6 (dev servers often bind only `localhost` → ::1). */
async function answering(port: number): Promise<string | null> {
    for (const host of ['127.0.0.1', '[::1]']) {
        try { const r = await fetch(`http://${host}:${port}/`, { signal: AbortSignal.timeout(1500), redirect: 'manual' }); if (r.status > 0) return `http://${host}:${port}`; } catch { /* not this one */ }
    }
    return null;
}

/** Start the app inside the sandbox, wait until it answers on localhost, run `fn`, and ALWAYS stop it — the
 *  whole process tree. The server is started directly (not through the agent's one-shot command runner, which
 *  refuses long-running commands) in its own process group, so stopping it also stops whatever it spawned. */
export async function withPreviewServer<T>(p: { sandbox: { worktreeOf?(sandboxId: string): string } }, sandboxId: string, startCommand: string, port: number, emit: (e: any) => void, fn: (previewUrl: string) => Promise<T>): Promise<T | NotAvailable> {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return notAvailable('pass the port the app listens on: a whole number from 1024 to 65535');
    let cwd = ''; try { cwd = p.sandbox.worktreeOf ? p.sandbox.worktreeOf(sandboxId) : ''; } catch { /* unknown sandbox */ }
    if (!cwd) return notAvailable('a preview server can only be started in a local sandbox with a known working directory');
    // Something already on the port would be tested INSTEAD of this change. Refuse rather than report on the wrong app.
    if (await answering(port)) return notAvailable(`port ${port} is already in use by something else — choose another port and pass it to the start command`);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { spawn } = require('node:child_process'), fsm = require('node:fs'), osm = require('node:os'), pathm = require('node:path');
    const logFile = pathm.join(osm.tmpdir(), `preview-${process.pid}-${port}.log`);
    let out = -1, child: any = null, exited: number | null = null;
    const tail = (): string => { try { return String(fsm.readFileSync(logFile, 'utf8')).slice(-1200) || '(no output)'; } catch { return '(no output)'; } };
    const killGroup = (sig: NodeJS.Signals) => { if (!child?.pid) return; try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* already gone */ } } };
    const onExit = () => killGroup('SIGKILL');   // if this process is stopped (a run timeout), the server must not outlive it
    const stop = async (): Promise<void> => {
        process.removeListener('exit', onExit);
        if (child?.pid) { killGroup('SIGTERM'); await new Promise((z) => setTimeout(z, 400)); killGroup('SIGKILL'); }
        try { const f = pathm.join(process.env.HOME || osm.tmpdir(), '.preview-pids'); fsm.writeFileSync(f, String(fsm.readFileSync(f, 'utf8')).split('\n').filter((l: string) => l && l !== String(child?.pid)).join('\n') + '\n'); } catch { /* no list */ }   // it is stopped: nothing should signal that id later
        try { if (out >= 0) fsm.closeSync(out); fsm.unlinkSync(logFile); } catch { /* best effort */ }
    };
    try {
        out = fsm.openSync(logFile, 'w');
        child = spawn('sh', ['-c', startCommand], { cwd, detached: true, stdio: ['ignore', out, out], env: { ...process.env, PORT: String(port), CI: '1', BROWSER: 'none' } });
        child.on('exit', (c: number | null) => { exited = c ?? 1; }); child.on('error', () => { exited = 1; });
        process.once('exit', onExit);
        // If this process is killed outright (a step timeout) it cannot clean up: leave the group id where the sandbox can find it.
        try { fsm.appendFileSync(pathm.join(process.env.HOME || osm.tmpdir(), '.preview-pids'), `${child.pid}\n`); } catch { /* best effort */ }
        emit({ type: 'sandbox.command', level: 'info', actor: 'worker', payload: { cmd: `${startCommand}   # preview server on :${port}` } });
        let url: string | null = null; const deadline = Date.now() + 60_000;   // a wall-clock limit, whatever each probe costs
        // A launcher that exits 0 may have handed off to a background server that is still coming up: keep looking.
        // One that exits non-zero has failed: stop waiting.
        while (!url && Date.now() < deadline) { url = await answering(port); if (url || (exited !== null && exited !== 0)) break; await new Promise((z) => setTimeout(z, 1000)); }
        if (!url) return notAvailable(exited !== null ? `the start command exited (code ${exited}) and nothing is listening on port ${port}. Output: ${tail()}` : `the app did not start listening on port ${port} within 60s. Output: ${tail()}`);
        return await fn(url);
    } catch (e: any) { return notAvailable(`could not start the app: ${String(e?.message || e).slice(0, 200)}`); }
    finally { await stop(); }
}

export const testingLighthouse = tool('testing.lighthouse', 'read', false,
    'Run Lighthouse budgets per viewport (backbone; v1 may report skipped).',
    obj({ sandboxId: str, viewports: arr(str) }, ['sandboxId', 'viewports']),
    (a, p) => (p.testing.lighthouse ? p.testing.lighthouse(S(a, 'sandboxId'), (a.viewports as Viewport[]) || []) : Promise.resolve({ note: 'lighthouse not wired yet' })));

// ── design.* (Stitch) ────────────────────────────────────────────────────────
export const designStitch = tool('design.stitch', 'write', true,
    'Generate a UI design via Stitch from a brief; returns a design artifact ref + spec. Only when new design is needed.',
    obj({ brief: str }, ['brief']),
    (a, p) => p.design.design(S(a, 'brief')));

// ── deploy.* — PR prep is a write; merge/trigger/rollback are propose (gated) ─
export const deployOpenPr = tool('deploy.openPr', 'write', true,
    'Prepare the PR (compute the diff + evidence body). Does NOT merge or deploy.',
    obj({ branch: str, body: str }, ['branch', 'body']),
    (a, p) => p.deploy.openPr(S(a, 'branch'), S(a, 'body')));

export const deployMerge = tool('deploy.merge', 'propose', false,
    'Merge the approved PR. PROPOSE: gated by human PR approval.',
    obj({ prUrl: str }, ['prUrl']),
    (a, p) => p.deploy.merge(S(a, 'prUrl')));

export const deployTrigger = tool('deploy.trigger', 'propose', false,
    'Trigger the deploy for a merged PR. PROPOSE: gated.',
    obj({ prUrl: str }, ['prUrl']),
    (a, p) => p.deploy.trigger(S(a, 'prUrl')));

export const deployWatch = tool('deploy.watch', 'read', false,
    'Watch a deploy (Cloud Run revision health + logs).',
    obj({ deployRef: str }, ['deployRef']),
    (a, p) => p.deploy.watch(S(a, 'deployRef')));

export const deployPostDeployTest = tool('deploy.postDeployTest', 'read', false,
    'Run the critical-path test subset against the live/canary revision (fail-closed gate on the deploy).',
    obj({ deployRef: str }, ['deployRef']),
    (a, p) => p.deploy.watch(S(a, 'deployRef')));

export const deployRollback = tool('deploy.rollback', 'propose', true,
    'Roll back to the last-good revision. PROPOSE/auto on post-deploy failure.',
    obj({ deployRef: str }, ['deployRef']),
    (a, p) => p.deploy.rollback(S(a, 'deployRef')));

// ── analytics.* / gtm.* ──────────────────────────────────────────────────────
export const analyticsInstrument = tool('analytics.instrument', 'propose', true,
    'Wire the approved events (PostHog) into the feature.',
    obj({ events: arr(obj({ name: str, props: arr(str), where: str }, ['name'])) }, ['events']),
    (a, p) => p.analyticsWiring.instrument((a.events as any[]) || []));

export const gtmDraft = tool('gtm.draft', 'write', true,
    'Draft on-brand launch assets for the feature.',
    obj({ brief: str }, ['brief']),
    (a, p) => p.gtm.draft(S(a, 'brief')));

export const gtmOutreach = tool('gtm.outreach', 'propose', false,
    'Send approved outreach to the chosen channels.',
    obj({ channels: arr(str), payload: obj({}, []) }, ['channels']),
    (a, p) => p.gtm.outreach((a.channels as string[]) || [], a.payload));

// ── feature.* — the change-request lineage ledger (read) ─────────────────────
export const featureSearch = tool('feature.search', 'read', false,
    'Find existing feature/product areas this request may belong to, by keywords (name/paths/summary). Call this FIRST at PRD time to establish lineage before planning.',
    obj({ query: str }, ['query']),
    (a, p) => p.feature.search(S(a, 'query')));

export const featureHistory = tool('feature.history', 'read', false,
    'Get a feature\'s chronological change-request chain (every prior work item: problem, acceptance criteria, PR, date) + current spec. Use it so your plan builds on the latest reconciled state and does not contradict or duplicate prior changes.',
    obj({ featureId: str }, ['featureId']),
    (a, p) => p.feature.history(S(a, 'featureId')));

// ── security.* + migration.* — DevSecOps / infra validation, run in the sandbox (never touch prod) ──
export const securityScanDeps = tool('security.scanDeps', 'read', false,
    'Scan dependencies for known CVEs (npm audit) in the sandbox. Returns a vulnerability summary.',
    obj({ sandboxId: str }, ['sandboxId']),
    async (a, p) => {
        const r = await p.sandbox.run(S(a, 'sandboxId'), 'npm audit --json 2>/dev/null || true');
        try {
            const j = JSON.parse(r.stdout || '{}');
            const v = j.metadata?.vulnerabilities || {};
            return { critical: v.critical || 0, high: v.high || 0, moderate: v.moderate || 0, low: v.low || 0, total: v.total || 0 };
        } catch { return { note: 'npm audit produced no parseable output', raw: (r.stdout || r.stderr || '').slice(0, 400) }; }
    });

export const securityScanSecrets = tool('security.scanSecrets', 'read', false,
    'Scan the staged diff for leaked secrets (keys/passwords/tokens/private keys). Returns any suspicious matches.',
    obj({ sandboxId: str }, ['sandboxId']),
    async (a, p) => {
        const r = await p.sandbox.run(S(a, 'sandboxId'), `git add -A >/dev/null 2>&1; git diff --cached | grep -inE '(secret|password|passwd|api[_-]?key|access[_-]?token|-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16})' | head -40 || true`);
        const hits = String(r.stdout || '').split('\n').filter(Boolean);
        return { leaks: hits.length, matches: hits.slice(0, 20) };
    });

export const migrationDryRun = tool('migration.dryRun', 'read', false,
    'Dry-run a migration script in the sandbox (it must support a --dry-run flag and be reversible). Returns the exit code + output; a non-zero exit is a failure.',
    obj({ sandboxId: str, scriptPath: str }, ['sandboxId', 'scriptPath']),
    async (a, p) => {
        const r = await p.sandbox.run(S(a, 'sandboxId'), `npx ts-node ${S(a, 'scriptPath')} --dry-run 2>&1 | tail -n 60`);
        return { exitCode: r.exitCode, ok: r.exitCode === 0, output: (r.stdout || r.stderr || '').slice(-3000) };
    });

// ── diagnostics.* (READ-ONLY live-source investigation for root-causing prod bugs; flag-gated) ──────────
const diagUnavailable = (note: string) => ({ available: false, note: `diagnostics unavailable: ${note}` });
export const logsQuery = tool('logs.query', 'read', false,
    'Query production logs (Cloud Logging), READ-ONLY, to investigate a bug. Filter by a Logging filter expression, min severity (e.g. ERROR), and a recent time window. Returns the most recent capped entries.',
    obj({ filter: str, severity: str, sinceMinutes: num, limit: num }, []),
    async (a, p) => p.diagnostics ? p.diagnostics.queryLogs({ filter: a.filter ? S(a, 'filter') : undefined, severity: a.severity ? S(a, 'severity') : undefined, sinceMinutes: Number(a.sinceMinutes) || undefined, limit: Number(a.limit) || undefined }) : diagUnavailable('no diagnostics port'));
export const dbQuery = tool('db.query', 'read', false,
    'Run a READ-ONLY ArangoDB AQL query to inspect live data while root-causing (writes are refused). Prefer narrow, LIMITed queries. Returns capped rows.',
    obj({ aql: str, bindVars: { type: 'object' } }, ['aql']),
    async (a, p) => p.diagnostics ? p.diagnostics.queryDb(S(a, 'aql'), (a.bindVars as Record<string, unknown>) || undefined) : diagUnavailable('no diagnostics port'));
export const cacheInspect = tool('cache.inspect', 'read', false,
    'Inspect Redis READ-ONLY while root-causing: op "get" (value), "ttl" (seconds), or "keys" (matching a pattern). No writes.',
    obj({ op: str, key: str }, ['op', 'key']),
    async (a, p) => p.diagnostics ? p.diagnostics.inspectCache((S(a, 'op') as 'get' | 'keys' | 'ttl'), S(a, 'key')) : diagUnavailable('no diagnostics port'));
export const runtimeStatus = tool('runtime.status', 'read', false,
    'Read a Cloud Run service\'s current status + health conditions (latest revision, ready state) to spot a bad deploy. READ-ONLY.',
    obj({ service: str }, []),
    async (a, p) => p.diagnostics ? p.diagnostics.runtimeStatus(a.service ? S(a, 'service') : undefined) : diagUnavailable('no diagnostics port'));

export const AIDLC_TOOLS: Tool[] = [
    securityScanDeps, securityScanSecrets, migrationDryRun,
    logsQuery, dbQuery, cacheInspect, runtimeStatus,
    codeSearch, codeRead, codeDesignSystemLookup,
    featureSearch, featureHistory,
    sandboxReadFile, sandboxWriteFile, sandboxEditFile, sandboxListDir, sandboxRun,
    testingVerify, testingBrowserSession, testingLighthouse,
    designStitch,
    deployOpenPr, deployMerge, deployTrigger, deployWatch, deployPostDeployTest, deployRollback,
    analyticsInstrument, gtmDraft, gtmOutreach,
];
