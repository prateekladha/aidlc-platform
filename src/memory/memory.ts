// Team memory — short, sourced notes the agents are given so the same correction is never needed twice.
// Design: "Sliploop — Memory and context design" (15 Dec 2026). Phase 1: workspace, repository, work-item and stage
// levels; proposals from gate feedback; approve / edit (with history) / retire / delete to a 30-day bin with undo /
// promote to rule; per-stage token budget; every use recorded.
//
// Rules bind, memories inform: a memory is background for the agent, below the request, the human's messages and the
// workspace rules, and it never changes a gate, an approver or a safeguard — those are read from settings only.

import { docMutate, docListAll, type DataStore } from '../db/store';
import { DEFAULT_MEMORY_BUDGET, type MemLevel, type MemoryNote } from './pick';
import { embedTexts, vecSpace, packedCosine, type EmbedCfg } from '../context/embed';

export const MEMORY_DOC = 'memory';
export const MEMORY_SETTINGS_KEY = 'memory';   // under SETTINGS_DOC
export const BIN_DAYS = 30;
export const MAX_TEXT = 300;

export type MemKind = 'fact' | 'decision' | 'convention' | 'preference' | 'lesson';
export type MemStatus = 'proposed' | 'active' | 'retired' | 'binned';
export type MemSource = 'gate' | 'revise' | 'message' | 'manual' | 'ci';
export const LEVELS: MemLevel[] = ['workspace', 'group', 'person', 'product', 'repo', 'workitem', 'stage'];
export const KINDS: MemKind[] = ['fact', 'decision', 'convention', 'preference', 'lesson'];

export interface Memory {
    id: string;
    level: MemLevel;
    /** workspace: the tenant id · repo / stage: the repository id · workitem: the work item id · person: the user id
     *  · group: the approver-group id · product: the product id */
    scopeId: string;
    /** For stage memories (and work-item notes about one stage): the stage it is for. */
    stage?: string;
    /** For work-item memories: the repository, so access follows the repository. */
    repoId?: string;
    kind: MemKind;
    text: string;
    source: { type: MemSource; workItemId?: string; note?: string };
    status: MemStatus;
    /** The status it had before it was binned — restored by Undo. */
    prevStatus?: Exclude<MemStatus, 'binned'>;
    binnedAt?: string; binnedBy?: string;
    history: Array<{ text: string; by: string; at: string }>;
    proposedBy: string; proposedAt: string;
    /** Stable id of the proposer (a user id, or key:<id> for an API key) — names and key labels are not unique. */
    proposedById?: string;
    approvedBy?: string; approvedAt?: string;
    updatedBy: string; updatedAt: string;
    uses: number; helpful: number; wrong: number; lastUsedAt?: string;
    raters?: Record<string, 'helpful' | 'wrong'>;
    createdAt: string;
}

export class MemoryError extends Error {}

/** Never store something that looks like a credential: a note travels into every future brief. Known vendor formats,
 *  "password=…"-style assignments, and any long token that mixes upper case, lower case and digits (random-looking).
 *  A plain hex commit hash is not a secret and is allowed. */
