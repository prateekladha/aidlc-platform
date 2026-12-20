// DORA's four keys, computed only from release records Sliploop itself observed (never estimated):
//   deployment frequency — production deploys per week over the last 30 days
//   lead time            — from the request (work item created) to running in production, median
//   change failure rate  — production deploys whose verification failed or that were rolled back
//   time to restore      — from a failed production deploy to its completed rollback, median
import type { Release } from './types';

export interface DoraRow { createdAt: string; release?: Release | null }
export interface Dora { deploysLast30d: number; deploysPerWeek: number | null; leadTimeHours: number | null; changeFailureRate: number | null; timeToRestoreHours: number | null; productionDeploys: number; failed: number; restored: number; note: string }

const median = (xs: number[]): number | null => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
const round = (n: number | null, d = 1): number | null => (n == null ? null : Math.round(n * 10 ** d) / 10 ** d);

export function doraOf(rows: DoraRow[], now = Date.now()): Dora {
    const prod = rows.map((r) => ({ r, env: r.release?.envs?.find((e) => e.name === 'production' && e.deployedAt) })).filter((x) => x.env) as Array<{ r: DoraRow; env: NonNullable<Release['envs'][number]> }>;
    const recent = prod.filter((x) => now - Date.parse(x.env.deployedAt!) <= 30 * 86400e3);
    const failedOf = (x: typeof prod[number]) => x.env.status === 'failed' || x.env.status === 'rolled_back' || x.env.status === 'rolling_back' || x.env.verification?.verdict === 'fail' || !!x.r.release?.rollbacks?.some((rb) => rb.environment === 'production');
    const failed = prod.filter(failedOf);
    const restores = failed.flatMap((x) => (x.r.release?.rollbacks || []).filter((rb) => rb.environment === 'production' && rb.state === 'done' && rb.endedAt)
        .map((rb) => (Date.parse(rb.endedAt!) - Date.parse(x.env.endedAt || x.env.deployedAt!)) / 3600e3)).filter((h) => Number.isFinite(h) && h >= 0);
    return {
        deploysLast30d: recent.length,
        deploysPerWeek: prod.length ? round(recent.length / (30 / 7)) : null,
        leadTimeHours: round(median(prod.map((x) => (Date.parse(x.env.deployedAt!) - Date.parse(x.r.createdAt)) / 3600e3).filter((h) => Number.isFinite(h) && h >= 0))),
        changeFailureRate: prod.length ? Math.round((failed.length / prod.length) * 100) : null,
        timeToRestoreHours: round(median(restores), 2),
        productionDeploys: prod.length, failed: failed.length, restored: restores.length,
        note: prod.length ? 'From production deploys Sliploop ran and observed. Lead time is measured from the request to production.' : 'No production deploys yet — configure a deploy target in Settings → Repositories → Deploy.',
    };
}
