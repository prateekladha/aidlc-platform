// Live updates for the whole app: one Server-Sent-Events stream per browser tab, per workspace.
//
// A change anywhere — a work item's status, a gate opened or decided, a memory, a member, credits — is published as a
// small NOTICE: what kind of thing changed and its id, never its content (each browser re-reads what it is shown with
// its own permissions). A notice reaches browsers on THIS server at once, and is written to a short-lived change log
// that every other server reads about once a second and passes on to its own browsers. One query per server per
// second (only for workspaces that have someone watching), not one per browser.

import type http from 'node:http';
import type { DataStore } from '../db/store';

export type ChangeKind = 'workitem' | 'memory' | 'knowledge' | 'members' | 'rules' | 'products' | 'repos' | 'settings' | 'credits' | 'audit' | 'schedules';
export interface Change { k: ChangeKind; id?: string; s?: string; at: string }

const LOG_DOC = 'changes';
const KEEP_MS = 10 * 60_000;     // a server that was away longer than this refreshes whole screens instead (see "resync")
const COALESCE_MS = 400;          // many writes to the same thing in a burst → one notice

interface Client { res: http.ServerResponse; tid: string; at: number; sent: number }
const OVERLAP_MS = 10_000;        // re-read this far behind the newest notice seen: a late write or a slow clock is still caught
const POLL_ROWS = 60;

export class LiveHub {
    private clients = new Set<Client>();
    private lastSeen = new Map<string, string>();      // tenant → newest change-log key already passed on
    private seenKeys = new Map<string, Set<string>>();    // tenant → keys passed on recently (the overlap window)
    private started = new Map<string, string>();         // tenant → when this server began watching it (older notices are not news)
    private recent = new Map<string, number>();         // `${tid}|${k}|${id}` → when last published (coalescing)
    private trailing = new Map<string, NodeJS.Timeout>(); // a notice held back by coalescing is sent at the end of the burst
    private pruning = false;
    /** Called for every notice, local or from another server (the app drops its cached lists for that workspace). */
    onNotice?: (tid: string, ch: Change) => void;
    private seq = 0;
    private polling = false;
    private pruned = 0;

    /** This hub's own identity (two app instances can share a host name, e.g. in one process): used to skip its own echoes. */
    private readonly me: string;
    constructor(private readonly store: DataStore, private readonly pod: string, private readonly platformTid = '_platform') { this.me = `${pod}#${Math.random().toString(36).slice(2, 8)}`; }

    /** Attach a browser. The stream sends notices for this workspace until the browser goes away. */
    subscribe(tid: string, res: http.ServerResponse, stillAllowed?: () => Promise<boolean>): void {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write('retry: 3000\n\n');
        res.write(`event: ready\ndata: {}\n\n`);
        const c: Client = { res, tid, at: Date.now(), sent: 0 };
        // eslint-disable-next-line no-console
        console.log(`[live] open tenant=${tid} watchers=${this.watching(tid) + 1} total=${this.clients.size + 1}`);
        this.clients.add(c);
        if (!this.started.has(tid)) { const k = this.key(Date.now()); this.lastSeen.set(tid, k); this.started.set(tid, k); }   // only notices from now on
        // Every heartbeat re-checks the person may still see this workspace (signed out, removed, session revoked → closed).
        const beat = setInterval(() => {
            void (async () => {
                if (stillAllowed && !(await stillAllowed().catch(() => false))) { try { res.end(); } catch { /* closed */ } drop(); return; }
                try { res.write(': keep-alive\n\n'); } catch { /* closed */ }
            })();
        }, 25_000);
        beat.unref?.();
        const drop = () => {
            clearInterval(beat);
            if (!this.clients.delete(c)) return;
            // eslint-disable-next-line no-console
            console.log(`[live] close tenant=${tid} after=${Math.round((Date.now() - c.at) / 1000)}s notices=${c.sent} total=${this.clients.size}`);
            if (!this.watching(tid)) { this.lastSeen.delete(tid); this.started.delete(tid); this.seenKeys.delete(tid); }   // nobody left here: forget it
        };
        res.on('close', drop); res.on('error', drop);
    }

    watching(tid: string): number { let n = 0; for (const c of this.clients) if (c.tid === tid) n++; return n; }

