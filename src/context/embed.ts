// Semantic retrieval for the repository index — optional, and done on the CONTROL PLANE.
//
// The keyword ranking in spine.ts finds files whose names, symbols or first comment share words with the work item.
// It misses the file that means the same thing in different words ("sign in" → auth/session.ts). When an
// embeddings endpoint is configured (any OpenAI-compatible /embeddings API), each indexed file's short description
// (path, summary, symbol names — never its contents) is embedded once per content hash and kept beside the index.
// At dispatch the work item's text is embedded, the closest files are ranked, and that ranked list travels in the
// job; the sandbox fuses it with the keyword ranking. Vectors and the embeddings key never enter a sandbox.
//
// Team memory and knowledge files (src/memory) use the same endpoint: the TEXT of approved memories and of knowledge-file
// passages IS sent to it to be embedded (those are documents people chose to share with the agents). Repository file
// contents still never are.
//
// Not configured → nothing here runs and retrieval is keyword-only, exactly as before.

import { docMutate, docListAll, type DataStore } from '../db/store';
import { setting } from '../config/secrets';
import type { Spine, SpineFile } from './spine';

export const CONTEXT_VEC_DOC = 'context_vec';
const DIM = 256, BATCH = 64, MAX_PER_PASS = 6000;

interface VecDoc { model: string; at: string; vecs: Record<string, { b: string; v: string }> }   // path → blob + int8 vector (base64)

export interface EmbedCfg { url: string; key: string; model: string }
/** The platform's own embeddings provider (environment / mounted secret). A workspace may use its own instead, or none. */
export function embedConfig(): EmbedCfg | null {
    // The key comes from the environment or the mounted integration secret. A key on its own means Voyage's code model.
    const key = setting('AIDLC_EMBEDDINGS_API_KEY');
    const url = (process.env.AIDLC_EMBEDDINGS_BASE_URL || (key ? 'https://api.voyageai.com/v1' : '')).replace(/\/+$/, '');
    const model = process.env.AIDLC_EMBEDDINGS_MODEL || (key && !process.env.AIDLC_EMBEDDINGS_BASE_URL ? 'voyage-code-3' : '');
    return url && model ? { url, key, model } : null;
}

/** What is embedded for a file: where it is and what it says about itself. Never the file's contents. */
export const describe = (f: Pick<SpineFile, 'path' | 'summary' | 'symbols'>): string => `${f.path}\n${f.summary || ''}\n${(f.symbols || []).join(' ')}`.slice(0, 1200);

/** Unit-length, cut to DIM, stored as one signed byte per dimension. Cosine on these is within ~1% of the original. */
function pack(v: number[]): string {
    const cut = v.slice(0, DIM); const n = Math.sqrt(cut.reduce((s, x) => s + x * x, 0)) || 1;
    return Buffer.from(Int8Array.from(cut, (x) => Math.max(-127, Math.min(127, Math.round((x / n) * 127)))).buffer).toString('base64');
}
function unpack(s: string): Int8Array { const b = Buffer.from(s, 'base64'); return new Int8Array(b.buffer, b.byteOffset, b.length); }
function cosine(a: Int8Array, b: Int8Array): number {
    const n = Math.min(a.length, b.length); let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Voyage's endpoint is OpenAI-shaped with two differences: the vector size is `output_dimension`, and it wants to
 *  know whether a text is a stored document or a search query (it embeds the two differently, which improves ranking). */
/** Mistral's differs in one: the vector size is `output_dimension` (on codestral-embed), and it has no document/query marking. */
const dialectOf = (cfg: { url: string }): string => process.env.AIDLC_EMBEDDINGS_DIALECT || (/voyageai\.com/i.test(cfg.url) ? 'voyage' : /mistral\.ai/i.test(cfg.url) ? 'mistral' : 'openai');
/** Vectors from different endpoints or models cannot be compared: this names the space a vector belongs to. */
const spaceOf = (cfg: EmbedCfg): string => `${cfg.url}|${cfg.model}`;
/** One call, to prove an endpoint + key + model work before a workspace's setting is saved. */
export async function probeEmbeddings(cfg: EmbedCfg): Promise<void> { await embed(cfg, ['def health(): return {"status": "ok"}'], 'document'); }
/** Read a response body with a ceiling: an endpoint a workspace chose must not be able to fill the control plane's memory. */
async function readCapped(r: Response, max: number): Promise<string> {
    const reader = r.body?.getReader(); if (!reader) return '';
    const parts: Uint8Array[] = []; let n = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; n += value.byteLength; if (n > max) { await reader.cancel().catch(() => undefined); throw new Error('embeddings endpoint sent too large a response'); } parts.push(value); }
    return Buffer.concat(parts).toString('utf8');
}
/** `patient`: indexing waits out rate limits (minutes are fine there). A query made while a run is starting does not:
 *  one attempt, a few seconds — a slow provider costs that step its by-meaning ranking, never its start. */
