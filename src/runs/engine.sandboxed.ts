// SandboxedEngine — the Engine the HTTP control plane uses. It never executes a run in the control-plane
// process: it turns the dispatch input into a self-contained RunJob (work item + repo + config + exactly
// the two secrets a run needs) and hands it to the run's sandbox, which hosts the isolated runner.

import type { Engine, EngineRunInput, EngineRunOutput } from './dispatch';
import type { RunJob } from './job';

export interface SandboxedEngineOptions {
    engine?: 'aidlc' | 'fake';
    /** Platform-level fallbacks, resolved HERE (in the control plane) so the runner needs no platform env. */
    platformModelKey?: string;
    platformGitToken?: string;
}

export class SandboxedEngine implements Engine {
    constructor(private readonly o: SandboxedEngineOptions = {}) {}

    async run(input: EngineRunInput): Promise<EngineRunOutput> {
        const { ctx, run, config, sandbox } = input;
        if (!sandbox.runJob) throw new Error('this sandbox provider cannot host a run (no runJob)');
        const wi = await ctx.getWorkItem(run.workItemId);
        if (!wi) throw new Error(`work item not found: ${run.workItemId}`);
        const repo = await ctx.getRepo(wi.repoId);
        if (!repo) throw new Error(`repo not found: ${wi.repoId}`);

        // Only what the run needs — not the tenant's whole secret bundle.
        const secrets: Record<string, string> = {};
        const modelKey = input.secrets.MODEL_API_KEY || input.secrets.ANTHROPIC_API_KEY || this.o.platformModelKey;
        if (modelKey) secrets.MODEL_API_KEY = modelKey;
        const gitToken = input.cloneToken || input.secrets.GITHUB_TOKEN || this.o.platformGitToken;
        if (gitToken) secrets.GITHUB_TOKEN = gitToken;
        const engine = this.o.engine || 'aidlc';
        if (engine === 'aidlc' && !secrets.MODEL_API_KEY) throw new Error('no model API key for this workspace — add one in Settings');
        if (engine === 'aidlc' && !secrets.GITHUB_TOKEN) throw new Error('no GitHub access for this repository — install the GitHub App or add a token in Settings');

        const job: RunJob = {
            runId: run.id, tenantId: ctx.tenantId, engine, config, secrets,
            workItem: { title: wi.title, rawRequest: wi.rawRequest, createdBy: wi.createdBy },
            repo: { fullName: repo.fullName, defaultBranch: repo.defaultBranch },
        };
        await input.emit('sandbox.created', { kind: sandbox.ref.startsWith('k8s') ? 'k8s-job' : sandbox.ref.startsWith('proc') ? 'process' : 'other' });
        return sandbox.runJob(job, input.emit);
    }
}
