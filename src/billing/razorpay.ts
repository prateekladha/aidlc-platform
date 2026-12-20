// Razorpay billing — the monetization path for the prepaid credits wallet. A tenant tops up credits by
// paying a Razorpay Order; we verify the payment signature (HMAC) before crediting, and verify webhooks the
// same way. India-first, test-mode friendly. Raw REST (no SDK dep). Keys are per-platform (RAZORPAY_KEY_ID /
// RAZORPAY_KEY_SECRET); amounts are in paise (₹1 = 100 paise), Razorpay's unit.

import crypto from 'node:crypto';
import type { Meter } from './meter';
import { docMutate, type DataStore } from '../db/store';

// Pricing (₹). 1 credit = ₹0.01. Runs on the platform's model debit credits by billable tokens (cached input at a tenth,
// off-peak at half): ₹349 per million → 0.0349 credits a token. New workspaces start with ₹700 of credits (~2M tokens).
export const INR_PER_MILLION_TOKENS = 349;
export const CREDITS_PER_TOKEN = (INR_PER_MILLION_TOKENS * 100) / 1_000_000;
export const STARTER_CREDITS = 70_000;
/** The rate wallets were priced at before 20 Dec 2026 (₹60 per million tokens), and the marker of a wallet already moved to the new rate. */
export const OLD_CREDITS_PER_TOKEN = 0.006;
export const CREDIT_RATE_VERSION = 2;

export interface RazorpayPayment { id: string; orderId: string; amount: number; currency: string; status: string; method?: string; createdAt: number; }
export interface RazorpayOrder { id: string; amount: number; currency: string; status: string; receipt?: string; }

function timingSafeEqualHex(a: string, b: string): boolean {
    try {
        const ba = Buffer.from(a, 'hex'), bb = Buffer.from(b || '', 'hex');
        return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
    } catch { return false; }
}

export class RazorpayBilling {
    constructor(private readonly keyId: string, private readonly keySecret: string) {
        if (!keyId || !keySecret) throw new Error('RazorpayBilling: keyId + keySecret required');
    }
    static fromEnv(): RazorpayBilling | null {
        const id = process.env.RAZORPAY_KEY_ID, sec = process.env.RAZORPAY_KEY_SECRET;
        return id && sec ? new RazorpayBilling(id, sec) : null;
    }
    private auth(): string { return 'Basic ' + Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64'); }

    /** Create a Razorpay Order for a prepaid credits top-up. `amountPaise` = INR × 100. */
    async createCreditOrder(input: { amountPaise: number; receipt?: string; notes?: Record<string, string> }): Promise<RazorpayOrder> {
        if (!Number.isInteger(input.amountPaise) || input.amountPaise < 100) throw new Error('amountPaise must be an integer ≥ 100 (₹1)');
        const res = await fetch(`${(process.env.RAZORPAY_API_URL || 'https://api.razorpay.com').replace(/\/+$/, '')}/v1/orders`, {
            method: 'POST',
            headers: { Authorization: this.auth(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ amount: input.amountPaise, currency: 'INR', receipt: input.receipt, notes: input.notes, payment_capture: 1 }),
        });
        const j: any = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`Razorpay order failed (${res.status}): ${j?.error?.description || JSON.stringify(j).slice(0, 200)}`);
        return { id: j.id, amount: j.amount, currency: j.currency, status: j.status, receipt: j.receipt };
    }

    /** The payments made against an order, AS RAZORPAY RECORDS THEM. This — never a browser callback or a webhook body —
     *  is what decides whether money arrived: those only tell us which order to go and look at. */
    async orderPayments(orderId: string): Promise<RazorpayPayment[]> {
        if (!/^order_[A-Za-z0-9]{6,40}$/.test(orderId)) throw new Error('not a Razorpay order id');
        const res = await fetch(`${(process.env.RAZORPAY_API_URL || 'https://api.razorpay.com').replace(/\/+$/, '')}/v1/orders/${orderId}/payments`, { headers: { Authorization: this.auth() }, signal: AbortSignal.timeout(15_000) });
        const j: any = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`Razorpay status check failed (${res.status}): ${j?.error?.description || 'no detail'}`);
        return (Array.isArray(j?.items) ? j.items : []).map((x: any) => ({ id: String(x.id), orderId: String(x.order_id || ''), amount: Number(x.amount), currency: String(x.currency || ''), status: String(x.status || ''), method: x.method ? String(x.method) : undefined, createdAt: Number(x.created_at) || 0 }));
    }

    /** Verify a Razorpay Checkout success callback: HMAC_SHA256(`${orderId}|${paymentId}`, keySecret) === signature. */
    verifyPaymentSignature(orderId: string, paymentId: string, signature: string): boolean {
        const expected = crypto.createHmac('sha256', this.keySecret).update(`${orderId}|${paymentId}`).digest('hex');
        return timingSafeEqualHex(expected, signature);
    }

    /** Verify a Razorpay webhook: HMAC_SHA256(rawBody, webhookSecret) === X-Razorpay-Signature. */
    static verifyWebhookSignature(rawBody: string, signature: string, webhookSecret: string): boolean {
        const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
        return timingSafeEqualHex(expected, signature);
    }
}

