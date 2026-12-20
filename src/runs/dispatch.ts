// Run dispatch — the core flow, tenant-scoped end to end. This is where the platform's guarantees compose:
//   resolve per-tenant config → enforce concurrency → mint a REPO-SCOPED short-lived GitHub token →
//   JIT-fetch the tenant's secrets → create an ISOLATED sandbox → run the engine inside it →
//   ALWAYS tear the sandbox down (secrets die with it) → meter the cost.
// Every collaborator is an interface, so this is fully testable with mocks (see test/run.ts) and provider-
// agnostic (E2B/Firecracker, Vault, Postgres swap in without touching this file). The `engine` seam is where
// the hardened AIDLC Supervisor is plugged in (Phase-1 port); the scaffold stubs it.

import { PLATFORM_MIN_RATE } from '../billing/offpeak';
import { billableTokens } from '../billing/meter';
import { embedTexts } from '../context/embed';
import { docMutate } from '../db/store';
import { selectFor, memoryBudget, knowledgeBudget, noteUses } from '../memory/memory';
import { selectKnowledge } from '../memory/knowledge';
import { DEFAULT_MEMORY_BUDGET, type MemoryNote } from '../memory/pick';
import { syncVectors, semanticPaths, embedConfig, type EmbedCfg } from '../context/embed';
const embedFor = (deps: { embeddings?(t: string): Promise<EmbedCfg | null> }, tenantId: string): Promise<EmbedCfg | null> => (deps.embeddings ? deps.embeddings(tenantId).catch(() => null) : Promise.resolve(embedConfig()));
import type { DataStore } from '../db/store';
import type { TenantContext } from '../tenancy/context';
import type { SandboxProvider, Sandbox } from '../sandbox/provider';
import type { SecretProvider } from '../secrets/provider';
import type { Meter } from '../billing/meter';
import type { Run, RunState, ResolvedConfig } from '../types';
import { resolveConfig } from '../tenancy/config';
import type { RunAction, JobAttachment } from './job';

/** Mints a short-lived token scoped to ONE repo (wraps onboarding/github.mintInstallationToken in prod). */
export interface GitHubTokenMinter {
    mintRepoToken(installationGhId: number, repoFullName: string): Promise<string>;
}

export interface EngineRunInput {
    ctx: TenantContext;
    run: Run;
    sandbox: Sandbox;
    config: ResolvedConfig;
    secrets: Record<string, string>;   // JIT tenant secrets (model key, GitHub App creds) — never persisted
    cloneToken?: string;               // short-lived repo-scoped GitHub App token ('' when the tenant uses their own token)
    action?: RunAction;                // what this step does (default: start the pipeline)
    engineItem?: unknown;              // the engine's persisted work-item document (absent on start)
    autoApproveStages?: string[];      // tenant governance: gates approved without a human (default none)
    rules?: string[];                  // the workspace's standing rules, injected into every stage
    memories?: MemoryNote[];           // active team memories for this work item, best first (each stage takes its share)
    memoryBudget?: number;             // tokens of memory per stage
    knowledge?: string;                // passages from the team's knowledge files closest to this work item (reference, not instructions)
    attachments?: JobAttachment[];     // reference files attached to the work item
    startBranch?: string;              // build on this existing branch ("bring your code")
    spine?: unknown;                   // the repository's saved context index
    semanticPaths?: string[];          // files closest in meaning to the work item (control-plane ranking)
    mode?: 'run' | 'index';
    /** For an index-only run there is no work item: the repository to index is named here. */
    indexRepo?: { fullName: string; defaultBranch: string };
    workflow?: Record<string, unknown>;// lifecycle-package overrides (applied when the work item starts)
    emit: (type: string, payload?: Record<string, unknown>) => Promise<void>;
}
export interface EngineRunOutput { state: RunState; costTokens: number; prUrl?: string; stage?: string; engineItem?: unknown; inputTokens?: number; cachedTokens?: number }
/** The ported AIDLC engine plugs in here. */
export interface Engine { run(input: EngineRunInput): Promise<EngineRunOutput> }