async function embed(cfg: EmbedCfg, input: string[], kind: 'document' | 'query', patient = kind === 'document'): Promise<string[]> {
    const dialect = dialectOf(cfg), voyage = dialect === 'voyage';
    const call = async (withDims: boolean): Promise<Response> => {
        const body = JSON.stringify({ model: cfg.model, input, ...(voyage ? { input_type: kind } : {}), ...(withDims ? (dialect === 'openai' ? { dimensions: DIM } : { output_dimension: DIM }) : {}) });
        for (let attempt = 0; ; attempt++) {
            const r = await fetch(`${cfg.url}/embeddings`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(patient ? 60_000 : 8_000), headers: { 'Content-Type': 'application/json', ...(cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {}) }, body });
            // Rate limited (a new account's limits are low): wait as told, a few times, rather than drop the batch.
            if (r.status !== 429 || attempt >= 4 || !patient) return r;
            await r.body?.cancel().catch(() => undefined);
            const wait = Math.min(Math.max(Number(r.headers.get('retry-after')) || 0, 2 ** attempt * 5), 65) * (Number(process.env.AIDLC_EMBEDDINGS_RETRY_SCALE_MS) || 1000);
            await new Promise((z) => setTimeout(z, wait));
        }
    };
    let r = await call(true);
    if (r.status === 400 || r.status === 422) { await r.body?.cancel().catch(() => undefined); r = await call(false); }   // a model that cannot shorten its vectors: take them whole and cut here
    if (!r.ok) { await r.body?.cancel().catch(() => undefined); throw new Error(`embeddings endpoint answered HTTP ${r.status}`); }
    let j: any; try { j = JSON.parse(await readCapped(r, 24 * 1024 * 1024)); } catch (e: any) { throw new Error(/too large/.test(String(e?.message)) ? e.message : 'embeddings endpoint did not return JSON'); }   // never echo what it did return
    const rows: any[] = Array.isArray(j?.data) ? [...j.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)) : [];
    if (rows.length !== input.length || rows.some((x) => !Array.isArray(x?.embedding) || x.embedding.length < 8)) throw new Error('embeddings endpoint returned an unexpected shape');
    return rows.map((x) => pack(x.embedding.map(Number)));
}

/** A workspace changed (or switched off) its provider: syncs already under way for it must stop sending and must not write. */
const epochs = new Map<string, number>();
export function cancelSyncs(tenantId: string): void { epochs.set(tenantId, (epochs.get(tenantId) || 0) + 1); }
const chains = new Map<string, Promise<unknown>>();
/** Bring the stored vectors in line with a freshly saved index: embed files that are new or changed, forget files
 *  that are gone. One pass at a time per repository; failures leave the previous vectors in place. */