    /** Something changed in a workspace. Safe to call often: bursts are coalesced. Never throws. */
    publish(tid: string, k: ChangeKind, id?: string, s?: string): void {
        if (!tid || tid.startsWith('_')) return;
        const tag = `${tid}|${k}|${id || ''}|${s || ''}`, now = Date.now();
        if (now - (this.recent.get(tag) || 0) < COALESCE_MS) {
            // Within a burst: hold it and send it once the burst ends, so the LAST change of a burst is never lost.
            if (!this.trailing.has(tag)) { const t = setTimeout(() => { this.trailing.delete(tag); this.recent.delete(tag); this.publish(tid, k, id, s); }, COALESCE_MS); t.unref?.(); this.trailing.set(tag, t); }
            return;
        }
        this.recent.set(tag, now);
        if (this.recent.size > 5000) for (const [t, at] of this.recent) if (now - at > 5000) this.recent.delete(t);
        const ch: Change = { k, ...(id ? { id } : {}), ...(s ? { s } : {}), at: new Date(now).toISOString() };
        try { this.onNotice?.(tid, ch); } catch { /* never breaks a write */ }
        this.send(tid, ch);                                                       // this server's browsers: at once
        const key = this.key(now);
        void this.store.docPut(tid, LOG_DOC, key, { ...ch, pod: this.me }).catch(() => undefined);   // other servers: through the log
        void this.store.docPut(this.platformTid, 'changes_t', tid, { at: ch.at }).catch(() => undefined);   // which workspaces have news (for pruning)
    }

    /** Read the change log for every workspace someone on this server is watching, and pass on what other servers published. */
    async poll(): Promise<number> {
        if (this.polling) return 0;
        this.polling = true;
        let passed = 0;
        try {
            const tids = new Set([...this.clients].map((c) => c.tid));
            for (const tid of tids) {
                // Re-read a few seconds BEFORE the newest key already seen: another server's write can land a moment after a
                // later one, with an earlier time. Keys already passed on are skipped, so nothing is sent twice.
                const last = this.lastSeen.get(tid) || this.key(Date.now());
                const from = new Date(Date.parse(last.slice(0, 24)) - OVERLAP_MS).toISOString();
                const seen = this.seenKeys.get(tid) || new Set<string>();
                const page = await this.store.docList<Change & { pod?: string }>(tid, LOG_DOC, { limit: POLL_ROWS }).catch(() => null);
                if (!page || !this.watching(tid)) continue;   // everyone left while it was read: keep nothing for it
                // A full page that does not reach back to `from` may have skipped notices: tell this server's browsers to
                // re-read what they show instead (rare: more than POLL_ROWS changes in a few seconds).
                if (page.length === POLL_ROWS && page[page.length - 1].key > from && !seen.has(page[page.length - 1].key)) this.send(tid, { k: 'settings', id: 'resync', at: new Date().toISOString() });
                const rows = page.filter((r) => r.key > from && !seen.has(r.key)).reverse();   // oldest first
                if (!rows.length) continue;
                for (const r of rows) {
                    seen.add(r.key); if (r.key > last) this.lastSeen.set(tid, r.key);
                    if (r.data.pod === this.me || r.key < (this.started.get(tid) || '')) continue;   // own echo, or older than this watcher
                    const { pod: _p, ...ch } = r.data; try { this.onNotice?.(tid, ch as Change); } catch { /* ignore */ } this.send(tid, ch as Change); passed++;
                }
                if (seen.size > 2000) for (const k of seen) { if (k < from) seen.delete(k); if (seen.size <= 1000) break; }
                this.seenKeys.set(tid, seen);
            }
            // Pruning runs beside polling (never holding up delivery), and on one server at a time.
            if (Date.now() - this.pruned > 60_000 && !this.pruning) { this.pruned = Date.now(); this.pruning = true; void this.prune().catch(() => undefined).finally(() => { this.pruning = false; }); }
        } finally { this.polling = false; }
        return passed;
    }