export interface DispatchDeps {
    /** Tokens a run spent through the control plane's model proxy. */
    proxiedTokens?(runId: string): number | Promise<number>;   // billable (cached input at its rate)
    proxiedRawTokens?(runId: string): number | Promise<number>; // every token, for usage figures
    /** The most steps a workspace's plan allows at once (its own setting is capped by this). */
    concurrencyMax?(tenantId: string): Promise<number>;
    /** A step opened a pull request (so GitHub events about it find the work item at once, not when the step ends). */
    prOpened?(tenantId: string, workItemId: string, prUrl: string): Promise<void>;
    /** A step's final state was saved (before the run is marked finished): a freshly merged change starts its release. */
    afterStep?(tenantId: string, workItemId: string): Promise<void>;
    /** Prepaid wallet check for runs that use the platform's model key. */
    credits?: { balance(tenantId: string): Promise<number>; platformKey(): boolean };
    /** Which embeddings endpoint this workspace's index uses: the platform's, its own, or none (null). Absent = the platform's. */
    embeddings?(tenantId: string): Promise<EmbedCfg | null>;
    /** Who asked for this work item (and their groups), and which products its repository belongs to — for team memory. */
    memoryScope?(tenantId: string, workItem: { id: string; createdBy: string }, repoId: string): Promise<{ submitter: { id: string; email?: string; groups: string[] } | null; productIds: string[] }>;
    /** Record which control-plane process owns a run, so another one never reaps it while it is still alive. */
    claimRun?(tenantId: string, runId: string): Promise<void>;
    /** Record what any instance needs to take a run over (work item, repository, action, sandbox, deadline). */
    recordRun?(runId: string, rec: Record<string, unknown>): Promise<void>;
    /** The run is over: remove what was kept so another instance could take it over (sealed secrets included). */
    forgetRun?(runId: string): Promise<void>;
    store: DataStore;
    sandbox: SandboxProvider;
    secrets: SecretProvider;
    github: GitHubTokenMinter;
    engine: Engine;
    meter: Meter;
}

/** Where the engine's durable work-item document is kept (see DataStore.docGet/docPut). */
/** How long one pipeline step may run (a Fix with its reviews can pass 30 minutes). AIDLC_STEP_TIMEOUT_MIN, default 90. */
export const STEP_TIMEOUT_MS = (): number => Math.min(240, Math.max(15, Number(process.env.AIDLC_STEP_TIMEOUT_MIN) || 90)) * 60_000;
export const ENGINE_DOC = 'engine';
export const SETTINGS_DOC = 'settings';
export const RULES_DOC = 'rules';
/** Per work item: the memory ids each stage was given the last time it ran. */
export const MEMORY_USED_DOC = 'memory_used';
/** Per work item: which knowledge files its last step was given. */
export const KNOWLEDGE_USED_DOC = 'knowledge_used';
export const META_DOC = 'wimeta';            // per-work-item metadata the platform owns: source, signal, attachment ids
export const ATTACH_DOC = 'attachments';
export const CONTEXT_DOC = 'context';        // per-repository context index (key = repo id)
export const TOKENS_DOC = 'tokens';
export const RUN_DONE_DOC = 'run_done';      // a run's finish claim (see finishRun)          // per-work-item token totals: { input, cached, total, steps }

/** Lifecycle packages — "start anywhere, stop anywhere". Each is a window over the pipeline, expressed as
 *  the engine's own workflow overrides. Only windows the engine can genuinely honour are offered. */
export const PACKAGES: Record<string, { label: string; window: string; about: string; workflow: Record<string, unknown>; entry?: 'prd' | 'code'; brief?: string }> = {
    // The terminal stage is Analytics & Observability: a verified production release is measured against the success
    // metric its PRD named, and a regression comes back as a proposal. The other packages end at Deploy — deployed and
    // verified when the repository has a deploy target, otherwise merged.
    full: { label: 'Full lifecycle', window: 'Idea → measured', about: 'Every stage and every gate, through deploy and verification to Analytics & Observability, which measures the release and proposes what to build next.', workflow: {} },
    idea_to_production: { label: 'Idea → production', window: 'Idea → Deploy', about: 'Stops once the change is deployed and verified (or merged, where Sliploop does not deploy). You measure and decide what is next yourselves.', workflow: { skipGtm: true, skipAnalytics: true } },
    // Entry-later packages are chosen PER WORK ITEM (they only make sense when that item brings its own work).
    design_to_production: { label: 'Design → production', window: 'Your PRD + design → Deploy', entry: 'prd', about: 'You bring the PRD and the design (attach or paste them). The pipeline records your PRD as written — no PRD or design gate — then builds, tests and ships it.',
        workflow: { skipGtm: true, skipAnalytics: true, autoApproveStages: ['prd', 'ux'] },
        brief: 'THE HUMAN HAS ALREADY WRITTEN AND APPROVED THE PRD (and design) — it is in the request and the attached reference files. In the PRD stage, record it faithfully as the PRD artifact: do not re-scope it, do not add or drop requirements, do not ask to re-approve it. Build exactly that.' },
    code_to_production: { label: 'Code → production', window: 'Your branch → Deploy', entry: 'code', about: 'You bring the code on a branch. The pipeline builds on that branch: runs and adds tests, fixes only what fails, and opens the pull request at your gate.',
        workflow: { skipGtm: true, skipAnalytics: true, autoApproveStages: ['prd', 'ux'] },
        brief: 'THE CHANGE IS ALREADY WRITTEN — it is on the branch you are starting from. Do NOT rewrite, redesign or re-scope it. Your job is to verify and ship it: read what the branch changes, run the existing tests, add the regression tests it is missing, fix ONLY what is broken, and prepare the pull request. If a PRD stage runs, describe what the branch already does.' },
    design_first: { label: 'Design-led', window: 'Idea → Deploy, design always', about: 'Every feature goes through the UX stage and its design gate, even when it could reuse existing screens.', workflow: { skipGtm: true, skipAnalytics: true, requireUx: true } },
};