const SECRET_PATTERNS = [/\bsk-[A-Za-z0-9_-]{16,}/g, /\b[sr]k_(live|test)_[A-Za-z0-9]{10,}/g, /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g, /\bglpat-[A-Za-z0-9_-]{16,}/g,
    /\bnpm_[A-Za-z0-9]{30,}/g, /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, /\bAKIA[0-9A-Z]{16}\b/g, /\bAIza[0-9A-Za-z_-]{30,}/g, /\brzp_(live|test)_[A-Za-z0-9]{8,}/g,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g,
    /\b(pass(word)?|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)\b\s*[:=]\s*["']?[^\s"',;]{6,}/gi];
const randomish = (w: string) => w.length >= 20 && /[A-Z]/.test(w) && /[a-z]/.test(w) && /[0-9]/.test(w) && !/^[0-9a-f]+$/i.test(w) && (w.match(/[0-9]/g) || []).length >= 3;
export function findSecrets(t: string): boolean { return SECRET_PATTERNS.some((r) => { r.lastIndex = 0; return r.test(t); }) || t.split(/[^A-Za-z0-9_+/=-]+/).some(randomish); }
export function redactSecrets(t: string): string {
    let out = t; for (const r of SECRET_PATTERNS) { r.lastIndex = 0; out = out.replace(r, '[secret removed]'); }
    return out.split(/([^A-Za-z0-9_+/=-]+)/).map((w) => (randomish(w) ? '[secret removed]' : w)).join('');
}
/** Typed by hand: a secret is refused. From gate feedback (redact: true): it is cut out, the rest of the lesson kept. */
export function cleanText(raw: unknown, o: { redact?: boolean } = {}): string {
    let t = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (findSecrets(t)) { if (!o.redact) throw new MemoryError('this looks like it contains a key, token or password — memories are given to every future run, so secrets are never stored. Remove it and try again'); t = redactSecrets(t); }
    if (t.replace(/\[secret removed\]/g, '').trim().length < 5) throw new MemoryError('write the note in a few words');
    return t.length > MAX_TEXT ? t.slice(0, MAX_TEXT - 1).trimEnd() + '…' : t;
}

const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(' ').filter((w) => w.length > 2));
export function similarity(a: string, b: string): number {
    const A = words(a), B = words(b); if (!A.size || !B.size) return 0;
    let n = 0; for (const w of A) if (B.has(w)) n++;
    return n / (A.size + B.size - n);
}

let seq = 0;
const newId = () => `mem_${Date.now().toString(36)}${(++seq % 1296).toString(36).padStart(2, '0')}${Math.random().toString(36).slice(2, 6)}`;

/** Every memory of the workspace. Items binned more than 30 days ago are purged on the way (oldest first). */
export async function allMemories(store: DataStore, tid: string, now = Date.now()): Promise<Memory[]> {
    const rows = await docListAll<Memory>(store, tid, MEMORY_DOC);   // every page — a store returns at most 1000 at a time
    const out: Memory[] = [];
    for (const r of rows) {
        const m = r.data;
        if (!m) continue;
        if (m.status === 'binned' && m.binnedAt && now - Date.parse(m.binnedAt) > BIN_DAYS * 86400e3) { await store.docDelete(tid, MEMORY_DOC, r.key).catch(() => undefined); void dropVector(store, tid, r.key); continue; }
        out.push(m);
    }
    return out;
}
export async function getMemory(store: DataStore, tid: string, id: string): Promise<Memory | null> {
    if (!/^mem_[a-z0-9]{6,30}$/.test(id)) return null;
    return store.docGet<Memory>(tid, MEMORY_DOC, id);
}
async function save(store: DataStore, tid: string, m: Memory): Promise<Memory> { await store.docPut(tid, MEMORY_DOC, m.id, m); return m; }

export async function knowledgeBudget(store: DataStore, tid: string, settingsDoc: string): Promise<number> {
    const s = await store.docGet<{ knowledgeTokens?: number }>(tid, settingsDoc, MEMORY_SETTINGS_KEY);
    return clampBudget(s?.knowledgeTokens ?? 1500);
}
export async function memoryBudget(store: DataStore, tid: string, settingsDoc: string): Promise<number> {
    const s = await store.docGet<{ budgetTokens?: number }>(tid, settingsDoc, MEMORY_SETTINGS_KEY);
    return clampBudget(s?.budgetTokens ?? DEFAULT_MEMORY_BUDGET);
}
export const clampBudget = (n: unknown) => Math.max(0, Math.min(8000, Math.round(Number(n) || 0)));

/** Create a memory. Returns the existing one instead when a near-identical note is already there at the same place. */
export async function createMemory(store: DataStore, tid: string, input: { level: MemLevel; scopeId: string; stage?: string; repoId?: string; kind?: MemKind; text: unknown; source: Memory['source']; by: string; byId?: string; active: boolean; approvedBy?: string; redact?: boolean }): Promise<{ memory: Memory; duplicate: boolean }> {
    const text = cleanText(input.text, { redact: input.redact });
    if (input.source.note) input.source = { ...input.source, note: redactSecrets(input.source.note) };
    const same = (await allMemories(store, tid)).find((m) => m.status !== 'binned' && m.level === input.level && m.scopeId === input.scopeId && (m.stage || '') === (input.stage || '') && similarity(m.text, text) >= 0.8);
    if (same) return { memory: same, duplicate: true };
    const at = new Date().toISOString();
    const m: Memory = { id: newId(), level: input.level, scopeId: input.scopeId, stage: input.stage || undefined, repoId: input.repoId, kind: input.kind && KINDS.includes(input.kind) ? input.kind : 'lesson',
        text, source: input.source, status: input.active ? 'active' : 'proposed', history: [], proposedBy: input.by, proposedById: input.byId, proposedAt: at,
        ...(input.active ? { approvedBy: input.approvedBy || input.by, approvedAt: at } : {}), updatedBy: input.by, updatedAt: at, uses: 0, helpful: 0, wrong: 0, createdAt: at };
    return { memory: await save(store, tid, m), duplicate: false };
}

/** Every change goes through here: the memory is read FRESH under a per-memory lock, the caller's permission is checked
 *  on that fresh copy, and only then is the change written — so a slow request can never write back a stale copy
 *  (bringing a binned note back, or undoing an edit), and a right that depended on the old state is re-judged. */
async function mutate(store: DataStore, tid: string, id: string, fn: (m: Memory) => Memory | Promise<Memory>, guard?: (m: Memory) => boolean | Promise<boolean>): Promise<Memory> {
    if (!/^mem_[a-z0-9]{6,30}$/.test(id)) throw new MemoryError('memory not found');
    let unchanged: Memory | null = null;
    const out = await docMutate<Memory>(store, tid, MEMORY_DOC, id, async (m) => {   // compare-and-swap: safe across servers
        if (!m) throw new MemoryError('memory not found');
        if (guard && !(await guard(m))) throw new MemoryForbidden('you cannot change this memory now');
        const next = await fn(m);
        if (next === m) { unchanged = m; return undefined; }
        return next;
    });
    return (unchanged || out) as Memory;
}
export class MemoryForbidden extends MemoryError {}
type Guard = (m: Memory) => boolean | Promise<boolean>;

const edited = (m: Memory, patch: { text?: unknown; kind?: unknown }, by: string): Memory => {
    const at = new Date().toISOString(), next = { ...m };
    if (patch.text !== undefined) { const t = cleanText(patch.text); if (t !== m.text) { next.history = [...(m.history || []), { text: m.text, by: m.updatedBy, at: m.updatedAt }].slice(-20); next.text = t; } }
    if (patch.kind !== undefined) { if (!KINDS.includes(patch.kind as MemKind)) throw new MemoryError('unknown kind'); next.kind = patch.kind as MemKind; }
    next.updatedBy = by; next.updatedAt = at;
    return next;
};
export function editMemory(store: DataStore, tid: string, id: string, patch: { text?: unknown; kind?: unknown }, by: string, guard?: Guard): Promise<Memory> {
    return mutate(store, tid, id, (m) => { if (m.status === 'binned') throw new MemoryError('restore it from the bin first'); return edited(m, patch, by); }, guard);
}
/** Put an earlier wording back (the current one goes into the history, so this can be undone too). */
export function restoreVersion(store: DataStore, tid: string, id: string, index: number, by: string, guard?: Guard): Promise<Memory> {
    return mutate(store, tid, id, (m) => { const v = (m.history || [])[index]; if (!v) throw new MemoryError('that version was not found'); if (m.status === 'binned') throw new MemoryError('restore it from the bin first'); return edited(m, { text: v.text }, by); }, guard);
}
export function setStatus(store: DataStore, tid: string, id: string, to: 'active' | 'retired' | 'binned' | 'restore', by: string, guard?: Guard): Promise<Memory> {
    return mutate(store, tid, id, (m) => {
        const at = new Date().toISOString();
        if (to === 'binned') { if (m.status === 'binned') return m; return { ...m, prevStatus: m.status as Exclude<MemStatus, 'binned'>, status: 'binned', binnedAt: at, binnedBy: by, updatedBy: by, updatedAt: at }; }
        if (to === 'restore') { if (m.status !== 'binned') return m; const { binnedAt: _a, binnedBy: _b, ...rest } = m; return { ...rest, status: m.prevStatus || 'proposed', prevStatus: undefined, updatedBy: by, updatedAt: at }; }
        if (m.status === 'binned') throw new MemoryError('restore it from the bin first');
        if (to === 'active') return { ...m, status: 'active', ...(m.approvedBy ? {} : { approvedBy: by, approvedAt: at }), updatedBy: by, updatedAt: at };
        return { ...m, status: 'retired', updatedBy: by, updatedAt: at };
    }, guard);
}
/** Counters only — on the fresh copy, never a whole stale document. */
export function rateMemory(store: DataStore, tid: string, id: string, rating: 'helpful' | 'wrong', by = 'anon'): Promise<Memory> {
    // One vote per person per note; voting again moves it. (Unlimited votes would let one person sink any note.)
    return mutate(store, tid, id, (m) => {
        const raters = { ...(m.raters || {}) }, prev = raters[by];
        if (prev === rating) return m;
        raters[by] = rating;
        return { ...m, raters, [rating]: (m[rating] || 0) + 1, ...(prev ? { [prev]: Math.max(0, (m[prev] || 0) - 1) } : {}) };
    });
}
export async function noteUses(store: DataStore, tid: string, ids: string[]): Promise<void> {
    const at = new Date().toISOString();
    for (const id of new Set(ids)) await mutate(store, tid, id, (m) => ({ ...m, uses: (m.uses || 0) + 1, lastUsedAt: at })).catch(() => undefined);
}

/** By-meaning vectors for memories: ONE document per workspace (id → vector + the hash of the text it was made from +
 *  the vector space). Filled in the background when notes are saved or approved — never while a run is starting. A note
 *  without a current vector is ranked by shared words until it has one. */
export const MEMORY_VECS_DOC = 'memory_vecs';
type VecMap = { space?: string; items: Record<string, { h: string; v: string }> };
const textHash = (t: string) => { let h = 0; for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0; return String(h); };
async function dropVector(store: DataStore, tid: string, id: string): Promise<void> {
    await docMutate<VecMap>(store, tid, MEMORY_VECS_DOC, 'all', (cur) => { if (!cur?.items?.[id]) return undefined; const items = { ...cur.items }; delete items[id]; return { ...cur, items }; }).catch(() => undefined);
}
const filling = new Set<string>();
/** Embed every active note that has no current vector (background; one pass at a time per workspace). */
export async function fillMemoryVectors(store: DataStore, tid: string, cfg: EmbedCfg | null): Promise<number> {
    if (!cfg || filling.has(tid)) return 0;
    filling.add(tid);
    try {
        const space = vecSpace(cfg), have = (await store.docGet<VecMap>(tid, MEMORY_VECS_DOC, 'all')) || { items: {} };
        const same = have.space === space ? have.items : {};
        const todo = (await allMemories(store, tid)).filter((m) => m.status === 'active' && same[m.id]?.h !== textHash(m.text)).slice(0, 640);
        if (!todo.length && have.space === space) return 0;
        const r = todo.length ? await embedTexts(cfg, todo.map((m) => m.text), 'document') : { vecs: [] as string[] };
        await docMutate<VecMap>(store, tid, MEMORY_VECS_DOC, 'all', (cur) => {
            const items = cur?.space === space ? { ...cur.items } : {};
            todo.forEach((m, i) => { items[m.id] = { h: textHash(m.text), v: r.vecs[i] }; });
            return { space, items };
        });
        return todo.length;
    } catch { return 0; } finally { filling.delete(tid); }
}
function meaningScores(vecs: VecMap | null, cands: Memory[], qvec: string | null, space: string | null): Map<string, number> | null {
    if (!qvec || !vecs || !space || vecs.space !== space) return null;
    const out = new Map<string, number>();
    for (const m of cands) { const v = vecs.items[m.id]; if (v && v.h === textHash(m.text)) out.set(m.id, Math.max(0, packedCosine(qvec, v.v))); }
    return out;
}

/** The ACTIVE notes that apply to one work item, best first. Ranking = level weight (narrower first) × closeness to the
 *  request (shared words) × how it was rated × freshness. The stage-by-stage choice and the budget are pickForStage's. */
export async function selectFor(store: DataStore, tid: string, at: { repoId: string; workItemId: string; text: string; submitter?: { id: string; email?: string; groups: string[] } | null; productIds?: string[] }, perStage = 40, cfg: EmbedCfg | null = null, qvec: string | null = null): Promise<MemoryNote[]> {
    // Narrowest wins: stage > work item > repository > product > the person who asked > their groups > workspace.
    const weight: Record<MemLevel, number> = { stage: 4, workitem: 3.5, repo: 2.5, product: 2, person: 1.8, group: 1.5, workspace: 1 };
    const now = Date.now(), who = at.submitter, prods = new Set(at.productIds || []);
    const fits = (m: Memory) => m.status === 'active' && (
        m.level === 'workspace'
        || ((m.level === 'repo' || m.level === 'stage') && m.scopeId === at.repoId)
        || (m.level === 'workitem' && m.scopeId === at.workItemId)
        || (m.level === 'product' && prods.has(m.scopeId))
        || (m.level === 'person' && !!who && (m.scopeId === who.id || (!!who.email && m.scopeId === who.email)))
        || (m.level === 'group' && !!who && who.groups.includes(m.scopeId)));
    const cands = (await allMemories(store, tid)).filter(fits);
    const vecs = cfg ? await store.docGet<VecMap>(tid, MEMORY_VECS_DOC, 'all').catch(() => null) : null;
    // By meaning only when every candidate has a current vector (cosine and word overlap are on different scales and must
    // not be mixed); otherwise words for all, and the missing vectors are filled for the next run.
    const allVec = !!cfg && cands.every((m) => vecs?.space === vecSpace(cfg) && vecs.items[m.id]?.h === textHash(m.text));
    const meaning = allVec ? meaningScores(vecs, cands, qvec, vecSpace(cfg!)) : null;
    if (cfg && !allVec) void fillMemoryVectors(store, tid, cfg);
    const ranked = cands
        .map((m) => {
            const rated = (1 + (m.helpful || 0)) / (1 + (m.helpful || 0) + 2 * (m.wrong || 0));
            const ageDays = (now - Date.parse(m.lastUsedAt || m.updatedAt)) / 86400e3;
            const close = meaning?.get(m.id) ?? similarity(m.text, at.text);
            return { m, score: weight[m.level] * (1 + 3 * close) * rated * (1 / (1 + ageDays / 90)) };
        })
        .sort((a, b) => b.score - a.score);
    // Each stage chooses its own notes within its budget (pickForStage). Here only an upper bound PER STAGE is applied —
    // never one overall cut, which would let one busy stage's notes crowd every other stage out.
    const per = new Map<string, number>(), out: MemoryNote[] = [];
    for (const { m } of ranked) {
        const k = m.stage || '*', n = per.get(k) || 0;
        if (n >= (k === '*' ? perStage * 2 : perStage)) continue;
        per.set(k, n + 1);
        out.push({ id: m.id, level: m.level, ...(m.stage ? { stage: m.stage } : {}), text: m.text });
    }
    return out;
}
