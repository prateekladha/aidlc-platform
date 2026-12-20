// The Analytics & Observability stage's measurement — deterministic, no model: link the release to the success metric
// the PRD named and to the workspace's metrics tagged with the feature, record a baseline at release time, and after the
// measurement window compare what came after against it. The verdict is arithmetic, not an opinion.
import type { AnalyticsResult, MetricVerdict } from './types';

export interface WsMetric { name: string; label?: string; unit?: string; feature?: string; target?: number; goodWhen?: 'above' | 'below'; points: Array<{ at: string; value: number }>; removed?: boolean }

const words = (s: string): string[] => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);

/** Metrics that belong to this feature: tagged with it (feature key / name), or named in the PRD's success metric. */
export function linkMetrics(all: WsMetric[], o: { featureKeys: string[]; successMetric?: string }): WsMetric[] {
    const keys = o.featureKeys.map((k) => String(k || '').toLowerCase().trim()).filter(Boolean);
    const sm = String(o.successMetric || '').toLowerCase();
    return all.filter((m) => !m.removed && (
        (m.feature && keys.includes(String(m.feature).toLowerCase().trim()))
        || (sm && (sm.includes(String(m.name).toLowerCase()) || (m.label && sm.includes(String(m.label).toLowerCase()))
            || (words(m.label || m.name).length > 1 && words(m.label || m.name).every((w) => sm.includes(w)))))));
}

export function baselineOf(m: WsMetric, releasedAt: string): { value: number | null; at: string | null } {
    const before = m.points.filter((p) => p.at <= releasedAt);
    const last = before[before.length - 1];
    return last ? { value: last.value, at: last.at } : { value: null, at: null };
}

/** Compare after vs baseline: beyond 2 % of the baseline (or any change when the baseline is 0) counts as a change. */
export function judge(m: WsMetric, baseline: number | null, releasedAt: string, until: string): AnalyticsResult['metrics'][number] {
    const after = m.points.filter((p) => p.at > releasedAt && p.at <= until);
    const goodWhen: 'above' | 'below' = m.goodWhen === 'below' ? 'below' : 'above';
    const mean = after.length ? after.reduce((n, p) => n + p.value, 0) / after.length : null;
    const row = { name: m.name, label: m.label || m.name, unit: m.unit || '', goodWhen, target: m.target ?? null, baseline, baselineAt: null as string | null, after: mean == null ? null : Math.round(mean * 1000) / 1000, samples: after.length, change: null as number | null, verdict: 'not_enough_data' as MetricVerdict, onTarget: null as boolean | null };
    if (mean == null || baseline == null) return row;
    const change = mean - baseline;
    row.change = Math.round(change * 1000) / 1000;
    const threshold = Math.abs(baseline) * 0.02;
    row.verdict = Math.abs(change) <= threshold && (baseline !== 0 || change === 0) ? 'no_change' : ((change > 0) === (goodWhen === 'above') ? 'improved' : 'regressed');
    if (m.target != null) row.onTarget = goodWhen === 'below' ? mean <= m.target : mean >= m.target;
    return row;
}

export function overall(rows: AnalyticsResult['metrics']): MetricVerdict {
    const v = rows.map((r) => r.verdict);
    return v.includes('regressed') ? 'regressed' : v.includes('improved') ? 'improved' : v.includes('no_change') ? 'no_change' : 'not_enough_data';
}