// ── Credits wallet — prepaid balance per tenant, debited per run, topped up by a verified payment ──
// Minimal ledger (in-mem now; moves to the DataStore/Postgres with the rest). The platform's credit unit is
// abstracted from tokens (Devin ACU / Copilot-credit pattern) — here 1 credit = ₹0.01 for a simple demo rate.
export interface CreditsLedger {
    balance(tenantId: string): Promise<number>;
    credit(tenantId: string, credits: number, ref: string): Promise<number>;
    debit(tenantId: string, credits: number, ref: string): Promise<number>;
    /** Credit a PAYMENT at most once, whatever retries or crashes happen around it: the ids of applied payments are kept
     *  in the same single write as the balance, so "credited" and "recorded as credited" can never disagree. */
    creditOnce(tenantId: string, credits: number, paymentRef: string): Promise<{ balance: number; applied: boolean }>;
}
// A Meter that also DEBITS the credits wallet as a run burns tokens — closing the usage→credits loop. Wraps
// the real meter (keeps run/token accounting) and debits credits = tokens × rate from the tenant's wallet.
export class CreditsMeter implements Meter {
    constructor(
        private readonly base: Meter,
        private readonly ledger: CreditsLedger,
        private readonly creditsPerToken = Number(process.env.AIDLC_CREDITS_PER_TOKEN) || CREDITS_PER_TOKEN,   // ₹349 per million billable tokens (1 credit = ₹0.01)
    ) {}
    async record(ev: Parameters<Meter['record']>[0]): Promise<void> {
        await this.base.record(ev);
        // The usage is recorded above; a failed debit must not make the caller record it a second time. Retry it here.
        if (ev.kind === 'tokens' && (ev.billable ?? ev.quantity) > 0) {
            for (let i = 0; ; i++) {
                try { await this.ledger.debit(ev.tenantId, (ev.billable ?? ev.quantity) * this.creditsPerToken, ev.runId || 'run'); break; }   // cached input at its own rate
                catch (e) { if (i >= 2) { console.error(`[credits] could not debit ${ev.tenantId} for ${ev.runId}:`, (e as Error)?.message || e); break; } await new Promise((r) => setTimeout(r, 200 * (i + 1))); }
            }
        }
    }
    summary(tenantId: string) { return this.base.summary(tenantId); }
}

export class InMemoryCreditsLedger implements CreditsLedger {
    private bal = new Map<string, number>();
    private log: Array<{ tenantId: string; delta: number; ref: string; at: string }> = [];
    async balance(tenantId: string): Promise<number> { return this.bal.get(tenantId) || 0; }
    async credit(tenantId: string, credits: number, ref: string): Promise<number> {
        const next = (this.bal.get(tenantId) || 0) + Math.max(0, Math.round(credits));
        this.bal.set(tenantId, next); this.log.push({ tenantId, delta: Math.round(credits), ref, at: new Date().toISOString() });
        return next;
    }
    private applied = new Map<string, Set<string>>();
    async creditOnce(tenantId: string, credits: number, paymentRef: string): Promise<{ balance: number; applied: boolean }> {
        const set = this.applied.get(tenantId) || new Set<string>(); this.applied.set(tenantId, set);
        if (set.has(paymentRef)) return { balance: await this.balance(tenantId), applied: false };
        set.add(paymentRef); return { balance: await this.credit(tenantId, credits, paymentRef), applied: true };
    }
    async debit(tenantId: string, credits: number, ref: string): Promise<number> {
        const next = Math.max(0, (this.bal.get(tenantId) || 0) - Math.max(0, Math.round(credits)));
        this.bal.set(tenantId, next); this.log.push({ tenantId, delta: -Math.round(credits), ref, at: new Date().toISOString() });
        return next;
    }
}

/** The prepaid credits wallet, persisted in the tenant document store (survives restarts and deploys).
 *  A new workspace is granted starter credits the first time its wallet is read. */