export function syncVectors(store: DataStore, tenantId: string, repoId: string, spine: Pick<Spine, 'files'> | null | undefined, cfg: EmbedCfg | null = embedConfig()): Promise<{ embedded: number; kept: number } | null> {
    if (!cfg || !spine?.files?.length) return Promise.resolve(null);
    const k = `${tenantId}/${repoId}`, epoch = epochs.get(tenantId) || 0, current = () => (epochs.get(tenantId) || 0) === epoch;
    const next = (chains.get(k) || Promise.resolve()).catch(() => undefined).then(async () => {
        if (!current()) return null;
        // A batch that finished but is not applied yet (the poller runs every few minutes) is applied first: what follows
        // must never cancel or resubmit work that is already paid for and done.
        const before = await store.docGet<EmbedBatch>(tenantId, EMBED_BATCH_DOC, repoId).catch(() => null);
        if (before?.jobId) await pollOne(store, tenantId, repoId, cfg).catch(() => undefined);
        const pending = await store.docGet<EmbedBatch>(tenantId, EMBED_BATCH_DOC, repoId).catch(() => null);
        const prev = await store.docGet<VecDoc>(tenantId, CONTEXT_VEC_DOC, repoId);
        const old = prev && prev.model === spaceOf(cfg) && prev.vecs && typeof prev.vecs === 'object' ? prev.vecs : {};
        const vecs: VecDoc['vecs'] = {}; let todo: SpineFile[] = [];
        for (const f of spine.files) {
            if (!f.lang) continue;                                   // path-only entries carry nothing to describe
            const had = old[f.path];
            if (had && had.b === f.blob) vecs[f.path] = had; else if (todo.length < MAX_PER_PASS) todo.push(f);
        }
        const kept = Object.keys(vecs).length; let embedded = 0, finished = false;
        // A batch still pending for this repository: steps index the repository again every few minutes, and resubmitting
        // would pay for the same files again (and the vectors might never land). Keep it for the files it covers exactly;
        // only what it does not cover is new work. What it sent that is no longer current (changed, gone) is marked
        // never to be applied. When the new work is itself a big backfill, the old job is cancelled and one new batch sent.
        // Merge, not overwrite: a batch may land meanwhile with current vectors this pass only had stale ones for.
        const save = async () => {
            const want = new Map(spine.files.map((f) => [f.path, f.blob]));
            await docMutate<VecDoc>(store, tenantId, CONTEXT_VEC_DOC, repoId, (cur) => {
                const out = { ...vecs };
                if (cur?.model === spaceOf(cfg)) for (const [p0, v] of Object.entries(cur.vecs || {})) if (want.get(p0) === v.b && out[p0]?.b !== v.b) out[p0] = v;
                return { model: spaceOf(cfg), at: new Date().toISOString(), vecs: out };
            });
        };
        const claimFresh = (b: EmbedBatch | null) => !!b && !b.jobId && Date.now() - Date.parse(b.submittedAt) < CLAIM_MS;
        if (claimFresh(pending) && batchable(cfg, todo.length)) {
            // Another server is submitting this repository's batch right now: it covers these files.
            for (const f of todo) if (old[f.path]) vecs[f.path] = old[f.path];
            return { embedded: 0, kept };
        }
        if (pending?.jobId) {
            const key = (p: string, b: string) => `${p}\u0000${b}`;
            const sent = new Set(pending.chunks.flat().filter((x) => !(pending.skip || []).includes(x.path)).map((x) => key(x.path, x.blob)));
            const delta = pending.space === spaceOf(cfg) ? todo.filter((f) => !sent.has(key(f.path, f.blob))) : todo;
            if (pending.space === spaceOf(cfg) && !batchable(cfg, delta.length)) {
                const want = new Set(todo.map((f) => key(f.path, f.blob)));
                const skip = pending.chunks.flat().filter((x) => !want.has(key(x.path, x.blob))).map((x) => x.path);
                if (skip.some((x) => !(pending.skip || []).includes(x))) await docMutate<EmbedBatch>(store, tenantId, EMBED_BATCH_DOC, repoId, (cur) => cur && cur.jobId === pending.jobId ? { ...cur, skip: [...new Set([...(cur.skip || []), ...skip])] } : undefined).catch(() => undefined);
                for (const f of todo) if (sent.has(key(f.path, f.blob)) && old[f.path]) vecs[f.path] = old[f.path];   // until the batch lands
                todo = delta;
            } else {
                await cancelEmbedBatch(store, tenantId, repoId, pending, cfg);
            }
        }
        // A big backfill (a first index, a large change) goes to the provider's Batch API at half the price, when it has one:
        // its vectors arrive within hours, and until then ranking uses what is already there. Small updates stay immediate.
        if (batchable(cfg, todo.length)) {
            try {
                if (!current()) return null;
                const mine = await submitEmbedBatch(store, tenantId, repoId, cfg, todo);   // false: another server claimed it first — its batch covers these
                for (const f of todo) if (old[f.path]) vecs[f.path] = old[f.path];   // a little stale beats missing, until the batch lands
                if (current()) await save();
                if (!mine) return { embedded: 0, kept };
                return { embedded: 0, kept, batched: todo.length } as { embedded: number; kept: number };
            } catch (e: any) { console.error(`[embed] batch submit failed — embedding now instead: ${e?.message || e}`); }
        }
        try {
            for (let i = 0; i < todo.length; i += BATCH) {
                if (!current()) return null;
                const part = todo.slice(i, i + BATCH); const out = await embed(cfg, part.map(describe), 'document');
                part.forEach((f, n) => { vecs[f.path] = { b: f.blob, v: out[n] }; }); embedded += part.length;
            }
            finished = true;
        } finally {
            // Stopped part-way: what was embedded is worth keeping, and a changed file keeps its previous vector (a little
            // stale beats missing) until the next pass re-embeds it. Files that are gone are forgotten either way.
            if (!finished) for (const f of todo) { if (!vecs[f.path] && old[f.path]) vecs[f.path] = old[f.path]; }
            const same = !embedded && Object.keys(vecs).length === Object.keys(old).length;
            if (current() && !same) await save();
        }
        return { embedded, kept };
    });
    chains.set(k, next); void next.finally(() => { if (chains.get(k) === next) chains.delete(k); }).catch(() => undefined);
    return next;
}