    /** Notices older than KEEP_MS are only useful to nobody: remove them (keys are time-ordered). */
    async prune(): Promise<void> {
        // A lease: one server prunes at a time (they all poll; there is no need for all of them to clean up).
        const now = Date.now();
        const lease = await this.store.docGet<{ pod: string; until: number }>(this.platformTid, 'changes_lease', 'prune').catch(() => null);
        if (lease && lease.pod !== this.me && lease.until > now) return;
        await this.store.docPut(this.platformTid, 'changes_lease', 'prune', { pod: this.me, until: now + 120_000 }).catch(() => undefined);
        if ((await this.store.docGet<{ pod: string }>(this.platformTid, 'changes_lease', 'prune').catch(() => null))?.pod !== this.me) return;
        const cutoff = this.key(now - KEEP_MS), stopAt = now + 20_000;
        for (const t of await this.store.docList<{ at: string }>(this.platformTid, 'changes_t', { limit: 1000 }).catch(() => [])) {
            if (Date.now() > stopAt) return;   // a time budget: the rest next minute
            let left = false;
            for (let pass = 0; pass < 10; pass++) {
                const old = (await this.store.docList(t.key, LOG_DOC, { limit: 500, asc: true }).catch(() => [])).filter((r) => r.key < cutoff);
                for (const r of old) await this.store.docDelete(t.key, LOG_DOC, r.key).catch(() => undefined);
                if (old.length < 500) { left = false; break; }
                left = true;
                if (Date.now() > stopAt) break;
            }
            // Forget the workspace only once its log is empty of old notices, and only if nothing was published meanwhile.
            if (!left && Date.parse(t.data.at) < Date.now() - KEEP_MS) {
                const cur = await this.store.docGet<{ at: string }>(this.platformTid, 'changes_t', t.key).catch(() => null);
                if (cur && cur.at === t.data.at) await this.store.docDelete(this.platformTid, 'changes_t', t.key).catch(() => undefined);
            }
        }
    }

    private send(tid: string, ch: Change): void {
        const line = `data: ${JSON.stringify(ch)}\n\n`;
        for (const c of this.clients) if (c.tid === tid) { try { c.res.write(line); c.sent++; } catch { this.clients.delete(c); } }
    }
    /** Time-ordered, unique across servers: ISO time + server + sequence. */
    private key(ms: number): string { return `${new Date(ms).toISOString()}_${this.me.slice(-18)}_${String(++this.seq % 1e6).padStart(6, '0')}`; }
}

/** Which notice an audited action is. The audit log already records every change a person makes. */
export function changeOfAudit(action: string, target: string): { k: ChangeKind; id?: string } | null {
    const a = String(action || '');
    if (/^(workitem|gate|gate_groups|ticket|signal)\./.test(a) || /^wi_/.test(target)) return { k: 'workitem', id: /^wi_/.test(target) ? target : undefined };
    if (a.startsWith('memory.')) return { k: 'memory', id: target };
    if (a.startsWith('knowledge.')) return { k: 'knowledge', id: target };
    if (/^(member|workspace)\./.test(a)) return { k: 'members' };
    if (a.startsWith('rule.')) return { k: 'rules' };
    if (a.startsWith('product.')) return { k: 'products' };
    if (a.startsWith('repo.')) return { k: 'repos' };
    if (a.startsWith('billing.')) return { k: 'credits' };
    if (a.startsWith('schedule.')) return { k: 'schedules' };
    return { k: 'settings' };
}

/** The store the app uses, with live notices on every run change: a run created, its state changed, or a milestone
 *  event written. Every path that runs steps (dispatch, a server taking over after a restart, the stale-run sweeper)
 *  goes through the store, so none of them can forget to tell the browsers. */
const MILESTONES = new Set(['run.started', 'stage_start', 'stage_done', 'gate_open', 'gate_decided', 'needs_input', 'repair', 'run.finished', 'run.error', 'error', 'sandbox.destroyed']);
export function withLive(store: DataStore, live: LiveHub): DataStore {
    const runWid = new Map<string, string>();   // run id → work item id (events carry only the run id)
    const note = (tid: string, rid: string, wid: string | undefined, s?: string) => { if (wid) { runWid.set(rid, wid); if (runWid.size > 5000) runWid.delete(runWid.keys().next().value!); live.publish(tid, 'workitem', wid, s); } };
    return new Proxy(store, {
        get(target, prop, recv) {
            const v = Reflect.get(target, prop, recv);
            if (typeof v !== 'function') return v;
            if (prop === 'createRun') return async (r: any) => { const out = await v.call(target, r); note(out.tenantId, out.id, out.workItemId, out.state); return out; };
            if (prop === 'updateRun') return async (tid: string, id: string, patch: any) => { const out = await v.call(target, tid, id, patch); if (patch && (patch.state || patch.stage)) note(tid, id, out?.workItemId, out?.state); return out; };
            if (prop === 'appendEvent') return async (e: any) => {
                const out = await v.call(target, e);
                if (MILESTONES.has(String(e?.type))) {
                    let wid = runWid.get(e.runId);
                    if (!wid) wid = (await target.getRun(e.tenantId, e.runId).catch(() => null))?.workItemId;
                    note(e.tenantId, e.runId, wid);
                }
                return out;
            };
            return v.bind(target);
        },
    });
}
