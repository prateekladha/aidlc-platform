// Release vocabulary — what Sliploop records about getting a merged change into an environment, verifying it, and
// (with a person's approval) rolling it back. Sliploop never holds cloud credentials: the deploy itself runs in the
// customer's own pipeline (a GitHub Actions workflow, a push-to-deploy platform, or GitOps). Sliploop starts it,
// gates it, observes it, verifies it and records it. Everything here lives on the work item's engine document.

export type DeployTarget = 'push' | 'workflow' | 'gitops' | 'none';

export interface SmokeCheck { url: string; expect: number }

export interface DeployConfig {
    target: DeployTarget;
    /** workflow: the workflow file under .github/workflows started with workflow_dispatch. */
    workflow?: { file: string; ref?: string; shaInput?: string; envInput?: string };
    /** gitops: a pull request in a manifests repository that sets the released version in one file. */
    gitops?: { repo: string; path: string; branch?: string; pattern?: string; stagingPath?: string; autoMerge?: boolean };
    /** production is always there; staging (optional) is deployed and verified first, with the same commit. */
    environments: Array<'staging' | 'production'>;
    healthUrl?: string;
    /** staging is checked at its own addresses (never production's) */
    stagingHealthUrl?: string;
    stagingSmoke?: Array<{ url: string; expect: number }>;
    /** the change's own public endpoints (declared by the build stage), checked on the deployed site */
    liveChecks?: Array<{ path: string; expect: number; contains?: string }>;
    smoke: SmokeCheck[];
    /** How long a deploy is watched before it counts as verified (minutes, default 15). */
    windowMinutes: number;
    /** Measurement window of the Analytics & Observability stage (days, default 7). */
    measureDays: number;
    /** Release approvers: approver groups (ids) for the deploy-to-production and rollback gates; empty = owners and admins. */
    approverGroups: string[];
    /** Optional Sentry comparison (error count of this release vs the previous one over the window). */
    sentry?: { org: string; project: string; tokenSecret: string; baseUrl?: string };
    updatedBy?: string;
    updatedAt?: string;
}

export type Verdict = 'pass' | 'fail' | 'inconclusive';
export interface CheckResult { name: string; ok: boolean | null; detail: string }
export interface Verification { verdict: Verdict; checks: CheckResult[]; at: string; final: boolean; by: 'sliploop-verifier' }

export type EnvStatus = 'pending' | 'awaiting_approval' | 'held' | 'deploying' | 'verifying' | 'verified' | 'inconclusive' | 'failed' | 'rolling_back' | 'rolled_back';

export interface RollbackRecord {
    environment: string;
    toSha: string;
    how: 'redispatch' | 'revert_pr';
    approvedBy: string;
    startedAt: string;
    endedAt?: string;
    runId?: number; runUrl?: string;
    revertPrUrl?: string;
    state: 'running' | 'done' | 'failed';
    error?: string;
}

export interface EnvRelease {
    name: 'staging' | 'production';
    sha: string;
    status: EnvStatus;
    approvedBy?: string;
    heldBy?: string;
    dispatchedAt?: string;
    runId?: number; runUrl?: string;
    deploymentId?: number; deploymentUrl?: string;
    envUrl?: string;
    gitopsPrUrl?: string; gitopsPrNumber?: number;
    startedAt?: string;
    deployedAt?: string;
    verifyStartedAt?: string;
    endedAt?: string;
    verification?: Verification;
    error?: string;
}

export interface ChecklistItem { name: string; state: 'ok' | 'warn' | 'fail' | 'unknown'; detail: string }

export interface Release {
    target: DeployTarget;
    repo: string;
    prUrl?: string;
    mergeSha?: string;
    mergedAt?: string;
    createdAt: string;
    /** merged (no target) · staging · awaiting_production · production · verified · unverified · failed · rolled_back · blocked */
    state: 'not_deployed' | 'staging' | 'awaiting_production' | 'production' | 'verified' | 'unverified' | 'failed' | 'rolled_back' | 'blocked';
    note?: string;
    envs: EnvRelease[];
    /** the last verified commit in each environment before this release (what a rollback returns to) */
    lastGood?: Record<string, string>;
    rollbacks: RollbackRecord[];
    checklist?: ChecklistItem[];
    config: Pick<DeployConfig, 'target' | 'windowMinutes' | 'healthUrl' | 'smoke' | 'stagingHealthUrl' | 'stagingSmoke' | 'liveChecks' | 'workflow' | 'gitops' | 'measureDays' | 'sentry'>;
}

export type MetricVerdict = 'improved' | 'no_change' | 'regressed' | 'not_enough_data';
export interface AnalyticsResult {
    state: 'measuring' | 'done';
    successMetric?: string;
    releasedAt: string;
    windowEndsAt: string;
    measuredAt?: string;
    verdict?: MetricVerdict;
    metrics: Array<{ name: string; label: string; unit: string; goodWhen: 'above' | 'below'; target: number | null; baseline: number | null; baselineAt: string | null; after: number | null; samples: number; change: number | null; verdict?: MetricVerdict; onTarget: boolean | null }>;
    proposalId?: string;
    note?: string;
}