/** The files closest in meaning to this text, best first. Empty when embeddings are off or not built yet. */
export async function semanticPaths(store: DataStore, tenantId: string, repoId: string, text: string, k = 30, cfg: EmbedCfg | null = embedConfig(), qvec: string | null = null): Promise<string[]> {
    if (!cfg || !text.trim()) return [];
    const doc = await store.docGet<VecDoc>(tenantId, CONTEXT_VEC_DOC, repoId);
    if (!doc || doc.model !== spaceOf(cfg) || !doc.vecs) return [];
    const q = unpack(qvec || (await embed(cfg, [text.slice(0, 6000)], 'query'))[0]);   // the step's query vector, when it was already made
    const scored: Array<[string, number]> = [];
    for (const [p, e] of Object.entries(doc.vecs)) { if (typeof e?.v === 'string') scored.push([p, cosine(q, unpack(e.v))]); }
    scored.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    // Only files that are clearly closer than the repository's typical file: a ranking of noise helps nobody.
    const mean = scored.reduce((s, x) => s + x[1], 0) / (scored.length || 1);
    return scored.filter((x) => x[1] > mean + 0.05).slice(0, k).map((x) => x[0]);
}

// ── small, generic by-meaning helpers (team memory, knowledge) ───────────────────────────────────────
/** Embed short texts into the workspace's vector space. Returns packed vectors plus the space they belong to. */
export async function embedTexts(cfg: EmbedCfg, texts: string[], kind: 'document' | 'query'): Promise<{ space: string; vecs: string[] }> {
    const vecs: string[] = [];
    for (let i = 0; i < texts.length; i += 64) vecs.push(...await embed(cfg, texts.slice(i, i + 64).map((t) => t.slice(0, 6000)), kind));
    return { space: spaceOf(cfg), vecs };
}
export const vecSpace = (cfg: EmbedCfg): string => spaceOf(cfg);
export const packedCosine = (a: string, b: string): number => cosine(unpack(a), unpack(b));

