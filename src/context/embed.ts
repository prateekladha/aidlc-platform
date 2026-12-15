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

import type { DataStore } from '../db/store';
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
        const prev = await store.docGet<VecDoc>(tenantId, CONTEXT_VEC_DOC, repoId);
        const old = prev && prev.model === spaceOf(cfg) && prev.vecs && typeof prev.vecs === 'object' ? prev.vecs : {};
        const vecs: VecDoc['vecs'] = {}; const todo: SpineFile[] = [];
        for (const f of spine.files) {
            if (!f.lang) continue;                                   // path-only entries carry nothing to describe
            const had = old[f.path];
            if (had && had.b === f.blob) vecs[f.path] = had; else if (todo.length < MAX_PER_PASS) todo.push(f);
        }
        const kept = Object.keys(vecs).length; let embedded = 0, finished = false;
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
            if (current() && !same) await store.docPut(tenantId, CONTEXT_VEC_DOC, repoId, { model: spaceOf(cfg), at: new Date().toISOString(), vecs } satisfies VecDoc);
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
