// SandboxedEngine — the Engine the HTTP control plane uses. It never executes a run in the control-plane
// process: it turns the dispatch input into a self-contained RunJob (work item + repo + config + exactly
// the two secrets a run needs) and hands it to the run's sandbox, which hosts the isolated runner.

import { STEP_TIMEOUT_MS } from './dispatch';
import type { Engine, EngineRunInput, EngineRunOutput } from './dispatch';
import type { RunJob } from './job';

export interface SandboxedEngineOptions {
    engine?: 'aidlc' | 'fake';
    /** Platform-level fallbacks, resolved HERE (in the control plane) so the runner needs no platform env. */
    platformModelKey?: string;
    /** The models a workspace on the platform key runs on. It cannot change them. */
    platformModel?: string; platformCriticModel?: string;
    platformGitToken?: string;
}

export class SandboxedEngine implements Engine {
    constructor(private readonly o: SandboxedEngineOptions = {}) {}

    async run(input: EngineRunInput): Promise<EngineRunOutput> {
        const { ctx, run, sandbox } = input;
        if (!sandbox.runJob) throw new Error('this sandbox provider cannot host a run (no runJob)');
        const indexing = input.mode === 'index' && !!input.indexRepo;
        const wi = indexing ? { title: 'context index', rawRequest: '', createdBy: 'platform', repoId: '' } : await ctx.getWorkItem(run.workItemId);
        if (!wi) throw new Error(`work item not found: ${run.workItemId}`);
        const repo = indexing ? input.indexRepo! : await ctx.getRepo(wi.repoId);
        if (!repo) throw new Error(`repo not found: ${wi.repoId}`);

        // Only what the run needs — not the tenant's whole secret bundle.
        const secrets: Record<string, string> = {};
        // A workspace WITH its own model key uses it, on whatever endpoint it configured.
        // A workspace WITHOUT one runs on the platform's key — and that key never enters the sandbox, where the
        // repository's own code (a test script, a build step) runs and could read it. Instead the run is pointed
        // at a model proxy on the control plane, authorised by its run token; provider, endpoint and model are
        // the platform's and cannot be changed by the workspace.
        const ownKey = input.secrets.MODEL_API_KEY || input.secrets.ANTHROPIC_API_KEY || '';
        const viaProxy = !ownKey && !!this.o.platformModelKey && !indexing;
        const config = !viaProxy ? input.config
            : { ...input.config, modelProvider: 'platform', modelBaseURL: undefined, model: this.o.platformModel || 'deepseek-flash', criticModel: this.o.platformCriticModel || this.o.platformModel || 'deepseek-flash', stageModels: undefined };
        if (ownKey) secrets.MODEL_API_KEY = ownKey;
        // Keys for stages routed to another provider (a model per stage).
        for (const [k, v] of Object.entries(input.secrets)) if (/^MODEL_API_KEY_[A-Z0-9]+$/.test(k) && v) secrets[k] = v;
        const gitToken = input.cloneToken || input.secrets.GITHUB_TOKEN || this.o.platformGitToken;
        if (gitToken) secrets.GITHUB_TOKEN = gitToken;
        const engine = this.o.engine || 'aidlc';
        if (engine === 'aidlc' && !indexing && !secrets.MODEL_API_KEY && !viaProxy) throw new Error('no model API key for this workspace — add one in Settings');
        if (indexing) for (const k of Object.keys(secrets)) if (k.startsWith('MODEL_API_KEY')) delete secrets[k];   // indexing calls no model
        if (engine === 'aidlc' && !secrets.GITHUB_TOKEN) throw new Error('no GitHub access for this repository — install the GitHub App or add a token in Settings');

        const job: RunJob = {
            timeLimitMs: STEP_TIMEOUT_MS(),
            runId: run.id, tenantId: ctx.tenantId, engine, config, secrets,
            action: input.action || { type: 'start' }, engineItem: input.engineItem, autoApproveStages: input.autoApproveStages || [],
            rules: input.rules, memories: input.memories, memoryBudget: input.memoryBudget, knowledge: input.knowledge, workflow: input.workflow, attachments: input.attachments, startBranch: input.startBranch,
            modelViaProxy: viaProxy || undefined, mode: input.mode, spine: (input.spine as RunJob['spine']) ?? null, semanticPaths: input.semanticPaths,
            workItem: { title: wi.title, rawRequest: wi.rawRequest, createdBy: wi.createdBy },
            repo: { fullName: repo.fullName, defaultBranch: repo.defaultBranch },
        };
        return sandbox.runJob(job, input.emit);
    }
}