export interface CreditEntry { at: string; delta: number; ref: string; balance: number }
export class StoreCreditsLedger implements CreditsLedger {
    constructor(private readonly store: DataStore, private readonly starter = Number(process.env.AIDLC_STARTER_CREDITS ?? STARTER_CREDITS)) {}
    // Every balance change is a compare-and-swap on the wallet document (docMutate): safe with any number of servers —
    // a concurrent change on another server makes this one re-read and re-apply, never overwrite.
    private async ensureWallet(tenantId: string): Promise<{ balance: number; applied?: string[] }> {
        const w = await this.store.docGet<{ balance: number; applied?: string[]; rate?: number }>(tenantId, 'credits', 'wallet');
        if (w && w.rate === CREDIT_RATE_VERSION) return w;
        if (w) return this.adjustForNewRate(tenantId);
        const fresh = { balance: Math.max(0, Math.round(this.starter)), rate: CREDIT_RATE_VERSION };
        if (await this.store.docCreate(tenantId, 'credits', 'wallet', { ...fresh, _v: 1 }) && fresh.balance) await this.entry(tenantId, fresh.balance, 'starter credits', fresh.balance).catch(() => undefined);
        return (await this.store.docGet<{ balance: number; applied?: string[] }>(tenantId, 'credits', 'wallet')) || fresh;
    }
    /** Wallets from before the token price changed (₹60 → ₹349 per million tokens) are scaled once, so every credit
     *  already bought or granted still buys the same number of tokens. One compare-and-swap write: never applied twice. */
    private async adjustForNewRate(tenantId: string): Promise<{ balance: number; applied?: string[] }> {
        let before = 0, after = 0, did = false;
        const w = await docMutate<{ balance: number; applied?: string[]; rate?: number }>(this.store, tenantId, 'credits', 'wallet', (cur) => {
            did = false;
            if (!cur || cur.rate === CREDIT_RATE_VERSION) return undefined;
            before = cur.balance || 0; after = Math.round(before * (CREDITS_PER_TOKEN / OLD_CREDITS_PER_TOKEN)); did = true;
            return { ...cur, balance: after, rate: CREDIT_RATE_VERSION };
        });
        if (did && after !== before) await this.entry(tenantId, after - before, 'adjusted for the new token price — your balance still buys the same number of tokens', after).catch(() => undefined);
        return w || { balance: after };
    }
    private async entry(tenantId: string, delta: number, ref: string, balance: number): Promise<void> {
        const at = new Date().toISOString();
        await this.store.docPut<CreditEntry>(tenantId, 'credit_entries', `${at}_${Math.random().toString(36).slice(2, 8)}`, { at, delta, ref, balance });
    }
    async balance(tenantId: string): Promise<number> { return (await this.ensureWallet(tenantId)).balance; }
    private async change(tenantId: string, delta: number, ref: string): Promise<number> {
        await this.ensureWallet(tenantId);
        let before = 0;
        const w = await docMutate<{ balance: number; applied?: string[] }>(this.store, tenantId, 'credits', 'wallet', (cur) => {
            before = cur?.balance || 0;
            const balance = Math.max(0, before + Math.round(delta));
            return balance === before ? undefined : { ...(cur || {}), balance };
        });
        const balance = w?.balance ?? before;
        if (balance !== before) await this.entry(tenantId, balance - before, ref, balance).catch(() => undefined);
        return balance;
    }
    async creditOnce(tenantId: string, credits: number, paymentRef: string): Promise<{ balance: number; applied: boolean }> {
        await this.ensureWallet(tenantId);
        let applied = false, before = 0;
        const w = await docMutate<{ balance: number; applied?: string[] }>(this.store, tenantId, 'credits', 'wallet', (cur) => {
            before = cur?.balance || 0; applied = false;
            if ((cur?.applied || []).includes(paymentRef)) return undefined;
            applied = true;
            return { ...(cur || {}), balance: before + Math.max(0, Math.round(credits)), applied: [...(cur?.applied || []), paymentRef].slice(-500) };   // ONE write: balance + "this payment is in it"
        });
        if (applied) await this.entry(tenantId, (w?.balance || 0) - before, paymentRef, w?.balance || 0).catch(() => undefined);   // the log line; losing it cannot cause a second credit
        return { balance: w?.balance ?? before, applied };
    }
    credit(tenantId: string, credits: number, ref: string): Promise<number> { return this.change(tenantId, Math.max(0, credits), ref); }
    debit(tenantId: string, credits: number, ref: string): Promise<number> { return this.change(tenantId, -Math.max(0, credits), ref); }
    async entries(tenantId: string, limit = 50): Promise<CreditEntry[]> { return (await this.store.docList<CreditEntry>(tenantId, 'credit_entries', { limit })).map((r) => r.data); }
}
