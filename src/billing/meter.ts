// Metering — records usage per tenant (runs, tokens, seats) for billing AND the client cost dashboard
// (#6 observability + the cost wedge). In-memory impl for tests; StripeMeter (usage-based billing) in prod.

export type MeterKind = 'tokens' | 'run' | 'seat';
export interface MeterEvent { tenantId: string; runId?: string; kind: MeterKind; quantity: number; at: string; /** tokens only: what is charged (cached input at a fraction); defaults to quantity */ billable?: number }

/** Input the provider served from its prompt cache costs it (and us) a fraction of a normal token: charge it the same way. */
export const CACHED_TOKEN_RATE = (): number => { const raw = String(process.env.AIDLC_CACHED_TOKEN_RATE ?? '').trim(); if (!raw) return 0.1; const v = Number(raw); return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.1; };   // empty → default, never free
/** What a model's usage costs in token-equivalents: every token, less the discount on input served from cache. */
export const billableTokens = (total: number, cached: number): number => Math.max(0, Math.round((Number(total) || 0) - (1 - CACHED_TOKEN_RATE()) * Math.min(Number(cached) || 0, Number(total) || 0)));

export interface Meter {
    record(ev: Omit<MeterEvent, 'at'>): Promise<void>;
    /** Per-tenant cost rollup for the dashboard (AI tokens + run count). Extend with cloud cost in Phase 2. */
    summary(tenantId: string): Promise<{ runs: number; tokens: number }>;
}

export class InMemoryMeter implements Meter {
    private events: MeterEvent[] = [];
    async record(ev: Omit<MeterEvent, 'at'>): Promise<void> {
        this.events.push({ ...ev, at: new Date().toISOString() });
    }
    async summary(tenantId: string): Promise<{ runs: number; tokens: number }> {
        const mine = this.events.filter((e) => e.tenantId === tenantId);
        return {
            runs: mine.filter((e) => e.kind === 'run').reduce((a, b) => a + b.quantity, 0),
            tokens: mine.filter((e) => e.kind === 'tokens').reduce((a, b) => a + b.quantity, 0),
        };
    }
}

// StripeMeter (prod stub): record() → Stripe usage records for managed-billing tenants; BYO-key tenants are
// billed a platform/seat fee, not tokens. Wire when STRIPE_SECRET_KEY is set.
export class StripeMeterStub implements Meter {
    async record(): Promise<void> { /* TODO: stripe.billing.meterEvents.create(...) */ }
    async summary(): Promise<{ runs: number; tokens: number }> { return { runs: 0, tokens: 0 }; }
}