// ── Batch embeddings (Mistral Batch API: "a 50% discount") ─────────────────────────────────────────────────────────────
// Upload a JSONL of embedding requests (one per chunk of BATCH texts), create a job on /v1/embeddings, poll it from the
// control plane, and apply the vectors when it succeeds. Only the platform's own provider (its key never leaves here),
// only when it is Mistral, and only for large backfills (AIDLC_EMBED_BATCH_MIN, default 200; AIDLC_EMBED_BATCH=0 = off).
export const EMBED_BATCH_DOC = 'embed_batch';
interface EmbedBatch { jobId: string; space: string; url: string; model: string; chunks: Array<Array<{ path: string; blob: string }>>; submittedAt: string; tries?: number; /** paths whose sent version is no longer wanted */ skip?: string[] }
/** Forget THIS job only: swapped (compare-and-swap) for an expired, empty claim — a newer batch that replaced it
 *  meanwhile is never removed. Its poll marker goes too, unless a newer batch now needs it. */
async function retireBatch(store: DataStore, tenantId: string, repoId: string, jobId: string): Promise<void> {
    await docMutate<EmbedBatch>(store, tenantId, EMBED_BATCH_DOC, repoId, (cur) => (cur && cur.jobId === jobId ? { jobId: '', space: '', url: '', model: '', chunks: [], submittedAt: new Date(0).toISOString() } : undefined)).catch(() => undefined);
    const mk = `${tenantId}/${repoId}`;
    await store.docDelete('_platform', 'embed_batch_t', mk).catch(() => undefined);
    if ((await store.docGet<EmbedBatch>(tenantId, EMBED_BATCH_DOC, repoId).catch(() => null))?.jobId) await store.docPut('_platform', 'embed_batch_t', mk, { at: new Date().toISOString() }).catch(() => undefined);
}
/** Stop paying for a batch nobody will use (best effort at the provider: it is forgotten here either way). */
async function cancelEmbedBatch(store: DataStore, tenantId: string, repoId: string, b: EmbedBatch, cfg: EmbedCfg): Promise<void> {
    if (b.url === cfg.url) await mistral(cfg, 'POST', `/batch/jobs/${encodeURIComponent(b.jobId)}/cancel`).catch(() => undefined);
    await retireBatch(store, tenantId, repoId, b.jobId);
}
const sameCfg = (a: EmbedCfg, b: EmbedCfg | null) => !!b && a.url === b.url && a.model === b.model && a.key === b.key;
function batchable(cfg: EmbedCfg, n: number): boolean {
    if (process.env.AIDLC_EMBED_BATCH === '0' || dialectOf(cfg) !== 'mistral' || !sameCfg(cfg, embedConfig())) return false;
    return n >= Math.max(1, Number(process.env.AIDLC_EMBED_BATCH_MIN) || 200);
}
async function mistral(cfg: EmbedCfg, method: string, path: string, body?: unknown, form?: FormData): Promise<any> {
    const r = await fetch(`${cfg.url}${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(60_000), headers: { Authorization: `Bearer ${cfg.key}`, ...(form ? {} : { 'Content-Type': 'application/json' }) }, body: form || (body ? JSON.stringify(body) : undefined) });
    if (!r.ok) { const t = await r.text().catch(() => ''); throw Object.assign(new Error(`Mistral ${path} answered HTTP ${r.status} ${t.slice(0, 200)}`), { status: r.status }); }
    return path.endsWith('/content') ? r.text() : r.json();
}
const CLAIM_MS = 15 * 60_000;
/** Submit one batch for this repository — claimed first, so two servers indexing it at once never both pay for one.
 *  False when another server holds the claim (its batch covers the same files). */
async function submitEmbedBatch(store: DataStore, tenantId: string, repoId: string, cfg: EmbedCfg, todo: SpineFile[]): Promise<boolean> {
    const tok = `claim_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const got = await docMutate<EmbedBatch & { claim?: string }>(store, tenantId, EMBED_BATCH_DOC, repoId, (cur) =>
        cur && (cur.jobId || Date.now() - Date.parse(cur.submittedAt) < CLAIM_MS) ? undefined
            : { claim: tok, jobId: '', space: spaceOf(cfg), url: cfg.url, model: cfg.model, chunks: [], submittedAt: new Date().toISOString() });
    if (got?.claim !== tok) return false;
    try { return await submitClaimed(store, tenantId, repoId, cfg, todo, tok); }
    catch (e) { await docMutate<EmbedBatch & { claim?: string }>(store, tenantId, EMBED_BATCH_DOC, repoId, (cur) => (cur?.claim === tok && !cur.jobId ? { ...cur, submittedAt: new Date(0).toISOString() } : undefined)).catch(() => undefined); throw e; }   // release the claim
}
async function submitClaimed(store: DataStore, tenantId: string, repoId: string, cfg: EmbedCfg, todo: SpineFile[], tok: string): Promise<boolean> {
    const chunks: EmbedBatch['chunks'] = [];
    for (let i = 0; i < todo.length; i += BATCH) chunks.push(todo.slice(i, i + BATCH).map((f) => ({ path: f.path, blob: f.blob })));
    const lines = chunks.map((c, n) => JSON.stringify({ custom_id: String(n), body: { input: c.map((x) => describe(todo.find((f) => f.path === x.path)!)), output_dimension: DIM } }));
    const form = new FormData();
    form.append('purpose', 'batch');
    form.append('file', new Blob([lines.join('\n') + '\n'], { type: 'application/jsonl' }), `embed-${repoId}.jsonl`);
    const file = await mistral(cfg, 'POST', '/files', undefined, form);
    const job = await mistral(cfg, 'POST', '/batch/jobs', { input_files: [file.id], endpoint: '/v1/embeddings', model: cfg.model, metadata: { kind: 'repo-index', repo: repoId } });
    const doc: EmbedBatch & { claim?: string } = { claim: tok, jobId: String(job.id), space: spaceOf(cfg), url: cfg.url, model: cfg.model, chunks, submittedAt: new Date().toISOString() };
    const saved = await docMutate<EmbedBatch & { claim?: string }>(store, tenantId, EMBED_BATCH_DOC, repoId, (cur) => (cur?.claim === tok ? doc : undefined));
    if (saved?.jobId !== doc.jobId) { await mistral(cfg, 'POST', `/batch/jobs/${encodeURIComponent(doc.jobId)}/cancel`).catch(() => undefined); return false; }   // lost the claim meanwhile: nobody would apply it
    await store.docPut('_platform', 'embed_batch_t', `${tenantId}/${repoId}`, { at: new Date().toISOString() });
    return true;
}
/** Look at one repository's pending batch: apply it if it finished, drop it if it failed or took over a day. */
async function pollOne(store: DataStore, tenantId: string, repoId: string, cfg: EmbedCfg): Promise<'applied' | 'pending' | 'failed' | 'none'> {
    const b = await store.docGet<EmbedBatch>(tenantId, EMBED_BATCH_DOC, repoId);
    const mk = `${tenantId}/${repoId}`;
    if (!b || !b.jobId) {
        if (b && !b.jobId && Date.now() - Date.parse(b.submittedAt) < CLAIM_MS) return 'pending';   // another server is submitting it right now
        if (!(await store.docGet<EmbedBatch>(tenantId, EMBED_BATCH_DOC, repoId).catch(() => null))?.jobId) await store.docDelete('_platform', 'embed_batch_t', mk).catch(() => undefined);
        return 'none';
    }
    const forget = async () => { await retireBatch(store, tenantId, repoId, b.jobId); return 'failed' as const; };   // the next index pass embeds those files the ordinary way
    if (b.space !== spaceOf(cfg)) {   // the provider changed: stop paying for this one; the next index pass re-embeds
        if (b.url === cfg.url) await mistral(cfg, 'POST', `/batch/jobs/${encodeURIComponent(b.jobId)}/cancel`).catch(() => undefined);
        return forget();
    }
    if (Date.now() - Date.parse(b.submittedAt) > 26 * 3600e3) { await mistral(cfg, 'POST', `/batch/jobs/${encodeURIComponent(b.jobId)}/cancel`).catch(() => undefined); return forget(); }   // checked first: a job the provider keeps refusing to describe still ends
    // The provider says the job (or its results) does not exist — another account's key, an expired file: drop it.
    const gone = (e: any) => { if (Number(e?.status) >= 400 && Number(e?.status) < 500 && Number(e?.status) !== 429) return true; throw e; };
    let job: any; try { job = await mistral(cfg, 'GET', `/batch/jobs/${encodeURIComponent(b.jobId)}`); } catch (e) { if (gone(e)) return forget(); }
    const status = String(job?.status || '').toUpperCase();
    if (status !== 'SUCCESS') return ['FAILED', 'TIMEOUT_EXCEEDED', 'CANCELLED'].includes(status) ? forget() : 'pending';
    if (!job.output_file) return forget();
    let text = ''; try { text = String(await mistral(cfg, 'GET', `/files/${encodeURIComponent(job.output_file)}/content`)); } catch (e) { if (gone(e)) return forget(); }
    const got = new Map<number, string[]>();
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let row: any; try { row = JSON.parse(line); } catch { continue; }
        const data = row?.response?.body?.data;
        if (row?.response?.status_code === 200 && Array.isArray(data)) got.set(Number(row.custom_id), [...data].sort((x: any, y: any) => (x.index ?? 0) - (y.index ?? 0)).map((x: any) => pack((x.embedding || []).map(Number))));
    }
    const now = await store.docGet<EmbedBatch>(tenantId, EMBED_BATCH_DOC, repoId);
    if (now?.jobId !== b.jobId) return 'none';   // superseded meanwhile
    const skip = new Set(now.skip || []);
    // Apply onto the CURRENT vectors: only where the file is still the version that was sent.
    await docMutate<VecDoc>(store, tenantId, CONTEXT_VEC_DOC, repoId, (cur) => {
        const vecs = { ...(cur?.model === b.space ? cur.vecs : {}) };
        b.chunks.forEach((c, n) => { const v = got.get(n); if (!v || v.length !== c.length) return; c.forEach((x, i) => { if (skip.has(x.path)) return; const have = vecs[x.path]; if (!have || have.b !== x.blob || !have.v) vecs[x.path] = { b: x.blob, v: v[i] }; }); });
        return { model: b.space, at: new Date().toISOString(), vecs };
    });
    await forget();
    return 'applied';   // (forget only retires the job record; the vectors above are kept)
}
/** Look at every pending batch once: apply what finished, fall back for what failed or took over a day. */
export async function pollEmbedBatches(store: DataStore, cfg: EmbedCfg | null = embedConfig()): Promise<{ applied: number; pending: number; failed: number }> {
    const out = { applied: 0, pending: 0, failed: 0 };
    if (!cfg) return out;
    for (const t of await docListAll(store, '_platform', 'embed_batch_t').catch(() => [])) {
        const [tenantId, repoId] = t.key.split('/');
        try { const r = await pollOne(store, tenantId, repoId, cfg); if (r !== 'none') out[r]++; }
        catch (e: any) { out.pending++; console.error(`[embed] batch for ${t.key}: ${e?.message || e}`); }
    }
    return out;
}
