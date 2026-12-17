// Off-peak model pricing. DeepSeek charges half outside its peak hours — "Peak hours are 01:00 - 04:00 and 06:00 - 10:00
// UTC, Monday through Friday … All other hours are off-peak, including weekends" (api-docs.deepseek.com/quick_start/pricing,
// read 17 Dec 2026). Work that nobody is waiting on can wait for those hours ("run when cheap"), and calls made off-peak
// on the platform's model are charged at the off-peak rate.
//
//   AIDLC_PEAK_WINDOWS   e.g. "1-5@01:00-04:00,06:00-10:00" (days 0=Sun…6=Sat, UTC); "none" = never peak
//   AIDLC_OFFPEAK_DATES  whole off-peak days (see offpeakDates)
//   AIDLC_OFFPEAK_RATE   share of the normal credit charge for an off-peak call (default 0.5; 1 = no pass-through)

export interface PeakWindow { days: Set<number>; from: number; to: number }   // minutes after 00:00 UTC, [from, to)

const DEFAULT = '1-5@01:00-04:00,06:00-10:00';
const mins = (hhmm: string): number => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + (m || 0); };

export function peakWindows(spec = process.env.AIDLC_PEAK_WINDOWS ?? DEFAULT): PeakWindow[] {
    const s = String(spec || '').trim();
    if (!s || s === 'none') return [];
    const out: PeakWindow[] = [];
    for (const part of s.split(';')) {
        const [d, t] = part.split('@');
        if (!d || !t) continue;
        const days = new Set<number>();
        for (const r of d.split(',')) { const [a, b] = r.split('-').map(Number); if (Number.isInteger(a)) for (let x = a; x <= (Number.isInteger(b) ? b : a); x++) if (x >= 0 && x <= 6) days.add(x); }
        for (const span of t.split(',')) { const [f, e] = span.split('-'); if (/^\d{1,2}:\d{2}$/.test(f || '') && /^\d{1,2}:\d{2}$/.test(e || '')) { const a = mins(f), b = mins(e);
            if (a < b) out.push({ days, from: a, to: b });
            else if (a > b) { out.push({ days, from: a, to: 1440 }); if (b > 0) out.push({ days: new Set([...days].map((x) => (x + 1) % 7)), from: 0, to: b }); } } }   // past midnight: the rest of that day, then the next morning
    }
    return out;
}

// Whole days the provider prices off-peak despite the weekday windows — DeepSeek: Chinese public holidays ("including
// weekends and Chinese public holidays in full"). The calendar is published yearly, so it is configuration:
//   AIDLC_OFFPEAK_DATES   replaces the built-in list, e.g. "2028-01-01,2028-01-26..2028-02-03" (UTC dates; ranges inclusive; "none" = no holidays)
// China's 2027 public holidays — State Council notice of 6 Nov 2026 (english.www.gov.cn "Public holidays for 2027"):
// New Year Jan 1 (three days), Spring Festival Feb 5–13, Qingming Apr 3–5, Labour Day May 1–5, Dragon Boat Jun 9,
// Mid-Autumn Sep 15, National Day Oct 1–7. Make-up workdays fall on weekends, which DeepSeek prices off-peak anyway.
// Add the next year's list when it is published (usually November) — here, or in AIDLC_OFFPEAK_DATES.
export const BUILTIN_OFFPEAK_DATES = '2027-01-01..2027-01-03,2027-02-05..2027-02-13,2027-04-03..2027-04-05,2027-05-01..2027-05-05,2027-06-09,2027-09-15,2027-10-01..2027-10-07';
export function offpeakDates(spec = process.env.AIDLC_OFFPEAK_DATES || BUILTIN_OFFPEAK_DATES): Set<string> {
    const out = new Set<string>();
    for (const part of spec.split(',').map((x) => x.trim()).filter(Boolean)) {
        const [a, b] = part.split('..');
        const real = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
        if (!real(a) || (b && !real(b))) continue;   // 2027-02-30 would otherwise become 2 March
        for (let t = Date.parse(`${a}T00:00:00Z`), end = Date.parse(`${b || a}T00:00:00Z`), n = 0; t <= end && n < 400; t += 86400e3, n++) out.add(new Date(t).toISOString().slice(0, 10));
    }
    return out;
}
/** Is this moment inside a peak window? */
export function isPeak(at = new Date(), windows = peakWindows(), holidays = offpeakDates()): boolean {
    if (holidays.has(at.toISOString().slice(0, 10))) return false;
    const day = at.getUTCDay(), m = at.getUTCHours() * 60 + at.getUTCMinutes();
    return windows.some((w) => w.days.has(day) && m >= w.from && m < w.to);
}

/** The first moment at or after `at` that is off-peak (`at` itself when it already is). */
export function nextOffPeak(at = new Date(), windows = peakWindows(), holidays = offpeakDates()): Date {
    let t = new Date(at.getTime());
    for (let i = 0; i < 20 && isPeak(t, windows, holidays); i++) {
        const day = t.getUTCDay(), m = t.getUTCHours() * 60 + t.getUTCMinutes();
        // the end of the latest window covering this minute (windows may overlap or run into the next day)
        const to = Math.max(...windows.filter((x) => x.days.has(day) && m >= x.from && m < x.to).map((x) => x.to));
        t = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate(), 0, to));
    }
    return t;
}

/** The platform's own model is DeepSeek (the same setting the model proxy calls) — the only model priced off-peak here. */
export const platformModelIsDeepseek = (): boolean => /deepseek/i.test(process.env.AIDLC_PLATFORM_MODEL_BASE_URL || process.env.AIDLC_OPENAI_COMPAT_BASE_URL || 'https://api.deepseek.com/v1');
/** The lowest share of the normal charge any call on the platform's model can have had. */
export const PLATFORM_MIN_RATE = (): number => (platformModelIsDeepseek() ? OFFPEAK_RATE() : 1);
/** Share of the normal charge for a call made off-peak (calls during peak are charged in full). */
export const OFFPEAK_RATE = (): number => { const raw = String(process.env.AIDLC_OFFPEAK_RATE ?? '').trim(); if (!raw) return 0.5; const v = Number(raw); return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.5; };