/** Every run this process is dispatching, from the moment its row exists until it has been finished. This — not the
 *  runner hub, which only covers the middle of that span — is what "this process is looking after the run" means. */
// Kept per control plane (per DispatchDeps), so two instances in one process — the tests — stay as separate as two pods.
interface Life { inflight: Set<string>; phase: Map<string, 'setup' | 'running' | 'finishing'>; cancels: Map<string, string> }
const lives = new WeakMap<object, Life>();
export function lifeOf(deps: object): Life { let l = lives.get(deps); if (!l) { l = { inflight: new Set(), phase: new Map(), cancels: new Map() }; lives.set(deps, l); } return l; }
/** Stop a run this control plane is looking after. true = it will take effect (checked before each setup step, and by the
 *  runner hub the moment the run registers). false = the step has already finished its work and is being saved. */
export function requestCancel(deps: object, runId: string, why: string): boolean {
    const l = lifeOf(deps);
    if (!l.inflight.has(runId) || l.phase.get(runId) === 'finishing') return false;
    l.cancels.set(runId, why); return true;
}
export function cancelReason(deps: object, runId: string): string | undefined { return lifeOf(deps).cancels.get(runId); }

// Two actions on the same work item arriving together (a double-click, the API and the console) must not both
// pass the "nothing is running" check. Serialise the check-and-create per work item.
const starting = new Map<string, Promise<unknown>>();
export async function dispatchRun(deps: DispatchDeps, ctx: TenantContext, workItemId: string, action: RunAction = { type: 'start' }, onRun?: (created: boolean) => void): Promise<Run> {
    // Serialised per WORKSPACE (not per work item): the "is there a free slot / is this item already running" checks
    // and the creation of the run row happen one start at a time, so two simultaneous starts cannot both pass.
    const key = ctx.tenantId;
    const prev = starting.get(key) || Promise.resolve();
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    const mine = prev.then(() => gate);
    starting.set(key, mine);
    await prev;
    let made = false, told = false;
    const done = (created: boolean) => { made = made || created; open(); if (starting.get(key) === mine) starting.delete(key); if (!told && (created || finished)) { told = true; onRun?.(made); } };
    let finished = false;
    try { return await dispatchRunLocked(deps, ctx, workItemId, action, () => done(true)); }
    finally { finished = true; done(false); }
}
async function dispatchRunLocked(deps: DispatchDeps, ctx: TenantContext, workItemId: string, action: RunAction, created: () => void): Promise<Run> {
    const wi = await ctx.getWorkItem(workItemId);
    if (!wi) throw new Error(`work item not found in tenant: ${workItemId}`);
    const repo = await ctx.getRepo(wi.repoId);
    if (!repo) throw new Error(`repo not found in tenant: ${wi.repoId}`);
    if (await ctx.isRepoRemoved(repo.id)) throw new Error(`${repo.fullName} was removed from this workspace — connect it again in Settings → Repositories to continue this work`);
    const tenant = await deps.store.getTenant(ctx.tenantId);
    const config = await resolveConfig(deps.store, ctx.tenantId, tenant?.modelBilling);

    // The work item's spend ceiling, over EVERY step it has run — failed and stopped ones too (the engine's own count
    // only sees stages that finished, so an item that keeps failing could otherwise spend without limit). Cached input at
    // its rate, as billed.
    // Recording a merge (a fact) is never refused — but an item over its ceiling only RECORDS it: the stages after it are not run.
    if (action.type === 'merged' && config.tokenBudgetPerRun) {
        const t = await deps.store.docGet<{ cached: number; total: number }>(ctx.tenantId, TOKENS_DOC, workItemId);
        if (t && billableTokens(t.total || 0, t.cached || 0) >= config.tokenBudgetPerRun) action = { ...action, recordOnly: true };
    }
    if (action.type !== 'start' && action.type !== 'merged' && config.tokenBudgetPerRun) {
        const t = await deps.store.docGet<{ cached: number; total: number }>(ctx.tenantId, TOKENS_DOC, workItemId);
        const used = t ? billableTokens(t.total || 0, t.cached || 0) : 0;
        if (used >= config.tokenBudgetPerRun) throw new Error(`this work item reached its spend ceiling (${used.toLocaleString('en')} of ${config.tokenBudgetPerRun.toLocaleString('en')} tokens, cached input at a tenth) — raise "Token budget per work item" in Settings → Models to continue it`);
    }

    // Concurrency cap (per-tenant, from config).
    const active = (await ctx.listRuns()).filter((r) => r.state === 'running' || r.state === 'queued');
    const capNow = Math.min(config.maxConcurrentRuns, (await deps.concurrencyMax?.(ctx.tenantId)) ?? config.maxConcurrentRuns);
    if (active.length >= capNow) {
        throw new Error(`concurrency cap reached (${capNow} active runs for this tenant)`);
    }

    // One step at a time per work item: a second human action while a step is running would fork its state.
    if (active.some((r) => r.workItemId === workItemId)) throw new Error('this work item is already running — wait for the current step to finish');
    const engineItem = action.type === 'start' ? undefined : await deps.store.docGet(ctx.tenantId, ENGINE_DOC, workItemId);
    if (action.type !== 'start' && !engineItem) throw new Error('this work item has no saved state to continue from — submit it again');
    const governance = (await deps.store.docGet<{ autoApproveStages?: string[]; lifecyclePackage?: string }>(ctx.tenantId, SETTINGS_DOC, 'governance')) || {};
    const rules = (await deps.store.docList<{ text: string; enabled?: boolean }>(ctx.tenantId, RULES_DOC, { limit: 200 }))
        .map((r) => r.data).filter((r) => r && r.enabled !== false && r.text).map((r) => r.text).reverse();   // oldest first
    const meta = await deps.store.docGet<{ attachments?: Array<{ id: string }>; workflow?: Record<string, unknown>; startBranch?: string; guidance?: string }>(ctx.tenantId, META_DOC, workItemId);
    // A package's standing instruction travels as guidance for every stage — NOT inside the request, where it
    // would be mistaken for requirements the change itself must satisfy.
    if (meta?.guidance) rules.push(meta.guidance);
    // A work item that chose its own package uses exactly that; otherwise the workspace's package applies.
    const tenantPkg = PACKAGES[governance.lifecyclePackage || 'full'];
    const workflow = meta?.workflow ?? (tenantPkg && !tenantPkg.entry ? tenantPkg.workflow : {});
    const attachments: JobAttachment[] = [];
    for (const a of (meta?.attachments || []).slice(0, 8)) {
        const d = await deps.store.docGet<JobAttachment>(ctx.tenantId, ATTACH_DOC, a.id);
        if (d?.dataBase64) attachments.push({ name: d.name, mimeType: d.mimeType, dataBase64: d.dataBase64 });
    }

    const run = await ctx.createRun({ workItemId, state: 'queued', costTokens: 0, action: action.type, by: String((action as { by?: string }).by || wi.createdBy || '').slice(0, 254) || undefined });
    const life = lifeOf(deps); life.inflight.add(run.id); life.phase.set(run.id, 'setup');
    try { return await dispatchStarted(deps, ctx, wi, repo, config, run, workItemId, action, engineItem, governance, rules, meta, workflow, attachments, created); }
    finally { life.inflight.delete(run.id); life.phase.delete(run.id); life.cancels.delete(run.id); await deps.forgetRun?.(run.id).catch(() => undefined); }
}
async function dispatchStarted(deps: DispatchDeps, ctx: TenantContext, wi: any, repo: any, config: any, run: Run, workItemId: string, action: RunAction, engineItem: unknown, governance: { autoApproveStages?: string[] }, rules: string[], meta: any, workflow: any, attachments: JobAttachment[], created: () => void): Promise<Run> {
    await deps.claimRun?.(ctx.tenantId, run.id).catch(() => undefined);
    created();   // the run row exists: a concurrent action now sees it and is refused
    const life = lifeOf(deps);
    const checkCancel = (rid: string) => { const why = life.cancels.get(rid); if (why) throw Object.assign(new Error(why), { cancelled: true }); };
    let seq = 0, resync = false;
    const emit = async (type: string, payload?: Record<string, unknown>): Promise<void> => {
        if (resync) { resync = false; const evs = await ctx.listEvents(run.id); seq = Math.max(seq, (evs[evs.length - 1]?.seq ?? -1) + 1); }
        // The engine's checkpoints are STATE, not history: persist the latest document, don't log it.
        if (type === 'engine.checkpoint') { if (payload?.item) await deps.store.docPut(ctx.tenantId, ENGINE_DOC, workItemId, payload.item); return; }
        if (type === 'context.spine') { if (payload?.spine) { await deps.store.docPut(ctx.tenantId, CONTEXT_DOC, repo.id, payload.spine); void embedFor(deps, ctx.tenantId).then((cfg) => syncVectors(deps.store, ctx.tenantId, repo.id, payload.spine as any, cfg)).catch(() => undefined); } return; }
        if (type === 'obs.pr.opened') { const u = String((payload as any)?.payload?.prUrl || (payload as any)?.prUrl || ''); if (u) void deps.prOpened?.(ctx.tenantId, workItemId, u).catch(() => undefined); }
        if (type === 'memory_used' && Array.isArray(payload?.ids) && payload?.stage) {
            const ids = (payload.ids as unknown[]).map(String).slice(0, 100);
            void noteUses(deps.store, ctx.tenantId, ids).catch(() => undefined);
            await docMutate<Record<string, unknown>>(deps.store, ctx.tenantId, MEMORY_USED_DOC, workItemId, (cur) => ({ ...(cur || {}), [String(payload.stage)]: { ids, tokens: Number(payload.tokens) || 0, at: new Date().toISOString() } })).catch(() => undefined);
        }
        await ctx.appendEvent({ runId: run.id, seq: seq++, ts: new Date().toISOString(), type, payload });
    };

    try {
        await ctx.updateRun(run.id, { state: 'running' });
        await emit('run.started', { repo: repo.fullName, action: action.type });

        // 1) repo-scoped, short-lived GitHub token (the sandbox clones with THIS, nothing broader).
        const installs = await ctx.listInstallations();
        const inst = installs.find((i) => i.id === repo.installationId);
        if (!inst) throw new Error('the GitHub connection for this repository was removed — reconnect it in Settings');
        // A real App installation → mint a token scoped to THIS repo. A tenant-supplied token ('token' /
        // legacy installs) needs no minting; it arrives with the JIT secrets below.
        const cloneToken = inst.kind === 'app' ? await deps.github.mintRepoToken(inst.installationId, repo.fullName) : '';

        // 2) JIT tenant secrets (plaintext only here; injected into the sandbox, never persisted).
        const secrets = await deps.secrets.bundleForRun(ctx);

        checkCancel(run.id);
        // A run on the PLATFORM's model key is paid for by the platform: it needs credits in the wallet. A workspace
        // using its own key is never blocked here.
        // Record which key pays for this run: billing charges credits only for runs on the platform's key.
        if (secrets.MODEL_API_KEY || secrets.ANTHROPIC_API_KEY) {
            // Written, then checked: a concurrent update of the run could otherwise drop the flag (and the run be charged).
            for (let i = 0; i < 3; i++) { await ctx.updateRun(run.id, { ownModelKey: true } as Partial<Run>).catch(() => undefined); if ((await ctx.getRun(run.id).catch(() => null))?.ownModelKey) break; }
        }
        if (deps.credits && !secrets.MODEL_API_KEY && !secrets.ANTHROPIC_API_KEY && deps.credits.platformKey() && (await deps.credits.balance(ctx.tenantId)) <= 0) {
            throw new Error('this workspace is out of credits — top up in Settings → Billing, or add your own model key in Settings → Models');
        }

        // 3) isolated sandbox for this run.
        const sandbox = await deps.sandbox.create({
            tenantId: ctx.tenantId, runId: run.id,
            repoFullName: repo.fullName, branch: repo.defaultBranch,
            cloneToken, secrets, egressAllowlist: config.egressAllowlist,
            timeoutMs: STEP_TIMEOUT_MS(),
        });
        if (life.cancels.has(run.id)) { await sandbox.destroy().catch(() => undefined); checkCancel(run.id); }
        await ctx.updateRun(run.id, { sandboxRef: sandbox.ref });
        await deps.recordRun?.(run.id, { tenantId: ctx.tenantId, workItemId, repoId: repo.id, action: action.type, sandboxRef: sandbox.ref, deadline: Date.now() + STEP_TIMEOUT_MS() + 120_000, secrets: { ...secrets, ...(cloneToken ? { CLONE_TOKEN: cloneToken } : {}) } }).catch(() => undefined);

        let out: EngineRunOutput;
        try {
            checkCancel(run.id); life.phase.set(run.id, 'running');
            // 4) the (ported AIDLC) engine runs inside the isolation boundary.
            out = await deps.engine.run({ ctx, run, sandbox, config, secrets, cloneToken, emit, action, engineItem, autoApproveStages: governance.autoApproveStages || [], rules, workflow,
                ...await (async () => {
                    const sc = deps.memoryScope ? await deps.memoryScope(ctx.tenantId, wi, repo.id).catch(() => null) : null, cfg = await embedFor(deps, ctx.tenantId);
                    // What this step is about: the request, plus the person's new instruction when there is one.
                    const text = [wi.title, wi.rawRequest, action.type === 'message' || action.type === 'revise' ? action.text : ''].filter(Boolean).join('\n');
                    // ONE query vector for memory and knowledge (one quick attempt; a slow provider means ranking by words, never a wait).
                    const qvec = cfg ? await embedTexts(cfg, [text.slice(0, 6000)], 'query').then((r) => r.vecs[0]).catch(() => null) : null;
                    const kn = await selectKnowledge(deps.store, ctx.tenantId, { repoId: repo.id, productIds: sc?.productIds || [], text }, await knowledgeBudget(deps.store, ctx.tenantId, SETTINGS_DOC).catch(() => 1500), cfg, qvec).catch(() => ({ block: '', files: [] as string[], tokens: 0 }));
                    await (kn.files.length ? deps.store.docPut(ctx.tenantId, KNOWLEDGE_USED_DOC, workItemId, { files: kn.files, tokens: kn.tokens, at: new Date().toISOString() }) : deps.store.docDelete(ctx.tenantId, KNOWLEDGE_USED_DOC, workItemId)).catch(() => undefined);
                    const memories = await selectFor(deps.store, ctx.tenantId, { repoId: repo.id, workItemId, text, submitter: sc?.submitter || null, productIds: sc?.productIds || [] }, 40, cfg, qvec).catch(() => []);
                    // By-meaning file ranking, with the same query vector. It can only add to the keyword ranking; any failure is just "none".
                    const paths = await semanticPaths(deps.store, ctx.tenantId, repo.id, text, 30, cfg, qvec).catch(() => []);
                    return { memories, knowledge: kn.block || undefined, semanticPaths: paths };
                })().catch(() => ({ memories: [] as MemoryNote[], semanticPaths: [] as string[] })), memoryBudget: await memoryBudget(deps.store, ctx.tenantId, SETTINGS_DOC).catch(() => DEFAULT_MEMORY_BUDGET), attachments, startBranch: meta?.startBranch, spine: await deps.store.docGet(ctx.tenantId, CONTEXT_DOC, repo.id),
                });
        } finally {
            life.phase.set(run.id, 'finishing');
            await sandbox.destroy(); // secrets die with the sandbox, always
            resync = true;   // another instance may have written to this run's trail meanwhile: number after it
            await emit('sandbox.destroyed');
        }

        return await finishRun(deps, ctx, run.id, workItemId, { output: out }, emit);
    } catch (e: any) {
        // Another instance has already finished this step (its runner reported there): nothing more to do here.
        if (e?.elsewhere) return (await ctx.getRun(run.id)) || run;
        return await finishRun(deps, ctx, run.id, workItemId, { error: e }, emit);
    }
}

/** The end of a step: bill what it spent (never less than the model proxy counted), save the engine's final
 *  document and the work item's token totals, write the closing event and the run's final state.
 *  Called by the process that started the step, or by whichever instance its runner reported to. It runs ONCE
 *  per run: a run that is no longer running is left as it is. */
export async function finishRun(deps: DispatchDeps, ctx: TenantContext, runId: string, workItemId: string,
    o: { output?: EngineRunOutput; error?: any }, emit: (type: string, payload?: Record<string, unknown>) => Promise<void>): Promise<Run> {
    const cur = await ctx.getRun(runId);
    if (cur && cur.state !== 'running' && cur.state !== 'queued') return cur;   // already finished (by this or another instance)
    // Exactly once, across instances and races (a stop and a result together, a retried result): whoever creates this
    // document finishes the run; everyone else leaves it alone. Taken BEFORE anything is billed or written.
    if (!(await deps.store.docCreate('_platform', RUN_DONE_DOC, runId, { tenantId: ctx.tenantId, at: new Date().toISOString() }))) return (await ctx.getRun(runId)) || (cur as Run);
    const out = o.output;
    let metered = false;
    try {
        if (!out) throw o.error || new Error('the run reported no output');
        // A sandbox reports its own token count. For runs on the platform's key, the proxy counted independently —
        // never bill less than that.
        // Charged: tokens with cached input at its rate — from the sandbox's report, and never less than the platform's own
        // proxy counted (the proxy counts in the same billable terms, from the provider's own usage figures).
        // A run on the workspace's OWN model key is paid to its provider directly: no credits.
        const own = (await ctx.getRun(runId))?.ownModelKey === true;
        const proxiedB = (await deps.proxiedTokens?.(runId)) || 0, proxiedR = (await deps.proxiedRawTokens?.(runId)) || 0;
        // On the platform's model every call went through the proxy, which counted it at its rate (cached input, off-peak):
        // that count is the charge — floored by the step's own report at the lowest rate any call can have (a proxy count
        // that could not be read in full must not undercharge). Without any proxied call, the step's own report is used.
        const selfB = billableTokens(out.costTokens || 0, out.cachedTokens || 0);
        const billable = own ? proxiedB : proxiedR > 0 ? Math.max(proxiedB, Math.round(selfB * PLATFORM_MIN_RATE())) : selfB;
        out.costTokens = Math.max(out.costTokens || 0, (await deps.proxiedRawTokens?.(runId)) || 0);   // usage in raw tokens, floored by the proxy's raw count
        await deps.meter.record({ tenantId: ctx.tenantId, runId, kind: 'tokens', quantity: out.costTokens, billable });
        metered = true;
        await deps.meter.record({ tenantId: ctx.tenantId, runId, kind: 'run', quantity: 1 });
        if (out.engineItem) await deps.store.docPut(ctx.tenantId, ENGINE_DOC, workItemId, out.engineItem);
        await deps.afterStep?.(ctx.tenantId, workItemId).catch(() => undefined);   // (a sandboxed step's state arrived through its checkpoints)
        // Input tokens are the number the context index exists to hold flat; keep them per work item.
        if (out.inputTokens || out.costTokens) {
            const add = { input: out.inputTokens || 0, cached: out.cachedTokens || 0, total: out.costTokens || 0 };
            await docMutate<{ input: number; cached: number; total: number; steps: number }>(deps.store, ctx.tenantId, TOKENS_DOC, workItemId, (t) => ({ input: (t?.input || 0) + add.input, cached: (t?.cached || 0) + add.cached, total: (t?.total || 0) + add.total, steps: (t?.steps || 0) + 1 }));
        }
        await emit('run.finished', { state: out.state, prUrl: out.prUrl, costTokens: out.costTokens, stage: out.stage, inputTokens: out.inputTokens || 0, cachedTokens: out.cachedTokens || 0 });
        return await ctx.updateRun(runId, { state: out.state, prUrl: out.prUrl, costTokens: out.costTokens, stage: out.stage });
    } catch (e0: any) {
        const e = out ? e0 : (o.error ?? e0);
        await emit('run.error', { error: e?.message || String(e) });
        // A step that failed still used the model: meter it (and never less than the proxy itself counted).
        const proxied = metered ? 0 : ((await deps.proxiedTokens?.(runId)) || 0), proxiedRaw = metered ? 0 : ((await deps.proxiedRawTokens?.(runId)) || proxied);
        const spent = metered ? 0 : Math.max(Number(e?.spent?.costTokens) || 0, proxiedRaw);   // already billed if the failure came after metering
        if (spent > 0) {
            const own = (await ctx.getRun(runId))?.ownModelKey === true;
            const selfB = billableTokens(Number(e?.spent?.costTokens) || 0, Number(e?.spent?.cachedTokens) || 0);
            const billable = own ? proxied : proxiedRaw > 0 ? Math.max(proxied, Math.round(selfB * PLATFORM_MIN_RATE())) : selfB;
            await deps.meter.record({ tenantId: ctx.tenantId, runId, kind: 'tokens', quantity: spent, billable }).catch(() => undefined);
            const t = (await deps.store.docGet<{ input: number; cached: number; total: number; steps: number }>(ctx.tenantId, TOKENS_DOC, workItemId)) || { input: 0, cached: 0, total: 0, steps: 0 };
            await deps.store.docPut(ctx.tenantId, TOKENS_DOC, workItemId, { input: t.input + (Number(e?.spent?.inputTokens) || 0), cached: t.cached + (Number(e?.spent?.cachedTokens) || 0), total: t.total + spent, steps: t.steps + 1 }).catch(() => undefined);
        }
        return await ctx.updateRun(runId, metered ? { state: 'failed' } : { state: 'failed', costTokens: spent });
    }
}

/** Build or refresh a repository's context index in a sandbox — no work item, no model. Called when a
 *  repository is connected (and on demand), so the first run on it already starts grounded. It is not a
 *  pipeline step: it has no run record and does not count against the workspace's concurrency limit. */
const indexing = new Set<string>();
export const CONTEXT_STATUS_DOC = 'context_status';
export async function indexRepo(deps: DispatchDeps, ctx: TenantContext, repoId: string): Promise<{ ok: boolean; error?: string }> {
    const repo = await ctx.getRepo(repoId);
    if (!repo) return { ok: false, error: 'repository not found' };
    const lock = `${ctx.tenantId}/${repoId}`;
    if (indexing.has(lock)) return { ok: true };   // already indexing
    indexing.add(lock);
    const status = (state: string, error?: string) => deps.store.docPut(ctx.tenantId, CONTEXT_STATUS_DOC, repo.id, { state, at: new Date().toISOString(), error });
    const runId = `idx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    try {
        await status('indexing');
        const tenant = await deps.store.getTenant(ctx.tenantId);
        const config = await resolveConfig(deps.store, ctx.tenantId, tenant?.modelBilling);
        const emit = async (type: string, payload?: Record<string, unknown>): Promise<void> => {
            if (type === 'context.spine' && payload?.spine) { await deps.store.docPut(ctx.tenantId, CONTEXT_DOC, repo.id, payload.spine); void embedFor(deps, ctx.tenantId).then((cfg) => syncVectors(deps.store, ctx.tenantId, repo.id, payload.spine as any, cfg)).catch(() => undefined); }
        };
        const inst = (await ctx.listInstallations()).find((i) => i.id === repo.installationId);
        if (!inst) throw new Error('the GitHub connection for this repository was removed');
        const cloneToken = inst.kind === 'app' ? await deps.github.mintRepoToken(inst.installationId, repo.fullName) : '';
        const secrets = await deps.secrets.bundleForRun(ctx);
        const sandbox = await deps.sandbox.create({ tenantId: ctx.tenantId, runId, repoFullName: repo.fullName, branch: repo.defaultBranch, cloneToken, secrets, egressAllowlist: config.egressAllowlist, timeoutMs: 10 * 60 * 1000 });
        try {
            const run = { id: runId, tenantId: ctx.tenantId, workItemId: '', state: 'running', costTokens: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as Run;
            await deps.engine.run({ ctx, run, sandbox, config, secrets, cloneToken, emit, mode: 'index', spine: await deps.store.docGet(ctx.tenantId, CONTEXT_DOC, repo.id), indexRepo: { fullName: repo.fullName, defaultBranch: repo.defaultBranch } });
        } finally { await sandbox.destroy(); await deps.forgetRun?.(runId).catch(() => undefined); }
        if (!(await deps.store.docGet(ctx.tenantId, CONTEXT_DOC, repo.id))) throw new Error('the repository was read but no index came back');
        await status('ready');
        return { ok: true };
    } catch (e: any) {
        await status('failed', String(e?.message || e).slice(0, 300)).catch(() => undefined);
        return { ok: false, error: e?.message || String(e) };
    } finally { indexing.delete(lock); }
}
